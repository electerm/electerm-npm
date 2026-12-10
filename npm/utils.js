/**
 * Utility functions for npm installer
 * Replaces download and phin packages with native Node.js http/https and tar
 * Uses no syntax newer than the package's engines field, though the `tar`
 * dependency itself declares Node >= 18
 * Supports GITHUB_PROXY environment variable for proxying GitHub URLs
 */

const https = require('https')
const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const tar = require('tar')

// GitHub proxy support
const GITHUB_PROXY = process.env.GITHUB_PROXY || ''

/**
 * Apply GitHub proxy to URLs if configured
 * @param {string} url - Original URL
 * @returns {string} - Proxy URL or original URL
 */
function applyProxy (url) {
  if (!GITHUB_PROXY) return url
  if (!url.includes('github.com')) return url

  // Remove trailing slash from proxy if present
  const proxy = GITHUB_PROXY.replace(/\/+$/, '')
  // Ensure url has protocol
  const urlWithProto = url.startsWith('http') ? url : `https://${url}`

  return `${proxy}/${urlWithProto}`
}

/**
 * Format bytes to human readable
 */
function formatBytes (bytes) {
  if (bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i]
}

const MAX_REDIRECTS = 10
const REDIRECT_CODES = [301, 302, 303, 307, 308]

// A trickling mirror never trips the socket idle timeout, so a download also
// fails when its sustained rate stays below the floor after the grace period.
// The rate is measured over a sliding window, not the average since the start:
// a fast burst at the beginning would otherwise keep that average above the
// floor for hours while the transfer crawls.
const STALL_GRACE_MS = 20000
const STALL_CHECK_MS = 5000
const STALL_MIN_BYTES_PER_SEC = 512
const STALL_RATE_WINDOW_MS = 30000
// A mirror that the speed probe measured at N B/s must not crawl below N/10:
// a fixed floor cannot tell a throttled mirror from a genuinely slow link.
// Capped so a very fast mirror that merely slows down is not aborted.
const STALL_REFERENCE_RATIO = 0.1
const STALL_REFERENCE_CAP = 64 * 1024
// An install that would take longer than this is stuck, whatever the absolute
// floor says: a pinned mirror is never probed, so it has no reference rate, and
// the 512 B/s floor alone would let 150 MB take three days. It also caps wall
// clock time outright, which is the only bound a chunked response has: no
// Content-Length means no size-derived rate floor, so a trickle just above 512
// B/s would otherwise never end.
// ELECTERM_DOWNLOAD_MAX_HOURS tunes it, 0 disables both the rate and the clock.
const MAX_TRANSFER_HOURS = 3
const HEADERS_MS = 30000
const STALL_SILENCE_MS = 60000
// release metadata / version probes are a few KB; anything huge is a mistake
const MAX_METADATA_BYTES = 64 * 1024 * 1024

/**
 * Resolve a Location header against the URL that returned it
 * @param {string} baseUrl - URL the redirect came from
 * @param {string} location - Location header value
 * @returns {string} Absolute redirect URL
 */
function resolveLocation (baseUrl, location) {
  // new URL handles absolute, root-relative, path-relative and
  // protocol-relative ("//host/path") forms, and normalizes the scheme case so
  // "HTTPS://" cannot slip past the plaintext check.
  const next = new URL(location, baseUrl)
  if (next.protocol !== 'http:' && next.protocol !== 'https:') {
    throw new Error(`Unsupported redirect location: ${location}`)
  }
  return next.toString()
}

/**
 * Whether a URL is https, case-insensitively: `GITHUB_PROXY=HTTPS://host` would
 * otherwise be sent through the plain http client and fail with an obscure
 * "Protocol https: not supported".
 * @param {string} url - URL to inspect
 * @returns {boolean} True for an https URL
 */
function isHttpsUrl (url) {
  return /^https:/i.test(url)
}

/**
 * Decide whether a hop must be refused because it would write a plain-HTTP body
 * for a request that started over https (a downgrade, e.g. an intercepted
 * redirect). `allowPlaintext` is set only for mirrors that downgrade inside
 * their own redirect chain (SourceForge) and is documented as such.
 *
 * @param {string} originUrl - URL the download started from
 * @param {string} hopUrl - URL of the hop that delivered the body
 * @param {{allowPlaintext?: boolean}} options - Download options
 * @returns {boolean} True when the body must not be accepted
 */
function shouldRefusePlaintext (originUrl, hopUrl, options = {}) {
  if (options.allowPlaintext) return false
  return isHttpsUrl(originUrl) && !isHttpsUrl(hopUrl)
}

/**
 * Best-effort removal of a partially written file. A file still locked by the
 * OS (Windows) is safe to leave behind: the next attempt truncates it.
 * @param {string} filepath - File to remove
 */
function removePartial (filepath) {
  try {
    if (!fs.existsSync(filepath)) return
    fs.unlinkSync(filepath)
  } catch (err) {
    // On Windows the write stream may still hold the handle for a moment. Do not
    // retry on a timer: the next mirror writes to the same path (truncating it)
    // and a delayed unlink would delete that attempt's file.
  }
}

/**
 * Read a numeric knob: an explicit option wins (0 included — it is meaningful
 * for the rate floor), then the environment variable, then the default.
 * @param {number|undefined} value - Explicit option value
 * @param {string} envName - Environment variable to fall back to
 * @param {number} fallback - Default value
 * @returns {number} The chosen value
 */
function numberOption (value, envName, fallback) {
  if (value !== undefined && value !== null) return value
  const raw = process.env[envName]
  if (raw === undefined || raw === '') return fallback
  // Number, not parseInt: "0.5" hours must stay half an hour instead of becoming
  // 0 and silently disabling the budget, and "30s" must fall back, not become 30
  const parsed = Number(raw.trim())
  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * Transfer time budget in hours. Only an explicit 0 disables the budget; a
 * negative value is a typo and would otherwise clamp to 0 and silently turn the
 * budget off, so it falls back to the default and says so.
 * @param {number|undefined} value - Explicit option value
 * @returns {number} Hours allowed, or 0 when the budget is disabled
 */
function maxHoursOption (value) {
  const hours = numberOption(value, 'ELECTERM_DOWNLOAD_MAX_HOURS', MAX_TRANSFER_HOURS)
  if (hours >= 0) return hours
  console.warn(`ELECTERM_DOWNLOAD_MAX_HOURS must be >= 0 (0 disables the budget), got ${hours}; using ${MAX_TRANSFER_HOURS}`)
  return MAX_TRANSFER_HOURS
}

/**
 * Make an HTTP GET request and download to a file with progress.
 *
 * Never hangs: an early disconnect (aborted response / ECONNRESET) and a body
 * shorter than its Content-Length both reject, so a caller that falls back to
 * another mirror actually gets control back instead of waiting forever.
 *
 * @param {string} url - URL to fetch
 * @param {string} filepath - Destination file path
 * @param {number} timeout - Request timeout in milliseconds (default: 300000 = 5min)
 * @param {function} onProgress - Progress callback (received, total, percent)
 * @param {object} options - Options
 * @param {boolean} options.allowPlaintext - Accept a body served over plain HTTP
 *   for an https URL (SourceForge downgrades to http in its own redirect chain)
 * @param {number} options.rateWindowMs - Window (ms) the stall floor is measured
 *   over (default 30000)
 * @param {number} options.minBytesPerSec - Absolute stall floor in bytes/s
 *   (default 512, `ELECTERM_DOWNLOAD_MIN_BPS`, 0 disables the rate check)
 * @param {number} options.referenceBytesPerSec - Rate the caller measured for
 *   this source (the speed probe): the transfer is also abandoned when it drops
 *   below a tenth of it, which catches a mirror that throttles after the probe
 * @param {number} options.expectedBytes - Size the caller expects, used for the
 *   time budget when the response does not announce one (chunked responses)
 * @param {string} options.originUrl - URL the download logically started from
 *   (default: `url`); the plaintext downgrade guard is measured against it
 * @returns {Promise<string>} Path to downloaded file
 */
function httpDownload (url, filepath, timeout = 300000, onProgress, options = {}) {
  // A link capped at 1-2 KB/s still finishes an install, so the absolute floor is
  // low by default; ELECTERM_DOWNLOAD_MIN_BPS tunes it and 0 disables the rate
  // check entirely (0 must therefore not fall through to the default, which is
  // what `||` did — and it also disables the reference floor derived below).
  const absoluteFloor = Math.max(numberOption(options.minBytesPerSec, 'ELECTERM_DOWNLOAD_MIN_BPS', STALL_MIN_BYTES_PER_SEC), 0)
  const reference = options.referenceBytesPerSec || 0
  const referenceFloor = reference > 0
    ? Math.min(reference * STALL_REFERENCE_RATIO, STALL_REFERENCE_CAP)
    : 0
  return downloadRequest(url, filepath, timeout, onProgress, {
    originUrl: options.originUrl || url,
    allowPlaintext: options.allowPlaintext === true,
    stallGraceMs: options.stallGraceMs || STALL_GRACE_MS,
    stallCheckMs: options.stallCheckMs || STALL_CHECK_MS,
    minBytesPerSec: absoluteFloor === 0 ? 0 : Math.max(absoluteFloor, Math.round(referenceFloor)),
    // independent of minBytesPerSec: 0 disables the rate floor, not the budget
    maxHours: maxHoursOption(options.maxHours),
    expectedBytes: options.expectedBytes || 0,
    rateWindowMs: Math.max(options.rateWindowMs || STALL_RATE_WINDOW_MS, 1),
    // A typo like "30s" must not turn into a 30ms limit that fails every mirror
    headersMs: Math.max(numberOption(options.headersMs, 'ELECTERM_DOWNLOAD_HEADERS_MS', HEADERS_MS), 1000),
    silenceMs: options.silenceMs || STALL_SILENCE_MS,
    redirects: 0
  })
}

/**
 * One hop of httpDownload; redirects re-enter here with state carried over.
 * @param {string} url - URL of this hop
 * @param {string} filepath - Destination file path
 * @param {number} timeout - Socket timeout in milliseconds
 * @param {function} onProgress - Progress callback
 * @param {object} state - Chain state (originUrl, allowPlaintext, stall knobs, redirects)
 * @returns {Promise<string>} Path to downloaded file
 */
function downloadRequest (url, filepath, timeout, onProgress, state) {
  return new Promise((resolve, reject) => {
    const client = isHttpsUrl(url) ? https : http
    const startedAt = Date.now()
    let settled = false
    let currentStream = null
    let watchdog = null
    let req = null

    // A mirror that accepts the connection and then never answers would sit in
    // the 300s socket idle timeout; bound the wait for the response headers too.
    const headersTimer = setTimeout(() => {
      fail(new Error(`No response headers within ${state.headersMs}ms`))
    }, state.headersMs)
    if (headersTimer.unref) headersTimer.unref()

    const fail = (err, res, fileStream) => {
      if (settled) return
      settled = true
      clearTimeout(headersTimer)
      if (watchdog) clearInterval(watchdog)
      // Destroy the request too: when it fails before the response headers exist
      // there is no `res` to destroy, and the open socket would keep the process
      // (and the caller's server) waiting on a connection that never closes.
      if (req) req.destroy()
      if (res) res.destroy()
      const stream = fileStream || currentStream
      if (stream) {
        stream.destroy()
        // Only remove what this attempt actually wrote: a 404 or a headers
        // timeout never opened the file, and deleting the path then would throw
        // away an unrelated file that happened to be there (e.g. a previous DMG
        // in the package root).
        removePartial(filepath)
      }
      reject(err)
    }

    const onResponse = (res) => {
      clearTimeout(headersTimer)
      const code = res.statusCode

      if (REDIRECT_CODES.includes(code)) {
        const location = res.headers.location
        res.resume()
        if (!location) return fail(new Error(`HTTP ${code} without a Location header`), res)
        if (state.redirects >= MAX_REDIRECTS) {
          return fail(new Error(`Too many redirects (>${MAX_REDIRECTS})`), res)
        }
        let next
        try {
          next = resolveLocation(url, location)
        } catch (err) {
          return fail(err, res)
        }
        // Refuse a hop that downgrades to plain http, not just a body delivered
        // that way: https -> http -> https would otherwise slip through while
        // sending the redirect in clear.
        if (shouldRefusePlaintext(state.originUrl, next, state)) {
          res.resume()
          return fail(new Error('Refusing plaintext HTTP redirect for an HTTPS URL'), res)
        }
        settled = true // this hop hands the outcome to the next one
        const nextHop = downloadRequest(next, filepath, timeout, onProgress, {
          ...state,
          redirects: state.redirects + 1
        })
        // Abandon this hop's connection: a redirect whose body never ends would
        // otherwise keep its socket open for the rest of the process, so the
        // install would hang *after* the download already finished.
        res.on('error', () => {})
        if (req) req.destroy()
        resolve(nextHop)
        return
      }

      if (code !== 200) {
        res.resume()
        return fail(new Error(`HTTP ${code}: ${res.statusMessage || 'Unknown error'}`), res)
      }

      if (shouldRefusePlaintext(state.originUrl, url, state)) {
        res.resume()
        return fail(new Error('Refusing plaintext HTTP download for an HTTPS URL'), res)
      }

      const total = parseInt(res.headers['content-length'] || '0', 10)
      // Rate floor for this transfer: the configured/reference one, or the rate
      // needed to finish within maxHours, whichever is higher. The budget is
      // independent of the absolute floor: `ELECTERM_DOWNLOAD_MIN_BPS=0` turns
      // off the rate check, `ELECTERM_DOWNLOAD_MAX_HOURS=0` turns off the budget.
      // A chunked response announces no size, so the caller's expectation is
      // used for the budget — and when there is no expectation either, the
      // wall-clock deadline below is the only bound left.
      const budgetBytes = total > 0 ? total : (state.expectedBytes || 0)
      const budgetMs = state.maxHours > 0 ? state.maxHours * 3600 * 1000 : 0
      const sizeFloor = budgetMs > 0 && budgetBytes > 0
        ? Math.ceil(budgetBytes / (budgetMs / 1000))
        : 0
      const floorBytesPerSec = Math.max(state.minBytesPerSec, sizeFloor)
      // Every failure caused by the budget names the same escape hatch: a slow
      // but working link is not a broken mirror.
      const budgetError = (rate) => new Error(
        budgetBytes > 0
          ? `Download too slow: ${Math.round(rate)} B/s would need more than ` +
            `${state.maxHours}h for ${formatBytes(budgetBytes)}; set ` +
            'ELECTERM_DOWNLOAD_MAX_HOURS=0 to allow it'
          : `Download took longer than the ${state.maxHours}h budget; set ` +
            'ELECTERM_DOWNLOAD_MAX_HOURS=0 to allow it'
      )
      let received = 0
      // windows in a row that came in under the floor: one bad window is noise
      // (a retransmit burst, a GC pause), two in a row is a throttled mirror
      let slowWindows = 0
      let lastPercent = -1
      let streamDone = false

      const fileStream = fs.createWriteStream(filepath)
      currentStream = fileStream
      const closeAndFail = (err) => {
        if (streamDone) return
        streamDone = true
        fail(err, res, fileStream)
      }

      res.on('data', (chunk) => {
        received += chunk.length
        if (onProgress && total > 0) {
          const percent = Math.round((received / total) * 100)
          if (percent !== lastPercent) {
            lastPercent = percent
            onProgress(received, total, percent)
          }
        }
      })

      // Stall watchdog: a mirror that trickles bytes resets the socket idle
      // timeout forever, and one that goes silent after the headers only trips
      // it after the full 300s. Bound both the recent rate and the silence.
      let lastBytes = 0
      let lastProgressAt = Date.now()
      // Rate accounting for the current sliding window. It starts when the body
      // starts, not at the request start: connect + TTFB are not part of the
      // body rate and would dilute the first window.
      let windowStart = lastProgressAt
      let windowBytes = 0
      const stallTimer = setInterval(() => {
        if (streamDone) return
        const now = Date.now()
        // Wall-clock deadline first, and before the "no new bytes" early return:
        // it is the only bound a trickle that keeps the socket alive has, and it
        // also catches a transfer that stays just above the rate floor forever
        // because it never announced a size.
        if (budgetMs > 0 && now - startedAt >= budgetMs) {
          closeAndFail(budgetError(received / Math.max((now - startedAt) / 1000, 1)))
          return
        }
        if (received === lastBytes) {
          // nothing new: a dead connection, bounded by the silence window
          if (now - lastProgressAt >= state.silenceMs) {
            closeAndFail(new Error('Download stalled: no data received'))
          }
          return
        }
        lastBytes = received
        lastProgressAt = now
        if (now - windowStart < state.rateWindowMs) return
        // Rate over the window that just closed, not since the start: a fast
        // burst followed by a crawl must not look healthy for hours, and one
        // congested window inside a 30s window still averages out.
        // The floor is off at 0 (ELECTERM_DOWNLOAD_MIN_BPS=0); the silence check
        // above still applies then.
        const secs = Math.max((now - windowStart) / 1000, 0.001)
        const windowRate = (received - windowBytes) / secs
        windowStart = now
        windowBytes = received
        if (floorBytesPerSec <= 0 || now - startedAt < state.stallGraceMs) return
        if (windowRate >= floorBytesPerSec) {
          slowWindows = 0
          return
        }
        slowWindows++
        // Two windows in a row below the floor: a mirror that would still finish
        // is given the benefit of the doubt for one window.
        if (slowWindows >= 2) {
          const budgetLimited = sizeFloor > 0 && sizeFloor >= state.minBytesPerSec
          // Name the actual cause: a slow-but-working link is not a broken mirror,
          // and the escape hatch is the budget, not ELECTERM_DOWNLOAD_MIN_BPS.
          closeAndFail(new Error(budgetLimited
            ? `Download too slow: ${Math.round(windowRate)} B/s would need more than ` +
              `${state.maxHours}h for ${formatBytes(budgetBytes)}; set ELECTERM_DOWNLOAD_MAX_HOURS=0 to allow it`
            : `Download stalled: ${Math.round(windowRate)} B/s over the last ${Math.round(secs)}s`))
        }
      }, state.stallCheckMs)
      if (stallTimer.unref) stallTimer.unref()
      watchdog = stallTimer
      const clearWatchdog = () => clearInterval(stallTimer)

      res.on('aborted', () => closeAndFail(new Error('Download aborted: connection closed early')))
      res.on('error', (err) => closeAndFail(err))
      res.on('end', () => {
        if (total > 0 && received !== total) {
          closeAndFail(new Error(`Incomplete download: received ${received} of ${total} bytes`))
        }
      })

      res.pipe(fileStream)
      fileStream.on('finish', () => {
        if (streamDone) return
        streamDone = true
        let size = 0
        try {
          size = fs.statSync(filepath).size
        } catch (err) {
          return fail(err, res, fileStream)
        }
        if (total > 0 && size !== total) {
          return fail(new Error(`Incomplete download: ${size} of ${total} bytes on disk`), res, fileStream)
        }
        clearWatchdog()
        settled = true
        resolve(filepath)
      })
      fileStream.on('error', (err) => closeAndFail(err))
    }

    try {
      req = client.get(url, { timeout }, onResponse)
    } catch (err) {
      // client.get throws synchronously on a malformed URL
      return fail(err)
    }

    req.on('error', (err) => fail(err))
    req.on('timeout', () => fail(new Error(`Request timeout after ${timeout}ms`)))
  })
}

/**
 * Make an HTTP GET request and return response body as string
 * @param {string} url - URL to fetch
 * @param {number} timeout - Request timeout in milliseconds (default: 15000)
 * @param {number} redirects - Redirect hops already followed
 * @param {string} originUrl - URL the request started from (plaintext guard)
 * @param {number} deadlineAt - Absolute deadline shared across redirect hops
 * @returns {Promise<string>} Response body as string
 */
function httpGet (url, timeout = 15000, redirects = 0, originUrl = url, deadlineAt = 0) {
  return new Promise((resolve, reject) => {
    const client = isHttpsUrl(url) ? https : http
    let settled = false
    let req = null

    const fail = (err) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      if (req) req.destroy()
      reject(err)
    }

    // The idle timeout does not stop a server that trickles bytes, and every
    // install depends on this call: cap wall-clock time as well.
    // One budget for the whole redirect chain, not per hop
    const budget = deadlineAt || (Date.now() + timeout)
    const deadline = setTimeout(() => {
      fail(new Error(`Request timeout after ${timeout}ms`))
    }, Math.max(budget - Date.now(), 1))
    if (deadline.unref) deadline.unref()

    const onResponse = (res) => {
      const code = res.statusCode

      // Handle redirects
      if (REDIRECT_CODES.includes(code) && res.headers.location) {
        if (redirects >= MAX_REDIRECTS) {
          res.resume()
          return fail(new Error(`Too many redirects (>${MAX_REDIRECTS})`))
        }
        let redirectUrl
        try {
          redirectUrl = resolveLocation(url, res.headers.location)
        } catch (err) {
          res.resume()
          return fail(err)
        }
        res.resume()
        // Refuse a hop that downgrades to plain http, exactly like the downloader
        // does: an https -> http -> https chain would otherwise slip past the body
        // guard while sending the redirect (and the metadata that follows) in clear.
        if (shouldRefusePlaintext(originUrl, redirectUrl)) {
          res.on('error', () => {})
          return fail(new Error('Refusing plaintext HTTP redirect for an HTTPS URL'))
        }
        settled = true // this hop hands the outcome to the next one
        clearTimeout(deadline)
        const nextHop = httpGet(redirectUrl, timeout, redirects + 1, originUrl, budget)
        // Abandon this hop's connection instead of draining it: a redirect whose
        // body never ends would keep its socket (and the process) alive after the
        // metadata was already read.
        res.on('error', () => {})
        if (req) req.destroy()
        return resolve(nextHop)
      }

      if (code !== 200) {
        res.resume()
        return fail(new Error(`HTTP ${code}: ${res.statusMessage || 'Unknown error'}`))
      }

      // The release metadata (asset names, sizes, urls) is the trust root of the
      // whole install: never accept it over plain http after an https start.
      if (shouldRefusePlaintext(originUrl, url)) {
        res.resume()
        return fail(new Error('Refusing plaintext HTTP response for an HTTPS URL'))
      }

      const chunks = []
      let bytes = 0
      res.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > MAX_METADATA_BYTES) {
          res.destroy()
          return fail(new Error(`Response too large (>${MAX_METADATA_BYTES} bytes)`))
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        resolve(Buffer.concat(chunks).toString())
      })
      res.on('error', (err) => fail(err))
    }

    try {
      req = client.get(url, { timeout }, onResponse)
    } catch (err) {
      // client.get throws synchronously on a malformed URL
      return fail(err)
    }

    req.on('error', (err) => fail(err))
    req.on('timeout', () => {
      fail(new Error(`Request timeout after ${timeout}ms`))
    })
  })
}

/**
 * SHA-256 of a file on disk, streamed so a 150 MB asset is never held in memory.
 * @param {string} filepath - File to hash
 * @returns {Promise<string>} Lowercase hex digest
 */
function sha256File (filepath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filepath)
    stream.on('error', reject)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * Extract a tar.gz file to destination directory
 * @param {string} filepath - Path to tar.gz file
 * @param {string} dest - Destination directory
 * @param {number} strip - Number of leading path components to strip (default: 0)
 * @returns {Promise<void>}
 */
function extractTarGz (filepath, dest, strip = 0) {
  return tar.extract({
    file: filepath,
    cwd: dest,
    strip
  })
}

/**
 * Download and optionally extract a file with progress
 * @param {string} url - URL to download from
 * @param {string} dest - Destination directory
 * @param {object} options - Options
 * @param {boolean} options.extract - Whether to extract the file (default: true)
 * @param {string} options.displayName - Display name for progress output
 * @param {boolean} options.proxy - Apply GITHUB_PROXY to the URL (default: true)
 * @param {boolean} options.allowPlaintext - Accept a plain-HTTP body for a mirror
 *   that downgrades in its own redirect chain (default: false)
 * @param {number} options.minBytesPerSec - Stall floor for this transfer, in
 *   bytes/s (default: ELECTERM_DOWNLOAD_MIN_BPS or 512; 0 disables the rate check)
 * @param {number} options.referenceBytesPerSec - Rate measured for this source
 *   before starting, used as a relative floor
 * @param {number} options.expectedBytes - Size expected for this download, used
 *   for the time budget when the response does not announce one
 * @returns {Promise<{filepath: string, extracted: boolean}>}
 */
async function download (url, dest, {
  extract: doExtract = true,
  displayName,
  proxy: doProxy = true,
  allowPlaintext = false,
  minBytesPerSec,
  referenceBytesPerSec,
  expectedBytes
} = {}) {
  // Ensure dest directory exists
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true })
  }

  // Extract filename from URL. The last path segment is remote input, so strip
  // any directory part: a segment containing a separator or '..' must never
  // escape `dest`.
  const urlParts = url.split('/')
  const filename = path.basename(urlParts[urlParts.length - 1].split('?')[0] || '')
  if (!filename || filename === '.' || filename === '..' || filename.includes('\\')) {
    throw new Error(`Refusing to write download: unsafe filename in URL "${url}"`)
  }
  const filepath = path.join(dest, filename)

  // Mirror candidates are already final URLs, so they pass proxy: false to
  // avoid wrapping a mirror URL (e.g. gh-proxy) a second time.
  const downloadUrl = doProxy ? applyProxy(url) : url

  const label = displayName || filename
  const proxyInfo = (doProxy && GITHUB_PROXY) ? ' [via proxy]' : ''

  console.log('')
  console.log(`  Downloading: ${label}${proxyInfo}`)

  let lastPercent = -1
  await httpDownload(downloadUrl, filepath, 300000, (received, total, percent) => {
    if (percent !== lastPercent && percent % 10 === 0) {
      lastPercent = percent
      const receivedStr = formatBytes(received)
      const totalStr = formatBytes(total)
      process.stdout.write(`  Progress: ${percent}% (${receivedStr} / ${totalStr})\n`)
    }
  }, { allowPlaintext, minBytesPerSec, referenceBytesPerSec, expectedBytes })

  console.log(`  Progress: 100% (${formatBytes(fs.statSync(filepath).size)})`)
  console.log('  Download complete!')

  let extracted = false
  if (doExtract && (filepath.endsWith('.tar.gz') || filepath.endsWith('.tgz'))) {
    console.log('  Extracting archive...')
    await extractTarGz(filepath, dest)
    // Clean up the downloaded archive
    try {
      fs.unlinkSync(filepath)
    } catch (err) {
      // Ignore cleanup errors
    }
    extracted = true
    console.log('  Extraction complete!')
  }

  return { filepath, extracted }
}

/**
 * Phin replacement - simple promisified HTTP client
 * @param {object} options - Request options
 * @param {string} options.url - URL to fetch
 * @param {number} options.timeout - Request timeout (default: 15000)
 * @returns {Promise<{body: Buffer, statusCode: number, headers: object}>}
 */
async function phin (options) {
  const { url, timeout = 15000 } = options
  const body = await httpGet(url, timeout)

  return {
    body: Buffer.from(body),
    statusCode: 200,
    headers: {}
  }
}

phin.promisified = phin

module.exports = {
  httpGet,
  isHttpsUrl,
  resolveLocation,
  shouldRefusePlaintext,
  MAX_REDIRECTS,
  httpDownload,
  sha256File,
  extractTarGz,
  download,
  phin,
  applyProxy,
  formatBytes,
  GITHUB_PROXY
}

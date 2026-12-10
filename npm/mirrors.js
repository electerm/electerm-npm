/**
 * Mirror selection for the electerm binary download.
 *
 * electerm.org offers every desktop release asset from several mirrors
 * (GitHub, R2, gh-proxy, SourceForge, AtomGit). This module builds those mirror
 * URLs for a resolved asset, probes each one with a small ranged GET to measure
 * real throughput, and returns them fastest-first so the installer downloads
 * from the quickest reachable source and falls back to the next on failure.
 * Every download is checked against a published SHA-256 before it reaches the
 * extractor: electerm.org's per-asset sidecar, or AtomGit's own checksum.json
 * when the bytes come from AtomGit.
 *
 * Env controls:
 *   ELECTERM_MIRROR        auto (default) | off | github | r2 | gh-proxy |
 *                          sourceforge | atomgit. `auto` probes and falls back,
 *                          `off` is GitHub only, a named mirror is strict.
 *                          `sourceforge` is opt-in: it serves plain HTTP inside
 *                          its own redirect chain, so `auto` never picks it.
 *   ELECTERM_MIRROR_SAMPLE_KB   sample size per probe (default 512)
 *   ELECTERM_MIRROR_TIMEOUT     per-probe timeout in ms (default 8000)
 *   GITHUB_PROXY           legacy proxy: tries the proxied GitHub URL first and
 *                          skips probing, keeping the other mirrors as fallback.
 *                          ELECTERM_MIRROR takes precedence over it.
 */

const https = require('https')
const http = require('http')
const fs = require('fs')
const {
  download,
  formatBytes,
  httpGet,
  isHttpsUrl,
  resolveLocation,
  sha256File,
  shouldRefusePlaintext,
  MAX_REDIRECTS
} = require('./utils')

const MIRROR_KEYS = ['github', 'r2', 'gh-proxy', 'sourceforge', 'atomgit']

const GZIP_MAGIC = [0x1f, 0x8b]

// electerm.org publishes a `sha256sum`-format sidecar per release asset, written
// by the same job that writes the release info this installer reads, so an asset
// listed in the release info always has its checksum published alongside it.
const CHECKSUM_BASE = 'https://electerm.org/sha256/'
const SHA256_HEX = /^[a-f0-9]{64}$/i

/**
 * Build the mirror candidate URLs for a release asset, mirroring the URL
 * patterns electerm.org uses in bin/data.js. Only desktop assets are handled
 * here (the npm installer never installs Android APKs).
 *
 * @param {{name?: string, browser_download_url: string}} asset
 * @param {object} env
 * @returns {Array<{key: string, label: string, url: string, allowPlaintext?: boolean, optIn?: boolean}>}
 */
function buildMirrorUrls (asset, env = process.env) {
  const url = asset.browser_download_url
  const parts = url.split('/')
  const file = parts[parts.length - 1]
  const tag = parts[parts.length - 2]

  const proxy = (env.GITHUB_PROXY || '').replace(/\/+$/, '')
  // Same rule as applyProxy: only github.com URLs are proxied
  const githubUrl = proxy && url.includes('github.com')
    ? `${proxy}/${url.startsWith('http') ? url : 'https://' + url}`
    : url

  return [
    { key: 'github', label: 'GitHub', url: githubUrl },
    { key: 'r2', label: 'R2 (electerm CDN)', url: `https://r2.electerm.org/r/${file}` },
    { key: 'gh-proxy', label: 'gh-proxy (mirror.electerm.org)', url: `https://mirror.electerm.org/${url}` },
    // SourceForge downgrades to plain HTTP inside its own redirect chain, so it
    // is opt-in: `auto` never picks it, it only runs when pinned, and it is the
    // one mirror allowed to deliver over http (with a warning).
    {
      key: 'sourceforge',
      label: 'SourceForge (opt-in, plain HTTP)',
      url: `https://master.dl.sourceforge.net/project/electerm.mirror/${tag}/${file}?viasf=1`,
      allowPlaintext: true,
      optIn: true
    },
    { key: 'atomgit', label: 'AtomGit (CN)', url: `https://atomgit.com/electerm/electerm/releases/download/${tag}/${file}` }
  ]
}

/**
 * Probe one mirror with a small ranged GET, following redirects, measuring
 * time-to-first-byte and throughput over the sample. Aborts as soon as the
 * sample is received so a mirror that ignores Range does not stream the whole
 * file. Never rejects: a failed probe resolves with ok:false, a probe that only
 * received part of the sample keeps ok:true (usable as a last-resort fallback)
 * but reports complete:false so it cannot rank above a mirror with a full
 * sample.
 *
 * @returns {Promise<{ok: boolean, ttfb: number, ms: number, bytes: number, totalSize: number}>}
 */
function probeMirror (url, {
  sampleBytes = 512 * 1024,
  timeout = 8000,
  totalSize = 0,
  originUrl = url,
  allowPlaintext = false
} = {}) {
  return new Promise((resolve) => {
    const start = Date.now()
    let ttfb = 0
    let received = 0
    // true once a response reported a size of its own (Content-Range /
    // Content-Length); until then `totalSize` is only the caller's guess
    let sizeKnown = false
    // the size this hop announced, kept for the deadline/timeout exits that have
    // no `total` argument of their own
    let announcedTotal = 0
    let settled = false
    let activeReq = null

    // `timeout` is the socket idle timeout, which a trickling mirror never hits;
    // the same budget is therefore also enforced as a wall-clock deadline.
    const deadline = setTimeout(() => {
      if (activeReq) activeReq.destroy()
      finish(received > 0)
    }, Math.max(timeout, 1))
    if (deadline.unref) deadline.unref()

    // `ok` keeps a mirror usable as a last-resort fallback, but only a probe that
    // received the whole sample has a trustworthy rate: `complete` decides who is
    // allowed to rank above whom. `sizeKnown` tells the caller whether the
    // reported `totalSize` is real or just its own guess.
    const finish = (usable, total) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      resolve({
        ok: usable && received > 0,
        complete: received >= sampleBytes,
        ttfb,
        ms: Date.now() - start,
        bytes: received,
        totalSize: total || announcedTotal || totalSize,
        sizeKnown
      })
    }

    const request = (u, redirects) => {
      const client = isHttpsUrl(u) ? https : http
      let req
      // Tear this hop down instead of draining it: a mirror that keeps the body
      // open (an endless error page, a redirect body that never ends) would
      // otherwise leave its socket — and the whole install — alive after the
      // probe or the download has already finished.
      const abandon = (res) => {
        if (res) res.on('error', () => {})
        if (req) req.destroy()
      }
      try {
        req = client.get(u, {
          headers: { Range: `bytes=0-${sampleBytes - 1}` },
          timeout
        }, (res) => {
          const code = res.statusCode
          if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
            if (redirects >= MAX_REDIRECTS) {
              abandon(res)
              return finish(false)
            }
            let loc
            try {
              loc = resolveLocation(u, res.headers.location)
            } catch (err) {
              abandon(res)
              return finish(false)
            }
            // a hop that downgrades to plain http is refused, not just a body
            if (shouldRefusePlaintext(originUrl, loc, { allowPlaintext })) {
              abandon(res)
              return finish(false)
            }
            abandon(res)
            return request(loc, redirects + 1)
          }
          if (code !== 200 && code !== 206) {
            abandon(res)
            return finish(false)
          }
          if (shouldRefusePlaintext(originUrl, u, { allowPlaintext })) {
            abandon(res)
            return finish(false)
          }
          // Content-Range: bytes 0-511/12345678 -> real total size. A 200 means
          // the mirror ignored Range and is sending the whole file, so its
          // Content-Length is the real size (a mismatch can then be detected
          // before downloading it for real).
          let total = totalSize
          const cr = res.headers['content-range']
          if (cr) {
            const m = String(cr).match(/\/(\d+)\s*$/)
            if (m) {
              total = parseInt(m[1], 10)
              announcedTotal = total
              sizeKnown = true
            }
          } else if (code === 200) {
            const cl = parseInt(res.headers['content-length'] || '0', 10)
            if (cl > 0) {
              total = cl
              announcedTotal = cl
              sizeKnown = true
            }
          }
          res.on('data', (chunk) => {
            if (!ttfb) ttfb = Date.now() - start
            received += chunk.length
            if (received >= sampleBytes) {
              finish(true, total)
              req.destroy()
            }
          })
          res.on('end', () => finish(true, total))
          res.on('error', () => finish(received > 0, total))
        })
      } catch (err) {
        // e.g. a redirect to a non-http(s) scheme: unusable mirror, not fatal
        return finish(received > 0)
      }
      activeReq = req
      req.on('timeout', () => {
        req.destroy()
        finish(received > 0)
      })
      req.on('error', () => finish(received > 0))
    }

    try {
      request(url, 0)
    } catch (err) {
      finish(false)
    }
  })
}

/**
 * Seconds the sample was actually transferred in. The lower bound keeps a
 * single fast chunk (one 512 KB packet, sub-millisecond ttfb) from being scored
 * as hundreds of MB/s, which would then set an impossible floor for the
 * download watchdog.
 * @param {{ms: number, ttfb: number}} result - Probe result
 * @returns {number} Seconds, at least 0.05
 */
function rateWindow (result) {
  return Math.max((result.ms - result.ttfb) / 1000, 0.05)
}

/**
 * Estimated time (ms) to fetch the whole file from a mirror, combining latency
 * and measured throughput. Lower is better; a failed probe ranks last.
 */
function scoreResult (r) {
  if (!r || !r.ok || !r.bytes) return Infinity
  const windowMs = Math.max(r.ms - r.ttfb, 1)
  const bytesPerMs = r.bytes / windowMs
  const total = r.totalSize || r.bytes
  return r.ttfb + total / bytesPerMs
}

/**
 * Order probe entries: mirrors with a full sample first (fastest estimate
 * first), then mirrors that only delivered part of the sample (unreliable rate,
 * usable as fallback), then the ones that failed. Stable, so equally-ranked
 * entries keep their original relative order.
 * @param {Array<{candidate: object, result: object}>} entries
 */
function rankMirrors (entries) {
  return entries
    .map(e => {
      const r = e.result || {}
      return {
        candidate: e.candidate,
        score: scoreResult(r),
        complete: r.complete === true && r.ok === true
      }
    })
    .sort((a, b) => {
      if (a.complete !== b.complete) return a.complete ? -1 : 1
      if (a.score === b.score) return 0
      return a.score < b.score ? -1 : 1
    })
    .map(e => e.candidate)
}

/**
 * Read the first `length` bytes of a file (fewer if the file is shorter).
 * @param {string} filepath - File to read
 * @param {number} length - Bytes to read
 * @returns {Buffer} Bytes read
 */
function readHead (filepath, length) {
  const buf = Buffer.alloc(length)
  const fd = fs.openSync(filepath, 'r')
  try {
    const read = fs.readSync(fd, buf, 0, length, 0)
    return buf.subarray(0, read)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Parse a `sha256sum`-format sidecar: "<64 hex>  <asset name>". The name must
 * match the asset being installed, so a checksum published for a different file
 * can never be applied to this one.
 * @param {string} text - Sidecar body
 * @param {string} name - Release asset name it must describe
 * @returns {string} Lowercase hex digest
 */
function parseChecksum (text, name) {
  const fields = String(text).trim().split(/\s+/)
  if (fields.length !== 2 || fields[1] !== name || !SHA256_HEX.test(fields[0])) {
    throw new Error(`Missing SHA-256 checksum for ${name}`)
  }
  return fields[0].toLowerCase()
}

/**
 * Parse AtomGit's `checksum.json` release asset: a map of asset name to hex
 * digest, written by the electerm workflow that syncs the release to AtomGit.
 * @param {string} text - JSON body
 * @param {string} name - Release asset name to look up
 * @returns {string} Lowercase hex digest
 */
function parseChecksumJson (text, name) {
  let map
  try {
    map = JSON.parse(text)
  } catch (err) {
    throw new Error(`Missing SHA-256 checksum for ${name}`)
  }
  // own property only: an inherited key like "toString" is not a published digest
  const digest = map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, name)
    ? map[name]
    : undefined
  if (typeof digest !== 'string' || !SHA256_HEX.test(digest)) {
    throw new Error(`Missing SHA-256 checksum for ${name}`)
  }
  return digest.toLowerCase()
}

/**
 * URL of AtomGit's own checksum manifest for the release this asset belongs to.
 * @param {{browser_download_url: string}} asset - Release asset
 * @returns {string} checksum.json URL on atomgit.com
 */
function atomgitChecksumUrl (asset) {
  const parts = String((asset && asset.browser_download_url) || '').split('/')
  const tag = parts[parts.length - 2]
  // remote input that becomes a URL path segment
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error(`Refusing to fetch a checksum for an invalid release tag: "${tag}"`)
  }
  return `https://atomgit.com/electerm/electerm/releases/download/${tag}/checksum.json`
}

/**
 * Fetch the published SHA-256 of a release asset, from the source that belongs
 * to the mirror serving it: AtomGit publishes its own `checksum.json`, every
 * other mirror is checked against electerm.org's per-asset sidecar. Both are
 * https, and neither is the URL that serves the archive itself.
 * @param {{name: string, browser_download_url: string}} asset - Release asset
 * @param {object} opts - Options
 * @param {string} opts.mirror - Mirror key the bytes will come from
 * @param {function} opts.httpGetFn - Injectable metadata fetcher
 * @returns {Promise<string>} Lowercase hex digest
 */
async function fetchChecksum (asset, opts = {}) {
  const name = String((asset && asset.name) || '').trim()
  // The name is remote input and becomes a URL path segment
  if (!/^[\w.-]+$/.test(name)) {
    throw new Error(`Refusing to fetch a checksum for an unsafe asset name: "${name}"`)
  }
  const atomgit = opts.mirror === 'atomgit'
  const url = atomgit ? atomgitChecksumUrl(asset) : `${CHECKSUM_BASE}${name}.checksum`
  const get = opts.httpGetFn || httpGet
  let body
  try {
    body = await get(url, 15000)
  } catch (err) {
    throw new Error(`Could not fetch the SHA-256 checksum for ${name}: ${err.message}`)
  }
  return atomgit ? parseChecksumJson(body, name) : parseChecksum(body, name)
}

/**
 * Verify a downloaded asset before it reaches the extractor. A mirror that
 * serves a truncated file, an HTML error page or a different build must fail
 * here, so the caller moves on to the next mirror instead of installing it.
 * The SHA-256 is the real check; size and the gzip magic are kept as cheap
 * early exits that reject an obvious error page without hashing 150 MB. Release
 * assets here are tarballs and `.dmg` disk images; a `.dmg` gets no header check,
 * since not every build writes a UDIF trailer to look for.
 *
 * @param {string} filepath - Downloaded file
 * @param {{size?: number, sha256?: string}} asset - Release asset it should match
 * @returns {Promise<number>} File size in bytes
 */
async function verifyDownload (filepath, asset = {}) {
  let stat
  try {
    stat = fs.statSync(filepath)
  } catch (err) {
    throw new Error(`downloaded file is missing: ${err.message}`)
  }
  if (!stat.size) throw new Error('downloaded file is empty')
  if (asset.size && stat.size !== asset.size) {
    throw new Error(`size mismatch: got ${stat.size} bytes, expected ${asset.size}`)
  }
  if (/\.(tar\.gz|tgz)$/.test(filepath)) {
    const head = readHead(filepath, GZIP_MAGIC.length)
    if (head[0] !== GZIP_MAGIC[0] || head[1] !== GZIP_MAGIC[1]) {
      throw new Error('not a gzip archive (mirror returned an error page?)')
    }
  }
  if (asset.sha256) {
    const expected = String(asset.sha256).toLowerCase()
    const digest = await sha256File(filepath)
    if (digest !== expected) {
      throw new Error(`sha256 mismatch: got ${digest}, expected ${expected}`)
    }
  }
  return stat.size
}

/**
 * Resolve the ordered list of mirror candidates to try for an asset.
 * Honors ELECTERM_MIRROR / GITHUB_PROXY; probes in parallel in auto mode.
 * A forced mirror is strict: only that mirror is returned, so an explicit
 * choice is never overridden by a silent fallback to another host. `probe` is
 * injectable for tests.
 * @returns {Promise<Array<{key: string, label: string, url: string}> & {expectedSize?: number}>}
 *   Fastest-first candidates. `expectedSize` is the size a download should be
 *   verified against: the release metadata, or the size every mirror agreed on
 *   when the metadata turned out to be stale.
 */
async function selectDownloadOrder (asset, opts = {}) {
  const env = opts.env || process.env
  const log = opts.log || (() => {})
  const probe = opts.probe || probeMirror
  const requestedKB = opts.sampleKB || parseInt(env.ELECTERM_MIRROR_SAMPLE_KB, 10) || 512
  // Clamp: a huge sample would stream whole assets five times over
  const sampleKB = Math.min(Math.max(requestedKB, 1), 8192)
  const sampleBytes = Math.min(sampleKB * 1024, asset.size || sampleKB * 1024)
  // Clamp: a typo like 600000 would stall every install for 10 minutes
  const timeout = Math.min(Math.max(opts.timeout || parseInt(env.ELECTERM_MIRROR_TIMEOUT, 10) || 8000, 1000), 60000)

  const candidates = buildMirrorUrls(asset, env)
  const github = candidates[0]
  const explicit = String(env.ELECTERM_MIRROR || '').trim().toLowerCase()

  // `off` keeps the historical GitHub-only behaviour.
  if (explicit === 'off') return [github]

  if (explicit && explicit !== 'auto') {
    const pinned = candidates.find(c => c.key === explicit)
    if (!pinned) {
      // Silently falling back to auto would downgrade a deliberate trust choice
      // (a typo like "r2," or "gitbub") without the user noticing.
      throw new Error(
        `Unknown ELECTERM_MIRROR="${explicit}". Use one of: ${MIRROR_KEYS.join(', ')}, auto, off.`
      )
    }
    return [pinned]
  }

  if (env.GITHUB_PROXY && env.GITHUB_PROXY.slice(0, 6).toLowerCase() !== 'https:') {
    log('  Warning: GITHUB_PROXY is not https, that hop is plaintext by your choice')
  }

  // GITHUB_PROXY is a preference for proxied GitHub, not a restriction: use it
  // first without probing, but keep the mirrors as fallback so an existing
  // install still succeeds when the proxy is down.
  if (explicit !== 'auto' && env.GITHUB_PROXY) {
    const proxied = github.url !== asset.browser_download_url
    log(proxied
      ? '  GITHUB_PROXY is set: using proxied GitHub first, mirrors as fallback'
      : '  GITHUB_PROXY is set: using GitHub first, mirrors as fallback')
    return [github, ...candidates.slice(1).filter(c => !c.optIn)]
  }

  // Opt-in mirrors (plaintext hosts) are never used implicitly: they only run
  // when pinned, so a default install never fetches a binary over http.
  const probeable = candidates.filter(c => !c.optIn)
  log('  Probing mirrors for fastest download...')
  const entries = await Promise.all(probeable.map(async candidate => {
    try {
      const result = await probe(candidate.url, {
        sampleBytes,
        timeout,
        totalSize: asset.size,
        originUrl: candidate.url,
        allowPlaintext: candidate.allowPlaintext === true
      })
      return { candidate, result: result || { ok: false, ttfb: 0, ms: 0, bytes: 0, totalSize: asset.size } }
    } catch (err) {
      // probeMirror never rejects by contract; keep a custom/broken probe from
      // taking the whole install down with it.
      log(`    ${candidate.label}: probe failed (${err.message})`)
      return { candidate, result: { ok: false, ttfb: 0, ms: 0, bytes: 0, totalSize: asset.size } }
    }
  }))
  // answering mirrors that also reported a usable size (a 200 without
  // Content-Length / Content-Range knows nothing about the file size)
  let sizeAnswers = 0
  // Mirrors that answered with a size different from the release metadata
  const suspects = []
  for (const { candidate, result } of entries) {
    if (!result.ok || !result.bytes) {
      log(`    ${candidate.label}: unavailable`)
      continue
    }
    const size = result.totalSize || 0
    // A mirror that answered without a size of its own proves nothing about the
    // release size, so it must not count as agreeing with it (`sizeKnown` is
    // absent on injected probes, which are trusted to report what they mean).
    if (size && result.sizeKnown !== false) sizeAnswers++
    // The measured rate is also the reference for the download watchdog: a
    // mirror that is fast here and throttles afterwards must not be allowed to
    // crawl for hours (a fixed floor cannot tell a throttled mirror from a slow
    // link). A partial sample has no trustworthy rate, so it is not attached.
    if (result.complete === true) {
      const secs = rateWindow(result)
      candidate.measuredBps = Math.round(result.bytes / secs)
    }
    if (asset.size && size && size !== asset.size) {
      suspects.push({ candidate, result, size })
      continue
    }
    const secs = rateWindow(result)
    log(`    ${candidate.label}: ${formatBytes(result.bytes / secs)}/s, ttfb ${result.ttfb}ms`)
  }

  // Every mirror that answered reports a different size than the release
  // metadata. If they also agree with each other, the metadata is the stale
  // part — several independent hosts serving one size is better evidence than a
  // single JSON field — so trust them, verify against their size, and say so.
  // If they disagree with each other too, none of them can be trusted: fall back
  // to GitHub, the canonical source the release info describes, instead of
  // failing before trying anything. One answer is never enough to blame the
  // metadata: that mirror may simply be broken (error page, bad Content-Range).
  let expectedSize = asset.size
  let contradictory = false
  if (sizeAnswers >= 2 && suspects.length === sizeAnswers) {
    const sizes = [...new Set(suspects.map(s => s.size))]
    if (sizes.length > 1) {
      contradictory = true
      log(`  Warning: mirrors report contradictory sizes (${sizes.join(', ')}), none matching the release metadata (${asset.size} bytes).`)
      log(`  Falling back to ${candidates[0].label}, the canonical source of the release.`)
    } else {
      expectedSize = sizes[0]
      log(`  Warning: every mirror reports ${expectedSize} bytes, the release metadata says ${asset.size}.`)
      log('  The published release info looks stale; downloads are verified against the mirror size.')
    }
  }
  // A suspect is only dropped when another mirror vouched for the metadata size.
  // With a single answer there is no such evidence — the header itself may be
  // wrong (an error page, a bad Content-Range) — so that mirror is kept as a last
  // resort and the real download decides: verification still uses the metadata
  // size, so a genuinely stale mirror is rejected there for the cost of one
  // attempt, while a good mirror behind a broken probe header still works.
  let lastResort = null
  for (const { candidate, result, size } of suspects) {
    const secs = rateWindow(result)
    const rate = `${formatBytes(result.bytes / secs)}/s, ttfb ${result.ttfb}ms`
    if (expectedSize === size) {
      log(`    ${candidate.label}: ${rate}`)
      continue
    }
    if (sizeAnswers === 1) {
      lastResort = candidate
      log(`    ${candidate.label}: ${rate} (reports ${size} bytes, metadata says ${asset.size}; last resort)`)
      continue
    }
    // A mirror serving a different-length file is stale (or wrong): downloading
    // 90-150 MB from it would only be rejected later by verifyDownload, so it is
    // dropped whenever another mirror reports the right size.
    result.ok = false
    result.stale = true
    log(`    ${candidate.label}: wrong file size (${size} vs ${asset.size})`)
  }
  const usable = entries.filter(e => !e.result.stale)
  const ordered = rankMirrors(usable)
  if (contradictory && !ordered.includes(candidates[0])) {
    // every mirror that answered is contradicted; GitHub stays as the one source
    // the release info is supposed to describe (its own answer may be missing
    // because the probe failed, which is not evidence either way)
    ordered.unshift(candidates[0])
  }
  if (lastResort) {
    // its measured speed ranks it first, but it must only be tried after the
    // mirrors that were actually verified against the release metadata
    const at = ordered.indexOf(lastResort)
    if (at !== -1) ordered.splice(at, 1)
    ordered.push(lastResort)
  }
  // Verification target for this order: the metadata size, or the size every
  // mirror agreed on when the metadata turned out to be stale.
  ordered.expectedSize = expectedSize
  return ordered
}

/**
 * Download an asset from the fastest reachable mirror, falling back to the
 * next candidate when a download fails, its checksum source cannot be read, or
 * it delivers a file that does not match the release asset (SHA-256, size, gzip
 * magic). Returns the download result plus the mirror used.
 */
async function downloadFromMirrors (asset, dest, opts = {}) {
  const log = opts.log || console.log
  const doDownload = opts.downloadFn || download
  const doVerify = opts.verifyFn || verifyDownload
  const doChecksum = opts.checksumFn || fetchChecksum
  const ordered = await selectDownloadOrder(asset, { ...opts, log })
  // Verify against the size selectDownloadOrder reports: normally the release
  // metadata, or the size every mirror agreed on when that metadata is stale.
  const expectedSize = ordered.expectedSize || asset.size
  // One fetch per checksum source: AtomGit publishes its own manifest, the other
  // mirrors share electerm.org's per-asset sidecar.
  const digests = new Map()
  const digestFor = async (candidate) => {
    const source = candidate.key === 'atomgit' ? 'atomgit' : 'electerm.org'
    if (!digests.has(source)) {
      digests.set(source, await doChecksum(asset, { ...opts, mirror: candidate.key }))
    }
    return digests.get(source)
  }
  let lastErr
  for (const [i, candidate] of ordered.entries()) {
    try {
      // Before this mirror is downloaded from: no digest, no download. A source
      // that cannot be read only rules out the mirrors that depend on it.
      const sha256 = await digestFor(candidate)
      const expectedAsset = { ...asset, size: expectedSize, sha256 }
      log(`  Using mirror: ${candidate.label}`)
      log(`  URL: ${candidate.url}`)
      if (candidate.allowPlaintext) {
        log('  Note: this mirror serves plain HTTP; content is checked against the published SHA-256')
      }
      const res = await doDownload(candidate.url, dest, {
        extract: false,
        displayName: asset.name,
        proxy: false,
        allowPlaintext: candidate.allowPlaintext === true,
        // what the probe measured for this mirror: the downloader aborts it if
        // the live rate collapses far below that instead of crawling for hours
        referenceBytesPerSec: candidate.measuredBps || 0,
        // the expected size also drives the "would this ever finish" budget when
        // the mirror answers with a chunked body that announces no length
        expectedBytes: expectedAsset.size || 0
      })
      try {
        log('  Verifying SHA-256...')
        await doVerify(res.filepath, expectedAsset)
      } catch (err) {
        // Don't leave a wrong file behind for the next mirror or the extractor
        try {
          fs.unlinkSync(res.filepath)
        } catch (e) {
          // Ignore cleanup errors
        }
        throw err
      }
      return { ...res, mirror: candidate.key, url: candidate.url }
    } catch (err) {
      lastErr = err
      const more = i < ordered.length - 1
      log(`  Mirror ${candidate.label} failed: ${err.message}${more ? '; trying next...' : ''}`)
    }
  }
  throw lastErr || new Error('All mirrors failed')
}

// ---------------------------------------------------------------------------
// CLI: `node npm/mirrors.js` — probe mirrors for this machine's asset
// ---------------------------------------------------------------------------

async function cli () {
  const os = require('os')
  const { phin } = require('./utils')
  const {
    getDownloadTarget,
    isWindows7OrEarlier,
    isMacOS10,
    isLinuxLegacy
  } = require('./install')

  const homepage = 'https://electerm.org'
  const res = await phin({ url: `${homepage}/data/electerm-github-release.json?_=${Date.now()}`, timeout: 20000 })
  const release = JSON.parse(res.body.toString()).release

  const plat = os.platform()
  const arch = os.arch()
  const target = getDownloadTarget(plat, arch, {
    win7: isWindows7OrEarlier(plat, os.release()),
    mac10: isMacOS10(plat, os.release()),
    legacy: isLinuxLegacy(plat)
  })
  if (target.type === 'unsupported') {
    console.error(target.reason)
    process.exit(1)
  }
  const asset = release.assets.find(a => a.name.endsWith(target.filePattern))
  if (!asset) {
    console.error(`No release asset for pattern: ${target.filePattern}`)
    process.exit(1)
  }

  console.log(`Asset: ${asset.name} (${formatBytes(asset.size)})`)
  const ordered = await selectDownloadOrder(asset, {
    log: console.log,
    env: { ...process.env, ELECTERM_MIRROR: 'auto' }
  })
  console.log('\nFastest first:')
  ordered.forEach((c, i) => console.log(`  ${i + 1}. ${c.label}  ${c.url}`))
}

module.exports = {
  MIRROR_KEYS,
  buildMirrorUrls,
  probeMirror,
  scoreResult,
  rankMirrors,
  parseChecksum,
  parseChecksumJson,
  atomgitChecksumUrl,
  fetchChecksum,
  verifyDownload,
  selectDownloadOrder,
  downloadFromMirrors
}

if (require.main === module) {
  cli().catch(err => {
    console.error(err.message)
    process.exit(1)
  })
}

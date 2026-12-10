/**
 * Mirror selection for the electerm binary download.
 *
 * electerm.org offers every desktop release asset from several mirrors
 * (GitHub, R2, gh-proxy, SourceForge, AtomGit). This module builds those mirror
 * URLs for a resolved asset, probes each one with a small ranged GET to measure
 * real throughput, and returns them fastest-first so the installer downloads
 * from the quickest reachable source and falls back to the next on failure.
 *
 * Env controls:
 *   ELECTERM_MIRROR        auto (default) | off | github | r2 | gh-proxy |
 *                          sourceforge | atomgit
 *   ELECTERM_MIRROR_SAMPLE_KB   sample size per probe (default 512)
 *   ELECTERM_MIRROR_TIMEOUT     per-probe timeout in ms (default 8000)
 *   GITHUB_PROXY           explicit proxy: forces the proxied GitHub URL first
 *                          and skips probing (an explicit override wins).
 */

const https = require('https')
const http = require('http')
const { download, formatBytes } = require('./utils')

const MIRROR_KEYS = ['github', 'r2', 'gh-proxy', 'sourceforge', 'atomgit']

/**
 * Build the mirror candidate URLs for a release asset, mirroring the URL
 * patterns electerm.org uses in bin/data.js. Only desktop assets are handled
 * here (the npm installer never installs Android APKs).
 *
 * @param {{name?: string, browser_download_url: string}} asset
 * @param {object} env
 * @returns {Array<{key: string, label: string, url: string}>}
 */
function buildMirrorUrls (asset, env = process.env) {
  const url = asset.browser_download_url
  const parts = url.split('/')
  const file = parts[parts.length - 1]
  const tag = parts[parts.length - 2]

  const proxy = (env.GITHUB_PROXY || '').replace(/\/+$/, '')
  const githubUrl = proxy
    ? `${proxy}/${url.startsWith('http') ? url : 'https://' + url}`
    : url

  return [
    { key: 'github', label: 'GitHub', url: githubUrl },
    { key: 'r2', label: 'R2 (electerm CDN)', url: `https://r2.electerm.org/r/${file}` },
    { key: 'gh-proxy', label: 'gh-proxy (mirror.electerm.org)', url: `https://mirror.electerm.org/${url}` },
    { key: 'sourceforge', label: 'SourceForge', url: `https://master.dl.sourceforge.net/project/electerm.mirror/${tag}/${file}?viasf=1` },
    { key: 'atomgit', label: 'AtomGit (CN)', url: `https://atomgit.com/electerm/electerm/releases/download/${tag}/${file}` }
  ]
}

/**
 * Probe one mirror with a small ranged GET, following redirects, measuring
 * time-to-first-byte and throughput over the sample. Aborts as soon as the
 * sample is received so a mirror that ignores Range does not stream the whole
 * file. Never rejects: a failed/timed-out probe resolves with ok:false so it
 * can still be used as a last-resort fallback.
 *
 * @returns {Promise<{ok: boolean, ttfb: number, ms: number, bytes: number, totalSize: number}>}
 */
function probeMirror (url, { sampleBytes = 512 * 1024, timeout = 8000, totalSize = 0 } = {}) {
  return new Promise((resolve) => {
    const start = Date.now()
    let ttfb = 0
    let received = 0
    let settled = false

    const finish = (ok, total) => {
      if (settled) return
      settled = true
      resolve({ ok, ttfb, ms: Date.now() - start, bytes: received, totalSize: total || totalSize })
    }

    const request = (u, redirects) => {
      const client = u.startsWith('https') ? https : http
      const req = client.get(u, { headers: { Range: `bytes=0-${sampleBytes - 1}` }, timeout }, (res) => {
        const code = res.statusCode
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume()
          if (redirects >= 5) return finish(false)
          let loc = res.headers.location
          if (!/^https?:\/\//.test(loc)) {
            const p = new URL(u)
            loc = `${p.protocol}//${p.host}${loc}`
          }
          return request(loc, redirects + 1)
        }
        if (code !== 200 && code !== 206) {
          res.resume()
          return finish(false)
        }
        // Content-Range: bytes 0-511/12345678 -> real total size
        let total = totalSize
        const cr = res.headers['content-range']
        if (cr) {
          const m = String(cr).match(/\/(\d+)\s*$/)
          if (m) total = parseInt(m[1], 10)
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
      req.on('timeout', () => {
        req.destroy()
        finish(received > 0)
      })
      req.on('error', () => finish(received > 0))
    }

    request(url, 0)
  })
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
 * Order probe entries fastest-first. Stable, so equally-ranked (e.g. all
 * failed) mirrors keep their original relative order.
 * @param {Array<{candidate: object, result: object}>} entries
 */
function rankMirrors (entries) {
  return entries
    .map(e => ({ candidate: e.candidate, score: scoreResult(e.result) }))
    .sort((a, b) => a.score - b.score)
    .map(e => e.candidate)
}

/**
 * Resolve the ordered list of mirror candidates to try for an asset.
 * Honors ELECTERM_MIRROR / GITHUB_PROXY; probes in parallel in auto mode.
 * `probe` is injectable for tests.
 * @returns {Promise<Array<{key: string, label: string, url: string}>>}
 */
async function selectDownloadOrder (asset, opts = {}) {
  const env = opts.env || process.env
  const log = opts.log || (() => {})
  const probe = opts.probe || probeMirror
  const sampleBytes = (opts.sampleKB || parseInt(env.ELECTERM_MIRROR_SAMPLE_KB, 10) || 512) * 1024
  const timeout = opts.timeout || parseInt(env.ELECTERM_MIRROR_TIMEOUT, 10) || 8000

  const candidates = buildMirrorUrls(asset, env)
  const github = candidates[0]
  const mode = String(env.ELECTERM_MIRROR || (env.GITHUB_PROXY ? 'github' : 'auto')).toLowerCase()

  if (mode === 'off') return [github]

  if (mode !== 'auto') {
    const forced = candidates.find(c => c.key === mode)
    if (forced) return [forced, ...candidates.filter(c => c.key !== mode)]
    log(`  Unknown ELECTERM_MIRROR="${mode}", falling back to auto`)
  }

  log('  Probing mirrors for fastest download...')
  const entries = await Promise.all(candidates.map(async candidate => {
    const result = await probe(candidate.url, { sampleBytes, timeout, totalSize: asset.size })
    return { candidate, result }
  }))
  for (const { candidate, result } of entries) {
    if (result.ok && result.bytes) {
      const secs = Math.max((result.ms - result.ttfb) / 1000, 0.001)
      log(`    ${candidate.label}: ${formatBytes(result.bytes / secs)}/s, ttfb ${result.ttfb}ms`)
    } else {
      log(`    ${candidate.label}: unavailable`)
    }
  }
  return rankMirrors(entries)
}

/**
 * Download an asset from the fastest reachable mirror, falling back to the
 * next candidate on failure. Returns the download result plus the mirror used.
 */
async function downloadFromMirrors (asset, dest, opts = {}) {
  const log = opts.log || console.log
  const doDownload = opts.downloadFn || download
  const ordered = await selectDownloadOrder(asset, { ...opts, log })
  let lastErr
  for (const candidate of ordered) {
    try {
      log(`  Using mirror: ${candidate.label}`)
      const res = await doDownload(candidate.url, dest, {
        extract: false,
        displayName: asset.name,
        proxy: false
      })
      return { ...res, mirror: candidate.key, url: candidate.url }
    } catch (err) {
      lastErr = err
      log(`  Mirror ${candidate.label} failed: ${err.message}; trying next...`)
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
  selectDownloadOrder,
  downloadFromMirrors
}

if (require.main === module) {
  cli().catch(err => {
    console.error(err.message)
    process.exit(1)
  })
}

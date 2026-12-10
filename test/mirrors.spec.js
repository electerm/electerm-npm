/**
 * Unit tests for npm/mirrors.js — mirror URL construction, speed ranking,
 * env-driven selection, asset verification and download fallback.
 *
 * Everything here is offline: the probe, the downloader and the checksum fetch
 * are injected, except for the probe / real-downloader suites that run against a
 * local HTTP server. Two opt-in tests (ELECTERM_TEST_NETWORK=1) hit the real
 * mirrors and the published checksums.
 */

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const {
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
} = require('../npm/mirrors')
const { httpGet } = require('../npm/utils')

const asset = {
  name: 'electerm-6.3.6-linux-x64.tar.gz',
  browser_download_url: 'https://github.com/electerm/electerm/releases/download/v6.3.6/electerm-6.3.6-linux-x64.tar.gz',
  size: 125356511
}

// `sourceforge` is opt-in (plain HTTP), so auto mode never probes or uses it
const AUTO_KEYS = MIRROR_KEYS.filter(k => k !== 'sourceforge')

const noop = () => {}
const byKey = (candidates, key) => candidates.find(c => c.key === key)

const GZIP_HEAD = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00])
const gzipBytes = (n = 8) => Buffer.concat([GZIP_HEAD, Buffer.alloc(Math.max(n - GZIP_HEAD.length, 0))])
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'el-mirror-test-'))
const writeFile = (dir, name, bytes) => {
  const filepath = path.join(dir, name)
  fs.writeFileSync(filepath, bytes)
  return filepath
}
const sha256Of = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
// Every download is verified against a published digest, so offline tests inject
// the one the fixture payload actually has instead of fetching it
const checksumFor = (bytes) => async () => sha256Of(bytes)

/**
 * Start a local server, run `fn(port)` and always close it
 * @param {function} handler - (req, res) => void
 * @param {function} fn - (port) => Promise<void>
 */
async function withServer (handler, fn) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await fn(port)
  } finally {
    if (server.closeAllConnections) server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

describe('buildMirrorUrls', () => {
  it('builds every mirror with the electerm.org URL patterns', () => {
    const c = buildMirrorUrls(asset, {})
    assert.deepEqual(c.map(x => x.key), MIRROR_KEYS)
    assert.equal(byKey(c, 'github').url, asset.browser_download_url)
    assert.equal(byKey(c, 'r2').url, 'https://r2.electerm.org/r/electerm-6.3.6-linux-x64.tar.gz')
    assert.equal(byKey(c, 'gh-proxy').url, 'https://mirror.electerm.org/' + asset.browser_download_url)
    assert.equal(byKey(c, 'sourceforge').url, 'https://master.dl.sourceforge.net/project/electerm.mirror/v6.3.6/electerm-6.3.6-linux-x64.tar.gz?viasf=1')
    assert.equal(byKey(c, 'atomgit').url, 'https://atomgit.com/electerm/electerm/releases/download/v6.3.6/electerm-6.3.6-linux-x64.tar.gz')
  })

  it('handles mac .dmg assets', () => {
    const mac = {
      name: 'electerm-6.3.6-mac-arm64.dmg',
      browser_download_url: 'https://github.com/electerm/electerm/releases/download/v6.3.6/electerm-6.3.6-mac-arm64.dmg'
    }
    const c = buildMirrorUrls(mac, {})
    assert.equal(byKey(c, 'r2').url, 'https://r2.electerm.org/r/electerm-6.3.6-mac-arm64.dmg')
    assert.equal(byKey(c, 'sourceforge').url, 'https://master.dl.sourceforge.net/project/electerm.mirror/v6.3.6/electerm-6.3.6-mac-arm64.dmg?viasf=1')
  })

  it('proxies only the GitHub candidate when GITHUB_PROXY is set', () => {
    const c = buildMirrorUrls(asset, { GITHUB_PROXY: 'https://gh.example/' })
    assert.equal(byKey(c, 'github').url, 'https://gh.example/' + asset.browser_download_url)
    assert.equal(byKey(c, 'r2').url, 'https://r2.electerm.org/r/electerm-6.3.6-linux-x64.tar.gz')
    assert.equal(byKey(c, 'atomgit').url, 'https://atomgit.com/electerm/electerm/releases/download/v6.3.6/electerm-6.3.6-linux-x64.tar.gz')
  })

  it('does not proxy a non-github asset url', () => {
    const other = {
      name: 'x.tar.gz',
      browser_download_url: 'https://example.com/dl/x.tar.gz',
      size: 10
    }
    const c = buildMirrorUrls(other, { GITHUB_PROXY: 'https://gh.example' })
    assert.equal(byKey(c, 'github').url, 'https://example.com/dl/x.tar.gz')
  })
})

describe('scoreResult / rankMirrors', () => {
  const fast = { ok: true, complete: true, ttfb: 50, ms: 150, bytes: 524288, totalSize: 1e8 }
  const slow = { ok: true, complete: true, ttfb: 200, ms: 2000, bytes: 524288, totalSize: 1e8 }
  const dead = { ok: false, complete: false, ttfb: 0, ms: 8000, bytes: 0, totalSize: 1e8 }

  it('failed probes score Infinity', () => {
    assert.equal(scoreResult(dead), Infinity)
    assert.equal(scoreResult(null), Infinity)
  })

  it('a faster mirror scores lower', () => {
    assert.ok(scoreResult(fast) < scoreResult(slow))
  })

  it('orders fastest first and failed last', () => {
    const entries = [
      { candidate: { key: 'github' }, result: slow },
      { candidate: { key: 'sourceforge' }, result: dead },
      { candidate: { key: 'r2' }, result: fast }
    ]
    assert.deepEqual(rankMirrors(entries).map(c => c.key), ['r2', 'github', 'sourceforge'])
  })

  it('a full sample outranks a mirror that stalled after a fast burst', () => {
    const slowComplete = { ok: true, complete: true, ttfb: 300, ms: 3000, bytes: 524288, totalSize: 1e8 }
    const fastPartial = { ok: true, complete: false, ttfb: 10, ms: 100, bytes: 300000, totalSize: 1e8 }
    const entries = [
      { candidate: { key: 'stalled' }, result: fastPartial },
      { candidate: { key: 'slow' }, result: slowComplete }
    ]
    assert.deepEqual(rankMirrors(entries).map(c => c.key), ['slow', 'stalled'])
  })

  it('high-throughput beats low-latency for a large file', () => {
    // low latency but tiny throughput vs higher latency but far higher throughput
    const lowLatencySlow = { ok: true, complete: true, ttfb: 10, ms: 1010, bytes: 102400, totalSize: 1e8 }
    const highLatencyFast = { ok: true, complete: true, ttfb: 120, ms: 220, bytes: 524288, totalSize: 1e8 }
    assert.ok(scoreResult(highLatencyFast) < scoreResult(lowLatencySlow))
  })
})

describe('verifyDownload', () => {
  it('accepts a file whose size and gzip magic match', async () => {
    const dir = tmpDir()
    try {
      const bytes = gzipBytes(64)
      const filepath = writeFile(dir, 'electerm-6.3.6-linux-x64.tar.gz', bytes)
      assert.equal(await verifyDownload(filepath, { size: bytes.length }), bytes.length)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a truncated file', async () => {
    const dir = tmpDir()
    try {
      const filepath = writeFile(dir, 'electerm-6.3.6-linux-x64.tar.gz', gzipBytes(16))
      await assert.rejects(verifyDownload(filepath, { size: 1000 }), /size mismatch/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects an error page served with a 200', async () => {
    const dir = tmpDir()
    try {
      const html = Buffer.from('<html>not a release asset</html>')
      const filepath = writeFile(dir, 'electerm-6.3.6-linux-x64.tar.gz', html)
      await assert.rejects(verifyDownload(filepath, { size: html.length }), /not a gzip archive/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not gzip-check a .dmg', async () => {
    const dir = tmpDir()
    try {
      const bytes = Buffer.from('koly-trailer-dmg')
      const filepath = writeFile(dir, 'electerm-6.3.6-mac-arm64.dmg', bytes)
      assert.equal(await verifyDownload(filepath, { size: bytes.length }), bytes.length)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('only size-checks an asset that is not a tarball', async () => {
    const dir = tmpDir()
    try {
      // release assets are tarballs or .dmg images; anything else must not be
      // rejected for its header, only for its size
      const bytes = Buffer.from('not a gzip file at all')
      const filepath = writeFile(dir, 'electerm-6.3.6-win-x64.exe', bytes)
      assert.equal(await verifyDownload(filepath, { size: bytes.length }), bytes.length)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a missing or empty file', async () => {
    const dir = tmpDir()
    try {
      await assert.rejects(verifyDownload(path.join(dir, 'nope.tar.gz'), {}), /missing/)
      const empty = writeFile(dir, 'empty.tar.gz', Buffer.alloc(0))
      await assert.rejects(verifyDownload(empty, {}), /empty/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('skips the size check when the release asset has no size', async () => {
    const dir = tmpDir()
    try {
      const bytes = gzipBytes(32)
      const filepath = writeFile(dir, 'x.tar.gz', bytes)
      assert.equal(await verifyDownload(filepath, { name: 'x.tar.gz' }), bytes.length)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('accepts a file whose sha256 matches', async () => {
    const dir = tmpDir()
    try {
      const bytes = gzipBytes(4096)
      const filepath = writeFile(dir, 'x.tar.gz', bytes)
      assert.equal(await verifyDownload(filepath, { size: bytes.length, sha256: sha256Of(bytes) }), bytes.length)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a same-size file whose bytes differ', async () => {
    const dir = tmpDir()
    try {
      // the case size + gzip magic cannot catch: a different build of the same
      // length, or one altered byte inside an otherwise valid archive
      const good = gzipBytes(4096)
      const bad = Buffer.from(good)
      bad[bad.length - 1] ^= 0xff
      const filepath = writeFile(dir, 'x.tar.gz', bad)
      await assert.rejects(
        verifyDownload(filepath, { size: good.length, sha256: sha256Of(good) }),
        /sha256 mismatch/
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('compares the digest case-insensitively', async () => {
    const dir = tmpDir()
    try {
      const bytes = gzipBytes(64)
      const filepath = writeFile(dir, 'x.tar.gz', bytes)
      const upper = sha256Of(bytes).toUpperCase()
      assert.equal(await verifyDownload(filepath, { sha256: upper }), bytes.length)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('sha256-checks a .dmg too', async () => {
    const dir = tmpDir()
    try {
      const bytes = Buffer.from('koly-trailer-dmg')
      const filepath = writeFile(dir, 'electerm-6.3.6-mac-arm64.dmg', bytes)
      assert.equal(await verifyDownload(filepath, { sha256: sha256Of(bytes) }), bytes.length)
      await assert.rejects(verifyDownload(filepath, { sha256: 'a'.repeat(64) }), /sha256 mismatch/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a file it cannot read', async () => {
    const dir = tmpDir()
    try {
      const bytes = gzipBytes(64)
      const filepath = writeFile(dir, 'x.tar.gz', bytes)
      const digest = sha256Of(bytes)
      fs.rmSync(filepath)
      await assert.rejects(verifyDownload(filepath, { sha256: digest }), /missing/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('parseChecksum', () => {
  const name = 'electerm-6.3.6-linux-x64.tar.gz'
  const hex = 'a'.repeat(64)

  it('reads the sha256sum format', () => {
    assert.equal(parseChecksum(`${hex}  ${name}\n`, name), hex)
  })

  it('accepts a single space or a tab between the fields', () => {
    assert.equal(parseChecksum(`${hex} ${name}`, name), hex)
    assert.equal(parseChecksum(`${hex}\t${name}`, name), hex)
  })

  it('lowercases an uppercase digest', () => {
    assert.equal(parseChecksum(`${hex.toUpperCase()}  ${name}`, name), hex)
  })

  it('rejects a checksum published for another asset', () => {
    assert.throws(() => parseChecksum(`${hex}  electerm-6.3.6-win-x64.tar.gz`, name), /Missing SHA-256/)
  })

  it('rejects a malformed body', () => {
    for (const body of ['', '   ', hex, `${hex}  ${name}  extra`, `${hex} *${name}`, 'zz'.repeat(32) + `  ${name}`, `${hex}  `]) {
      assert.throws(() => parseChecksum(body, name), /Missing SHA-256/, `should reject: ${JSON.stringify(body)}`)
    }
  })

  it('rejects a digest that is not 64 hex characters', () => {
    assert.throws(() => parseChecksum(`${'a'.repeat(63)}  ${name}`, name), /Missing SHA-256/)
    assert.throws(() => parseChecksum(`${'a'.repeat(65)}  ${name}`, name), /Missing SHA-256/)
    assert.throws(() => parseChecksum(`sha256:${hex}  ${name}`, name), /Missing SHA-256/)
  })
})

describe('fetchChecksum', () => {
  const name = 'electerm-6.3.6-linux-x64.tar.gz'
  const hex = sha256Of(gzipBytes(64))

  it('fetches the published sidecar for the asset', async () => {
    const seen = []
    const httpGetFn = async (url, timeout) => {
      seen.push({ url, timeout })
      return `${hex}  ${name}\n`
    }
    assert.equal(await fetchChecksum({ name }, { httpGetFn }), hex)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, `https://electerm.org/sha256/${name}.checksum`)
    assert.ok(seen[0].timeout > 0)
  })

  it('reads the sidecar from a real HTTP server', async () => {
    await withServer((req, res) => {
      if (req.url !== `/sha256/${name}.checksum`) {
        res.writeHead(404)
        return res.end('nope')
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end(`${hex}  ${name}\n`)
    }, async (port) => {
      const httpGetFn = (url, timeout) => httpGet(url.replace('https://electerm.org', `http://127.0.0.1:${port}`), timeout)
      assert.equal(await fetchChecksum({ name }, { httpGetFn }), hex)
    })
  })

  it('fails before any download when the checksum is unavailable', async () => {
    const httpGetFn = async () => { throw new Error('HTTP 404: Not Found') }
    await assert.rejects(fetchChecksum({ name }, { httpGetFn }), /Could not fetch the SHA-256 checksum/)
  })

  it('rejects a sidecar that describes another file', async () => {
    const httpGetFn = async () => `${hex}  electerm-6.3.6-win-x64.tar.gz\n`
    await assert.rejects(fetchChecksum({ name }, { httpGetFn }), /Missing SHA-256/)
  })

  it('refuses an asset name that could escape the checksum path', async () => {
    let calls = 0
    const httpGetFn = async () => { calls++; return `${hex}  ${name}` }
    for (const bad of ['../evil', 'a/b.tar.gz', 'a\\b.tar.gz', 'x?y=1', 'x#y', '', 'a b.tar.gz', '%2e%2e%2f']) {
      await assert.rejects(fetchChecksum({ name: bad }, { httpGetFn }), /unsafe asset name/)
    }
    assert.equal(calls, 0)
  })

  it("fetches AtomGit's own checksum.json for the atomgit mirror", async () => {
    const seen = []
    const httpGetFn = async (url) => { seen.push(url); return JSON.stringify({ [name]: hex }) }
    const digest = await fetchChecksum({ ...asset, name }, { mirror: 'atomgit', httpGetFn })
    assert.equal(digest, hex)
    assert.deepEqual(seen, ['https://atomgit.com/electerm/electerm/releases/download/v6.3.6/checksum.json'])
  })

  it('uses the electerm.org sidecar for every other mirror', async () => {
    for (const mirror of ['github', 'r2', 'gh-proxy', 'sourceforge', undefined]) {
      const seen = []
      const httpGetFn = async (url) => { seen.push(url); return `${hex}  ${name}` }
      assert.equal(await fetchChecksum({ name }, { mirror, httpGetFn }), hex)
      assert.deepEqual(seen, [`https://electerm.org/sha256/${name}.checksum`])
    }
  })

  it('reads the AtomGit manifest from a real HTTP server', async () => {
    await withServer((req, res) => {
      if (req.url !== '/electerm/electerm/releases/download/v6.3.6/checksum.json') {
        res.writeHead(404)
        return res.end('nope')
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ [name]: hex }))
    }, async (port) => {
      const httpGetFn = (url, timeout) => httpGet(url.replace('https://atomgit.com', `http://127.0.0.1:${port}`), timeout)
      assert.equal(await fetchChecksum(asset, { mirror: 'atomgit', httpGetFn }), hex)
    })
  })
})

describe('parseChecksumJson (AtomGit manifest)', () => {
  const name = 'electerm-6.3.6-linux-x64.tar.gz'
  const hex = 'b'.repeat(64)

  it('reads the digest published for the asset', () => {
    const map = { 'electerm-6.3.6-win-x64.tar.gz': 'c'.repeat(64), [name]: hex }
    assert.equal(parseChecksumJson(JSON.stringify(map), name), hex)
  })

  it('lowercases an uppercase digest', () => {
    assert.equal(parseChecksumJson(JSON.stringify({ [name]: hex.toUpperCase() }), name), hex)
  })

  it('rejects a manifest that does not list this asset', () => {
    assert.throws(() => parseChecksumJson(JSON.stringify({ other: hex }), name), /Missing SHA-256/)
  })

  it('does not treat an inherited property as a published digest', () => {
    for (const key of ['toString', 'constructor', '__proto__']) {
      assert.throws(() => parseChecksumJson('{}', key), /Missing SHA-256/)
    }
  })

  it('rejects a malformed manifest or digest', () => {
    const bodies = [
      '', 'not json', 'null', '[]', '5',
      JSON.stringify({ [name]: 'zz'.repeat(32) }),
      JSON.stringify({ [name]: 'a'.repeat(63) }),
      JSON.stringify({ [name]: 42 }),
      JSON.stringify({ [name]: null }),
      JSON.stringify({ [name]: `sha256:${hex}` })
    ]
    for (const body of bodies) {
      assert.throws(() => parseChecksumJson(body, name), /Missing SHA-256/, `should reject: ${body}`)
    }
  })
})

describe('atomgitChecksumUrl', () => {
  it('points at the checksum.json of the same release', () => {
    assert.equal(
      atomgitChecksumUrl(asset),
      'https://atomgit.com/electerm/electerm/releases/download/v6.3.6/checksum.json'
    )
  })

  it('refuses a tag that is not a release version', () => {
    for (const tag of ['../../evil', 'v6.3', 'latest', '', 'v6.3.6/..']) {
      const a = { ...asset, browser_download_url: `https://github.com/electerm/electerm/releases/download/${tag}/${asset.name}` }
      assert.throws(() => atomgitChecksumUrl(a), /invalid release tag/, `should refuse tag: ${tag}`)
    }
    assert.throws(() => atomgitChecksumUrl({ name: asset.name }), /invalid release tag/)
  })
})

describe('selectDownloadOrder', () => {
  const probeMap = () => {
    const c = buildMirrorUrls(asset, {})
    const map = {}
    map[byKey(c, 'r2').url] = { ok: true, complete: true, ttfb: 40, ms: 140, bytes: 524288, totalSize: asset.size }
    map[byKey(c, 'github').url] = { ok: true, complete: true, ttfb: 200, ms: 2000, bytes: 524288, totalSize: asset.size }
    // others fail -> rank last
    return async (url) => map[url] || { ok: false, complete: false, ttfb: 0, ms: 0, bytes: 0, totalSize: asset.size }
  }

  it('auto mode probes all mirrors and returns fastest first', async () => {
    let calls = 0
    const probe = async (url) => { calls++; return probeMap()(url) }
    const order = await selectDownloadOrder(asset, { env: {}, probe })
    assert.equal(calls, AUTO_KEYS.length)
    assert.equal(order[0].key, 'r2')
    assert.equal(order[1].key, 'github')
  })

  it('auto mode never uses an opt-in plaintext mirror', async () => {
    const probe = async () => ({ ok: false, complete: false, ttfb: 0, ms: 0, bytes: 0, totalSize: asset.size })
    const order = await selectDownloadOrder(asset, { env: {}, probe })
    assert.deepEqual(order.map(c => c.key), ['github', 'r2', 'gh-proxy', 'atomgit'])
    assert.ok(!order.some(c => c.allowPlaintext))
  })

  it('off mode returns only GitHub and never probes', async () => {
    let calls = 0
    const probe = async () => { calls++; return {} }
    const order = await selectDownloadOrder(asset, { env: { ELECTERM_MIRROR: 'off' }, probe })
    assert.deepEqual(order.map(c => c.key), ['github'])
    assert.equal(calls, 0)
  })

  it('a forced mirror is strict: only that mirror, no probe', async () => {
    let calls = 0
    const probe = async () => { calls++; return {} }
    const order = await selectDownloadOrder(asset, { env: { ELECTERM_MIRROR: 'atomgit' }, probe })
    assert.deepEqual(order.map(c => c.key), ['atomgit'])
    assert.equal(calls, 0)
  })

  it('the opt-in plaintext mirror only runs when pinned, and says so', async () => {
    let calls = 0
    const probe = async () => { calls++; return {} }
    const order = await selectDownloadOrder(asset, { env: { ELECTERM_MIRROR: 'sourceforge' }, probe })
    assert.deepEqual(order.map(c => c.key), ['sourceforge'])
    assert.equal(order[0].allowPlaintext, true)
    assert.equal(calls, 0)
  })

  it('tolerates whitespace and case in ELECTERM_MIRROR', async () => {
    const order = await selectDownloadOrder(asset, { env: { ELECTERM_MIRROR: '  R2 ' }, probe: noop })
    assert.deepEqual(order.map(c => c.key), ['r2'])
  })

  it('GITHUB_PROXY prefers the proxied GitHub URL without probing, mirrors stay as fallback', async () => {
    let calls = 0
    const probe = async () => { calls++; return {} }
    const order = await selectDownloadOrder(asset, { env: { GITHUB_PROXY: 'https://gh.example' }, probe })
    assert.equal(order[0].key, 'github')
    assert.equal(order[0].url, 'https://gh.example/' + asset.browser_download_url)
    assert.deepEqual(order.map(c => c.key), ['github', 'r2', 'gh-proxy', 'atomgit'])
    assert.equal(calls, 0)
  })

  it('an explicit ELECTERM_MIRROR=auto still probes when GITHUB_PROXY is set', async () => {
    let calls = 0
    const probe = async (url) => { calls++; return probeMap()(url) }
    const order = await selectDownloadOrder(asset, {
      env: { ELECTERM_MIRROR: 'auto', GITHUB_PROXY: 'https://gh.example' }, probe
    })
    assert.equal(calls, AUTO_KEYS.length)
    assert.equal(order[0].key, 'r2')
  })

  it('refuses an unknown mirror name instead of silently probing everything', async () => {
    // a typo like "r2," must not downgrade a deliberate trust choice to auto
    let calls = 0
    const probe = async (url) => { calls++; return probeMap()(url) }
    await assert.rejects(
      selectDownloadOrder(asset, { env: { ELECTERM_MIRROR: 'nope' }, probe }),
      /Unknown ELECTERM_MIRROR="nope".*github, r2, gh-proxy, sourceforge, atomgit, auto, off/
    )
    assert.equal(calls, 0, 'nothing must be probed when the value is invalid')
  })

  it('a probe that throws makes that mirror unavailable instead of failing the install', async () => {
    const c = buildMirrorUrls(asset, {})
    const probe = async (url) => {
      if (url === byKey(c, 'atomgit').url) throw new Error('boom')
      if (url === byKey(c, 'r2').url) return { ok: true, complete: true, ttfb: 40, ms: 140, bytes: 524288, totalSize: asset.size }
      return { ok: false, complete: false, ttfb: 0, ms: 0, bytes: 0, totalSize: asset.size }
    }
    const order = await selectDownloadOrder(asset, { env: {}, probe })
    assert.equal(order.length, AUTO_KEYS.length)
    assert.equal(order[0].key, 'r2')
    assert.equal(order[order.length - 1].key, 'atomgit')
  })

  it('drops a mirror that serves the wrong file size when another one matches', async () => {
    const c = buildMirrorUrls(asset, {})
    const probe = async (url) => {
      // github is "fastest" but reports a stale file size
      if (url === byKey(c, 'github').url) return { ok: true, complete: true, ttfb: 10, ms: 60, bytes: 524288, totalSize: 999 }
      if (url === byKey(c, 'r2').url) return { ok: true, complete: true, ttfb: 200, ms: 400, bytes: 524288, totalSize: asset.size }
      return { ok: false, complete: false, ttfb: 0, ms: 0, bytes: 0, totalSize: asset.size }
    }
    const order = await selectDownloadOrder(asset, { env: {}, probe })
    assert.equal(order[0].key, 'r2')
    assert.equal(byKey(order, 'github'), undefined, 'the stale mirror must not be attempted at all')
  })

  it('trusts the mirror consensus when every mirror reports the same unexpected size', async () => {
    // two independent hosts serving one size is better evidence than the JSON
    // field they are compared against: proceed, but verify against that size
    const c = buildMirrorUrls(asset, {})
    const probe = async (url) => {
      if (url === byKey(c, 'r2').url || url === byKey(c, 'atomgit').url) {
        return { ok: true, complete: true, ttfb: 10, ms: 60, bytes: 524288, totalSize: 999 }
      }
      return { ok: false, complete: false, ttfb: 0, ms: 0, bytes: 0, totalSize: 0 }
    }
    const order = await selectDownloadOrder(asset, { env: {}, probe })
    // the mirrors that answered rank first, unprobed ones stay as fallback
    assert.deepEqual(order.slice(0, 2).map(x => x.key), ['r2', 'atomgit'])
    assert.equal(order.expectedSize, 999)
  })

  it('falls back to GitHub when the mirrors contradict the metadata and each other', async () => {
    // mirrors that could not be probed are not evidence either way
    const c = buildMirrorUrls(asset, {})
    const probe = async (url) => {
      if (url === byKey(c, 'r2').url) return { ok: true, complete: true, ttfb: 10, ms: 60, bytes: 524288, totalSize: 999 }
      if (url === byKey(c, 'atomgit').url) return { ok: true, complete: true, ttfb: 10, ms: 60, bytes: 524288, totalSize: 1234 }
      return { ok: false, complete: false, ttfb: 0, ms: 0, bytes: 0, totalSize: 0 }
    }
    const order = await selectDownloadOrder(asset, { env: {}, probe })
    // nothing that answered can be trusted, so the canonical source goes first
    assert.equal(order[0].key, 'github')
    assert.equal(byKey(order, 'r2'), undefined)
    assert.equal(byKey(order, 'atomgit'), undefined)
    assert.equal(order.expectedSize, asset.size)
  })

  it('puts GitHub back when GitHub is itself one of the contradicting mirrors', async () => {
    // GitHub answers with a wrong size too and is dropped as stale; it must still
    // be re-added, because it is the source the release info describes
    const c = buildMirrorUrls(asset, {})
    const probe = async (url) => {
      if (url === byKey(c, 'github').url) return { ok: true, complete: true, ttfb: 10, ms: 60, bytes: 524288, totalSize: 999 }
      if (url === byKey(c, 'r2').url) return { ok: true, complete: true, ttfb: 10, ms: 60, bytes: 524288, totalSize: 1234 }
      return { ok: false, complete: false, ttfb: 0, ms: 0, bytes: 0, totalSize: 0 }
    }
    const order = await selectDownloadOrder(asset, { env: {}, probe })
    // without re-adding it, the first entry would be an unprobed mirror
    assert.equal(order[0].key, 'github')
    assert.equal(byKey(order, 'r2'), undefined)
    // github (re-added) plus the two mirrors that could not be probed
    assert.equal(order.length, AUTO_KEYS.length - 1)
  })

  it('passes a clamped sample size and timeout to the probe', async () => {
    const seen = []
    const probe = async (url, opts) => {
      seen.push(opts)
      return { ok: false, complete: false, ttfb: 0, ms: 0, bytes: 0, totalSize: asset.size }
    }
    // 99999 KB / 600000 ms would stream whole assets five times over
    await selectDownloadOrder(asset, {
      env: { ELECTERM_MIRROR_SAMPLE_KB: '99999', ELECTERM_MIRROR_TIMEOUT: '600000' },
      probe
    })
    assert.equal(seen.length, AUTO_KEYS.length)
    for (const opts of seen) {
      assert.equal(opts.sampleBytes, Math.min(8192 * 1024, asset.size))
      assert.equal(opts.timeout, 60000)
      assert.equal(opts.totalSize, asset.size)
      assert.equal(opts.allowPlaintext, false)
    }
    seen.length = 0
    // and the other direction: the bounds are still floors, not zero
    await selectDownloadOrder(asset, {
      env: { ELECTERM_MIRROR_SAMPLE_KB: '1', ELECTERM_MIRROR_TIMEOUT: '-5' },
      probe
    })
    assert.equal(seen[0].sampleBytes, 1024)
    assert.equal(seen[0].timeout, 1000)
    // a sample larger than the asset is capped at the asset size
    seen.length = 0
    await selectDownloadOrder({ ...asset, size: 4096 }, { env: { ELECTERM_MIRROR_SAMPLE_KB: '64' }, probe })
    assert.equal(seen[0].sampleBytes, 4096)
  })

  it('does not let size-less answers hide the only mirror that reported a size', async () => {
    const c = buildMirrorUrls(asset, {})
    // one mirror reports a size that differs from the metadata, three answered
    // without a size of their own: counting those three as "agreeing" would make
    // this look like three confirmations and drop the only real evidence
    const probe = async (url) => {
      if (url === byKey(c, 'r2').url) {
        return { ok: true, complete: true, ttfb: 10, ms: 60, bytes: 524288, totalSize: 999, sizeKnown: true }
      }
      // answered without a size of its own, so the reported total is only the
      // caller's expectation (exactly what probeMirror returns then)
      return { ok: true, complete: true, ttfb: 10, ms: 60, bytes: 524288, totalSize: asset.size, sizeKnown: false }
    }
    const order = await selectDownloadOrder(asset, { env: {}, probe })
    // it is the only answer with a size, so it is kept as a last resort, and the
    // verification still uses the release metadata size
    assert.equal(order[order.length - 1].key, 'r2')
    assert.equal(order.expectedSize, asset.size)
  })

  it('keeps the only mirror that answered as a last resort instead of blaming it', async () => {
    // a lone wrong size can be the mirror's own header bug: try the others
    // first, then this one, and let the download verification decide
    const c = buildMirrorUrls(asset, {})
    const probe = async (url) => {
      if (url === byKey(c, 'r2').url) return { ok: true, complete: true, ttfb: 10, ms: 60, bytes: 524288, totalSize: 999 }
      return { ok: false, complete: false, ttfb: 0, ms: 0, bytes: 0, totalSize: 0 }
    }
    const order = await selectDownloadOrder(asset, { env: {}, probe })
    assert.equal(order.length, AUTO_KEYS.length)
    assert.equal(order[order.length - 1].key, 'r2', 'the unverified mirror must be tried last')
    assert.equal(order.expectedSize, asset.size, 'verification still uses the release size')
  })
})

describe('downloadFromMirrors', () => {
  // github fastest, r2 second, everything else dead; both report the size the
  // fixture downloader will actually produce
  const probeGithubFast = (size) => async (url) => {
    const c = buildMirrorUrls(asset, {})
    if (url === byKey(c, 'github').url) return { ok: true, complete: true, ttfb: 40, ms: 140, bytes: 524288, totalSize: size }
    if (url === byKey(c, 'r2').url) return { ok: true, complete: true, ttfb: 90, ms: 350, bytes: 524288, totalSize: size }
    return { ok: false, complete: false, ttfb: 0, ms: 0, bytes: 0, totalSize: size }
  }

  const goodAsset = () => {
    const payload = gzipBytes(64)
    return { asset: { ...asset, size: payload.length }, payload }
  }

  it('returns the first successful mirror', async () => {
    const dir = tmpDir()
    try {
      const calls = []
      const { asset: a, payload } = goodAsset()
      const downloadFn = async (url) => {
        calls.push(url)
        return { filepath: writeFile(dir, a.name, payload), extracted: false }
      }
      const res = await downloadFromMirrors(a, dir, {
        env: { ELECTERM_MIRROR: 'github' }, downloadFn, checksumFn: checksumFor(payload), log: noop
      })
      assert.equal(res.mirror, 'github')
      assert.equal(res.url, a.browser_download_url)
      assert.equal(calls.length, 1)
      assert.equal(res.filepath, path.join(dir, a.name))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to the next mirror when a download throws', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const tried = []
      const downloadFn = async (url) => {
        tried.push(url)
        if (url === a.browser_download_url) throw new Error('boom')
        return { filepath: writeFile(dir, a.name, payload), extracted: false }
      }
      const res = await downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn: checksumFor(payload), log: noop })
      assert.equal(res.mirror, 'r2')
      assert.equal(tried.length, 2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back when the fastest mirror delivers a truncated file', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const downloadFn = async (url) => {
        // the fastest mirror serves a short body, the second one is fine
        const bytes = url === a.browser_download_url ? payload.subarray(0, 8) : payload
        return { filepath: writeFile(dir, a.name, bytes), extracted: false }
      }
      const res = await downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn: checksumFor(payload), log: noop })
      assert.equal(res.mirror, 'r2')
      assert.equal(fs.statSync(res.filepath).size, payload.length)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back when the fastest mirror delivers an error page', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const page = Buffer.from('<html>404</html>')
      const downloadFn = async (url) => {
        const bytes = url === a.browser_download_url ? page : payload
        return { filepath: writeFile(dir, a.name, bytes), extracted: false }
      }
      const res = await downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn: checksumFor(payload), log: noop })
      assert.equal(res.mirror, 'r2')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back when the fastest mirror delivers a same-size file with the wrong sha256', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      // a different build of exactly the published size: size and gzip magic both
      // pass, only the digest tells them apart
      const tampered = Buffer.from(payload)
      tampered[tampered.length - 1] ^= 0xff
      const downloadFn = async (url) => {
        const bytes = url === a.browser_download_url ? tampered : payload
        return { filepath: writeFile(dir, a.name, bytes), extracted: false }
      }
      const res = await downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn: checksumFor(payload), log: noop })
      assert.equal(res.mirror, 'r2')
      assert.equal(sha256Of(fs.readFileSync(res.filepath)), sha256Of(payload))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('deletes the rejected file so the next mirror starts clean', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const seen = []
      const downloadFn = async (url) => {
        // whatever the previous attempt left behind must not survive
        seen.push(fs.existsSync(path.join(dir, a.name)))
        const bytes = url === a.browser_download_url ? gzipBytes(payload.length + 1) : payload
        return { filepath: writeFile(dir, a.name, bytes), extracted: false }
      }
      await downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn: checksumFor(payload), log: noop })
      assert.deepEqual(seen, [false, false])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fetches the checksum of the mirror it downloads from, once per source', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const seen = []
      const checksumFn = async (a, opts) => { seen.push(opts.mirror); return sha256Of(payload) }
      const downloadFn = async () => ({ filepath: writeFile(dir, a.name, payload), extracted: false })
      await downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn, log: noop })
      assert.deepEqual(seen, ['github'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('shares one sidecar fetch across the mirrors that are not AtomGit', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const seen = []
      const checksumFn = async (a, opts) => { seen.push(opts.mirror); return sha256Of(payload) }
      const downloadFn = async (url) => {
        if (url === a.browser_download_url) throw new Error('boom')
        return { filepath: writeFile(dir, a.name, payload), extracted: false }
      }
      const res = await downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn, log: noop })
      assert.equal(res.mirror, 'r2')
      assert.deepEqual(seen, ['github'], 'the sidecar is not fetched again for r2')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("uses AtomGit's own manifest when the bytes come from AtomGit", async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const seen = []
      const checksumFn = async (a, opts) => { seen.push(opts.mirror); return sha256Of(payload) }
      const downloadFn = async () => ({ filepath: writeFile(dir, a.name, payload), extracted: false })
      const res = await downloadFromMirrors(a, dir, { env: { ELECTERM_MIRROR: 'atomgit' }, downloadFn, checksumFn, log: noop })
      assert.equal(res.mirror, 'atomgit')
      assert.deepEqual(seen, ['atomgit'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to the sidecar mirrors when AtomGit has no checksum', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const probeAtomgitFast = async (url) => {
        const c = buildMirrorUrls(asset, {})
        if (url === byKey(c, 'atomgit').url) return { ok: true, complete: true, ttfb: 10, ms: 60, bytes: 524288, totalSize: a.size }
        return probeGithubFast(a.size)(url)
      }
      const checksumFn = async (a, opts) => {
        if (opts.mirror === 'atomgit') throw new Error(`Missing SHA-256 checksum for ${a.name}`)
        return sha256Of(payload)
      }
      let atomgitDownloads = 0
      const downloadFn = async (url) => {
        if (url === byKey(buildMirrorUrls(asset, {}), 'atomgit').url) atomgitDownloads++
        return { filepath: writeFile(dir, a.name, payload), extracted: false }
      }
      const res = await downloadFromMirrors(a, dir, { env: {}, probe: probeAtomgitFast, downloadFn, checksumFn, log: noop })
      assert.equal(res.mirror, 'github')
      assert.equal(atomgitDownloads, 0, 'no digest, no download from that mirror')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('downloads nothing when no checksum source can be read', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      let downloads = 0
      const downloadFn = async () => { downloads++; return { filepath: writeFile(dir, a.name, payload), extracted: false } }
      const checksumFn = async () => { throw new Error('Could not fetch the SHA-256 checksum for x: HTTP 404: Not Found') }
      await assert.rejects(
        downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn, log: noop }),
        /Could not fetch the SHA-256 checksum/
      )
      assert.equal(downloads, 0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('verifies against the mirror consensus when the release metadata is stale', async () => {
    const dir = tmpDir()
    try {
      const payload = gzipBytes(64)
      // every mirror serves this payload, the release metadata claims asset.size
      const downloadFn = async () => ({ filepath: writeFile(dir, asset.name, payload), extracted: false })
      const res = await downloadFromMirrors(asset, dir, {
        env: {}, probe: probeGithubFast(payload.length), downloadFn, checksumFn: checksumFor(payload), log: noop
      })
      assert.equal(res.mirror, 'github')
      assert.equal(fs.statSync(res.filepath).size, payload.length)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('tells the downloader how fast the probe measured the mirror', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const seen = []
      const downloadFn = async (url, dest, opts) => {
        seen.push(opts)
        return { filepath: writeFile(dir, a.name, payload), extracted: false }
      }
      // github's probe: 512 KB in the 100ms after its 40ms ttfb
      await downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn: checksumFor(payload), log: noop })
      assert.equal(seen.length, 1)
      assert.equal(seen[0].referenceBytesPerSec, Math.round(524288 / 0.1))
      // the expected size travels too: it drives the time budget for a chunked body
      assert.equal(seen[0].expectedBytes, a.size)

      // a probe that only got part of its sample has no trustworthy rate
      seen.length = 0
      const partialProbe = async () => ({ ok: true, complete: false, ttfb: 10, ms: 60, bytes: 4096, totalSize: a.size })
      await downloadFromMirrors(a, dir, { env: {}, probe: partialProbe, downloadFn, checksumFn: checksumFor(payload), log: noop })
      assert.equal(seen[0].referenceBytesPerSec, 0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('throws the last error when every mirror fails', async () => {
    const dir = tmpDir()
    try {
      const downloadFn = async () => { throw new Error('all down') }
      await assert.rejects(
        downloadFromMirrors(asset, dir, { env: { ELECTERM_MIRROR: 'github' }, downloadFn, checksumFn: checksumFor(gzipBytes(64)), log: noop }),
        /all down/
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('throws when every mirror delivers the wrong bytes', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const downloadFn = async () => ({ filepath: writeFile(dir, a.name, Buffer.from('junk')), extracted: false })
      await assert.rejects(
        downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn: checksumFor(payload), log: noop }),
        /size mismatch|not a gzip archive/
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('throws the sha256 mismatch when every mirror serves the wrong build', async () => {
    const dir = tmpDir()
    try {
      const { asset: a, payload } = goodAsset()
      const tampered = Buffer.from(payload)
      tampered[tampered.length - 1] ^= 0xff
      const downloadFn = async () => ({ filepath: writeFile(dir, a.name, tampered), extracted: false })
      await assert.rejects(
        downloadFromMirrors(a, dir, { env: {}, probe: probeGithubFast(a.size), downloadFn, checksumFn: checksumFor(payload), log: noop }),
        /sha256 mismatch/
      )
      // nothing is left behind for the extractor
      assert.equal(fs.readdirSync(dir).length, 0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('downloadFromMirrors with the real downloader (local server)', () => {
  // These wire the real download + verification path end to end: the tests above
  // inject a fake downloader, so a break in that seam would go unnoticed.
  it('downloads and verifies a file served by a real HTTP server', async () => {
    const payload = gzipBytes(4096)
    const dir = tmpDir()
    try {
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': String(payload.length) })
        res.end(payload)
      }, async (port) => {
        const local = {
          name: 'electerm-test.tar.gz',
          browser_download_url: `http://127.0.0.1:${port}/electerm-test.tar.gz`,
          size: payload.length
        }
        const res = await downloadFromMirrors(local, dir, { env: { ELECTERM_MIRROR: 'github' }, checksumFn: checksumFor(payload), log: noop })
        assert.equal(res.mirror, 'github')
        assert.equal(fs.statSync(res.filepath).size, payload.length)
        assert.equal(fs.readdirSync(dir).length, 1)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a payload whose size does not match the release asset', async () => {
    const payload = gzipBytes(4096)
    const dir = tmpDir()
    try {
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': String(payload.length) })
        res.end(payload)
      }, async (port) => {
        const local = {
          name: 'electerm-test.tar.gz',
          browser_download_url: `http://127.0.0.1:${port}/electerm-test.tar.gz`,
          size: payload.length + 1
        }
        await assert.rejects(
          downloadFromMirrors(local, dir, { env: { ELECTERM_MIRROR: 'github' }, checksumFn: checksumFor(payload), log: noop }),
          /size mismatch/
        )
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a same-size payload whose sha256 differs', async () => {
    const payload = gzipBytes(4096)
    const tampered = Buffer.from(payload)
    tampered[tampered.length - 1] ^= 0xff
    const dir = tmpDir()
    try {
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': String(tampered.length) })
        res.end(tampered)
      }, async (port) => {
        const local = {
          name: 'electerm-test.tar.gz',
          browser_download_url: `http://127.0.0.1:${port}/electerm-test.tar.gz`,
          size: payload.length
        }
        await assert.rejects(
          downloadFromMirrors(local, dir, { env: { ELECTERM_MIRROR: 'github' }, checksumFn: checksumFor(payload), log: noop }),
          /sha256 mismatch/
        )
        assert.equal(fs.readdirSync(dir).length, 0)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('probeMirror (local server)', () => {
  it('measures a ranged sample and reports the real total size', async () => {
    await withServer((req, res) => {
      if (req.headers.range) {
        res.writeHead(206, {
          'Content-Range': 'bytes 0-1023/999999',
          'Content-Length': '4096'
        })
        return res.end(Buffer.alloc(4096, 1))
      }
      res.writeHead(200)
      res.end(Buffer.alloc(4096, 1))
    }, async (port) => {
      const r = await probeMirror(`http://127.0.0.1:${port}/asset.tar.gz`, { sampleBytes: 1024, timeout: 3000 })
      assert.equal(r.ok, true)
      assert.equal(r.complete, true)
      assert.equal(r.totalSize, 999999)
      assert.ok(r.bytes >= 1024)
    })
  })

  it('reports no size evidence when the response carries no size', async () => {
    await withServer((req, res) => {
      // 206 without Content-Range: the mirror answered but never said how big
      // the file is, so the total must not be passed off as confirmed
      res.writeHead(206, { 'Content-Range-Broken': 'yes' })
      res.end(Buffer.alloc(4096, 1))
    }, async (port) => {
      const r = await probeMirror(`http://127.0.0.1:${port}/asset.tar.gz`, {
        sampleBytes: 1024, timeout: 3000, totalSize: 5000
      })
      assert.equal(r.sizeKnown, false)
      assert.equal(r.totalSize, 5000, 'the caller guess is still reported for scoring')
    })
  })

  it('keeps the size it announced even when the probe times out', async () => {
    await withServer((req, res) => {
      res.writeHead(200, { 'Content-Length': '999' })
      res.write(Buffer.alloc(10, 1))
      // then nothing: the wall-clock deadline ends the probe with a partial sample
    }, async (port) => {
      const r = await probeMirror(`http://127.0.0.1:${port}/asset.tar.gz`, {
        sampleBytes: 1024, timeout: 300, totalSize: 5000
      })
      assert.equal(r.ok, true)
      assert.equal(r.complete, false)
      // the announced 999, not the caller's 5000 guess: a timed-out probe must not
      // make a stale mirror look like it agrees with the release metadata
      assert.equal(r.totalSize, 999)
      assert.equal(r.sizeKnown, true)
    })
  })

  it('reads the real size from Content-Length when Range is ignored', async () => {
    await withServer((req, res) => {
      res.writeHead(200, { 'Content-Length': '999' })
      res.end(Buffer.alloc(999, 1))
    }, async (port) => {
      const r = await probeMirror(`http://127.0.0.1:${port}/asset.tar.gz`, {
        sampleBytes: 1024, timeout: 3000, totalSize: 5000
      })
      assert.equal(r.totalSize, 999)
    })
  })

  it('reports a 404 as unavailable instead of throwing', async () => {
    await withServer((req, res) => {
      res.writeHead(404)
      res.end('nope')
    }, async (port) => {
      const r = await probeMirror(`http://127.0.0.1:${port}/asset.tar.gz`, { sampleBytes: 1024, timeout: 3000 })
      assert.equal(r.ok, false)
    })
  })

  it('follows a redirect', async () => {
    await withServer((req, res) => {
      if (req.url === '/a') {
        res.writeHead(302, { Location: '/b' })
        return res.end()
      }
      res.writeHead(200, { 'Content-Length': '2048' })
      res.end(Buffer.alloc(2048, 1))
    }, async (port) => {
      const r = await probeMirror(`http://127.0.0.1:${port}/a`, { sampleBytes: 1024, timeout: 3000 })
      assert.equal(r.ok, true)
      assert.ok(r.bytes >= 1024)
    })
  })

  it('does not stream a mirror that ignores Range', async () => {
    await withServer((req, res) => {
      // ignores Range on purpose: keeps writing far more than the sample
      res.writeHead(200)
      let sent = 0
      const timer = setInterval(() => {
        if (sent > 4 * 1024 * 1024) {
          clearInterval(timer)
          return res.end()
        }
        sent += 64 * 1024
        res.write(Buffer.alloc(64 * 1024, 1))
      }, 5)
      res.on('close', () => clearInterval(timer))
    }, async (port) => {
      const started = Date.now()
      const r = await probeMirror(`http://127.0.0.1:${port}/asset.tar.gz`, { sampleBytes: 1024, timeout: 3000 })
      assert.equal(r.ok, true)
      assert.ok(Date.now() - started < 1500, 'the probe must abort as soon as the sample is in')
      assert.ok(r.bytes < 4 * 1024 * 1024, 'the whole file must not be buffered')
    })
  })

  it('is bounded by a hard deadline even when the mirror trickles bytes', async () => {
    await withServer((req, res) => {
      res.writeHead(200, { 'Content-Length': '512000' })
      const timer = setInterval(() => res.write(Buffer.alloc(1, 1)), 40)
      res.on('close', () => clearInterval(timer))
    }, async (port) => {
      const started = Date.now()
      const r = await probeMirror(`http://127.0.0.1:${port}/asset.tar.gz`, { sampleBytes: 512000, timeout: 300 })
      const elapsed = Date.now() - started
      assert.ok(elapsed < 2000, `probe must not run past its deadline (took ${elapsed}ms)`)
      // partial sample => unreliable rate, must not outrank a complete one
      assert.equal(r.complete, false)
      assert.ok(r.bytes > 0)
    })
  })

  it('does not crash the install on a redirect to a non-http scheme', async () => {
    await withServer((req, res) => {
      res.writeHead(302, { Location: 'ftp://example.com/asset.tar.gz' })
      res.end()
    }, async (port) => {
      const r = await probeMirror(`http://127.0.0.1:${port}/asset.tar.gz`, { sampleBytes: 1024, timeout: 1000 })
      assert.equal(r.ok, false)
    })
  })

  it('refuses a plaintext hop for an https mirror, like the downloader does', async () => {
    await withServer((req, res) => {
      res.writeHead(200, { 'Content-Length': '4096' })
      res.end(Buffer.alloc(4096, 1))
    }, async (port) => {
      const url = `http://127.0.0.1:${port}/asset.tar.gz`
      const refused = await probeMirror(url, {
        sampleBytes: 1024, timeout: 3000, originUrl: 'https://mirror.example/asset.tar.gz'
      })
      assert.equal(refused.ok, false)
      // the documented opt-in exception (SourceForge) is probed normally
      const allowed = await probeMirror(url, {
        sampleBytes: 1024, timeout: 3000, originUrl: 'https://mirror.example/asset.tar.gz', allowPlaintext: true
      })
      assert.equal(allowed.ok, true)
    })
  })

  it('refuses a redirect hop that downgrades to plain http', async () => {
    await withServer((req, res) => {
      if (req.url === '/redir') {
        res.writeHead(302, { Location: '/asset.tar.gz' })
        return res.end()
      }
      res.writeHead(200, { 'Content-Length': '4096' })
      res.end(Buffer.alloc(4096, 1))
    }, async (port) => {
      const url = `http://127.0.0.1:${port}/redir`
      // https origin -> plain http hop: the hop is refused, not just the body
      const refused = await probeMirror(url, {
        sampleBytes: 1024, timeout: 3000, originUrl: 'https://mirror.example/asset.tar.gz'
      })
      assert.equal(refused.ok, false)
      const allowed = await probeMirror(url, {
        sampleBytes: 1024, timeout: 3000, originUrl: 'https://mirror.example/asset.tar.gz', allowPlaintext: true
      })
      assert.equal(allowed.ok, true)
    })
  })

  it('keeps a partial sample usable as fallback but marks it incomplete', async () => {
    await withServer((req, res) => {
      res.writeHead(200, { 'Content-Length': '100000' })
      res.write(Buffer.alloc(100, 1))
      // then stall: no end, no more data
    }, async (port) => {
      const r = await probeMirror(`http://127.0.0.1:${port}/asset.tar.gz`, { sampleBytes: 1024, timeout: 1000 })
      assert.equal(r.complete, false)
      // still a valid last-resort fallback
      assert.equal(r.ok, true)
      // 100 bytes were written before the stall; a loaded machine may deliver
      // them in one or two chunks, so assert what the fixture guarantees
      assert.ok(r.bytes >= 100, `expected at least the 100 sent bytes, got ${r.bytes}`)
    })
  })
})

describe('mirror probe + checksum (network smoke test, opt-in)', () => {
  // Smoke test only: which mirror is fastest depends on the machine and the
  // moment, so it asserts the real probe + ranking path runs end to end against
  // the published mirrors, not which host wins or that every probe succeeded.
  it('probes the real mirrors and returns a ranked list', { skip: !process.env.ELECTERM_TEST_NETWORK }, async () => {
    const order = await selectDownloadOrder(asset, { log: noop })
    // a mirror may be dropped as stale while a release is syncing, so only the
    // bounds are asserted here
    assert.ok(order.length >= 1 && order.length <= AUTO_KEYS.length)
    assert.ok(order.every(c => c.url.indexOf('https://') === 0))
    assert.ok(!order.some(c => c.optIn))
  })

  it('fetches the published SHA-256 of a real release asset', { skip: !process.env.ELECTERM_TEST_NETWORK }, async () => {
    assert.match(await fetchChecksum(asset), /^[a-f0-9]{64}$/)
  })
})

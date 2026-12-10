/**
 * Unit tests for npm/mirrors.js — mirror URL construction, speed ranking,
 * env-driven selection and download fallback. All offline: the probe and the
 * downloader are injected. A single opt-in test (ELECTERM_TEST_NETWORK=1) hits
 * the real mirrors.
 */

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const {
  MIRROR_KEYS,
  buildMirrorUrls,
  scoreResult,
  rankMirrors,
  selectDownloadOrder,
  downloadFromMirrors
} = require('../npm/mirrors')

const asset = {
  name: 'electerm-6.3.6-linux-x64.tar.gz',
  browser_download_url: 'https://github.com/electerm/electerm/releases/download/v6.3.6/electerm-6.3.6-linux-x64.tar.gz',
  size: 124867123
}

const byKey = (candidates, key) => candidates.find(c => c.key === key)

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
})

describe('scoreResult / rankMirrors', () => {
  const fast = { ok: true, ttfb: 50, ms: 150, bytes: 524288, totalSize: 1e8 }
  const slow = { ok: true, ttfb: 200, ms: 2000, bytes: 524288, totalSize: 1e8 }
  const dead = { ok: false, ttfb: 0, ms: 8000, bytes: 0, totalSize: 1e8 }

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

  it('high-throughput beats low-latency for a large file', () => {
    // low latency but tiny throughput vs higher latency but far higher throughput
    const lowLatencySlow = { ok: true, ttfb: 10, ms: 1010, bytes: 102400, totalSize: 1e8 }
    const highLatencyFast = { ok: true, ttfb: 120, ms: 220, bytes: 524288, totalSize: 1e8 }
    assert.ok(scoreResult(highLatencyFast) < scoreResult(lowLatencySlow))
  })
})

describe('selectDownloadOrder', () => {
  const probeMap = () => {
    const c = buildMirrorUrls(asset, {})
    const map = {}
    map[byKey(c, 'r2').url] = { ok: true, ttfb: 40, ms: 140, bytes: 524288, totalSize: asset.size }
    map[byKey(c, 'github').url] = { ok: true, ttfb: 200, ms: 2000, bytes: 524288, totalSize: asset.size }
    // others fail -> rank last
    return async (url) => map[url] || { ok: false, ttfb: 0, ms: 0, bytes: 0, totalSize: asset.size }
  }

  it('auto mode probes all mirrors and returns fastest first', async () => {
    let calls = 0
    const probe = async (url) => { calls++; return probeMap()(url) }
    const order = await selectDownloadOrder(asset, { env: {}, probe })
    assert.equal(calls, MIRROR_KEYS.length)
    assert.equal(order[0].key, 'r2')
    assert.equal(order[1].key, 'github')
  })

  it('off mode returns only GitHub and never probes', async () => {
    let calls = 0
    const probe = async () => { calls++; return {} }
    const order = await selectDownloadOrder(asset, { env: { ELECTERM_MIRROR: 'off' }, probe })
    assert.deepEqual(order.map(c => c.key), ['github'])
    assert.equal(calls, 0)
  })

  it('a forced mirror is first, others follow, no probe', async () => {
    let calls = 0
    const probe = async () => { calls++; return {} }
    const order = await selectDownloadOrder(asset, { env: { ELECTERM_MIRROR: 'atomgit' }, probe })
    assert.equal(order[0].key, 'atomgit')
    assert.equal(order.length, MIRROR_KEYS.length)
    assert.equal(calls, 0)
  })

  it('GITHUB_PROXY defaults to forced proxied GitHub without probing', async () => {
    let calls = 0
    const probe = async () => { calls++; return {} }
    const order = await selectDownloadOrder(asset, { env: { GITHUB_PROXY: 'https://gh.example' }, probe })
    assert.equal(order[0].key, 'github')
    assert.equal(order[0].url, 'https://gh.example/' + asset.browser_download_url)
    assert.equal(calls, 0)
  })

  it('an unknown mirror value falls back to auto probing', async () => {
    let calls = 0
    const probe = async (url) => { calls++; return probeMap()(url) }
    const order = await selectDownloadOrder(asset, { env: { ELECTERM_MIRROR: 'nope' }, probe })
    assert.equal(calls, MIRROR_KEYS.length)
    assert.equal(order[0].key, 'r2')
  })
})

describe('downloadFromMirrors', () => {
  const noop = () => {}

  it('returns the first successful mirror', async () => {
    const calls = []
    const downloadFn = async (url) => { calls.push(url); return { filepath: '/tmp/x', extracted: false } }
    const res = await downloadFromMirrors(asset, '/tmp', {
      env: { ELECTERM_MIRROR: 'github' }, downloadFn, log: noop
    })
    assert.equal(res.mirror, 'github')
    assert.equal(calls.length, 1)
  })

  it('falls back to the next mirror on failure', async () => {
    const tried = []
    const downloadFn = async (url) => {
      tried.push(url)
      if (url === asset.browser_download_url) throw new Error('boom')
      return { filepath: '/tmp/x', extracted: false }
    }
    const res = await downloadFromMirrors(asset, '/tmp', {
      env: { ELECTERM_MIRROR: 'github' }, downloadFn, log: noop
    })
    // github first (fails), r2 second (succeeds)
    assert.equal(res.mirror, 'r2')
    assert.equal(tried.length, 2)
  })

  it('throws the last error when every mirror fails', async () => {
    const downloadFn = async () => { throw new Error('all down') }
    await assert.rejects(
      downloadFromMirrors(asset, '/tmp', { env: { ELECTERM_MIRROR: 'github' }, downloadFn, log: noop }),
      /all down/
    )
  })
})

describe('mirror probe (network, opt-in)', () => {
  it('probes the real mirrors and picks a fastest', { skip: !process.env.ELECTERM_TEST_NETWORK }, async () => {
    const order = await selectDownloadOrder(asset, { log: () => {} })
    assert.equal(order.length, MIRROR_KEYS.length)
    assert.ok(order[0].url.startsWith('http'))
  })
})

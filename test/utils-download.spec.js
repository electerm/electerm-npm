/**
 * Offline tests for the HTTP download helper (npm/utils.js).
 *
 * The point of these tests is that the installer's mirror fallback only works
 * if a broken transfer actually fails: an early disconnect used to leave the
 * promise pending forever, so the caller never got a chance to try the next
 * mirror. Everything here runs against a local http server, no network.
 */

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const { httpDownload, httpGet, download, sha256File, resolveLocation, shouldRefusePlaintext } = require('../npm/utils')

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'el-dl-test-'))

/**
 * Fail instead of hanging when a watchdog does not fire: the transfer under test
 * keeps a trickling connection alive, so a broken watchdog would block the whole
 * run rather than fail one test.
 * @param {Promise} promise - Promise expected to settle quickly
 * @param {number} ms - Upper bound for settling
 * @returns {Promise} The same promise, raced against a timer
 */
const within = (promise, ms) => Promise.race([
  promise,
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`did not settle within ${ms}ms`)), ms)
    if (timer.unref) timer.unref()
  })
])

/**
 * Handler that serves `body` one byte at a time, slowly enough to sit under any
 * rate floor while still finishing.
 * @param {Buffer} body - Bytes to serve
 * @param {number} delayMs - Delay between bytes
 * @returns {function} (req, res) => void
 */
const slowBody = (body, delayMs) => (req, res) => {
  res.writeHead(200, { 'Content-Length': String(body.length) })
  let sent = 0
  const timer = setInterval(() => {
    res.write(body.subarray(sent, ++sent))
    if (sent >= body.length) {
      clearInterval(timer)
      res.end()
    }
  }, delayMs)
  res.on('close', () => clearInterval(timer))
}

/**
 * Start a server with a handler, run `fn(port)`, always close the server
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
    // The bug these tests guard against is a socket that is never closed: if one
    // regresses, `server.close()` would wait forever and hang the whole run
    // instead of failing the test, so drop the connections first.
    if (server.closeAllConnections) server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

describe('httpDownload: successful transfer', () => {
  it('writes the body and resolves with the file path', async () => {
    const dir = tmpDir()
    try {
      const body = Buffer.from('x'.repeat(2048))
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': String(body.length) })
        res.end(body)
      }, async (port) => {
        const filepath = await httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'))
        assert.equal(fs.statSync(filepath).size, body.length)
        assert.equal(fs.readFileSync(filepath).toString(), body.toString())
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('follows 301, 307 and 308 redirects', async () => {
    const dir = tmpDir()
    try {
      const body = Buffer.from('payload')
      await withServer((req, res) => {
        if (req.url === '/a') return res.writeHead(301, { Location: '/b' }).end()
        if (req.url === '/b') return res.writeHead(307, { Location: '/c' }).end()
        if (req.url === '/c') return res.writeHead(308, { Location: '/asset' }).end()
        res.writeHead(200, { 'Content-Length': String(body.length) })
        res.end(body)
      }, async (port) => {
        const filepath = await httpDownload(`http://127.0.0.1:${port}/a`, path.join(dir, 'asset.tar.gz'))
        assert.equal(fs.readFileSync(filepath).toString(), 'payload')
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('httpDownload: failures never hang', () => {
  it('tolerates a single window below the floor', async () => {
    const dir = tmpDir()
    try {
      // 30 bytes over the first 300ms is far below the 2048 B/s floor, then a
      // burst follows: one bad window must not abandon a transfer that is fine.
      // The burst starts late enough that the first window has closed by then.
      const payload = Buffer.alloc(10 * 1024, 1)
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': String(payload.length) })
        res.write(payload.subarray(0, 10))
        setTimeout(() => res.write(payload.subarray(10, 20)), 100)
        setTimeout(() => res.write(payload.subarray(20, 30)), 200)
        setTimeout(() => res.write(payload.subarray(30, 40)), 300)
        setTimeout(() => res.end(payload.subarray(40)), 400)
      }, async (port) => {
        const filepath = await httpDownload(
          `http://127.0.0.1:${port}/asset.tar.gz`,
          path.join(dir, 'asset.tar.gz'),
          5000,
          null,
          { stallGraceMs: 100, stallCheckMs: 50, rateWindowMs: 300, minBytesPerSec: 2048 }
        )
        assert.equal(fs.statSync(filepath).size, payload.length)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves an unrelated file at the destination alone', async () => {
    const dir = tmpDir()
    try {
      // a pre-existing file (e.g. a DMG from an earlier attempt) must survive a
      // failure that never opened the download destination
      const existing = path.join(dir, 'asset.tar.gz')
      fs.writeFileSync(existing, 'keep me')
      await withServer((req, res) => {
        res.writeHead(404)
        res.end('nope')
      }, async (port) => {
        await assert.rejects(
          httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, existing, 5000),
          /HTTP 404/
        )
        assert.equal(fs.readFileSync(existing, 'utf8'), 'keep me')
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects when the connection is closed early', async () => {
    const dir = tmpDir()
    try {
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': '100000' })
        res.write(Buffer.alloc(1000, 1))
        setTimeout(() => res.socket.destroy(), 20)
      }, async (port) => {
        const started = Date.now()
        await assert.rejects(
          httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 5000),
          /aborted|Incomplete|ECONNRESET/i
        )
        // must fail fast, not after the socket timeout
        assert.ok(Date.now() - started < 4000)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects via the socket timeout when the server stops mid-body without closing', async () => {
    const dir = tmpDir()
    try {
      await withServer((req, res) => {
        // announces 100000 bytes, sends 1000, then says nothing while keeping the
        // connection open: only the socket idle timeout can end this transfer
        res.writeHead(200, { 'Content-Length': '100000' })
        res.write(Buffer.alloc(1000, 1))
      }, async (port) => {
        const started = Date.now()
        await assert.rejects(
          httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 1000),
          /timeout/i
        )
        assert.ok(Date.now() - started < 4000)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('survives a short congested window on an otherwise healthy transfer', async () => {
    const dir = tmpDir()
    try {
      const payload = Buffer.alloc(200 * 1024, 1)
      const half = payload.length / 2
      let timer = null
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': String(payload.length) })
        // first half immediately, then a 1200ms congestion/retransmit dip during
        // which bytes still trickle in (a dead stop would be the silence check,
        // not the rate floor), then the rest
        res.write(payload.subarray(0, half))
        let sent = half
        timer = setInterval(() => {
          res.write(payload.subarray(sent, sent + 8))
          sent += 8
        }, 100)
        setTimeout(() => {
          clearInterval(timer)
          res.end(payload.subarray(sent))
        }, 1200)
        res.on('close', () => clearInterval(timer))
      }, async (port) => {
        const filepath = await httpDownload(
          `http://127.0.0.1:${port}/asset.tar.gz`,
          path.join(dir, 'asset.tar.gz'),
          5000,
          null,
          { stallGraceMs: 200, stallCheckMs: 100, rateWindowMs: 1000, minBytesPerSec: 2048, silenceMs: 4000 }
        )
        // 100KB in the first 1000ms window: the dip must not abort the transfer
        assert.equal(fs.statSync(filepath).size, payload.length)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('gives up on a mirror that never sends response headers', async () => {
    const dir = tmpDir()
    try {
      // accepts the connection and then says nothing at all
      await withServer(() => {}, async (port) => {
        const started = Date.now()
        await assert.rejects(
          within(httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 5000, null, {
            headersMs: 1500
          }), 4000),
          /No response headers within 1500ms/
        )
        assert.ok(Date.now() - started < 4000)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('honours ELECTERM_DOWNLOAD_HEADERS_MS', async () => {
    const dir = tmpDir()
    const previous = process.env.ELECTERM_DOWNLOAD_HEADERS_MS
    process.env.ELECTERM_DOWNLOAD_HEADERS_MS = '1500'
    try {
      // accepts the connection and then says nothing at all
      await withServer(() => {}, async (port) => {
        const started = Date.now()
        await assert.rejects(
          httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 5000),
          /No response headers within 1500ms/
        )
        assert.ok(Date.now() - started < 4000)
      })
    } finally {
      if (previous === undefined) delete process.env.ELECTERM_DOWNLOAD_HEADERS_MS
      else process.env.ELECTERM_DOWNLOAD_HEADERS_MS = previous
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('closes the abandoned redirect hop so a stuck redirect body cannot hang the process', async () => {
    const dir = tmpDir()
    try {
      let redirectClosed = false
      let onClose
      const closed = new Promise((resolve) => { onClose = resolve })
      await withServer((req, res) => {
        if (req.url === '/redir') {
          // a redirect whose body never ends: draining it would keep the socket
          // open for the rest of the process
          res.writeHead(302, { Location: '/asset' })
          res.write('x')
          req.on('close', () => {
            redirectClosed = true
            onClose()
          })
          return
        }
        res.writeHead(200, { 'Content-Length': '3' })
        res.end('abc')
      }, async (port) => {
        const filepath = await httpDownload(`http://127.0.0.1:${port}/redir`, path.join(dir, 'asset.tar.gz'))
        assert.equal(fs.readFileSync(filepath, 'utf8'), 'abc')
        // bounded wait: a leaked socket would otherwise hang the whole suite
        const stillOpen = await Promise.race([
          closed.then(() => false),
          new Promise((resolve) => setTimeout(() => resolve(true), 3000))
        ])
        assert.equal(stillOpen, false, 'the redirect hop must be closed after it hands over')
      })
      assert.equal(redirectClosed, true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('aborts a mirror that goes silent after the headers', async () => {
    const dir = tmpDir()
    try {
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': '10000000' })
        res.write(Buffer.alloc(500, 1))
        // then nothing: the socket stays open, so the 300s idle timeout is the
        // only other bound — the stall watchdog must catch it first
      }, async (port) => {
        const started = Date.now()
        await assert.rejects(
          within(httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 5000, null, {
            silenceMs: 500,
            stallCheckMs: 150,
            stallGraceMs: 500
          }), 4000),
          /no data received/
        )
        assert.ok(Date.now() - started < 5000)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('aborts a mirror that trickles below the rate floor', async () => {
    const dir = tmpDir()
    try {
      let timer = null
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': '10000000' })
        // never idles long enough for the socket timeout, but far too slow
        timer = setInterval(() => res.write(Buffer.alloc(1, 1)), 50)
        res.on('close', () => clearInterval(timer))
      }, async (port) => {
        const started = Date.now()
        await assert.rejects(
          within(httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 5000, null, {
            stallGraceMs: 600,
            stallCheckMs: 200,
            rateWindowMs: 600,
            minBytesPerSec: 2048
          }), 4000),
          /stalled/
        )
        assert.ok(Date.now() - started < 5000)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('aborts a mirror that starts fast and then crawls', async () => {
    const dir = tmpDir()
    try {
      let timer = null
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': '10000000' })
        res.write(Buffer.alloc(100 * 1024, 1)) // a fast burst at the start
        // then ~50 B/s: an average taken since the start would stay above the
        // floor for a very long time, the window must catch it
        timer = setInterval(() => res.write(Buffer.alloc(10, 1)), 200)
        res.on('close', () => clearInterval(timer))
      }, async (port) => {
        const started = Date.now()
        await assert.rejects(
          within(httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 5000, null, {
            stallGraceMs: 100,
            stallCheckMs: 50,
            rateWindowMs: 300,
            minBytesPerSec: 4096
          }), 4000),
          /stalled/
        )
        assert.ok(Date.now() - started < 4000)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('finishes a slow but working transfer when the rate floor is disabled', async () => {
    const dir = tmpDir()
    try {
      const body = Buffer.alloc(40, 1)
      // 1 byte per 100ms is ~10 B/s: below the 512 B/s default the whole way, so
      // the windowed rate check really does run and only the 0 floor saves it
      await withServer(slowBody(body, 100), async (port) => {
        const filepath = await httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 30000, null, {
          stallGraceMs: 100,
          stallCheckMs: 100,
          rateWindowMs: 300,
          minBytesPerSec: 0
        })
        assert.equal(fs.statSync(filepath).size, body.length)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('treats ELECTERM_DOWNLOAD_MIN_BPS=0 as "no floor"', async () => {
    const dir = tmpDir()
    const previous = process.env.ELECTERM_DOWNLOAD_MIN_BPS
    process.env.ELECTERM_DOWNLOAD_MIN_BPS = '0'
    try {
      const body = Buffer.alloc(20, 1)
      await withServer(slowBody(body, 100), async (port) => {
        const filepath = await httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 30000, null, {
          stallGraceMs: 100,
          stallCheckMs: 100,
          rateWindowMs: 300
        })
        assert.equal(fs.statSync(filepath).size, body.length)
      })
      // and the reference floor from the probe is disabled by it as well
      const body2 = Buffer.alloc(20, 1)
      await withServer(slowBody(body2, 100), async (port) => {
        const filepath = await httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'a.tar.gz'), 30000, null, {
          stallGraceMs: 100,
          stallCheckMs: 100,
          rateWindowMs: 300,
          referenceBytesPerSec: 40 * 1024
        })
        assert.equal(fs.statSync(filepath).size, body2.length)
      })
    } finally {
      if (previous === undefined) delete process.env.ELECTERM_DOWNLOAD_MIN_BPS
      else process.env.ELECTERM_DOWNLOAD_MIN_BPS = previous
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('aborts a mirror that drops far below the rate the probe measured', async () => {
    const dir = tmpDir()
    try {
      const body = Buffer.alloc(800, 1)
      // ~1 KB/s: above the 512 B/s absolute floor, below a tenth of the 40 KB/s
      // the probe measured, which is the case a fixed floor cannot catch
      const handler = (req, res) => {
        res.writeHead(200, { 'Content-Length': String(body.length) })
        let sent = 0
        const timer = setInterval(() => {
          res.write(body.subarray(sent, sent + 20))
          sent += 20
          if (sent >= body.length) {
            clearInterval(timer)
            res.end()
          }
        }, 20)
        res.on('close', () => clearInterval(timer))
      }
      await withServer(handler, async (port) => {
        // with a reference rate it is abandoned...
        await assert.rejects(
          within(httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'a.tar.gz'), 30000, null, {
            stallGraceMs: 100,
            stallCheckMs: 100,
            rateWindowMs: 300,
            referenceBytesPerSec: 40 * 1024
          }), 4000),
          /stalled/
        )
        // ...and without one the same transfer is accepted as slow but working
        const filepath = await httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'b.tar.gz'), 30000, null, {
          stallGraceMs: 100,
          stallCheckMs: 100,
          rateWindowMs: 300
        })
        assert.equal(fs.statSync(filepath).size, body.length)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('aborts a transfer that would need more than the time budget', async () => {
    const dir = tmpDir()
    try {
      // Announces 9.7 MB, so the size-derived floor is 900 B/s, and then sends
      // 700 B/s: above the 512 B/s absolute floor, so only the time budget can
      // catch it — and no reference rate is given, like a pinned mirror
      const announced = 3600 * 3 * 900
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': String(announced) })
        const timer = setInterval(() => res.write(Buffer.alloc(70, 1)), 100)
        res.on('close', () => clearInterval(timer))
      }, async (port) => {
        const started = Date.now()
        await assert.rejects(
          within(httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 5000, null, {
            stallGraceMs: 100,
            stallCheckMs: 100,
            rateWindowMs: 300
          }), 4000),
          /Download too slow/
        )
        assert.ok(Date.now() - started < 4000)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('aborts a chunked transfer that would need more than the time budget', async () => {
    const dir = tmpDir()
    try {
      // No Content-Length at all: the budget has to come from expectedBytes, as
      // it does for a pinned mirror that answers with a chunked body
      await withServer((req, res) => {
        res.writeHead(200)
        const timer = setInterval(() => res.write(Buffer.alloc(70, 1)), 100)
        res.on('close', () => clearInterval(timer))
      }, async (port) => {
        const started = Date.now()
        await assert.rejects(
          within(httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 5000, null, {
            stallGraceMs: 100,
            stallCheckMs: 100,
            rateWindowMs: 300,
            expectedBytes: 3600 * 3 * 900
          }), 4000),
          /Download too slow/
        )
        assert.ok(Date.now() - started < 4000)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a redirect hop that downgrades to plain http', async () => {
    const dir = tmpDir()
    try {
      const body = Buffer.from('payload')
      await withServer((req, res) => {
        if (req.url === '/a') {
          res.writeHead(302, { Location: '/b' })
          return res.end()
        }
        res.writeHead(200, { 'Content-Length': String(body.length) })
        res.end(body)
      }, async (port) => {
        const url = `http://127.0.0.1:${port}/a`
        // an https origin whose redirect lands on plain http: refused even though
        // the final hop would be http anyway (the redirect itself leaks)
        await assert.rejects(
          httpDownload(url, path.join(dir, 'a.tar.gz'), 5000, null, { originUrl: 'https://mirror.example/x' }),
          /Refusing plaintext HTTP redirect/
        )
        // the documented opt-in exception still works
        const filepath = await httpDownload(url, path.join(dir, 'b.tar.gz'), 5000, null, {
          originUrl: 'https://mirror.example/x',
          allowPlaintext: true
        })
        assert.equal(fs.readFileSync(filepath, 'utf8'), 'payload')
        // a request that started as http is not affected
        const plain = await httpDownload(url, path.join(dir, 'c.tar.gz'), 5000)
        assert.equal(fs.readFileSync(plain, 'utf8'), 'payload')
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('tells a slow-but-working transfer apart from a stalled mirror', async () => {
    const dir = tmpDir()
    const previous = process.env.ELECTERM_DOWNLOAD_MAX_HOURS
    // a fractional budget must stay fractional: 0.5h = 1800s, so 900 B/s
    process.env.ELECTERM_DOWNLOAD_MAX_HOURS = '0.5'
    try {
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': String(1800 * 900) })
        const timer = setInterval(() => res.write(Buffer.alloc(70, 1)), 100)
        res.on('close', () => clearInterval(timer))
      }, async (port) => {
        // 700 B/s would finish this in about 40 minutes on a working link, so the
        // message must point at the budget, not call the mirror broken
        await assert.rejects(
          within(httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 5000, null, {
            stallGraceMs: 100,
            stallCheckMs: 100,
            rateWindowMs: 300
          }), 5000),
          /Download too slow: \d+ B\/s would need more than 0\.5h .*ELECTERM_DOWNLOAD_MAX_HOURS=0/
        )
      })
    } finally {
      if (previous === undefined) delete process.env.ELECTERM_DOWNLOAD_MAX_HOURS
      else process.env.ELECTERM_DOWNLOAD_MAX_HOURS = previous
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a plaintext body when the request started over https', async () => {
    const dir = tmpDir()
    try {
      const body = Buffer.from('payload')
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': String(body.length) })
        res.end(body)
      }, async (port) => {
        const url = `http://127.0.0.1:${port}/asset.tar.gz`
        // no redirect involved: the body guard itself must hold
        await assert.rejects(
          httpDownload(url, path.join(dir, 'a.tar.gz'), 5000, null, { originUrl: 'https://mirror.example/x' }),
          /Refusing plaintext HTTP download/
        )
        const filepath = await httpDownload(url, path.join(dir, 'b.tar.gz'), 5000, null, {
          originUrl: 'https://mirror.example/x',
          allowPlaintext: true
        })
        assert.equal(fs.readFileSync(filepath, 'utf8'), 'payload')
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects on a non-200 status', async () => {
    const dir = tmpDir()
    try {
      await withServer((req, res) => {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('nope')
      }, async (port) => {
        await assert.rejects(
          httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, path.join(dir, 'asset.tar.gz'), 5000),
          /HTTP 404/
        )
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a redirect loop instead of following it forever', async () => {
    const dir = tmpDir()
    try {
      await withServer((req, res) => {
        res.writeHead(302, { Location: '/loop' })
        res.end()
      }, async (port) => {
        await assert.rejects(
          httpDownload(`http://127.0.0.1:${port}/loop`, path.join(dir, 'asset.tar.gz'), 5000),
          /Too many redirects/
        )
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('removes the partial file after a failed transfer', async () => {
    const dir = tmpDir()
    try {
      const target = path.join(dir, 'asset.tar.gz')
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Length': '100000' })
        res.write(Buffer.alloc(1000, 1))
        setTimeout(() => res.socket.destroy(), 20)
      }, async (port) => {
        await assert.rejects(httpDownload(`http://127.0.0.1:${port}/asset.tar.gz`, target, 5000))
      })
      // the write stream is destroyed asynchronously; give it a moment to close
      for (let i = 0; i < 20 && fs.existsSync(target); i++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.equal(fs.existsSync(target), false, 'a failed transfer must not leave a partial file')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('httpGet (release metadata)', () => {
  it('fails a trickling response on its wall-clock deadline', async () => {
    await withServer((req, res) => {
      res.writeHead(200, { 'Content-Length': '1000' })
      const timer = setInterval(() => res.write('{'), 30)
      res.on('close', () => clearInterval(timer))
    }, async (port) => {
      const started = Date.now()
      await assert.rejects(httpGet(`http://127.0.0.1:${port}/data.json`, 400), /timeout/i)
      assert.ok(Date.now() - started < 3000)
    })
  })

  it('refuses a redirect hop that downgrades to plain http', async () => {
    await withServer((req, res) => {
      if (req.url === '/a') {
        res.writeHead(302, { Location: '/b' })
        return res.end()
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
    }, async (port) => {
      const url = `http://127.0.0.1:${port}/a`
      // an https origin whose redirect lands on plain http is refused: the
      // metadata is the trust root, so it must never travel in clear
      await assert.rejects(
        httpGet(url, 2000, 0, 'https://electerm.org/data/release.json'),
        /Refusing plaintext HTTP redirect/
      )
      // a plain http start is unaffected
      assert.equal(await httpGet(url, 2000), '{"ok":true}')
    })
  })

  it('follows a redirect and returns the body', async () => {
    await withServer((req, res) => {
      if (req.url === '/a') {
        res.writeHead(302, { Location: '/b' })
        return res.end()
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
    }, async (port) => {
      const body = await httpGet(`http://127.0.0.1:${port}/a`, 2000)
      assert.equal(body, '{"ok":true}')
    })
  })
})

describe('resolveLocation', () => {
  it('keeps absolute locations', () => {
    assert.equal(resolveLocation('https://a.com/x/y', 'https://b.com/z'), 'https://b.com/z')
  })

  it('joins root-relative locations', () => {
    assert.equal(resolveLocation('https://a.com/x/y', '/z'), 'https://a.com/z')
  })

  it('resolves path-relative locations against the directory', () => {
    assert.equal(resolveLocation('https://a.com/x/y', 'sub/file'), 'https://a.com/x/sub/file')
  })

  it('does not glue a path-relative location onto the host', () => {
    // regression: `${host}${loc}` produced https://a.comsub/file
    assert.equal(resolveLocation('https://a.com/x/y', 'sub'), 'https://a.com/x/sub')
  })

  it('handles a protocol-relative location', () => {
    assert.equal(resolveLocation('https://a.com/x/y', '//b.com/z'), 'https://b.com/z')
  })

  it('rejects a non-http scheme', () => {
    assert.throws(() => resolveLocation('https://a.com/x/y', 'ftp://b/z'), /Unsupported redirect location/)
  })
})

describe('shouldRefusePlaintext', () => {
  it('refuses an http body for an https origin', () => {
    assert.equal(shouldRefusePlaintext('https://github.com/a', 'http://dl/a'), true)
  })

  it('allows https to https', () => {
    assert.equal(shouldRefusePlaintext('https://github.com/a', 'https://dl/a'), false)
  })

  it('allows plain http when the request started as http', () => {
    assert.equal(shouldRefusePlaintext('http://127.0.0.1/a', 'http://127.0.0.1/a'), false)
  })

  it('honours the documented opt-in mirror exception', () => {
    assert.equal(shouldRefusePlaintext('https://sf/a', 'http://sf/a', { allowPlaintext: true }), false)
  })
})

describe('download: destination safety', () => {
  it('refuses a URL whose last segment could escape the destination', async () => {
    const dir = tmpDir()
    try {
      await assert.rejects(download('https://example.com/a/..', dir, { extract: false }), /unsafe filename/)
      await assert.rejects(download('https://example.com/a/.', dir, { extract: false }), /unsafe filename/)
      await assert.rejects(download('https://example.com/', dir, { extract: false }), /unsafe filename/)
      assert.deepEqual(fs.readdirSync(dir), [])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('sha256File', () => {
  it('hashes a file across many read chunks', async () => {
    const dir = tmpDir()
    try {
      // larger than one 64 KB read chunk: a hash that only saw the first chunk
      // would still look plausible for a small fixture
      const bytes = crypto.randomBytes(3 * 1024 * 1024)
      const filepath = path.join(dir, 'asset.tar.gz')
      fs.writeFileSync(filepath, bytes)
      assert.equal(await sha256File(filepath), crypto.createHash('sha256').update(bytes).digest('hex'))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a file that is not there', async () => {
    const dir = tmpDir()
    try {
      await assert.rejects(sha256File(path.join(dir, 'nope.tar.gz')), /ENOENT/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

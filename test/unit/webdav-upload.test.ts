import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import {
  uploadToWebdav,
  stalledMessage,
  unansweredMessage,
  UPLOAD_TIMEOUTS,
} from '../../server/utils/backups.ts'

const base = mkdtempSync(join(tmpdir(), 'srvkit-upload-'))
after(() => rmSync(base, { recursive: true, force: true }))

function archive(bytes: number): string {
  const file = join(base, `a-${Math.random().toString(36).slice(2)}.tar.gz`)
  writeFileSync(file, Buffer.alloc(bytes))
  return file
}

async function withServer(
  onPut: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (host: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    if (req.method === 'PUT') return onPut(req, res)
    req.resume()
    res.writeHead(201).end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

const upload = (host: string, file: string, stallMs: number, responseMs: number) =>
  uploadToWebdav(host, 'alice', 's3cret', 'srvkit/db.tar.gz', file, { stallMs, responseMs })

test('a slow but steady upload outlasting the stall timeout succeeds', async () => {
  const size = 48 * 1024 * 1024
  const file = archive(size)
  let received = 0
  const started = Date.now()
  await withServer(
    (req, res) => {
      // About 1 MB every 20 ms, so the pace is set by bytes, not by how fast
      // the host's loopback happens to be.
      let budget = 0
      const tick = setInterval(() => {
        budget = received + 1024 * 1024
        req.resume()
      }, 20)
      req.pause()
      req.on('data', (c: Buffer) => {
        received += c.length
        if (received >= budget) req.pause()
      })
      req.on('end', () => {
        clearInterval(tick)
        res.writeHead(201).end()
      })
    },
    (host) => upload(host, file, 250, 5_000),
  )
  assert.equal(received, size)
  assert.ok(Date.now() - started > 250, 'the body took longer than the stall timeout')
})

test('the messages read as the spec words them at the default limits', () => {
  assert.equal(
    stalledMessage(UPLOAD_TIMEOUTS.stallMs, 1.2 * 1024 ** 3, 2.9 * 1024 ** 3),
    'Upload stalled — no progress for 60 s after 1.2 GB of 2.9 GB',
  )
  assert.equal(
    unansweredMessage(UPLOAD_TIMEOUTS.responseMs),
    'Upload sent, but the server did not answer within 5 min',
  )
})

test('a server that stops reading mid-body aborts as stalled, naming the progress', async () => {
  const file = archive(64 * 1024 * 1024)
  await withServer(
    (req) => {
      req.once('data', () => req.pause())
    },
    async (host) => {
      await assert.rejects(upload(host, file, 200, 5_000), (e: Error) => {
        assert.match(e.message, /^Upload stalled — no progress for 0\.2 s after \S+ \S+ of 64\.0 MB$/)
        assert.doesNotMatch(e.message, /after 0 B/)
        assert.doesNotMatch(e.message, /s3cret/)
        return true
      })
    },
  )
})

test('a server that takes the whole body and never answers aborts as unanswered', async () => {
  const file = archive(1024 * 1024)
  await withServer(
    (req) => {
      req.resume()
    },
    async (host) => {
      await assert.rejects(
        upload(host, file, 5_000, 200),
        /^Error: Upload sent, but the server did not answer within 0\.2 s$/,
      )
    },
  )
})

test('an answer after the body clears the timers', async () => {
  const file = archive(1024)
  await withServer(
    (req, res) => {
      req.resume()
      req.on('end', () => res.writeHead(201).end())
    },
    async (host) => {
      await upload(host, file, 50, 50)
      await new Promise((r) => setTimeout(r, 120))
    },
  )
})

test('an error status from the server still fails the upload', async () => {
  const file = archive(1024)
  await withServer(
    (req, res) => {
      req.resume()
      req.on('end', () => res.writeHead(507).end())
    },
    async (host) => {
      await assert.rejects(upload(host, file, 5_000, 5_000), /HTTP 507/)
    },
  )
})

test('an early answer leaves no upload timer running', async () => {
  const file = archive(32 * 1024 * 1024)
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
  const before = timers()
  await withServer(
    (_req, res) => {
      res.writeHead(413).end() // before reading any of the body
    },
    async (host) => {
      await assert.rejects(upload(host, file, 60_000, 60_000), /HTTP 413/)
      await new Promise((r) => setImmediate(r))
      assert.equal(timers(), before)
    },
  )
})

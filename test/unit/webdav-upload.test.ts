import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { uploadToWebdav } from '../../server/utils/backups.ts'

// Spec 04.01: a PUT is limited by progress, not by a total deadline. These
// run against a real server so the timers see real socket backpressure.

const base = mkdtempSync(join(tmpdir(), 'srvkit-upload-'))
after(() => rmSync(base, { recursive: true, force: true }))

/** An archive of `bytes` zero bytes on disk. */
function archive(bytes: number): string {
  const file = join(base, `a-${Math.random().toString(36).slice(2)}.tar.gz`)
  writeFileSync(file, Buffer.alloc(bytes))
  return file
}

/** Run `fn` against a server that answers MKCOL itself and hands PUTs to `onPut`. */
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
  const file = archive(48 * 1024 * 1024)
  let received = 0
  const started = Date.now()
  await withServer(
    (req, res) => {
      // Drain in short bursts with pauses well under the stall timeout.
      const tick = setInterval(() => {
        req.resume()
        setTimeout(() => req.pause(), 5)
      }, 40)
      req.pause()
      req.on('data', (c: Buffer) => (received += c.length))
      req.on('end', () => {
        clearInterval(tick)
        res.writeHead(201).end()
      })
    },
    (host) => upload(host, file, 250, 5_000),
  )
  assert.equal(received, 48 * 1024 * 1024)
  assert.ok(Date.now() - started > 250, 'the body took longer than the stall timeout')
})

test('a server that stops reading mid-body aborts as stalled, naming the progress', async () => {
  const file = archive(64 * 1024 * 1024)
  await withServer(
    (req) => {
      // Read the first chunk, then never again.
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
      req.resume() // read everything, reply never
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
      // A leftover timer would abort nothing now, but must not keep firing.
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

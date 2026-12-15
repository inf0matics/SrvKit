import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, mkdirSync, readdirSync, statSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Regression for the 2026-12-14 OOM report: a 2.8 GB PostgreSQL dump grew the
// process to 7.5 GB RSS because the whole pg_dump output was buffered (socket
// response, frame parser, archive read for upload). Memory must not depend on
// the size of the database.

const base = mkdtempSync(join(tmpdir(), 'srvkit-dumpmem-'))
const socketPath = join(base, 'docker.sock')
process.env.DATABASE_PATH = join(base, 'db.sqlite')
process.env.ENCRYPTION_KEY = 'dumpmem-test-key'
process.env.BACKUP_SOURCES_DIR = join(base, 'sources')
process.env.BACKUP_TARGETS_DIR = join(base, 'targets')
process.env.DOCKER_SOCKET = socketPath

const { store } = await import('../../server/utils/srvkit.ts')
const { encryptPassword } = await import('../../server/utils/backups.ts')
const { runBackup } = await import('../../server/utils/runner.ts')

const MB = 1024 * 1024
const DUMP_BYTES = 160 * MB
// One random block, sent over and over. gzip's 32 KB window cannot see the
// repeat, so the archive stays as large as the dump — the upload is exercised
// at full size too.
const BLOCK = randomBytes(1 * MB)
// Frames up to Docker's typical size, so a frame never matches a chunk boundary.
const FRAME_PAYLOAD = 48 * 1024

let server: Server

/** Stream DUMP_BYTES of stdout as Docker frames, honouring backpressure. */
async function streamDump(res: import('node:http').ServerResponse): Promise<void> {
  let sent = 0
  let offset = 0
  while (sent < DUMP_BYTES) {
    const size = Math.min(FRAME_PAYLOAD, DUMP_BYTES - sent, BLOCK.length - offset)
    const header = Buffer.alloc(8)
    header[0] = 1
    header.writeUInt32BE(size, 4)
    res.write(header)
    const ok = res.write(BLOCK.subarray(offset, offset + size))
    sent += size
    offset = (offset + size) % BLOCK.length
    if (!ok) await new Promise((r) => res.once('drain', r))
  }
  res.end()
}

before(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? ''
    req.resume()
    if (req.method === 'POST' && /^\/containers\/[^/]+\/exec$/.test(url)) {
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ Id: 'big' }))
      })
    } else if (req.method === 'POST' && url === '/exec/big/start') {
      res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' })
      void streamDump(res)
    } else if (req.method === 'GET' && url === '/exec/big/json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ExitCode: 0 }))
    } else {
      res.writeHead(404)
      res.end('{}')
    }
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  store().close()
  rmSync(base, { recursive: true, force: true })
})

test('a PostgreSQL dump far larger than the memory budget is streamed to the target', async () => {
  mkdirSync(join(base, 'targets', 'nas'), { recursive: true })
  const targetId = store().createTarget({
    name: 'Local',
    type: 'local',
    host: '',
    username: '',
    password: '',
    rootDir: 'nas',
  }).id
  const jobId = store().createJob({
    targetId,
    name: 'bigdb',
    type: 'postgres',
    sourcePath: '',
    includes: [],
    output: 'single',
    subdirectory: 'db',
    dateSuffix: false,
    timeSuffix: false,
    keepVersions: 0,
    dumpFormat: 'plain',
    trigger: 'cron',
    container: 'pg',
    database: 'app',
    dbUser: 'postgres',
    dbPassword: encryptPassword('s3cret'),
    schedule: '0 3 * * *',
  }).id

  // Buffers live outside the V8 heap; `arrayBuffers` is where a dump held in
  // memory shows up. Sample it for the whole run and keep the peak.
  const baseline = process.memoryUsage().arrayBuffers
  let peak = baseline
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().arrayBuffers)
  }, 5)
  try {
    await runBackup(jobId, 'manual')
  } finally {
    clearInterval(sampler)
  }

  const job = store().getJob(jobId)
  assert.equal(job?.lastError, null)
  assert.equal(job?.lastStatus, 'success')
  assert.equal(job?.lastBytes, DUMP_BYTES)

  const dir = join(base, 'targets', 'nas', 'db')
  assert.deepEqual(readdirSync(dir), ['bigdb.tar.gz'])
  assert.ok(statSync(join(dir, 'bigdb.tar.gz')).size > DUMP_BYTES, 'archive holds the whole dump')

  // Streaming still leaves spent chunks for the GC, and V8 collects external
  // memory in ~64 MB steps — so the floor is ~64 MB at any dump size (measured
  // the same for 80 MB and 320 MB). Buffering showed 3× the dump (480 MB here).
  const grewMb = Math.round((peak - baseline) / MB)
  assert.ok(
    grewMb < 100,
    `buffer memory grew by ${grewMb} MB for a ${DUMP_BYTES / MB} MB dump — it must not scale with the dump`,
  )
})

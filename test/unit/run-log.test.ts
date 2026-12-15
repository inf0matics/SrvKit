import { test, before, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const base = mkdtempSync(join(tmpdir(), 'srvkit-runlog-'))
const socketPath = join(base, 'docker.sock')
process.env.DATABASE_PATH = join(base, 'db.sqlite')
process.env.ENCRYPTION_KEY = 'runlog-test-key'
process.env.BACKUP_SOURCES_DIR = join(base, 'sources')
process.env.BACKUP_TARGETS_DIR = join(base, 'targets')
process.env.DOCKER_SOCKET = socketPath
delete process.env.TELEGRAM_BOT_TOKEN
delete process.env.TELEGRAM_CHAT_ID

const { store } = await import('../../server/utils/srvkit.ts')
const { encryptPassword } = await import('../../server/utils/backups.ts')
const { runBackup, sweepInterruptedRuns } = await import('../../server/utils/runner.ts')
const { formatDuration, targetHost, failedLine } = await import('../../lib/run-log.ts')
const { saveAlertSettings } = await import('../../server/utils/alerts.ts')

const DB_PASSWORD = 'db-pw-must-never-leak'
const TARGET_PASSWORD = 'target-pw-must-never-leak'
const DUMP = 'CREATE TABLE t (a int);\n'

let server: Server
let localTarget = ''
let execMode: 'dump' | 'missing' = 'dump'
let gate: Promise<void> | null = null
let onExec: (() => void) | null = null
let out: string[] = []
let err: string[] = []
const realLog = console.log
const realError = console.error
const realFetch = globalThis.fetch

before(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? ''
    req.resume()
    if (req.method === 'POST' && /^\/containers\/[^/]+\/exec$/.test(url)) {
      req.on('end', async () => {
        onExec?.()
        if (gate) await gate
        if (execMode === 'missing') {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ message: 'No such container: pg' }))
          return
        }
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ Id: 'dump' }))
      })
    } else if (req.method === 'POST' && url === '/exec/dump/start') {
      res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' })
      const payload = Buffer.from(DUMP)
      const header = Buffer.alloc(8)
      header[0] = 1
      header.writeUInt32BE(payload.length, 4)
      res.end(Buffer.concat([header, payload]))
    } else if (req.method === 'GET' && url === '/exec/dump/json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ExitCode: 0 }))
    } else {
      res.writeHead(404)
      res.end('{}')
    }
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))

  mkdirSync(join(base, 'targets', 'nas'), { recursive: true })
  mkdirSync(join(base, 'sources', 'root'), { recursive: true })
  writeFileSync(join(base, 'sources', 'root', 'file.txt'), 'hello')
  localTarget = store().createTarget({
    name: 'Local',
    type: 'local',
    host: '',
    username: '',
    password: '',
    rootDir: 'nas',
  }).id
})

beforeEach(() => {
  out = []
  err = []
  execMode = 'dump'
  gate = null
  onExec = null
  console.log = (...args: unknown[]) => void out.push(args.join(' '))
  console.error = (...args: unknown[]) => void err.push(args.join(' '))
  globalThis.fetch = (async () => ({ ok: true, status: 201 }) as Response) as typeof fetch
})

afterEach(() => {
  console.log = realLog
  console.error = realError
  globalThis.fetch = realFetch
  for (const line of [...out, ...err]) {
    assert.ok(!line.includes(DB_PASSWORD), `DB password in log: ${line}`)
    assert.ok(!line.includes(TARGET_PASSWORD), `target password in log: ${line}`)
  }
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  store().close()
  rmSync(base, { recursive: true, force: true })
})

function postgresJob(name: string, target = localTarget): string {
  return store().createJob({
    targetId: target,
    name,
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
    container: 'workbench-cockpit-db',
    database: 'app',
    dbUser: 'postgres',
    dbPassword: encryptPassword(DB_PASSWORD),
    schedule: '0 3 * * *',
  }).id
}

test('a successful postgres run logs one start and one success line', async () => {
  const jobId = postgresJob('Cockpit')
  await runBackup(jobId, 'cron')

  assert.deepEqual(err, [])
  assert.equal(out.length, 2, `got: ${JSON.stringify(out)}`)
  assert.equal(
    out[0],
    '[backup] "Cockpit" started — postgres, container workbench-cockpit-db, trigger cron',
  )
  assert.match(
    out[1]!,
    new RegExp(
      `^\\[backup\\] "Cockpit" succeeded in \\d+s — dump ${DUMP.length} B, ` +
        'archive \\d+ B → local nas/db/Cockpit\\.tar\\.gz$',
    ),
  )
})

test('a files run says content instead of dump', async () => {
  const jobId = store().createJob({
    targetId: localTarget,
    name: 'Configs',
    type: 'files',
    sourcePath: 'root',
    includes: ['file.txt'],
    output: 'single',
    subdirectory: '',
    dateSuffix: false,
    timeSuffix: false,
    keepVersions: 0,
    dumpFormat: 'plain',
    trigger: 'filewatcher',
    container: '',
    database: '',
    dbUser: '',
    dbPassword: '',
    schedule: '',
  }).id
  await runBackup(jobId, 'filewatcher')

  assert.equal(out[0], '[backup] "Configs" started — files, trigger filewatcher')
  assert.match(out[1]!, / — content 5 B, archive \d+ B → local nas\/Configs\.tar\.gz$/)
})

test('a failed run logs the start line and the recorded error on stderr', async () => {
  execMode = 'missing'
  const jobId = postgresJob('Broken')
  await runBackup(jobId, 'manual')

  const recorded = store().getJob(jobId)!.lastError!
  assert.equal(out.length, 1)
  assert.match(out[0]!, /^\[backup\] "Broken" started — postgres, .*trigger manual$/)
  assert.equal(err.length, 1, `got: ${JSON.stringify(err)}`)
  assert.equal(err[0], `[backup] "Broken" failed after 0s — ${recorded}`)
})

test('a trigger landing mid-run logs one skip line and no second start', async () => {
  const jobId = postgresJob('Busy')
  let open!: () => void
  gate = new Promise((resolve) => (open = resolve))
  const reached = new Promise<void>((resolve) => (onExec = resolve))
  const first = runBackup(jobId, 'cron')
  await reached
  const startedAt = store().getJob(jobId)!.runStartedAt!
  await runBackup(jobId, 'manual')
  open()
  await first

  const starts = out.filter((l) => l.includes('started —'))
  const skips = out.filter((l) => l.includes('skipped'))
  assert.equal(starts.length, 1)
  assert.deepEqual(skips, [
    `[backup] "Busy" skipped — already running (started ${startedAt.slice(11, 19)} UTC), trigger manual`,
  ])
})

test('the startup sweep logs one interrupted line per stale job', async () => {
  const a = postgresJob('Stale A')
  const b = postgresJob('Stale B')
  store().setRunStarted(a, '2026-12-14T03:00:12.000Z')
  store().setRunStarted(b, '2026-12-14T04:30:00.000Z')

  await sweepInterruptedRuns()

  assert.deepEqual(err.filter((l) => l.includes('interrupted')).sort(), [
    '[backup] "Stale A" interrupted — started 2026-12-14 03:00 UTC, SrvKit stopped during the run',
    '[backup] "Stale B" interrupted — started 2026-12-14 04:30 UTC, SrvKit stopped during the run',
  ])
})

test('a WebDAV destination names the host but not the credentials', async () => {
  const webdav = store().createTarget({
    name: 'NC',
    host: 'https://alice:inline-secret@nc.example.com/',
    username: 'alice',
    password: encryptPassword(TARGET_PASSWORD),
    rootDir: 'srvkit',
  }).id
  const jobId = postgresJob('Remote', webdav)
  await runBackup(jobId, 'cron')

  const line = out.find((l) => l.includes('succeeded'))
  assert.ok(line, `got: ${JSON.stringify({ out, err })}`)
  assert.match(line!, / → webdav nc\.example\.com srvkit\/db\/Remote\.tar\.gz$/)
  assert.ok(!line!.includes('alice'))
  assert.ok(!line!.includes('inline-secret'))
})

test('a failure carrying a credentialed WebDAV URL logs it without the userinfo', async () => {
  const webdav = store().createTarget({
    name: 'NC userinfo',
    host: 'https://alice:inline-secret@nc.example.com/',
    username: 'alice',
    password: encryptPassword(TARGET_PASSWORD),
    rootDir: 'srvkit',
  }).id
  const jobId = postgresJob('Userinfo', webdav)
  // Node's fetch refuses the URL before any network I/O, naming it in full.
  globalThis.fetch = realFetch
  await runBackup(jobId, 'cron')

  const line = err.find((l) => l.includes('failed after'))
  assert.ok(line, `got: ${JSON.stringify({ out, err })}`)
  assert.match(line!, /https:\/\/nc\.example\.com\//)
  assert.ok(!line!.includes('inline-secret'), line)
  assert.ok(!line!.includes('alice:'), line)
})

test('the end line is written before a hanging alert channel answers', async () => {
  let answer!: () => void
  const hung = new Promise<void>((resolve) => (answer = resolve))
  globalThis.fetch = (async () => {
    await hung
    return { ok: true, status: 200, json: async () => ({}) } as Response
  }) as typeof fetch
  saveAlertSettings({ token: 'TKN', chatId: '123', enabled: true, recovery: true })
  execMode = 'missing'
  const jobId = postgresJob('Hung alert')
  try {
    const run = runBackup(jobId, 'cron')
    const deadline = Date.now() + 2000
    while (!err.some((l) => l.includes('failed after')) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(
      err.some((l) => l.includes('"Hung alert" failed after')),
      'the failure line must not wait for the alert',
    )
    answer()
    await run
  } finally {
    answer()
    saveAlertSettings({ enabled: false })
  }
})

test('durations read as seconds, minutes and hours', () => {
  assert.equal(formatDuration(400), '0s')
  assert.equal(formatDuration(12_000), '12s')
  assert.equal(formatDuration(252_000), '4m12s')
  assert.equal(formatDuration(65_000), '1m05s')
  assert.equal(formatDuration(3_725_000), '1h02m05s')
})

test('the target host drops userinfo, scheme and path', () => {
  assert.equal(targetHost('https://nc.example.com'), 'nc.example.com')
  assert.equal(targetHost('https://u:p@nc.example.com:8443/dav'), 'nc.example.com:8443')
  assert.equal(targetHost('u:p@nc.example.com/dav'), 'nc.example.com')
})

test('a failure line drops userinfo even when the password holds an @', () => {
  assert.equal(
    failedLine('J', 0, 'Upload failed: https://alice:p@ss@nc.example.com/dav and http://u:v@h:8/x'),
    '[backup] "J" failed after 0s — Upload failed: https://nc.example.com/dav and http://h:8/x',
  )
})

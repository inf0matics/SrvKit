import { test, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A run that started and never finished (OOM kill, container restart) left no
// record and no alert for two weeks. The start is persisted, and the startup
// sweep turns a leftover marker into a failed run that alerts like any other.

const base = mkdtempSync(join(tmpdir(), 'srvkit-interrupted-'))
const socketPath = join(base, 'docker.sock')
process.env.DATABASE_PATH = join(base, 'db.sqlite')
process.env.ENCRYPTION_KEY = 'interrupted-test-key'
process.env.BACKUP_SOURCES_DIR = join(base, 'sources')
process.env.BACKUP_TARGETS_DIR = join(base, 'targets')
process.env.DOCKER_SOCKET = socketPath
delete process.env.TELEGRAM_BOT_TOKEN
delete process.env.TELEGRAM_CHAT_ID

const { store } = await import('../../server/utils/srvkit.ts')
const { encryptPassword } = await import('../../server/utils/backups.ts')
const { runBackup, sweepInterruptedRuns } = await import('../../server/utils/runner.ts')
const { saveAlertSettings, saveTalkSettings } = await import('../../server/utils/alerts.ts')

let server: Server
let targetId = ''
let execMode: 'dump' | 'missing' = 'dump'
let markerSeenDuringDump: string | null | undefined
let watchedJob = ''
let sent: string[] = []
const realFetch = globalThis.fetch

before(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? ''
    req.resume()
    if (req.method === 'POST' && /^\/containers\/[^/]+\/exec$/.test(url)) {
      req.on('end', () => {
        // The dump is blocked here until we answer: observe the marker now.
        markerSeenDuringDump = store().getJob(watchedJob)?.runStartedAt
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
      const payload = Buffer.from('CREATE TABLE t (a int);\n')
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
  targetId = store().createTarget({
    name: 'Local',
    type: 'local',
    host: '',
    username: '',
    password: '',
    rootDir: 'nas',
  }).id
})

beforeEach(() => {
  sent = []
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    sent.push((JSON.parse(init.body) as { text: string }).text)
    return { ok: true, status: 200, json: async () => ({}) } as Response
  }) as typeof fetch
  saveAlertSettings({ token: 'TKN', chatId: '123', enabled: true, recovery: true })
  saveTalkSettings({ enabled: false })
  execMode = 'dump'
  markerSeenDuringDump = undefined
})

after(async () => {
  globalThis.fetch = realFetch
  await new Promise<void>((resolve) => server.close(() => resolve()))
  store().close()
  rmSync(base, { recursive: true, force: true })
})

function postgresJob(name: string, target = targetId): string {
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
    container: 'pg',
    database: 'app',
    dbUser: 'postgres',
    dbPassword: encryptPassword('s3cret'),
    schedule: '0 3 * * *',
  }).id
}

test('a run is marked in progress before the dump starts, and cleared on success', async () => {
  watchedJob = postgresJob('marker-ok')
  await runBackup(watchedJob, 'manual')
  assert.ok(markerSeenDuringDump, 'the marker is set while the dump is running')
  assert.ok(!Number.isNaN(Date.parse(markerSeenDuringDump!)), 'it is an ISO timestamp')
  const job = store().getJob(watchedJob)!
  assert.equal(job.lastStatus, 'success')
  assert.equal(job.runStartedAt, null)
})

test('the marker is cleared when the run fails', async () => {
  execMode = 'missing'
  watchedJob = postgresJob('marker-fail')
  await runBackup(watchedJob, 'manual')
  assert.ok(markerSeenDuringDump, 'the marker is set while the dump is running')
  const job = store().getJob(watchedJob)!
  assert.equal(job.lastStatus, 'failed')
  assert.equal(job.runStartedAt, null)
})

test('a run whose target has vanished leaves no marker behind', async () => {
  const goneTarget = store().createTarget({
    name: 'Gone',
    type: 'local',
    host: '',
    username: '',
    password: '',
    rootDir: 'gone',
  }).id
  const jobId = postgresJob('marker-gone', goneTarget)
  store().deleteTarget(goneTarget)
  await runBackup(jobId, 'manual')
  assert.equal(store().getJob(jobId)?.runStartedAt, null)
})

test('a stale marker is recorded as an interrupted failure', async () => {
  const jobId = postgresJob('stale')
  store().recordRun(jobId, {
    at: '2026-12-01T03:00:00.000Z',
    status: 'success',
    error: null,
    bytes: 10,
  })
  store().setRunStarted(jobId, '2026-12-02T03:00:12.000Z')

  await sweepInterruptedRuns()

  const job = store().getJob(jobId)!
  assert.equal(job.lastStatus, 'failed')
  assert.equal(job.lastRunAt, '2026-12-02T03:00:12.000Z', 'at is the start of the broken run')
  assert.equal(job.lastBytes, null)
  assert.equal(job.failedRuns, 1)
  assert.equal(job.lastSuccessAt, '2026-12-01T03:00:00.000Z', 'last success is untouched')
  assert.equal(job.runStartedAt, null, 'the marker is cleared')
  assert.equal(
    job.lastError,
    'Interrupted — SrvKit stopped during the run (started 03:00 UTC). ' +
      'Common causes: out of memory, container restart. ' +
      "Check the container's memory limit and " +
      "`docker inspect <srvkit> --format '{{.State.OOMKilled}}'`.",
  )
})

test('the sweep opens an incident on a first failure — one alert', async () => {
  const jobId = postgresJob('first-failure')
  store().setRunStarted(jobId, '2026-12-03T03:00:00.000Z')

  await sweepInterruptedRuns()

  const job = store().getJob(jobId)!
  assert.equal(job.alertState, 'failed')
  assert.equal(job.incidentSince, '2026-12-03T03:00:00.000Z')
  assert.equal(sent.length, 1)
  assert.match(sent[0]!, /Backup "first-failure" failed\.\nInterrupted/)
})

test('a job already failing does not get a second opening alert', async () => {
  const jobId = postgresJob('already-failing')
  store().recordRun(jobId, {
    at: '2026-12-04T03:00:00.000Z',
    status: 'failed',
    error: 'boom',
    bytes: null,
  })
  store().setJobAlertState(jobId, 'failed')
  store().setIncidentSince(jobId, '2026-12-04T03:00:00.000Z')
  store().setJobAlertSent(jobId, '2026-12-04T03:00:00.000Z')
  store().setRunStarted(jobId, '2026-12-04T04:00:00.000Z')

  await sweepInterruptedRuns(new Date('2026-12-04T05:00:00.000Z'))

  assert.equal(store().getJob(jobId)?.runStartedAt, null)
  assert.equal(sent.length, 0, 'within the reminder interval: no message')
})

test('with no stale markers the sweep does nothing', async () => {
  const before = store().listJobs()
  await sweepInterruptedRuns()
  assert.deepEqual(store().listJobs(), before)
  assert.equal(sent.length, 0)
})

test('every interrupted run is recorded before the first alert is awaited', async () => {
  const a = postgresJob('slow-alert-a')
  const b = postgresJob('slow-alert-b')
  store().setRunStarted(a, '2026-12-05T03:00:00.000Z')
  store().setRunStarted(b, '2026-12-05T03:30:00.000Z')
  // A channel that hangs: arming triggers must not wait on it.
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    await gate
    sent.push((JSON.parse(init.body) as { text: string }).text)
    return { ok: true, status: 200, json: async () => ({}) } as Response
  }) as typeof fetch

  const alerts = sweepInterruptedRuns()

  for (const id of [a, b]) {
    const job = store().getJob(id)!
    assert.equal(job.lastStatus, 'failed')
    assert.equal(job.runStartedAt, null)
  }
  release()
  await alerts
  assert.equal(sent.length, 2, 'both incidents still alert')
})

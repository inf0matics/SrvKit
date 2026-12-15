import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const base = mkdtempSync(join(tmpdir(), 'srvkit-overdue-'))
process.env.DATABASE_PATH = join(base, 'db.sqlite')
process.env.ENCRYPTION_KEY = 'overdue-test-key'
process.env.BACKUP_SOURCES_DIR = join(base, 'sources')
delete process.env.TELEGRAM_BOT_TOKEN
delete process.env.TELEGRAM_CHAT_ID

const { store } = await import('../../server/utils/srvkit.ts')
const { openStore } = await import('../../lib/store.ts')
const { saveAlertSettings, saveTalkSettings, handleRunResult, setRepeatHours } =
  await import('../../server/utils/alerts.ts')
const { checkOverdueJobs, startupBackupChecks, syncScheduleSince, overdueFields } =
  await import('../../server/utils/overdue.ts')

const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m)
const iso = (day: number, h: number, m = 0) => at(day, h, m).toISOString()
const utc = (isoString: string) => isoString.slice(0, 16).replace('T', ' ') + ' UTC'

let sent: string[] = []
const realFetch = globalThis.fetch
let counter = 0

beforeEach(() => {
  sent = []
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    sent.push((JSON.parse(init.body) as { text: string }).text)
    return { ok: true, status: 200, json: async () => ({}) } as Response
  }) as typeof fetch
  saveAlertSettings({ token: 'TKN', chatId: '123', enabled: true, recovery: true })
  saveTalkSettings({ enabled: false })
  setRepeatHours(24)
  for (const job of store().listJobs()) store().deleteJob(job.id)
})

after(() => {
  globalThis.fetch = realFetch
  store().close()
  rmSync(base, { recursive: true, force: true })
})

function cronJob(name = `Cockpit ${++counter}`): string {
  const id = store().createJob({
    targetId: 't',
    name,
    type: 'postgres',
    sourcePath: '',
    includes: [],
    output: 'single',
    subdirectory: '',
    dateSuffix: false,
    timeSuffix: false,
    keepVersions: 0,
    dumpFormat: 'plain',
    trigger: 'cron',
    container: 'pg',
    database: 'app',
    dbUser: 'postgres',
    dbPassword: '',
    schedule: '0 3 * * *',
  }).id
  store().setJobActive(id, true)
  store().setScheduleSince(id, iso(1, 0))
  store().recordRun(id, { at: iso(14, 3, 5), status: 'success', error: null, bytes: 1 })
  return id
}

test('the first overdue check opens the incident with one message', async () => {
  const id = cronJob('Cockpit')
  await checkOverdueJobs(at(15, 3, 31))

  const job = store().getJob(id)!
  assert.equal(job.alertState, 'failed')
  assert.equal(job.incidentSince, iso(15, 3), 'the incident starts at the missed fire time')
  assert.deepEqual(sent, [
    `⏰ [SrvKit]: Backup "Cockpit" is overdue — expected ${utc(iso(15, 3))}, no run recorded.\n` +
      `Schedule: 0 3 * * *. Last run: ${utc(iso(14, 3, 5))} (success).`,
  ])
})

test('a run recorded while an earlier alert is being sent is not reported overdue', async () => {
  const a = cronJob()
  const b = cronJob()
  const mock = globalThis.fetch
  let first = true
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    if (first) {
      first = false
      const text = (JSON.parse(init.body) as { text: string }).text
      const other = text.includes(`"${store().getJob(a)!.name}"`) ? b : a
      store().recordRun(other, { at: iso(15, 3, 32), status: 'success', error: null, bytes: 1 })
    }
    return mock(url, init as RequestInit)
  }) as typeof fetch

  await checkOverdueJobs(at(15, 3, 31))
  assert.equal(sent.length, 1, 'only the job still silent at check time is alerted')
})

test('checking again 5 minutes later sends nothing; a successful run recovers', async () => {
  const id = cronJob()
  await checkOverdueJobs(at(15, 3, 31))
  await checkOverdueJobs(at(15, 3, 36))
  assert.equal(sent.length, 1, 'idempotent within the reminder interval')

  const run = { at: iso(15, 9), status: 'success' as const, error: null, bytes: 1 }
  store().recordRun(id, run)
  await handleRunResult(id, run)
  assert.equal(store().getJob(id)!.alertState, 'ok')
  assert.equal(sent.length, 2)
  assert.match(sent[1]!, /is back to OK/)
})

test('while still silent, the reminder follows the repeat interval with overdue wording', async () => {
  cronJob('Silent')
  await checkOverdueJobs(at(15, 3, 31))
  await checkOverdueJobs(at(16, 3, 30))
  assert.equal(sent.length, 1, '23 h 59 min after the opening message: not yet')
  await checkOverdueJobs(at(16, 3, 31))
  assert.equal(sent.length, 2)
  assert.match(sent[1]!, /^⏰ \[SrvKit\]: Backup "Silent" still overdue — expected /)
  assert.ok(sent[1]!.includes(utc(iso(16, 3))), 'names the latest missed fire time')
})

test('a failing job that then goes silent gets an overdue reminder, not a new incident', async () => {
  const id = cronJob()
  const run = { at: iso(14, 3, 5), status: 'failed' as const, error: 'boom', bytes: null }
  store().recordRun(id, run)
  await handleRunResult(id, run)
  assert.equal(sent.length, 1)

  await checkOverdueJobs(at(15, 3, 31))
  const job = store().getJob(id)!
  assert.equal(job.incidentSince, iso(14, 3, 5), 'the incident keeps its first failure')
  assert.equal(sent.length, 2, '24 h since the failure alert: reminder due')
  assert.match(sent[1]!, /still overdue/)
})

test('the first failed run after an overdue alert is reported, even inside the reminder interval', async () => {
  const id = cronJob('Late')
  await checkOverdueJobs(at(15, 3, 31))
  assert.equal(sent.length, 1)

  const run = { at: iso(16, 3), status: 'failed' as const, error: 'pg_dump: refused', bytes: null }
  store().recordRun(id, run)
  await handleRunResult(id, run)
  assert.equal(sent.length, 2, 'a real failure is news, not a reminder')
  assert.match(sent[1]!, /Backup "Late" failed\.\npg_dump: refused/)
  assert.equal(store().getJob(id)!.incidentSince, iso(15, 3), 'the incident keeps its start')
})

test('with reminders off, the first failure after an overdue alert is still reported', async () => {
  setRepeatHours(0)
  const id = cronJob()
  await checkOverdueJobs(at(15, 3, 31))
  const run = { at: iso(16, 3), status: 'failed' as const, error: 'boom', bytes: null }
  store().recordRun(id, run)
  await handleRunResult(id, run)
  assert.equal(sent.length, 2)
})

test('after a long outage, the interrupted-run alert is not followed by an instant reminder', async () => {
  const id = cronJob('Outage')
  store().setRunStarted(id, iso(15, 3))
  await startupBackupChecks(at(16, 4))
  assert.equal(sent.length, 1, 'the reminder clock starts when the alert is sent')
  assert.match(sent[0]!, /Backup "Outage" failed\.\nInterrupted/)
})

test('with reminders off, an open overdue incident stays quiet', async () => {
  setRepeatHours(0)
  cronJob()
  await checkOverdueJobs(at(15, 3, 31))
  await checkOverdueJobs(at(20, 3, 31))
  assert.equal(sent.length, 1)
})

test('startup records an interrupted run first, so the job is failed, not overdue', async () => {
  const id = cronJob('Restarted')
  store().setRunStarted(id, iso(15, 3))
  await startupBackupChecks(at(16, 3, 15))

  const job = store().getJob(id)!
  assert.equal(job.alertState, 'failed')
  assert.equal(job.lastRunAt, iso(15, 3))
  assert.equal(sent.length, 1)
  assert.match(sent[0]!, /Backup "Restarted" failed\.\nInterrupted/)
})

test('startup does not reset schedule_since — downtime must be reported', async () => {
  const id = cronJob()
  await startupBackupChecks(at(15, 10))
  assert.equal(store().getJob(id)!.scheduleSince, iso(1, 0))
  assert.equal(sent.length, 1, 'today’s missed run is overdue')
})

test('changing the schedule or re-enabling resets schedule_since; other edits do not', () => {
  const id = cronJob()
  const before = store().getJob(id)!
  const now = at(15, 12)

  syncScheduleSince(before, { ...before, name: 'renamed' }, now)
  assert.equal(store().getJob(id)!.scheduleSince, iso(1, 0))

  syncScheduleSince(before, { ...before, schedule: '0 4 * * *' }, now)
  assert.equal(store().getJob(id)!.scheduleSince, now.toISOString())

  store().setScheduleSince(id, iso(1, 0))
  syncScheduleSince({ ...before, enabled: false }, before, now)
  assert.equal(store().getJob(id)!.scheduleSince, now.toISOString())

  store().setScheduleSince(id, iso(1, 0))
  syncScheduleSince({ ...before, active: false }, before, now)
  assert.equal(store().getJob(id)!.scheduleSince, now.toISOString(), 'first activation')

  store().setScheduleSince(id, iso(1, 0))
  syncScheduleSince(
    { ...before, type: 'sqlite', trigger: 'filewatcher' },
    { ...before, type: 'sqlite', trigger: 'cron' },
    now,
  )
  assert.equal(store().getJob(id)!.scheduleSince, now.toISOString(), 'switched to cron')

  store().setScheduleSince(id, iso(1, 0))
  syncScheduleSince(before, { ...before, enabled: false }, now)
  assert.equal(store().getJob(id)!.scheduleSince, iso(1, 0), 'disabling is not a start')
})

test('the jobs API fields: overdue + overdueSince, computed', () => {
  const job = store().getJob(cronJob())!
  assert.deepEqual(overdueFields(job, at(15, 10)), { overdue: true, overdueSince: iso(15, 3) })
  assert.deepEqual(overdueFields(job, at(14, 10)), { overdue: false, overdueSince: null })
})

test('a run that straddles the fire time raises no overdue alert', async () => {
  const id = cronJob()
  const run = { at: iso(15, 2, 50), status: 'success' as const, error: null, bytes: 1 }
  store().recordRun(id, run, iso(15, 3, 40))
  assert.equal(store().getJob(id)!.lastFinishedAt, iso(15, 3, 40))
  await checkOverdueJobs(at(15, 3, 45))
  assert.deepEqual(sent, [])
})

test('without a finish time, recordRun counts the run as finished when it started', () => {
  const id = cronJob()
  store().recordRun(id, { at: iso(15, 2, 50), status: 'failed', error: 'x', bytes: null })
  assert.equal(store().getJob(id)!.lastFinishedAt, iso(15, 2, 50))
})

test('migration fills last_finished_at from last_run_at on an existing DB', () => {
  const path = join(base, 'old-finished.sqlite')
  openStore(path).close()
  const old = new DatabaseSync(path)
  old.exec('ALTER TABLE jobs DROP COLUMN last_finished_at')
  old.exec(
    `INSERT INTO jobs (id, target_id, name, type, created_at, last_run_at)
     VALUES ('j1', 't', 'old', 'postgres', '2026-01-02T03:04:05.000Z', '2026-01-03T03:00:00.000Z')`,
  )
  old.close()
  const s = openStore(path)
  assert.equal(s.getJob('j1')!.lastFinishedAt, '2026-01-03T03:00:00.000Z')
  s.close()
})

test('migration fills schedule_since from created_at on an existing DB', () => {
  const path = join(base, 'old.sqlite')
  openStore(path).close()
  const old = new DatabaseSync(path)
  old.exec('ALTER TABLE jobs DROP COLUMN schedule_since')
  old.exec(
    `INSERT INTO jobs (id, target_id, name, type, created_at)
     VALUES ('j1', 't', 'old', 'postgres', '2026-01-02T03:04:05.000Z')`,
  )
  old.close()
  const s = openStore(path)
  assert.equal(s.getJob('j1')!.scheduleSince, '2026-01-02T03:04:05.000Z')
  s.close()
})

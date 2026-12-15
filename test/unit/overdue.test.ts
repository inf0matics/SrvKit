import { test } from 'node:test'
import assert from 'node:assert/strict'
import { overdueSince } from '../../lib/overdue.ts'

// Fire times come from croner in the scheduler's timezone (the process's local
// zone), so the cases are written in local time.
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m)
const iso = (day: number, h: number, m = 0) => at(day, h, m).toISOString()

const daily = {
  type: 'postgres',
  trigger: 'cron',
  active: true,
  enabled: true,
  schedule: '0 3 * * *',
  lastFinishedAt: null as string | null,
  scheduleSince: iso(1, 0),
  runStartedAt: null as string | null,
}

test('a run recorded after today’s fire time → not overdue', () => {
  assert.equal(overdueSince({ ...daily, lastFinishedAt: iso(15, 3, 5) }, at(15, 10)), null)
})

test('a missed fire time is overdue only once the grace period is over', () => {
  const job = { ...daily, lastFinishedAt: iso(14, 3, 5) }
  assert.equal(overdueSince(job, at(15, 3, 20)), null, 'inside the 30 min grace')
  assert.equal(overdueSince(job, at(15, 3, 31)), iso(15, 3))
})

test('a run that starts before the fire time and finishes after it covers it', () => {
  // Started 02:50, finished 03:40: last_run_at (the start) predates 03:00.
  const job = { ...daily, lastFinishedAt: iso(15, 3, 40) }
  assert.equal(overdueSince(job, at(15, 3, 45)), null)
  assert.equal(overdueSince(job, at(16, 2, 59)), null, 'covered until the next fire time')
})

test('a new job is measured from schedule_since, not from fire times before it', () => {
  const job = { ...daily, scheduleSince: iso(15, 10) }
  assert.equal(overdueSince(job, at(15, 23)), null)
  assert.equal(overdueSince(job, at(16, 3, 31)), iso(16, 3))
})

test('a failed run after the fire time is not overdue — the failure path owns it', () => {
  assert.equal(overdueSince({ ...daily, lastFinishedAt: iso(15, 3, 1) }, at(15, 10)), null)
})

test('a run in progress is not overdue until it outlasts one interval', () => {
  const job = { ...daily, lastFinishedAt: iso(14, 3, 5), runStartedAt: iso(15, 3) }
  assert.equal(overdueSince(job, at(15, 5)), null)
  assert.equal(overdueSince(job, at(16, 3, 1)), iso(15, 3), 'hung for more than a day')
})

test('disabled, inactive, filewatcher and unscheduled jobs are never overdue', () => {
  const now = at(15, 10)
  assert.equal(overdueSince({ ...daily, enabled: false }, now), null)
  assert.equal(overdueSince({ ...daily, active: false }, now), null)
  assert.equal(overdueSince({ ...daily, type: 'files', trigger: 'filewatcher' }, now), null)
  assert.equal(overdueSince({ ...daily, type: 'sqlite', trigger: 'filewatcher' }, now), null)
  assert.equal(overdueSince({ ...daily, schedule: 'not a cron' }, now), null)
  assert.equal(overdueSince({ ...daily, schedule: '' }, now), null)
})

test('a cron-triggered SQLite job is checked like a container dump', () => {
  const job = { ...daily, type: 'sqlite', trigger: 'cron' }
  assert.equal(overdueSince(job, at(15, 10)), iso(15, 3))
})

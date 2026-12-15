import { Cron } from 'croner'
import { isValidCron, usesCron } from './cron.ts'
import type { JobRecord } from './store.ts'

/** Time a scheduled run gets to finish and be recorded before it counts as missed. */
export const OVERDUE_GRACE_MS = 30 * 60_000

export type OverdueJob = Pick<
  JobRecord,
  'type' | 'trigger' | 'active' | 'enabled' | 'schedule' | 'lastRunAt' | 'scheduleSince' | 'runStartedAt'
>

/**
 * The missed fire time (ISO) when a cron job is overdue, else null. Overdue
 * means silence: the most recent fire time at least the grace period ago has
 * no run recorded after it (any status — a failure alerts on its own) and none
 * after the job's schedule last started. A run still in progress covers it,
 * until it has been running for longer than one schedule interval (hung).
 *
 * Fire times come from the cron expression in the scheduler's timezone, never
 * from the in-process timer, so a restart cannot reset the clock.
 */
export function overdueSince(job: OverdueJob, now: Date): string | null {
  if (!job.active || !job.enabled || !usesCron(job) || !isValidCron(job.schedule)) return null
  const cron = new Cron(job.schedule)
  // previousRuns is exclusive of its reference: +1 ms makes "at least grace" inclusive.
  const [fire] = cron.previousRuns(1, new Date(now.getTime() - OVERDUE_GRACE_MS + 1))
  if (!fire) return null
  const due = fire.getTime()
  const since = Math.max(
    job.lastRunAt ? Date.parse(job.lastRunAt) : -Infinity,
    job.scheduleSince ? Date.parse(job.scheduleSince) : -Infinity,
  )
  if (due <= since) return null
  if (job.runStartedAt) {
    const started = Date.parse(job.runStartedAt)
    const next = cron.nextRun(fire)
    const interval = next ? next.getTime() - due : Infinity
    if (started >= due && now.getTime() - started <= interval) return null
  }
  return fire.toISOString()
}

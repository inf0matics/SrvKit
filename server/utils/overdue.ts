import { store } from './srvkit.ts'
import { handleOverdue } from './alerts.ts'
import { sweepInterruptedRuns } from './runner.ts'
import { usesCron } from '../../lib/cron.ts'
import { overdueSince } from '../../lib/overdue.ts'
import type { JobRecord } from '../../lib/store.ts'

/** How often the overdue check runs after the one at startup. */
export const OVERDUE_CHECK_MS = 5 * 60_000

/** The computed (never stored) overdue state the jobs API exposes. */
export function overdueFields(
  job: JobRecord,
  now = new Date(),
): { overdue: boolean; overdueSince: string | null } {
  const since = overdueSince(job, now)
  return { overdue: since !== null, overdueSince: since }
}

const expectsCron = (job: JobRecord) => job.active && job.enabled && usesCron(job)

/**
 * Reset the overdue baseline when a save or toggle starts or changes the job's
 * cron expectation (first activation, a new schedule, re-enabling, switching to
 * cron), so a job is not overdue the moment it is saved.
 */
export function syncScheduleSince(before: JobRecord, after: JobRecord, now = new Date()): void {
  if (!expectsCron(after)) return
  if (expectsCron(before) && before.schedule === after.schedule) return
  store().setScheduleSince(after.id, now.toISOString())
}

/** Alert on every job whose expected run was not recorded. Never throws. */
export async function checkOverdueJobs(now = new Date()): Promise<void> {
  try {
    for (const job of store().listJobs()) {
      const expected = overdueSince(job, now)
      if (expected) await handleOverdue(job.id, expected, now)
    }
  } catch (e) {
    console.error('[backup] overdue check failed:', (e as Error).message)
  }
}

/**
 * Startup: the interrupted-run sweep first, so a run cut off by the restart
 * counts as a recorded failure rather than silence, then the first overdue
 * check. The sweep records synchronously before the first await, so callers can
 * arm triggers right after calling this without waiting on any alert.
 */
export async function startupBackupChecks(now = new Date()): Promise<void> {
  await sweepInterruptedRuns()
  await checkOverdueJobs(now)
}

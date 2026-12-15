import { store } from './srvkit.ts'
import { handleOverdue } from './alerts.ts'
import { sweepInterruptedRuns } from './runner.ts'
import { usesCron } from '../../lib/cron.ts'
import { overdueSince } from '../../lib/overdue.ts'
import type { JobRecord } from '../../lib/store.ts'

export const OVERDUE_CHECK_MS = 5 * 60_000

export function overdueFields(
  job: JobRecord,
  now = new Date(),
): { overdue: boolean; overdueSince: string | null } {
  const since = overdueSince(job, now)
  return { overdue: since !== null, overdueSince: since }
}

const expectsCron = (job: JobRecord) => job.active && job.enabled && usesCron(job)

export function syncScheduleSince(before: JobRecord, after: JobRecord, now = new Date()): void {
  if (!expectsCron(after)) return
  if (expectsCron(before) && before.schedule === after.schedule) return
  store().setScheduleSince(after.id, now.toISOString())
}

export async function checkOverdueJobs(now = new Date()): Promise<void> {
  try {
    for (const { id } of store().listJobs()) {
      // Re-read each job: an earlier alert's dispatch may have let a run record.
      const job = store().getJob(id)
      if (!job) continue
      const expected = overdueSince(job, now)
      if (expected) await handleOverdue(job.id, expected, now)
    }
  } catch (e) {
    console.error('[backup] overdue check failed:', (e as Error).message)
  }
}

export async function startupBackupChecks(now = new Date()): Promise<void> {
  await sweepInterruptedRuns(now)
  await checkOverdueJobs(now)
}

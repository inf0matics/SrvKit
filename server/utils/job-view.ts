import type { JobRecord } from '../../lib/store.ts'
import { nextRun } from '../../lib/cron.ts'
import { publicJob } from './backups.ts'
import { jobState } from './watcher.ts'
import { overdueFields } from './overdue.ts'

/**
 * A job as the API returns it: no encrypted DB password, with its live state
 * and, for cron jobs, the next scheduled run and whether a run is overdue.
 */
export function jobView(job: JobRecord) {
  return {
    ...publicJob(job),
    ...jobState(job),
    nextRun: nextRun(job.schedule),
    ...overdueFields(job),
  }
}

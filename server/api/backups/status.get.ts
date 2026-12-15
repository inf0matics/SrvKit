import { store } from '../../utils/srvkit.ts'
import { aggregateBackupStatus } from '../../../lib/backup-status.ts'
import { overdueFields } from '../../utils/overdue.ts'

// Aggregate backup health for the sidebar badge: error if any job's last run
// failed or a scheduled run is overdue, ok if all OK/never-run, null when no
// jobs exist.
export default defineEventHandler(() => {
  const jobs = store()
    .listJobs()
    .map((j) => ({ lastStatus: j.lastStatus, ...overdueFields(j) }))
  return { status: aggregateBackupStatus(jobs) }
})

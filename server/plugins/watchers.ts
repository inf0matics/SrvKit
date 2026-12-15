import { registerAllJobs } from '../utils/watcher.ts'
import { registerAllCrons } from '../utils/scheduler.ts'
import { checkOverdueJobs, startupBackupChecks, OVERDUE_CHECK_MS } from '../utils/overdue.ts'

// On startup, first record every run the last process died in the middle of,
// before any trigger can start a new run of the same job. Then re-arm every
// active job's trigger: filewatchers for Files/SQLite jobs and cron schedules
// for PostgreSQL jobs. No backup runs until a watched file changes or a
// schedule fires. Nitro does not await plugins, and a slow alert channel must
// not delay arming, so the startup alerts finish in the background.
export default defineNitroPlugin(() => {
  void startupBackupChecks()
  registerAllJobs()
  registerAllCrons()
  setInterval(() => void checkOverdueJobs(), OVERDUE_CHECK_MS)
})

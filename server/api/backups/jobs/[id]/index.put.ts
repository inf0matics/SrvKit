import { store } from '../../../../utils/srvkit.ts'
import { parseJobInput, publicJob, refuseJobField } from '../../../../utils/backups.ts'
import { JOB_REFUSALS } from '../../../../../lib/jobRefusals.ts'
import { registerJob, unregisterJob } from '../../../../utils/watcher.ts'
import { registerCron, unregisterCron } from '../../../../utils/scheduler.ts'
import { usesCron } from '../../../../../lib/cron.ts'
import { syncScheduleSince } from '../../../../utils/overdue.ts'

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')!
  const existing = store().getJob(id)
  if (!existing) {
    throw createError({ statusCode: 404, statusMessage: 'Job not found' })
  }
  const body = await readBody<Record<string, unknown>>(event)
  // Full validation — saving activates the job and starts its trigger.
  const input = parseJobInput(body, id)
  // A blank DB password (PostgreSQL/MySQL) means "keep the stored one".
  if (input.type === 'postgres' || input.type === 'mysql') {
    if (!input.dbPassword) input.dbPassword = existing.dbPassword
    if (!input.dbPassword) {
      throw refuseJobField(JOB_REFUSALS.dbPassword)
    }
  }
  store().updateJob(id, input)
  store().setJobActive(id, true)
  const job = store().getJob(id)!
  syncScheduleSince(existing, job)

  // Route activation to the job's trigger: cron schedule or filewatcher.
  if (usesCron(job)) {
    unregisterJob(job.id)
    registerCron(job)
  } else {
    unregisterCron(job.id)
    registerJob(job)
  }
  return publicJob(job)
})

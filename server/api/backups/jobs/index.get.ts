import { store } from '../../../utils/srvkit.ts'
import { jobView } from '../../../utils/job-view.ts'

// List jobs, optionally by ?targetId=.
export default defineEventHandler((event) => {
  const targetId = getQuery(event).targetId
  return store()
    .listJobs()
    .filter((j) => typeof targetId !== 'string' || j.targetId === targetId)
    .map(jobView)
})

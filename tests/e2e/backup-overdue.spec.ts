import { test, expect, type Page, type APIResponse } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'

// A scheduled job that has silently missed its run must not look healthy. No
// API can make a job overdue (saving resets its schedule baseline to now), so
// the job is created through the API and its baseline backdated in the e2e DB.
//
// Runs before backups.spec (alphabetical) and deletes everything it creates, so
// backups.spec still sees the empty-targets state.
const PASSWORD = 'correct horse battery staple e2e'
const DB = `./.data/e2e-${process.env.E2E_RESOLVED_PORT}.db`

test.describe.serial('backup overdue', () => {
  let page: Page
  let targetId = ''
  let jobId = ''

  const ok = async (r: APIResponse) => {
    expect(r.ok(), `${r.url()} → ${r.status()}`).toBeTruthy()
    return r.json()
  }

  const withDb = <T>(fn: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(DB)
    try {
      return fn(db)
    } finally {
      db.close()
    }
  }
  const backdate = () =>
    withDb((db) =>
      db
        .prepare('UPDATE jobs SET schedule_since = ? WHERE id = ?')
        .run(new Date(Date.now() - 3 * 86_400_000).toISOString(), jobId),
    )
  // The PUT and enabled handlers must reset the baseline, or old fire times count as missed.
  const expectFreshBaseline = (what: string) => {
    const row = withDb((db) =>
      db.prepare('SELECT schedule_since FROM jobs WHERE id = ?').get(jobId),
    ) as { schedule_since: string | null }
    const age = Date.now() - Date.parse(row.schedule_since ?? '')
    expect(age, `${what} resets schedule_since`).toBeLessThan(60_000)
  }

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage()
    await page.goto('/')
    const setup = await page
      .getByRole('button', { name: 'Save & continue' })
      .isVisible()
      .catch(() => false)
    if (setup) {
      await page.getByPlaceholder('Your own passphrase').fill(PASSWORD)
      await page.getByRole('button', { name: 'Save & continue' }).click()
    } else {
      await page.getByPlaceholder('Passphrase').fill(PASSWORD)
      await page.getByRole('button', { name: 'Login', exact: true }).click()
    }
    await page.waitForURL(/\/app\/dashboard$/)

    const target = await ok(
      await page.request.post('/api/backups/targets', {
        data: { name: 'Overdue Target', host: 'http://127.0.0.1:1', username: 'u', password: 'p' },
      }),
    )
    targetId = target.id
    const job = await ok(
      await page.request.post('/api/backups/jobs', {
        data: { targetId, name: 'Nightly DB', type: 'sqlite' },
      }),
    )
    jobId = job.id
    await ok(
      await page.request.put(`/api/backups/jobs/${jobId}`, {
        data: {
          targetId,
          name: 'Nightly DB',
          type: 'sqlite',
          sourcePath: 'app.db',
          includes: [],
          output: 'single',
          subdirectory: '',
          dateSuffix: false,
          timeSuffix: false,
          trigger: 'cron',
          schedule: '0 3 * * *',
        },
      }),
    )
    expectFreshBaseline('saving a cron schedule')
    const setEnabled = (enabled: boolean) =>
      page.request.post(`/api/backups/jobs/${jobId}/enabled`, { data: { enabled } })
    await ok(await setEnabled(false))
    backdate()
    await ok(await setEnabled(true))
    expectFreshBaseline('re-enabling')
    backdate()
  })

  test.afterAll(async () => {
    if (jobId) await page.request.delete(`/api/backups/jobs/${jobId}`)
    if (targetId) await page.request.delete(`/api/backups/targets/${targetId}`)
    await page.close()
  })

  test('the jobs list shows Overdue and the sidebar badge turns red', async () => {
    await page.goto(`/app/backups/${targetId}`)
    await expect(page.getByTestId('job-overdue')).toHaveText(
      /Overdue · expected .+, no run recorded/,
    )
    await expect(page.getByTestId('backups-badge')).toHaveText('ERROR')
  })

  test('the job page says so too', async () => {
    await page.goto(`/app/backups/${targetId}/jobs/${jobId}/edit`)
    await expect(page.getByTestId('job-overdue')).toContainText('Overdue · expected')
  })
})

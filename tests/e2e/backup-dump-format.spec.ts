import { test, expect, type Page, type APIResponse } from '@playwright/test'

// A PostgreSQL job offers Custom (pg_restore) or Plain SQL (psql), and shows the
// matching restore command. E2E has no Docker socket, so the Add Job modal
// cannot create the job and the container dropdown is empty: the job is created
// and given its connection through the API, and the format is chosen in the UI.
//
// Runs before backups.spec (alphabetical) and deletes everything it creates, so
// backups.spec still sees the empty-targets state.
const PASSWORD = 'correct horse battery staple e2e'

test.describe.serial('backup dump format', () => {
  let page: Page
  let targetId = ''
  let jobId = ''

  const ok = async (r: APIResponse) => {
    expect(r.ok(), `${r.url()} → ${r.status()}`).toBeTruthy()
    return r.json()
  }
  const editPage = () => page.goto(`/app/backups/${targetId}/jobs/${jobId}/edit`)
  const custom = () => page.getByRole('radio', { name: /^Custom/ })
  const plain = () => page.getByRole('radio', { name: /^Plain SQL/ })
  const hint = () => page.getByTestId('restore-hint')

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
        data: { name: 'Dump Target', host: 'http://127.0.0.1:1', username: 'u', password: 'p' },
      }),
    )
    targetId = target.id
    const job = await ok(
      await page.request.post('/api/backups/jobs', {
        data: { targetId, name: 'Cockpit', type: 'postgres' },
      }),
    )
    jobId = job.id
  })

  test.afterAll(async () => {
    if (jobId) await page.request.delete(`/api/backups/jobs/${jobId}`)
    if (targetId) await page.request.delete(`/api/backups/targets/${targetId}`)
    await page.close()
  })

  test('a new PostgreSQL job opens with Custom and the pg_restore hint', async () => {
    await editPage()
    await expect(custom()).toBeChecked()
    await expect(hint()).toHaveText(
      'tar xzf Cockpit.tar.gz && pg_restore -U <user> -d <db> --clean Cockpit.dump',
    )
    // Nothing has run yet, so there is no "next run" to warn about.
    await expect(page.getByTestId('dump-format-note')).toHaveCount(0)
  })

  test('switching to Plain updates the hint, and the choice persists', async () => {
    // The connection the UI cannot pick without Docker; no format sent, so it stays Custom.
    await ok(
      await page.request.put(`/api/backups/jobs/${jobId}`, {
        data: {
          targetId,
          name: 'Cockpit',
          type: 'postgres',
          container: 'cockpit-db',
          database: 'cockpit',
          dbUser: 'postgres',
          dbPassword: 'pw',
          schedule: '0 3 * * *',
          dateSuffix: true,
        },
      }),
    )
    await editPage()
    await expect(custom()).toBeChecked()
    await expect(hint()).toHaveText(
      'tar xzf Cockpit_….tar.gz && pg_restore -U postgres -d cockpit --clean Cockpit.dump',
    )

    await plain().check()
    await expect(hint()).toHaveText(
      'tar xzf Cockpit_….tar.gz && psql -U postgres -d cockpit -f Cockpit.sql',
    )
    await expect(page.getByTestId('dump-format-note')).toHaveText(
      'The new format takes effect on the next run.',
    )

    await page.getByRole('button', { name: 'Save' }).click()
    await page.waitForURL(new RegExp(`/app/backups/${targetId}$`))

    await editPage()
    await expect(plain()).toBeChecked()
    await expect(page.getByTestId('dump-format-note')).toHaveCount(0)
    const saved = await ok(await page.request.get(`/api/backups/jobs/${jobId}`))
    expect(saved.dumpFormat).toBe('plain')
  })

  test('a MySQL job offers no format choice', async () => {
    const mysql = await ok(
      await page.request.post('/api/backups/jobs', {
        data: { targetId, name: 'Shop', type: 'mysql' },
      }),
    )
    await page.goto(`/app/backups/${targetId}/jobs/${mysql.id}/edit`)
    await expect(page.getByLabel('Database')).toBeVisible()
    await expect(page.getByTestId('dump-format')).toHaveCount(0)
    await page.request.delete(`/api/backups/jobs/${mysql.id}`)
  })
})

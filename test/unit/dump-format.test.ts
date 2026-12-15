import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dumpFileName, restoreCommand } from '../../lib/dump-format.ts'

const base = mkdtempSync(join(tmpdir(), 'srvkit-dumpformat-'))
process.env.DATABASE_PATH = join(base, 'db.sqlite')
process.env.ENCRYPTION_KEY = 'dumpformat-key'
process.env.BACKUP_SOURCES_DIR = join(base, 'sources')

const { store } = await import('../../server/utils/srvkit.ts')
const { parseNewJob, parseJobInput } = await import('../../server/utils/backups.ts')

let targetId = ''

before(() => {
  mkdirSync(join(base, 'sources', 'root'), { recursive: true })
  writeFileSync(join(base, 'sources', 'root', 'file.txt'), 'hello')
  targetId = store().createTarget({
    name: 'T',
    type: 'local',
    host: '',
    username: '',
    password: '',
    rootDir: 'nas',
  }).id
})

const pgBody = (over: Record<string, unknown> = {}) => ({
  targetId,
  name: 'Cockpit',
  type: 'postgres',
  container: 'db',
  database: 'cockpit',
  dbUser: 'postgres',
  dbPassword: 'pw',
  schedule: '0 3 * * *',
  ...over,
})

const filesBody = (over: Record<string, unknown> = {}) => ({
  targetId,
  name: 'Configs',
  type: 'files',
  sourcePath: 'root',
  includes: ['file.txt'],
  ...over,
})

/** The 400 the handler turns a refusal into, or null when accepted. */
function statusOf(fn: () => unknown): number | null {
  try {
    fn()
    return null
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}

/* ---- create (the Add Job modal) ---- */

test('a new PostgreSQL job defaults to custom format', () => {
  assert.equal(parseNewJob({ targetId, name: 'New', type: 'postgres' }).dumpFormat, 'custom')
})

test('a new PostgreSQL job may ask for plain explicitly', () => {
  const input = parseNewJob({ targetId, name: 'New', type: 'postgres', dumpFormat: 'plain' })
  assert.equal(input.dumpFormat, 'plain')
})

test('create rejects an unknown dump format with 400', () => {
  assert.equal(
    statusOf(() => parseNewJob({ targetId, name: 'New', type: 'postgres', dumpFormat: 'tar' })),
    400,
  )
})

test('create ignores the dump format for every non-PostgreSQL type', () => {
  for (const type of ['files', 'sqlite', 'mysql']) {
    const input = parseNewJob({ targetId, name: `N-${type}`, type, dumpFormat: 'tar' })
    assert.equal(input.dumpFormat, 'plain', type)
  }
})

/* ---- save (the edit page) ---- */

test('save rejects dumpFormat "tar" with 400', () => {
  assert.equal(statusOf(() => parseJobInput(pgBody({ dumpFormat: 'tar' }))), 400)
})

test('save rejects a dump format that is not a string', () => {
  assert.equal(statusOf(() => parseJobInput(pgBody({ dumpFormat: 1 }))), 400)
})

test('save stores the chosen dump format', () => {
  assert.equal(parseJobInput(pgBody({ dumpFormat: 'plain' })).dumpFormat, 'plain')
  assert.equal(parseJobInput(pgBody({ dumpFormat: 'custom' })).dumpFormat, 'custom')
})

test('save ignores the dump format for a files job', () => {
  const input = parseJobInput(filesBody({ dumpFormat: 'tar' }))
  assert.equal(input.dumpFormat, 'plain')
})

test('a save that leaves the field out keeps the stored format', () => {
  // An older client predates the field: it must not flip an existing job.
  for (const stored of ['plain', 'custom'] as const) {
    const job = store().createJob({
      ...parseNewJob({ targetId, name: `Keep-${stored}`, type: 'postgres' }),
      dumpFormat: stored,
    })
    const input = parseJobInput(pgBody({ name: `Keep-${stored}` }), job.id)
    assert.equal(input.dumpFormat, stored)
  }
})

/* ---- names shown to the operator ---- */

test('the file inside the archive is <name>.sql or <name>.dump', () => {
  assert.equal(dumpFileName('Cockpit', 'plain'), 'Cockpit.sql')
  assert.equal(dumpFileName('Cockpit', 'custom'), 'Cockpit.dump')
  assert.equal(dumpFileName('a/b\\c', 'custom'), 'a_b_c.dump')
})

test('the restore hint names the job, user and database', () => {
  const job = { name: 'Cockpit', dbUser: 'postgres', database: 'cockpit' }
  assert.equal(
    restoreCommand({ ...job, dumpFormat: 'custom' }, 'Cockpit_….tar.gz'),
    'tar xzf Cockpit_….tar.gz && pg_restore -U postgres -d cockpit --clean Cockpit.dump',
  )
  assert.equal(
    restoreCommand({ ...job, dumpFormat: 'plain' }, 'Cockpit.tar.gz'),
    'tar xzf Cockpit.tar.gz && psql -U postgres -d cockpit -f Cockpit.sql',
  )
})

test('the restore hint quotes names a shell would split', () => {
  const job = { name: 'My DB', dbUser: 'postgres', database: 'app', dumpFormat: 'custom' as const }
  assert.equal(
    restoreCommand(job, 'My DB_….tar.gz'),
    "tar xzf 'My DB_….tar.gz' && pg_restore -U postgres -d app --clean 'My DB.dump'",
  )
})

test('the restore hint shows placeholders for a user or database not yet filled in', () => {
  const job = { name: 'Cockpit', dbUser: '', database: '', dumpFormat: 'plain' as const }
  assert.equal(
    restoreCommand(job, 'Cockpit.tar.gz'),
    'tar xzf Cockpit.tar.gz && psql -U <user> -d <db> -f Cockpit.sql',
  )
})

/**
 * How a PostgreSQL job dumps (spec 11.02): `plain` SQL text, or pg_dump's
 * `custom` format — binary, compressed, keeps `bytea` binary instead of
 * doubling it as hex. Shared by the server and the job form, so the file the
 * runner archives and the one the restore hint names cannot drift apart.
 */
export type DumpFormat = 'plain' | 'custom'

export function isDumpFormat(v: unknown): v is DumpFormat {
  return v === 'plain' || v === 'custom'
}

/** The dump file inside a job's archive: `<name>.sql` or `<name>.dump`. */
export function dumpFileName(jobName: string, format: DumpFormat): string {
  return jobName.replace(/[\\/]/g, '_') + (format === 'custom' ? '.dump' : '.sql')
}

/** Quote a word only when a shell would split or expand it. */
function shellWord(s: string): string {
  return s && !/[\s'"\\$`*?[\]()<>|&;#~!{}^]/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

export interface RestoreNaming {
  name: string
  dbUser: string
  database: string
  dumpFormat: DumpFormat
}

/**
 * The commands that restore one of the job's archives, for the job page. A user
 * or database not filled in yet shows as a bare `<user>` / `<db>` placeholder.
 */
export function restoreCommand(job: RestoreNaming, archive: string): string {
  const file = shellWord(dumpFileName(job.name, job.dumpFormat))
  const user = job.dbUser ? shellWord(job.dbUser) : '<user>'
  const db = job.database ? shellWord(job.database) : '<db>'
  const restore =
    job.dumpFormat === 'custom'
      ? `pg_restore -U ${user} -d ${db} --clean ${file}`
      : `psql -U ${user} -d ${db} -f ${file}`
  return `tar xzf ${shellWord(archive)} && ${restore}`
}

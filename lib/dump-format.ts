export type DumpFormat = 'plain' | 'custom'

export function isDumpFormat(v: unknown): v is DumpFormat {
  return v === 'plain' || v === 'custom'
}

export function dumpFileName(jobName: string, format: DumpFormat): string {
  return jobName.replace(/[\\/]/g, '_') + (format === 'custom' ? '.dump' : '.sql')
}

function shellWord(s: string): string {
  return s && !/[\s'"\\$`*?[\]()<>|&;#~!{}^]/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

export interface RestoreNaming {
  name: string
  dbUser: string
  database: string
  dumpFormat: DumpFormat
}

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

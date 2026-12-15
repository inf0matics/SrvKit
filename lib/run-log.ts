import { formatBytes } from './bytes.ts'

/**
 * One line at the start and one at the end of every backup run, so the
 * container log alone says what ran, when, how big, how long and why it
 * failed. Lines name the target by type, host and relative path only — never
 * credentials. The job name is JSON-quoted, which also escapes any newline.
 */

export type Trigger = 'cron' | 'manual' | 'filewatcher'

const PREFIX = '[backup]'

/** `12s`, `4m12s`, `1h02m05s`. */
export function formatDuration(ms: number): string {
  const total = Math.floor(ms / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  if (h > 0) return `${h}h${pad(m)}m${pad(s)}s`
  if (m > 0) return `${m}m${pad(s)}s`
  return `${s}s`
}

/** A WebDAV host as `host[:port]`, without scheme, userinfo or path. */
export function targetHost(host: string): string {
  const authority = host.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0]!
  return authority.slice(authority.lastIndexOf('@') + 1)
}

/** Where an archive went: `local <path>` or `webdav <host> <path>`. */
export function destination(type: string, host: string, path: string): string {
  return type === 'local' ? `local ${path}` : `webdav ${targetHost(host)} ${path}`
}

const quoted = (name: string) => `${PREFIX} ${JSON.stringify(name)}`

export function startedLine(
  job: { name: string; type: string; container: string },
  trigger: Trigger,
): string {
  const container =
    job.type === 'postgres' || job.type === 'mysql' ? `, container ${job.container}` : ''
  return `${quoted(job.name)} started — ${job.type}${container}, trigger ${trigger}`
}

export function succeededLine(
  job: { name: string; type: string },
  ms: number,
  bytes: number,
  archiveBytes: number,
  dest: string,
): string {
  const label = job.type === 'files' ? 'content' : 'dump'
  return (
    `${quoted(job.name)} succeeded in ${formatDuration(ms)} — ` +
    `${label} ${formatBytes(bytes)}, archive ${formatBytes(archiveBytes)} → ${dest}`
  )
}

export function failedLine(name: string, ms: number, error: string): string {
  return `${quoted(name)} failed after ${formatDuration(ms)} — ${error}`
}

export function skippedLine(name: string, startedAt: string, trigger: Trigger): string {
  return (
    `${quoted(name)} skipped — already running ` +
    `(started ${startedAt.slice(11, 19)} UTC), trigger ${trigger}`
  )
}

export function interruptedLine(name: string, startedAt: string): string {
  const when = startedAt.slice(0, 16).replace('T', ' ')
  return `${quoted(name)} interrupted — started ${when} UTC, SrvKit stopped during the run`
}

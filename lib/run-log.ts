import { formatBytes } from './bytes.ts'
import { formatTimestamp } from './peer-heartbeat.ts'

export type Trigger = 'cron' | 'manual' | 'filewatcher'

const PREFIX = '[backup]'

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

export function targetHost(host: string): string {
  const authority = host.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0]!
  return authority.slice(authority.lastIndexOf('@') + 1)
}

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

// A WebDAV host saved as `https://user:pass@…` reaches the error text in full:
// Node's fetch names the URL when it refuses one carrying credentials.
export const withoutUserinfo = (text: string) =>
  text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/]*@/gi, '$1')

export function failedLine(name: string, ms: number, error: string): string {
  return `${quoted(name)} failed after ${formatDuration(ms)} — ${withoutUserinfo(error)}`
}

export function skippedLine(name: string, startedAt: string, trigger: Trigger): string {
  return (
    `${quoted(name)} skipped — already running ` +
    `(started ${startedAt.slice(11, 19)} UTC), trigger ${trigger}`
  )
}

export function interruptedLine(name: string, startedAt: string): string {
  return (
    `${quoted(name)} interrupted — started ${formatTimestamp(Date.parse(startedAt))}, ` +
    'SrvKit stopped during the run'
  )
}

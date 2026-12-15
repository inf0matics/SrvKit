import { join, isAbsolute, normalize } from 'node:path'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { createError } from 'h3'
import { encrypt, decrypt } from '../../lib/crypto.ts'
import { JOB_REFUSALS, type JobRefusal } from '../../lib/jobRefusals.ts'
import {
  listSources,
  listDbFiles,
  listChildren,
  buildTree,
  missingIncludes,
  type TreeNode,
  type ChildNode,
} from '../../lib/sources.ts'
import type { JobInput, JobRecord } from '../../lib/store.ts'
import { isSqliteFile, isWalDatabase } from '../../lib/sqlite-backup.ts'
import { isValidCron } from '../../lib/cron.ts'
import { isDumpFormat, type DumpFormat } from '../../lib/dump-format.ts'
import { formatBytes } from '../../lib/bytes.ts'
import { formatInterval } from '../../lib/peer-heartbeat.ts'
import { resolveWithin, isSafeRelPath } from '../../lib/paths.ts'
import {
  isValidRetention,
  MIN_KEEP_VERSIONS,
  type RetentionColumns,
} from '../../lib/retention.ts'
import { store } from './srvkit.ts'

/** Base directory holding the mounted backup sources. */
export function sourcesDir(): string {
  return process.env.BACKUP_SOURCES_DIR || '/backups'
}

/** Source directories (Files jobs). */
export function getSources(): string[] {
  return listSources(sourcesDir())
}

/** Source .db files (SQLite jobs). */
export function getDbSources(): string[] {
  return listDbFiles(sourcesDir())
}

/** Archive filename for a job, with optional _YYYY-MM-DD and _HH-MM-SS suffixes. */
export function archiveFilename(
  name: string,
  dateSuffix: boolean,
  timeSuffix = false,
  date = new Date(),
): string {
  const iso = date.toISOString()
  const datePart = dateSuffix ? `_${iso.slice(0, 10)}` : ''
  const timePart = timeSuffix ? `_${iso.slice(11, 19).replace(/:/g, '-')}` : ''
  return `${name}${datePart}${timePart}.tar.gz`
}

/** File tree for a source, or null if the name isn't a known source. */
export function getSourceTree(name: string): TreeNode[] | null {
  if (!getSources().includes(name)) return null
  return buildTree(join(sourcesDir(), name))
}

/**
 * Resolve a base-relative path to an absolute path, or null if it escapes.
 * Same guard the writable targets mount uses: a symlink inside the sources
 * mount must not be able to point out of it either.
 */
export function resolveSourcePath(rel: string): string | null {
  return resolveWithin(sourcesDir(), rel)
}

/** Direct children of a base-relative path (lazy tree), or null if invalid. */
export function getChildren(rel: string): ChildNode[] | null {
  const full = resolveSourcePath(rel)
  if (!full) return null
  return listChildren(full, rel)
}

/** Of a Files job's `includes`, those that no longer exist under `sourcePath`. */
export function getMissingIncludes(sourcePath: string, includes: string[]): string[] {
  return missingIncludes(sourcesDir(), sourcePath, includes)
}

function baseJobFields(body: Record<string, unknown> | null) {
  const name = trimStr(body?.name)
  const targetId = trimStr(body?.targetId)
  const type = trimStr(body?.type) || 'files'
  if (!name || !targetId) {
    throw createError({ statusCode: 400, statusMessage: 'name and targetId are required' })
  }
  // The name becomes the archive filename on the target: a slash or `..` would
  // place it outside the job's folder, anywhere in a linked WebDAV account.
  if (/[\\/]/.test(name) || name === '.' || name === '..') {
    throw refuseJobField({
      field: 'name',
      message: 'The name cannot contain / or \\, or be . or ..',
    })
  }
  if (type !== 'files' && type !== 'sqlite' && type !== 'postgres' && type !== 'mysql') {
    throw createError({ statusCode: 400, statusMessage: 'unsupported job type' })
  }
  if (!store().getTarget(targetId)) {
    throw createError({ statusCode: 400, statusMessage: 'unknown target' })
  }
  return { name, targetId, type }
}

/** Empty PostgreSQL fields, shared by every non-postgres job. */
const emptyPgFields = { container: '', database: '', dbUser: '', dbPassword: '' }

function parseDumpFormat(
  type: string,
  raw: unknown,
  fallback: DumpFormat,
): DumpFormat {
  if (type !== 'postgres') return 'plain'
  if (raw === undefined || raw === null) return fallback
  if (!isDumpFormat(raw)) {
    throw refuseJobField({
      field: 'dumpFormat',
      message: 'Dump format must be plain or custom.',
    })
  }
  return raw
}

/** Minimal create: just name + type. The job is created inactive, no source. */
export function parseNewJob(body: Record<string, unknown> | null): JobInput {
  const { name, targetId, type } = baseJobFields(body)
  return {
    targetId,
    name,
    type,
    sourcePath: '',
    includes: [],
    output: 'single',
    subdirectory: '',
    dateSuffix: false,
    timeSuffix: false,
    keepVersions: 0,
    dumpFormat: parseDumpFormat(type, body?.dumpFormat, 'custom'),
    trigger: 'filewatcher',
    schedule: '',
    ...emptyPgFields,
  }
}

/** Strip the encrypted DB password from a job before returning it to the UI. */
export function publicJob(job: JobRecord): Omit<JobRecord, 'dbPassword'> & {
  hasDbPassword: boolean
} {
  const { dbPassword, ...rest } = job
  return { ...rest, hasDbPassword: !!dbPassword }
}

/**
 * A refused field, as the client's `apiErrorField` expects it: the wording in
 * `statusMessage`, the field it belongs to in `data`.
 */
export function refuseJobField({ field, message }: JobRefusal) {
  return createError({ statusCode: 400, statusMessage: message, data: { field } })
}

/**
 * Full validation for saving (activating) a job from the edit page.
 * `excludeJobId` is the job being edited, so it does not collide with itself.
 */
export function parseJobInput(
  body: Record<string, unknown> | null,
  excludeJobId = '',
): JobInput {
  const { name, targetId, type } = baseJobFields(body)
  const sourcePath = trimStr(body?.sourcePath)
  const output = trimStr(body?.output) || 'single'
  const subdirectory = normalizeRoot(body?.subdirectory)
  // Joined onto the target root at upload time, so a `..` here would climb out
  // of the configured root. The local driver would still refuse the write; a
  // WebDAV share would happily accept it anywhere in the linked account.
  if (!isSafeRelPath(subdirectory)) {
    throw refuseJobField({
      field: 'subdirectory',
      message: 'The sub-directory must stay inside the target root.',
    })
  }
  const dateSuffix = body?.dateSuffix === true
  const timeSuffix = body?.timeSuffix === true
  // Absent means an older client that predates retention: default it off. A
  // value that is present but unusable is rejected rather than coerced — a
  // silent fall back to 0 would store "keep everything" while the user believes
  // they asked for a count, and nothing would ever be cleaned up.
  const rawKeep = body?.keepVersions
  let keepVersions = 0
  if (rawKeep !== undefined && rawKeep !== null && rawKeep !== '') {
    if (!Number.isInteger(rawKeep) || (rawKeep as number) < 0) {
      throw refuseJobField({
        field: 'keepVersions',
        message: 'Versions to keep must be a whole number.',
      })
    }
    keepVersions = rawKeep as number
  }
  // Unreachable through the form, but a stale client or a hand-crafted request
  // must not create a job that silently never cleans up, or one carrying a keep
  // count that its rotation ignores.
  const columns = { dateSuffix, timeSuffix, keepVersions }
  if (!isValidRetention(columns)) {
    throw createError({ statusCode: 400, statusMessage: retentionProblem(columns) })
  }
  // Archives are matched by job name, so two jobs writing the same names into
  // one folder cannot tell their histories apart and retention would delete the
  // other's backups. Refuse the collision where it is created.
  const twin = store()
    .listJobs()
    .find(
      (j) =>
        j.id !== excludeJobId &&
        j.name === name &&
        j.targetId === targetId &&
        j.subdirectory === subdirectory,
    )
  if (twin) {
    throw refuseJobField({
      field: 'name',
      message: 'Another job already writes this name to that folder.',
    })
  }

  const storedFormat = excludeJobId ? store().getJob(excludeJobId)?.dumpFormat : undefined
  const dumpFormat = parseDumpFormat(type, body?.dumpFormat, storedFormat ?? 'plain')

  const includes = Array.isArray(body?.includes)
    ? (body.includes as unknown[])
        .filter((e): e is string => typeof e === 'string')
        .filter(isSafeInclude) // drop ../ escapes and absolute paths
    : []

  const pg = { ...emptyPgFields }
  let trigger = 'filewatcher'
  let schedule = ''

  if (type === 'postgres' || type === 'mysql') {
    pg.container = trimStr(body?.container)
    pg.database = trimStr(body?.database)
    pg.dbUser = trimStr(body?.dbUser)
    schedule = trimStr(body?.schedule)
    trigger = 'cron' // container DB dumps are always cron-triggered
    const password = typeof body?.dbPassword === 'string' ? body.dbPassword : ''
    if (!pg.container) throw refuseJobField(JOB_REFUSALS.container)
    if (!pg.database) throw refuseJobField(JOB_REFUSALS.database)
    if (!pg.dbUser) throw refuseJobField(JOB_REFUSALS.dbUser)
    if (!isValidCron(schedule)) throw refuseJobField(JOB_REFUSALS.schedule)
    // Empty = "keep the stored password"; the PUT handler resolves it.
    pg.dbPassword = password ? encryptPassword(password) : ''
  } else if (type === 'sqlite') {
    const abs = sourcePath ? resolveSourcePath(sourcePath) : null
    if (!abs) throw refuseJobField(JOB_REFUSALS.sourceFile)
    if (!isSqliteFile(abs)) {
      throw refuseJobField({
        field: 'sourcePath',
        message: 'The selected file is not a valid SQLite database.',
      })
    }
    // WAL-mode databases can only be cron-triggered (the filewatcher is unreliable).
    const wal = isWalDatabase(abs)
    trigger = wal || trimStr(body?.trigger) === 'cron' ? 'cron' : 'filewatcher'
    if (trigger === 'cron') {
      schedule = trimStr(body?.schedule)
      if (!isValidCron(schedule)) throw refuseJobField(JOB_REFUSALS.schedule)
    }
  } else {
    if (!getSources().includes(sourcePath)) throw refuseJobField(JOB_REFUSALS.sourceDir)
    if (includes.length === 0) throw refuseJobField(JOB_REFUSALS.includes)
  }

  return {
    targetId,
    name,
    type,
    sourcePath,
    includes,
    output,
    subdirectory,
    dateSuffix,
    timeSuffix,
    keepVersions,
    dumpFormat,
    trigger,
    schedule,
    ...pg,
  }
}

/** Why a stored rotation was refused, in the terms the form uses. */
function retentionProblem(cols: RetentionColumns): string {
  if (cols.timeSuffix && !cols.dateSuffix) {
    return 'The time can only be added to the filename together with the date.'
  }
  if (cols.keepVersions > 0 && cols.keepVersions < MIN_KEEP_VERSIONS) {
    return `Keep at least ${MIN_KEEP_VERSIONS} versions, or turn rotation off.`
  }
  return 'Keeping versions requires the date and time in the filename.'
}

export function trimStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/**
 * A job `include` must stay inside the source dir — reject absolute paths and
 * any that normalize to an escape (`../…`), so a job can't archive host files
 * outside its configured source via tar's relative cwd.
 */
export function isSafeInclude(p: string): boolean {
  if (!p || isAbsolute(p)) return false
  const norm = normalize(p)
  return norm !== '..' && !norm.startsWith('../')
}

/** True for loopback / RFC-1918 / link-local literals — the SSRF-prone ranges. */
function isPrivateIp(ip: string): boolean {
  if (/^127\./.test(ip) || ip === '0.0.0.0') return true
  if (/^10\./.test(ip)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true
  if (/^192\.168\./.test(ip)) return true
  if (/^169\.254\./.test(ip)) return true // link-local incl. cloud metadata
  const v6 = ip.toLowerCase()
  if (v6 === '::1' || v6 === '::') return true
  if (/^f[cd][0-9a-f]{2}:/.test(v6)) return true // fc00::/7 unique-local
  if (/^fe[89ab][0-9a-f]:/.test(v6)) return true // fe80::/10 link-local
  if (/^::ffff:(127|10|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(v6)) return true
  return false
}

/**
 * A backup-target host must be an http(s) URL. By default we also reject
 * loopback / private / link-local addresses so an authenticated user can't
 * point the server at internal services or cloud metadata (SSRF). Set
 * ALLOW_PRIVATE_WEBDAV=1 to permit them (LAN / homelab Nextcloud, dev/e2e).
 */
export function isValidHost(host: string): boolean {
  let u: URL
  try {
    u = new URL(host)
  } catch {
    return false
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  if (process.env.ALLOW_PRIVATE_WEBDAV === '1') return true
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '') // strip IPv6 brackets
  if (h === 'localhost' || h.endsWith('.localhost')) return false
  if (isPrivateIp(h)) return false
  return true
}

/**
 * A target's type, defaulting to Nextcloud so a request from before local
 * targets existed still means what it always did.
 */
export function parseTargetType(v: unknown): string {
  const type = trimStr(v) || 'nextcloud'
  if (type !== 'nextcloud' && type !== 'local') {
    throw createError({ statusCode: 400, statusMessage: 'unsupported target type' })
  }
  return type
}

/**
 * Trim whitespace and strip leading/trailing slashes for clean path joins.
 * This tidies a path, it does not sanitise one — callers must still validate
 * with `isSafeTargetRoot`.
 */
export function normalizeRoot(root: unknown): string {
  return trimStr(root).replace(/^\/+|\/+$/g, '')
}

/** A target's root must stay inside the share it is a root of. */
export function isSafeTargetRoot(root: string): boolean {
  return isSafeRelPath(root)
}

export function encryptPassword(plain: string): string {
  return encrypt(plain)
}

export function decryptPassword(blob: string): string {
  return decrypt(blob)
}

export interface TestResult {
  ok: boolean
  message: string
}

export interface BrowseResult {
  ok: boolean
  path: string
  dirs: string[]
  message?: string
}

/**
 * Names of the immediate children of `path` in a WebDAV PROPFIND (Depth 1)
 * multistatus response — collections when `wantDir`, plain resources otherwise.
 * Namespace-agnostic so it copes with `d:` / `D:` prefixes; the queried folder's
 * own entry, and anything deeper than one level, are skipped.
 */
function parseEntries(
  xml: string,
  username: string,
  path: string,
  wantDir: boolean,
): string[] {
  const prefix = `/remote.php/dav/files/${username}/${path ? path + '/' : ''}`
  const blocks = xml.split(/<(?:[a-z0-9]+:)?response[\s>]/i).slice(1)
  const names: string[] = []
  for (const block of blocks) {
    const isDir = /<(?:[a-z0-9]+:)?collection\s*\/?>/i.test(block)
    if (isDir !== wantDir) continue
    const m = block.match(/<(?:[a-z0-9]+:)?href>([^<]*)<\/(?:[a-z0-9]+:)?href>/i)
    if (!m) continue
    let href = m[1]!
    if (/^https?:\/\//i.test(href)) {
      try {
        href = new URL(href).pathname
      } catch {
        // keep raw href
      }
    }
    href = decodeURIComponent(href)
    if (!href.startsWith(prefix)) continue
    const rel = href.slice(prefix.length).replace(/\/$/, '')
    if (!rel || rel.includes('/')) continue // self or deeper than one level
    names.push(rel)
  }
  return names.sort((a, b) => a.localeCompare(b))
}

/** Immediate child directories of `path` — the root-directory picker. */
export function parseDirs(xml: string, username: string, path: string): string[] {
  return parseEntries(xml, username, path, true)
}

/** Immediate child files of `path` — retention (spec 19). */
export function parseFiles(xml: string, username: string, path: string): string[] {
  return parseEntries(xml, username, path, false)
}

const PROPFIND_BODY =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>'

/** Limits on a WebDAV PUT; injectable so tests run in milliseconds. */
export interface UploadTimeouts {
  /** Abort when no bytes have been read from the archive for this long. */
  stallMs: number
  /** Abort when the server hasn't answered this long after the last byte. */
  responseMs: number
}

export const UPLOAD_TIMEOUTS: UploadTimeouts = { stallMs: 60_000, responseMs: 5 * 60_000 }

export function stalledMessage(stallMs: number, sent: number, size: number): string {
  return (
    `Upload stalled — no progress for ${stallMs / 1000} s ` +
    `after ${formatBytes(sent)} of ${formatBytes(size)}`
  )
}

export function unansweredMessage(responseMs: number): string {
  return `Upload sent, but the server did not answer within ${formatInterval(responseMs / 1000)}`
}

/**
 * Upload a file to the target's WebDAV share at `destPath` (relative to the
 * user's files root), creating any missing parent directories via MKCOL.
 * Throws on failure.
 */
export async function uploadToWebdav(
  host: string,
  username: string,
  password: string,
  destPath: string,
  srcFile: string,
  timeouts: UploadTimeouts = UPLOAD_TIMEOUTS,
): Promise<void> {
  const base = host.replace(/\/+$/, '')
  const filesRoot = `${base}/remote.php/dav/files/${encodeURIComponent(username)}`
  const authz = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')

  const segments = destPath.split('/').filter(Boolean)
  let cur = filesRoot
  for (const dir of segments.slice(0, -1)) {
    cur += '/' + encodeURIComponent(dir)
    const res = await fetch(cur, {
      method: 'MKCOL',
      headers: { Authorization: authz },
      signal: AbortSignal.timeout(10_000),
    })
    // 201 created or 405 already-exists are both fine.
    if (!res.ok && res.status !== 405) {
      throw new Error(`MKCOL ${res.status}`)
    }
  }

  // Streamed from disk, never read into memory. The length is sent up front:
  // without it the body goes out chunked, which some Nextcloud/PHP setups
  // silently store as an empty file.
  const { size } = await stat(srcFile)
  const url = filesRoot + '/' + segments.map(encodeURIComponent).join('/')

  // The body is pulled from the file only as fast as the socket drains, so a
  // gap between reads means the upload has stopped moving.
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // A server may answer before taking the whole body; fetch can keep pulling
  // after that, and a pull must not re-arm a timer nobody will clear.
  let settled = false
  const abortAfter = (ms: number, message: () => string) => {
    clearTimeout(timer)
    if (settled) return
    timer = setTimeout(() => controller.abort(new Error(message())), ms)
  }
  let sent = 0
  const stalled = () => stalledMessage(timeouts.stallMs, sent, size)
  const unanswered = () => unansweredMessage(timeouts.responseMs)

  const file = (Readable.toWeb(createReadStream(srcFile)) as ReadableStream<Uint8Array>).getReader()
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(ctrl) {
        const { done, value } = await file.read()
        if (done) {
          abortAfter(timeouts.responseMs, unanswered)
          ctrl.close()
          return
        }
        sent += value.byteLength
        abortAfter(timeouts.stallMs, stalled)
        ctrl.enqueue(value)
      },
      cancel: (reason) => file.cancel(reason),
    },
    { highWaterMark: 0 },
  )

  // `duplex` is required by Node for a stream body but missing from the DOM type.
  const init: RequestInit & { duplex: 'half' } = {
    method: 'PUT',
    headers: { Authorization: authz, 'Content-Length': String(size) },
    body,
    duplex: 'half',
    signal: controller.signal,
  }
  abortAfter(timeouts.stallMs, stalled)
  let res: Response
  try {
    res = await fetch(url, init)
  } catch (e) {
    throw controller.signal.aborted ? controller.signal.reason : e
  } finally {
    settled = true
    clearTimeout(timer)
    file.cancel().catch(() => {}) // closes the archive if the body was cut short
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`)
  }
}

/** List the sub-directories of `path` on a target's Nextcloud WebDAV share. */
export async function browseWebdav(
  host: string,
  username: string,
  password: string,
  path: string,
): Promise<BrowseResult> {
  const base = host.replace(/\/+$/, '')
  const rel = path
    ? path.split('/').map(encodeURIComponent).join('/') + '/'
    : ''
  const url = `${base}/remote.php/dav/files/${encodeURIComponent(username)}/${rel}`
  const authz = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
  try {
    const res = await fetch(url, {
      method: 'PROPFIND',
      headers: { Authorization: authz, Depth: '1', 'Content-Type': 'application/xml' },
      body: PROPFIND_BODY,
      signal: AbortSignal.timeout(10_000),
    })
    if (res.status === 404) {
      return { ok: false, path, dirs: [], message: 'Folder not found' }
    }
    if (!(res.status === 207 || res.ok)) {
      return { ok: false, path, dirs: [], message: `HTTP ${res.status}` }
    }
    return { ok: true, path, dirs: parseDirs(await res.text(), username, path) }
  } catch (e) {
    return { ok: false, path, dirs: [], message: (e as Error).message || 'Network error' }
  }
}

/**
 * Verify a Nextcloud WebDAV target with a lightweight PROPFIND (Depth 0) against
 * the user's files endpoint. 207 Multi-Status (or any 2xx) means the host is
 * reachable and the credentials are accepted.
 */
export async function testWebdav(
  host: string,
  username: string,
  password: string,
): Promise<TestResult> {
  const base = host.replace(/\/+$/, '')
  const url = `${base}/remote.php/dav/files/${encodeURIComponent(username)}/`
  const authz = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
  try {
    const res = await fetch(url, {
      method: 'PROPFIND',
      headers: { Authorization: authz, Depth: '0' },
      signal: AbortSignal.timeout(10_000),
    })
    if (res.status === 207 || res.ok) {
      return { ok: true, message: 'Connection successful' }
    }
    return {
      ok: false,
      message: `HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''}`,
    }
  } catch (e) {
    return { ok: false, message: (e as Error).message || 'Network error' }
  }
}

/**
 * File names directly inside `path` on the share (retention, spec 19).
 * Throws on any non-multistatus response — the caller decides what a failed
 * cleanup means for the run.
 */
export async function listWebdav(
  host: string,
  username: string,
  password: string,
  path: string,
): Promise<string[]> {
  const base = host.replace(/\/+$/, '')
  const rel = path ? path.split('/').map(encodeURIComponent).join('/') + '/' : ''
  const url = `${base}/remote.php/dav/files/${encodeURIComponent(username)}/${rel}`
  const authz = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
  const res = await fetch(url, {
    method: 'PROPFIND',
    headers: { Authorization: authz, Depth: '1', 'Content-Type': 'application/xml' },
    body: PROPFIND_BODY,
    signal: AbortSignal.timeout(10_000),
  })
  if (!(res.status === 207 || res.ok)) {
    throw new Error(`HTTP ${res.status}`)
  }
  return parseFiles(await res.text(), username, path)
}

/**
 * Delete one file from the share (retention, spec 19). A 404 counts as success:
 * retention only ever reduces to a target count, so a file someone already
 * removed is the outcome we wanted.
 */
export async function deleteWebdav(
  host: string,
  username: string,
  password: string,
  filePath: string,
): Promise<void> {
  const base = host.replace(/\/+$/, '')
  const rel = filePath.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  const url = `${base}/remote.php/dav/files/${encodeURIComponent(username)}/${rel}`
  const authz = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: authz },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok && res.status !== 404) {
    throw new Error(`HTTP ${res.status}`)
  }
}

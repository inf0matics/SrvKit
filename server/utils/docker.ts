import { request as httpRequest, type IncomingMessage } from 'node:http'
import { existsSync, createWriteStream } from 'node:fs'
import { Transform, Writable, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { DumpFormat } from '../../lib/dump-format.ts'

// Minimal Docker Engine API client over the mounted unix socket. Used to list
// running containers and run a database dump inside one of them — no docker CLI needed.

export function dockerSocketPath(): string {
  return process.env.DOCKER_SOCKET || '/var/run/docker.sock'
}

export function dockerAvailable(): boolean {
  return existsSync(dockerSocketPath())
}

interface DockerResponse {
  status: number
  body: Buffer
}

/**
 * Send a request and resolve with the response stream, unread. Large bodies
 * (a database dump) must be piped from here, never collected.
 */
function dockerStream(method: string, path: string, body?: unknown): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = httpRequest(
      {
        socketPath: dockerSocketPath(),
        method,
        path,
        headers: {
          'content-type': 'application/json',
          ...(payload ? { 'content-length': payload.length } : {}),
        },
      },
      resolve,
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

/** Send a request and collect its (small) response body. */
async function dockerRequest(
  method: string,
  path: string,
  body?: unknown,
): Promise<DockerResponse> {
  const res = await dockerStream(method, path, body)
  const chunks: Buffer[] = []
  for await (const c of res) chunks.push(c as Buffer)
  return { status: res.statusCode ?? 0, body: Buffer.concat(chunks) }
}

async function dockerJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  const { status, body: buf } = await dockerRequest(method, path, body)
  if (status < 200 || status >= 300) {
    let msg = `Docker API ${status}`
    try {
      msg = (JSON.parse(buf.toString('utf8')) as { message?: string }).message || msg
    } catch {
      /* non-JSON body */
    }
    throw new Error(msg)
  }
  return JSON.parse(buf.toString('utf8') || 'null') as T
}

export interface DockerContainer {
  id: string
  name: string
  image: string
}

interface RawContainer {
  Id: string
  Names: string[]
  Image: string
}

export async function listRunningContainers(): Promise<DockerContainer[]> {
  const raw = await dockerJson<RawContainer[]>('GET', '/containers/json')
  return raw.map((c) => ({
    id: c.Id,
    name: (c.Names?.[0] ?? c.Id).replace(/^\//, ''),
    image: c.Image,
  }))
}

export interface DockerContainerState extends DockerContainer {
  /** Raw Docker state: running | exited | restarting | paused | dead | created. */
  state: string
}

interface RawContainerState extends RawContainer {
  State: string
}

/** List ALL containers (running + stopped), with their raw state — for monitoring. */
export async function listAllContainers(): Promise<DockerContainerState[]> {
  const raw = await dockerJson<RawContainerState[]>('GET', '/containers/json?all=1')
  return raw.map((c) => ({
    id: c.Id,
    name: (c.Names?.[0] ?? c.Id).replace(/^\//, ''),
    image: c.Image,
    state: c.State,
  }))
}

/**
 * Inspect one container for its current state + last-exit timestamp. `FinishedAt`
 * drives the grace clock (so it survives SrvKit restarts), formatted as RFC3339
 * or "0001-01-01T00:00:00Z" when the container has never stopped.
 */
export async function inspectContainer(
  id: string,
): Promise<{ state: string; finishedAt: string | null }> {
  const j = await dockerJson<{ State?: { Status?: string; FinishedAt?: string } }>(
    'GET',
    `/containers/${encodeURIComponent(id)}/json`,
  )
  return { state: j.State?.Status ?? '', finishedAt: j.State?.FinishedAt ?? null }
}

/** How much of a command's stderr is kept for its error message. */
const STDERR_LIMIT = 16 * 1024

/**
 * Demultiplex a Docker attach stream (Tty=false) as it arrives. Each frame is
 * an 8-byte header [streamType, 0,0,0, size(uint32 BE)] followed by `size`
 * payload bytes; streamType 2 = stderr, anything else (0/1) = stdout. Stdout
 * passes straight through — payloads are forwarded piece by piece, never
 * gathered into a frame, so memory stays flat however large the output is.
 * Stderr is kept on the side (its tail, capped) for the error message.
 */
export class DockerDemux extends Transform {
  private readonly header = Buffer.alloc(8)
  private headerLen = 0
  private remaining = 0
  private streamType = 0
  private errChunks: Buffer[] = []
  private errLen = 0
  /** Stdout bytes passed through so far. */
  stdoutBytes = 0

  /** The tail of what the command wrote to stderr. */
  get stderr(): Buffer {
    return Buffer.concat(this.errChunks)
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    let i = 0
    while (i < chunk.length) {
      if (this.remaining === 0) {
        const n = Math.min(8 - this.headerLen, chunk.length - i)
        chunk.copy(this.header, this.headerLen, i, i + n)
        this.headerLen += n
        i += n
        if (this.headerLen < 8) break
        this.headerLen = 0
        this.streamType = this.header[0]!
        this.remaining = this.header.readUInt32BE(4)
        continue
      }
      const n = Math.min(this.remaining, chunk.length - i)
      const payload = chunk.subarray(i, i + n)
      this.remaining -= n
      i += n
      if (this.streamType === 2) this.keepStderr(payload)
      else {
        this.stdoutBytes += n
        this.push(payload)
      }
    }
    done()
  }

  private keepStderr(payload: Buffer): void {
    this.errChunks.push(Buffer.from(payload))
    this.errLen += payload.length
    if (this.errLen > STDERR_LIMIT) {
      const tail = Buffer.concat(this.errChunks).subarray(-STDERR_LIMIT)
      this.errChunks = [tail]
      this.errLen = tail.length
    }
  }
}

export interface DumpOptions {
  container: string
  database: string
  user: string
  password: string
}

/**
 * Run `cmd` inside `container` with `env`, piping its stdout into the stream
 * `openSink` returns (with backpressure, so a slow disk never lets output pile
 * up in memory). The sink is opened only once the command is running. Throws
 * only on a missing container or a socket error — a non-zero exit is reported,
 * not thrown, so callers can treat it as a signal (the binary probe below
 * does). `label` names the tool in error messages.
 */
async function execInto(
  container: string,
  cmd: string[],
  env: string[],
  label: string,
  openSink: () => Writable,
): Promise<{ stdoutBytes: number; stderr: Buffer; exitCode: number }> {
  const created = await dockerJson<{ Id: string }>(
    'POST',
    `/containers/${encodeURIComponent(container)}/exec`,
    { AttachStdout: true, AttachStderr: true, Cmd: cmd, Env: env },
  )
  const execId = created.Id

  const res = await dockerStream('POST', `/exec/${execId}/start`, {
    Detach: false,
    Tty: false,
  })
  const status = res.statusCode ?? 0
  if (status < 200 || status >= 300) {
    res.resume()
    throw new Error(`${label} exec failed (HTTP ${status})`)
  }
  const demux = new DockerDemux()
  await pipeline(res, demux, openSink())

  const info = await dockerJson<{ ExitCode: number | null }>('GET', `/exec/${execId}/json`)
  return { stdoutBytes: demux.stdoutBytes, stderr: demux.stderr, exitCode: info.ExitCode ?? 0 }
}

/** Run a command whose output is small (a probe) and collect its stdout. */
async function execCapture(
  container: string,
  cmd: string[],
  env: string[],
  label: string,
): Promise<{ stdout: Buffer; exitCode: number }> {
  const chunks: Buffer[] = []
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      chunks.push(chunk)
      done()
    },
  })
  const { exitCode } = await execInto(container, cmd, env, label, () => sink)
  return { stdout: Buffer.concat(chunks), exitCode }
}

/**
 * Run a dump command inside `container` with `env`, streaming its stdout into
 * `outFile`, and return the number of bytes written. Throws on a missing
 * container, a non-zero exit (with stderr), or a socket error. `label` names
 * the tool in error messages.
 */
async function execDump(
  container: string,
  cmd: string[],
  env: string[],
  label: string,
  outFile: string,
): Promise<number> {
  const { stdoutBytes, stderr, exitCode } = await execInto(
    container,
    cmd,
    env,
    label,
    () => createWriteStream(outFile),
  )
  if (exitCode !== 0) {
    const detail = stderr.toString('utf8').trim()
    throw new Error(`${label} exited ${exitCode}${detail ? `: ${detail}` : ''}`)
  }
  return stdoutBytes
}

/**
 * Run `pg_dump` inside `container`, streaming the dump into `outFile`
 * (password via env) — plain SQL, or pg_dump's custom format (`-Fc`).
 * Resolves with the dump's size in bytes.
 */
export function pgDump(
  opts: DumpOptions,
  outFile: string,
  format: DumpFormat,
): Promise<number> {
  const formatArgs = format === 'custom' ? ['-Fc'] : []
  return execDump(
    opts.container,
    ['pg_dump', ...formatArgs, '-U', opts.user, opts.database],
    [`PGPASSWORD=${opts.password}`],
    'pg_dump',
    outFile,
  )
}

/**
 * Dump binaries to look for inside a MySQL/MariaDB container, in order.
 * MariaDB >= 11 dropped the `mysqldump` compatibility symlink and ships only
 * `mariadb-dump`; MySQL and MariaDB <= 10.x have `mysqldump`. The invocation is
 * identical either way — only the binary name differs.
 */
const MYSQL_DUMP_BINARIES = ['mariadb-dump', 'mysqldump']

/**
 * Resolve the dump binary inside `container`, or null when none is present.
 * Called on every run rather than pinned at job creation, so a container image
 * upgrade or DB migration never needs the job to be reconfigured by hand.
 */
export async function resolveDumpBinary(
  container: string,
  candidates: string[] = MYSQL_DUMP_BINARIES,
): Promise<string | null> {
  const probe = candidates.map((b) => `command -v ${b}`).join(' || ')
  const { stdout, exitCode } = await execCapture(
    container,
    ['sh', '-c', probe],
    [],
    'dump binary lookup',
  )
  const path = stdout.toString('utf8').trim().split('\n')[0]?.trim() ?? ''
  return exitCode === 0 && path ? path : null
}

/**
 * Run the container's MySQL/MariaDB dump binary inside `container`, streaming
 * the dump into `outFile`; resolves with its size in bytes. The password goes
 * via MYSQL_PWD (not `-p…`) so the command-line-password warning doesn't
 * pollute stdout — MariaDB's client tools read the same variable.
 */
export async function mysqlDump(opts: DumpOptions, outFile: string): Promise<number> {
  const binary = await resolveDumpBinary(opts.container)
  if (!binary) {
    throw new Error(
      `No dump binary found in container ${opts.container} ` +
        `(looked for ${MYSQL_DUMP_BINARIES.join(', ')})`,
    )
  }
  return execDump(
    opts.container,
    [binary, '-u', opts.user, opts.database],
    [`MYSQL_PWD=${opts.password}`],
    binary.split('/').pop() || binary,
    outFile,
  )
}

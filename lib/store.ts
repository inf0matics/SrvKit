import { DatabaseSync } from 'node:sqlite'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DumpFormat } from './dump-format.ts'

/**
 * The whole of SrvKit's auth state lives in a single key/value `config` table:
 *
 *   password_hash   — bcrypt hash; absence of this key == "setup mode"
 *   session_secret  — random key used to seal session cookies. Rotated on every
 *                     password write, which instantly invalidates every cookie
 *                     sealed with the old secret ("all sessions invalidated").
 *
 * Only ever one password record. No user table, no roles (per spec).
 */
/** A backup target without its secret — safe to send to the client. */
export interface TargetSummary {
  id: string
  name: string
  /** 'nextcloud' (WebDAV) or 'local' (a directory in the targets mount). */
  type: string
  host: string
  username: string
  /** Base path on the share; all jobs upload beneath it. */
  rootDir: string
  createdAt: string
}

/** A backup target including the encrypted password blob (server-only). */
export interface TargetRecord extends TargetSummary {
  password: string
}

export interface TargetInput {
  name: string
  /** 'nextcloud' (default) or 'local'. Fixed at creation — never updatable. */
  type?: string
  host: string
  username: string
  /** Already-encrypted password blob. */
  password: string
  rootDir: string
}

export interface JobInput {
  targetId: string
  name: string
  /** 'files', 'sqlite' or 'postgres'. */
  type: string
  /** Source path under the mounted base — a directory ('root') or a .db file. */
  sourcePath: string
  /** Selected paths to back up, relative to the source dir (Files jobs). */
  includes: string[]
  /** 'single' (one tar.gz) in v1. */
  output: string
  /** Sub-directory on the target where the archive is written. */
  subdirectory: string
  /** Append _YYYY-MM-DD to the archive filename. */
  dateSuffix: boolean
  /** Append _HH-MM-SS to the archive filename. */
  timeSuffix: boolean
  /**
   * Keep only the newest N archives of this job, 0 to never delete anything.
   * This is the whole rotation state: 0 is "off", and the filename suffixes
   * decide on their own whether a run overwrites or adds a file.
   */
  keepVersions: number
  /**
   * PostgreSQL: pg_dump output format. Every other type stores 'plain' and
   * ignores it.
   */
  dumpFormat: DumpFormat
  /** What fires the job: 'filewatcher' or 'cron'. (Files = always filewatcher.) */
  trigger: string
  /** PostgreSQL: Docker container to run pg_dump in. */
  container: string
  /** PostgreSQL: database name to dump. */
  database: string
  /** PostgreSQL: database user. */
  dbUser: string
  /** PostgreSQL: database password, encrypted at rest (like target passwords). */
  dbPassword: string
  /** PostgreSQL: cron schedule (e.g. '0 3 * * *'). Empty = unscheduled. */
  schedule: string
}

export interface JobRecord extends JobInput {
  id: string
  createdAt: string
  /** A job is inactive until its Edit page is saved for the first time. */
  active: boolean
  /** Last run result (null until the job has run). */
  lastRunAt: string | null
  /** When the last run was recorded; a run started before a fire time can end after it. */
  lastFinishedAt: string | null
  lastStatus: 'success' | 'failed' | null
  lastError: string | null
  /**
   * Bytes of raw content the last run produced (before compression), null for
   * runs recorded before this was tracked. A dump that shrinks toward zero is
   * the earliest visible sign that a backup is going wrong.
   */
  lastBytes: number | null
  /** Alerting state machine: 'ok' until a run fails, back to 'ok' on recovery. */
  alertState: 'ok' | 'failed'
  /** First failure of the current failed streak (null when not failing). */
  incidentSince: string | null
  /** Runs in the current failed streak; reset to 0 by any success. */
  failedRuns: number
  /** Timestamp of the most recent successful run, ever (null if none). */
  lastSuccessAt: string | null
  /** When this job last had an alert sent for it — the repeat-reminder clock. */
  lastAlertAt: string | null
  /**
   * Start of the run in progress, null when idle. Set before any work and
   * cleared with the result, so a marker left at startup means the process
   * died mid-run.
   */
  runStartedAt: string | null
  scheduleSince: string | null
  /**
   * Why the last retention pass could not clean up, or null when it was fine.
   * A cleanup failure deliberately leaves the run green, so without this the
   * only trace is a container log line nobody reads while the target fills up.
   */
  lastCleanupError: string | null
  /** Disabled jobs don't run (no filewatcher, no cron, no alerts). */
  enabled: boolean
}

/** An open incident (a job whose current streak is failing) for the dashboard. */
export interface Incident {
  jobId: string
  targetId: string
  name: string
  type: string
  targetName: string
  since: string | null
}

export interface RunResult {
  at: string
  status: 'success' | 'failed'
  error: string | null
  /** Raw content bytes this run produced, when the runner measured them. */
  bytes?: number | null
}

/** A registered incoming peer (this instance watches it for heartbeats). */
export interface PeerRecord {
  id: string
  /** Peer's reported server name (from its pings); falls back to its domain. */
  name: string
  /** Encrypted bearer token (ENCRYPTION_KEY); the peer presents the plaintext on each ping. */
  token: string
  /** IP recorded at pairing time, for the optional allowlist check. */
  ip: string
  /** ISO timestamp of the most recent ping received. */
  lastSeen: string
  /** Send interval the peer reports (seconds); 0 until it reports one. */
  intervalSec: number
  alertState: 'ok' | 'failed'
  /** Short reference shared by the open alert and its recovery; null when OK. */
  alertRef: string | null
  /** Channel message id of the open alert, so the recovery can reply to it. */
  alertMsgId: string | null
  /** ISO timestamp the open incident started; null when OK. */
  incidentSince: string | null
  /** Send failures the peer back-filled (JSON array); null once consumed. */
  lastReport: string | null
  /** Last heartbeat the sender itself counted as successful, as it reported it. */
  lastSuccessAt: string | null
  createdAt: string
}

/** What a sender back-fills about a stretch we heard nothing in. */
export interface PeerReport {
  misses: { at: string; reason: string; detail: string }[]
  lastSuccessAt: string | null
}

/** The bookkeeping that lets a recovery message find its alert. */
export interface PeerIncident {
  ref: string
  msgId: string | null
  since: string
}

export interface Store {
  isInitialized(): boolean
  getPasswordHash(): string | null
  getSessionSecret(): string
  setPassword(hash: string): void
  listTargets(): TargetSummary[]
  getTarget(id: string): TargetRecord | null
  createTarget(input: TargetInput): TargetSummary
  updateTarget(id: string, fields: Partial<TargetInput>): boolean
  deleteTarget(id: string): boolean
  listJobs(): JobRecord[]
  getJob(id: string): JobRecord | null
  createJob(input: JobInput): JobRecord
  updateJob(id: string, input: JobInput): boolean
  setJobActive(id: string, active: boolean): void
  setJobCleanupError(id: string, error: string | null): void
  setJobEnabled(id: string, enabled: boolean): boolean
  setJobAlertState(id: string, state: 'ok' | 'failed'): void
  setIncidentSince(id: string, since: string | null): void
  /** Record (or clear, with null) when an alert was last sent for this job. */
  setJobAlertSent(id: string, at: string | null): void
  listIncidents(): Incident[]
  deleteJob(id: string): boolean
  setRunStarted(id: string, at: string | null): void
  setScheduleSince(id: string, at: string): void
  /** Record a finished run; also clears the in-progress marker. */
  recordRun(id: string, run: RunResult, finishedAt?: string): void
  listPeers(): PeerRecord[]
  createPeer(name: string, token: string, ip: string): PeerRecord
  /** Stamp a received ping. `intervalSec` 0 leaves a known interval in place. */
  markPeerSeen(id: string, name: string, intervalSec?: number): void
  setPeerLastSeen(id: string, iso: string): void
  setPeerAlertState(id: string, state: 'ok' | 'failed'): void
  /** Open an incident (ref + channel message id + start), or close it with null. */
  setPeerIncident(id: string, incident: PeerIncident | null): void
  /**
   * Store a report the peer delivered, or clear the pending one with null —
   * `last_success_at` is kept either way, it is history rather than incident
   * state.
   */
  setPeerReport(id: string, report: PeerReport | null): void
  deletePeer(id: string): boolean
  getConfig(key: string): string | null
  setConfig(key: string, value: string): void
  close(): void
}

interface JobRow {
  id: string
  targetId: string
  name: string
  type: string
  sourcePath: string
  includes: string
  output: string
  subdirectory: string
  dateSuffix: number
  timeSuffix: number
  keepVersions: number
  dumpFormat: DumpFormat
  trigger: string
  container: string
  database: string
  dbUser: string
  dbPassword: string
  schedule: string
  active: number
  alertState: 'ok' | 'failed'
  incidentSince: string | null
  enabled: number
  createdAt: string
  lastRunAt: string | null
  lastFinishedAt: string | null
  lastStatus: 'success' | 'failed' | null
  lastError: string | null
  lastBytes: number | null
  failedRuns: number
  lastSuccessAt: string | null
  lastAlertAt: string | null
  lastCleanupError: string | null
  runStartedAt: string | null
  scheduleSince: string | null
}

function rowToJob(row: JobRow): JobRecord {
  return {
    ...row,
    includes: JSON.parse(row.includes) as string[],
    dateSuffix: !!row.dateSuffix,
    timeSuffix: !!row.timeSuffix,
    active: !!row.active,
    enabled: !!row.enabled,
  }
}

interface ConfigRow {
  value: string
}

export function openStore(path: string): Store {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true })
  }
  const db = new DatabaseSync(path)
  // WAL so the long-lived server connection sees commits made by the separate
  // CLI process (change-password) without restarting.
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL')
  db.exec(
    'CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  )
  db.exec(
    `CREATE TABLE IF NOT EXISTS targets (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       type TEXT NOT NULL DEFAULT 'nextcloud',
       host TEXT NOT NULL,
       username TEXT NOT NULL,
       password TEXT NOT NULL,
       root_dir TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL
     )`,
  )
  // Migrate DBs created before root_dir existed.
  const targetCols = db.prepare('PRAGMA table_info(targets)').all() as {
    name: string
  }[]
  if (!targetCols.some((c) => c.name === 'root_dir')) {
    db.exec("ALTER TABLE targets ADD COLUMN root_dir TEXT NOT NULL DEFAULT ''")
  }
  // Every target that predates local directories is a Nextcloud target.
  if (!targetCols.some((c) => c.name === 'type')) {
    db.exec("ALTER TABLE targets ADD COLUMN type TEXT NOT NULL DEFAULT 'nextcloud'")
  }
  db.exec(
    `CREATE TABLE IF NOT EXISTS jobs (
       id TEXT PRIMARY KEY,
       target_id TEXT NOT NULL,
       name TEXT NOT NULL,
       type TEXT NOT NULL,
       source_path TEXT NOT NULL DEFAULT '',
       includes TEXT NOT NULL DEFAULT '[]',
       output TEXT NOT NULL DEFAULT 'single',
       subdirectory TEXT NOT NULL DEFAULT '',
       date_suffix INTEGER NOT NULL DEFAULT 0,
       time_suffix INTEGER NOT NULL DEFAULT 0,
       keep_versions INTEGER NOT NULL DEFAULT 0,
       dump_format TEXT NOT NULL DEFAULT 'plain',
       "trigger" TEXT NOT NULL DEFAULT 'filewatcher',
       container TEXT NOT NULL DEFAULT '',
       database TEXT NOT NULL DEFAULT '',
       db_user TEXT NOT NULL DEFAULT '',
       db_password TEXT NOT NULL DEFAULT '',
       schedule TEXT NOT NULL DEFAULT '',
       active INTEGER NOT NULL DEFAULT 0,
       alert_state TEXT NOT NULL DEFAULT 'ok',
       incident_since TEXT,
       enabled INTEGER NOT NULL DEFAULT 1,
       created_at TEXT NOT NULL,
       last_run_at TEXT,
       last_finished_at TEXT,
       last_status TEXT,
       last_error TEXT,
       last_bytes INTEGER,
       last_cleanup_error TEXT,
       failed_runs INTEGER NOT NULL DEFAULT 0,
       last_success_at TEXT,
       last_alert_at TEXT,
       run_started_at TEXT,
       schedule_since TEXT
     )`,
  )
  // Migrate job tables created before later columns existed.
  const jobColNames = (
    db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]
  ).map((c) => c.name)
  for (const col of ['last_run_at', 'last_status', 'last_error']) {
    if (!jobColNames.includes(col)) {
      db.exec(`ALTER TABLE jobs ADD COLUMN ${col} TEXT`)
    }
  }
  if (!jobColNames.includes('date_suffix')) {
    db.exec('ALTER TABLE jobs ADD COLUMN date_suffix INTEGER NOT NULL DEFAULT 0')
  }
  if (!jobColNames.includes('time_suffix')) {
    db.exec('ALTER TABLE jobs ADD COLUMN time_suffix INTEGER NOT NULL DEFAULT 0')
  }
  // 0 = no cleanup, so every job that predates retention keeps behaving as it did.
  if (!jobColNames.includes('keep_versions')) {
    db.exec('ALTER TABLE jobs ADD COLUMN keep_versions INTEGER NOT NULL DEFAULT 0')
  }
  // Plain, so an existing PostgreSQL job's restore procedure does not change under it.
  if (!jobColNames.includes('dump_format')) {
    db.exec("ALTER TABLE jobs ADD COLUMN dump_format TEXT NOT NULL DEFAULT 'plain'")
  }
  if (jobColNames.includes('excludes') && !jobColNames.includes('includes')) {
    db.exec('ALTER TABLE jobs RENAME COLUMN excludes TO includes')
  }
  if (!jobColNames.includes('active')) {
    db.exec('ALTER TABLE jobs ADD COLUMN active INTEGER NOT NULL DEFAULT 0')
  }
  if (!jobColNames.includes('alert_state')) {
    db.exec("ALTER TABLE jobs ADD COLUMN alert_state TEXT NOT NULL DEFAULT 'ok'")
  }
  if (!jobColNames.includes('enabled')) {
    db.exec('ALTER TABLE jobs ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1')
  }
  if (!jobColNames.includes('incident_since')) {
    db.exec('ALTER TABLE jobs ADD COLUMN incident_since TEXT')
  }
  if (!jobColNames.includes('last_bytes')) {
    db.exec('ALTER TABLE jobs ADD COLUMN last_bytes INTEGER')
  }
  if (!jobColNames.includes('last_cleanup_error')) {
    db.exec('ALTER TABLE jobs ADD COLUMN last_cleanup_error TEXT')
  }
  if (!jobColNames.includes('failed_runs')) {
    db.exec('ALTER TABLE jobs ADD COLUMN failed_runs INTEGER NOT NULL DEFAULT 0')
  }
  for (const col of ['last_success_at', 'last_alert_at', 'run_started_at']) {
    if (!jobColNames.includes(col)) {
      db.exec(`ALTER TABLE jobs ADD COLUMN ${col} TEXT`)
    }
  }
  if (!jobColNames.includes('schedule_since')) {
    db.exec('ALTER TABLE jobs ADD COLUMN schedule_since TEXT')
    db.exec('UPDATE jobs SET schedule_since = created_at')
  }
  if (!jobColNames.includes('last_finished_at')) {
    db.exec('ALTER TABLE jobs ADD COLUMN last_finished_at TEXT')
    db.exec('UPDATE jobs SET last_finished_at = last_run_at')
  }
  for (const col of ['container', 'database', 'db_user', 'db_password', 'schedule']) {
    if (!jobColNames.includes(col)) {
      db.exec(`ALTER TABLE jobs ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`)
    }
  }
  if (!jobColNames.includes('trigger')) {
    db.exec(`ALTER TABLE jobs ADD COLUMN "trigger" TEXT NOT NULL DEFAULT 'filewatcher'`)
  }

  db.exec(
    `CREATE TABLE IF NOT EXISTS peers (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       token TEXT NOT NULL,
       ip TEXT NOT NULL DEFAULT '',
       last_seen TEXT NOT NULL,
       interval_sec INTEGER NOT NULL DEFAULT 0,
       alert_state TEXT NOT NULL DEFAULT 'ok',
       alert_ref TEXT,
       alert_msg_id TEXT,
       incident_since TEXT,
       last_report TEXT,
       last_success_at TEXT,
       created_at TEXT NOT NULL
     )`,
  )
  const peerColNames = (
    db.prepare('PRAGMA table_info(peers)').all() as { name: string }[]
  ).map((c) => c.name)
  if (!peerColNames.includes('ip')) {
    db.exec("ALTER TABLE peers ADD COLUMN ip TEXT NOT NULL DEFAULT ''")
  }
  if (!peerColNames.includes('interval_sec')) {
    db.exec('ALTER TABLE peers ADD COLUMN interval_sec INTEGER NOT NULL DEFAULT 0')
  }
  for (const col of [
    'alert_ref',
    'alert_msg_id',
    'incident_since',
    'last_report',
    'last_success_at',
  ] as const) {
    if (!peerColNames.includes(col)) db.exec(`ALTER TABLE peers ADD COLUMN ${col} TEXT`)
  }

  const getStmt = db.prepare('SELECT value FROM config WHERE key = ?')
  const setStmt = db.prepare(
    `INSERT INTO config (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )

  const get = (key: string): string | null => {
    const row = getStmt.get(key) as ConfigRow | undefined
    return row ? row.value : null
  }
  const set = (key: string, value: string): void => {
    setStmt.run(key, value)
  }

  // Ensure a session secret always exists, even before the password is set, so
  // cookie sealing has a stable key during setup mode.
  if (get('session_secret') === null) {
    set('session_secret', randomBytes(32).toString('hex'))
  }

  // --- Targets ---
  const listTargetsStmt = db.prepare(
    `SELECT id, name, type, host, username, root_dir AS rootDir,
            created_at AS createdAt
       FROM targets ORDER BY created_at`,
  )
  const getTargetStmt = db.prepare(
    `SELECT id, name, type, host, username, password, root_dir AS rootDir,
            created_at AS createdAt
       FROM targets WHERE id = ?`,
  )
  const insertTargetStmt = db.prepare(
    `INSERT INTO targets
       (id, name, type, host, username, password, root_dir, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const deleteTargetStmt = db.prepare('DELETE FROM targets WHERE id = ?')

  // --- Jobs ---
  const jobCols = `id, target_id AS targetId, name, type, source_path AS sourcePath,
                   includes, output, subdirectory, date_suffix AS dateSuffix,
                   time_suffix AS timeSuffix, keep_versions AS keepVersions,
                   dump_format AS dumpFormat, "trigger", container, database,
                   db_user AS dbUser, db_password AS dbPassword, schedule,
                   active, alert_state AS alertState,
                   incident_since AS incidentSince, enabled, created_at AS createdAt,
                   last_run_at AS lastRunAt, last_finished_at AS lastFinishedAt,
                   last_status AS lastStatus, last_error AS lastError,
                   last_bytes AS lastBytes, failed_runs AS failedRuns,
                   last_cleanup_error AS lastCleanupError,
                   last_success_at AS lastSuccessAt, last_alert_at AS lastAlertAt,
                   run_started_at AS runStartedAt, schedule_since AS scheduleSince`
  const listJobsStmt = db.prepare(`SELECT ${jobCols} FROM jobs ORDER BY created_at`)
  const getJobStmt = db.prepare(`SELECT ${jobCols} FROM jobs WHERE id = ?`)
  const insertJobStmt = db.prepare(
    `INSERT INTO jobs
       (id, target_id, name, type, source_path, includes, output, subdirectory,
        date_suffix, time_suffix, keep_versions, dump_format, "trigger", container,
        database, db_user, db_password, schedule, created_at, schedule_since)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateJobStmt = db.prepare(
    `UPDATE jobs SET target_id = ?, name = ?, type = ?, source_path = ?,
       includes = ?, output = ?, subdirectory = ?, date_suffix = ?,
       time_suffix = ?, keep_versions = ?, dump_format = ?, "trigger" = ?,
       container = ?, database = ?, db_user = ?, db_password = ?, schedule = ?
     WHERE id = ?`,
  )
  const setActiveStmt = db.prepare('UPDATE jobs SET active = ? WHERE id = ?')
  const setCleanupErrorStmt = db.prepare(
    'UPDATE jobs SET last_cleanup_error = ? WHERE id = ?',
  )
  const setEnabledStmt = db.prepare('UPDATE jobs SET enabled = ? WHERE id = ?')
  const setAlertStateStmt = db.prepare('UPDATE jobs SET alert_state = ? WHERE id = ?')
  const setIncidentSinceStmt = db.prepare(
    'UPDATE jobs SET incident_since = ? WHERE id = ?',
  )
  const listIncidentsStmt = db.prepare(
    `SELECT j.id AS jobId, j.target_id AS targetId, j.name, j.type,
            t.name AS targetName,
            COALESCE(j.incident_since, j.last_run_at) AS since
       FROM jobs j JOIN targets t ON t.id = j.target_id
      WHERE j.alert_state = 'failed'
      ORDER BY since DESC`,
  )
  const deleteJobStmt = db.prepare('DELETE FROM jobs WHERE id = ?')
  const recordRunStmt = db.prepare(
    `UPDATE jobs SET last_run_at = ?, last_finished_at = ?, last_status = ?, last_error = ?,
       last_bytes = ?,
       failed_runs = CASE WHEN ? = 'failed' THEN failed_runs + 1 ELSE 0 END,
       last_success_at = CASE WHEN ? = 'success' THEN ? ELSE last_success_at END,
       run_started_at = NULL
     WHERE id = ?`,
  )
  const setRunStartedStmt = db.prepare('UPDATE jobs SET run_started_at = ? WHERE id = ?')
  const setScheduleSinceStmt = db.prepare('UPDATE jobs SET schedule_since = ? WHERE id = ?')
  const setAlertSentStmt = db.prepare('UPDATE jobs SET last_alert_at = ? WHERE id = ?')

  // --- Peers ---
  const peerCols = `id, name, token, ip, last_seen AS lastSeen,
                    interval_sec AS intervalSec, alert_state AS alertState,
                    alert_ref AS alertRef, alert_msg_id AS alertMsgId,
                    incident_since AS incidentSince, last_report AS lastReport,
                    last_success_at AS lastSuccessAt, created_at AS createdAt`
  const listPeersStmt = db.prepare(`SELECT ${peerCols} FROM peers ORDER BY created_at`)
  const insertPeerStmt = db.prepare(
    `INSERT INTO peers (id, name, token, ip, last_seen, alert_state, created_at)
     VALUES (?, ?, ?, ?, ?, 'ok', ?)`,
  )
  // interval_sec 0 means "the peer did not say" — keep whatever we already know.
  const markPeerSeenStmt = db.prepare(
    `UPDATE peers SET last_seen = ?, name = ?,
       interval_sec = CASE WHEN ? > 0 THEN ? ELSE interval_sec END
     WHERE id = ?`,
  )
  const setPeerIncidentStmt = db.prepare(
    'UPDATE peers SET alert_ref = ?, alert_msg_id = ?, incident_since = ? WHERE id = ?',
  )
  // Clearing a report leaves last_success_at in place; a fresh one replaces both.
  const setPeerReportStmt = db.prepare(
    `UPDATE peers SET last_report = ?,
       last_success_at = COALESCE(?, last_success_at)
     WHERE id = ?`,
  )
  const setPeerLastSeenStmt = db.prepare('UPDATE peers SET last_seen = ? WHERE id = ?')
  const setPeerAlertStateStmt = db.prepare('UPDATE peers SET alert_state = ? WHERE id = ?')
  const deletePeerStmt = db.prepare('DELETE FROM peers WHERE id = ?')

  return {
    isInitialized: () => get('password_hash') !== null,
    getPasswordHash: () => get('password_hash'),
    getSessionSecret: () => get('session_secret')!,
    setPassword(hash: string) {
      set('password_hash', hash)
      // Rotate the sealing secret → every existing session cookie is now
      // unsealable and the user is effectively logged out everywhere.
      set('session_secret', randomBytes(32).toString('hex'))
    },

    listTargets: () => listTargetsStmt.all() as unknown as TargetSummary[],

    getTarget: (id: string) =>
      (getTargetStmt.get(id) as unknown as TargetRecord | undefined) ?? null,

    createTarget(input: TargetInput): TargetSummary {
      const id = randomUUID()
      const createdAt = new Date().toISOString()
      const type = input.type || 'nextcloud'
      insertTargetStmt.run(
        id,
        input.name,
        type,
        input.host,
        input.username,
        input.password,
        input.rootDir,
        createdAt,
      )
      return {
        id,
        name: input.name,
        type,
        host: input.host,
        username: input.username,
        rootDir: input.rootDir,
        createdAt,
      }
    },

    updateTarget(id: string, fields: Partial<TargetInput>): boolean {
      // `type` is absent on purpose: the fields behind a target type differ, so
      // a type is fixed at creation. Switching means delete and re-create.
      const columns: Record<Exclude<keyof TargetInput, 'type'>, string> = {
        name: 'name',
        host: 'host',
        username: 'username',
        password: 'password',
        rootDir: 'root_dir',
      }
      const sets: string[] = []
      const values: string[] = []
      for (const key of Object.keys(columns) as (keyof typeof columns)[]) {
        if (fields[key] !== undefined) {
          sets.push(`${columns[key]} = ?`)
          values.push(fields[key]!)
        }
      }
      if (sets.length === 0) return getTargetStmt.get(id) !== undefined
      const stmt = db.prepare(`UPDATE targets SET ${sets.join(', ')} WHERE id = ?`)
      return stmt.run(...values, id).changes > 0
    },

    deleteTarget: (id: string) => deleteTargetStmt.run(id).changes > 0,

    listJobs: () => (listJobsStmt.all() as unknown as JobRow[]).map(rowToJob),

    getJob(id: string) {
      const row = getJobStmt.get(id) as unknown as JobRow | undefined
      return row ? rowToJob(row) : null
    },

    createJob(input: JobInput): JobRecord {
      const id = randomUUID()
      const createdAt = new Date().toISOString()
      insertJobStmt.run(
        id,
        input.targetId,
        input.name,
        input.type,
        input.sourcePath,
        JSON.stringify(input.includes),
        input.output,
        input.subdirectory,
        input.dateSuffix ? 1 : 0,
        input.timeSuffix ? 1 : 0,
        input.keepVersions,
        input.dumpFormat,
        input.trigger,
        input.container,
        input.database,
        input.dbUser,
        input.dbPassword,
        input.schedule,
        createdAt,
        createdAt,
      )
      return {
        ...input,
        id,
        createdAt,
        active: false,
        alertState: 'ok',
        incidentSince: null,
        enabled: true,
        lastRunAt: null,
        lastFinishedAt: null,
        lastStatus: null,
        lastError: null,
        lastBytes: null,
        failedRuns: 0,
        lastSuccessAt: null,
        lastAlertAt: null,
        lastCleanupError: null,
        runStartedAt: null,
        scheduleSince: createdAt,
      }
    },

    updateJob(id: string, input: JobInput): boolean {
      return (
        updateJobStmt.run(
          input.targetId,
          input.name,
          input.type,
          input.sourcePath,
          JSON.stringify(input.includes),
          input.output,
          input.subdirectory,
          input.dateSuffix ? 1 : 0,
          input.timeSuffix ? 1 : 0,
          input.keepVersions,
          input.dumpFormat,
          input.trigger,
          input.container,
          input.database,
          input.dbUser,
          input.dbPassword,
          input.schedule,
          id,
        ).changes > 0
      )
    },

    setJobCleanupError(id: string, error: string | null) {
      setCleanupErrorStmt.run(error, id)
    },

    setJobActive(id: string, active: boolean) {
      setActiveStmt.run(active ? 1 : 0, id)
    },

    setJobEnabled: (id: string, enabled: boolean) =>
      setEnabledStmt.run(enabled ? 1 : 0, id).changes > 0,

    setJobAlertState(id: string, state: 'ok' | 'failed') {
      setAlertStateStmt.run(state, id)
    },

    setIncidentSince(id: string, since: string | null) {
      setIncidentSinceStmt.run(since, id)
    },

    setJobAlertSent(id: string, at: string | null) {
      setAlertSentStmt.run(at, id)
    },


    listIncidents: () => listIncidentsStmt.all() as unknown as Incident[],

    deleteJob: (id: string) => deleteJobStmt.run(id).changes > 0,

    setRunStarted(id: string, at: string | null) {
      setRunStartedStmt.run(at, id)
    },

    setScheduleSince(id: string, at: string) {
      setScheduleSinceStmt.run(at, id)
    },

    recordRun(id: string, run: RunResult, finishedAt = run.at) {
      recordRunStmt.run(
        run.at,
        finishedAt,
        run.status,
        run.error,
        run.bytes ?? null,
        run.status,
        run.status,
        run.at,
        id,
      )
    },

    listPeers: () => listPeersStmt.all() as unknown as PeerRecord[],

    createPeer(name: string, token: string, ip: string): PeerRecord {
      const id = randomUUID()
      const now = new Date().toISOString()
      insertPeerStmt.run(id, name, token, ip, now, now)
      return {
        id,
        name,
        token,
        ip,
        lastSeen: now,
        intervalSec: 0,
        alertState: 'ok',
        alertRef: null,
        alertMsgId: null,
        incidentSince: null,
        lastReport: null,
        lastSuccessAt: null,
        createdAt: now,
      }
    },

    markPeerSeen(id: string, name: string, intervalSec = 0) {
      markPeerSeenStmt.run(new Date().toISOString(), name, intervalSec, intervalSec, id)
    },

    setPeerReport(id: string, report: PeerReport | null) {
      setPeerReportStmt.run(
        report ? JSON.stringify(report.misses) : null,
        report?.lastSuccessAt ?? null,
        id,
      )
    },

    setPeerIncident(id: string, incident: PeerIncident | null) {
      setPeerIncidentStmt.run(
        incident?.ref ?? null,
        incident?.msgId ?? null,
        incident?.since ?? null,
        id,
      )
    },

    setPeerLastSeen(id: string, iso: string) {
      setPeerLastSeenStmt.run(iso, id)
    },

    setPeerAlertState(id: string, state: 'ok' | 'failed') {
      setPeerAlertStateStmt.run(state, id)
    },

    deletePeer: (id: string) => deletePeerStmt.run(id).changes > 0,

    getConfig: (key: string) => get(key),
    setConfig: (key: string, value: string) => set(key, value),

    close: () => db.close(),
  }
}

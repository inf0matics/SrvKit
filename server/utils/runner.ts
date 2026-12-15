import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmSync, mkdtempSync, existsSync, statSync } from 'node:fs'
import { store } from './srvkit.ts'
import { archiveFilename, decryptPassword, sourcesDir } from './backups.ts'
import { driverForTarget, type TargetDriver } from './target-driver.ts'
import { archivesToDelete, MIN_KEEP_VERSIONS } from '../../lib/retention.ts'
import { createArchive, createFileArchive, contentBytes } from '../../lib/archive.ts'
import { backupSqliteFile } from '../../lib/sqlite-backup.ts'
import { dumpFileName } from '../../lib/dump-format.ts'
import { dockerAvailable, pgDump, mysqlDump } from './docker.ts'
import { handleRunResult } from './alerts.ts'
import type { RunResult, JobRecord } from '../../lib/store.ts'
import {
  destination,
  failedLine,
  withoutUserinfo,
  interruptedLine,
  skippedLine,
  startedLine,
  succeededLine,
  type Trigger,
} from '../../lib/run-log.ts'

const runningJobs = new Map<string, string>()

export function isRunning(id: string): boolean {
  return runningJobs.has(id)
}

/**
 * Delete this job's older archives, keeping the newest N. Retention is a
 * cleanup step, not the backup: a failure here is logged and the run stays
 * green, because the archive is safely written and failing the run would raise
 * an alert about data that is fine. Nothing is retried — the next run trims to
 * N anyway, since selection reduces to the target count rather than removing
 * one extra file.
 */
async function pruneVersions(
  job: JobRecord,
  driver: TargetDriver,
  dir: string,
  currentArchive: string,
): Promise<void> {
  if (job.keepVersions < MIN_KEEP_VERSIONS) return
  // Archives are matched by the job's name, so a second job writing the same
  // names into the same directory is indistinguishable from our own history —
  // and its files would be deleted as ours. Decline to clean up instead.
  if (hasNameTwin(job)) {
    return noteCleanup(job.id, `Skipped: another job writes "${job.name}" to the same folder`)
  }
  try {
    const files = await driver.list(dir)
    for (const name of archivesToDelete(files, job.name, job.keepVersions, currentArchive)) {
      await driver.delete((dir ? dir + '/' : '') + name)
    }
    noteCleanup(job.id, null)
  } catch (e) {
    const message = (e as Error).message
    console.error(`[backup] retention failed for job "${job.name}": ${message}`)
    // Recorded on the job as well as logged: the run stays green on purpose, so
    // a log line alone would let a target fill up with nobody ever told.
    noteCleanup(job.id, message)
  }
}

/** Another job writing this job's archive names into the same directory. */
function hasNameTwin(job: JobRecord): boolean {
  return store()
    .listJobs()
    .some(
      (other) =>
        other.id !== job.id &&
        other.name === job.name &&
        other.targetId === job.targetId &&
        other.subdirectory === job.subdirectory,
    )
}

/** Record why cleanup could not run (or clear it). Never throws. */
function noteCleanup(jobId: string, error: string | null): void {
  try {
    store().setJobCleanupError(jobId, error)
  } catch {
    // Cleanup bookkeeping must never be able to fail a good run.
  }
}

/**
 * Run a backup job: produce a tar.gz of the selected files (Files) or an online
 * copy of the source database (SQLite) and upload it to the target. The result
 * (success/failure + error) is written to the DB. Never throws — failures are
 * recorded, not propagated.
 */
export async function runBackup(jobId: string, trigger: Trigger): Promise<void> {
  const job = store().getJob(jobId)
  if (!job) return
  // A trigger landing mid-run must not start a second execution: two runs would
  // prune against each other's stale listings and can delete below keepVersions.
  const runningSince = runningJobs.get(jobId)
  if (runningSince) {
    console.log(skippedLine(job.name, runningSince, trigger))
    return
  }

  const startMs = Date.now()
  const at = new Date(startMs).toISOString()
  // Persisted before any work: if the process dies mid-run, the startup sweep
  // finds this marker and records the run as failed.
  store().setRunStarted(jobId, at)
  runningJobs.set(jobId, at)
  console.log(startedLine(job, trigger))
  const work = mkdtempSync(join(tmpdir(), 'srvkit-run-'))
  // Record the result, log its end line, then run the alert state machine
  // (never throws). The line goes out before the alert: a channel with no
  // timeout must not be able to hold back the log.
  const finish = async (result: RunResult, line: string) => {
    store().recordRun(jobId, result, new Date().toISOString())
    if (result.status === 'failed') console.error(line)
    else console.log(line)
    await handleRunResult(jobId, result)
  }
  // Stored, shown and alerted as well as logged, so no credentials in it.
  const fail = (raw: string, bytes?: number) => {
    const error = withoutUserinfo(raw)
    return finish(
      { at, status: 'failed', error, bytes: bytes ?? null },
      failedLine(job.name, Date.now() - startMs, error),
    )
  }

  // A command that writes nothing and exits 0 yields a small, valid, empty
  // archive and a green job row — how a backup can run into the void for weeks.
  // Measure the raw content, and refuse to upload when there is none: with date
  // suffixes off the target filename is static, so a bad run would otherwise
  // overwrite the last good backup.
  const EMPTY = 'Dump produced 0 bytes — nothing was backed up'

  try {
    const target = store().getTarget(job.targetId)
    if (!target) return fail('Target not found')

    const tarPath = join(work, 'archive.tar.gz')
    let bytes = 0

    // 1. Produce the archive.
    if (job.type === 'sqlite') {
      const srcFile = join(sourcesDir(), job.sourcePath)
      if (!existsSync(srcFile)) return fail('Source file not found')
      const dbName = job.name.replace(/[\\/]/g, '_') + '.db'
      try {
        await backupSqliteFile(srcFile, join(work, dbName))
      } catch (e) {
        return fail(`Backup failed: ${(e as Error).message}`)
      }
      bytes = statSync(join(work, dbName)).size
      if (bytes === 0) return fail(EMPTY, 0)
      try {
        await createFileArchive(work, dbName, tarPath)
      } catch (e) {
        return fail(`Archive failed: ${(e as Error).message}`)
      }
    } else if (job.type === 'postgres' || job.type === 'mysql') {
      if (!dockerAvailable()) return fail('Docker socket not accessible')
      const isMysql = job.type === 'mysql'
      const format = isMysql ? 'plain' : job.dumpFormat
      const dumpName = dumpFileName(job.name, format)
      const opts = {
        container: job.container,
        database: job.database,
        user: job.dbUser,
        password: decryptPassword(job.dbPassword),
      }
      // Streamed straight to disk: a dump can be many times larger than the
      // memory the container is given.
      const dumpPath = join(work, dumpName)
      try {
        bytes = isMysql
          ? await mysqlDump(opts, dumpPath)
          : await pgDump(opts, dumpPath, format)
      } catch (e) {
        // The mysql message already names the resolved binary (or that none was found).
        return fail(`${isMysql ? 'Dump' : 'pg_dump'} failed: ${(e as Error).message}`)
      }
      if (bytes === 0) return fail(EMPTY, 0)
      try {
        await createFileArchive(work, dumpName, tarPath)
      } catch (e) {
        return fail(`Archive failed: ${(e as Error).message}`)
      }
    } else {
      const srcDir = join(sourcesDir(), job.sourcePath)
      bytes = contentBytes(srcDir, job.includes)
      if (bytes === 0) return fail(EMPTY, 0)
      try {
        await createArchive(srcDir, job.includes, tarPath)
      } catch (e) {
        return fail(`Archive failed: ${(e as Error).message}`)
      }
    }

    // 2. Upload.
    try {
      const dir = [target.rootDir, job.subdirectory].filter(Boolean).join('/')
      const filename = archiveFilename(job.name, job.dateSuffix, job.timeSuffix)
      const destPath = (dir ? dir + '/' : '') + filename
      const archiveBytes = statSync(tarPath).size
      const driver = driverForTarget(target)
      await driver.upload(destPath, tarPath)
      // Record the good backup before cleaning up: a crash during retention
      // must not lose the record of an archive that is already safely written.
      await finish(
        { at, status: 'success', error: null, bytes },
        succeededLine(
          job,
          Date.now() - startMs,
          bytes,
          archiveBytes,
          destination(target.type, target.host, destPath),
        ),
      )
      // 3. Retention — never after a failed run: a failed backup must not be
      //    able to delete a good one. Never throws.
      await pruneVersions(job, driver, dir, filename)
    } catch (e) {
      await fail(`Upload failed: ${(e as Error).message}`, bytes)
    }
  } finally {
    // recordRun already cleared the marker; this covers a run that recorded
    // nothing, so a stale marker only ever means the process died.
    try {
      store().setRunStarted(jobId, null)
    } catch {
      // Never throws.
    }
    rmSync(work, { recursive: true, force: true })
    runningJobs.delete(jobId)
  }
}

function interruptedError(startedAt: string): string {
  const hhmm = new Date(startedAt).toISOString().slice(11, 16)
  return (
    `Interrupted — SrvKit stopped during the run (started ${hhmm} UTC). ` +
    'Common causes: out of memory, container restart. ' +
    "Check the container's memory limit and " +
    "`docker inspect <srvkit> --format '{{.State.OOMKilled}}'`."
  )
}

/**
 * Startup sweep: every run still marked in progress was cut off when the
 * process died, so it is recorded as failed and goes through the normal alert
 * state machine. Recording is synchronous, so it is complete when this returns
 * and triggers can be armed straight away; the returned promise settles once
 * the alerts are sent, which must not hold up arming. Never throws.
 */
export function sweepInterruptedRuns(): Promise<void> {
  const recorded: { jobId: string; run: RunResult }[] = []
  try {
    for (const job of store().listJobs()) {
      if (!job.runStartedAt) continue
      try {
        const run: RunResult = {
          at: job.runStartedAt,
          status: 'failed',
          error: interruptedError(job.runStartedAt),
          bytes: null,
        }
        store().recordRun(job.id, run)
        recorded.push({ jobId: job.id, run })
        console.error(interruptedLine(job.name, job.runStartedAt))
      } catch (e) {
        console.error(
          `[backup] could not record interrupted run of job "${job.name}":`,
          (e as Error).message,
        )
      }
    }
  } catch (e) {
    console.error('[backup] interrupted-run sweep failed:', (e as Error).message)
  }
  return (async () => {
    for (const { jobId, run } of recorded) await handleRunResult(jobId, run)
  })()
}

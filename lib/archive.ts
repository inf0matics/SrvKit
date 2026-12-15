import { create } from 'tar'
import { statSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * tar 8 reports a path it cannot read (e.g. a missing include) as a
 * `TAR_ENTRY_ERROR` warning and archives the rest. A backup that silently
 * leaves out a selected path is worse than a failed one, so make it fatal.
 * Other warnings (a socket or FIFO it skips) stay non-fatal.
 */
function onwarn(code: string, message: string, data: unknown): void {
  if (code === 'TAR_ENTRY_ERROR') throw data instanceof Error ? data : new Error(message)
}

/** Pack a single file (in `fileDir`) into a gzipped tar at `outFile`. */
export async function createFileArchive(
  fileDir: string,
  fileName: string,
  outFile: string,
): Promise<void> {
  await create({ gzip: true, file: outFile, cwd: fileDir, onwarn }, [fileName])
}

/**
 * Pack the selected paths of a source directory into a gzipped tar at `outFile`,
 * preserving relative paths. `includes` are paths (relative to `sourceDir`);
 * a directory include packs its whole subtree.
 */
export async function createArchive(
  sourceDir: string,
  includes: string[],
  outFile: string,
): Promise<void> {
  await create({ gzip: true, file: outFile, cwd: sourceDir, onwarn }, includes)
}

/**
 * Total bytes of the regular files `includes` covers, relative to `sourceDir`
 * (directories are walked). This is the raw content size, not the size of the
 * gzipped archive — an archive of nothing is still ~20 bytes, so only the raw
 * count can tell "backed up nothing" from "backed up a little". Unreadable or
 * missing entries count as 0 rather than throwing; the archive step reports those.
 */
export function contentBytes(sourceDir: string, includes: string[]): number {
  let total = 0
  const visit = (rel: string) => {
    const abs = join(sourceDir, rel)
    let st
    try {
      st = statSync(abs)
    } catch {
      return // missing / unreadable — createArchive surfaces it
    }
    if (st.isDirectory()) {
      for (const entry of readdirSync(abs)) visit(join(rel, entry))
    } else if (st.isFile()) {
      total += st.size
    }
  }
  for (const inc of includes) visit(inc)
  return total
}

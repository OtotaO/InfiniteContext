/**
 * Filesystem helpers shared by everything that persists memory.
 *
 * Memories are private by default: files are written with owner-only
 * permissions, and replaced atomically so a crash mid-write never leaves a
 * half-written manifest or blob behind.
 */

import { promises as fs, Stats } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

/** Owner read/write only. */
export const PRIVATE_FILE_MODE = 0o600;
/** Owner read/write/traverse only. */
export const PRIVATE_DIR_MODE = 0o700;

const TEMP_MARKER = '.ic-tmp-';

/** Whether an error is a filesystem "no such file or directory". */
export function isNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Whether a path lies below a directory. */
export function isInside(basePath: string, target: string): boolean {
  const relative = path.relative(basePath, target);
  return relative !== '' && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
}

/** Create a directory (and parents) that only the owner can read. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/**
 * Replace a file atomically: write a private temporary file next to it, then
 * rename it over the target. The temporary file is removed on failure. Once this
 * resolves, a power loss does not bring back the previous content.
 *
 * @param onReplaced - Told what the file looks like as soon as it is in place
 */
export async function writeFileAtomic(
  filePath: string,
  data: string | Buffer,
  onReplaced?: (stats: Stats) => void
): Promise<void> {
  let stats: Stats;
  const tempPath = `${filePath}${TEMP_MARKER}${randomUUID()}`;
  try {
    const handle = await fs.open(tempPath, 'wx', PRIVATE_FILE_MODE);
    try {
      await handle.writeFile(data);
      await handle.sync();
      stats = await handle.stat();
    } finally {
      await handle.close();
    }
    await fs.rename(tempPath, filePath);
    onReplaced?.(stats);
    await syncDirectory(path.dirname(filePath));
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

/** Make renames in a directory durable, where the platform supports it. */
async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await fs.open(dir, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    // Windows cannot open directories, and some network filesystems cannot sync them.
    const { code } = error as NodeJS.ErrnoException;
    if (!['EISDIR', 'EPERM', 'EACCES', 'EINVAL', 'ENOTSUP'].includes(code ?? '')) throw error;
  }
}

/** Whether a file name is a temporary left by {@link writeFileAtomic}. */
export function isTempFileName(name: string): boolean {
  return name.includes(TEMP_MARKER);
}

/** Whether a path exists. Errors other than "not found" are thrown. */
export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Remove a file. Returns false when it did not exist; other errors throw. */
export async function removeFile(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * Resolve an untrusted relative path inside a base directory, refusing
 * anything that would escape it (or be the directory itself).
 */
export function resolveInside(baseDir: string, relativePath: string): string {
  const invalid = () => new Error(`Invalid path: ${JSON.stringify(relativePath)} is outside the storage directory`);
  if (typeof relativePath !== 'string' || relativePath.length === 0 || relativePath.includes('\0')) {
    throw invalid();
  }
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, relativePath);
  const relative = path.relative(base, resolved);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw invalid();
  }
  return resolved;
}

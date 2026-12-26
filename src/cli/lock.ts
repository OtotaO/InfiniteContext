import { randomUUID } from 'crypto';
import { constants, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { ensurePrivateDir, isNotFound, PRIVATE_FILE_MODE, removeFile } from '../utils/FileUtils.js';

const LOCK_FILE = 'cli.lock';
const RETRY_MS = 50;

interface Owner {
  pid: number;
  host: string;
  id: string;
}

/** IDs of the locks that this process holds or waits for. */
const ownIds = new Set<string>();

/**
 * Keep other command line runs away from a data directory while this one uses
 * it. A store belongs to one process at a time: two that write to it would each
 * save an index without the memories of the other.
 *
 * Waits for a running command to finish, and takes over the lock of one that
 * was killed. Returns a function that releases the lock.
 */
export async function lockDirectory(directory: string, waitMs = 10_000): Promise<() => Promise<void>> {
  await ensurePrivateDir(directory);
  const lockPath = path.join(directory, LOCK_FILE);
  const own: Owner = { pid: process.pid, host: os.hostname(), id: randomUUID() };
  // Known before the file exists, or a concurrent call would take it for stale.
  ownIds.add(own.id);
  try {
    await acquire(directory, lockPath, own, Date.now() + waitMs);
  } catch (error) {
    ownIds.delete(own.id);
    throw error;
  }
  return async () => {
    if ((await readOwner(lockPath))?.id === own.id) await removeFile(lockPath);
    ownIds.delete(own.id);
  };
}

async function acquire(directory: string, lockPath: string, own: Owner, deadline: number): Promise<void> {
  const takeoverPath = `${lockPath}.takeover`;
  while (!(await create(lockPath, own))) {
    const owner = await readOwner(lockPath);
    const gone = owner && isGone(owner);
    if (gone && (await discard(lockPath, takeoverPath, owner, own))) continue;
    if (Date.now() >= deadline) {
      throw new Error(
        `Another infinite-context command is using ${directory}${owner ? ` (process ${owner.pid} on ${owner.host})` : ''}. ` +
          // A dead lock is only still there if the run that was removing it died too.
          `Wait for it to end. If it no longer runs, delete ${lockPath}${gone ? ` and ${takeoverPath}` : ''}.`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

/** Create the lock. False if there is one already. */
async function create(lockPath: string, owner: Owner): Promise<boolean> {
  // Written elsewhere and then linked, so that a lock is never there without its owner.
  const complete = `${lockPath}.${owner.id}`;
  try {
    await fs.writeFile(complete, JSON.stringify(owner), { mode: PRIVATE_FILE_MODE });
    try {
      await fs.link(complete, lockPath);
    } catch (error) {
      if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await fs.copyFile(complete, lockPath, constants.COPYFILE_EXCL);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await removeFile(complete);
  }
}

/** Undefined if there is no lock, or its owner is just writing it. */
async function readOwner(lockPath: string): Promise<Owner | undefined> {
  try {
    return JSON.parse(await fs.readFile(lockPath, 'utf8')) as Owner;
  } catch (error) {
    if (isNotFound(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function isGone({ pid, host, id }: Owner): boolean {
  if (host !== os.hostname()) return false;
  // Not a lock of this process: an earlier one had the same number, as the main
  // process of a restarted container does.
  if (pid === process.pid) return !ownIds.has(id);
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Any other error means that the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Remove the lock of a process that is gone. Only the run that holds the
 * takeover file may do that, so the lock cannot be replaced by a live one
 * between the check and the removal.
 *
 * @returns False if another run is at it
 */
async function discard(lockPath: string, takeoverPath: string, gone: Owner, own: Owner): Promise<boolean> {
  if (!(await create(takeoverPath, own))) return false;
  try {
    if ((await readOwner(lockPath))?.id === gone.id) await removeFile(lockPath);
  } finally {
    await removeFile(takeoverPath);
  }
  return true;
}

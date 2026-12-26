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
  const deadline = Date.now() + waitMs;

  for (;;) {
    if (await create(lockPath, own)) {
      return async () => {
        if ((await readOwner(lockPath))?.id === own.id) await removeFile(lockPath);
      };
    }
    const owner = await readOwner(lockPath);
    if (owner && isGone(owner)) {
      await discard(lockPath, owner);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Another infinite-context command is using ${directory}${owner ? ` (process ${owner.pid} on ${owner.host})` : ''}. ` +
          `Wait for it to end. If it no longer runs, delete ${lockPath}.`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

/** Create the lock. False if there is one already. */
async function create(lockPath: string, owner: Owner): Promise<boolean> {
  try {
    await fs.writeFile(lockPath, JSON.stringify(owner), { flag: 'wx', mode: PRIVATE_FILE_MODE });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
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

function isGone({ pid, host }: Owner): boolean {
  if (host !== os.hostname()) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Any other error means that the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Remove the lock of a process that is gone, unless someone else already did. */
async function discard(lockPath: string, gone: Owner): Promise<void> {
  const aside = `${lockPath}.${randomUUID()}`;
  try {
    await fs.rename(lockPath, aside);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  if ((await readOwner(aside))?.id !== gone.id) {
    // A new owner took the lock in the meantime: give it back.
    await fs.copyFile(aside, lockPath, constants.COPYFILE_EXCL).catch(() => {});
  }
  await fs.rm(aside, { force: true });
}

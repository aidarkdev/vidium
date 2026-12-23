import { realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// Keep an OS-backed SQLite lock on a separate file, never on the queue itself.
// All workers must open the same inode, so leave the file in place on exit.
export function acquireWorkerLock(
  dbPath: string,
  kind: 'worker' | 'live' = 'worker',
): DatabaseSync {
  const lock = new DatabaseSync(`${realpathSync(dbPath)}.${kind}-lock`);
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) {
      throw new Error('another worker is already running for this database');
    }
    throw error;
  }
}

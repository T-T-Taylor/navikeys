import type { Db } from '../db/index.js';
import { isUniqueConstraintError } from '../db/index.js';
import { randomId } from '../lib/ids.js';

export class LockBusyError extends Error {
  constructor(message = 'Another key operation is already in progress') {
    super(message);
    this.name = 'LockBusyError';
  }
}

/**
 * Short-lived SQLite lease used to serialize destructive or credit-changing
 * operations on one invoice/key across async gaps and across processes.
 * A crashed process leaves no permanent lock: the row expires.
 */
export class KeyMutationLock {
  constructor(
    private readonly db: Db,
    private readonly ttlMs = 5 * 60_000,
  ) {}

  async withLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const owner = randomId(12);
    this.acquire(lockKey, owner);
    try {
      return await fn();
    } finally {
      this.release(lockKey, owner);
    }
  }

  private acquire(lockKey: string, owner: string): void {
    const now = Date.now();
    const acquire = this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM key_locks WHERE lock_key = ? AND expires_at <= ?')
        .run(lockKey, now);
      try {
        this.db
          .prepare(
            'INSERT INTO key_locks (lock_key, owner, expires_at) VALUES (?, ?, ?)',
          )
          .run(lockKey, owner, now + this.ttlMs);
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new LockBusyError();
        }
        throw error;
      }
    });
    acquire();
  }

  private release(lockKey: string, owner: string): void {
    try {
      this.db
        .prepare('DELETE FROM key_locks WHERE lock_key = ? AND owner = ?')
        .run(lockKey, owner);
    } catch {
      // The database may already be closed during shutdown; the lease expires.
    }
  }
}

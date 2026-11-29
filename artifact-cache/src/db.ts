import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initSchema, type MetaInfo } from './schema.js';

/** 等待其他进程释放写锁的最长时间（毫秒），配合 BEGIN IMMEDIATE 实现跨进程串行化。 */
export const DEFAULT_BUSY_TIMEOUT_MS = 15_000;

export interface OpenCacheDbOptions {
  /** 忙等超时，默认 15s。 */
  busyTimeoutMs?: number;
  /** 仅首次创建缓存时使用的容量上限（字节），默认 64 MiB。 */
  capacityBytes?: number;
}

export interface OpenedDb {
  db: DatabaseSync;
  meta: MetaInfo;
}

/**
 * 打开（必要时创建）缓存数据库。
 *
 * 持久化与并发模型：
 * - WAL 模式：读不阻塞写、写不阻塞读，但任意时刻只允许一个写事务；
 * - synchronous=NORMAL：WAL 下每次事务提交都 fsync WAL，进程被 SIGKILL 也不丢已提交数据；
 * - 所有写操作都用 BEGIN IMMEDIATE，立刻拿到写锁，配合 busy timeout 排队，
 *   多进程的操作因此可以排成一个全序（线性一致），且不会出现写锁升级死锁。
 */
export function openCacheDb(dbPath: string, options: OpenCacheDbOptions = {}): OpenedDb {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const capacityBytes = options.capacityBytes ?? 64 * 1024 * 1024;

  if (capacityBytes <= 0 || !Number.isSafeInteger(capacityBytes)) {
    throw new Error('capacityBytes 必须是正整数');
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { timeout: busyTimeoutMs, enableForeignKeyConstraints: true });
  // 每次连接都重新声明，保证从别的机器/上下文拷来的库也行为一致。
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=NORMAL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA temp_store=MEMORY');

  const meta = initSchema(db, capacityBytes);
  return { db, meta };
}

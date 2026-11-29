/**
 * 缓存操作失败时抛出的错误。
 *
 * reason 取值：
 * - 'REVOKED_DISTRO'   发布引用了已撤回的发行版，发布被拒绝（不会触发任何淘汰）
 * - 'TOO_LARGE'        单个正文比缓存容量上限还大，任何回收/淘汰都放不下
 * - 'INVALID_ARGUMENT' 入参非法
 * - 'BUSY'             等待其他进程持有的写锁超时
 * - 'DB_ERROR'         其他 SQLite/IO 错误
 */
export class CacheError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CacheError';
    this.reason = reason;
  }
}

/**
 * 判断是否为 SQLite 忙等/锁超时。
 *
 * 注意：Node 22 的 node:sqlite 对所有底层错误都给同一个 code
 * （ERR_SQLITE_ERROR），只能靠消息文本区分；忙等超时的消息固定为
 * "database is locked"（SQLITE_BUSY=5）或 "database table is locked"
 * （SQLITE_LOCKED=6）。其余错误（约束、无此列等）消息不同，不会误判。
 */
export function isBusyError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  const message = (err as { message?: unknown }).message;
  const codeMatch =
    code === 'ERR_SQLITE_ERROR_BUSY' || code === 'ERR_SQLITE_ERROR_LOCKED';
  const messageMatch =
    typeof message === 'string' && /database is locked|database table is locked/i.test(message);
  return codeMatch || messageMatch;
}

/** 把底层错误统一包装成 CacheError。 */
export function wrapError(err: unknown): CacheError {
  if (err instanceof CacheError) return err;
  const reason = isBusyError(err) ? 'BUSY' : 'DB_ERROR';
  const message = err instanceof Error ? err.message : String(err);
  return new CacheError(reason, `${reason}: ${message}`, { cause: err });
}

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { openCacheDb, DEFAULT_BUSY_TIMEOUT_MS } from './db.js';
import { setCapacity } from './schema.js';
import { CacheError, isBusyError, wrapError } from './errors.js';

/** 发布/读取结果中的条目信息。 */
export interface EntryInfo {
  key: string;
  distros: string[];
  bodySize: number;
  sha256: string;
  publishedAt: number;
  lastUsedAt: number;
}

/** 读取命中：正文保证完整且通过 SHA-256 完整性校验。 */
export interface ReadHit extends EntryInfo {
  hit: true;
  body: Buffer;
}

/** 读取未命中。reason 说明原因，corrupted 表示条目存在但正文损坏（已按损坏清理）。 */
export interface ReadMiss {
  hit: false;
  key: string;
  reason: 'not_found' | 'revoked' | 'corrupted';
}

export type ReadResult = ReadHit | ReadMiss;

export interface PublishResult {
  key: string;
  distros: string[];
  bodySize: number;
  sha256: string;
  /** 本次发布实际淘汰/回收掉的条目键（含被覆盖的旧条目，如有）。 */
  evictedKeys: string[];
  /** 其中因引用已撤回发行版而被回收的条目键。 */
  reclaimedRevokedKeys: string[];
  /** 其中因容量不足按 LRU 淘汰的有效条目键。 */
  lruEvictedKeys: string[];
}

export interface CacheStats {
  capacityBytes: number;
  usedBytes: number;
  entryCount: number;
  /** 引用了已撤回发行版、尚占容量等待回收的条目数。 */
  revokedEntryCount: number;
  revokedDistros: string[];
}

export interface CacheClientOptions {
  /** 忙等超时（毫秒）。 */
  busyTimeoutMs?: number;
  /** 仅首次建库时生效的容量上限（字节）。 */
  capacityBytes?: number;
  /** 注入时钟（测试用），默认 Date.now。 */
  now?: () => number;
}

interface EntryRow {
  id: number;
  cache_key: string;
  body: Uint8Array;
  body_size: number;
  body_sha256: string;
  published_at: number;
  last_used_at: number;
}

/**
 * 本地产物缓存客户端。
 *
 * 每个构建进程各建一个实例，底层通过同一个 SQLite 文件 + WAL + BEGIN IMMEDIATE
 * 完成跨进程互斥。实例本身持有单个同步连接，不允许跨线程共享。
 */
export class CacheClient {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  private constructor(db: DatabaseSync, now: () => number) {
    this.db = db;
    this.now = now;
  }

  /** 打开缓存目录（目录内固定使用 cache.sqlite 一组文件）。 */
  static open(cacheDir: string, options: CacheClientOptions = {}): CacheClient {
    const openOptions: Parameters<typeof openCacheDb>[1] = {
      busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
    };
    if (options.capacityBytes !== undefined) {
      openOptions.capacityBytes = options.capacityBytes;
    }
    const { db } = openCacheDb(`${cacheDir.replace(/\/+$/, '')}/cache.sqlite`, openOptions);
    return new CacheClient(db, options.now ?? (() => Date.now()));
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- 发布

  /**
   * 发布（或覆盖）一个产物。
   *
   * 整个流程在单个 BEGIN IMMEDIATE 事务内完成，因此：
   * - 被拒绝（引用撤回发行版 / 单条超过容量）时不会淘汰任何已有条目；
   * - 未确认的发布连同它触发的淘汰在进程被强杀时整体回滚，确认后整体生效；
   * - 容量判断与淘汰对并发进程表现为一次原子跳转。
   *
   * 空间不足时先回收“含已撤回发行版”的条目，再按 last_used_at 从旧到新淘汰
   * 有效条目，够用即停。
   */
  publish(key: string, body: Uint8Array, distros: readonly string[]): PublishResult {
    const norm = this.validateKeyAndDistros(key, distros);
    if (body.length === 0) {
      throw new CacheError('INVALID_ARGUMENT', '产物正文不能为空');
    }
    const sha256 = createHash('sha256').update(body).digest('hex');
    const bodySize = body.length;
    const now = this.now();

    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        // 1. 提交时再确认发行版仍然有效：撤回一旦确认，在跑的构建也无法提交。
        const revoked = this.findRevokedDistros(norm);
        if (revoked.length > 0) {
          throw new CacheError(
            'REVOKED_DISTRO',
            `发布被拒绝：发行版已撤回: ${revoked.join(', ')}`,
          );
        }

        const capacity = this.getCapacity();
        if (bodySize > capacity) {
          throw new CacheError(
            'TOO_LARGE',
            `产物正文 ${bodySize} 字节超过缓存容量上限 ${capacity} 字节`,
          );
        }

        const evictedKeys: string[] = [];
        const reclaimedRevokedKeys: string[] = [];
        const lruEvictedKeys: string[] = [];

        // 2. 同键覆盖：先删旧条目（触发器自动回收它占用的字节数）。
        const oldRow = this.db
          .prepare('SELECT id FROM entries WHERE cache_key = ?')
          .get(key) as { id: number } | undefined;
        if (oldRow) {
          this.deleteEntry(oldRow.id);
          evictedKeys.push(key);
        }

        // 3. 空间不够：先回收含撤回发行版的条目（无需筛查有效条目，走索引连接）。
        if (this.getUsed() + bodySize > capacity) {
          for (const row of this.listTaintedEntries()) {
            if (this.getUsed() + bodySize <= capacity) break;
            this.deleteEntry(row.id);
            evictedKeys.push(row.cache_key);
            reclaimedRevokedKeys.push(row.cache_key);
          }
        }

        // 4. 仍不够：按最近使用时间从旧到新淘汰有效条目，够用就停。
        if (this.getUsed() + bodySize > capacity) {
          for (const row of this.listEvictableEntriesByLru()) {
            if (this.getUsed() + bodySize <= capacity) break;
            this.deleteEntry(row.id);
            evictedKeys.push(row.cache_key);
            lruEvictedKeys.push(row.cache_key);
          }
        }

        // 单条小于容量上限，理论上淘汰到空必然放得下；防御性兜底。
        if (this.getUsed() + bodySize > capacity) {
          throw new CacheError('TOO_LARGE', '回收与淘汰后仍无足够空间（内部错误）');
        }

        // 5. 写入新条目及其发行版关联。
        const insert = this.db.prepare(
          'INSERT INTO entries (cache_key, body, body_size, body_sha256, published_at, last_used_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?)',
        );
        const result = insert.run(key, body, bodySize, sha256, now, now);
        const entryId = Number(result.lastInsertRowid);
        const link = this.db.prepare(
          'INSERT INTO entry_distros (entry_id, distro) VALUES (?, ?)',
        );
        for (const distro of norm) link.run(entryId, distro);

        this.db.exec('COMMIT');
        return {
          key,
          distros: norm,
          bodySize,
          sha256,
          evictedKeys,
          reclaimedRevokedKeys,
          lruEvictedKeys,
        };
      } catch (err) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      throw wrapError(err);
    }
  }

  // ---------------------------------------------------------------- 读取

  /**
   * 按键读取。只返回完整且通过 SHA-256 校验的正文；
   * 条目不存在、含已撤回发行版、正文损坏一律按未命中处理。
   * 命中会刷新 last_used_at（算一次使用）。
   */
  get(key: string): ReadResult {
    if (typeof key !== 'string' || key.length === 0) {
      throw new CacheError('INVALID_ARGUMENT', 'key 必须是非空字符串');
    }
    try {
      // 写事务：命中时要原子刷新 last_used_at，保证使用顺序对其他进程可见。
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const row = this.db
          .prepare('SELECT * FROM entries WHERE cache_key = ?')
          .get(key) as EntryRow | undefined;

        if (!row) {
          this.db.exec('COMMIT');
          return { hit: false, key, reason: 'not_found' };
        }

        if (this.isTainted(row.id)) {
          this.db.exec('COMMIT');
          return { hit: false, key, reason: 'revoked' };
        }

        const actual = createHash('sha256').update(row.body).digest('hex');
        if (actual !== row.body_sha256 || row.body.length !== row.body_size) {
          // 损坏即未命中：删除损坏条目，释放它仍占据的容量。
          this.deleteEntry(row.id);
          this.db.exec('COMMIT');
          return { hit: false, key, reason: 'corrupted' };
        }

        const lastUsedAt = this.now();
        this.db.prepare('UPDATE entries SET last_used_at = ? WHERE id = ?').run(
          lastUsedAt,
          row.id,
        );
        const distros = this.listDistros(row.id);
        this.db.exec('COMMIT');

        return {
          hit: true,
          key: row.cache_key,
          distros,
          bodySize: row.body_size,
          sha256: row.body_sha256,
          publishedAt: row.published_at,
          lastUsedAt,
          body: Buffer.from(row.body),
        };
      } catch (err) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      throw wrapError(err);
    }
  }

  // ---------------------------------------------------------------- 撤回

  /**
   * 确认撤回一个工具链发行版。
   *
   * 只往 revoked_distros 插一行：O(1)，不需要逐个查看受影响产物。
   * 撤回之后：
   * - 新读取命中含该发行版的条目时直接按未命中处理；
   * - 新发布在提交事务时检查撤回集合，在跑的构建也无法提交这类产物；
   * - 条目仍占容量，直到下一次发布空间不足时按索引批量回收，
   *   找待回收条目同样不需要筛查有效条目。
   *
   * @returns 是否为本次新撤回（false 表示此前已撤回）
   */
  revoke(distro: string): boolean {
    if (typeof distro !== 'string' || distro.length === 0) {
      throw new CacheError('INVALID_ARGUMENT', 'distro 必须是非空字符串');
    }
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const already = this.db
          .prepare('SELECT 1 FROM revoked_distros WHERE distro = ?')
          .get(distro);
        if (already) {
          this.db.exec('COMMIT');
          return false;
        }
        this.db
          .prepare('INSERT INTO revoked_distros (distro, revoked_at) VALUES (?, ?)')
          .run(distro, this.now());
        this.db.exec('COMMIT');
        return true;
      } catch (err) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      throw wrapError(err);
    }
  }

  /** 解除撤回（运维操作）。返回是否实际解除。 */
  unrevoke(distro: string): boolean {
    if (typeof distro !== 'string' || distro.length === 0) {
      throw new CacheError('INVALID_ARGUMENT', 'distro 必须是非空字符串');
    }
    try {
      const result = this.db.prepare('DELETE FROM revoked_distros WHERE distro = ?').run(distro);
      return Number(result.changes) > 0;
    } catch (err) {
      throw wrapError(err);
    }
  }

  /** 立即回收所有含已撤回发行版的条目（可选的维护动作；发布时也会自动回收）。 */
  reclaimRevoked(): string[] {
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const keys: string[] = [];
        for (const row of this.listTaintedEntries()) {
          this.deleteEntry(row.id);
          keys.push(row.cache_key);
        }
        this.db.exec('COMMIT');
        return keys;
      } catch (err) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      throw wrapError(err);
    }
  }

  // ---------------------------------------------------------------- 运维

  stats(): CacheStats {
    try {
      const meta = this.db
        .prepare('SELECT capacity_bytes, used_bytes FROM meta WHERE id = 1')
        .get() as { capacity_bytes: number; used_bytes: number };
      const entryCount = Number(
        (this.db.prepare('SELECT COUNT(*) AS n FROM entries').get() as { n: number }).n,
      );
      const revokedRows = this.db
        .prepare('SELECT distro FROM revoked_distros ORDER BY distro')
        .all() as { distro: string }[];
      const revokedEntryCount = Number(
        (
          this.db
            .prepare(
              'SELECT COUNT(DISTINCT e.id) AS n FROM entries e ' +
                'JOIN entry_distros ed ON ed.entry_id = e.id ' +
                'JOIN revoked_distros rd ON rd.distro = ed.distro',
            )
            .get() as { n: number }
        ).n,
      );
      return {
        capacityBytes: meta.capacity_bytes,
        usedBytes: meta.used_bytes,
        entryCount,
        revokedEntryCount,
        revokedDistros: revokedRows.map((r) => r.distro),
      };
    } catch (err) {
      throw wrapError(err);
    }
  }

  /** 修改容量上限。不立即淘汰，下一次发布按常规回收/LRU 流程处理。 */
  resize(capacityBytes: number): void {
    if (!Number.isSafeInteger(capacityBytes) || capacityBytes <= 0) {
      throw new CacheError('INVALID_ARGUMENT', '容量必须是正整数（字节）');
    }
    try {
      setCapacity(this.db, capacityBytes);
    } catch (err) {
      throw wrapError(err);
    }
  }

  // ---------------------------------------------------------------- 内部辅助

  private validateKeyAndDistros(key: string, distros: readonly string[]): string[] {
    if (typeof key !== 'string' || key.length === 0) {
      throw new CacheError('INVALID_ARGUMENT', 'key 必须是非空字符串');
    }
    if (!Array.isArray(distros) || distros.length === 0) {
      throw new CacheError('INVALID_ARGUMENT', 'distros 必须是非空字符串数组（至少一个发行版标识）');
    }
    const norm: string[] = [];
    const seen = new Set<string>();
    for (const d of distros) {
      if (typeof d !== 'string' || d.length === 0) {
        throw new CacheError('INVALID_ARGUMENT', '发行版标识必须是非空字符串');
      }
      if (!seen.has(d)) {
        seen.add(d);
        norm.push(d);
      }
    }
    return norm;
  }

  private getCapacity(): number {
    return (this.db.prepare('SELECT capacity_bytes AS v FROM meta WHERE id = 1').get() as { v: number }).v;
  }

  private getUsed(): number {
    return (this.db.prepare('SELECT used_bytes AS v FROM meta WHERE id = 1').get() as { v: number }).v;
  }

  /** 给定发行版集合中哪些已被撤回（必须在写事务内调用）。 */
  private findRevokedDistros(distros: readonly string[]): string[] {
    const placeholders = distros.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT distro FROM revoked_distros WHERE distro IN (${placeholders}) ORDER BY distro`,
      )
      .all(...distros) as { distro: string }[];
    return rows.map((r) => r.distro);
  }

  private listDistros(entryId: number): string[] {
    const rows = this.db
      .prepare('SELECT distro FROM entry_distros WHERE entry_id = ? ORDER BY distro')
      .all(entryId) as { distro: string }[];
    return rows.map((r) => r.distro);
  }

  /** 条目是否引用了任一已撤回发行版。 */
  private isTainted(entryId: number): boolean {
    const row = this.db
      .prepare(
        'SELECT 1 FROM entry_distros ed JOIN revoked_distros rd ON rd.distro = ed.distro ' +
          'WHERE ed.entry_id = ? LIMIT 1',
      )
      .get(entryId);
    return row !== undefined;
  }

  /**
   * 所有含已撤回发行版的条目。
   * 走 idx_entry_distros_distro 索引连接，撤回条目按条目去重，
   * 不需要遍历或筛查有效条目。
   */
  private listTaintedEntries(): { id: number; cache_key: string }[] {
    return this.db
      .prepare(
        'SELECT e.id, e.cache_key FROM entries e WHERE EXISTS (' +
          'SELECT 1 FROM entry_distros ed JOIN revoked_distros rd ON rd.distro = ed.distro ' +
          'WHERE ed.entry_id = e.id)',
      )
      .all() as { id: number; cache_key: string }[];
  }

  /** 未被撤回污染的有效条目，按最近使用时间从旧到新排列（LRU 淘汰顺序）。 */
  private listEvictableEntriesByLru(): { id: number; cache_key: string }[] {
    return this.db
      .prepare(
        'SELECT e.id, e.cache_key FROM entries e WHERE NOT EXISTS (' +
          'SELECT 1 FROM entry_distros ed JOIN revoked_distros rd ON rd.distro = ed.distro ' +
          'WHERE ed.entry_id = e.id) ORDER BY e.last_used_at ASC, e.id ASC',
      )
      .all() as { id: number; cache_key: string }[];
  }

  /** 删条目；外键级联删 entry_distros，触发器扣减 used_bytes。 */
  private deleteEntry(entryId: number): void {
    this.db.prepare('DELETE FROM entries WHERE id = ?').run(entryId);
  }
}

export { CacheError, isBusyError };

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

/**
 * 读取未命中。reason 说明原因：
 * - not_found：键不存在；
 * - revoked：条目所依赖的发行版在它发布之后发生过维护事件（撤回，或撤回后重新启用），
 *   即条目无法证明由当前有效发行版构建，按失效处理；
 * - corrupted：条目存在但正文损坏（已按损坏清理）。
 */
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
  /** 其中因依赖的发行版已过维护代次（撤回/重新启用）而被回收的失效条目键。 */
  reclaimedRevokedKeys: string[];
  /** 其中因容量不足按 LRU 淘汰的有效条目键。 */
  lruEvictedKeys: string[];
}

export interface CacheStats {
  capacityBytes: number;
  usedBytes: number;
  entryCount: number;
  /** 依赖发行版已过维护代次、尚占容量等待回收的失效条目数。 */
  staleEntryCount: number;
  /** 当前处于撤回状态（最新维护事件为撤回）的发行版清单。 */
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
 *
 * 撤回 / 重新启用的代次（generation）语义：
 * - 撤回与重新启用都只向 revoked_distros 追加一行事件，发行版每经历一次维护动作，
 *   代次 revoked_seq 加 1；事件流水只增不删，跨进程重开后继续生效。
 * - 发布时把每个依赖发行版“当时的最新代次”盖在 entry_distros.revoke_seq 上。
 * - 条目失效条件：任一依赖的盖章代次 < 该发行版当前最新代次。也就是说，只有能
 *   证明在本次（重新）启用之后开工的构建才能用该发行版发布，包括覆盖原键；
 *   撤回期间的旧构建、以及重新启用前留存的产物一律保持失效。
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
   * 只检查该构建实际声明依赖的发行版：任一依赖当前处于撤回状态即拒绝发布，
   * 拒绝发生在任何删除之前，不会触发淘汰。整个流程在单个 BEGIN IMMEDIATE
   * 事务内完成，因此：
   * - 未确认的发布连同它触发的淘汰在进程被强杀时整体回滚，确认后整体生效；
   * - 容量判断与淘汰对并发进程表现为一次原子跳转。
   *
   * 空间不足时先回收“已过维护代次”的失效条目，再按 last_used_at 从旧到新淘汰
   * 有效条目，够用即停。新条目与每个依赖的关联盖上发布时刻的最新代次，
   * 因此重新启用同名发行版后，只有新构建能发布成功（含覆盖原键）。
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
        // 1. 只校验本次构建实际依赖的发行版：任一当前撤回即拒绝。
        //    撤回一旦确认提交，在跑的构建在本事务内也看不到有效状态。
        const revoked = this.findCurrentlyRevokedDistros(norm);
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

        // 3. 空间不够：先回收已过维护代次的失效条目（走索引连接，不筛查有效条目）。
        if (this.getUsed() + bodySize > capacity) {
          for (const row of this.listStaleEntries()) {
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

        // 5. 写入新条目及其发行版关联，关联盖上发布时刻各发行版的最新代次。
        const insert = this.db.prepare(
          'INSERT INTO entries (cache_key, body, body_size, body_sha256, published_at, last_used_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?)',
        );
        const result = insert.run(key, body, bodySize, sha256, now, now);
        const entryId = Number(result.lastInsertRowid);
        const link = this.db.prepare(
          'INSERT INTO entry_distros (entry_id, distro, revoke_seq) VALUES (?, ?, ?)',
        );
        const generations = this.currentGenerations(norm);
        for (const distro of norm) {
          link.run(entryId, distro, generations.get(distro) ?? 0);
        }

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
   * 按键读取。只返回完整且通过 SHA-256 校验、且全部依赖仍处于发布时代次的正文；
   * 键不存在、依赖已过维护代次（撤回或撤回后重新启用）、正文损坏一律按未命中处理。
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

        if (this.isStale(row.id)) {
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

  // ---------------------------------------------------------------- 撤回 / 重新启用

  /**
   * 确认撤回一个工具链发行版。
   *
   * 只往 revoked_distros 追加一行代次事件：O(1)，不遍历任何产物。撤回之后：
   * - 读取依赖它的条目时，盖章代次落后于最新代次，直接按未命中处理；
   *   重新启用同名发行版也不会让这些旧条目/旧构建恢复有效；
   * - 新发布在事务提交前检查依赖集合，当前撤回中的发行版无法通过校验，
   *   在跑的构建也无法提交这类产物；
   * - 失效条目仍占容量，直到被 reclaimRevoked 显式回收或发布空间不足时
   *   按索引连接批量回收，定位待回收条目不需要筛查有效条目。
   *
   * @returns 是否为本次新撤回（false 表示该发行版当前已处于撤回状态，幂等无操作）
   */
  revoke(distro: string): boolean {
    if (typeof distro !== 'string' || distro.length === 0) {
      throw new CacheError('INVALID_ARGUMENT', 'distro 必须是非空字符串');
    }
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const latest = this.latestEvent(distro);
        if (latest && latest.isRevoke === 1) {
          this.db.exec('COMMIT');
          return false;
        }
        const nextSeq = latest ? latest.gen + 1 : 1;
        this.db
          .prepare(
            'INSERT INTO revoked_distros (distro, revoked_seq, is_revoke, event_at) ' +
              'VALUES (?, ?, 1, ?)',
          )
          .run(distro, nextSeq, this.now());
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

  /**
   * 维护者重新启用同名发行版（解除撤回）。
   *
   * 同样只追加一行代次事件（is_revoke=0），不删除任何撤回历史：
   * - 重新启用后该发行版不再阻止新发布；
   * - 但代次水位线已经前进，重新启用前的旧条目、旧构建依旧失效，
   *   只有本次启用之后发布（盖上新代次）的构建才能读取命中、覆盖原键。
   *
   * @returns 是否实际重新启用（false：发行版未撤回或已处于启用状态，幂等无操作）
   */
  unrevoke(distro: string): boolean {
    if (typeof distro !== 'string' || distro.length === 0) {
      throw new CacheError('INVALID_ARGUMENT', 'distro 必须是非空字符串');
    }
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const latest = this.latestEvent(distro);
        if (!latest || latest.isRevoke === 0) {
          this.db.exec('COMMIT');
          return false;
        }
        this.db
          .prepare(
            'INSERT INTO revoked_distros (distro, revoked_seq, is_revoke, event_at) ' +
              'VALUES (?, ?, 0, ?)',
          )
          .run(distro, latest.gen + 1, this.now());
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

  /**
   * 立即回收所有已过维护代次的失效条目（可选的维护动作；发布空间不足时也会自动回收）。
   * 只删除失效条目，有效条目不受影响，同样不遍历筛查有效条目。
   */
  reclaimRevoked(): string[] {
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const keys: string[] = [];
        for (const row of this.listStaleEntries()) {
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
        .prepare('SELECT distro FROM distro_latest WHERE is_revoke = 1 ORDER BY distro')
        .all() as { distro: string }[];
      const staleEntryCount = Number(
        (
          this.db
            .prepare(
              'SELECT COUNT(*) AS n FROM entries e WHERE EXISTS (' +
                'SELECT 1 FROM entry_distros ed JOIN distro_latest dl ON dl.distro = ed.distro ' +
                'WHERE ed.entry_id = e.id AND ed.revoke_seq < dl.gen)',
            )
            .get() as { n: number }
        ).n,
      );
      return {
        capacityBytes: meta.capacity_bytes,
        usedBytes: meta.used_bytes,
        entryCount,
        staleEntryCount,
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

  /** 给定发行版集合中当前处于撤回状态（最新事件为撤回）的那些（必须在写事务内调用）。 */
  private findCurrentlyRevokedDistros(distros: readonly string[]): string[] {
    const placeholders = distros.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT distro FROM distro_latest WHERE is_revoke = 1 AND distro IN (${placeholders}) ORDER BY distro`,
      )
      .all(...distros) as { distro: string }[];
    return rows.map((r) => r.distro);
  }

  /** 各发行版当前最新维护代次；从未发生过维护事件的发行版代次视为 0。 */
  private currentGenerations(distros: readonly string[]): Map<string, number> {
    const placeholders = distros.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT distro, gen FROM distro_latest WHERE distro IN (${placeholders})`,
      )
      .all(...distros) as { distro: string; gen: number }[];
    const map = new Map<string, number>();
    for (const row of rows) map.set(row.distro, Number(row.gen));
    return map;
  }

  /** 某发行版最新一行维护事件；从未维护过则 undefined。 */
  private latestEvent(distro: string): { gen: number; isRevoke: number } | undefined {
    const row = this.db
      .prepare('SELECT gen, is_revoke AS isRevoke FROM distro_latest WHERE distro = ?')
      .get(distro) as { gen: number; isRevoke: number } | undefined;
    return row ? { gen: Number(row.gen), isRevoke: Number(row.isRevoke) } : undefined;
  }

  private listDistros(entryId: number): string[] {
    const rows = this.db
      .prepare('SELECT distro FROM entry_distros WHERE entry_id = ? ORDER BY distro')
      .all(entryId) as { distro: string }[];
    return rows.map((r) => r.distro);
  }

  /**
   * 条目是否已失效：任一依赖的盖章代次落后于该发行版的最新代次。
   * 撤回后重新启用会继续推高代次，因此旧条目和旧构建在启用后依旧失效。
   */
  private isStale(entryId: number): boolean {
    const row = this.db
      .prepare(
        'SELECT 1 FROM entry_distros ed JOIN distro_latest dl ON dl.distro = ed.distro ' +
          'WHERE ed.entry_id = ? AND ed.revoke_seq < dl.gen LIMIT 1',
      )
      .get(entryId);
    return row !== undefined;
  }

  /**
   * 所有已过维护代次的失效条目。
   * 走 idx_entry_distros_distro 索引连接 distro_latest，按条目去重，
   * 不需要遍历或筛查有效条目。
   */
  private listStaleEntries(): { id: number; cache_key: string }[] {
    return this.db
      .prepare(
        'SELECT DISTINCT e.id, e.cache_key FROM entries e WHERE EXISTS (' +
          'SELECT 1 FROM entry_distros ed JOIN distro_latest dl ON dl.distro = ed.distro ' +
          'WHERE ed.entry_id = e.id AND ed.revoke_seq < dl.gen)',
      )
      .all() as { id: number; cache_key: string }[];
  }

  /** 未失效的有效条目，按最近使用时间从旧到新排列（LRU 淘汰顺序）。 */
  private listEvictableEntriesByLru(): { id: number; cache_key: string }[] {
    return this.db
      .prepare(
        'SELECT e.id, e.cache_key FROM entries e WHERE NOT EXISTS (' +
          'SELECT 1 FROM entry_distros ed JOIN distro_latest dl ON dl.distro = ed.distro ' +
          'WHERE ed.entry_id = e.id AND ed.revoke_seq < dl.gen) ORDER BY e.last_used_at ASC, e.id ASC',
      )
      .all() as { id: number; cache_key: string }[];
  }

  /** 删条目；外键级联删 entry_distros，触发器扣减 used_bytes。 */
  private deleteEntry(entryId: number): void {
    this.db.prepare('DELETE FROM entries WHERE id = ?').run(entryId);
  }
}

export { CacheError, isBusyError };

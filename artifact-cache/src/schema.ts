import type { DatabaseSync } from 'node:sqlite';

/**
 * 数据库结构（schema_version = 1）
 *
 * entries           每个缓存条目一行，正文以 BLOB 内联存储。
 *                   撤回条目与有效条目同表，通过 entry_distros 与
 *                   revoked_distros 的连接即可判定是否“已污染”，无需状态枚举。
 * entry_distros     条目 ↔ 构建时用到的工具链发行版标识（多对多）。
 *                   撤回发行版时无需遍历产物：找待回收条目直接走该表的索引。
 * revoked_distros   已确认撤回的发行版。只增不删（重新发布有效产物不会解除撤回，
 *                   维护者需要显式 unrevoke）。
 * meta              单行表，维护容量上限与当前已用字节数，由触发器自动记账，
 *                   因此容量判断和重开缓存都不需要遍历条目或校验正文。
 */
export const SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version  INTEGER NOT NULL,
  capacity_bytes  INTEGER NOT NULL CHECK (capacity_bytes > 0),
  used_bytes      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS entries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  cache_key     TEXT NOT NULL UNIQUE,
  body          BLOB NOT NULL,
  body_size     INTEGER NOT NULL CHECK (body_size > 0),
  body_sha256   TEXT NOT NULL,
  published_at  INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS entry_distros (
  entry_id  INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  distro    TEXT NOT NULL,
  PRIMARY KEY (entry_id, distro)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_entry_distros_distro
  ON entry_distros(distro, entry_id);

CREATE TABLE IF NOT EXISTS revoked_distros (
  distro       TEXT PRIMARY KEY,
  revoked_at   INTEGER NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS trg_entries_ai AFTER INSERT ON entries
BEGIN
  UPDATE meta SET used_bytes = used_bytes + NEW.body_size WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_entries_ad AFTER DELETE ON entries
BEGIN
  UPDATE meta SET used_bytes = used_bytes - OLD.body_size WHERE id = 1;
END;
`;

export interface MetaInfo {
  schemaVersion: number;
  capacityBytes: number;
  usedBytes: number;
}

/** 打开/初始化数据库结构，返回当前 meta 信息。capacity 仅在首次建库时生效。 */
export function initSchema(db: DatabaseSync, capacityBytes: number): MetaInfo {
  db.exec(SCHEMA_SQL);
  const existing = db
    .prepare('SELECT schema_version, capacity_bytes, used_bytes FROM meta WHERE id = 1')
    .get() as { schema_version: number; capacity_bytes: number; used_bytes: number } | undefined;

  if (existing) {
    if (existing.schema_version !== SCHEMA_VERSION) {
      throw new Error(
        `不支持的缓存 schema 版本 ${existing.schema_version}，本程序支持版本 ${SCHEMA_VERSION}`,
      );
    }
    return {
      schemaVersion: existing.schema_version,
      capacityBytes: existing.capacity_bytes,
      usedBytes: existing.used_bytes,
    };
  }

  db.prepare('INSERT INTO meta (id, schema_version, capacity_bytes, used_bytes) VALUES (1, ?, ?, 0)').run(
    SCHEMA_VERSION,
    capacityBytes,
  );
  return { schemaVersion: SCHEMA_VERSION, capacityBytes, usedBytes: 0 };
}

/** 修改容量上限（运维用途，不立即淘汰；下一次发布时按常规流程回收/淘汰）。 */
export function setCapacity(db: DatabaseSync, capacityBytes: number): void {
  db.prepare('UPDATE meta SET capacity_bytes = ? WHERE id = 1').run(capacityBytes);
}

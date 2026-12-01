import type { DatabaseSync } from 'node:sqlite';

/**
 * 数据库结构（schema_version = 2）
 *
 * entries           每个缓存条目一行，正文以 BLOB 内联存储。
 * entry_distros     条目 ↔ 构建时用到的工具链发行版标识（多对多）。
 *                   revoke_seq 记录发布那一刻该发行版所处的“维护代次”：
 *                   条目是否失效由该代次与发行版最新事件代次的比较得出，
 *                   撤回/启用都不需要遍历产物，找失效条目直接走索引连接。
 * revoked_distros   撤回/重新启用事件流水（只增不删）。每个发行版每次维护动作一行，
 *                   revoked_seq 为该发行版内单调递增的代次（从 1 开始），
 *                   is_revoke=1 表示撤回、is_revoke=0 表示维护者重新启用同名发行版。
 *                   最新事件为撤回的发行版才处于“已撤回”状态；
 *                   重新启用不会删除历史，旧代次发布的条目依旧失效。
 * distro_latest     每个发行版最新一行事件的视图：is_revoke=1 即当前撤回，
 *                   gen 即最新代次（失效判定的水位线）。
 * meta              单行表，维护容量上限与当前已用字节数，由触发器自动记账，
 *                   因此容量判断和重开缓存都不需要遍历条目或校验正文。
 */
export const SCHEMA_VERSION = 2;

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
  entry_id    INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  distro      TEXT NOT NULL,
  revoke_seq  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entry_id, distro)
) STRICT;

-- distro 等值 + revoke_seq 区间比较的覆盖索引：失效连接与按发行版定位条目都走它。
CREATE INDEX IF NOT EXISTS idx_entry_distros_distro
  ON entry_distros(distro, revoke_seq, entry_id);

CREATE TABLE IF NOT EXISTS revoked_distros (
  distro       TEXT NOT NULL,
  revoked_seq  INTEGER NOT NULL,
  is_revoke    INTEGER NOT NULL CHECK (is_revoke IN (0, 1)),
  event_at     INTEGER NOT NULL,
  PRIMARY KEY (distro, revoked_seq)
) STRICT;

-- 每个发行版的最新事件：is_revoke=1 即当前处于撤回状态；gen 为最新维护代次。
CREATE VIEW IF NOT EXISTS distro_latest AS
SELECT e.distro AS distro, e.revoked_seq AS gen, e.is_revoke AS is_revoke
FROM revoked_distros e
JOIN (
  SELECT distro, MAX(revoked_seq) AS max_seq
  FROM revoked_distros
  GROUP BY distro
) m ON m.distro = e.distro AND m.max_seq = e.revoked_seq;

CREATE TRIGGER IF NOT EXISTS trg_entries_ai AFTER INSERT ON entries
BEGIN
  UPDATE meta SET used_bytes = used_bytes + NEW.body_size WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_entries_ad AFTER DELETE ON entries
BEGIN
  UPDATE meta SET used_bytes = used_bytes - OLD.body_size WHERE id = 1;
END;
`;

/**
 * schema v1 -> v2 迁移。
 *
 * v1 的 revoked_distros 只保存“当前撤回中”的发行版（一行一个），迁移为
 * 代次 1 的撤回事件；v1 的 entry_distros 没有代次列，补 0 —— 相对于代次 1
 * 天然失效，于是存量撤回记录升级后继续生效，旧条目仍不可读、不可作为有效依赖。
 * 重新启用（代次 2）只可能发生在迁移之后，语义与新库完全一致。
 */
const MIGRATE_V1_SQL = `
ALTER TABLE entry_distros ADD COLUMN revoke_seq INTEGER NOT NULL DEFAULT 0;

DROP INDEX IF EXISTS idx_entry_distros_distro;
CREATE INDEX IF NOT EXISTS idx_entry_distros_distro
  ON entry_distros(distro, revoke_seq, entry_id);

ALTER TABLE revoked_distros RENAME TO revoked_distros_v1;

CREATE TABLE revoked_distros (
  distro       TEXT NOT NULL,
  revoked_seq  INTEGER NOT NULL,
  is_revoke    INTEGER NOT NULL CHECK (is_revoke IN (0, 1)),
  event_at     INTEGER NOT NULL,
  PRIMARY KEY (distro, revoked_seq)
) STRICT;

INSERT INTO revoked_distros (distro, revoked_seq, is_revoke, event_at)
SELECT distro, 1, 1, revoked_at FROM revoked_distros_v1;

DROP TABLE revoked_distros_v1;

CREATE VIEW IF NOT EXISTS distro_latest AS
SELECT e.distro AS distro, e.revoked_seq AS gen, e.is_revoke AS is_revoke
FROM revoked_distros e
JOIN (
  SELECT distro, MAX(revoked_seq) AS max_seq
  FROM revoked_distros
  GROUP BY distro
) m ON m.distro = e.distro AND m.max_seq = e.revoked_seq;

UPDATE meta SET schema_version = 2 WHERE id = 1;
`;

export interface MetaInfo {
  schemaVersion: number;
  capacityBytes: number;
  usedBytes: number;
}

function readMeta(db: DatabaseSync): MetaInfo | undefined {
  const hasMeta = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  if (!hasMeta) return undefined;
  const row = db
    .prepare('SELECT schema_version, capacity_bytes, used_bytes FROM meta WHERE id = 1')
    .get() as { schema_version: number; capacity_bytes: number; used_bytes: number } | undefined;
  if (!row) return undefined;
  return {
    schemaVersion: row.schema_version,
    capacityBytes: row.capacity_bytes,
    usedBytes: row.used_bytes,
  };
}

/** 打开/初始化数据库结构，返回当前 meta 信息。capacity 仅在首次建库时生效。 */
export function initSchema(db: DatabaseSync, capacityBytes: number): MetaInfo {
  const existing = readMeta(db);

  if (existing) {
    if (existing.schemaVersion === SCHEMA_VERSION) {
      // 重开：幂等补齐对象（IF NOT EXISTS），不遍历任何条目。
      db.exec(SCHEMA_SQL);
      return existing;
    }
    if (existing.schemaVersion === 1) {
      db.exec(MIGRATE_V1_SQL);
      return {
        schemaVersion: SCHEMA_VERSION,
        capacityBytes: existing.capacityBytes,
        usedBytes: existing.usedBytes,
      };
    }
    throw new Error(
      `不支持的缓存 schema 版本 ${existing.schemaVersion}，本程序支持版本 ${SCHEMA_VERSION}`,
    );
  }

  db.exec(SCHEMA_SQL);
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

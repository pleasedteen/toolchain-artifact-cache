/**
 * 独立进程：模拟“发布进行到一半被强制结束”。
 *
 * 用法:
 *   node crash-worker.js <cacheDir> <mode> <key> <fixturePath> <distro> <readyFile> [evictKey] [doneFile]
 *
 * mode=kill   打开写事务 -> （可选）删除 evictKey 模拟淘汰 -> 插入新条目 ->
 *             写 readyFile -> 保持事务不提交并休眠，等待父进程 SIGKILL。
 * mode=commit 同样的事务正常 COMMIT，完成后写 doneFile，作为对照组。
 *
 * 直接操作底层 SQLite，以便精确停在 COMMIT 之前；走的是与 CacheClient 相同的
 * 表结构和触发器。
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [cacheDir, mode, key, fixturePath, distro, readyFile, evictKey, doneFile] =
  process.argv.slice(2);
if (!cacheDir || !mode || !key || !fixturePath || !distro || !readyFile) {
  process.stderr.write('参数不足\n');
  process.exit(2);
}

const db = new DatabaseSync(`${cacheDir.replace(/\/+$/, '')}/cache.sqlite`, { timeout: 30_000 });
db.exec('PRAGMA journal_mode=WAL');
db.exec('PRAGMA foreign_keys=ON');

const body = readFileSync(fixturePath);
const sha256 = createHash('sha256').update(body).digest('hex');
const now = Date.now();

db.exec('BEGIN IMMEDIATE');
try {
  if (evictKey) {
    const old = db.prepare('SELECT id FROM entries WHERE cache_key = ?').get(evictKey) as
      | { id: number }
      | undefined;
    if (old) db.prepare('DELETE FROM entries WHERE id = ?').run(old.id);
  }
  const result = db
    .prepare(
      'INSERT INTO entries (cache_key, body, body_size, body_sha256, published_at, last_used_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(key, body, body.length, sha256, now, now);
  db.prepare('INSERT INTO entry_distros (entry_id, distro) VALUES (?, ?)').run(
    Number(result.lastInsertRowid),
    distro,
  );

  writeFileSync(readyFile, 'pre-commit');

  if (mode === 'commit') {
    db.exec('COMMIT');
    if (doneFile) writeFileSync(doneFile, 'committed');
    db.close();
    process.stdout.write('committed\n');
  } else {
    // 不提交、不关闭，保持事务打开，直到被 SIGKILL。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
    process.exit(0);
  }
} catch (err) {
  if (db.isTransaction) db.exec('ROLLBACK');
  process.stderr.write(`${(err as Error).message}\n`);
  process.exit(1);
}

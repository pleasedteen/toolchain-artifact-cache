/**
 * 独立进程：持有写锁一段时间，用于验证跨进程串行化。
 * 用法: node lock-holder-worker.js <dbFile> <readyFile> <releaseFile>
 * 拿到 BEGIN IMMEDIATE 写锁后写 readyFile，看到 releaseFile 出现后 COMMIT。
 */
import { existsSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [dbFile, readyFile, releaseFile, token] = process.argv.slice(2);
if (!dbFile || !readyFile || !releaseFile) {
  process.stderr.write('参数不足\n');
  process.exit(2);
}

const db = new DatabaseSync(dbFile, { timeout: 30_000 });
db.exec('PRAGMA journal_mode=WAL');
db.exec('CREATE TABLE IF NOT EXISTS lock_marker (token TEXT)');
db.exec('BEGIN IMMEDIATE');
db.prepare('INSERT INTO lock_marker (token) VALUES (?)').run(token ?? 'holder');
writeFileSync(readyFile, 'ready');

const deadline = Date.now() + 20_000;
while (!existsSync(releaseFile) && Date.now() < deadline) {
  // 同步轮询，保持事务和写锁不释放
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}
if (!existsSync(releaseFile)) {
  db.exec('ROLLBACK');
  process.stderr.write('等待释放超时\n');
  process.exit(1);
}
db.exec('COMMIT');
db.close();
process.stdout.write('released-and-committed\n');

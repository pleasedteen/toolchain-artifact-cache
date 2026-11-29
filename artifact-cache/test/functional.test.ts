/**
 * 本地功能测试：读写与覆盖、完整性、撤回语义、容量/LRU/回收顺序。
 * 全部使用独立临时目录，互不干扰。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CacheClient, CacheError } from '../src/cache.js';
import {
  fixture,
  makeTempDir,
  removeTempDir,
  openRawDb,
  rawMeta,
  rawEntryCount,
} from './helpers.js';

let tempDir: string;

before(() => {
  tempDir = makeTempDir();
});
after(() => {
  removeTempDir(tempDir);
});

/** 断言 meta 记账与条目正文实际字节一致（不依赖缓存客户端内部状态）。 */
function assertAccounting(cacheDir: string, client: CacheClient): void {
  const stats = client.stats();
  const raw = openRawDb(cacheDir);
  try {
    const meta = rawMeta(raw);
    assert.equal(meta.used_bytes, stats.usedBytes);
    assert.equal(rawEntryCount(raw), stats.entryCount);
    const actual = (
      raw.prepare('SELECT COALESCE(SUM(body_size), 0) AS s FROM entries').get() as { s: number }
    ).s;
    assert.equal(meta.used_bytes, actual);
    assert.ok(meta.used_bytes <= meta.capacity_bytes);
  } finally {
    raw.close();
  }
}

describe('基本读写 / 覆盖 / 完整性', () => {
  it('发布后读取命中，正文字节与哈希一致', () => {
    const dir = `${tempDir}/basic`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    const body = readFileSync(fixture('payload-a.bin'));
    const pub = client.publish('k1', body, ['gcc-13.2.0', 'ld-2.41']);
    assert.equal(pub.bodySize, body.length);
    assert.equal(pub.sha256, createHash('sha256').update(body).digest('hex'));
    assert.deepEqual(pub.evictedKeys, []);

    const got = client.get('k1');
    assert.equal(got.hit, true);
    if (got.hit) {
      assert.ok(got.body.equals(body));
      assert.deepEqual(got.distros, ['gcc-13.2.0', 'ld-2.41']);
      assert.equal(got.bodySize, body.length);
    }
    assertAccounting(dir, client);
    client.close();
  });

  it('同键发布覆盖旧条目，旧正文不可再读且容量只计新条目', () => {
    const dir = `${tempDir}/overwrite`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('k', readFileSync(fixture('payload-a.bin')), ['gcc-13']);
    const second = client.publish('k', readFileSync(fixture('payload-b.bin')), ['gcc-14']);
    assert.deepEqual(second.evictedKeys, ['k']);

    const got = client.get('k');
    assert.equal(got.hit, true);
    if (got.hit) {
      assert.equal(got.body.length, 2048);
      assert.deepEqual(got.distros, ['gcc-14']);
    }
    assertAccounting(dir, client);
    client.close();
  });

  it('不存在的键按未命中处理', () => {
    const dir = `${tempDir}/miss`;
    const client = CacheClient.open(dir);
    const got = client.get('nope');
    assert.equal(got.hit, false);
    if (!got.hit) assert.equal(got.reason, 'not_found');
    client.close();
  });

  it('拒绝空正文、空键、空发行版列表', () => {
    const dir = `${tempDir}/invalid`;
    const client = CacheClient.open(dir);
    assert.throws(() => client.publish('k', Buffer.alloc(0), ['d']), (err: unknown) =>
      err instanceof CacheError ? err.reason === 'INVALID_ARGUMENT' : false,
    );
    assert.throws(() => client.publish('', Buffer.from('x'), ['d']));
    assert.throws(() => client.publish('k', Buffer.from('x'), []));
    client.close();
  });
});

describe('正文损坏按未命中处理并清理', () => {
  it('直接篡改 BLOB 后读取报 corrupted，条目被删除且容量释放', () => {
    const dir = `${tempDir}/corrupt`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('k', readFileSync(fixture('payload-a.bin')), ['gcc-13']);
    const before = client.stats();

    // 绕过缓存 API 直接破坏底层字节，模拟磁盘损坏/位翻转。
    const raw = new DatabaseSync(`${dir}/cache.sqlite`);
    raw.exec('PRAGMA journal_mode=WAL');
    raw.prepare("UPDATE entries SET body = ? WHERE cache_key = 'k'").run(
      Buffer.from('totally-different-bytes'),
    );
    raw.close();

    const got = client.get('k');
    assert.equal(got.hit, false);
    if (!got.hit) assert.equal(got.reason, 'corrupted');

    const after = client.stats();
    assert.equal(after.entryCount, before.entryCount - 1);
    assert.equal(after.usedBytes, before.usedBytes - before.usedBytes);
    assert.equal(after.usedBytes, 0);
    assertAccounting(dir, client);
    client.close();
  });

  it('用正确正文重建同键后重新命中', () => {
    const dir = `${tempDir}/corrupt-rebuild`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('k', readFileSync(fixture('payload-a.bin')), ['gcc-13']);
    const raw = new DatabaseSync(`${dir}/cache.sqlite`);
    raw.exec('PRAGMA journal_mode=WAL');
    raw.prepare("UPDATE entries SET body = ? WHERE cache_key = 'k'").run(Buffer.from('bad'));
    raw.close();

    assert.equal(client.get('k').hit, false);
    client.publish('k', readFileSync(fixture('payload-a.bin')), ['gcc-13']);
    const got = client.get('k');
    assert.equal(got.hit, true);
    if (got.hit) assert.ok(got.body.equals(readFileSync(fixture('payload-a.bin'))));
    client.close();
  });
});

describe('发行版撤回', () => {
  it('撤回后读取含该发行版的条目按未命中；无关节目仍可命中', () => {
    const dir = `${tempDir}/revoke-read`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('bad', readFileSync(fixture('payload-a.bin')), ['gcc-12']);
    client.publish('good', readFileSync(fixture('payload-b.bin')), ['gcc-14']);

    assert.equal(client.revoke('gcc-12'), true);
    const bad = client.get('bad');
    assert.equal(bad.hit, false);
    if (!bad.hit) assert.equal(bad.reason, 'revoked');
    const good = client.get('good');
    assert.equal(good.hit, true);

    // 撤回条目尚未清理，仍占容量并计入统计。
    const stats = client.stats();
    assert.equal(stats.revokedEntryCount, 1);
    assert.ok(stats.usedBytes >= 1024 + 2048);
    assert.deepEqual(stats.revokedDistros, ['gcc-12']);
    assertAccounting(dir, client);
    client.close();
  });

  it('撤回确认后新发布被拒绝，且不会淘汰任何已有条目', () => {
    const dir = `${tempDir}/revoke-publish`;
    const client = CacheClient.open(dir, { capacityBytes: 4096 });
    client.publish('keep1', readFileSync(fixture('payload-a.bin')), ['gcc-14']);
    client.publish('keep2', readFileSync(fixture('payload-b.bin')), ['clang-18']);
    client.revoke('gcc-12');
    const before = client.stats();

    assert.throws(
      () => client.publish('rejected', readFileSync(fixture('payload-c.bin')), ['gcc-12']),
      (err: unknown) => err instanceof CacheError && err.reason === 'REVOKED_DISTRO',
    );
    const after = client.stats();
    assert.deepEqual(after, before);
    assert.equal(client.get('keep1').hit, true);
    assert.equal(client.get('keep2').hit, true);
    client.close();
  });

  it('用有效发行版重建后可以发布回原键', () => {
    const dir = `${tempDir}/revoke-rebuild`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('k', readFileSync(fixture('payload-a.bin')), ['gcc-12']);
    client.revoke('gcc-12');
    assert.equal(client.get('k').hit, false);

    client.publish('k', readFileSync(fixture('payload-a.bin')), ['gcc-14']);
    const got = client.get('k');
    assert.equal(got.hit, true);
    if (got.hit) assert.deepEqual(got.distros, ['gcc-14']);
    assertAccounting(dir, client);
    client.close();
  });

  it('重复撤回返回 false；unrevoke 后关联条目恢复可读（条目未被回收时）', () => {
    const dir = `${tempDir}/revoke-unrevoke`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('k', readFileSync(fixture('payload-a.bin')), ['gcc-12']);
    assert.equal(client.revoke('gcc-12'), true);
    assert.equal(client.revoke('gcc-12'), false);
    assert.equal(client.get('k').hit, false);
    assert.equal(client.unrevoke('gcc-12'), true);
    assert.equal(client.get('k').hit, true);
    assert.equal(client.unrevoke('gcc-12'), false);
    client.close();
  });

  it('reclaimRevoked 只回收污染条目，有效条目不受影响', () => {
    const dir = `${tempDir}/revoke-reclaim`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('bad1', readFileSync(fixture('payload-a.bin')), ['gcc-12']);
    client.publish('bad2', readFileSync(fixture('payload-b.bin')), ['gcc-12', 'gcc-11']);
    client.publish('good', readFileSync(fixture('payload-c.bin')), ['gcc-14']);
    client.revoke('gcc-11'); // 只污染 bad2
    const keys = client.reclaimRevoked().sort();
    assert.deepEqual(keys, ['bad2']);
    assert.equal(client.get('bad1').hit, true);
    assert.equal(client.get('bad2').hit, false);
    assert.equal(client.get('good').hit, true);
    assertAccounting(dir, client);
    client.close();
  });
});

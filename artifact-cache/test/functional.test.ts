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

    // 失效条目尚未清理，仍占容量并计入统计。
    const stats = client.stats();
    assert.equal(stats.staleEntryCount, 1);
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

  it('重复撤回返回 false；撤回是幂等的，不会重复推进代次', () => {
    const dir = `${tempDir}/revoke-idempotent`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('k', readFileSync(fixture('payload-a.bin')), ['gcc-12']);
    assert.equal(client.revoke('gcc-12'), true);
    assert.equal(client.revoke('gcc-12'), false);
    assert.equal(client.get('k').hit, false);
    assert.deepEqual(client.stats().revokedDistros, ['gcc-12']);
    client.close();
  });

  it('重新启用后旧条目与旧构建依旧失效，只有启用后的新构建可发布（含覆盖原键）', () => {
    const dir = `${tempDir}/reenable-generation`;
    const body = readFileSync(fixture('payload-a.bin'));
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('k', body, ['gcc-12']);
    client.revoke('gcc-12');

    // 撤回确认后：读取未命中、发布被拒且不触发淘汰。
    const revokedRead = client.get('k');
    assert.equal(revokedRead.hit, false);
    if (!revokedRead.hit) assert.equal(revokedRead.reason, 'revoked');
    assert.throws(
      () => client.publish('other', body, ['gcc-12']),
      (err: unknown) => err instanceof CacheError && err.reason === 'REVOKED_DISTRO',
    );
    assert.equal(client.stats().entryCount, 1);

    // 维护者重新启用同名发行版。
    assert.equal(client.unrevoke('gcc-12'), true);
    // 撤回清单清空，但重新启用前留存的产物仍然失效（代次已前进）。
    assert.deepEqual(client.stats().revokedDistros, []);
    assert.equal(client.stats().staleEntryCount, 1);
    const staleRead = client.get('k');
    assert.equal(staleRead.hit, false);
    if (!staleRead.hit) assert.equal(staleRead.reason, 'revoked');

    // 只有本次启用之后开工的构建才能用它发布，并可以覆盖原键。
    const republish = client.publish('k', body, ['gcc-12']);
    assert.deepEqual(republish.evictedKeys, ['k']); // 覆盖的是失效旧条目
    const fresh = client.get('k');
    assert.equal(fresh.hit, true);
    if (fresh.hit) {
      assert.ok(fresh.body.equals(body));
      assert.deepEqual(fresh.distros, ['gcc-12']);
    }
    assert.equal(client.stats().staleEntryCount, 0);
    assertAccounting(dir, client);
    client.close();
  });

  it('重新启用后再次撤回：启用代次发布的新构建也随即失效，再启用后又需要更新的构建', () => {
    const dir = `${tempDir}/revoke-cycle`;
    const body = readFileSync(fixture('payload-a.bin'));
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('k', body, ['gcc-12']); // 代次 0
    client.revoke('gcc-12'); // 代次 1（撤回）
    client.unrevoke('gcc-12'); // 代次 2（启用）
    client.publish('k', body, ['gcc-12']); // 盖章代次 2，有效
    assert.equal(client.get('k').hit, true);

    client.revoke('gcc-12'); // 代次 3（再次撤回）：代次 2 的构建也变失效
    assert.deepEqual(client.stats().revokedDistros, ['gcc-12']);
    const afterSecondRevoke = client.get('k');
    assert.equal(afterSecondRevoke.hit, false);
    if (!afterSecondRevoke.hit) assert.equal(afterSecondRevoke.reason, 'revoked');

    client.unrevoke('gcc-12'); // 代次 4（再次启用）
    assert.deepEqual(client.stats().revokedDistros, []);
    // 旧构建仍失效，必须重新构建。
    assert.equal(client.get('k').hit, false);
    client.publish('k', body, ['gcc-12']); // 盖章代次 4
    assert.equal(client.get('k').hit, true);

    // unrevoke 幂等：未撤回/已启用时返回 false。
    assert.equal(client.unrevoke('gcc-12'), false);
    assert.equal(client.unrevoke('never-touched'), false);
    assertAccounting(dir, client);
    client.close();
  });

  it('发布只检查实际依赖的发行版：无关撤回不阻止发布，任一依赖撤回都拒绝', () => {
    const dir = `${tempDir}/dependency-check`;
    const body = readFileSync(fixture('payload-a.bin'));
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.revoke('gcc-12');

    // 不依赖被撤回发行版的发布照常成功。
    const ok = client.publish('fine', body, ['gcc-14', 'ld-2.41']);
    assert.equal(ok.sha256.length, 64);
    assert.equal(client.get('fine').hit, true);

    // 多个依赖中只要有一个当前撤回即拒绝，且不淘汰任何条目。
    const before = client.stats();
    assert.throws(
      () => client.publish('blocked', body, ['gcc-14', 'gcc-12']),
      (err: unknown) => err instanceof CacheError && err.reason === 'REVOKED_DISTRO',
    );
    assert.deepEqual(client.stats(), before);
    assert.equal(client.get('blocked').hit, false);

    // 重新启用后该依赖可用于新发布。
    client.unrevoke('gcc-12');
    client.publish('blocked', body, ['gcc-14', 'gcc-12']);
    assert.equal(client.get('blocked').hit, true);
    client.close();
  });

  it('一个条目依赖多个发行版时，任一发行版的维护事件都会使其失效', () => {
    const dir = `${tempDir}/multi-distro-stale`;
    const body = readFileSync(fixture('payload-a.bin'));
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('combo', body, ['gcc-14', 'ld-2.41']);
    assert.equal(client.get('combo').hit, true);

    client.revoke('ld-2.41');
    assert.equal(client.get('combo').hit, false);
    client.unrevoke('ld-2.41');
    // 重新启用不会让旧条目复活。
    assert.equal(client.get('combo').hit, false);
    assert.equal(client.stats().staleEntryCount, 1);

    // 回收只删除这个失效条目。
    const reclaimed = client.reclaimRevoked();
    assert.deepEqual(reclaimed, ['combo']);
    assert.equal(client.stats().staleEntryCount, 0);
    assert.equal(client.stats().entryCount, 0);
    client.close();
  });

  it('reclaimRevoked 只回收失效条目，有效条目不受影响', () => {
    const dir = `${tempDir}/revoke-reclaim`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('bad1', readFileSync(fixture('payload-a.bin')), ['gcc-12']);
    client.publish('bad2', readFileSync(fixture('payload-b.bin')), ['gcc-12', 'gcc-11']);
    client.publish('good', readFileSync(fixture('payload-c.bin')), ['gcc-14']);
    client.revoke('gcc-11'); // 只让 bad2 失效
    const keys = client.reclaimRevoked().sort();
    assert.deepEqual(keys, ['bad2']);
    assert.equal(client.get('bad1').hit, true);
    assert.equal(client.get('bad2').hit, false);
    assert.equal(client.get('good').hit, true);
    assertAccounting(dir, client);
    client.close();
  });

  it('撤回后重新启用再 reclaim：旧失效条目被删除，新代次条目保留', () => {
    const dir = `${tempDir}/reenable-reclaim`;
    const body = readFileSync(fixture('payload-a.bin'));
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('old', body, ['gcc-12']);
    client.revoke('gcc-12');
    client.unrevoke('gcc-12');
    client.publish('new', body, ['gcc-12']); // 新代次，有效
    assert.equal(client.get('old').hit, false);
    assert.equal(client.get('new').hit, true);

    const reclaimed = client.reclaimRevoked();
    assert.deepEqual(reclaimed, ['old']);
    assert.equal(client.get('old').hit, false); // 已删除 → not_found
    assert.equal(client.get('new').hit, true);
    assertAccounting(dir, client);
    client.close();
  });
});

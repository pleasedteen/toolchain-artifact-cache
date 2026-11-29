/**
 * 容量策略测试：先回收撤回条目、再按 LRU 淘汰有效条目，够用即停；
 * 发布被拒绝时不淘汰；每一步容量记账自洽。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CacheClient, CacheError } from '../src/cache.js';
import { fixture, makeTempDir, removeTempDir, openRawDb, rawMeta, rawEntryCount } from './helpers.js';

let tempDir: string;
before(() => {
  tempDir = makeTempDir();
});
after(() => {
  removeTempDir(tempDir);
});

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

const A = () => readFileSync(fixture('payload-a.bin')); // 1024
const B = () => readFileSync(fixture('payload-b.bin')); // 2048
const C = () => readFileSync(fixture('payload-c.bin')); // 4096

/** 可控单调时钟：每次取值都前进，避免同毫秒时间戳造成 LRU 并列。 */
function manualClock(start = 1_000): { now: () => number; tick: (n?: number) => void } {
  let t = start;
  return {
    now: () => t,
    tick: (n = 1) => {
      t += n;
    },
  };
}

describe('容量上限与 LRU 淘汰', () => {
  it('按 last_used_at 从旧到新淘汰有效条目，够用就停', () => {
    const dir = `${tempDir}/lru`;
    const clock = manualClock();
    const client = CacheClient.open(dir, { capacityBytes: 5000, now: clock.now });
    client.publish('a', A(), ['d1']);
    clock.tick();
    client.publish('b', B(), ['d1']);
    clock.tick();
    client.get('b'); // b 的最近使用时间晚于 a

    // 发布 4096 字节：需要 3072+4096=7168 > 5000；先淘汰最旧的 a 后：2048+4096=6144 仍超；
    // 再淘汰 b 后才放得下。
    const pub = client.publish('c', C(), ['d1']);
    assert.deepEqual(pub.lruEvictedKeys, ['a', 'b']);
    assert.deepEqual(pub.reclaimedRevokedKeys, []);
    assert.equal(client.get('a').hit, false);
    assert.equal(client.get('b').hit, false);
    assert.equal(client.get('c').hit, true);
    assertAccounting(dir, client);
    client.close();
  });

  it('读取命中会刷新使用时间，后来的淘汰顺序随之变化', () => {
    const dir = `${tempDir}/lru-touch`;
    const clock = manualClock();
    const client = CacheClient.open(dir, { capacityBytes: 5000, now: clock.now });
    client.publish('a', A(), ['d1']);
    clock.tick();
    client.publish('b', B(), ['d1']);
    clock.tick();
    client.get('a'); // a 比 b 新 -> b 应先被淘汰
    clock.tick();

    const pub = client.publish('c', C(), ['d1']);
    assert.deepEqual(pub.lruEvictedKeys, ['b', 'a']);
    assertAccounting(dir, client);
    client.close();
  });

  it('够用就停：只需淘汰一条时不动其他条目', () => {
    const dir = `${tempDir}/lru-partial`;
    const client = CacheClient.open(dir, { capacityBytes: 4000 });
    client.publish('a', A(), ['d1']); // 1024
    client.publish('b', B(), ['d1']); // 3072
    client.publish('c', A(), ['d1']); // 4096 -> 淘汰 a(1024)：2048+1024=3072 <= 4000，停
    const got = client.get('a');
    assert.equal(got.hit, false);
    assert.equal(client.get('b').hit, true);
    assert.equal(client.get('c').hit, true);
    assertAccounting(dir, client);
    client.close();
  });

  it('空间不足时先回收撤回条目，再淘汰有效条目', () => {
    const dir = `${tempDir}/revoke-first`;
    const client = CacheClient.open(dir, { capacityBytes: 5000 });
    client.publish('tainted', A(), ['bad-distro']); // 1024
    client.publish('old', A(), ['good-distro']); // 1024
    client.publish('fresh', B(), ['good-distro']); // 2048 -> 共 4096
    client.get('fresh');
    client.revoke('bad-distro'); // tainted 仍占 1024，used=4096

    // 发布 4096：4096+4096 > 5000。先回收 tainted(1024) -> used 3072；
    // 3072+4096=7168 仍超 -> LRU 淘汰 old(1024) -> 2048+4096=6144 仍超 -> 再淘汰 fresh。
    const pub = client.publish('big', C(), ['good-distro']);
    assert.deepEqual(pub.reclaimedRevokedKeys, ['tainted']);
    assert.deepEqual(pub.lruEvictedKeys, ['old', 'fresh']);
    assert.deepEqual(pub.evictedKeys, ['tainted', 'old', 'fresh']);
    assertAccounting(dir, client);
    client.close();
  });

  it('撤回条目在被回收前继续计入容量', () => {
    const dir = `${tempDir}/revoke-counted`;
    const client = CacheClient.open(dir, { capacityBytes: 3000 });
    client.publish('tainted', A(), ['bad']); // 1024
    client.publish('ok', A(), ['good']); // 2048
    client.revoke('bad');
    const stats = client.stats();
    assert.equal(stats.usedBytes, 2048); // 撤回但未清理，仍计入
    assert.equal(stats.revokedEntryCount, 1);

    // 发布 2048：2048+2048 > 3000；先回收 tainted -> 1024+2048=3072 仍超 -> 淘汰 ok
    const pub = client.publish('new', B(), ['good']);
    assert.deepEqual(pub.reclaimedRevokedKeys, ['tainted']);
    assert.deepEqual(pub.lruEvictedKeys, ['ok']);
    assertAccounting(dir, client);
    client.close();
  });

  it('单条正文超过容量上限时拒绝发布，且不淘汰任何条目', () => {
    const dir = `${tempDir}/too-large`;
    const client = CacheClient.open(dir, { capacityBytes: 2048 });
    client.publish('a', A(), ['d1']);
    const before = client.stats();
    assert.throws(
      () => client.publish('huge', C(), ['d1']), // 4096 > 2048
      (err: unknown) => err instanceof CacheError && err.reason === 'TOO_LARGE',
    );
    assert.deepEqual(client.stats(), before);
    assert.equal(client.get('a').hit, true);
    client.close();
  });

  it('覆盖发布同样走容量流程，成功后只保留新条目占用', () => {
    const dir = `${tempDir}/overwrite-cap`;
    const client = CacheClient.open(dir, { capacityBytes: 5000 });
    client.publish('k', C(), ['d1']); // 4096
    // 覆盖成 2048，空间充足，不应淘汰其他键
    client.publish('other', A(), ['d1']); // 5120 -> 触发 LRU？4096+1024=5120>5000，淘汰 k
    assert.equal(client.get('k').hit, false);

    client.publish('k', A(), ['d1']);
    client.publish('k', B(), ['d1']); // 同键覆盖：先删 1024 再写 2048
    const stats = client.stats();
    assert.ok(stats.usedBytes <= stats.capacityBytes);
    assertAccounting(dir, client);
    client.close();
  });
});

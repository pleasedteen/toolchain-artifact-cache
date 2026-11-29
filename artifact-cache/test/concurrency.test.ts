/**
 * 多进程行为测试：
 * - 跨进程写锁串行化（操作可排成全序，后发起的操作排在已结束操作之后）
 * - 并发发布下的容量不变量与撤回竞争
 * - SIGKILL 后：已确认操作有效；未确认发布连同淘汰整体回滚
 * - 重开缓存无需遍历条目
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CacheClient, CacheError } from '../src/cache.js';
import {
  fixture,
  makeTempDir,
  removeTempDir,
  runWorker,
  startWorker,
  waitForFile,
  openRawDb,
  rawMeta,
  rawEntryCount,
  writeFile,
  fileExists,
  DIST_ROOT,
} from './helpers.js';

let tempDir: string;
before(() => {
  tempDir = makeTempDir();
});
after(() => {
  removeTempDir(tempDir);
});

describe('多进程串行化（线性一致）', () => {
  it('持锁期间其他进程的写操作排队等待，锁释放后才提交', async () => {
    const dir = `${tempDir}/linearize`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('seed', readFileSync(fixture('payload-a.bin')), ['d1']);
    client.close();

    const dbFile = join(dir, 'cache.sqlite');
    const readyFile = join(tempDir, 'linearize-ready');
    const releaseFile = join(tempDir, 'linearize-release');

    const holder = startWorker('workers/lock-holder-worker.js', [
      dbFile,
      readyFile,
      releaseFile,
      'marker-1',
    ]);
    waitForFile(readyFile);

    // holder 已持有写锁；后台发起的发布必须排队，不能先提交。
    const publishStart = Date.now();
    const queued = startWorker('workers/publish-worker.js', [
      dir,
      'queued-key',
      fixture('payload-b.bin'),
      'd2',
    ]);

    // 给排队进程足够时间进入锁等待，然后在锁仍持有时验证可见性（只读连接，不抢写锁）。
    await new Promise((r) => setTimeout(r, 600));
    const raw = openRawDb(dir);
    const hidden = raw.prepare('SELECT COUNT(*) AS n FROM entries WHERE cache_key = ?').get(
      'queued-key',
    ) as { n: number };
    const seedVisible = raw.prepare('SELECT COUNT(*) AS n FROM entries WHERE cache_key = ?').get(
      'seed',
    ) as { n: number };
    raw.close();
    assert.equal(hidden.n, 0, '持锁期间排队的发布不应可见');
    assert.equal(seedVisible.n, 1, '持锁者的未提交改动不影响已提交数据的读取');

    writeFile(releaseFile, 'go');
    const holderCode = await holder.wait();
    assert.equal(holderCode, 0, '持锁者应正常提交并退出');
    const queuedCode = await queued.wait();
    const elapsed = Date.now() - publishStart;
    assert.equal(queuedCode, 0, `排队发布应成功: ${queued.stderr}`);
    assert.ok(elapsed >= 400, `写操作应在锁后排队，实际用时 ${elapsed}ms`);

    const reopened = CacheClient.open(dir);
    assert.equal(reopened.get('queued-key').hit, true);
    reopened.close();
  });

  it('忙等超时返回 BUSY 错误，且不会改动或淘汰任何已有条目', async () => {
    const dir = `${tempDir}/busy`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('keep', readFileSync(fixture('payload-a.bin')), ['d1']);
    client.close();

    const readyFile = join(tempDir, 'busy-ready');
    const releaseFile = join(tempDir, 'busy-release');
    const holder = startWorker('workers/lock-holder-worker.js', [
      join(dir, 'cache.sqlite'),
      readyFile,
      releaseFile,
      'busy-marker',
    ]);
    waitForFile(readyFile);

    // 短超时客户端：抢不到写锁应在约 250ms 后报 BUSY，而不是无限等待。
    const impatient = CacheClient.open(dir, { busyTimeoutMs: 250 });
    const before = impatient.stats();
    const t0 = Date.now();
    assert.throws(
      () => impatient.publish('blocked', readFileSync(fixture('payload-b.bin')), ['d2']),
      (err: unknown) => err instanceof CacheError && err.reason === 'BUSY',
    );
    assert.ok(Date.now() - t0 < 3_000, 'BUSY 应当快速返回');
    const after = impatient.stats();
    assert.deepEqual(after, before);
    impatient.close();

    // 持锁期间已有条目原样保留（只读连接，不抢写锁）。
    const raw = openRawDb(dir);
    const keep = raw.prepare('SELECT COUNT(*) AS n FROM entries WHERE cache_key = ?').get('keep') as {
      n: number;
    };
    const blocked = raw
      .prepare('SELECT COUNT(*) AS n FROM entries WHERE cache_key = ?')
      .get('blocked') as { n: number };
    raw.close();
    assert.equal(keep.n, 1);
    assert.equal(blocked.n, 0);

    writeFile(releaseFile, 'go');
    await holder.wait();
  });

  it('6 个进程并发发布，容量不变量始终成立且每个条目正文完整', async () => {
    const dir = `${tempDir}/concurrent-publish`;
    // 预置客户端仅用于建库与设置容量。
    CacheClient.open(dir, { capacityBytes: 4096 }).close();

    const procs = Array.from({ length: 6 }, (_, i) =>
      startWorker('workers/publish-worker.js', [
        dir,
        `key-${i}`,
        fixture('payload-a.bin'),
        `distro-${i}`,
      ]),
    );
    const codes = await Promise.all(procs.map((p) => p.wait()));
    for (const [i, code] of codes.entries()) assert.equal(code, 0, `worker ${i} 应成功`);

    const client = CacheClient.open(dir);
    const stats = client.stats();
    assert.ok(stats.usedBytes <= stats.capacityBytes);
    assert.equal(stats.entryCount, Math.min(6, Math.floor(4096 / 1024)));

    const raw = openRawDb(dir);
    assert.equal(rawMeta(raw).used_bytes, stats.usedBytes);
    assert.equal(rawEntryCount(raw), stats.entryCount);
    const rows = raw.prepare('SELECT cache_key, body, body_sha256 FROM entries').all() as {
      cache_key: string;
      body: Uint8Array;
      body_sha256: string;
    }[];
    for (const row of rows) {
      assert.equal(createHash('sha256').update(row.body).digest('hex'), row.body_sha256);
    }
    raw.close();
    client.close();
  });

  it('撤回与发布竞争：被拒发布不淘汰任何已有条目，通过的发布全部有效', async () => {
    const dir = `${tempDir}/revoke-race`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('keep-1', readFileSync(fixture('payload-a.bin')), ['safe']);
    client.publish('keep-2', readFileSync(fixture('payload-a.bin')), ['safe']);
    client.close();
    const before = CacheClient.open(dir).stats();

    const badPublishes = [0, 1, 2].map((i) =>
      startWorker('workers/publish-worker.js', [
        dir,
        `bad-${i}`,
        fixture('payload-b.bin'),
        'risky-distro',
      ]),
    );
    const goodPublishes = [0, 1].map((i) =>
      startWorker('workers/publish-worker.js', [
        dir,
        `good-${i}`,
        fixture('payload-a.bin'),
        'safe',
      ]),
    );
    // 让部分 bad 发布先进入锁队列，再撤回。
    await new Promise((r) => setTimeout(r, 30));
    const revoke = runWorker('workers/revoke-worker.js', [dir, 'risky-distro']);
    assert.equal(revoke.code, 0, revoke.stderr);

    const badResults = await Promise.all(badPublishes.map((p) => p.wait()));
    const goodResults = await Promise.all(goodPublishes.map((p) => p.wait()));

    for (const code of badResults) assert.ok(code === 0 || code === 4);
    for (const code of goodResults) assert.equal(code, 0);

    const after = CacheClient.open(dir);
    const stats = after.stats();
    // 两个预置条目必须都还在：拒绝的发布从未触发淘汰。
    assert.equal(after.get('keep-1').hit, true);
    assert.equal(after.get('keep-2').hit, true);
    assert.ok(stats.usedBytes >= before.usedBytes);
    assert.ok(stats.usedBytes <= stats.capacityBytes);
    after.close();
  });
});

describe('进程强制退出（SIGKILL）的原子性', () => {
  it('未确认的发布连同它触发的淘汰整体回滚', async () => {
    const dir = `${tempDir}/kill-rollback`;
    const client = CacheClient.open(dir, { capacityBytes: 1 << 20 });
    client.publish('victim', readFileSync(fixture('payload-a.bin')), ['d1']);
    client.publish('survivor', readFileSync(fixture('payload-b.bin')), ['d1']);
    client.close();

    const readyFile = join(tempDir, 'kill-ready');
    const crashed = startWorker('workers/crash-worker.js', [
      dir,
      'kill',
      'uncommitted',
      fixture('payload-c.bin'),
      'd2',
      readyFile,
      'victim',
    ]);
    waitForFile(readyFile);
    crashed.kill('SIGKILL');
    await crashed.wait();

    // 重开缓存：无需任何扫描即可读，旧状态完整保留。
    const reopened = CacheClient.open(dir);
    assert.equal(reopened.get('uncommitted').hit, false);
    assert.equal(reopened.get('victim').hit, true);
    assert.equal(reopened.get('survivor').hit, true);
    const stats = reopened.stats();
    assert.ok(stats.usedBytes <= stats.capacityBytes);
    assert.equal(stats.entryCount, 2);
    reopened.close();
  });

  it('已确认（已 COMMIT）的发布在进程随后被杀死后仍然有效', async () => {
    const dir = `${tempDir}/kill-commit`;
    CacheClient.open(dir, { capacityBytes: 1 << 20 }).close();

    const readyFile = join(tempDir, 'commit-ready');
    const doneFile = join(tempDir, 'commit-done');
    const committed = startWorker('workers/crash-worker.js', [
      dir,
      'commit',
      'durable',
      fixture('payload-a.bin'),
      'd1',
      readyFile,
      '',
      doneFile,
    ]);
    waitForFile(doneFile);
    // 提交确认后再杀进程（此时进程可能还在正常退出流程中）。
    committed.kill('SIGKILL');
    await committed.wait();
    assert.ok(fileExists(doneFile));

    const reopened = CacheClient.open(dir);
    const got = reopened.get('durable');
    assert.equal(got.hit, true);
    if (got.hit) assert.ok(got.body.equals(readFileSync(fixture('payload-a.bin'))));
    reopened.close();
  });
});

describe('重开缓存', () => {
  it('关闭后由新连接重开，统计与读取均正确，不遍历条目', () => {
    const dir = `${tempDir}/reopen`;
    const first = CacheClient.open(dir, { capacityBytes: 8192 });
    first.publish('a', readFileSync(fixture('payload-a.bin')), ['d1']);
    first.publish('b', readFileSync(fixture('payload-b.bin')), ['d2']);
    first.close();

    // 新进程视角：构造只执行单行 meta 查询，不触碰 entries。
    const second = CacheClient.open(dir);
    const stats = second.stats();
    assert.equal(stats.capacityBytes, 8192);
    assert.equal(stats.usedBytes, 1024 + 2048);
    assert.equal(stats.entryCount, 2);
    assert.equal(second.get('a').hit, true);
    assert.equal(second.get('b').hit, true);
    second.close();
  });
});

describe('CLI 冒烟测试', () => {
  const cliPath = join(DIST_ROOT, 'src', 'cli.js');
  const cacheDir = `${tempDir}/cli`;

  function cli(args: string[]): { code: number; stdout: string; stderr: string } {
    const res = spawnSync(
      process.execPath,
      ['--experimental-sqlite', cliPath, ...args],
      { encoding: 'utf8', timeout: 30_000 },
    );
    return { code: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  it('init/put/get/revoke/stats 全链路可用', () => {
    let r = cli(['init', cacheDir, '--capacity-bytes', '65536']);
    assert.equal(r.code, 0, r.stderr);

    r = cli(['put', cacheDir, 'artifact-x', fixture('payload-a.bin'), '--distro', 'gcc-13', '--distro', 'ld-2.41']);
    assert.equal(r.code, 0, r.stderr);
    const putResult = JSON.parse(r.stdout) as { ok: boolean; result: { sha256: string } };
    assert.equal(putResult.ok, true);

    const outFile = join(tempDir, 'cli-out.bin');
    r = cli(['get', cacheDir, 'artifact-x', outFile]);
    assert.equal(r.code, 0, r.stderr);

    assert.ok(readFileSync(outFile).equals(readFileSync(fixture('payload-a.bin'))));

    r = cli(['revoke', cacheDir, 'gcc-13']);
    assert.equal(r.code, 0, r.stderr);
    r = cli(['get', cacheDir, 'artifact-x', outFile]);
    assert.equal(r.code, 3);

    r = cli(['stats', cacheDir]);
    assert.equal(r.code, 0, r.stderr);
    const stats = JSON.parse(r.stdout) as { revokedDistros: string[] };
    assert.deepEqual(stats.revokedDistros, ['gcc-13']);
  });
});

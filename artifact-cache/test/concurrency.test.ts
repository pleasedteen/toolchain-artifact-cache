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
import { readFileSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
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

describe('跨进程的撤回与重新启用（发布 / 读取 / 回收）', () => {
  const cliPath = join(DIST_ROOT, 'src', 'cli.js');

  function cli(args: string[]): { code: number; stdout: string; stderr: string } {
    const res = spawnSync(
      process.execPath,
      ['--experimental-sqlite', cliPath, ...args],
      { encoding: 'utf8', timeout: 30_000 },
    );
    return { code: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  /** 每一步都由独立 OS 进程执行，验证状态经 SQLite 持久化跨进程、跨重开生效。 */
  it('撤回→未命中/拒发不淘汰→重新启用→仅新构建可发布（含覆盖）→回收只删失效条目', () => {
    const dir = `${tempDir}/xproc-lifecycle`;
    const distro = 'gcc-13.2.0';

    // 进程 1：建库并发布旧构建产物。
    let r = runWorker('workers/publish-worker.js', [
      dir, 'artifact', fixture('payload-a.bin'), distro,
    ]);
    assert.equal(r.code, 0, r.stderr);

    // 进程 2：维护者确认撤回。
    r = runWorker('workers/revoke-worker.js', [dir, distro]);
    assert.equal(r.code, 0, r.stderr);
    const revokeOut = JSON.parse(r.stdout.trim().split('\n').pop()!) as { newlyRevoked: boolean };
    assert.equal(revokeOut.newlyRevoked, true);

    // 进程 3：读取未命中（revoked），且条目仍留存占容量。
    r = runWorker('workers/get-worker.js', [dir, 'artifact']);
    assert.equal(r.code, 3);
    assert.match(r.stdout, /"reason":"revoked"/);

    // 进程 4：依赖该发行版的发布被拒（退出码 4），不触发淘汰。
    r = runWorker('workers/publish-worker.js', [
      dir, 'rejected', fixture('payload-b.bin'), distro,
    ]);
    assert.equal(r.code, 4);
    let client = CacheClient.open(dir);
    assert.equal(client.stats().entryCount, 1, '被拒发布不得淘汰或新增条目');
    assert.equal(client.get('rejected').hit, false);
    client.close();

    // 进程 5：维护者重新启用同名发行版。
    r = runWorker('workers/unrevoke-worker.js', [dir, distro]);
    assert.equal(r.code, 0, r.stderr);
    const unrevokeOut = JSON.parse(r.stdout.trim().split('\n').pop()!) as { reactivated: boolean };
    assert.equal(unrevokeOut.reactivated, true);

    // 进程 6：重新启用已确认并持久化（撤回清单清空），但旧构建/留存产物仍失效。
    client = CacheClient.open(dir);
    assert.deepEqual(client.stats().revokedDistros, []);
    assert.equal(client.stats().staleEntryCount, 1);
    client.close();
    r = runWorker('workers/get-worker.js', [dir, 'artifact']);
    assert.equal(r.code, 3);
    assert.match(r.stdout, /"reason":"revoked"/);

    // 进程 7：启用后开工的新构建可以发布，并覆盖原键（旧失效条目被同键覆盖删除）。
    r = runWorker('workers/publish-worker.js', [
      dir, 'artifact', fixture('payload-a.bin'), distro,
    ]);
    assert.equal(r.code, 0, r.stderr);
    const pubOut = JSON.parse(r.stdout.trim().split('\n').pop()!) as {
      ok: boolean;
      result: { evictedKeys: string[] };
    };
    assert.equal(pubOut.ok, true);
    assert.deepEqual(pubOut.result.evictedKeys, ['artifact']);

    // 进程 8：新构建读取命中；此时没有失效条目。
    const outFile = join(tempDir, 'xproc-out.bin');
    r = runWorker('workers/get-worker.js', [dir, 'artifact', outFile]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(readFileSync(outFile).equals(readFileSync(fixture('payload-a.bin'))));
    client = CacheClient.open(dir);
    assert.equal(client.stats().staleEntryCount, 0);
    assert.equal(client.stats().entryCount, 1);
    client.close();

    // 白盒：事件流水只增不删，盖在新关联上的代次等于最新代次。
    const raw = openRawDb(dir);
    try {
      const events = (raw
        .prepare('SELECT revoked_seq, is_revoke FROM revoked_distros WHERE distro = ? ORDER BY revoked_seq')
        .all(distro) as { revoked_seq: number; is_revoke: number }[]).map((row) => ({
        revoked_seq: row.revoked_seq,
        is_revoke: row.is_revoke,
      }));
      assert.deepEqual(events, [
        { revoked_seq: 1, is_revoke: 1 }, // 撤回
        { revoked_seq: 2, is_revoke: 0 }, // 重新启用
      ]);
      const link = raw
        .prepare('SELECT revoke_seq FROM entry_distros WHERE distro = ?')
        .get(distro) as { revoke_seq: number };
      assert.equal(link.revoke_seq, 2, '新构建必须盖上启用后的最新代次');
      const latest = raw
        .prepare('SELECT gen, is_revoke FROM distro_latest WHERE distro = ?')
        .get(distro) as { gen: number; is_revoke: number };
      assert.equal(latest.gen, 2);
      assert.equal(latest.is_revoke, 0);
    } finally {
      raw.close();
    }
  });

  it('多进程经历两个撤回/启用周期，且回收按失效关联只删失效条目', () => {
    const dir = `${tempDir}/xproc-cycle`;
    const distro = 'clang-18';

    let r = runWorker('workers/publish-worker.js', [
      dir, 'gen0', fixture('payload-a.bin'), distro,
    ]);
    assert.equal(r.code, 0, r.stderr);

    // 第一个周期：撤回 -> 启用 -> 新构建（另一键，保留 gen0 失效条目）。
    r = runWorker('workers/revoke-worker.js', [dir, distro]);
    assert.equal(r.code, 0, r.stderr);
    r = runWorker('workers/unrevoke-worker.js', [dir, distro]);
    assert.equal(r.code, 0, r.stderr);
    r = runWorker('workers/publish-worker.js', [
      dir, 'gen2', fixture('payload-b.bin'), distro,
    ]);
    assert.equal(r.code, 0, r.stderr);

    // 第二个周期：再次撤回 -> 再次启用。gen2 也随之失效，且启用后仍失效。
    r = runWorker('workers/revoke-worker.js', [dir, distro]);
    assert.equal(r.code, 0, r.stderr);
    r = runWorker('workers/unrevoke-worker.js', [dir, distro]);
    assert.equal(r.code, 0, r.stderr);

    let client = CacheClient.open(dir);
    assert.deepEqual(client.stats().revokedDistros, []);
    assert.equal(client.stats().staleEntryCount, 2, '两代旧构建都应失效');
    assert.equal(client.get('gen0').hit, false);
    assert.equal(client.get('gen2').hit, false);
    client.close();

    // 启用后的新构建发布成功（不回收，空间充足），旧条目继续留存但失效。
    r = runWorker('workers/publish-worker.js', [
      dir, 'gen4', fixture('payload-c.bin'), distro,
    ]);
    assert.equal(r.code, 0, r.stderr);

    // 回收由独立进程执行，只按失效关联删除 gen0/gen2，gen4 保留可读。
    r = cli(['reclaim', dir]);
    assert.equal(r.code, 0, r.stderr);
    const reclaimOut = JSON.parse(r.stdout) as { reclaimedKeys: string[] };
    assert.deepEqual(reclaimOut.reclaimedKeys.sort(), ['gen0', 'gen2']);

    client = CacheClient.open(dir);
    assert.equal(client.get('gen0').hit, false);
    assert.equal(client.get('gen2').hit, false);
    assert.equal(client.get('gen4').hit, true);
    assert.equal(client.stats().entryCount, 1);
    assert.equal(client.stats().staleEntryCount, 0);
    client.close();
  });

  it('跨进程发布只校验实际依赖：无关撤回不拦截，任一依赖撤回即拒，启用后恢复', () => {
    const dir = `${tempDir}/xproc-deps`;
    const bad = 'risky';
    const good = 'safe';

    let r = runWorker('workers/publish-worker.js', [
      dir, 'multi', fixture('payload-a.bin'), good, bad,
    ]);
    assert.equal(r.code, 0, r.stderr);
    r = runWorker('workers/publish-worker.js', [
      dir, 'clean', fixture('payload-a.bin'), good,
    ]);
    assert.equal(r.code, 0, r.stderr);

    r = runWorker('workers/revoke-worker.js', [dir, bad]);
    assert.equal(r.code, 0, r.stderr);

    // 不依赖 bad 的发布照常成功。
    r = runWorker('workers/publish-worker.js', [
      dir, 'clean2', fixture('payload-a.bin'), good,
    ]);
    assert.equal(r.code, 0, r.stderr);
    // 依赖 bad（多依赖之一）的发布被拒。
    r = runWorker('workers/publish-worker.js', [
      dir, 'blocked', fixture('payload-b.bin'), good, bad,
    ]);
    assert.equal(r.code, 4);

    r = runWorker('workers/unrevoke-worker.js', [dir, bad]);
    assert.equal(r.code, 0, r.stderr);
    // 启用后新构建可以使用 bad 发布。
    r = runWorker('workers/publish-worker.js', [
      dir, 'blocked', fixture('payload-b.bin'), good, bad,
    ]);
    assert.equal(r.code, 0, r.stderr);

    const client = CacheClient.open(dir);
    assert.equal(client.get('blocked').hit, true);
    // multi 是撤回前的旧构建，重新启用后仍失效。
    assert.equal(client.get('multi').hit, false);
    client.close();
  });
});

describe('schema v1 -> v2 升级：存量撤回记录升级后仍有效', () => {
  it('旧库重开自动迁移：撤回状态保留、旧条目失效、启用后仅新构建可用', () => {
    const dir = `${tempDir}/migrate-v1`;
    mkdirSync(dir, { recursive: true });
    const body = readFileSync(fixture('payload-a.bin'));
    const sha256 = createHash('sha256').update(body).digest('hex');
    const now = Date.now();

    // 手工构造一个 schema v1 库（v1 表结构：revoked_distros 只存当前撤回集合）。
    const legacy = new DatabaseSync(join(dir, 'cache.sqlite'));
    legacy.exec('PRAGMA journal_mode=WAL');
    legacy.exec(`
      CREATE TABLE meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        schema_version INTEGER NOT NULL,
        capacity_bytes INTEGER NOT NULL CHECK (capacity_bytes > 0),
        used_bytes INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cache_key TEXT NOT NULL UNIQUE,
        body BLOB NOT NULL,
        body_size INTEGER NOT NULL CHECK (body_size > 0),
        body_sha256 TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE entry_distros (
        entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
        distro TEXT NOT NULL,
        PRIMARY KEY (entry_id, distro)
      ) STRICT;
      CREATE INDEX idx_entry_distros_distro ON entry_distros(distro, entry_id);
      CREATE TABLE revoked_distros (
        distro TEXT PRIMARY KEY,
        revoked_at INTEGER NOT NULL
      ) STRICT;
      CREATE TRIGGER trg_entries_ai AFTER INSERT ON entries BEGIN
        UPDATE meta SET used_bytes = used_bytes + NEW.body_size WHERE id = 1;
      END;
      CREATE TRIGGER trg_entries_ad AFTER DELETE ON entries BEGIN
        UPDATE meta SET used_bytes = used_bytes - OLD.body_size WHERE id = 1;
      END;
      INSERT INTO meta (id, schema_version, capacity_bytes, used_bytes) VALUES (1, 1, 1048576, 0);
    `);
    const ins = legacy
      .prepare(
        'INSERT INTO entries (cache_key, body, body_size, body_sha256, published_at, last_used_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('old-artifact', body, body.length, sha256, now, now);
    legacy
      .prepare('INSERT INTO entry_distros (entry_id, distro) VALUES (?, ?)')
      .run(Number(ins.lastInsertRowid), 'gcc-12');
    legacy.prepare('INSERT INTO revoked_distros (distro, revoked_at) VALUES (?, ?)').run('gcc-12', now);
    legacy.close();

    // 用新客户端重开：自动迁移，存量撤回继续生效。
    const client = CacheClient.open(dir);
    assert.deepEqual(client.stats().revokedDistros, ['gcc-12']);
    assert.equal(client.stats().staleEntryCount, 1);
    const got = client.get('old-artifact');
    assert.equal(got.hit, false);
    if (!got.hit) assert.equal(got.reason, 'revoked');

    // 撤回状态下新发布仍被拒。
    assert.throws(
      () => client.publish('x', body, ['gcc-12']),
      (err: unknown) => err instanceof CacheError && err.reason === 'REVOKED_DISTRO',
    );

    // 重新启用后旧条目仍失效，新构建可覆盖原键并命中。
    assert.equal(client.unrevoke('gcc-12'), true);
    assert.equal(client.get('old-artifact').hit, false);
    client.publish('old-artifact', body, ['gcc-12']);
    const fresh = client.get('old-artifact');
    assert.equal(fresh.hit, true);
    if (fresh.hit) assert.ok(fresh.body.equals(body));
    client.close();

    // 再次重开：迁移结果持久，视图/代次判定不依赖迁移过程。
    const reopened = CacheClient.open(dir);
    assert.deepEqual(reopened.stats().revokedDistros, []);
    assert.equal(reopened.get('old-artifact').hit, true);
    reopened.close();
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

  it('init/put/get/revoke/unrevoke/reclaim/stats 全链路可用', () => {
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
    const statsRevoked = JSON.parse(r.stdout) as { revokedDistros: string[]; staleEntryCount: number };
    assert.deepEqual(statsRevoked.revokedDistros, ['gcc-13']);
    assert.equal(statsRevoked.staleEntryCount, 1);

    // 重新启用：撤回清单清空，但旧产物依旧失效。
    r = cli(['unrevoke', cacheDir, 'gcc-13']);
    assert.equal(r.code, 0, r.stderr);
    const unrevokeResult = JSON.parse(r.stdout) as { reactivated: boolean };
    assert.equal(unrevokeResult.reactivated, true);
    r = cli(['get', cacheDir, 'artifact-x', outFile]);
    assert.equal(r.code, 3, '重新启用不复活旧产物');

    // 启用后的新构建覆盖原键后重新命中。
    r = cli(['put', cacheDir, 'artifact-x', fixture('payload-a.bin'), '--distro', 'gcc-13', '--distro', 'ld-2.41']);
    assert.equal(r.code, 0, r.stderr);
    r = cli(['get', cacheDir, 'artifact-x', outFile]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(readFileSync(outFile).equals(readFileSync(fixture('payload-a.bin'))));

    // reclaim 在没有失效条目时返回空清单。
    r = cli(['reclaim', cacheDir]);
    assert.equal(r.code, 0, r.stderr);
    const reclaimResult = JSON.parse(r.stdout) as { reclaimedKeys: string[] };
    assert.deepEqual(reclaimResult.reclaimedKeys, []);
  });
});

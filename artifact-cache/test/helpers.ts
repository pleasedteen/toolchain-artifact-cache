/**
 * 测试辅助：临时目录、独立进程执行、文件等待、底层库只读核对。
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

/** dist/test/helpers.js -> 项目根 dist/ */
export const DIST_ROOT = join(here, '..');
/** 夹具优先用 dist 内副本，缺失时回退源码树（run-tests.mjs 会负责复制）。 */
export const FIXTURES = existsSync(join(DIST_ROOT, 'test', 'fixtures'))
  ? join(DIST_ROOT, 'test', 'fixtures')
  : join(DIST_ROOT, '..', 'test', 'fixtures');

export function fixture(name: string): string {
  return join(FIXTURES, name);
}

export function makeTempDir(prefix = 'artifact-cache-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 以独立 Node 进程运行编译后的 worker（带 --experimental-sqlite）。 */
export function runWorker(relFromDistTest: string, args: string[], options: { cwd?: string } = {}): RunResult {
  const res = spawnSync(
    process.execPath,
    ['--experimental-sqlite', join(DIST_ROOT, 'test', relFromDistTest), ...args],
    { encoding: 'utf8', timeout: 60_000, cwd: options.cwd },
  );
  return {
    code: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

export function parseJsonLine<T>(stdout: string): T {
  const line = stdout.trim().split('\n').filter(Boolean).pop();
  if (!line) throw new Error('子进程没有输出 JSON');
  return JSON.parse(line) as T;
}

/** 轮询等待文件出现（跨进程同步点）。 */
export function waitForFile(path: string, timeoutMs = 10_000): void {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`等待文件超时: ${path}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

export interface BackgroundProcess {
  code: number | null;
  stdout: string;
  stderr: string;
  kill(signal?: NodeJS.Signals | number): void;
  wait(expectKill?: boolean): Promise<number>;
}

/** 后台启动 worker，返回可等待/可强杀的句柄。 */
export function startWorker(relFromDistTest: string, args: string[]): BackgroundProcess {
  const child = spawn(
    process.execPath,
    ['--experimental-sqlite', join(DIST_ROOT, 'test', relFromDistTest), ...args],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d: string) => {
    stdout += d;
  });
  child.stderr.on('data', (d: string) => {
    stderr += d;
  });
  return {
    get code() {
      return child.exitCode;
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    kill: (signal: NodeJS.Signals | number = 'SIGKILL') => child.kill(signal),
    wait: () =>
      new Promise<number>((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', (code, signal) => {
          // 被信号杀死时 code 为 null，约定映射成 128+SIGKILL(9)=137
          resolve(code ?? (signal ? 137 : -1));
        });
      }),
  };
}

/** 打开底层库做白盒核对（只读语句，不改数据）。 */
export function openRawDb(cacheDir: string): DatabaseSync {
  return new DatabaseSync(join(cacheDir, 'cache.sqlite'), { readOnly: true });
}

export function rawMeta(db: DatabaseSync): { capacity_bytes: number; used_bytes: number } {
  return db.prepare('SELECT capacity_bytes, used_bytes FROM meta WHERE id = 1').get() as {
    capacity_bytes: number;
    used_bytes: number;
  };
}

export function rawEntryCount(db: DatabaseSync): number {
  return Number((db.prepare('SELECT COUNT(*) AS n FROM entries').get() as { n: number }).n);
}

export function writeFile(path: string, content: string): void {
  writeFileSync(path, content);
}

export function readFile(path: string): string {
  return readFileSync(path, 'utf8');
}

export function fileExists(path: string): boolean {
  return existsSync(path);
}

#!/usr/bin/env node
/**
 * 一条命令完成验证：
 *   1. TypeScript 编译（src + test 一起编到 dist/）
 *   2. 用 node:test 运行 dist/test 下全部测试（含多进程并发、正文损坏、SIGKILL 场景）
 *
 * 用法：npm test
 */
import { spawnSync } from 'node:child_process';
import { cpSync, readdirSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const startedAt = Date.now();

function run(label, argv) {
  process.stdout.write(`\n=== ${label} ===\n`);
  const res = spawnSync(process.execPath, argv, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

run('TypeScript 编译', [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(root, 'tsconfig.json')]);

// tsc 只输出 .js，二进制夹具需要手动同步到 dist，保证 dist 自包含。
mkdirSync(join(root, 'dist', 'test'), { recursive: true });
cpSync(join(root, 'test', 'fixtures'), join(root, 'dist', 'test', 'fixtures'), { recursive: true });

const testDir = join(root, 'dist', 'test');
const testFiles = readdirSync(testDir)
  .filter((name) => name.endsWith('.test.js'))
  .map((name) => join(testDir, name))
  .sort();

run(`运行测试（node:test + --experimental-sqlite，共 ${testFiles.length} 个套件）`, [
  '--experimental-sqlite',
  '--test',
  '--test-reporter=spec',
  ...testFiles,
]);

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
process.stdout.write(`\n全部通过，用时 ${seconds}s\n`);

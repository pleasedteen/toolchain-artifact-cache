#!/usr/bin/env node
/**
 * 缓存命令行入口（构建脚本/维护者使用）。
 *
 * 用法：
 *   node --experimental-sqlite dist/src/cli.js init   <缓存目录> [--capacity-bytes N]
 *   node --experimental-sqlite dist/src/cli.js put    <缓存目录> <key> <文件路径> --distro ID [--distro ID ...]
 *   node --experimental-sqlite dist/src/cli.js get    <缓存目录> <key> <输出文件路径>
 *   node --experimental-sqlite dist/src/cli.js revoke <缓存目录> <distro>
 *   node --experimental-sqlite dist/src/cli.js unrevoke <缓存目录> <distro>（重新启用，旧产物仍失效）
 *   node --experimental-sqlite dist/src/cli.js reclaim <缓存目录>
 *   node --experimental-sqlite dist/src/cli.js stats  <缓存目录>
 *   node --experimental-sqlite dist/src/cli.js resize <缓存目录> --capacity-bytes N
 *
 * get 的退出码：0 命中；3 未命中（不存在/已撤回/损坏）；2 用法或运行错误。
 * 也可在代码中 import { CacheClient } from './cache.js' 直接调用。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { CacheClient, CacheError } from './cache.js';

interface ParsedArgs {
  positional: string[];
  // 同名选项可重复出现（如多个 --distro），值按出现顺序收集。
  options: Map<string, string[]>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const options = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const name = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        options.set(name, ['true']);
      } else {
        const list = options.get(name) ?? [];
        list.push(next);
        options.set(name, list);
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, options };
}

function requireNumber(values: string[] | undefined, name: string): number {
  const raw = values?.[0];
  const n = Number(raw);
  if (raw === undefined || !Number.isSafeInteger(n) || n <= 0) {
    throw new CacheError('INVALID_ARGUMENT', `--${name} 必须是正整数`);
  }
  return n;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function usage(): string {
  return [
    `用法: ${basename(process.argv[1] ?? 'cli.js')} <命令> <缓存目录> [参数]`,
    '命令:',
    '  init       初始化缓存（可重复执行，已存在时仅打开校验）',
    '  put        发布产物: put <目录> <key> <正文文件> --distro ID [--distro ID ...]',
    '  get        读取产物: get <目录> <key> <输出文件>（未命中退出码 3）',
    '  revoke     撤回发行版: revoke <目录> <distro>',
    '  unrevoke   重新启用同名发行版: unrevoke <目录> <distro>（旧代次产物仍失效）',
    '  reclaim    立即回收所有含撤回发行版的条目',
    '  stats      查看容量与条目统计',
    '  resize     修改容量上限: resize <目录> --capacity-bytes N',
  ].join('\n');
}

function main(): void {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  const cacheDir = positional[1];

  if (!command || command === '--help' || command === '-h' || !cacheDir) {
    process.stdout.write(`${usage()}\n`);
    process.exit(command === undefined ? 2 : 0);
  }

  const capacityBytes = options.has('capacity-bytes')
    ? requireNumber(options.get('capacity-bytes'), 'capacity-bytes')
    : undefined;

  const client = CacheClient.open(cacheDir, capacityBytes ? { capacityBytes } : {});
  try {
    switch (command) {
      case 'init': {
        printJson({ ok: true, cacheDir, ...client.stats() });
        return;
      }
      case 'put': {
        const key = positional[2];
        const file = positional[3];
        const distros = options.get('distro') ?? [];
        if (!key || !file || distros.length === 0) {
          throw new CacheError('INVALID_ARGUMENT', 'put 需要 <key> <正文文件> 且至少一个 --distro');
        }
        const body = readFileSync(file);
        const result = client.publish(key, body, distros);
        printJson({ ok: true, ...result });
        return;
      }
      case 'get': {
        const key = positional[2];
        const outFile = positional[3];
        if (!key || !outFile) {
          throw new CacheError('INVALID_ARGUMENT', 'get 需要 <key> <输出文件>');
        }
        const result = client.get(key);
        if (!result.hit) {
          process.stderr.write(`未命中 key=${key} reason=${result.reason}\n`);
          process.exit(3);
        }
        writeFileSync(outFile, result.body);
        const { body: _body, ...meta } = result;
        printJson({ ok: true, ...meta });
        return;
      }
      case 'revoke': {
        const distro = positional[2];
        if (!distro) throw new CacheError('INVALID_ARGUMENT', 'revoke 需要 <distro>');
        const newlyRevoked = client.revoke(distro);
        printJson({ ok: true, distro, newlyRevoked });
        return;
      }
      case 'unrevoke': {
        const distro = positional[2];
        if (!distro) throw new CacheError('INVALID_ARGUMENT', 'unrevoke 需要 <distro>');
        const reactivated = client.unrevoke(distro);
        printJson({ ok: true, distro, reactivated });
        return;
      }
      case 'reclaim': {
        const reclaimedKeys = client.reclaimRevoked();
        printJson({ ok: true, reclaimedKeys });
        return;
      }
      case 'stats': {
        printJson({ ok: true, cacheDir, ...client.stats() });
        return;
      }
      case 'resize': {
        if (!capacityBytes) throw new CacheError('INVALID_ARGUMENT', 'resize 需要 --capacity-bytes N');
        client.resize(capacityBytes);
        printJson({ ok: true, ...client.stats() });
        return;
      }
      default:
        process.stderr.write(`未知命令: ${command}\n\n${usage()}\n`);
        process.exit(2);
    }
  } finally {
    client.close();
  }
}

try {
  main();
} catch (err) {
  if (err instanceof CacheError) {
    process.stderr.write(`错误[${err.reason}]: ${err.message}\n`);
    process.exit(err.reason === 'INVALID_ARGUMENT' ? 2 : 1);
  }
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`错误: ${message}\n`);
  process.exit(1);
}

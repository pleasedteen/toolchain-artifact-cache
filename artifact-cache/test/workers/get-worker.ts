/**
 * 独立进程：执行一次读取。
 * 用法: node get-worker.js <cacheDir> <key> [outPath]
 * 命中时把正文写入 outPath；退出码 0=命中，3=未命中，1=错误。
 */
import { writeFileSync } from 'node:fs';
import { CacheClient } from '../../src/cache.js';

const [cacheDir, key, outPath] = process.argv.slice(2);
if (!cacheDir || !key) {
  process.stderr.write('参数不足\n');
  process.exit(2);
}

const client = CacheClient.open(cacheDir);
try {
  const result = client.get(key);
  if (!result.hit) {
    process.stdout.write(`${JSON.stringify({ hit: false, reason: result.reason })}\n`);
    process.exit(3);
  }
  if (outPath) writeFileSync(outPath, result.body);
  process.stdout.write(
    `${JSON.stringify({ hit: true, sha256: result.sha256, bodySize: result.bodySize, distros: result.distros })}\n`,
  );
} finally {
  client.close();
}

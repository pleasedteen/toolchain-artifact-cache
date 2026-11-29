/**
 * 独立进程：执行一次发布。
 * 用法: node publish-worker.js <cacheDir> <key> <fixturePath> <distro> [distro ...]
 * stdout 始终输出一行 JSON；退出码 0=成功，4=被规则拒绝（撤回/超限），1=其他错误。
 */
import { readFileSync } from 'node:fs';
import { CacheClient, CacheError } from '../../src/cache.js';

const [cacheDir, key, fixturePath, ...distros] = process.argv.slice(2);
if (!cacheDir || !key || !fixturePath || distros.length === 0) {
  process.stderr.write('参数不足\n');
  process.exit(2);
}

const client = CacheClient.open(cacheDir);
try {
  const body = readFileSync(fixturePath);
  const result = client.publish(key, body, distros);
  process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
} catch (err) {
  const reason = err instanceof CacheError ? err.reason : 'ERROR';
  process.stdout.write(`${JSON.stringify({ ok: false, reason, message: (err as Error).message })}\n`);
  process.exit(reason === 'REVOKED_DISTRO' || reason === 'TOO_LARGE' ? 4 : 1);
} finally {
  client.close();
}

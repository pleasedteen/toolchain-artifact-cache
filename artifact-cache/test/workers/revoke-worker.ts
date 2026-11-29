/**
 * 独立进程：确认撤回一个发行版。
 * 用法: node revoke-worker.js <cacheDir> <distro>
 */
import { CacheClient } from '../../src/cache.js';

const [cacheDir, distro] = process.argv.slice(2);
if (!cacheDir || !distro) {
  process.stderr.write('参数不足\n');
  process.exit(2);
}

const client = CacheClient.open(cacheDir);
try {
  const newlyRevoked = client.revoke(distro);
  process.stdout.write(`${JSON.stringify({ ok: true, distro, newlyRevoked })}\n`);
} finally {
  client.close();
}

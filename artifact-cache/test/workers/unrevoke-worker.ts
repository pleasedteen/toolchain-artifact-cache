/**
 * 独立进程：重新启用一个已撤回的发行版（unrevoke）。
 * 用法: node unrevoke-worker.js <cacheDir> <distro>
 */
import { CacheClient } from '../../src/cache.js';

const [cacheDir, distro] = process.argv.slice(2);
if (!cacheDir || !distro) {
  process.stderr.write('参数不足\n');
  process.exit(2);
}

const client = CacheClient.open(cacheDir);
try {
  const reactivated = client.unrevoke(distro);
  process.stdout.write(`${JSON.stringify({ ok: true, distro, reactivated })}\n`);
} finally {
  client.close();
}

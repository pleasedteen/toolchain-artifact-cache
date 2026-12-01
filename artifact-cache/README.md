# 本地产物缓存（local-artifact-cache）

一个有容量上限、可由同一台机器上多个构建进程共享的本地产物缓存。
构建进程按键发布/读取二进制产物，发布时声明用到的全部工具链发行版标识；
维护者可以撤回有问题的发行版。持久化使用 Node 内置的 `node:sqlite`（SQLite/WAL），
**零运行时第三方依赖**。

## 需求与实现对照

| 需求 | 实现 |
| --- | --- |
| 多进程共享、本地持久化 | 同一个 SQLite 文件，WAL 模式，数据与正文（BLOB）都落盘 |
| 按键发布/读取二进制产物，发布带全部发行版标识 | `entries` + `entry_distros` 多对多关联，关联盖上发布时刻的维护代次 |
| 同键发布覆盖旧条目 | 单事务内先删旧条目（触发器回收字节）再插新条目 |
| 读取只返回完整且通过完整性校验的正文，损坏按未命中 | 发布时存 SHA-256；读取时重算比对，不符即删条目并返回 `corrupted` |
| 维护者撤回发行版，撤回后读取不命中、在跑构建不能提交 | 撤回往事件流水追加一行代次事件；读取按代次水位线判定，发布在写事务内只校验实际依赖 |
| 保留 unrevoke，维护者可重新启用同名发行版 | 启用同样追加一行事件（不删历史），代次水位线前进；旧构建与留存产物继续失效 |
| 重新启用后只有本次启用后开工的构建能发布（含覆盖原键） | 新发布盖最新代次，盖章代次落后的条目永远判定失效，与发行版当前是否撤回无关 |
| 撤回/启用不遍历产物；回收按失效关联定位、只删失效条目 | 撤回/启用都是单行插入；待回收条目由 `entry_distros JOIN distro_latest` 的代次比较直接得出 |
| 用有效发行版重建后可发布回原键 | 发布校验只看依赖的当前撤回状态，重建后盖新代次正常覆盖原键 |
| 容量按留存条目正文字节数算，失效未清理的也算 | 触发器维护 `meta.used_bytes`，失效条目未删除前仍计入 |
| 空间不够：先回收失效条目，再按最近使用时间从旧到新淘汰有效条目，够用就停 | 发布事务内两阶段回收，每步都判断 `used+new <= capacity` |
| 发布成功和读取命中都算使用 | 两者都刷新 `last_used_at` |
| 多进程操作可排成串行顺序；后发起的操作排在已结束操作之后 | 所有写操作 `BEGIN IMMEDIATE` 立即取写锁 + 忙等超时，全局串行、线性一致 |
| 发布被拒绝时不淘汰已有条目 | 撤回/超限检查在事务内、任何删除之前；失败整体 ROLLBACK |
| 强杀后已确认操作有效，未确认发布连同触发的淘汰全部生效或全部撤销 | 单事务原子提交；WAL + `synchronous=NORMAL`，未 COMMIT 的事务由 SQLite 自动回滚 |
| 重开缓存不遍历条目、不校验正文 | 容量/用量在单行 `meta` 里，打开即得；正文只在被读取时校验 |
| 存量撤回记录升级后仍有效 | schema v1→v2 自动迁移：旧撤回转为代次 1 事件，旧关联补代次 0 保持失效 |

## 目录结构

```
artifact-cache/
├── package.json
├── tsconfig.json
├── scripts/
│   └── run-tests.mjs          # 一条命令：编译 + 跑全部测试
├── src/
│   ├── cache.ts               # CacheClient：发布/读取/撤回/容量（核心）
│   ├── cli.ts                 # 命令行入口
│   ├── db.ts                  # 打开连接、WAL/忙等/PRAGMA
│   ├── schema.ts              # 表结构、触发器、记账
│   └── errors.ts              # CacheError 与 BUSY 判定
└── test/
    ├── fixtures/              # 本地测试夹具：三个确定性二进制产物
    ├── workers/               # 独立进程 worker（多进程/强杀测试用）
    ├── helpers.ts             # 临时目录、子进程、白盒核对
    ├── functional.test.ts     # 读写/覆盖/损坏/撤回
    ├── capacity.test.ts       # 容量、回收顺序、LRU
    └── concurrency.test.ts    # 串行化、并发、SIGKILL、重开、CLI、BUSY
```

## 环境要求

- Node.js **>= 22.5.0**（用到内置 `node:sqlite`，需带 `--experimental-sqlite`）
- 仅在开发期需要 TypeScript 和类型定义（devDependencies），运行时无第三方依赖

## 快速开始

```bash
npm install        # 安装 TypeScript 等开发依赖
npm test           # 一条命令：编译到 dist/ 并运行全部测试（约 3 秒，远低于 80 秒）
npm run build      # 仅编译
```

`npm test` 的输出是可读的 spec 风格报告，末尾汇总通过/失败数与总用时。

## 作为库调用（推荐，构建进程内使用）

```ts
import { CacheClient } from './dist/src/cache.js';

const cache = CacheClient.open('./.build-cache', {
  capacityBytes: 256 * 1024 * 1024, // 仅首次建库生效
  busyTimeoutMs: 15_000,            // 等其他进程写锁的最长时间
});

// 发布：键 + 二进制正文 + 本次构建用到的全部工具链发行版标识
const pub = cache.publish(
  'build/linux-x64/artifact',
  artifactBuffer,
  ['gcc-13.2.0', 'binutils-2.41'],
);
// pub.evictedKeys / reclaimedRevokedKeys / lruEvictedKeys 反映本次腾出的空间

// 读取：命中才返回通过 SHA-256 校验、且依赖代次仍然有效的正文，否则按未命中处理
const got = cache.get('build/linux-x64/artifact');
if (got.hit) {
  use(got.body);            // Buffer
} else {
  // got.reason: 'not_found' | 'revoked'（依赖被撤回或撤回后重新启用导致代次失效）| 'corrupted'
}

// 维护者撤回一个发行版（O(1)，不扫描产物）
cache.revoke('gcc-13.2.0');

// 维护者重新启用同名发行版：撤回历史保留、代次前进，
// 旧构建和留存产物依旧失效，只有启用之后的新构建能发布成功
cache.unrevoke('gcc-13.2.0');

// 启用后的新构建（即使与旧产物同键也允许覆盖）
cache.publish('build/linux-x64/artifact', rebuiltBuffer, ['gcc-13.2.0']);

cache.stats();    // 容量、用量、条目数、失效条目数（staleEntryCount）、当前撤回清单
cache.close();
```

错误统一为 `CacheError`，`reason` 取值：
`REVOKED_DISTRO`（发布引用的实际依赖当前处于撤回状态被拒）、`TOO_LARGE`（单条超容量）、
`BUSY`（等锁超时）、`INVALID_ARGUMENT`、`DB_ERROR`。
被拒绝的发布不会淘汰任何已有条目。

## 命令行调用

```bash
NODE="node --experimental-sqlite"
CLI=dist/src/cli.js

$NODE $CLI init    <缓存目录> [--capacity-bytes N]
$NODE $CLI put     <缓存目录> <key> <正文文件> --distro ID [--distro ID ...]
$NODE $CLI get     <缓存目录> <key> <输出文件>     # 命中退出码 0；未命中退出码 3
$NODE $CLI revoke  <缓存目录> <distro>
$NODE $CLI unrevoke <缓存目录> <distro>   # 重新启用同名发行版（旧代次产物仍失效）
$NODE $CLI reclaim <缓存目录>                      # 立即回收所有失效（代次落后）条目
$NODE $CLI stats   <缓存目录>
$NODE $CLI resize  <缓存目录> --capacity-bytes N
```

也可以用 `npm run cache -- <参数...>`（已内置 `--experimental-sqlite`）。

## 关键设计说明

### 持久化与并发模型
- WAL 模式：读不阻塞写、写不阻塞读，但同一时刻只有一个写事务。
- 所有写操作（含读取命中刷新 `last_used_at`）都用 `BEGIN IMMEDIATE`，
  立刻拿写锁；拿不到就按 `busyTimeoutMs` 排队。于是多进程操作天然形成一个全序，
  先结束的操作一定排在后发起的操作之前（线性一致）。
- 读取的完整性校验只针对被读到的那一条，重开缓存不需要全量扫描。

### 撤回与重新启用为什么不需要遍历产物（维护代次模型）
撤回和重新启用都只往 `revoked_distros` 事件流水追加一行，发行版每经历一次
维护动作，代次 `revoked_seq` 加 1（`is_revoke=1` 撤回 / `is_revoke=0` 启用）。
发布时把每个依赖当时的最新代次盖在 `entry_distros.revoke_seq` 上；
条目失效条件是“任一依赖的盖章代次 < 该发行版当前最新代次”
（视图 `distro_latest` 给出每个发行版的最新事件，`entry_distros(distro, revoke_seq, entry_id)`
上有索引）：
- 读取时按代次比较判定，失效条目即按 `revoked` 未命中；
- 发布在事务提交前只检查该构建实际依赖的发行版，任一当前撤回即拒绝，
  在跑的构建也无法提交；撤回确认不会触发任何淘汰；
- 重新启用只把最新事件推到“启用”代次：撤回清单清空、新发布放行，
  但水位线已经前进，重新启用前留存的产物和旧构建仍然失效，
  只有本次启用后发布（盖新代次）的构建才能命中、才能覆盖原键；
- 空间不足或 `reclaim` 时，待回收条目直接由代次比较的连接列出，
  不扫描、不筛查有效条目，只删除失效条目；
- 失效条目在被回收前仍占容量（计入 `used_bytes`），符合“已失效但还没清理的也算”。

### 容量与淘汰
`meta.used_bytes` 由 `entries` 的 INSERT/DELETE 触发器自动增减，
打开缓存读一行即可知道用量。发布在单事务内：
校验实际依赖的撤回状态 → 校验单条不超容量 → 删同键旧条目 → 不够先回收失效条目 →
仍不够按 `last_used_at ASC, id ASC` 淘汰有效条目，够用即停 → 写入新条目（盖最新代次）。
任一步失败整体回滚，因此拒绝发布绝不会产生淘汰。

### 强杀语义
发布（含其触发的回收/淘汰）全部包在一个事务里：
- 进程在 COMMIT 前被 SIGKILL：SQLite 在下次打开时自动回滚，新条目和被删条目都恢复原状；
- COMMIT 已确认：WAL 已 fsync，数据保留，之后杀进程不影响。
测试用 `crash-worker.js` 精确停在 COMMIT 之前并对其发 SIGKILL 来验证。

## 测试夹具与场景

`test/fixtures/` 下三个确定性二进制文件（1024/2048/4096 字节），
`test/workers/` 下是作为独立 OS 进程运行的 worker。测试覆盖：

- 基本读写、同键覆盖、参数校验；
- 直接篡改底层 BLOB 后读取返回 `corrupted` 并清理释放容量、重建后恢复；
- 撤回后读取未命中、发布被拒且不淘汰、重新启用后旧产物仍失效、仅启用后新构建可覆盖原键、
  多轮撤回/启用的代次推进、发布只校验实际依赖、`reclaim` 只动失效条目；
- LRU 顺序（注入确定性时钟避免同毫秒并列）、够用就停、失效条目优先回收、失效条目仍计容量；
- 持锁排队的线性一致、6/12 进程并发发布的容量不变量、撤回与发布竞争、忙等超时 BUSY；
- SIGKILL 后未确认发布与淘汰整体回滚、已确认发布持久有效；
- 关闭后新连接重开、CLI 全链路冒烟（含 unrevoke/reclaim）；
- 每一步都由独立进程执行的跨进程撤回→重新启用生命周期，以及 schema v1→v2 迁移后存量撤回仍有效。

## 局限与注意

- `node:sqlite` 在 Node 22 仍标记为 experimental，需 `--experimental-sqlite`；
  API 在 Node 22 各小版本保持本项目用到的子集。
- 正文内联在 SQLite BLOB 中，适合构建产物这类 KB~数百 MB 的对象；
  超大对象可在同一事务模型下换成“外部文件 + 校验元数据”。
- 缓存目录应放在本地文件系统（WAL 依赖可靠的文件锁与 fsync 语义）。

# 技术说明：WAD 对齐注入（wadalign，新版后端）

> 状态：**已实现、已在游戏内验证**（2026-12-10）。2026-12-20 按 Bullet #100 加了
> **对局中还原**（游戏报告数据加载后几秒就把原始字节还回去，见 §4.3）——此前整局
> 带着补丁的 WAD 会被 12-16 起的 Vanguard 完整性扫描踢出对局。默认后端；旧版 LTK
> 后端保留，可在「设置 → 皮肤设置 → 注入方式」切换。
> 上游参考：Rose 1.6.0（提交 `a9b755cd`）的 `injection/wadalign/*`（Python）；
> 对局中还原跟随 Bullet #100（提交 `6ead3be`）。
> 本文只讲移植进本项目之后**实际是怎么工作的**；LTK 旧流程见 [HOW-IT-WORKS.md](HOW-IT-WORKS.md)。

**目录**：1 概括 · 2 两代对比 · 3 原理 · 4 链路 · 5 改动清单 · 6 模块详解 · 7 放置规则 ·
8 安全与一致性 · 9 范围与限制 · 10 验证 · 11 排错 · 12 后续 · 附录 A（常量）· 附录 B（与 Rose 的差异）

---

## 1. 一句话概括

旧后端把皮肤包交给外部程序 LTK Manager，由它的 patcher 在游戏启动时挂钩；
新后端**不启动任何外部程序**：它把皮肤包里的文件压成「长度和校验和都跟游戏原来那个槽完全一样」的
字节，直接写进游戏自己的 `.wad.client` 文件里——**头部和目录一个字节都不改，只换槽里的数据**。
游戏照常读它自己的 WAD，读到的就是皮肤。

之所以能骗过游戏，靠的是 XXH3-64 校验和的**闭式反解**：在压缩帧后面拼一段「zstd 会整段跳过、
但哈希会读到」的填充，用 32 个字节就把校验和凑回原值（§3）。

---

## 2. 两代注入的区别

| | LTK（旧，仍保留） | wadalign（新，默认） |
|---|---|---|
| 谁改游戏 | LTK Manager 的 patcher（外部进程，运行时挂钩） | 本程序，直接写 `.wad.client` |
| 依赖 | 本机必须装 LTK Manager + `ltf` 桥 | 无（纯 Node） |
| 写入时机 | 启动游戏时由 patcher 加载 | 点「使用皮肤」/「载入全部」时写盘 |
| 还原时机 | 停止 patcher | **对局中**：游戏报告数据加载后几秒；失败按 30 秒重试（兜底：停止注入 / 退出 / 下次启动，§4.3） |
| 失败影响 | patcher 不启动，游戏原样 | 槽字节原样还原；记录留着下次还 |
| 支持范围 | 皮肤、地图、字体、GameData… | **只皮肤包**（§9） |

两者共用同一套上层：`injectSkin` / `loadSkins` 里按 `INJECTION_BACKEND` 分派（§6.10）。

---

## 3. 原理：为什么可以「只改槽里的字节」

### 3.1 WAD v3 的结构

```
偏移      大小        内容
0x0000    272        文件头（"RW" 开头；0x10C 处的 u32 = 目录项数 n）
0x0110    32 × n     目录（Table of Contents），随后是各槽的数据区
```

目录项 32 字节（`wad.ts` 的 `parseToc`）：

| 偏移 | 大小 | 字段 | 说明 |
|---|---|---|---|
| 0 | 8 | `pathHash` | 小写路径的 **XXH64**（`utils/wad-hash.ts`） |
| 8 | 4 | `off` | 数据在文件里的偏移 |
| 12 | 4 | `csz` | **压缩后**大小（槽占多少字节） |
| 16 | 4 | `usz` | 解压后大小 |
| 20 | 1 | `type`（低 4 位） | 0 = 未压缩；3 = zstd 单帧；4 = zstd 多帧拼接 |
| 21 | 1 | `dup` | 与别人共用同一段数据（补丁不碰） |
| 24 | 8 | `ck` | **槽里这段字节的 XXH3-64** |

关键点：**目录里没有任何「内容哈希」**，只有一个「压缩后字节的哈希」和一个「解压后多大」。
所以只要新字节满足三个条件，游戏就看不出区别：

1. 长度恰好 = `csz`；
2. `XXH3-64(新字节)` = `ck`；
3. `decompress(新字节)` = 想放进去的文件（且长度 = `usz`）。

> 这是 Rose 的实测结论，也是整个后端的前提：游戏校验**槽**、不校验头和目录。
> 如果哪天 Riot 开始校验头/目录，这个后端就失效了——那时把设置切回 LTK 即可。

### 3.2 形状：zstd 帧 + skippable 帧 + 填充

直接压缩目标文件，长度几乎不可能正好等于 `csz`。所以新字节拼成三段：

```
[ zstd 帧 ][ 50 2A 4D 18 | payload_len ][ 填充 + 解出来的 32 字节 .......... ]
           \______ skippable 帧（magic 0x184D2A5x）______/
           payload_len = csz - 帧长 - 8  →  一直占到槽尾
```

- **skippable 帧**是 zstd 标准里的「可跳过帧」：解码器读到就整段丢弃，所以
  `decompress(整段)` 仍然只得到 zstd 帧里的内容——条件 3 自动满足；
- 但它的字节**照样参与** XXH3-64 计算——这就是我们用来凑哈希的「可写区」。

于是问题变成：**在已知前缀（帧 + 8 字节帧头）和总长 `csz` 的前提下，
改哪 32 个字节、改成什么，能让整段的 XXH3-64 等于目标值？**

### 3.3 反解 XXH3-64：32 字节闭式解

XXH3-64 对 >240 字节的输入是：

```
初始化 8 条 64 位 lane（acc）→ 每 64 字节一条 stripe：lane 各加一个与数据相关的量
→ 每 16 条 stripe（1024 字节）scramble 一次 → 收尾 stripe（最后 64 字节，不同 secret 偏移）
→ 合并 lane → avalanche（xor-shift + 乘法）
```

两件事让反解成立：

- **avalanche 可逆**：`invAvalanche()` 就是它的逆，所以「想要的最终哈希」能倒推成
  「合并时必须产出的值」；合并里 acc[2..7] 那几项不受这 32 字节影响，扣掉就得到
  **acc[0]、acc[1] 必须增加多少**（`targetMix`）。
- **scramble 可逆**：`invScrambleLane()`，所以窗口落在「已经 scramble 过的块」里也能倒推（block 构造）。

剩下的就是让 acc[0]/acc[1] 各增加一个指定量。一条 stripe 里：

```
acc[i ^ 1] += data[i]
acc[i]     += mul32x32( (data[i] ^ secret[i]) 的低 32 位, (data[i] ^ secret[i]) 的高 32 位 )
```

`writeWindow()` 的技巧：让 `data ^ secret` 的**一半恰好为 0**，乘积项就消失——这条 lane
只剩下「加 data」；再让两条相邻 stripe 的同一个 lane 分别携带 delta 的高/低 32 位
（两条 stripe 的 secret 不同，所以两条都能把乘积项压成 0）：

```
stripe A.lane1 = (t0 的高 32 位) | (secret_A.lane1 的低 32 位)   → 乘积项为 0
stripe B.lane1 = (secret_B.lane1 的高 32 位) | (t0 的低 32 位)   → 乘积项为 0
两条相加 = t0 = delta0 - 两个常数   →   acc[0] 正好增加 delta0
（lane0 那一对同理，负责 delta1 → acc[1]）
```

于是 **4 个 u64（= 32 字节）** 就唯一确定了 acc[0]/acc[1] 的增量。

整个过程是 O(1) 的代数解，不做搜索；`xxh3-align.ts` 里每一步都直接对应 Python 的
`xxh3_align.py`（含 `modInverse64` 复刻 `pow(x, -1, 1<<64)`）。

### 3.4 三种窗口（`chooseConstruction`）

| 构造 | 窗口位置 | 条件 |
|---|---|---|
| `tail` | 最后一条**不完整块**里两条相邻 stripe 的 lane 0/1 | 前缀之后还有两条 stripe（`tailPlan`） |
| `block` | 最后一条**完整 1024 字节块**里两条相邻 stripe（`s0` 为偶数） | 解要倒推穿过该块的 scramble（`blockOk`） |
| `last32` | 最后 32 字节（末尾 stripe 的 lane 4..7） | `(csz-1) % 64 >= 31` |

`prefixBudget(csz)` = 三种构造允许的最长前缀（取最大值；tail 那支用二分）。
`ChunkMaker` 选压缩级别的依据就是它：**帧长 + 8 ≤ prefixBudget 才有解**。

`csz <= 240` 时三种构造都不成立（XXH3 短输入走另一条分支），这种槽直接 `FitError`。

### 3.5 压缩级别与自检

`ChunkMaker.aligned()` 从 `minLevel`（默认 3；网格/贴图从 19 起，省时间）往上试到 22，
取第一个塞得下的级别（`zeroFiller` 时只试 3/6/9/14/19/22）。解完立刻自检：

```ts
if (xx3(solved) !== slot.ck) throw new FitError(`${key}: aligned digest mismatch`);
if (!decompress(solved).equals(payload)) throw new FitError(`${key}: aligned chunk decompression mismatch`);
```

任何一项不过就放弃这个槽——**宁可不注入，也不写坏游戏文件**。

### 3.6 未压缩槽（type 0）

这类槽 `csz == usz`，数据不是 zstd 帧，所以不能加 skippable 帧：

- `alignedRaw`：文件 + 零填充，窗口解在最后 1 KiB 块里（要求 `data.length + 2048 <= csz`）；
- `alignedRawBnk`：Wwise bank 用 **BKHD 块里的零字节**填充（`padBnkExact`），
  窗口解在 BKHD 之后的第一条完整块（`solveXxh3_64AtBlock`，把解反向走过其后每条块的 scramble），
  于是 bank 的其余 section 一字节不动。

---

## 4. 一次注入的完整链路

```
渲染进程「使用皮肤」
  └─ IPC loadSkin / loadSkins
      └─ electron/export/index.ts: injectSkin() / loadSkins()
          ├─ getInjectionBackend()  →  'wadalign' | 'ltk'
          └─ wadAlignInjector.applySkins(skins)
              ├─ 1. DATA\FINAL 存在？            → 否则「找不到游戏的 DATA\FINAL 目录」
              ├─ 2. League of Legends.exe 没在跑？→ 否则「等这局结束再换皮肤」
              ├─ 3. 上一份补丁还在？先 restore    （换皮肤 = 先撤旧的）
              ├─ 4. buildPatch(pkgs, finalDir, mapId, { mods })
              │      ├─ 逐包 PatchBuilder.add()   （皮肤规则 → 通用 mod 规则）
              │      └─ PatchBuilder.patch()      （复核槽、读原始字节、算摘要）
              └─ 5. PatchStore.apply(patch)
                     ├─ 落盘 originals + applied.json（fsync）
                     └─ 逐 WAD 只改槽数据区（Global → 其它 → 英雄最后）
游戏读它自己的 WAD = 皮肤生效（不再需要 patcher）
```

写入的顺序是有意的（`PatchStore` 注释里的不变量）：**宿主先、英雄最后**。
这样即使写到一半失败，英雄的 `skin0.bin` 也不会指向一个已经还原的宿主文件。

### 4.1 什么时候写、什么时候还

| 触发 | 行为 | 代码 |
|---|---|---|
| 点「使用皮肤」（单个） | `applySkins([skin])` | `export/index.ts: injectSkin` |
| 「加载所有皮肤」按钮（皮肤使用页） | `applySkins(skins)` 合成**一份**补丁 | `export/index.ts: loadSkins` |
| 点「停止注入」 | `stop()` → 还原 | `shoutDownModTools` |
| 设置页「立即还原游戏文件」（2026-12-29 加） | `restoreNow()` → 马上还原；没还原完（被占用）记录保留、监视器继续重试 | `export/wadalign-injector.ts` + 设置页「皮肤设置」按钮 |
| **游戏报告数据加载完成**（对局中） | 几秒后把原始字节还回去（**主还原路径**，§4.3） | `wadalign/live-restore.ts`（`initLcu` 注入探针） |
| 一局结束（`EndOfGame` / `PreEndOfGame` / `WaitingForStats`） | `stop()` → 还原（兜底，幂等） | `http/connect-league-legends.ts` |
| 程序退出 | `shutdown()`：游戏在跑就不动，留给下次启动 | `export/shutdown.ts` |
| 程序启动 | `recoverAtStartup()`：上次崩溃/被杀留下的补丁还回去 | `main/index.ts` |

状态指示灯（`notify-mod-tools-connect`）取两个后端的并集：`ltfInjector.isRunning() || wadAlignInjector.isRunning()`。
对局中还原完成后补丁已不在盘上，指示灯会灭（皮肤仍在内存里生效到本局结束）。
注入/还原的生命周期（武装 / 触发 / 每次还原结果 / 手动还原）同时写三处：页面日志抽屉
（`[注入][wadalign]` 前缀，`LogMsgUtil`）、构建窗口（`buildLog`）、落盘
`%TEMP%\lol-skin-cache\wadalign\debug.log`（2026-12-29 按用户要求补的日志页一份）。

### 4.2 崩溃、被杀、断电

`PatchStore.apply()` 在写第一个字节**之前**，就已经把「每个槽的原始字节 + 生效记录」
落到 `%LOCALAPPDATA%\lol-skin-ll\wadalign\` 并 fsync。所以：

- 写到一半崩了 → 下次启动 `recoverAtStartup()` 按记录把槽还回去；
- 程序被任务管理器杀掉 → 同上；
- 记录丢了（`applied.json` 在、`applied.bin` 没了）→ 抛 `PatchRecordLost`，提示修复游戏
  （这种情况只有人为删文件才会发生）。

还原失败（游戏还占着文件）不会丢记录：`restore()` 返回 `false`，记录留着，下次
`applySkins` 之前或下次启动再还。

### 4.3 对局中还原（2026-12-20，跟随 Bullet #100）

**背景**：2026-12-16 起 Riot Vanguard 会对磁盘上的游戏文件做完整性扫描。整局都带着
补丁的 WAD 会被判「your game files are corrupted, Riot Vanguard integrity violation」
（游戏退出码 `0x1B6E`，直接被踢出对局）。Rose 1.6.x 因为仍然「等游戏退出再还原」
而没修（其 issue #644 仍 open）；Bullet 在 #100（提交 `6ead3be`，12-19）修好并真局
验证：皮肤正常加载、对局结束后文件完好、Windows 事件日志里无反作弊事件。

**机制**（`electron/wadalign/live-restore.ts`，对应 Bullet 的
`trigger/live_restore.rs` + `provider/on_disk/restore.rs` 的 `make_settle_hook`）：

1. 补丁写成功后（游戏还没起）武装 `LiveRestoreWatcher`，盯着游戏进程（2 s 轮询）；
2. 游戏进程出现后，轮询 LCU `/liveclientdata/allgamedata`（2 s）等「数据加载完成」：
   `allPlayers` 非空且（`gameTime > 0` 或出现 `GameStart` 事件）——对应 Bullet 的
   `live_game::has_entered_game`（`lcuConnector.hasEnteredGame()` 实现，嵌套/扁平两种
   字段形态都兼容）；
3. 报告完成后**再等 5 秒**（加载屏刚结束游戏可能还在做收尾读取），把原始字节还回去；
4. 兜底：等不到报告（LCU 没连上等）就在游戏进程出现 **3 分钟**后直接还原；
   游戏没报告就提前退出（加载页崩溃/直接关掉）则立刻还原；
5. 还原失败（游戏占着文件 / 探针抛异常）不丢记录：**按 `RESTORE_RETRY_MS`（30 秒）
   重试**——局内按这个节奏再来，游戏退出后没在跑时也按这个节奏再来，直到成功或取消。
   一局结束的 `stop()`（幂等）与下次启动的 `recoverAtStartup()` 仍是兜底。
   **2026-12-29 修**：以前失败一次就放弃（`break`），留给 `stop()`/下次启动收尾——
   实测补丁整局留在盘上（Vanguard 完整性违规），退出重连后客户端加载到带补丁的 WAD，
   皮肤「还在」。探针卡死（LCU 请求不返回）也会把兜底计时停掉：现在超过 10 秒当
   「没进入」并弃用探针（`PROBE_TIMEOUT_MS`），兜底照走。启动恢复时若补丁仍生效且
   游戏在跑（上次退出没还原），补武装对局中还原监视。全链路（武装 / 触发 / 还原结果）
   落盘 `%TEMP%\lol-skin-cache\wadalign\debug.log`——以前日志只进页面抽屉，关掉就没了。
6. **局内写回用 apply 时保留的句柄**（2026-12-29 晚修，「被占用」的根因）：游戏整局占着
   自己 WAD 的句柄（Bullet 原话：`the game is already running and holds its WAD files open;
   an on-disk patch is only written before the game starts`），而 Windows 的共享检查只在
   `CreateFile` 时做——局中「新开写句柄」必吃共享冲突，游戏退出才成功（实测：局内每 30 秒
   报一次「被占用」，退出后一次成功）。现在 `PatchStore.apply()` 写完后句柄不关，保留到
   还原完成（`held` 表）；对局中还原走保留句柄写回，时间戳用 `futimesSync`（`utimesSync`
   新开句柄同样被挡）。对应 Bullet #100 的「the prepared copies stay open until the game
   exits」。还原失败时具体原因（WAD 名 + errno/message）记在 `store.lastError` 并进日志页，
   不再只猜一句「被占用」。

**效果**：皮肤在对局加载时被读进内存，磁盘文件在对局开始几秒内回到原始字节——
Vanguard 对局剩余时间的扫描看到的都是游戏自己的文件。附带的好处：**对局进行中关掉
本程序不再让本局皮肤失效**（补丁早已还原；旧行为见 README「运行环境注意事项」）。

**已知限制**（与 Bullet 一致）：断线重连回同一局不会重新武装，重连后是原皮肤；
重连前重新点一次「使用皮肤」即可恢复。

---

## 5. 改了什么

### 5.1 新增（`electron/wadalign/` + 两个门面）

| 文件 | 行数 | 职责 | 对应 Rose |
|---|---|---|---|
| `wad.ts` | 228 | WAD v3 头/目录、跨帧解压、`makeFrame`、`detFiller`、目录缓存 | `wad.py` |
| `xxh3.ts` | 501 | XXH3-64/128 的 BigInt 实现（无第三方依赖） | —（Python 用 `xxhash`） |
| `xxh3-align.ts` | 582 | 32 字节闭式反解、三种窗口、`prefixBudget` | `xxh3_align.py`、`wad.py` |
| `propbin.ts` | 616 | PROP v3 容器读写（BIN 的最小改动） | `propbin.py` |
| `bintree.ts` | 1219 | 对象树解码/编码、路径字符串改写 | `bintree.py` |
| `textures.ts` | 298 | TEX→DDS、BGRA8→DXT5 | `textures.py` |
| `build.ts` | 1493 | `PatchBuilder`、`ChunkMaker`、`readPackage`、`buildPatch` | `build.py` |
| `mods.ts` | 2425 | 通用 mod 规则（借槽、BIN 拆分、bank/贴图/字体） | `mods.py` |
| `host_slots.json` | 3191 | 3185 个可借用的 Global 槽 | `host_slots.json` |
| `patch-store.ts` | 615 | 写补丁 / 还原 / 记录 / 原始字节包 | `patch.py` |
| `types.ts` | 46 | `Patch` / `WadPatch` / `SlotPatch` | `build.py` 的 dataclass |
| `electron/export/wadalign-injector.ts` | 194 | 后端门面：`applySkins/stop/shutdown/recoverAtStartup` | `core/backend.py` |
| `electron/export/injection-backend.ts` | 31 | 配置读写 `INJECTION_BACKEND` | — |

### 5.2 修改（接线）

| 文件 | 改动 |
|---|---|
| `electron/const/index.ts` | 新增 `INJECTION_BACKEND`、`InjectionBackend = 'wadalign' \| 'ltk'`、默认 `wadalign` |
| `electron/export/index.ts` | `injectSkin` / `loadSkins` 按后端分派；新版放不下时自动回退 LTK；`shoutDownModTools` 两个后端都停；导出 `getInjectionBackend` / `setInjectionBackend`（IPC 名一致） |
| `electron/export/shutdown.ts` | 退出时 `Promise.all([ltfInjector.shutdown(), wadAlignInjector.shutdown()])` |
| `electron/http/connect-league-legends.ts` | 一局结束还原；状态位取并集 |
| `electron/main/index.ts` | `createWindow()` 之后 `recoverAtStartup()` |
| `electron/utils/wad-hash.ts` | 抽出 `wadPathHashBigInt`（目录要 u64 数值形态） |
| `src/view/components/config-page.vue` | 「注入方式」下拉 + 说明 tooltip |
| `src/hooks/use-global-state.ts`、`src/view/hook/use-feature.ts`、`src/utils/business.ts` | `injectionBackend` 状态、启动时读取、`f_getInjectionBackend` / `f_setInjectionBackend` |
| `package.json` | `wadalign:build`（esbuild 打测试包）、`wadalign:test` |
| `AGENTS.md` | 第七节：架构、范围、限制、测试 |

新增/修改合计约 **13 650 行**（`git show --stat`）。

### 5.3 测试（`test/wadalign/`）

| 文件 | 内容 |
|---|---|
| `xxh3.test.mjs` | XXH3-64/128 与参考向量（含 0 长、跨块、跨 stripe） |
| `xxh3-align.test.mjs` | 解算器：随机前缀/长度下「解完校验和必须命中」 |
| `propbin.test.mjs` / `bintree.test.mjs` | PROP 容器与对象树，与 Python 逐字节一致 |
| `textures.test.mjs` | TEX→DDS、DXT5 编码/解码往返 |
| `patch-store.test.mjs` | 写入 → 还原 → 再写入；半途失败；记录丢失 |
| `mods.test.mjs` | 13 个真实包与 Python **逐槽对拍**（§10.2） |
| `build.e2e.mjs` | 一个真实包端到端：长度 / 校验和 / 解压 / 与 Python 槽几何 |

---

## 6. 模块详解

### 6.1 `wad.ts`：只读 + 造形状正确的字节

- `parseToc` / `headAndTocOf` / `cachedToc`：目录解析，按「头 + 目录字节的 sha1」缓存
  （`Global.wad.client` 有 ~6.8 万项，解析是构建里的大头）；
- `decompress`：**必须跳过 skippable 帧**（`0x184D2A50..5F`），否则会把填充当成内容多解一截；
  type 4 的多帧用 `zstdFrameEnd` 逐帧切分再解；
- `makeFrame`：`zlib.zstdCompressSync`（Electron 42 = Node 24 自带 zstd，不引原生依赖）；
- `detFiller`：SHA-256 计数器流，构建结果可逐字节复现；
- `holdsPatch`：一个 zstd 帧后面紧跟 skippable 帧 = 这里还留着我们的补丁（用来识别
  「上次没还原」的游戏文件）。

### 6.2 `xxh3.ts`：为什么要自己写

Python 侧用 `xxhash` 的 C 扩展；Node 没有内置 XXH3，而 `BigInt` 做的 64 位运算足够快，
且**没有任何原生依赖**（打包、跨机器都省事）。为了保证正确，它导出的是底层原语
（`accumulate512`、`scrambleAcc`、`kSecret`…），`xxh3-align.ts` 直接复用同一份，
测试里与参考向量比对 562 项。

### 6.3 `xxh3-align.ts`

见 §3.3/§3.4。对外只有四个入口：

```ts
chooseConstruction(prefixLen, totalLen)   // 'tail' | 'block' | 'last32' | null
solveXxh3_64Suffix(prefix, totalLen, target, filler)  // 解最后一段
solveXxh3_64AtBlock(buf, target, solveBlock)          // 解指定完整块（未压缩 bank 用）
prefixBudget(csz)                          // 前缀最多能有多长
```

### 6.4 `propbin.ts` / `bintree.ts`：改 BIN 而不破坏其余字节

皮肤包里的 `.bin` 是 PROP v3 容器（对象表 + 二进制 blob）。需要改动的地方只有两类：

- **路径字符串**（`replacePropStringValues`）：把 BIN 里写死的旧路径换成新路径；
- **对象搬家用到的重定向**（`bintree.ts` 的 `rewritePaths`）：通用规则把对象搬到借来的槽时，
  要改对象里的路径哈希。

两个模块都做到「不动的地方字节完全不变」——这是能塞进原槽位的前提。

### 6.5 `textures.ts`

通用规则偶尔要写贴图，但游戏槽里存的是 DDS。`texAsDds` 把 `TEX`（BGRA8/DXT5）转成
DDS 头 + 数据；`bgraTexAsDxt5` 在必须压成 DXT5 时才重编码。测试里 12 项往返一致。

### 6.6 `build.ts`：放置与出补丁

- `readPackage(path)`：读 zip/`.fantome` 里所有 `*.wad.client`，按 `WAD/`、`WAD_<layer>/`
  排序；用「哪个英雄的 `skins/skin0.bin` 路径哈希在里面」认出英雄；认不出抛 `NotASkin`。
- `PatchBuilder`：
  - `add(pkg)`：**只接受皮肤包**；有 GameData 直接整包拒绝；先试皮肤规则 `placeSkin`，
    放不下再用 `mods.place`（通用规则）；失败回滚到调用前的状态，返回 `false` 并打日志；
  - `placeSkin/place`：皮肤包里的各类文件（§7.1）；
  - `patch()`：逐 WAD 打开、复核每个 chunk（长度 + 校验和）、读原始字节、
    算 `origDigest/newDigest`、检查槽还是游戏自己的字节（`holdsPatch` → `GameFilesPatched`）、
    检查同 WAD 内 chunk 不重叠；按 Global → 其它 → 英雄 排序。
- `ChunkMaker`：见 §3.5；带内存缓存（键 = 压缩级别 + 槽几何 + payload 摘要）。
- `buildPatch(pkgs, finalDir, mapId, { mods })`：一个包都放不下时返回 `null`。

### 6.7 `mods.ts`：通用 mod 规则

皮肤规则要求「网格能塞回它自己那一格」；自带大网格/新路径的包靠这里的规则：

1. 读包里的每个文件，按路径哈希找游戏里**自己**的槽；
2. 放不下（或路径不存在）→ 从 `host_slots.json` 的 3185 个 Global 闲置槽里借一个大小合适的；
3. 把 BIN 里指向原路径的对象/字符串**改指**到借来的槽（`bintree.rewritePaths`）；
4. BIN 太大放不进一个槽 → 切成几份借多个槽，写一个 stub 串起来；
5. bank / 字体 / 贴图各有自己的处理（改 bank id、重指向、TEX→DDS）；
6. 包里声明了 GameData → `UnsupportedGameData`（**整包拒绝**，不静默丢编辑）。

### 6.8 `patch-store.ts`：四条不变量

1. **先记录、后改文件**（原始字节 + `applied.json` 先 fsync）；
2. **写：宿主先、英雄最后；还原：反过来**，中途失败就停；
3. 每个 WAD 写前校验「字节数 + 头/目录 sha256」，每个槽校验「仍是游戏自己的字节」；
4. 写游戏文件时**不 fsync**（游戏读页缓存就够，断电靠记录还原），还原时才 fsync 并复核。

被占用（`EPERM/EACCES`）会按 250 ms 重试到超时，然后抛 `WadLocked`。

### 6.9 `wadalign-injector.ts`

门面，只做「时机」和「地图」两件事：

- 地图：注入时从 LCU 读当前对局的地图（`queue.mapId`，`setMapIdSource` 注入）优先按它建；读不到
  （大厅/没开局/未连接）才退回 `[11, 12, null]` 阶梯（召唤峡谷 → 嚎哭深渊 → 不知道地图）；
- 所有失败都翻译成中文原因返回给 UI（§11）；
- `fallbackToLtk`：**包本身没问题、只是新版放不下**（`patch === null`）时置真，调用方自动改用 LTK。

### 6.10 配置与界面

- 配置键 `INJECTION_BACKEND`，值 `wadalign` / `ltk`，**缺键或非法值一律回退 `wadalign`**，
  老配置不用迁移；
- 界面：「设置 → 皮肤设置 → 注入方式」，两个选项
  `WAD 对齐（新版，默认）` / `LTK Manager（旧版）`，改动立即写配置，**下一次注入生效**；
- IPC：`getInjectionBackend` / `setInjectionBackend`（`export/index.ts` 重新导出，
  名字即 IPC 名）。

---

## 7. 放置规则：皮肤包到底被放到哪

### 7.1 皮肤规则（`placeSkin` → `place`）

| 包里的文件 | 放法 |
|---|---|
| `data/characters/<英雄>/skins/skin0.bin` | 必需（没有它就不是皮肤包）；先改写里面的路径，再放进 Global 槽（太大就切 1..4 份），英雄 WAD 里只放一个**指向这些分片的 stub** |
| `*.skn`（网格） | 放回**它自己**那一格；变大了先 `trimSknToFit`（把最后一个有几何的子网格清零），还放不下就走通用规则 |
| 没被引用的 `PROP`（自己的 BIN） | 先试自己的槽；放不下就切块借 Global 槽 + stub 链接 |
| 被引用的 `PROP`（含动画 BIN） | 借一个 Global 空槽，`padPropExact` 到槽的 `usz`，再把引用处的路径**改指**过去 |
| `*.bnk`（音效） | 依次试：自己 WAD 的槽 → 本英雄「这一局不播」的 `_events.bnk` 槽 → 地图的捐赠槽；都不行就 left out（播游戏原音） |
| 共享 bank / 地图 bank | 先放回它自己的 WAD 槽，否则借地图上的捐赠槽，并改地图 BIN 里的路径 |

> 「stub」是一个合法的 PROP v3：`PROP` + 版本 3 + 分片数 + 每个分片的路径 + 0 个对象。
> 游戏读到它会把分片串起来，等于读到了完整的 BIN——这也是「一个槽装不下就切几份」能成立的原因。

`trimSknToFit` 之外没有「缩放网格」这种补救——塞不进就说明这个包需要通用规则。

> **英雄 WAD 里有皮肤规则摆不了的文件 → 整包回退通用规则**（2026-12-20 修，31_5 Jade Chogath
> 载入界面崩）。皮肤规则只摆 `skin0.bin` / `.skn` / `PROP` / `.bnk`；英雄 WAD 里若还有摆不了的
> 文件（自带骨架 `.skl`、贴图、自定义动画——这类文件头常是「自身长度」的 u32 而不是 magic），
> `place` 会先收集、非空就抛 `PackageError`，让整包回退通用规则去摆。对应 Rose `build.py:1289`
> 的 foreign 检查，但**放宽**到「任何摆不了的文件」（Rose 只认 `r3d2*`/`DDS`/`TEX` 那几种 magic，
> 拦不住 31_5 这种 `.skl` 头是 `d0 22 00 00` 的包）。不这么做的后果：网格被 `trimSknToFit` 裁剪
> 硬塞进小槽、骨架被悄悄丢掉，游戏载入时拿到「裁剪过的网格 + 游戏自带骨架」不匹配，直接退出。
>
> 另注：31_5 当时包本身也被构建出过一次**错位包**（网格 `.skn`/`.skl` 摆到两条 TFT 贴图路径的哈希、
> 包只剩 8 条），那是构建侧的瞬时状态、重建即修复，跟上面的注入回退是两回事，别混在一起查。判断
> 错位：dump 包 WAD TOC，网格条目的哈希应等于身份 bin `skeleton`/`simpleSkin` 引用路径的 `pathHash`。
> 2026-12-20 游戏内验证通过。

### 7.2 通用规则（`mods.place`）

见 §6.7。**这是绝大多数包真正走的路**：13 个真实包里只有 1 个（Galio `3_4.zip`）
能靠皮肤规则直接放下，其余 12 个都靠借 Global 槽 + 改 BIN 路径。

### 7.3 地图 ID：先读实际地图，读不到才退阶梯

地图 ID 只影响两件事：

- 借哪张地图的 `_events.bnk` 槽（放事件音效）；
- 要不要改那张地图的 BIN。

注入时先从 LCU 读当前对局的地图（`gameData.queue.mapId`，`connect-league-legends.ts` 用
`setMapIdSource` 注入给注入器），读得到就**优先按它建**；之后才按 `[11, 12, null]` 阶梯
兜底（召唤峡谷 → 嚎哭深渊 → 不知道地图）。读不到（大厅 / 没开局 / LCU 未连接）时整个阶梯
就是兜底。

**游戏只加载这一局正在打的图的 WAD**（Rose `mods.py`："Another map's WADs are not loaded in
this game"）。所以按别的图建补丁，借进那张图 WAD 的音效 bank 不会被加载，技能音效就没了。
海克斯大乱斗（内部代号 KIWI，queueId 2400/3270，地图 12）以前硬编码按 `[11, 12, null]` 阶梯
先试召唤峡谷 11 建：塞不进英雄 WAD 的音效 bank 借进了 Map11 的 `_events.bnk` 槽，而这局游戏
只加载 Map12，借出去的 bank 不在里面——技能音效听不到（2026-12-20 修，`setMapIdSource`）。

借错了图**顶多少个音效，不会写坏**（槽仍然是长度和校验和对得上的字节）；`null` 表示
「不知道地图」，此时跳过借地图槽的 bank。

### 7.4 路径改写

被搬家的对象，游戏要靠 BIN 里的路径去加载。所以搬家同时要把 `skin0.bin` / 地图 BIN 里
写死的旧路径（大小写不敏感、`/vo/en_us/` 还要展开成 11 个语言）改成新路径，
必要时连路径哈希一起改（`bintree.rewritePaths`）。

---

## 8. 安全与一致性

| 保证 | 做法 |
|---|---|
| 不写坏游戏 | 每槽写完前自检；`patch()` 再复核一遍；`PatchStore` 写前再复核 |
| 能撤回 | 写前落盘原始字节 + 记录；还原逆序；失败保留记录 |
| 不误伤游戏更新 | 记录/补丁带「文件大小 + 头目录 sha256」，对不上就放弃 |
| 不重叠 | 同一 WAD 内按 `off` 排序后检查区间 |
| 不留中间态 | 写宿主先、英雄最后；还原反过来 |
| 不碰头/目录 | `PatchStore` 只 `write` 槽区间 |
| 不覆盖别人的补丁 | `holdsPatch` 检测到残留 → `GameFilesPatched`，提示修复游戏 |
| 幂等 | 还原时先读、已经是原始字节就跳过 |

所有测试与开发操作都只在 `%TEMP%` 的副本上做；**不往游戏目录或用户数据目录写**。

---

## 9. 范围与限制

- **范围：皮肤包 + 通用 mod**（用户 2026-12-10 二次确认）。没有英雄 `skin0.bin` 的包
  （地图/地形、字体、播报、界面…）不再报错，交给通用 mod 规则按路径哈希摆放；
  日志里是一行 `not a champion skin package: placed as a mod`。`.modpkg` 仍然明确报错。
- **GameData 的 YAML 编辑不应用**：带 `META/game_data/*.yaml` 或 `info.json` 里
  `Layers[].GameData` 的包**照摆文件**，只记一条
  `its GameData edits are ignored (only its files are applied)`——
  以前是整包拒绝，结果连改地形的皮肤都进不来。要真正应用那些编辑得移植 `gamedata.py`。
- **`.modpkg` 拒绝**：`read_mod_files` 明确报错；若从 `add()` 走会更早被 `readPackage`
  判成「不是可读的皮肤包」。
- **未移植**：`plans.py`（放置缓存）、`objindex.py`（对象索引）、`gamedata.py`（YAML 编辑）、
  `.ptch` 覆盖文件。前两个只影响速度，后两个对应上面的限制。
- **zstd 帧差异**：Node 的 zstd 与 Python `zstandard` 压出来的帧长度不同，所以
  「槽字节」不可能逐字节相同；对拍比的是**槽几何 + 解压后的内容**（§10.2）。
  在槽预算临界处，选槽可能与 Rose 分叉。
- **地图未知**：见 §7.3。
- **游戏在跑不能写**：`applySkins` 会直接拒绝；`shutdown` 会留着补丁等下次启动还原。
- **断线重连不恢复皮肤**（与 Bullet #100 的已知缺口一致）：对局中还原把文件还回去之后，
  重连回同一局读到的是游戏自己的文件（原皮肤）。重连前重新点一次「使用皮肤」即可。
- **不做 LTK 的 skinhack 检查**（wadalign 下）：`skin-check.ts` 那套名字扫描只在 LTK 的
  patcher 里有意义，`injectSkin` / `loadSkins` 在 wadalign 下直接跳过；生成包时也不再为了
  过检查做额外处理——`skin-rebase.ts` 的网格**原样复制**（不再加 `null_bone`／多顶点），
  `load-skin-data.ts` 也不跑名字扫描。`.check.json` 会记 `backend`，wadalign 生成的包切回
  LTK 时按「旧包」重新生成，注入前也会被 `builtForOtherBackend()` 拦下（否则 patcher 会判
  skinhack，用户只看到「没挂载成功」）。

---

## 10. 验证

### 10.1 单测

```
npm run wadalign:test
```

| 套件 | 结果 |
|---|---|
| `xxh3` | **562 checks / 0 failures**（280 组用例） |
| `xxh3-align` | **20 234 checks / 0 failures**（每个随机长度/前缀都验证「解完命中目标」） |
| `propbin` / `bintree` | 64 个 fixture、713 个对象，与 Python 逐字节一致（`全部通过`） |
| `textures` | **12 checks / 0 failures** |
| `patch-store` | **5 checks / 0 failures**（写入 / 还原 / 中断 / 记录丢失） |
| `live-restore` | **9 组场景 / 0 failures**（完整路径 / 兜底 / 无探针 / 游戏提前退出 / 取消 / 重新 arm / 失败按重试间隔重试到成功 / 抛异常重试 / 探针卡死兜底照走，假时钟） |

最后全量运行（2026-12-10）：`EXIT=0`。
2026-12-20（加对局中还原后）：`live-restore`、`patch-store`、`native-buffer` 全过；
`xxh3` 的参考向量（`%TEMP%\xxh3-fixtures\cases.json`）与 `mods` 的 Python 基准
（`%TEMP%\rose-ref`）是 `%TEMP%` 里的历史产物，被清理后需先重新生成才能跑（见 §10.5）。

单跑某一个：

```powershell
node test/wadalign/build.e2e.mjs                 # 端到端（默认取皮肤库里的包）
node test/wadalign/build.e2e.mjs <包路径>        # 指定包
node test/wadalign/mods.test.mjs <包名过滤>      # 只比某几个包
```

### 10.2 与 Python 逐槽对拍（`mods.test.mjs`）

做法：同一个包，分别用 Rose 的 Python `PatchBuilder` 和本项目的 `buildPatch` 摆放，比较

- 每个 WAD 的**文件名、大小、头+目录的 sha256**；
- 每个槽的 **`(off, csz)` 列表**；
- 每个槽**解压后字节的 sha256**。

（不比槽字节本身：zstd 实现不同，帧字节本来就会不一样。）

2026-12-10 的结果：**13 个包全部一致，共 334 个槽**——`115_24` 26、`141_15` 18、`19_16` 52、
`201_24` 26、`21_69` 24、`236_72` 22、`24_42` 20、`3_4` 8、`517_24` 27、`59_5` 59、`68_3` 12、
`78_42` 25、`78_7` 15。基准 JSON 留在 `%TEMP%\wadalign-mods-check\ref-13pkgs-2026-12-10.json`。

> 那批包后来从皮肤库里删掉了，所以现在重跑会把它们记成 `SKIP`
> （`package is no longer in the skin library`），不再误报失败。

2026-12-10 21:45 游戏更新（`Global.wad.client` 大小变了），旧基准不再对应当前 WAD。
用当前库里的 5 个包（`21_69` / `54_10` / `59_5` / `67_11` / `68_3`）重新生成基准后重跑：
**5/5 一致，共 122 个槽**（24 + 10 + 59 + 17 + 12）。基准：
`%TEMP%\wadalign-mods-check\ref-game-2026-12-10b.json`（现在就是默认的 `ref.json`）。

### 10.3 端到端（`build.e2e.mjs`）

取皮肤库里的包（默认 `3_4.zip`，没有就取第一个；也可以 `node test/wadalign/build.e2e.mjs <包>`），
完整构建一份补丁，逐个槽断言：

```
槽长度 == csz
XXH3-64(槽字节) == 原槽校验和
解压(槽字节) 非空、内容符合预期
```

再和 Python 比槽几何。当前库（Vayne `67_11.zip`）的实际输出：

```
67_11.zip: champion=Vayne wads=5 skins=67_11.zip 1588ms
  Global.wad.client: 6 slot(s)
  Bootstrap.windows.wad.client: 1 slot(s)
  UI.wad.client: 1 slot(s)
  Vayne.wad.client: 8 slot(s)
  Vayne.zh_CN.wad.client: 1 slot(s)
total slots=17（长度/校验和/解压全部通过）
geometry: 5/5 WADs identical to Python
```

> 这个测试里 `build.ts` 与 `mods.ts` 会先打成一个 bundle：两份 `build.ts` 会让
> `instanceof FitError` 失效，通用规则里「换下一个槽再试」的分支就走不到。

### 10.4 游戏内

2026-12-10 用户实机确认：默认后端下皮肤在游戏里正常显示。这也是「游戏确实只校验槽」的
最直接证据。

### 10.5 重跑对拍

```powershell
# 用当前皮肤库重新生成 Python 基准（会覆盖 %TEMP%\wadalign-mods-check\ref.json）
& "$env:TEMP\rose-ref\Scripts\python.exe" "$env:TEMP\wadalign-mods-check\ref_place.py"

# 或者指定别的基准文件
$env:REF_JSON="$env:TEMP\wadalign-mods-check\ref-current.json"
npm run wadalign:test
```

依赖：`%TEMP%\rose-160`（Rose 源码）与 `%TEMP%\rose-ref`（含 numpy/xxhash/zstandard/yaml 的 venv）。

---

## 11. 排错

状态目录：`%LOCALAPPDATA%\lol-skin-ll\wadalign\`

| 文件 | 内容 |
|---|---|
| `applied.json` | 生效记录：WAD 路径/大小/头目录 sha256/时间戳/每个槽的 `(off,csz)` 与原始、新内容的摘要 |
| `applied.bin` | 记录里没进 pack 的原始字节（按 `orig_at` 索引） |
| `originals.pack` | 预构建补丁用的原始字节包，每条 `RWO1 + 摘要(16) + 长度(8) + 字节` |

| 现象 / 日志 | 原因 | 处置 |
|---|---|---|
| `找不到游戏的 DATA\FINAL 目录` | 游戏路径不对 | 设置里改游戏路径 |
| `游戏正在运行，等这局结束再换皮肤` | 游戏占用 WAD | 关掉游戏再换 |
| `left out …: not a skin package (this backend only injects skins)` | 包里没有英雄 `skin0.bin` | 这是其它类型 mod；用 LTK |
| `its GameData cannot be applied` | 包带 GameData 编辑 | 用 LTK |
| `no unused Global.wad.client slot fits …` | Global 槽借光了 | 这个包 left out；用 LTK |
| `still holds a patch (slot at N)` | 上次补丁没还原（记录丢了） | 客户端「修复游戏」；或删掉状态目录后修复 |
| Vanguard 完整性违规 / 退出重连皮肤还在（2026-12-29 实测） | 对局中还原失败一次就放弃，补丁留在盘上 | 已修（§4.3 第 5 条：失败按 30 秒重试到成功）；原因看 `%TEMP%\lol-skin-cache\wadalign\debug.log` |
| `the slot at N no longer holds the game's own bytes` | 游戏更新过 WAD | 等游戏更新完再试；必要时修复 |
| `left out <包名>: Argument must be a Buffer` | 打包后某个依赖把 `global.Buffer` 换成了 polyfill，和 zlib/adm-zip 的原生 Buffer 混用 | 已修：wadalign 各模块显式 `import { Buffer } from 'node:buffer'`（`native-buffer.test.mjs` 回归） |
| `a patch is already applied: restore it first` | 上一份补丁还没撤 | 点「停止注入」，或重启程序触发恢复 |
| `the saved original bytes are gone` / `damaged` | 状态目录被删/被破坏 | 客户端「修复游戏」 |

手动还原：正常途径是重启程序（`recoverAtStartup`）或点「停止注入」。**不要直接删
`applied.json`**——删了它就不知道往槽里写回什么了；确实要删，先确认游戏文件已经修复。

日志前缀统一是 `[WADALIGN]`。

---

## 12. 后续可以做的

| 项 | 价值 | 代价 |
|---|---|---|
| 移植 `gamedata.py` | 支持带 GameData 的包 | 中（YAML → BIN 编辑） |
| 移植 `plans.py` / `objindex.py` | 构建更快 | 低（只影响速度） |
| `.ptch` 覆盖文件 | 覆盖而非替换 | 中 |
| 地图/字体/播报类 mod | 已放开：`add()` 里没有 `skin0.bin` 的包直接走通用规则（未实机验证） | 低 |
| 预构建补丁（`keepOriginals`） | 注入更快 | 已有基础设施，缺上层 |

---

## 附录 A：常量与哈希

| 名称 | 值 / 算法 |
|---|---|
| 头大小 | 272 字节 |
| 目录项大小 | 32 字节 |
| 目录项数 | 头里 `0x10C`（268）处的 u32 |
| skippable 帧 magic | `0x184D2A50..0x184D2A5F` |
| 路径哈希 | 小写路径的 **XXH64**（种子 0） |
| 槽校验和 | 存储字节的 **XXH3-64**（种子 0） |
| 内容摘要 | **XXH3-128**，种子 `0x526F7365`（"Rose"） |
| PROP 名字哈希 | FNV-1a 32 |
| Wwise bank id | FNV-**1** 32（注意不是 FNV-1a），取小写文件名主干 |
| 槽类型 | 0 = 未压缩；3 = zstd；4 = zstd 多帧 |
| 解算最小长度 | `csz > 240` |
| 锁重试 | 250 ms |

## 附录 B：与 Rose 的差异

| 项 | Rose（Python） | 本项目 |
|---|---|---|
| zstd | `zstandard` 库，可选 `size_hint` | `node:zlib` 内置 zstd，无 `size_hint`（窗口自适应） |
| 文件时间戳 | `os.utime(ns=…)` 纳秒 | `fs.utimesSync` 秒级（只影响「看起来改了时间」） |
| `plans` / `objindex` | 有 | 未移植（只影响速度） |
| GameData | 读 YAML 并应用编辑 | 不应用编辑、文件照摆（§9） |
| `.modpkg` | 支持 | 明确拒绝 |
| 触发方式 | 后端类 + 前端调用 | 本项目用 `applySkins/stop/shutdown/recoverAtStartup` 贴合「点使用皮肤」 |
| 地图 ID | 上层传入 | 注入器从 LCU 读当前对局的实际地图（`queue.mapId`）优先按它建；读不到才退 `[11, 12, null]` 阶梯 |
| 失败回退 | 无 | `fallbackToLtk`：新版放不下自动改用 LTK |
| 还原时机 | 游戏退出后才还原（1.6.x 至今，Vanguard 完整性扫描仍会踢对局，issue #644） | **对局中还原**（Bullet #100）：游戏报告数据加载后几秒还回去（§4.3） |
| 「已加载」信号 | 无（等游戏退出） | LCU `/liveclientdata/allgamedata`（`allPlayers` 非空且 `gameTime>0`/`GameStart` 事件），对应 Bullet 的 `has_entered_game` |

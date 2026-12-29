# 技术说明：海克斯大乱斗游戏内评级（Blitz DLL 渲染器）

> 状态：**已实现、已在游戏内验证**（2026-12-29，第六次真实对局通过：海克斯弹出时三张卡上
> 直接出现 S/A/B/C/D 评级徽章，整局保持）。
> 原理一句话：把 Blitz.gg 自己的覆盖层 DLL 注入对局进程，用 Blitz 自己的 IPC 协议喂数据，
> DLL 自己读游戏 UI 状态树、把评级画在当前弹出的选项上——「高亮当前选项」白送。
> 本文只讲移植进本项目之后**实际是怎么工作的**；功能沿革与用户侧设置见 AGENTS.md §8/§8.1。

**目录**：1 概括 · 2 数据流 · 3 注入链路 · 4 消息协议 · 5 数据源与缓存 · 6 配置 ·
7 生命周期与清理 · 8 排错 · 9 踩过的坑 · 10 测试

---

## 1. 一句话概括

英雄锁定后，本项目找到本机 Blitz 安装目录，加载它的 `blitz_core.node`（IPC/注入原生模块），
把 Blitz 的 `blitz-overlay.dll` 注入 `League of Legends.exe`，然后按 Blitz 的顺序发三种
flatbuffers 消息（offsets「1000」→ 评级「1004」→ 设置「1001」）。DLL 收到后自己读游戏 UI
状态树（`ClientStates/Gameplay/UX/LoL/Kiwi/KiwiAugmentSelection/...`），在海克斯大乱斗（KIWI，
queueId 2400/3270）弹出三选一海克斯时，把每个选项的评级（tier 1=S、2=A、3=B、4=C、5=D）
画在卡片上。

三个关键事实：

- **DLL 不随包带**：借用本机 Blitz 安装（默认 `%LOCALAPPDATA%\Programs\Blitz\resources\binaries`），
  我们只用它的 `blitz_core.node` + `safe_x64_injector.exe` + `blitz-overlay.dll`；
- **Blitz.exe 自己在跑时不注入**（用它的覆盖层，避免两个 DLL 打架）；
- **失败不弹窗**：Blitz 没装 / 注入超时 / 没有该版本的 offsets → 本局没有游戏内评级，
  原因只进 debug.log（设置页「海克斯推荐」的状态行也显示）。2026-12-29 起一期自己的
  透明覆盖层窗口已移除（用户拍板），Blitz DLL 是唯一渲染路径。

---

## 2. 数据流

触发链：`gameflowMonitor`（LCU）发现 KIWI 队列 + 英雄锁定（`champion-selected` 带 queueId）
→ `loadChampionTiers()` 拉该英雄评级表 → `blitzRenderer.sendForChampion()`：

1. 找 Blitz 安装目录、`createRequire` 加载 `blitz_core.node`（§3.1）；
2. `CreateIpcProducer('blitz-to-game')`，每 **2 秒**发 1 字节心跳（对应 Blitz 的
   `HEARTBEAT_DISPATCH_INTERVAL`）；`CreateIpcConsumer('game-to-blitz')` 等 DLL 的 1 字节 ack；
3. `waitForGameProcess`：每 2 秒轮询、最长 **5 分钟**——英雄锁定发生在选人阶段，这时游戏
   进程往往还没启动（全员锁定 + 确认后才拉起）；
4. `waitForWindowReady`：等窗口「稳定可见 ≥2 秒 + 可响应 ≥1 秒」再注入，最长 2 分钟，
   超时照常注入（注入重试兜底）——过早注入会让 DLL 提前钩 dxgi、拖慢游戏载入；
5. `ensureInjected`：起 `safe_x64_injector.exe <pid> <dll> false all dxgi.dll,ws2_32.dll`；
   非零退出重试 **3 次、间隔 5 秒**；注入器退出码 0 后再等 ack，最长 **60 秒**；
6. 按顺序发：offsets（「1000」）→ augments（「1004」）→ settings（「1001」，arenaAugments=true）；
7. 状态 `ready` → 启动 `gameExitWatch`
   （每 2 秒查游戏 pid，**进程退出才清理**，§7）。

渲染器状态机：`off / unavailable / idle / waiting / injecting / ready / failed`。
`waiting` = 英雄已锁定但游戏进程还没启动（设置页提示「等待游戏启动…」）。
并发触发（英雄锁定 / `InProgress` 相位 / LCU 重连）在渲染器里合并：同英雄复用在途结果、
异英雄等在途跑完后用最新数据再跑——消除同一份数据发三遍。

---

## 3. 注入链路

### 3.1 安装目录与原生模块

`findBlitzBinDir()`：环境变量 `LSS_BLITZ_BIN_DIR` 优先，然后依次
`%LOCALAPPDATA%\Programs\Blitz\resources\binaries`、`%ProgramFiles%\Blitz\resources\binaries`、
`%ProgramFiles(x86)%\Blitz\resources\binaries`；校验 `blitz_core.node` 与
`safe_x64_injector.exe` 都在才算有效。加载用 `createRequire(import.meta.url)` 直接 require
`blitz_core.node`（Blitz 的 Electron 原生模块，不依赖 Blitz 进程在跑）。

`blitz_core.node` 用到的导出：`findProcessId` / `getProcessVersion` / `getProcessTimestamp` /
`GetWindowInfo` / `checkWindowResponsiveness` / `CreateIpcProducer` / `CreateIpcConsumer` /
`SendIpc` / `DeleteIpcProducer` / `DeleteIpcConsumer`。

### 3.2 IPC 通道与 ack

- 通道名与 Blitz 一致：生产者 `blitz-to-game`（我们发），消费者 `game-to-blitz`（DLL 回传）；
- 注入成功后 DLL 会发 **1 字节**消息 = 注入确认（对应 Blitz gameManager 的 ack 检测：
  `byteLength === 1`）；非 1 字节的回传是 DLL 的 flatbuffers 状态消息（如「200」SAVE_SETTINGS
  ——DLL 把收到的设置原样回显确认），我们只记长度、不解析；
- DLL 的覆盖层会话靠**心跳活性**维持：DLL 内部字符串 `Heartbeat IPC Disconnected.` /
  `NewFrame(): ClearActiveID() because it isn't marked alive anymore!` ——心跳一断就把当前
  高亮/评级清掉。所以清理必须以「游戏进程退出」为准，不能轻信 LCU 相位抖动（§7、§9）。

### 3.3 注入器与重试

`safe_x64_injector.exe <pid> <dll> <foreground=false> <waitMode=all> <modules=dxgi.dll,ws2_32.dll>`：
注入器会等目标进程加载这两个模块（模式 all）。游戏刚起、渲染还没初始化时必失败——约 10 秒
超时、退出码 258（WAIT_TIMEOUT）、无输出。所以**注入器非零退出就重试**（3 次、间隔 5 秒），
配合 §2 的窗口就绪门槛避免过早注入。

Blitz 对 elevated 的游戏进程走 `safe_x64_injector_ui.exe`（UIPI 注入器，要 UAC）；我们只把
`isElevated` 记进日志、不走那条路——若日志显示 elevated=true 且注入失败，再补。

### 3.4 DLL 选型

照 Blitz 的 `dllToInject`：游戏版本 < 16.24 → `blitz-overlay-old.dll`，否则
`blitz-overlay.dll`（classic）。beta 的 `blitz_league.dll` 只有 opted-in 用户用，不移植。

---

## 4. 消息协议（flatbuffers，与 Blitz 逐字节一致）

库：`flatbuffers` **25.1.24**（与 Blitz 相同）。注意该版本的 .d.ts 缺几个 Builder 方法
（`startVector`/`endVector`/`addFieldInt32`/`addFieldFloat32`）且 `addFieldInt8` 参数是 number，
`fb.ts` 里用 `BuilderExtras` 接口补声明 + 0/1 字面量（运行时方法都在）。

### 4.1 发送顺序与 identifier

| 消息 | identifier | 根表 | 内容 |
|---|---|---|---|
| offsets | `"1000"` | JsonCommand（字段 0 = rawText） | JSON 文本塞进表，identifier 写进 buffer 头部 |
| augments | `"1004"` | JsonCommand（同上） | 评级 payload 的 JSON 文本（§4.2） |
| settings | `"1001"` | Configs（36 字段） | 覆盖层开关（§4.3） |

**classic DLL 读 flatbuffers 消息，beta DLL 读桥接消息**（`bridge:blitz-to-game` 通道上的
`league_of_legends/blitz/set_arena_augments` 等）——Blitz lol/index.js `onInject` 的注释
（L491-492）写明了这点；我们注入的是 classic DLL，所以只移植 flatbuffers 这条路，桥接消息
不需要发。

### 4.2 「1004」评级 payload

对应 Blitz 覆盖层路由（blitz-desktop 3.0.41 `chunks_DPHY0-Jf2.js`）的 KIWI 分支构造代码，
`electron/recommend/blitz/payload.ts` 逐行移植：

- 每个海克斯**同时写三种键**，值都是 `{tier, pick_rate: 0}`：
  1. **图标基础名**：`iconLarge` 去扩展名、去 `Icon_Stat_` 前缀
     （正则 `/(?:Icon_Stat_)?(\w+)(?=\.(tex|dds|png)$)/`，如 `iamthejuggernaut_large.png` →
     `iamthejuggernaut_large`）；
  2. **`iconLargeHash`**：16 位哈希，与语言无关，是主匹配键；
  3. **`displayName`**：中文名——必须跟客户端语言一致，所以静态表按客户端语言取
     （`detectLocaleConfigFile` 读游戏语言配置），404 回退 `en_us`；
- KIWI 分支只读 tier（pick_rate 恒 0）；**不带 items**（装备评级只在标准 ARAM 分支发）；
- 静态表里没有 `iconLarge` 的条目跳过（连哈希/名字键都建不出来）；
- 顶层另有 `Logo`：英雄原画的**纯 base64**（`https://blitz-cdn.blitz.gg/blitz/lol/champion/<id>.png`，
  可选，拿不到就省略）。**必须去掉 `data:image/png;base64,` 前缀**——Blitz 发的是纯 base64
  （chunk 代码里 `.replace(/data:image\/png;base64,/gi,'')`），DLL 按纯 base64 解码；带前缀会
  解码失败、英雄头像不显示（2026-12-29 第七次实测踩过）。

DLL 侧的匹配：从 UI 状态树读当前弹出选项的图标资源/名字文本（`Augment_Icon_Large` /
`Augment_Name` 节点），任一种键命中即画出评级；查不到会打日志
`Invalid augment: <名字> ~ <哈希>`（§8 的排错关键）。

### 4.3 「1001」设置——坑最多的地方

`generateOverlaySettings(identifier, arenaAugmentsEnabled, gameResolution)` 逐字节复刻 Blitz
的 `generateOverlaySettings`：**Configs 36 个字段 + 14 张间接表全部显式写入**（Blitz 即使全关
也每张表都写），只有 arenaAugments 跟参数走、其余特性全关。两条铁律，都是真实对局踩出来的：

1. **间接表不能缺**：schema 里各表 `enabled` 的默认值是 `true`，DLL 读到 null 表会当「默认开」
   去初始化特性——第四次实测 `ward_recommended` 初始化抛异常、`quit_blitz_overlay` 把整个覆盖层
   退掉（注入后只活几百毫秒），还把游戏崩了（`%APPDATA%\Blitz\game_crash` 的崩溃报告：
   `0xc0000005`，栈顶全是 `blitz-overlay.dll` 帧）。
2. **标量不能靠 schema 默认**：flatbuffers 的 `addField*(id, value, defaultValue)` 在
   **value == defaultValue 时跳过字段**，而 `uiScale`/`bgTransparency`/`gameResolutionX/Y` 的
   schema 默认值**都是 0**（Blitz 生成 configs.js）。写 0.0/0/0 会让这三个字段全被跳过，DLL
   读到 uiScale=0 → 评级徽章缩成零尺寸/坐标映射失效 → **画了但看不见**（第五次实测：全程没有
   一条 `Invalid augment` 日志 = 查找全部命中，但屏幕上什么都没有）。所以必须显式写：
   - `uiScale = 1.0`（defaultValue 传 0.0 强制写入；Blitz 应用层默认也是 1.0）；
   - `bgTransparency = 85.0`（Blitz 应用层默认 85，schema 默认 0）；
   - `gameResolutionX/Y = 游戏窗口实际尺寸`（`BlitzDll.gameWindowSize()`；Blitz 发的是用户
     实际分辨率，schema 默认 0 会让坐标映射失效）；
   - 其余特性全关：int8 写 0（≠ schema 默认 1）才真的写进去、DLL 读到「关」。

---

## 5. 数据源与缓存

| 数据 | 地址 | 缓存文件（`%TEMP%\lol-skin-cache\recommend\`） | 有效期 |
|---|---|---|---|
| 评级表（每英雄，官方源） | 两个 JSON 接口（见 `electron/recommend/kevxo.ts`）：先 `https://kevxo.com/data/meta.json` 拿数据版本指针 `version`（每日更新），再 `https://kevxo.com/data/<version>/pages/champions/<id>.json` 拿该英雄的海克斯评级数组 | `kevxo-champion-<id>.json` | 6 小时；抓取失败回退过期缓存；该英雄没数据回退 Blitz |
| 评级表（每英雄，Blitz 源） | `https://data.v2.iesdev.com/api/v1/query_objects/prod/lol/aram_mayhem_champion?champion_id=<id>`（免登录） | `blitz-champion-<id>.json` | 6 小时；抓取失败回退过期缓存 |
| 静态海克斯表 | `https://utils.iesdev.com/static/json/lol/mayham/<patch>/augments_<locale 小写>`（每 patch/语言约 244 条） | `blitz\mayham-augments-<patch>-<locale>.json` | 7 天（与 Blitz 一致）；404 回退 `en_us` |
| offsets 版本表 | `https://blitz-native.blitz.gg/stage/prod/version.json` | `blitz\version.json` | 1 小时 |
| offsets 文件 | 同 base + 表里的 `file`（如 `global_16_24_846_9498.json`） | `blitz\offsets-<version>.json` | 永久（版本不可变）；抓取失败回退缓存 |

- 响应形状：Blitz 评级表是 `{data: [{data: {augments: {<augmentID>: {tier}}}, patch, dt}], meta}`
  ——**双层 data**（`data[0].data.augments`），与 Blitz 存取的一致；海克斯 ID 与腾讯
  `augmentID` 同一套 ID 空间（实测 146/146 重合），不用做名称映射；kevxo 官方源也是同一套
  ID（2026-12-29 换源；`augments[].stats.grade` 评级字母 S/A/B/C/D 直接映射 tier 1-5）；
- offsets 服务器选择：按游戏版本号查表，**china 优先（国服客户端）、没有回退 global**
  （实测 2026-12-28：china 表是空的、global 有 17 个版本）；
- 游戏版本取 `blitz_core.getProcessVersion('League of Legends.exe')`（如 `16.24.846.9498`）；
  patch：Blitz 评级表响应里有 `entry.patch`（优先用）；kevxo 官方源用 meta.json 的
  `assetVersion`（如 `16.24`，与静态表目录名一致）——注意 meta 里另一个 `patch` 字段
  （`26.24`）是 kevxo 自己的编号，与游戏补丁号对不上（26.24 实测 404），别用它；
  两个源都拿不到时从版本号前两段推（`patchFromVersion`）；
- 缓存都是纯派生物，不碰用户数据目录；`LOL_SKIN_CACHE_DIR` 可整体覆盖。

---

## 6. 配置（config.json，全部走 `electron/utils/json-config.ts`）

| 键 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `RECOMMEND_ENABLED` | bool | `true` | 总开关 |
| `RECOMMEND_SOURCE` | `auto` / `official` / `blitz` | `auto` | auto：官方优先、无则回退 Blitz（官方评级接口目前还没有数据） |

非法/缺键一律回退默认，老配置无需迁移（旧的 `RECOMMEND_RENDERER` / `RECOMMEND_OVERLAY_POS`
键不再读取，留着无影响）。**界面在设置页「海克斯推荐」标签**：启用开关 + 数据源下拉 +
Blitz 渲染器状态行（已生效 / 等待游戏启动 / 注入中 / 未生效+原因）；打开设置抽屉自动刷新。
开关总开关会实时把 DLL 覆盖层关掉/打开（重发「1001」设置，arenaAugments=false/true）。

---

## 7. 生命周期与清理

- **清理触发以游戏进程退出为准**：就绪后 `gameExitWatch` 每 2 秒查一次 pid，进程没了才清理
  （停心跳、`DeleteIpcConsumer`/`DeleteIpcProducer`）；
- 相位 `EndOfGame` / `PreEndOfGame` / `WaitingForStats` → 立即清理；
- 相位 `None` **只在游戏进程不在跑时**才清理——LCU 断线重连抖动时会报 `None` 但进程还活着，
  这时清理会停心跳、DLL 判定会话死亡并清掉评级（第三次实测踩过，§9）；
- 每个清理调用点都把触发来源（相位名 / 队列 id / 进程退出）记进 debug.log，再失败能直接
  定位 caller；
- DLL 随游戏进程卸载；下一局进程 pid 变了会重新注入；切到非 KIWI 队列同样清理；
- 应用退出：`dispose()` 幂等清理。

---

## 8. 排错

三份日志，按顺序看：

| 日志 | 位置 | 内容 |
|---|---|---|
| 我们的诊断日志 | `%TEMP%\lol-skin-cache\recommend\blitz\debug.log` | **UTC 时间**（本地 = UTC+8）；注入链路每一步：pid/版本/elevated/通道/注入器退出码与输出/ack/每次 SendIpc/清理触发来源；超 1 MB 清空重来 |
| DLL 自己的日志 | `%APPDATA%\Blitz\gpu_logs\League of Legends_<日期>.bz.log` | **本地时间**；排错第一站：`Received offsets` / `Received ArenaV2 data` / `Received settings`、`Map detected`、`game_running start`、各特性 init/`not inited`、`Invalid augment` |
| 崩溃报告 | `%APPDATA%\Blitz\game_crash\*.dmp` / `*.txt` | 异常码 + 调用栈（第四次实测靠它确认游戏是被 DLL 崩的） |

**关键判别法**（DLL 日志里有没有 `Invalid augment: <名字> ~ <哈希>`）：

- **有 `Invalid augment`** → DLL 找到了选择 UI、但键没对上：查静态表语言/patch、键构造
  （图标基础名/哈希/名字三键）；个别新内容不在静态表里属正常现象（Blitz 自己的会话也有）；
- **一条 `Invalid augment` 都没有 + 没评级** → 查找全部命中但画不出来：查「1001」的标量
  （uiScale 是否被跳过、分辨率是否为 0，§4.3）；
- **连 `Received ...` 都没有** → 注入/IPC 问题：看 debug.log 的注入器退出码与 ack；
- **DLL 只活几百毫秒**（日志很快 `quit_blitz_overlay`）→ 设置缺表触发特性初始化异常（§4.3 铁律 1）。

验证流程：**先退出 Blitz**（它的覆盖层与我们的注入不能同时跑），打一局海克斯大乱斗。

---

## 9. 踩过的坑（2026-12-28/29 六次真实对局验证）

| 次 | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 覆盖层只报「DLL 注入未确认」 | 文案笼统，无从定位 | 加全链路诊断日志 + 注入器重试 |
| 2 | 什么都没显示 | `champion-selected` 在选人阶段就触发，这时游戏进程还没启动，注入器根本没起 | `waitForGameProcess` 轮询（2s/5min）+ `waiting` 状态 |
| 3 | 注入成功但载入完成后没评级 | 局内相位抖动误触发清理、停心跳——DLL 会话靠心跳活性维持，一断就清掉评级；另外进程刚起 4 秒就注入拖慢载入 | `gameExitWatch`（进程退出才清理）+ `None` 相位只在进程不在跑时清理 + 窗口就绪门槛（稳定可见 ≥2s + 可响应 ≥1s） |
| 4 | 没评级 + 游戏崩溃 | 「1001」只写字段 14，其余 13 张间接表缺失 → DLL 当「默认开」初始化 ward、抛异常退出覆盖层并崩游戏（0xc0000005） | 全表设置：36 字段 + 14 张间接表全部显式写 |
| 5 | 一切正常但评级看不见 | flatbuffers 跳过 value==defaultValue 的字段；uiScale 等 schema 默认 0 → DLL 读到 uiScale=0，徽章缩成零尺寸 | 显式写 uiScale=1.0 / bgTransparency=85 / 实际窗口分辨率 |
| 6 | ✅ 评级正常显示 | — | — |

---

## 10. 测试

`npm run recommend:test`（esbuild 把纯模块打到 `test/.tmp/recommend/*.mjs` 再 node 跑）。
二期覆盖：flatbuffers 往返（identifier/JSON/arenaAugments 开关/ward·health 表在场/uiScale·
分辨率标量）、payload 三键构造（真实夹具：英雄 3 评级 × 实抓静态表）、offsets 表选择与缓存
兜底、静态表语言回退与缓存兜底。`core`/`renderer` 依赖 electron，真实注入效果靠游戏内验证。

# 给 AI / 协作者的操作约定

## 〇、改哪里：只有 lolskinsupport，Rose 只是参考

- 这个会话里的**所有代码修改都落在 `D:\projects\lolskinsupport`**；这就是我们的项目。
- `D:\projects\Rose`（以及安装目录 `D:\Program Files\Rose`）**只是参考实现**：
  可以去读、去 `git log/show/diff`、对照它的逻辑，但**不要修改它**、不要提交、不要动它的工作区。
- 从 Rose 抄逻辑时：移植到 TS 并适配本项目的目录结构 / 配置，注释里写清「对应 Rose 的哪个文件/提交」，
  不要把 Rose 的 Python 代码或运行时文件直接放进本项目。

## 一、用户数据：未经我确认，一律不许动

`%LOCALAPPDATA%\lol-skin-ll\` 是用户的真实数据，**不是测试场地**：

| 路径 | 内容 |
|---|---|
| `config.json` | 所有设置：游戏/皮肤/工具路径、皮肤目录后缀、**每个英雄上次选的皮肤（`HERO_SKIN`）**、语言监听、截图配置 |
| `overlay.json`、`overlays\` | 「皮肤使用中」记录 |
| `skins\` | 皮肤压缩包（3.9 GB，用户自己导入的） |
| `logs\` | 日志 |

规则：

1. **没有用户明确同意（一句「可以」），禁止写入、覆盖、删除、移动上面任何文件或目录。**
2. 确实需要改用户配置时，先说明四件事再动手：改哪个文件、改成什么、为什么、怎么回滚。
3. 写配置必须 **UTF-8 无 BOM**、先备份（`*.before-<原因>`）。不要用 PowerShell 5.1 的
   `Set-Content -Encoding UTF8`（会加 BOM，`JSON.parse` 直接抛异常）。
4. 测试 / 验证 / 复现一律用隔离数据目录（临时目录，或程序支持的数据目录环境变量），
   **绝不能指向真实的 `lol-skin-ll`**；测试里要用皮肤，复制一份到临时目录。
5. 「清理」「收尾」只允许动本程序自己创建的东西：本次导入的模组、自己启动的 LTK Manager、
   自己产生的临时文件。用户手动应用过的模组、历史记录，不在清理范围内。
6. 涉及默认值、清理/删除逻辑的代码改动，先说明影响再改。

## 二、已经踩过的坑（2026-11-15）

- 用 PowerShell 5.1 的 `Set-Content -Encoding UTF8` 写了带 BOM 的 `config.json`；
  `locale-watcher` 里的 `readConfig()` 解析失败返回 `{}`，紧接着 `setConfig()` 把整份配置
  覆盖成只剩 `LOCALE_WATCHER_ENABLED` —— 用户的 `HERO_SKIN`（165 个英雄的上次选择）、
  皮肤目录后缀、游戏路径全部丢失，表现为「明明有皮肤却提示请先下载英雄皮肤」「历史选中不回显」。
- 恢复方式：测试前 dump 过完整 `config.json` 快照，已按快照写回（UTF-8 无 BOM）。
- 代码修复已接线（2026-11-15）：`electron/utils/json-config.ts` 是唯一允许的配置读写入口
  （`readJsonConfig` / `writeJsonConfig` / `patchJsonConfig`）。新增代码**不要**再写
  `JSON.parse(readFileSync(configPath))` 或 `writeFileSync(configPath, ...)`。
  测试：`npm run config:test`。

## 三、base-skin / LTK 检查（2026-11-18）

- LTK 的 patcher 认 base 皮肤要过两道：**网格内容**和**名字**。规则在 LTK 的
  `crates/ltk-manager-problems/src/rules/bin_skinhack/mod.rs`（本机在
  `%TEMP%\ltk-src`，只读参考）。
- **补 16 个 0 字节没用**：patcher 比较「是不是别的皮肤的网格」时按对方文件的长度比前缀，
  追加的尾巴被忽略。必须真改内容 —— 我们的做法（照 Rose 1.5.9）是骨架加 `null_bone` 关节、
  网格加末顶点拷贝，见 `electron/export/skin-mesh.ts`。
- 名字也要换：`ChampionSkinName`、`TagEventList`、`BankUnits[].Name`、非 voiceOver 单位的
  事件名，见 `electron/export/skin-audio.ts`。patcher 的判定是「名字里出现
  `<hero>skin<n>`（n≠0）」的**子串**匹配，所以事件名的两种写法都要处理：
  `Play_sfx_<tag>_…`（tag 在第三段）和状态类 `Play_<tag>_<状态>` / `Switch_<tag>_<状态>`
  （tag 在第二段，例如 `Play_AkaliSkin102_Attack1_To_Idle`）。按段位置取 tag 会漏掉后者，
  Akali skin102 就是这么被 LTK 拒的（`otherSkinSegment()` 按段找标记，2026-11-19 修）。
- 音效别名（保住皮肤专属音效）：`electron/export/skin-banks.ts` 在皮肤自己的事件 bank 里
  补 base 名字的别名 Event，并删掉 base 事件 bank 里同 id 的 Event；bank 读写是
  `electron/export/bnk.ts`（照 Rose 的 `bnk.py`，没改过的 bank 必须逐字节写回）。
  bank 不搬到 base 路径（省体积），所以包里只多两个十几 KB 的事件 bank。
- 语音别名：语音 bank 在**语言 WAD**（`<英雄>.zh_CN.wad.client`）里，不能改，所以建一个
  语言无关的 sidecar bank（`..._basetag_events.bnk`，`flushSidecars` 统一产出），
  里面复制源事件的 Action、放 base 名字的别名；同一份皮肤的几个角色共用一个 sidecar
  （`createSidecarRegistry` 由调用方持有）。
- 改源文件**不要**用 PowerShell 的 `Get-Content`/`Set-Content` 改写（会把 UTF-8 读成 ANSI，
  整篇变乱码、中文串破坏语法）；用编辑工具或 `write`。
- 生成完会跑一次 **LTK 名字检查**（`electron/export/skin-check.ts`，规则同
  `bin_skinhack/mod.rs`，5 MB 文本约 0.2 ms）：结果写到 `<zip>.check.json`，
  `injectSkin` 注入前读它，`ok=false` 就不加载并提示换皮肤；`autoBuildSkin` 发现上次
  没通过会自动重生成。**别把这个检查去掉** —— 名字没换干净时包照样能生成，但一进游戏
  patcher 就会把整个 overlay 关掉，用户只看到「没挂载成功」（Akali skin102 就是）。
- 改完重建包后，可以先用 `%TEMP%\harness\check-ltk.mjs`（离线复刻检查规则）验证，再去游戏里试；
  音效再用 `check-audio.mjs`（事件都有 bank 提供）、`check-alias-actions.mjs`（别名 Action 一致）。
- 测试：`npm run mesh:test`、`npm run audio:test`、`npm run bnk:test`、`npm run banks:test`、
  `npm run rebase:test`、`npm run skincheck:test`。

## 四、生成皮肤的性能坑（2026-11-19）

单个皮肤从 19 s 压到 0.5 s 的关键，别改回去：

- **ritobin 一定要批量转**（`electron/export/ritobin.ts`）：每次起进程都有固定开销，
  一个皮肤里几个角色的 bin 要一次性转完。老 `ritobin_cli`（2025-10）更夸张 —— 每次启动
  都把 219 MB 的 `hashes.game.txt` 读一遍，5 KB 的 bin 也要 3.3 s。**2026-11-19 换成了
  `ritobin-tools` 0.2.3**（LeagueToolkit 官方的 Rust 版），按需读表，12 个 bin 只要 69 ms，
  而且能转 16.21 之后的新 bin —— 老的 `ritobin_cli` 遇到 Ahri `skin0.bin` 直接报
  `read_sections() / read_entries()` 错误。
- 新工具的参数：`convert <目标> [-r] --ext py`（bin→py）、`convert <目标> -r --to bin`
  （py→bin）；名字表用 `-H <目录>`（CDragon 文本表，`hashes.binfields.txt` 等），
  `--hashtable-dir <空目录>` 用来屏蔽 LTK 共享缓存（不屏蔽的话，装了 LTK Manager 的机器
  会解出所有名字，转出来的文本因机而异）。
- `-H` 表 = 「我们改写会用到的名字」（`RITOBIIN_NAMES`），三个固定文件名
  `hashes.binfields/bintypes/binentries.txt` 各写一份。少写一个就会出现「字段没被改名」
  这类静默错误（踩过：漏了 `championSkinId`，生成的 bin 与旧流程差 9 字节，LTK 可能判 skinhack）。
  改完一定要和旧流程比 **WAD 条目内容**（不是 zip 字节：zip 带时间戳会变）。
- **不要按英雄名猜角色目录**：安妮 WAD 里有 `annietibbers`、`jade_annie_tibbers`，猜会漏条目。
  `wad-index.ts` 的做法是拿 `hashes.game.txt` 里的皮肤 bin 索引 × WAD chunk 表求交集。
- 英雄 WAD 不用 `wad-extract.exe` 全解开（144 MB → 503 MB 落盘）。定向解包只要几十 KB，
  查不到就回退全量解包。
- 缓存都在 `%TEMP%\lol-skin-cache\`（纯派生物，别挪到用户数据目录）。
- 测试：`npm run ritobin:test`、`npm run wadindex:test`。

## 五、工具环境与自动构建（2026-11-19）

- 工具跟着安装包走：`native/tools` **直接进 git**（15 个文件 / 19.2 MB），
  `electron-builder.json5` 的 `extraResources` 把它拷到 `<安装目录>\resources\tools`。
  运行时用 `electron/utils/tools-path.ts` 的 `resolveToolsDir()` 找它（开发时是 `native/tools`）。
  **不需要用户点「初始化配置环境」了**：启动时 `ensureToolsConfigured()`
  （`electron/export/tools-env.ts`）把 `MOD_TOOLS_PATH` 指到随包那份，只迁旧的
  `%LOCALAPPDATA%\lol-skin-ll\tools\...`；用户数据位置（config.json / skins / overlays）没变。
- 工具里**不带**两个大文件（历史原因见下）：
  - `hashes.game.txt`（219 MB）：只用它筛「皮肤 bin 路径 + WAD 路径哈希」，结果就是随包的
    `skinbins-index.txt`（22662 条 / 1.32 MB）。读索引统一用 `resolveSkinBinIndexPath()`；
    游戏更新新增皮肤后，用 `npm run index:gen` 从新的 `hashes.game.txt` 重新生成。
  - `ltk-manager.exe`（95 MB）：注入用系统安装的 LTK Manager（`%ProgramFiles%\LTK Manager`），
    找不到才提示安装，不再随包带。
- `ritobin\bin\hashes\` 只留 `binfields` + `bintypes` 两张表：15 个改写锚点全在里面；
  平时用临时目录里的精简表（`-H`），这两张完整表只做兜底。没解出来的名字在 py 里保持
  `0x...` 哈希形式，转回 bin 还是同一个哈希（输出不变）。
- `skinbins-index.txt` 文件头是 `# skinbins-index / # source / # generated` 三行注释，
  解析时跳过（`buildSkinBinIndex`、`parseHashesFile` 都跳过 `#`）。游戏更新出新英雄/新皮肤后：
  `npm run index:gen -- <新的 hashes.game.txt 或目录>` → 看「新增 / 删除」条数 →
  `npm run wadindex:test` → 构建一个皮肤验证 → 重新打包。`hashes.lcu.txt` 是 LCU 路径的
  名字表，皮肤 bin 用不到，不用管。日志里出现「索引可能过期」就是该重跑了。
- `extraResources` 而不是 `asarUnpack`：这些是外部 exe，要按普通文件路径执行，不能塞进 asar。
  别再把工具放进 `public/`（会被 vite 复制进 `dist` 再打进 asar，白白多一份）。
- **皮肤 id 有两种写法**：列表里是 `<heroId><序号>`（JarvanIV 的 `59005`），生成时要的是序号
  `5`（游戏里是 `skin5.bin`）。换算统一用 `electron/export/skin-id.ts` 的 `toSkinIndex()`；
  以前「没皮肤直接构建」把 59005 直接当序号传下去，扫了 50 个 id 都没找到、最后什么都没生成
  （手动「当前皮肤文件」走的是正确换算，所以能成功）。
- 打 zip 别用 `Compress-Archive`（慢、压不干净）；用 .NET
  `ZipFile.CreateFromDirectory(..., CompressionLevel.Optimal, ...)`，先把文件用硬链接放进暂存目录。
- 「没皮肤就直接构建」：渲染进程 `ensureSkinBuilt()` → 主进程 `autoBuildSkin()`。
  构建日志用 `setBuildLogSink()` 改道到构建窗口，**不要**再往页面日志抽屉灌（后台静默）。
- 构建进度提示：`electron/hooks/build-window.ts` → `showProgressNotice()`
  （`use-confirm-window.ts` 里，和 `showSliderConfirm` 共用右上角通知队列、卡片样式和滑入动画，
  只是把按钮换成进度条）；页面 HTML 在 `export-progress-html.ts`，通过 `require('electron')`
  收 `build-progress` 更新。进程内只保留一个通知。
- 自测：`native/tools` 应有 15 个文件；打包验证用
  `npx electron-builder --dir`，看 `release\<版本>\win-unpacked\resources\tools\mod-tools.exe`
  在不在（旧的 `public/tools` + `tools.zip` 方案已经废弃）。

## 六、界面交互：跟随现有页面设计（2026-11-21）

- 业务确认 / 提示一律用页面内的 Ant Design Vue 组件：`a-modal` / `Modal.confirm` /
  `message` / `notification`。**不要**用 Electron 原生 `dialog.showMessageBox` /
  `showErrorBox` 做业务交互（选文件、选目录、选保存位置仍然用原生对话框）。
- 弹窗的尺寸、圆角、间距、按钮（`size`、`danger`、loading）和文案风格要和现有设置页一致；
  在深色主界面里突然弹出 Windows 原生白框，会被当成程序 bug。
- 破坏性操作：标题写清对象，正文列出**完整路径 + 影响范围**；主按钮用 `danger`，
  默认焦点放在「取消」，并且必须能直接从弹窗里取消（不能只靠右上角关闭按钮）。
- 参考实现：`src/view/components/config-page.vue` 的「一键清理所有皮肤」`a-modal`。

## 七、注入后端：wadalign（新版，默认）/ ltk（旧版）（2026-12-10）

对齐 Rose 1.6.0（提交 `a9b755cd`）把注入从「LTK Manager + .fantome 导入」换成
「把皮肤包对齐进游戏自己的 WAD，就地打补丁」。两套后端都在，设置页可选。

- 选型：配置键 `INJECTION_BACKEND` = `wadalign` | `ltk`，**默认 `wadalign`**；
  读写在 `electron/export/injection-backend.ts`，界面在「皮肤设置 → 注入方式」下拉。
  非法值/缺键一律回退默认，老配置不用迁移。
- 新版后端代码（全部是 `electron/wadalign/`，纯 Node，不 import electron，方便单测）：
  - `wad.ts`：WAD v3 头/目录、`contentDigest`、`pathHash`、zstd 跨帧解压
    （**必须跳过 skippable 帧** 0x184D2A50..5F，否则解出来的内容多一截）、
    `makeFrame`、`detFiller`、`prefixBudget`。
  - `xxh3.ts` / `xxh3-align.ts`：XXH3-64/128 与「解出 32 字节让槽校验和命中」的闭式解算。
  - `propbin.ts` / `bintree.ts`：PROP v3 容器与对象树的字节级读写（BIN 改写用）。
  - `textures.ts`：TEX→DDS / BGRA8→DXT5（mod 的贴图要写成游戏自己的样子才塞得进槽）。
  - `build.ts`：`PatchBuilder`（皮肤规则 + 通用 mod 规则的挂载点）、`ChunkMaker`、
    `read_package`、`buildPatch`。
  - `mods.ts`：通用 mod 规则（`read_mod_files`、`HostPool`、`ModPlacer`、BIN 拆分/重定向），
    以及 `host_slots.json`（可借用的 Global 槽表）。
  - `patch-store.ts`：先落记录/原始字节、再改游戏 WAD；还原逆序、失败前缀截断、
    崩溃后下次启动还原。
  - `electron/export/wadalign-injector.ts`：后端门面（`applySkins/stop/shutdown/recoverAtStartup`），
    写前确认 `League of Legends.exe` 没在跑；状态在 `%LOCALAPPDATA%\lol-skin-ll\wadalign\`。
- 分派点：`electron/export/index.ts` 的 `injectSkin` / `loadSkins` / `shoutDownModTools`、
  `electron/export/shutdown.ts`、`electron/http/connect-league-legends.ts`（状态位取两个后端的并集）、
  `electron/main/index.ts`（启动时 `recoverAtStartup()`）。
- **放置规则（两条，按顺序试）**：
  1. **皮肤规则**（`build.ts` 的 `place` / Rose `_place`）：把包当「skin0.bin + 少量替换文件」，
     网格必须能塞回它自己那一格。本项目 13 个包里只有 Galio 走这条。
  2. **通用 mod 规则**（`mods.ts`，Rose `mods.py`）：文件按路径哈希找槽；放不下的
     （大网格、新路径）借 `host_slots.json` 里的 Global 空闲槽，并把 BIN 里指向它的
     路径/哈希改指过去；BIN 太大就切几份、用 stub 链接。**其余 12 个包走这条。**
     对拍结果：**13/13 包与 Python 完全一致**（WAD 名/大小/toc sha256、每个槽的
     `(off,csz)`、解压后字节的 sha256，共 334 个槽）。
- **皮肤规则摆不了的文件 → 整包回退通用规则**（2026-12-20 修）：英雄 WAD 里只要有一个皮肤规则摆不了的文件（自带骨架 `.skl`、贴图、自定义动画——文件头常是「自身长度」的 u32 而非 magic），`place` 就抛 `PackageError` 让整包回退通用规则。不修的话网格被 `trimSknToFit` 裁剪硬塞进小槽、骨架被悄悄丢掉，游戏载入界面拿到不匹配的网格+骨架直接退出（**31_5 Jade Chogath** 就是这样；31_7 因为网格太大裁不下、反而自动走了通用规则所以没事）。对应 Rose `build.py:1289` 的 foreign 检查，但放宽到「任何摆不了的文件」（Rose 只认 `r3d2*`/`DDS`/`TEX`，拦不住这种 `.skl`）。
- **31_5 的崩溃是两层，别只修一层**（2026-12-20 游戏内验证通过）：注入侧是上面的 foreign 检查；
  包侧还叠加过一次**瞬时错位**——某次构建把网格 `.skn`/`.skl` 摆到了两条 TFT 贴图路径的哈希上、
  包只剩 8 条（正确是 13 条、网格应在 base 骨架路径）。同一份代码在隔离/真实目录、纯 node/electron
  重跑都是对的，说明是瞬时状态（`autoBuildSkin`/`loadSkinDataByFilePath` 没有重入锁、共用同一组
  解包/输出目录，是嫌疑点），**重建包即修复**。**排查错位**：dump 包的 WAD TOC，网格条目的哈希必须
  等于身份 bin 里 `skeleton`/`simpleSkin` 引用路径的 `pathHash`；不等就是摆错位（不是注入的问题）。
- **范围：皮肤包 + 通用 mod**（用户 2026-12-10 二次确认）。以前只接受皮肤包、其它直接报错；
  现在没有英雄 `skin0.bin` 的包（地图/地形、字体、播报、界面…）交给 `mods.ts` 的通用规则
  按路径哈希摆放（`add()` 里 `skin === null` 直接走 `mods.place`）。`.modpkg` 仍然明确报错。
- **GameData 的 YAML 编辑不应用**：检测到只记一条警告，包的**文件照摆**（以前整包拒绝，
  连改地形皮肤的包都进不来）；要真正应用那些编辑得移植 `gamedata.py`。
- **LTK 的 skinhack 检查/网格重建只在 ltk 后端做**（用户 2026-12-10 要求）：
  `injectSkin` / `loadSkins` / `checkHasSkins` / `autoBuildSkin` 在 wadalign 下不看
  `.check.json` 的 `ok`（没过名字检查的包照样能用、也不触发重新生成）；生成包时
  `skin-rebase.ts` 的网格**原样复制**（不再做 null_bone / 多顶点重建），
  `load-skin-data.ts` 也跳过 `checkSkinNames` 扫描。`.check.json` 记下 `backend`：
  wadalign 生成的包切回 LTK 时按「旧包」重新生成，注入前也会被 `builtForOtherBackend` 拦下。
- **放置缓存/对象索引（`plans.py`、`objindex.py`）没移植**：只影响速度，不影响结果。
- **地图 ID**：注入时从 LCU 读当前对局的地图（`gameData.queue.mapId`，`setMapIdSource` 注入）优先按它建；
  读不到（大厅/没开局/未连接）才退回 `[11, 12, null]` 阶梯（召唤峡谷 → 嚎哭深渊 → 不知道地图）。
  地图 ID 只影响「借哪张地图的 `_events.bnk` 槽」和地图 WAD 的文件；借错了顶多少个音效，不会写坏。
  **游戏只加载这一局正在打的图的 WAD**（Rose `mods.py`："Another map's WADs are not loaded in this game"），
  所以按别的图建、借进那张图的音效 bank 不会被加载，技能音效就没了——海克斯大乱斗（内部代号 KIWI，
  queueId 2400/3270，地图 12）以前硬编码先按召唤峡谷 11 建，进这张图音效就听不到（2026-12-20 修）。
- **zstd 帧差异**：Node 的 zstd 与 Python `zstandard` 压出来的帧长度略有不同
  （抽样 −80…+8694 B）。正确性只要求「解压回来等于目标 + 校验和命中」，
  对拍比的是解压后的字节，不是槽字节。新包在槽预算临界处选槽可能与 Rose 分叉。
- **对局中还原（2026-12-20 加，跟随 Bullet #100 `6ead3be`）**：补丁写成功后
  `LiveRestoreWatcher`（`electron/wadalign/live-restore.ts`，纯 Node、依赖可注入）
  盯着游戏进程；LCU liveclientdata 报告「数据加载完成」（`lcuConnector.hasEnteredGame()`，
  `initLcu` 里注入探针；`allPlayers` 非空且 `gameTime>0`/`GameStart` 事件，对应 Bullet 的
  `has_entered_game`）后 5 秒把原始字节还回去，兜底 3 分钟。背景：2026-12-16 起 Vanguard
  完整性扫描会把整局带补丁的 WAD 踢出对局（退出码 `0x1B6E`）；Rose 1.6.x 还没修（issue #644）。
  还原失败不丢记录，一局结束的 `stop()` 是幂等兜底。已知缺口：断线重连皮肤不回来（同 Bullet）。
  测试：`wadalign:test` 里的 `live-restore`（假时钟 8 组场景）。

- 测试：`npm run wadalign:test`（xxh3 / xxh3-align / propbin / bintree / textures /
  patch-store / live-restore / native-buffer / mods 对拍 / 真实包端到端）。对拍基准是 Rose 的 Python 实现：
  `%TEMP%\rose-160` + `%TEMP%\rose-ref` 虚拟环境；
  - 2026-12-10（游戏更新前）13 个真实包 **逐槽一致（334 个槽）**，留档
    `%TEMP%\wadalign-mods-check\ref-13pkgs-2026-12-10.json`；
  - 同日 21:45 游戏更新后旧基准作废，用当前库 5 个包重新生成：
    **5/5 一致（122 个槽）**，即现在的默认 `ref.json`。
  - 皮肤库里找不到的包记 `SKIP`（不误报失败）；端到端拿库里的包跑；
    换库/游戏更新后重新生成基准用 `ref_place.py`（支持 `REF_OUT` 指定输出）。
- 机制细节（原理、字节布局、放置规则、排错）：[docs/WADALIGN.md](docs/WADALIGN.md)。
- **Buffer 必须用原生的**：主进程打包后，某个依赖会执行
  `global.Buffer = require("buffer/").Buffer`（polyfill），和 zlib / adm-zip 返回的原生 Buffer
  混用会在 `.equals()` 处抛 `Argument must be a Buffer`（59_5.zip 上踩过）。
  所以 `electron/wadalign/*` 与 `utils/wad-hash.ts` 都显式 `import { Buffer } from 'node:buffer'`；
  回归测试是 `test/wadalign/native-buffer.test.mjs`（把全局 Buffer 换成 polyfill 再验原型）。
- 安全：`PatchStore` 只在游戏 `DATA/FINAL` 的 WAD 数据区写、头目录不动；
  **任何测试都不许往游戏目录或用户数据目录写**，只在 `%TEMP%` 的副本上做。

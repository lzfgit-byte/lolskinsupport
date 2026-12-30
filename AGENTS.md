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
- 缓存都在 `%TEMP%\lol-skin-cache\`（纯派生物，别挪到用户数据目录）；设置页「其他」有「清理缓存」（预览 + 按顶层条目分组统计 + 页面内确认弹窗；清完下次用到自动重抓/重解压，纯函数在 `electron/utils/cache-cleanup.ts`，测试 `npm run cache:test`）。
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
- **换肤总开关（2026-12-30 加）**：配置键 `SKIN_SWAP_ENABLED`（布尔，默认开），
  读写在 `electron/export/skin-swap-settings.ts`，界面在「皮肤设置」标签首行的开关。
  关闭后 `injectSkin`/`loadSkins` 直接拦下并提示（选择本身也不记）；关闭开关时主进程
  把两个后端已生效的补丁都 `stop()`（还原游戏文件，和「停止注入」同一套收尾），
  打开后下一次注入照常生效。缺键/非布尔一律回退默认，老配置不用迁移。
  **皮肤抽屉的自动确认（自动应用）也看这个开关**（2026-12-30 修：关着时不再弹确认框、
  也不触发构建/注入；渲染层全局状态 `skinSwapEnabled` 启动时随 `loadFilePath` 加载）。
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
  还原失败不丢记录，一局结束的 `stop()` 是幂等兜底。已知缺口：断线重连皮肤不回来（同 Bullet）。**2026-12-29 修（Vanguard 完整性违规实测）**：以前还原失败一次就 `break`、留给 `stop()`/下次启动收尾——补丁整局留在盘上（Vanguard 报完整性违规），退出重连后客户端加载到带补丁的 WAD、皮肤「还在」。现在失败按 `RESTORE_RETRY_MS`（30 秒）重试：局内按这个节奏再来、游戏退出后没在跑时也按这个节奏再来，直到成功或取消；探针卡死（LCU 请求不返回）超过 10 秒当「没进入」并弃用探针（`PROBE_TIMEOUT_MS`），兜底计时照走；启动恢复时补丁仍生效且游戏在跑则补武装对局中还原监视；全链路（武装/触发/还原结果）落盘 `%TEMP%\lol-skin-cache\wadalign\debug.log`、软件日志页同步一份（`[注入][wadalign]` 前缀；以前只进构建窗口，关掉就没线索）；设置页「皮肤设置」加「立即还原游戏文件」按钮（主动还原 `restoreNow()`：没还原完——游戏占着文件——时记录保留、对局中还原监视继续重试）。**局内「被占用」根因（2026-12-29 晚）**：游戏整局占着自己 WAD 的句柄，Windows 共享检查只在 `CreateFile` 时做，局中「新开写句柄」还原必吃共享冲突（局内一直失败、游戏退出才成功）；现在 `apply()` 保留 WAD 句柄到还原完成、局内写回走保留句柄（对应 Bullet #100 的「prepared copies stay open until the game exits」），时间戳用 `futimesSync`，还原失败的具体原因（WAD 名 + errno）记进 `store.lastError` 并写日志页。
  测试：`wadalign:test` 里的 `live-restore`（假时钟 10 组场景）。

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

## 八、海克斯大乱斗推荐：游戏内覆盖层（2026-12-28）

海克斯大乱斗（KIWI，queueId 2400/3270）对局中，在游戏内显示当前英雄的**海克斯（augment）与装备 S/A/B/C/D 评级**。数据对照 Blitz.gg 的公开接口；一期不注入 DLL、不读内存（二期改走 Blitz DLL 路线，见 8.1）。用户拍板的范围：**只做游戏内覆盖层**（不做应用内页面）、**一期显示整张英雄榜**（「高亮当前弹出的 3 个」由二期的 Blitz DLL 完成）、**数据源默认官方→回退 Blitz、可强制**。**2026-12-29 用户拍板移除一期的透明覆盖层窗口**：评级只走 Blitz DLL（游戏内验证已通过后不再需要兜底弹窗），设置项移到设置页「海克斯推荐」标签。

- 代码布局：`electron/recommend/`（纯 Node、可单测：types / grades / store / sources / settings / service）+ `electron/export/recommend.ts`（IPC，函数名 `rec*`，经 export 桶自动注册）+ 渲染层封装 `src/utils/recommend/ipc.ts`。一期的覆盖层页面 `src/view/recommend-overlay/overlay-page.vue`、路由 `/recommend-overlay`、App.vue 的透明窗口特判、状态推送通道 `recommend-overlay-state` 都已在 2026-12-29 移除。
- 数据流：`gameflowMonitor` 发现 KIWI 队列 + 英雄锁定（`champion-selected` 带 queueId）→ `loadChampionTiers()` 拉该英雄评级表 → `recommend/service.ts` 把评级交给 Blitz DLL 渲染器（`blitzRenderer.sendForChampion`）。对局结束（EndOfGame/PreEndOfGame/WaitingForStats/None 相位）清理会话；LCU 重连后尽力恢复。
- 设置（config.json，走 json-config）：`RECOMMEND_ENABLED`（总开关，默认开）、`RECOMMEND_SOURCE` = `auto`（默认：官方优先、无则回退 Blitz）/ `official` / `blitz`。非法/缺键回退默认，老配置无需迁移。**界面在设置页「海克斯推荐」标签**（开关 + 数据源下拉 + Blitz 渲染器状态行；打开抽屉自动刷新）。旧键 `RECOMMEND_RENDERER` / `RECOMMEND_OVERLAY_POS` 已不再读取，留在老配置里无影响。
- 数据源：
  - 官方（kevxo.com 海克斯图鉴，2026-12-29 换源）：国服公开统计的镜像站（meta.json 自注 source: "Tencent 101"，数据来自腾讯 101 数据站）。全部是 JSON 接口，不解析 HTML：先 GET `/data/meta.json` 拿数据版本指针 `version`（每日更新，如 `tx-16.24-20261228-<hash>`）、`statsDate`（→ dt）、`assetVersion`（→ patch，如 `16.24`，与静态海克斯表目录名一致）；再 GET `/data/<version>/pages/champions/<id>.json` 拿该英雄的海克斯评级数组（`augments[].stats.grade` S/A/B/C/D → tier 1-5，grades.ts 同一套映射），augmentID 与 Blitz/腾讯同一套 ID 空间（实测英雄 3 抓到 141 条）。解析器 `electron/recommend/kevxo.ts`（纯函数，真实夹具单测）。注意两点：meta 里另一个 `patch` 字段（`26.24`）是 kevxo 自己的编号，与游戏补丁号对不上（26.24 实测 404），要用 `assetVersion`；装备没有按 itemID 的评级表（items 空，DLL 的 KIWI 分支只用海克斯评级，不影响游戏内显示）。名字/图标/品质仍走腾讯 CDN 静态数据（`src/utils/match-history/images.ts` 的 `loadKiwiAugments()`，与评级源无关）。
  - Blitz：`https://data.v2.iesdev.com/api/v1/query_objects/prod/lol/aram_mayhem_champion?champion_id=<id>`（免登录）返回每英雄表 `{augments: {id: {tier 1-5}}, items: {...}, weapon_of_destiny_items: [{item_id, rank}]}`，每日更新、按 patch。**海克斯 ID 与腾讯 `augmentID` 同一套 ID 空间**（实测 146/146 重合），不用做名称映射；装备 ID 也是标准物品 ID（名字走 LCU items.json、图标走腾讯 CDN，复用战绩页的 `getItemIcon`/`loadItemMap`）。
  - 评级字母映射（与 Blitz 的 tier 图标 tier-s/a/b/c/d.svg 一致）：**tier 1=S、2=A、3=B、4=C、5=D**，范围外不显示。
- 缓存：`%TEMP%\lol-skin-cache\recommend\`（`LOL_SKIN_CACHE_DIR` 可覆盖），有效期 6 小时，抓取失败回退过期缓存；纯派生物，不碰用户数据目录。
- **出装/符文推荐（2026-12-29 加）**：皮肤选择抽屉顶栏的「出装 / 符文推荐」**按钮 + 弹窗**（`src/view/components/build-recommend.vue`，IPC `recGetBuilds` → `recommendService.getBuilds()`；2026-12-30 用户拍板改弹窗：不再平铺在底部，弹窗打开时才拉数据、开着切英雄自动刷新），模式跟当前对局走：海克斯大乱斗（KIWI）用 `aram_mayhem_champion` 的装备分级表/命运武器（没符文，强制 Blitz 源）；其它情况用 `champion_builds_tags?queue_id=RANKED_SOLO_5X5` 的峡谷单双排出装+符文+加点（核心/出门/情境装、召唤师技能、符文/基石/碎片、技能加点）。纯模块 `electron/recommend/builds.ts`：多行取 games 最多的一行、情境装去重取前 8、缓存 `blitz-builds-<id>.json` 6 小时失败回退。**接口参数坑**：不带 `individual_position` 时不能带 `build_tier`（`invalid_filter_combination`，实测踩过）。图标走 `blitz-cdn.blitz.gg`（装备 `blitz/lol/item/<id>.webp`、符文 `runes/all/<id>.webp`、召唤师技能 `blitz/lol/summoner-spells/<id>.webp`）。测试在 `recommend:test` 的 builds 段。
- **出装/符文自动导入游戏（2026-12-29 加，用户拍板「自动全部加到游戏里，符文默认使用第一个」）**：英雄锁定（`champion-selected`）后自动把推荐导入游戏，开关跟 `RECOMMEND_ENABLED` 走。装备照 Blitz 的做法写游戏客户端 `Config\Global\Recommended\!!!lss-*.json`（客户端商店「推荐」页会读；文件结构取自磁盘上真实 Blitz 文件：`{title, championKey, map/mode:'any', type:'custom', priority, sortrank, blocks:[{type:<中文标题>, items:[{id:'<itemId>', count:1}]}]}`；每次导入先清掉全部工具写的旧物品组（所有 `!!!` 前缀，含 Blitz 的 `!!!blitz-*`——用户 2026-12-30 拍板「没有先清理原先的推荐装备」），无前缀文件不碰）。**每个打法一个物品组**（用户 2026-12-30 拍板「不是应该会有好几个种类吗」——Blitz 就是按 `build_id.primary_tags_f3pie` 打法标签每个写一组：盖伦 3 种 AP/Tank/AP, Bruiser、盲僧 4 种、卡尔玛 3 种（用户截图里的 Heal & Shield/Tank/AP）；组标题 = 打法标签 + 英雄名、**不带「LSS」前缀**（用户 2026-12-30：「LSS评级这几个字就不要了」），标签里的标点换成空格（`builds.ts` 的 `normalizePlaystyleTag`，如「AP, Bruiser」→「AP Bruiser」）、商店下拉并列可切换，场次最多的组 sortrank 最高做默认组）。块为 `出门装`/`核心出装顺序`/`备选装备`（KIWI 另加 `命运之武器装备`，武器来自评级表、各打法共用）。数据源：SR 用 420 的 build 行；**KIWI 借用 450 的行**——builds 接口没有 KIWI 行（queue_id `2400`/`HOWLING_ABYSS_ARAM_MAYHEM` 实测英雄 3/64/75/161/222/895 全 0 条，有行的是 420 单双排/450 旧乱斗/1900 URF；同一张地图、同一个物品池，build 按打法分好），450 也没有行时回退评级分块（S/A/B 块 + 命运之武器）。Blitz 的块由 `build.misc.isArenaQueue` + i18n 键决定（SR：出门装/核心出装顺序/核心六神装/备选装备/命运之武器/鞋子选择）；核心六神装/鞋子选择需要静态物品数据（组件/金币）做购买顺序推算，还没移植。变体按队列缓存（`blitz-builds-sr-<id>.json` / `blitz-builds-aram-<id>.json`，6 小时、失败回退缓存）。Config 目录按 `GAME_PATH` 推导（通常指向 Game 子目录，真实 Config 在 `LeagueClient.exe` 所在根目录）。符文（仅召唤峡谷，海克斯大乱斗没符文）走 LCU **`POST /lol-perks/v1/pages`** 创建并激活多套「<英雄名>(<主树>/<次树>)」页——每个不同符文组合一页、按 9 个符文 ID 去重、默认（最热门）一套设当前页（页名有意义、不带 LSS 前缀，2026-12-30 用户拍板）（**2026-12-30 修符文没应用**：之前走 `/lol-loadouts/v4` 的 MASTERY_PAGE PATCH——Blitz 遗留的 `classicMasteries` 路径——实测客户端只保留页名和激活页、9 个符文槽全部被丢弃，激活页变空页所以游戏里没符文；游戏真正的符文源是 `/lol-perks/v1/pages` 的当前页，实测 Blitz 自己的符文页就在里面、`current=true`、`selectedPerkIds` 是 8xxx 公共符文 ID）。payload `{current:true, championId, championName, swiftplayChampionIds, name, primaryStyleId, subStyleId, selectedPerkIds}`（照 Blitz 主导入 `importRunes`；`selectedPerkIds` 顺序 = 基石/主树小符文×3/次树×2/碎片×3，与 `buildRunePageIds` 的 `perkIds` 一致）；写前先清掉过期的工具生成页（`isManagedRunePageName` 判定，PUT 标可删 + DELETE）：旧 `LSS:` 页、Blitz 的 `Blitz:` 页、新格式「英雄(主树/次树)」页（括号内两段都是已知树名才算；用户手动建的页名不匹配、不碰）避免页数堆积，写后回读验证当前页（记 debug.log）。活体验证过：POST 200、页创建且 `current=true`、符文原样落盘、DELETE 204 零残留。**2026-12-30 晚又修「导入静默落空」**：出装抓取原先 `.catch(() => null)` 把瞬时网络抖动整个吞掉（物品组没写、符文没写、零日志——Vayne 单双排那局正是这样：数据其实抓得到，锁定那一刻抖动一次就整次落空），现在 `loadVariantsWithRetry` 失败记日志并隔 2 秒重试一次、仍失败记「没有单双排出装数据」；`onChampionSelected` 加入口日志「英雄锁定 → <id>（queue <q>）」，区分「champion-selected 没触发」和「跑了但抓数据落空」。Vayne（67）活体端到端验证过：组装 9 符文（精密 8000 / 坚决 8400）→ POST 200 → 当前页回读通过 → DELETE 204 零残留。**重复符文页（2026-12-30 晚修）**：英雄锁定 / GameStart / InProgress 会几乎同时触发导入，并发的「清旧 LSS 页 + 建新页」竞态出重复页（用户下拉里看到两个「LSS: 暗夜猎手」；账号实际只一页，客户端选人界面符文列表是旧缓存，重进选人即刷新）；现在 `queueImport` 用 promise 链把导入串行（后一次等前一次清理 + 建页跑完），最终只留一页；且清理本身删掉所有旧 LSS 页，多重触发能自愈。默认（最热门）一套为当前页、其余套也建好供下拉切换。**符文页构成**（对照 Blitz 覆盖层源码 + DataDragon `runes.json` 核实）：`fullPage` 11 项 = 主树 ID + 基石 + 主树槽位 1/2/3 + 次树 ID + 次树 2 个 + 攻/适/防碎片，共 9 个符文；`champion_builds_tags` 的 runes 数组 `index` 0/1/2 = 树槽位 1/2/3（基石在单独的 `keystone` 数组——**是数组不是对象**，取 games 最高），idx3/4 是跨补丁聚合的混杂数据，用静态符文表核对 tree/slot 过滤。次树按非主树符文总场次取最高。静态符文表只有 Blitz 镜像有（`blitz-cdn-plain.blitz.gg/blitz/ddragon/<版本>/data/en_US/runes.json`，官方 ddragon 该文件 403），按版本缓存；版本号从镜像 `versions.json` 解析（16.24 → 16.24.1）。`championKey` 用 DataDragon 口径（**Wukong 的 key 是 MonkeyKing**；撇号后大小写不规律：Kai'Sa→Kaisa 但 Rek'Sai 保留大写），从官方 `champion.json` 拉映射并缓存，失败回退 alias 规范化 + 特例表。纯模块 `electron/recommend/game-import.ts`（fetch/缓存目录可注入），测试在 `recommend:test` 的 game-import 段（符文页组装/页选择/PATCH 体/多打法物品组/评级回退/文件写入/缓存兜底）。
- 与 Blitz 的差异（做「高亮当前选项」前必读）：Blitz 的推送负载按「图标资源哈希 + displayName」做键（它的覆盖层靠注入 DLL 读游戏 UI 状态树 `ClientStates/Gameplay/UX/LoL/Kiwi/KiwiAugmentSelection/...`（`Cherry` 是斗魂竞技场）拿到当前弹出的选项再对照）；本项目覆盖层直接按 augmentID 查表。**（2026-12-28 更新：高亮这一环已改走 Blitz DLL 路线，见 8.1；LCU 事件观察没做。）**
- **2026-12-30 实测修复（还原时机 + 注入重触发）**：① 游戏在载入期退出（没报告数据加载）时 `LiveRestoreWatcher` **保留补丁、等游戏再次启动**——旧逻辑立刻还原，但崩溃重连时游戏进程会消失几秒后又被客户端重新拉起（实测 20:45:41 进程出现、:43 消失、:59 重启），:43 还原导致重启那局整局没皮肤，且客户端重启窗口里重写文件会触发安装校验问题；一直不重启的话由停止注入/退出/启动恢复兜底还原。② 结束相位清理**不再清 `championId`/`recommend`**——LCU 抖动（崩溃重连时游戏进程消失几秒）也会走 None 相位清理，清掉后重连回来的 GameStart 无法再触发注入（实测整局没有海克斯评级）；GameStart/InProgress 重触发也改成 `loadForChampion`（带缓存重拉评级，重连后旧 recommend 可能过期）。下一次英雄锁定/切换队列会覆盖或清掉这些状态。
- 测试：`npm run recommend:test`（esbuild 把纯模块打到 `test/.tmp/recommend/*.mjs` 再 node 跑；夹具是 2026-12-28 实抓的 Blitz 响应 `test/fixtures/recommend/blitz-champion-3.json`）。覆盖：等级映射、KIWI 队列识别、响应解析、缓存读写/损坏/过期、auto 回退与强制源、失败兜底。

### 8.1 二期：Blitz DLL 渲染器（2026-12-28；现为唯一渲染路径）

用户拍板直接上 Blitz DLL 路线：把 Blitz 自己的覆盖层 DLL 注入游戏进程，由 DLL 读 UI 状态树、在游戏内画出当前弹出海克斯的评级 ——「高亮当前选项」白送，不用观察 LCU 事件、也不用自己维护内存偏移。

- 代码布局：`electron/recommend/blitz/` —— `fb.ts`（Blitz flatbuffers 协议最小移植：JsonCommand「1000」/「1004」+ Configs/ArenaAugments「1001」，字段编号与线格式跟 Blitz 逐字节一致；读侧仅供单测）、`payload.ts`（KIWI payload 构造）、`offsets.ts`（版本表/文件选择 + 缓存）、`static-augments.ts`（静态海克斯表 + 语言回退）、`core.ts`（blitz_core.node 加载 / IPC / 注入）、`renderer.ts`（编排）。前四个是纯模块可单测；`core`/`renderer` 依赖 electron。
- 设置：渲染器不再有选项（2026-12-29 覆盖层移除后恒走 Blitz DLL；`RECOMMEND_RENDERER` 键已废弃）。
- 数据流：英雄锁定 → `blitzRenderer.sendForChampion()` → 找 Blitz 安装目录（环境变量 `LSS_BLITZ_BIN_DIR` 或常见安装位置，校验 `blitz_core.node` + `safe_x64_injector.exe` 都在）→ `createRequire` 加载 `blitz_core.node` → `CreateIpcProducer('blitz-to-game')` + 每 2 秒 1 字节心跳 + `CreateIpcConsumer('game-to-blitz')` → 起 `safe_x64_injector.exe <pid> <dll> false all dxgi.dll,ws2_32.dll` 注入 → DLL 连上后发 1 字节 ack = 注入确认（对应 Blitz gameManager 的 ack 检测）→ 按 Blitz 的顺序发：offsets(「1000」) → augments(「1004」) → settings(「1001」，arenaAugments=true)。注入失败不弹兜底窗（以前会先显示自己的覆盖层），原因只进 debug.log 与设置页状态行。
- DLL 选型（Blitz 的 `dllToInject`）：classic = `blitz-overlay.dll`，16.24 之前的版本用 `blitz-overlay-old.dll`（beta 的 `blitz_league.dll` 只有 opted-in 用户用，不移植）。`Blitz.exe` 自己在跑时跳过注入（用它的覆盖层），避免两个 DLL 打架。
- 1004 payload 格式（从 blitz-desktop 3.0.41 覆盖层路由 `chunks_DPHY0-Jf2.js` 的构造代码 + DLL 字符串 arena_v2.cpp 核实）：每个海克斯**同时写三种键** —— 图标基础名（`iconLarge` 去扩展名、去 `Icon_Stat_` 前缀）、`iconLargeHash`、`displayName`，值都是 `{tier, pick_rate}`；KIWI 分支只读 tier（pick_rate 恒 0）、**不带 items**、没有静态数据的条目跳过；顶层 `Logo` 是英雄原画的**纯 base64**（`https://blitz-cdn.blitz.gg/blitz/lol/champion/<id>.png`，可选，拿不到就省略）——**必须去掉 `data:image/png;base64,` 前缀**（Blitz 发纯 base64，带前缀 DLL 解码失败、英雄头像不显示，2026-12-29 第七次实测踩过）。DLL 从 UI 状态树读当前弹出的海克斯，用任意一种键匹配 —— 哈希与语言无关，名字文本必须跟客户端语言一致 → 静态表按客户端语言取（`detectLocaleConfigFile` 读游戏语言配置），404 回退 en_us。
- 静态海克斯表：`https://utils.iesdev.com/static/json/lol/mayham/<patch>/augments_<locale 小写>`（每 patch/语言约 244 条，键是 augmentID，与评级表同一套 ID），缓存 7 天（与 Blitz 一致），抓取失败回退过期缓存。
- offsets：版本表 `https://blitz-native.blitz.gg/stage/prod/version.json` 分 global/china 两张表（实测 2026-12-28：china 表是空的、global 有 17 个版本）；**按游戏版本号查表，china 优先（国服客户端）、没有回退 global**；按版本号缓存（版本不可变、长期有效），抓取失败回退缓存。游戏版本取 `blitz_core.getProcessVersion('League of Legends.exe')`（如 16.24.846.9498）。
- 清理：对局结束（相位集合与 wadalign 一致）/切到非 KIWI 时停心跳删通道；DLL 随游戏进程卸载；下一局重新注入（进程 pid 变了会重注）。
- **注入重试与诊断日志（2026-12-28 加）**：第一次真实对局验证失败（覆盖层显示「DLL 注入未确认」）。离线核实：注入器会等目标进程加载 dxgi.dll/ws2_32.dll（模式 all），约 10 秒超时后以退出码 258（WAIT_TIMEOUT）失败、无输出——游戏进程刚起、渲染未初始化时注入必失败。Blitz 靠「窗口稳定可见 ≥2s + 可响应 ≥1s」门槛避免过早注入（gameManager 的 `waitUntilWindowIsReady`），我们没有窗口检测，改为**注入器非零退出时重试（3 次、间隔 5s）**。注入链路每一步（pid/版本/elevated/通道/注入器退出码与输出/ack/每次 SendIpc）都追加写 `%TEMP%\lol-skin-cache\recommend\blitz\debug.log`（`electron/recommend/blitz/debug.ts`，超 1 MB 清空重来）；设置页「海克斯推荐」的状态行显示 `dll.lastFailureReason` 的具体原因（进程没找到 / 注入器退出码 N / 注入完成但 ack 超时…）。另：Blitz 对 elevated 的游戏进程走 `safe_x64_injector_ui.exe`（UIPI 注入器，要 UAC），我们只记录 `isElevated` 不走那条路——若日志显示 elevated=true 且注入失败，再补。
- 测试：`npm run recommend:test` 二期新增：flatbuffers 往返（identifier/JSON/arenaAugments 开关）、payload 三键构造（真实夹具：英雄 3 评级 × 实抓静态表）、offsets 表选择/缓存兜底、静态表语言回退/缓存兜底。
- **注入时机：要等游戏进程出现（2026-12-29 第二次验证的根因）**：英雄锁定（`champion-selected`）发生在客户端选人阶段，这时 `League of Legends.exe` 往往**还没启动**（全员锁定 + 确认后才拉起游戏进程）。debug.log 实锤：锁定时 `findProcessId` 返回 -1，注入器根本没起。修复：渲染器注入前先 `waitForGameProcess`（每 2 秒轮询、最长 5 分钟、`cleanup()` 递增代号让等待中的循环在对局结束/切渲染器时立刻中止，避免注进下一局）；新增 `waiting` 状态（设置页提示「等待游戏启动…」）；`phase-changed` 出现 `InProgress`/`GameStart` 时再立即试一次（轮询兜底，不依赖相位名）。进程名 `League of Legends.exe` 本身没错（wadalign 一直用它，皮肤注入正常）。
- **DLL 会话靠心跳活性维持，局内误清理会清掉评级（2026-12-29 第三次验证的根因）**：第三次实测注入成功（ack 收到、注入器退出码 0、offsets/1004 354 键/1001 都发完、状态 ready），但游戏进程起来 75 秒后 `cleanupOnGameEnd` 被误触发（相位 None 一类），停心跳删通道——DLL 内部字符串 `Heartbeat IPC Disconnected.` / `NewFrame(): ClearActiveID() because it isn't marked alive anymore!` 证明覆盖层会话失去活性就清掉当前高亮/评级 → 载入完成后海克斯弹出时游戏里什么都没有。修复：就绪后渲染器每 2 秒盯游戏 pid、**进程退出才清理**（`gameExitWatch`，reason「游戏进程退出」）；`'None'` 相位只在游戏进程不在跑时才清理（LCU 断线重连抖动时进程还活着→不清理）；每个清理调用点记触发来源（相位名/队列 id/进程退出）到 debug.log，再失败能直接定位 caller。
- **注入前等窗口就绪（Blitz `waitUntilWindowIsReady` 门槛）**：之前进程起来 4 秒就注入，用户观察到游戏载入明显变慢。新增 `waitForWindowReady`：窗口标题 `League of Legends (TM) Client`（Blitz GAMES_WND_NAMES 的 LoL）稳定可见 ≥2s + 可响应 ≥1s 才注入，最长等 2 分钟、超时照常注入（注入重试兜底）。并发触发（英雄锁定 / 对局开始相位 / LCU 重连）在渲染器里合并：同英雄复用在途结果、异英雄等在途跑完后用最新数据再跑，消除同一份数据发三遍。
- **设置消息必须写全 Configs 表（2026-12-29 第四次验证的根因）**：第四次实测注入/数据全正常（DLL 日志收到 offsets、ArenaV2、settings，识别 Map 12），但游戏一进 running 状态 DLL 的 `ward_recommended` 特性初始化抛异常、`quit_blitz_overlay` 把整个覆盖层退掉（注入后只活几百毫秒）——所以评级永远画不出来。**DLL 自己的日志**在 `%APPDATA%\Blitz\gpu_logs\League of Legends_<日期>.bz.log`（排错第一站）：Blitz 自己跑的健康会话里 ward 一直是「not inited, continue」（表在、关着），我们这边是初始化抛错。原因：我们的 1001 设置只写字段 14（arenaAugments），其余 13 张间接表缺失；schema 里 `enabled` 的默认值是 `true`，DLL 读到 null 当「默认开」去初始化特性。修复：`fb.ts` 的 `generateOverlaySettings` 逐字节复刻 Blitz 的 `generateOverlaySettings`——36 个字段 + 14 张间接表全部显式写（除 arenaAugments 外全关），标量取与 Blitz 全关相同的值；单测断言 ward/health 表在场。注意 flatbuffers 25.1.24 的 .d.ts 缺 `startVector/addFieldInt32/addFieldFloat32` 声明且 `addFieldInt8` 参数是 number，fb.ts 里用 `BuilderExtras` 补声明 + 0/1 字面量。
- **1001 设置的标量必须显式写、不能靠 schema 默认（2026-12-29 第五次验证的根因）**：第五次实测注入/数据/心跳全正常（DLL 日志：收到 offsets/ArenaV2/settings、识别 Map 12、arena_v2 初始化、无 ward 报错、DLL 活到对局结束），评级键也全对（**全程没有一条 `Invalid augment` 日志 = DLL 查找全部命中**），但屏幕上看不见评级。根因：flatbuffers 的 `addField*(id, value, defaultValue)` 在 **value==defaultValue 时跳过字段**，而 uiScale/bgTransparency/gameResolutionX/Y 的 **schema 默认值都是 0**（Blitz 生成 configs.js）——我们写 0.0/0/0 时这些字段全被跳过，DLL 读到 uiScale=0 → 评级徽章缩成零尺寸/坐标映射失效 → 画了但看不见。Blitz 应用层默认是 ui_scale=1.0、bgTransparency=85、game_resolution 为窗口实际尺寸（overlaySettings.js L175-182），与 schema 默认不同所以会被显式写入。修复：`generateOverlaySettings` 加 `gameResolution` 参数，uiScale=1.0（defaultValue 传 0.0 强制写入）、bgTransparency=85.0、gameResolutionX/Y 取 `BlitzDll.gameWindowSize()`（游戏窗口尺寸）；单测断言 uiScale=1 与分辨率透传。另：第四次的游戏崩溃报告（`%APPDATA%\Blitz\game_crash\*.dmp/.txt`）实锤游戏是被 DLL 崩的（0xc0000005，栈顶全是 blitz-overlay.dll 帧）——即缺表设置触发的 ward 异常，第五次全表修复后不再崩。排错对照：Blitz 健康会话的 DLL 日志里 arena_v2 会打 `Invalid augment: <名字> ~ <哈希>`（个别新内容不在静态表里，正常现象）；我们的会话一条都没有 = 查找全命中或根本没扫，结合「无评级」即可区分（无 Invalid + 无评级 = 画了看不见；有 Invalid = 键不匹配）。
- **游戏内验证通过（2026-12-29 第六次对局）**：海克斯弹出时三张卡上直接出现 S/A/B/C/D 评级徽章，整局保持。此前五次失败逐一修复（各根因见上）。机制细节（注入链路、消息协议、数据源与缓存、排错判别法、踩坑表）：[docs/BLITZ-DLL-RECOMMEND.md](docs/BLITZ-DLL-RECOMMEND.md)。

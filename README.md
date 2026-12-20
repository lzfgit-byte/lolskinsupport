# lolskinsupport

英雄联盟换肤工具（Electron + Vue）。选皮肤 → 应用到游戏里，两种注入方式：
**WAD 对齐**（新版，默认：直接把皮肤写进游戏自己的 WAD，不需要装任何外部工具）
或 **LTK Manager**（旧版，走 LTK 的 patcher）。支持 LeagueSkins 整包导入、按英雄挑选皮肤、一键启动游戏。

- 使用准备：本文下面的第一章
- 两种注入方式的区别与实现：[docs/WADALIGN.md](docs/WADALIGN.md)
- 旧版（LTK）流程的工作原理与排障：[docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)

---

## 一、新电脑使用准备（Checklist）

### 最小可跑：3 样东西

只要这三样就能换肤（**不再需要** cslol-tools，也不需要自己准备 `ltk_patcher_host.exe`）：

| # | 准备项 | 说明 |
|---|---|---|
| 1 | **英雄联盟** | 含 Riot Client。用于读取皮肤资源、启动游戏 |
| 2 | **LTK Manager** | 注入器。下载：<https://github.com/LeagueToolkit/ltk-manager/releases/latest>，默认装到 `C:\Program Files\LTK Manager` |
| 3 | **lolskinsupport 程序** | 安装包或解压后的程序目录（内含 `resources\ltf\ltk_launcher.exe` 与 `resources\ltf\LeagueToolFlop.dll`）|

### 还需要：皮肤文件（任选一种）

- **自动同步**：在「设置 → 皮肤同步」里保持自动同步开启（默认开），程序会定时检查 GitHub 上
  `Alban1911/LeagueSkins` 的清单，有新增或变化的皮肤就通过代理下载到皮肤目录。
  默认代理 `http://127.0.0.1:10808`，可在同一页面改或留空直连，旁边的「测试代理」只拉清单、不下载文件。
  第一次默认「只补齐缺失」，不会把已经导入过的皮肤重下一遍（之后仓库有变化仍会下载）；
  如果本地一个皮肤都没有，第一次同步等于下载整库（约 4.5 GB），建议先用整包导入落一批。
  **手动改过的本地皮肤也会被发现**（记录里有大小/mtime），下次同步会用仓库版本还原。
- **整包导入**：拿一份 LeagueSkins 整包（结构为 `skins/<英雄ID>/<皮肤ID>/<皮肤ID>.fantome`），
  在「设置 → 皮肤设置 → 上传皮肤压缩包」里选这个 zip。整包通常 **4~5 GB**，导入后占 **约 4 GB** 磁盘，
  耗时几十秒。重复导入时按内容比对：**大小或 CRC32 不一致的会覆盖**，只有完全相同的才跳过。
- **文件夹导入**：已经有解压好的 LeagueSkins 目录时，在「设置 → 皮肤设置 → 从文件夹导入」里
  直接选 `...\LeagueSkins\skins`（也可以选它上一级的仓库目录），**不用先压成 4~5 GB 的 zip**。
  落盘路径、跳过/覆盖规则和整包导入完全一样。
- **手工放置**：把皮肤按 `<皮肤目录>\<英雄ID>\<英雄ID>_<序号>.zip` 放好
  （例如 `...\skins\wad_skins\1\1_1.zip` 是安妮的 1 号皮肤）。

> 整包里的 `classic/` 条目（经典模式皮肤）会被自动跳过——本程序目前只支持常规模式。

> 想从头再来时，用「设置 → 皮肤设置 → 一键清理所有皮肤」：会先弹页面内的确认弹窗，显示要删的完整目录、
> 文件数和占用大小，确认后删除 `<皮肤存储路径>\<皮肤目录名称>` 整个文件夹。只删这个目录，
> 皮肤存储路径下的其它文件不动；如果自动同步开着，弹窗里可以顺手关掉，免得下次检查又整库下载回来。

### 只有「自己生成皮肤」才需要：随包工具

从 4.0.78 起工具随安装包走（`<安装目录>\resources\tools`，仓库里是 `native/tools`），
**不需要手动准备、也不需要在界面里点「初始化」**。要用「（多个）全部皮肤文件 /
（一个）当前皮肤文件」从游戏 WAD 里生成皮肤时，里面至少要有：

```
resources\tools\
├── mod-tools.exe
├── wad-make.exe
├── wad-extract.exe
├── skinbins-index.txt
└── ritobin\bin\ritobin-tools.exe
```

`ritobin-tools` 是 [LeagueToolkit/ritobin-tools](https://github.com/LeagueToolkit/ritobin-tools)
的官方发行版（0.2.3）。工具目录不完整时程序会直接说缺哪个文件，重装本程序即可。
「设置 → toolsPath」只在你想换成自己的 cslol-tools 目录时才需要改。

生成流程、LTK 的 skinhack 判定规则、以及包怎么才算「符合 base 皮肤规范」（不触发
`0xC0000229`），见 [docs/SKIN-BUILD-AND-SKINHACK.md](docs/SKIN-BUILD-AND-SKINHACK.md)。

### 首次启动建议配置

打开「设置」，确认这几项（没设过会落在默认值）：

| 配置 | 默认值 | 用途 |
|---|---|---|
| 游戏路径 `GAME_PATH` | `E:\game\Riot Games\League of Legends\Game` | 读英雄 WAD、启动游戏 |
| 皮肤目录 `SKIN_PATH` | `%LOCALAPPDATA%\lol-skin-ll\skins` | 皮肤文件放这里 |
| 工具目录 `MOD_TOOLS_PATH` | `%LOCALAPPDATA%\lol-skin-ll\mod-tools\mod-tools.exe` | 仅生成皮肤时用到 |
| Riot 客户端 `RIOT_CLIENT_PATH` | 自动推断 | 一键启动游戏（可选） |
| 同步代理 `SKIN_SYNC_PROXY` | `http://127.0.0.1:10808` | 自动同步皮肤走的 HTTP 代理；留空直连 |
| 同步间隔 `SKIN_SYNC_INTERVAL_MIN` | `30` | 每隔多少分钟检查一次清单 |
| 自动同步开关 `SKIN_SYNC_ENABLED` | `true` | 启动后约 20 秒做第一次检查 |
| 首次只补缺失 `SKIN_SYNC_MISSING_ONLY` | `true` | 本地已有、没同步记录的皮肤不重下 |

**LTK Manager 路径不用配**：程序按 `C:\Program Files\LTK Manager`、`%LOCALAPPDATA%\LTK Manager`、
`%LOCALAPPDATA%\Programs\LTK Manager` 自动查找；装在别处时在 `config.json` 里加一项
`"LTK_MANAGER_PATH": "D:\\...\\ltk-manager.exe"` 即可。

### 运行环境注意事项

- **Windows 10/11 x64**；英雄联盟能在这台机器上正常启动。
- 以**普通权限**运行本程序即可；**英雄联盟和 LTK Manager 都不要设成「以管理员身份运行」**，
  否则 LTK 的 patcher 会拒绝（提示 `LEAGUE_ELEVATED` / `MANAGER_ELEVATED`）。
- 注入前**不要自己开着 LTK Manager**：程序会自己以隐藏方式启动一个带桥的实例，结束时再关掉。
  已经开着的会被拒绝（提示先关掉，托盘里也要退出）。
- **关掉本程序（点窗口 X / 结束进程）时会自动收尾**：停 patcher、撤掉本次皮肤、把你自己在
  LTK Manager 里开的模组恢复，并关掉本程序启动的那个 LTK Manager —— 不会留一个「Profile
  Patched」的托盘图标。你自己手动打开的 LTK Manager 不会被关。
- 反过来说，**游戏进行中关掉本程序，本局皮肤会失效**（patcher 被停掉了，和 Rose 一样）。
  想继续用皮肤就别关程序；下一局前重新点「使用皮肤」即可。
- **新版 WAD 对齐后端没这个问题**：皮肤在对局加载时就被游戏读进内存，加载完成后几秒
  程序就把游戏 WAD 还回原始字节（「对局中还原」，2026-12-20 跟随 Bullet #100 加的——
  不然整局带着补丁的 WAD 会被 Vanguard 完整性扫描踢出对局）。所以**对局进行中关掉本程序，
  本局皮肤照样生效**；断线重连回同一局则变回原皮肤（重连前重新点一次「使用皮肤」即可）。
  上面两条（关程序皮肤失效、LTK Manager 不能开着）只针对旧版 LTK 后端。
- 首次加载英雄/皮肤名称与图片需要联网。
- 杀毒软件可能隔离 `ltk_launcher.exe` / `LeagueToolFlop.dll`（它们要注入进程），
  如果提示缺少这两个文件，先看隔离区。

---

## 二、文件都放在哪

程序数据目录：`%LOCALAPPDATA%\lol-skin-ll`

| 路径 | 内容 | 谁创建 |
|---|---|---|
| `config.json` | 所有设置项（见上表） | 程序自动 |
| `skins\` | 皮肤压缩包（`.zip`，内部是 `.fantome` 结构） | 你导入 / 手工放 |
| `overlays\` | 「皮肤使用中」的记录目录（不再存 wad） | 程序自动 |
| `mod-tools\` | cslol-tools（仅生成皮肤） | 你提供 |
| `logs\ltk\ltk_launcher.log` | LTK Manager 启动日志（排查注入问题看这里） | 程序自动 |
| `ltf_staging\` | 导入 LTK Manager 前的暂存包（会自动清） | 程序自动 |
| `ltf_session.json` | 注入会话记录；正常退出会删掉，崩溃残留的下次启动补清 | 程序自动 |
| `skin_sync_state.json` | 皮肤自动同步的记录（每个文件已下载的 SHA） | 程序自动 |

程序安装目录下的 `resources\ltf\` 必须有 `ltk_launcher.exe` 和 `LeagueToolFlop.dll`——这两个
文件把桥注入 LTK Manager，是整个注入链路的入口。

---

## 三、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 提示「缺少 ltk_launcher.exe / LeagueToolFlop.dll」 | 安装包不完整或被杀软隔离：重装，或从 Rose 安装目录 `_internal\injection\tools\` 拷到 `resources\ltf\` |
| 提示「LTK Manager 已经开着，但它里面没有 Rose 的桥」 | 关闭 LTK Manager（含托盘图标）后重试 |
| 提示 `MANAGER_ELEVATED` / `LEAGUE_ELEVATED` | 取消 LTK Manager / 英雄联盟的「以管理员身份运行」 |
| 注入成功但游戏里没变化 | 皮肤只对**注入之后新开的一局**生效；重开一局（或换皮肤后重开） |
| 导入整包报「空间不足」 | 导入前会检查磁盘，需要约 4 GB 余量；换个皮肤目录到空间大的盘 |
| 导入后英雄页看不到皮肤 | 确认文件在 `skins\<皮肤目录>\<英雄ID>\<英雄ID>_<序号>.zip`；「皮肤使用中」只列点过「使用皮肤」的 |
| 关掉程序后 LTK Manager 还在跑 | 正常情况不会：退出时会先停注入再关掉它。若用的是「你自己先开的」LTK Manager，本程序不会关它；真遇到残留，退出后用任务管理器结束 `ltk-manager.exe` / `ltk_patcher_host.exe`，下次启动会自动补清上次没撤掉的皮肤 |

---

## 四、从源码构建（开发者）

```powershell
# 环境：Node.js 22+、npm
npm install

# 开发（Vite + Electron 热更新）
npm run app:dev

# 打包（产物在 release\<version>\）
npm run app:prebuild
```

### LTF 桥（注入用的两个原生文件）

`native\ltf\` 里是 vendored 的 LeagueToolFlop 源码，构建产物放 `native\ltf\build\`：

```powershell
npm run ltf:build     # 需要 MSVC x64（VS「使用 C++ 的桌面开发」）
```

没有 MSVC 时，可以直接取 Rose 安装目录里的现成文件：

```
D:\Program Files\Rose\_internal\injection\tools\ltk_launcher.exe
D:\Program Files\Rose\_internal\injection\tools\LeagueToolFlop.dll
```

拷到 `native\ltf\build\` 即可（打包时会被放到 `resources\ltf\`）。

### 测试

```powershell
npm run ltf:test          # 桥协议（假桥服务器，不依赖本机环境）
npm run ltf:session:test  # 真机：驱动 ltfInjector 完成一次注入并清理
npm run zip:test          # 流式 ZIP 读取（含 >2 GiB 与真实整包）
npm run import:test       # LeagueSkins 导入（zip / 文件夹，落盘/去重/覆盖）
npm run cleanup:test      # 一键清理（目录名校验 / 越界拒绝 / 只删目标目录）
```

---

## 免责声明

本项目与 Riot Games 无关。使用自定义皮肤存在账号风险，后果自负。

/**
 * wadalign 注入后端：把皮肤包对齐进游戏自己的 WAD，就地打补丁/还原。
 *
 * 对应 Rose 1.6.0 `injection/core/backend.py` 的 `WadAlignBackend`（提交 a9b755cd），
 * 但触发方式按本项目的习惯：用户点「使用皮肤」时构建并写入，点「停止注入」或退出时还原。
 *
 * 2026-12-20 按 Bullet #100（提交 6ead3be）加了**对局中还原**：游戏报告数据加载完成
 * 后几秒就把原始字节还回去（`LiveRestoreWatcher`），不再整局带着补丁——Vanguard 的
 * 完整性扫描只会在对局剩余时间看到游戏自己的文件（见 `electron/wadalign/live-restore.ts`）。
 *
 * 与 LTK 后端（`ltfSession.ts`）的差异：
 *  - 不启动任何外部程序，直接改游戏 WAD 的槽数据（头/目录不动）；
 *  - 写入前必须确认游戏本体（League of Legends.exe）没在跑，否则文件被占用；
 *  - 程序崩溃/被杀后，下次启动 `recoverAtStartup()` 会把槽还回去（记录在
 *    `%LOCALAPPDATA%\lol-skin-ll\wadalign\`）。
 *
 * 放置用的是 Rose 的两条规则（`build.ts` 皮肤规则 + `mods.ts` 通用规则）：
 * 皮肤包先按皮肤规则摆，摆不下或根本不是皮肤包（地图/地形、字体、播报…）就按通用规则摆。
 * 只有「一个文件都摆不进去」时才返回 `fallbackToLtk`，由调用方决定是否回退到 LTK 后端。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { configPath, defaultGamePath, tempPath } from '../const';
import { readJsonConfig } from '../utils/json-config';
import { GameFilesPatched, buildLog, buildPatch } from '../wadalign/build';
import { LiveRestoreWatcher } from '../wadalign/live-restore';
import { createModsAdapter } from '../wadalign/mods';
import { PatchStore } from '../wadalign/patch-store';

/** 皮肤包（与 LtfInjector 的 `SkinArchive` 结构一致，避免循环依赖不 import） */
export interface WadAlignSkin {
  archive: string;
  heroId: string;
  skinId: string;
}

/** 游戏本体的进程名（Rose 的 GAME_EXECUTABLE_NAMES） */
const GAME_EXECUTABLES = ['League of Legends.exe', 'League of Legends (TM) Client.exe'];

/** 补丁状态目录（记录 + 原始字节） */
const stateDir = (): string => path.join(tempPath, 'wadalign');

/** 游戏 DATA/FINAL 目录 */
export const wadFinalDir = (): string | null => {
  const configured = `${readJsonConfig(configPath).GAME_PATH ?? ''}`.trim() || defaultGamePath;
  const finalDir = path.join(configured, 'DATA', 'FINAL');
  return fs.existsSync(finalDir) ? finalDir : null;
};

const isProcessRunning = (imageName: string): Promise<boolean> =>
  new Promise((resolve) => {
    try {
      execFile('tasklist', ['/FI', `ImageName eq ${imageName}`, '/FO', 'CSV', '/NH'], (error, stdout) => {
        resolve(!error && stdout.toLowerCase().includes(imageName.toLowerCase()));
      });
    } catch {
      resolve(false);
    }
  });

/** 游戏本体是否在跑（看的是游戏进程，不是英雄联盟客户端） */
export const isGameProcessRunning = async (): Promise<boolean> => {
  for (const exe of GAME_EXECUTABLES) {
    if (await isProcessRunning(exe)) return true;
  }
  return false;
};

/** 失败结果：`fallbackToLtk` 为真时，调用方可以改用 LTK 后端重试（包本身没问题，只是新版规则放不下） */
export interface WadAlignResult {
  ok: boolean;
  error?: string;
  fallbackToLtk?: boolean;
}

export class WadAlignInjector {
  private readonly store = new PatchStore(stateDir());
  private applying = false;
  private applied: boolean;
  private shuttingDown = false;
  private liveRestore: LiveRestoreWatcher | null = null;
  /** 「游戏是否已报告数据加载」的探针（LCU live client data），由 initLcu 注入 */
  private liveProbe: (() => Promise<boolean>) | null = null;
  /** 「当前对局地图」的来源（LCU gameflow 的 queue.mapId），由 initLcu 注入；
   *  读不到（大厅/没开局/未连接）时注入器退回阶梯猜测地图 */
  private mapIdSource: (() => Promise<number | null>) | null = null;

  constructor() {
    this.applied = this.store.applied();
  }

  /** 注入「游戏已报告数据加载」的探针（lcuConnector.hasEnteredGame）。
   *  没注入时对局中还原只靠兜底计时（游戏进程出现 3 分钟后还原）。 */
  setLiveRestoreProbe(probe: (() => Promise<boolean>) | null): void {
    this.liveProbe = probe;
  }

  /** 注入「当前对局地图」的来源（LCU queue.mapId）。见 applySkins 里的地图阶梯。 */
  setMapIdSource(source: (() => Promise<number | null>) | null): void {
    this.mapIdSource = source;
  }

  /** 补丁是否已经写进游戏 WAD */
  isRunning(): boolean {
    return this.applied;
  }

  isApplying(): boolean {
    return this.applying;
  }

  /**
   * 应用一批皮肤：构建补丁并写进游戏 WAD。
   * 换皮肤时先把上一份补丁撤掉（Rose `_apply_mods` 的第一步）。
   */
  async applySkins(skins: WadAlignSkin[]): Promise<WadAlignResult> {
    if (skins.length === 0) return { ok: false, error: '没有要注入的皮肤' };
    if (this.applying) return { ok: false, error: '正在应用另一个皮肤，请稍候' };
    if (this.shuttingDown) return { ok: false, error: '程序正在退出，不再注入' };
    this.applying = true;
    // 换皮肤：上一局的对局中还原监视先停掉（它盯着的是上一份补丁）
    this.liveRestore?.cancel();
    this.liveRestore = null;
    try {
      const finalDir = wadFinalDir();
      if (finalDir === null) return { ok: false, error: '找不到游戏的 DATA\\FINAL 目录，请在设置里检查游戏路径' };
      if (await isGameProcessRunning()) {
        return { ok: false, error: '游戏正在运行，等这局结束再换皮肤（游戏会占用 WAD 文件）' };
      }
      if (this.store.applied()) {
        this.store.restore({ finalDir });
        this.applied = false;
      }
      let patch;
      try {
        // 地图：注入发生在选人界面。能读到当前对局的地图（LCU queue.mapId）就优先按它建——
        // 音效 bank 塞不进英雄 WAD 时要借「正在打的这张图」的 _events.bnk 槽，而游戏只加载
        // 这张图的 WAD；按别的图建，借出去的 bank 不在这张图里，技能音效就没了（海克斯大乱斗
        // 是地图 12，之前硬编码先按召唤峡谷 11 建，借的槽在 Map11 里，进这张图就听不到音效）。
        // 读不到地图（大厅/没开局/未连接）就退回阶梯：召唤峡谷(11) → 嚎哭深渊(12) → 不知道
        // 地图（跳过借地图槽的 bank）。地图 ID 只影响借哪张图的槽和地图 WAD 的文件，借错了
        // 顶多少个音效，不会写坏。
        const source = this.mapIdSource;
        const knownMap = source ? await source().catch(() => null) : null;
        const ladder: Array<number | null> = [];
        if (typeof knownMap === 'number' && knownMap > 0) ladder.push(knownMap);
        for (const fallback of [11, 12, null] as Array<number | null>) {
          if (!ladder.includes(fallback)) ladder.push(fallback);
        }
        for (const mapId of ladder) {
          patch = buildPatch(skins.map((s) => s.archive), finalDir, mapId, { mods: createModsAdapter() });
          if (patch !== null) break;
        }
      } catch (error) {
        if (error instanceof GameFilesPatched) {
          return {
            ok: false,
            error: `${(error as Error).message}；需要修复游戏文件（客户端里「修复」）后再试`,
          };
        }
        throw error;
      }
      if (patch === null) {
        return {
          ok: false,
          fallbackToLtk: true,
          error: '这些包都放不进游戏 WAD（原因见日志里的 left out 行），已改用 LTK',
        };
      }
      this.store.apply(patch, { lockTimeoutMs: 5000 });
      this.applied = true;
      this.armLiveRestore(finalDir);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error as Error)?.message ?? String(error) };
    } finally {
      this.applying = false;
    }
  }

  /** 补丁写成功后武装对局中还原（Bullet #100）：游戏把皮肤读进内存后几秒，
   *  把原始字节还回去，不再整局带着补丁。 */
  private armLiveRestore(finalDir: string | null): void {
    this.liveRestore?.cancel();
    this.liveRestore = new LiveRestoreWatcher({
      isGameRunning: isGameProcessRunning,
      hasEnteredGame: this.liveProbe ?? undefined,
      restore: async () => {
        try {
          const ok = this.store.restore({
            lockTimeoutMs: 10000,
            ...(finalDir ? { finalDir } : {}),
          });
          this.applied = this.store.applied();
          return ok;
        } catch (error) {
          // 游戏还占着文件：记录还在，停止注入/下次启动时会再试
          this.applied = this.store.applied();
          buildLog.warn(`对局中还原出错：${(error as Error)?.message ?? String(error)}`);
          return false;
        }
      },
      log: (message) => buildLog.info(message),
    });
    this.liveRestore.arm();
  }

  /** 停止注入：立刻还原（用户点「停止注入」） */
  async stop(): Promise<void> {
    this.liveRestore?.cancel();
    this.liveRestore = null;
    const finalDir = wadFinalDir();
    try {
      if (this.store.applied()) {
        this.store.restore({ lockTimeoutMs: 5000, ...(finalDir ? { finalDir } : {}) });
      }
      this.applied = false;
    } catch (error) {
      // 还原失败时记录还在，下次启动继续
      console.warn('[WADALIGN] 还原失败：', error);
      this.applied = this.store.applied();
    }
  }

  /** 程序退出：游戏在跑就先不动（它正读着 WAD），留给下次启动还原 */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.liveRestore?.cancel();
    this.liveRestore = null;
    if (!this.store.applied()) {
      this.applied = false;
      return;
    }
    if (await isGameProcessRunning()) {
      this.applied = true;
      return;
    }
    await this.stop();
  }

  /** 启动时的恢复：上次崩溃/被杀留下的补丁，游戏没跑就还回去 */
  async recoverAtStartup(): Promise<void> {
    if (!this.store.applied()) {
      this.applied = false;
      return;
    }
    if (await isGameProcessRunning()) {
      this.applied = true;
      return;
    }
    try {
      this.store.restore({ lockTimeoutMs: 5000, ...(wadFinalDir() ? { finalDir: wadFinalDir()! } : {}) });
      this.applied = this.store.applied();
    } catch (error) {
      console.warn('[WADALIGN] 启动恢复失败：', error);
      this.applied = true;
    }
  }
}

export const wadAlignInjector = new WadAlignInjector();

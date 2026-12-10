/**
 * wadalign 注入后端：把皮肤包对齐进游戏自己的 WAD，就地打补丁/还原。
 *
 * 对应 Rose 1.6.0 `injection/core/backend.py` 的 `WadAlignBackend`（提交 a9b755cd），
 * 但触发方式按本项目的习惯：用户点「使用皮肤」时构建并写入，点「停止注入」或退出时还原。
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
import { GameFilesPatched, buildPatch } from '../wadalign/build';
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

  constructor() {
    this.applied = this.store.applied();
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
        // 地图未知（注入发生在选人界面）：先按召唤峡谷(11)建，放不下再试嚎哭深渊(12)，
        // 最后才按「不知道地图」建（会跳过借地图槽的 bank）。地图 ID 只影响
        // 「借哪张地图的 _events.bnk 槽」和地图 WAD 的文件，借错了顶多少个音效，不会写坏。
        for (const mapId of [11, 12, null] as Array<number | null>) {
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
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error as Error)?.message ?? String(error) };
    } finally {
      this.applying = false;
    }
  }

  /** 停止注入：立刻还原（用户点「停止注入」） */
  async stop(): Promise<void> {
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

/**
 * Blitz DLL 渲染器编排：KIWI 对局 → 注入 DLL → 按 Blitz 的顺序发消息。
 *
 * DLL 注入后自己读游戏 UI 状态树（ClientStates/Gameplay/UX/LoL/Kiwi/
 * KiwiAugmentSelection/...），在游戏内画出当前弹出海克斯的 S/A/B/C/D 评级 ——
 * 「高亮当前选项」由 DLL 白送，不需要我们自己读内存或找 LCU 事件。
 *
 * 发送顺序与 Blitz 的 onInject 一致：offsets("1000") → augments("1004") →
 * settings("1001")。数据全部复用一期成果：
 *  - 评级：loadChampionTiers 的结果（Blitz REST，带本地缓存）；
 *  - 静态名字/图标/哈希：utils.iesdev.com 的 mayham augments 表（见 static-augments.ts）；
 *  - offsets：blitz-native.blitz.gg 的版本表（见 offsets.ts）。
 *
 * 失败语义：Blitz 没装 / Blitz 自己在跑 / 注入超时 / 没有该版本的 offsets →
 * 返回非 ready 状态。2026-12-29 起我们自己的覆盖层窗口已移除：失败不再弹
 * 兜底窗，原因只进 debug.log（设置页「海克斯推荐」里能看到状态行）。
 */
import { BlitzDll, PROCESS_POLL_INTERVAL_MS, patchFromVersion } from './core';
import { blitzDebugLog } from './debug';
import { generateJson, generateOverlaySettings } from './fb';
import { buildKiwiAugmentsPayload } from './payload';
import { fetchOffsetsForVersion } from './offsets';
import { fetchStaticAugments } from './static-augments';
import type { ChampionRecommend } from '../types';

/** waiting = 英雄已锁定但游戏进程还没启动（等它出现才能注入） */
export type BlitzStatus = 'off' | 'unavailable' | 'idle' | 'waiting' | 'injecting' | 'ready' | 'failed';

export interface BlitzRendererStatus {
  status: BlitzStatus;
  lastError: string | null;
  /** 当前对局进程里是否已注入 */
  injected: boolean;
}

/** 英雄原画（payload 顶层 Logo，Blitz 同样带；拿不到就省略，DLL 可选处理） */
const CHAMPION_SPLASH_URL = 'https://blitz-cdn.blitz.gg/blitz/lol/champion';

/** 一期的评级表（augmentID → {tier}）转成 payload 构造要的形态 */
const toStatsMap = (augments: Record<number, { tier: number }>): Record<string, { tier: number }> => {
  const result: Record<string, { tier: number }> = {};
  for (const [key, entry] of Object.entries(augments)) {
    result[key] = { tier: entry.tier };
  }
  return result;
};

/** 英雄原画 → 纯 base64（与 Blitz 一致：去掉 data URL 前缀，DLL 按纯 base64 解码）；失败返回 null（不用 Buffer，主进程里它可能被 polyfill） */
const fetchChampionLogo = async (championId: number): Promise<string | null> => {
  try {
    const response = await fetch(`${CHAMPION_SPLASH_URL}/${championId}.png`);
    if (!response.ok) {
      return null;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  } catch {
    return null;
  }
};

class BlitzRenderer {
  private readonly dll = new BlitzDll();
  private status: BlitzStatus = 'idle';
  private lastError: string | null = null;
  private offsetsSent = false;
  private settingsSent = false;
  /** 在途发送（并发触发合并用）；进程退出监视（就绪后以进程退出为准清理） */
  private inflight: Promise<BlitzStatus> | null = null;
  private inflightChampion: number | null = null;
  private gameExitWatch: NodeJS.Timeout | null = null;

  getStatus(): BlitzRendererStatus {
    return { status: this.status, lastError: this.lastError, injected: this.dll.injectedFlag };
  }

  /**
   * 为当前对局的英雄同步 Blitz 覆盖层。幂等：offsets/settings 每局只发一次，
   * augments 每次调用都重发（换英雄/刷新数据时）。返回最终状态。
   */
  async sendForChampion(
    championId: number | null,
    recommend: ChampionRecommend | null,
    locale = 'zh_CN',
    /** 状态变化回调（预留；覆盖层窗口移除后 service 不再传） */
    onProgress?: () => void
  ): Promise<BlitzStatus> {
    // 并发触发会撞车（英雄锁定 / 对局开始相位 / LCU 重连都会调）：同英雄直接复用
    // 在途结果，不同英雄等在途跑完后用最新数据再跑一遍。2026-12-29 第三次实测：
    // 三条流同时跑，同一份数据发了三遍。
    if (this.inflight) {
      if (this.inflightChampion === championId) {
        return this.inflight;
      }
      await this.inflight.catch(() => 'idle' as BlitzStatus);
    }
    const promise = this.runSendForChampion(championId, recommend, locale, onProgress).finally(() => {
      if (this.inflight === promise) {
        this.inflight = null;
      }
    });
    this.inflight = promise;
    this.inflightChampion = championId;
    return promise;
  }

  private async runSendForChampion(
    championId: number | null,
    recommend: ChampionRecommend | null,
    locale = 'zh_CN',
    onProgress?: () => void
  ): Promise<BlitzStatus> {
    blitzDebugLog(`sendForChampion: championId=${championId ?? '(无)'} locale=${locale} 评级=${recommend ? `${Object.keys(recommend.augments).length} 条` : '(无)'}`);
    if (!this.dll.load()) {
      this.status = 'unavailable';
      this.lastError = '未找到 Blitz 安装（blitz_core.node / safe_x64_injector.exe）';
      blitzDebugLog(`renderer: ${this.lastError}`);
      return this.status;
    }
    if (!championId) {
      this.status = 'idle';
      return this.status;
    }
    if (await this.dll.isBlitzRunning()) {
      // Blitz 自己在跑：它的覆盖层已生效，我们不重复注入
      this.status = 'unavailable';
      this.lastError = 'Blitz 正在运行，使用它自己的覆盖层';
      blitzDebugLog(`renderer: ${this.lastError}`);
      return this.status;
    }

    // 英雄锁定时游戏进程往往还没启动（全员锁定+确认后才拉起），先等它出现
    this.status = 'waiting';
    this.lastError = null;
    onProgress?.();
    blitzDebugLog('renderer: 等待游戏进程出现…');
    const waited = await this.dll.waitForGameProcess();
    if (waited.pid <= 0) {
      if (waited.reason === '对局已结束') {
        // cleanupOnGameEnd 已把状态置回 idle
        blitzDebugLog('renderer: 等待期间对局已结束');
        return this.status;
      }
      this.status = 'failed';
      this.lastError = waited.reason;
      blitzDebugLog(`renderer: ${this.lastError}`);
      return this.status;
    }

    // Blitz 门槛：等窗口稳定可见+可响应再注入。进程刚起就注入会让 DLL 过早
    // 钩 dxgi、游戏载入明显变慢（2026-12-29 第三次实测观察到的现象）；
    // 超时照常注入，注入重试兜底。
    blitzDebugLog('renderer: 等游戏窗口就绪…');
    await this.dll.waitForWindowReady();

    this.status = 'injecting';
    onProgress?.();
    const injected = await this.dll.ensureInjected();
    if (!injected) {
      this.status = 'failed';
      this.lastError = `DLL 注入未确认：${this.dll.lastFailureReason}`;
      blitzDebugLog(`renderer: ${this.lastError}（详见 debug.log）`);
      return this.status;
    }
    this.status = 'ready';
    this.lastError = null;
    blitzDebugLog('renderer: 注入就绪，开始发数据');
    // DLL 的覆盖层会话依赖心跳活性（DLL 内部字符串："ClearActiveID() because
    // it isn't marked alive anymore"），就绪后盯进程退出：退出就立即清理，
    // 不再单纯依赖相位事件（2026-12-29 第三次实测：局内相位 None 误触发清理、
    // 心跳断掉把游戏内评级清掉了）。
    this.startGameExitWatch();

    try {
      // 1. offsets（每局一次）
      if (!this.offsetsSent) {
        const version = this.dll.gameVersion();
        const offsets = version ? await fetchOffsetsForVersion(version) : null;
        if (offsets) {
          const payload = generateJson('1000', offsets);
          if (payload) {
            this.dll.send(payload, '1000-offsets');
            this.offsetsSent = true;
            blitzDebugLog(`renderer: 已发 offsets（版本 ${version}）`);
          }
        } else {
          this.lastError = `没有版本 ${version || '(未知)'} 的 offsets`;
          blitzDebugLog(`renderer: ${this.lastError}`);
        }
      }

      // 2. augments payload（Blitz 顺序：在 settings 之前）
      if (recommend) {
        const patch = recommend.patch || patchFromVersion(this.dll.gameVersion());
        const staticAugments = patch ? await fetchStaticAugments(patch, locale) : null;
        const payload = buildKiwiAugmentsPayload(toStatsMap(recommend.augments), staticAugments ?? {});
        const logo = await fetchChampionLogo(championId);
        if (logo) {
          (payload as Record<string, unknown>).Logo = logo;
        }
        blitzDebugLog(`renderer: 1004 负载 ${Object.keys(payload).length} 个键（静态表 ${staticAugments ? `${Object.keys(staticAugments).length} 条` : '(无)'}，Logo ${logo ? '有' : '无'}）`);
        const flat = generateJson('1004', payload);
        if (flat) {
          this.dll.send(flat, '1004-augments');
        }
      }

      // 3. settings：开启海克斯评级覆盖层
      if (!this.settingsSent) {
        this.dll.send(generateOverlaySettings('1001', true, this.dll.gameWindowSize()), '1001-settings');
        this.settingsSent = true;
        blitzDebugLog('renderer: 已发 1001 设置（arenaAugments=true）');
      }
    } catch (error: any) {
      this.status = 'failed';
      this.lastError = `${error?.message ?? error}`;
      blitzDebugLog(`renderer: 发数据出错 ${this.lastError}`);
    }
    return this.status;
  }

  /** 总开关关闭时：把 DLL 覆盖层关掉（settings 里 arenaAugments=false） */
  setAugmentsEnabled(enabled: boolean): void {
    if (this.status === 'ready' && this.dll.available) {
      this.dll.send(generateOverlaySettings('1001', enabled, this.dll.gameWindowSize()));
    }
  }

  /** 游戏进程是否还在跑（service 用它判断 'None' 相位是不是真结束） */
  isGameProcessRunning(): boolean {
    return this.dll.gamePid() > 0;
  }

  /** 就绪后盯游戏进程退出：每 2 秒查一次 pid，退出就立即清理会话 */
  private startGameExitWatch(): void {
    this.stopGameExitWatch();
    this.gameExitWatch = setInterval(() => {
      if (this.dll.gamePid() > 0) {
        return;
      }
      blitzDebugLog('gameExitWatch: 游戏进程退出，清理会话');
      this.cleanupOnGameEnd('游戏进程退出');
    }, PROCESS_POLL_INTERVAL_MS);
  }

  private stopGameExitWatch(): void {
    if (this.gameExitWatch) {
      clearInterval(this.gameExitWatch);
      this.gameExitWatch = null;
    }
  }

  /** 一局结束/切到非 KIWI：停心跳删通道；下一局重新注入 */
  cleanupOnGameEnd(reason = '相位结束'): void {
    this.stopGameExitWatch();
    if (this.status !== 'idle') {
      blitzDebugLog(`cleanupOnGameEnd(${reason}): 从 ${this.status} 清理（注入=${this.dll.injectedFlag}）`);
    }
    this.dll.cleanup();
    this.offsetsSent = false;
    this.settingsSent = false;
    if (
      this.status === 'ready' ||
      this.status === 'failed' ||
      this.status === 'injecting' ||
      this.status === 'waiting'
    ) {
      this.status = 'idle';
    }
  }

  /** 应用退出清理 */
  dispose(): void {
    this.cleanupOnGameEnd();
    this.status = 'off';
  }
}

export const blitzRenderer = new BlitzRenderer();

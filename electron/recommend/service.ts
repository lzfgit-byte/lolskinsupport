/**
 * 推荐服务：盯对局流程 → 拉每英雄评级表 → 驱动 Blitz DLL 渲染器。
 *
 * 数据流：
 *   gameflowMonitor（LCU）发现海克斯大乱斗（queueId 2400/3270）+ 英雄锁定
 *     → loadChampionTiers 拉该英雄的海克斯/装备评级（官方优先、回退 Blitz）。
 * 渲染统一走 Blitz DLL（electron/recommend/blitz/）：注入 DLL + 发
 * offsets/settings/augments，DLL 自己在游戏内画出当前弹出选项的评级。
 *
 * 2026-12-29 起不再有我们自己的透明覆盖层窗口（用户拍板移除）：注入失败
 * 不弹兜底窗，原因只进 debug.log（BLITZ-DLL-RECOMMEND.md §8 排错）。
 *
 * 注意：构造器不访问其它模块（gameflowMonitor/lcuConnector 存在循环依赖，
 * 事件只在 init() 之后才会触发，避免 TDZ）。
 */
import { detectLocaleConfigFile, readLocaleConfigFile } from '../export/locale-watcher';
import { gameflowMonitor } from '../http/gameflowMonitor';
import { lcuConnector } from '../http/lcuConnector';
import { blitzRenderer } from './blitz/renderer';
import { blitzDebugLog } from './blitz/debug';
import { isKiwiQueue } from './grades';
import {
  getRecommendEnabled,
  getRecommendSource,
  setRecommendEnabled as writeEnabled,
  setRecommendSource as writeSource
} from './settings';
import { loadChampionTiers } from './sources';
import type { ChampionRecommend, RecommendSettingsView } from './types';

class RecommendService {
  private initialized = false;
  private queueId: number | null = null;
  private championId: number | null = null;
  private recommend: ChampionRecommend | null = null;
  /** 并发加载序号：只接受最新一次的加载结果 */
  private loadSeq = 0;

  /** 挂事件监听。main/index.ts 在 createWindow 之后调用一次 */
  init(): void {
    if (this.initialized) {
      return;
    }
    this.initialized = true;
    gameflowMonitor.on('champion-selected', (args: { championId?: number; queueId?: number | null }) => {
      void this.onChampionSelected(args);
    });
    gameflowMonitor.on('queue-id-detected', (args: { queueId?: number | null }) => {
      void this.onQueueDetected(args);
    });
    gameflowMonitor.on('phase-changed', (phase: string) => {
      this.onPhaseChanged(phase);
    });
    lcuConnector.on('connected', () => {
      void this.restoreFromLcu();
    });
    // 服务启动时 LCU 可能已经连上（或随后才连上由 connected 事件兜底）
    void this.restoreFromLcu();
  }

  private async readQueueId(): Promise<number | null> {
    try {
      const session = await lcuConnector.getGameflowSession();
      const id = session?.gameData?.queue?.id;
      return typeof id === 'number' ? id : null;
    } catch {
      return null;
    }
  }

  /** LCU 连接/重连后尽力恢复当前对局状态（重启场景） */
  private async restoreFromLcu(): Promise<void> {
    const queueId = await this.readQueueId();
    if (queueId !== null) {
      await this.onQueueDetected({ queueId });
    }
  }

  private async onQueueDetected(args: { queueId?: number | null }): Promise<void> {
    const queueId = typeof args?.queueId === 'number' ? args.queueId : null;
    if (queueId === null) {
      return;
    }
    this.queueId = queueId;
    if (!isKiwiQueue(queueId)) {
      // 不在海克斯大乱斗：清掉对局相关的状态
      blitzDebugLog(`service: 队列 → ${queueId}（非海克斯大乱斗），清掉对局状态`);
      this.championId = null;
      this.recommend = null;
      blitzRenderer.cleanupOnGameEnd();
      return;
    }
    if (this.championId) {
      await this.loadForChampion(this.championId);
    }
    // 还没锁定英雄：等 champion-selected 事件再拉数据
  }

  private async onChampionSelected(args: { championId?: number; queueId?: number | null }): Promise<void> {
    const championId = typeof args?.championId === 'number' ? args.championId : null;
    if (!championId) {
      return;
    }
    let queueId = typeof args?.queueId === 'number' ? args.queueId : null;
    if (queueId === null) {
      queueId = await this.readQueueId();
    }
    this.queueId = queueId;
    this.championId = championId;
    if (!isKiwiQueue(queueId)) {
      this.recommend = null;
      return;
    }
    await this.loadForChampion(championId);
  }

  private onPhaseChanged(phase: string): void {
    blitzDebugLog(`service: 相位 → ${phase}`);
    // LCU 断线重连（网络抖动）也会报 None：游戏进程还在跑就说明不是真结束，
    // 别清理（DLL 覆盖层会话依赖心跳活性，局内清理会把游戏内评级清掉），
    // 交给 gameExitWatch 在进程退出时清理。
    if (phase === 'None' && blitzRenderer.isGameProcessRunning()) {
      blitzDebugLog('service: 相位 None 但游戏进程还在跑，按 LCU 抖动处理，不清理');
      return;
    }
    // 对局结束清场（相位集合与 wadalign 还原兜底一致）
    if (phase === 'EndOfGame' || phase === 'PreEndOfGame' || phase === 'WaitingForStats' || phase === 'None') {
      this.recommend = null;
      this.championId = null;
      blitzRenderer.cleanupOnGameEnd(`相位 ${phase}`);
    } else if (phase === 'InProgress' || phase === 'GameStart') {
      // 对局开始（游戏进程此时才真正起来）：立即再试一次注入。
      // 英雄锁定发生在选人阶段、进程往往还没启动，主路径靠 waitForGameProcess 轮询兜底，
      // 这里不等相位名猜错——就算相位没触发，轮询也会接管。
      if (getRecommendEnabled() && isKiwiQueue(this.queueId) && this.championId) {
        void this.applyBlitz();
      }
    }
  }

  private async loadForChampion(championId: number): Promise<void> {
    const seq = ++this.loadSeq;
    try {
      const recommend = await loadChampionTiers(championId, getRecommendSource());
      if (seq !== this.loadSeq) {
        return; // 已经有更新的加载在跑
      }
      this.recommend = recommend;
      console.log(
        `[RECOMMEND] 英雄 ${championId} 评级：${
          recommend
            ? `${Object.keys(recommend.augments).length} 海克斯 / ${Object.keys(recommend.items).length} 装备（源 ${recommend.source}${recommend.fromCache ? '，缓存' : ''}）`
            : '无数据'
        }`
      );
    } catch (error: any) {
      if (seq !== this.loadSeq) {
        return;
      }
      console.warn('[RECOMMEND] 评级加载失败:', error);
    } finally {
      if (seq === this.loadSeq) {
        void this.applyBlitz();
      }
    }
  }

  /** 游戏客户端当前语言（静态海克斯表按语言取；DLL 按名字文本匹配，语言要对上） */
  private currentGameLocale(): string {
    try {
      for (const file of detectLocaleConfigFile()) {
        const info = readLocaleConfigFile(file);
        if (info?.valid && info.locale) {
          return info.locale;
        }
      }
    } catch {
      // 检测失败按默认语言
    }
    return 'zh_CN';
  }

  /** 把当前对局的评级发给 DLL（幂等；并发触发在渲染器里合并） */
  private async applyBlitz(): Promise<void> {
    if (!getRecommendEnabled() || !isKiwiQueue(this.queueId)) {
      return;
    }
    const status = await blitzRenderer.sendForChampion(
      this.championId,
      this.recommend,
      this.currentGameLocale()
    );
    if (status === 'ready' && !getRecommendEnabled()) {
      // 等待期间用户把总开关关了：DLL 就绪后直接关掉它的评级
      blitzRenderer.setAugmentsEnabled(false);
    }
  }

  /** 当前设置 + Blitz 渲染器状态（设置页用） */
  getSettings(): RecommendSettingsView {
    return {
      enabled: getRecommendEnabled(),
      source: getRecommendSource(),
      blitz: blitzRenderer.getStatus()
    };
  }

  /** 任意英雄的推荐（调试用） */
  async getForChampion(championId: number): Promise<ChampionRecommend | null> {
    return loadChampionTiers(championId, getRecommendSource());
  }

  /** 启用开关：关掉时关掉游戏内评级；打开时若在局内立即拉数据注入 */
  setEnabled(enabled: boolean): RecommendSettingsView {
    writeEnabled(enabled);
    if (enabled) {
      if (isKiwiQueue(this.queueId) && this.championId) {
        void this.loadForChampion(this.championId);
      } else if (isKiwiQueue(this.queueId)) {
        void this.applyBlitz();
      }
    } else {
      blitzRenderer.setAugmentsEnabled(false);
    }
    return this.getSettings();
  }

  /** 切换数据源：在局内时立即按新源重拉 */
  setSource(source: string): RecommendSettingsView {
    writeSource(source);
    if (isKiwiQueue(this.queueId) && this.championId) {
      void this.loadForChampion(this.championId);
    }
    return this.getSettings();
  }

  /** 退出清理（幂等） */
  dispose(): void {
    blitzRenderer.dispose();
  }
}

export const recommendService = new RecommendService();
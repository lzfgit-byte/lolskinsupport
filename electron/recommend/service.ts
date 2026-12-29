/**
 * 推荐服务：盯对局流程 → 拉每英雄评级表 → 驱动渲染器。
 *
 * 数据流：
 *   gameflowMonitor（LCU）发现海克斯大乱斗（queueId 2400/3270）+ 英雄锁定
 *     → loadChampionTiers 拉该英雄的海克斯/装备评级（官方优先、回退 Blitz）。
 * 渲染器由 RECOMMEND_RENDERER 设置决定：
 *   - auto（默认）/ blitz：先试 Blitz DLL（electron/recommend/blitz/：注入 +
 *     发 offsets/settings/augments，DLL 自己在游戏内画出当前选项的评级），
 *     没装/注入失败/无数据时回退下面的覆盖层窗口；
 *   - overlay：透明置顶覆盖层窗口显示整张评级表（S/A/B/C/D）。
 *
 * 注意：构造器不访问其它模块（gameflowMonitor/lcuConnector 存在循环依赖，
 * 事件只在 init() 之后才会触发，避免 TDZ）。
 */
import { BrowserWindow, screen } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolvePreload } from '../utils/KitUtil';
import { detectLocaleConfigFile, readLocaleConfigFile } from '../export/locale-watcher';
import { gameflowMonitor } from '../http/gameflowMonitor';
import { lcuConnector } from '../http/lcuConnector';
import { blitzRenderer } from './blitz/renderer';
import { blitzDebugLog } from './blitz/debug';
import { isKiwiQueue } from './grades';
import {
  getOverlayPosition,
  getRecommendEnabled,
  getRecommendRenderer,
  getRecommendSource,
  saveOverlayPosition,
  setRecommendEnabled as writeEnabled,
  setRecommendRenderer as writeRenderer,
  setRecommendSource as writeSource
} from './settings';
import { loadChampionTiers } from './sources';
import type { ChampionRecommend, RecommendOverlayState } from './types';

/** 覆盖层窗口默认尺寸 */
const OVERLAY_WIDTH = 360;
const OVERLAY_HEIGHT = 640;
/** 状态推送通道（主进程 → 覆盖层窗口；渲染层封装见 src/utils/recommend/ipc.ts） */
const OVERLAY_CHANNEL = 'recommend-overlay-state';

const defaultOverlayPosition = (): { x: number; y: number } => {
  try {
    const area = screen.getPrimaryDisplay().workArea;
    return { x: area.x + area.width - OVERLAY_WIDTH - 24, y: area.y + 96 };
  } catch {
    return { x: 1200, y: 96 };
  }
};

class RecommendService {
  private initialized = false;
  private overlayWin: BrowserWindow | null = null;
  private queueId: number | null = null;
  private championId: number | null = null;
  private recommend: ChampionRecommend | null = null;
  private loading = false;
  private error: string | null = null;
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
      this.error = null;
      blitzRenderer.cleanupOnGameEnd();
      this.hideOverlay();
      this.pushState();
      return;
    }
    if (this.championId) {
      await this.loadForChampion(this.championId);
    } else {
      // 还没锁定英雄：先显示「等待选人」，等 champion-selected 事件再拉数据
      this.pushState();
      this.showOverlay();
    }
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
      this.pushState();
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
      this.hideOverlay();
      this.pushState();
    } else if (phase === 'InProgress' || phase === 'GameStart') {
      // 对局开始（游戏进程此时才真正起来）：立即再试一次注入。
      // 英雄锁定发生在选人阶段、进程往往还没启动，主路径靠 waitForGameProcess 轮询兜底，
      // 这里不等相位名猜错——就算相位没触发，轮询也会接管。
      if (
        getRecommendEnabled() &&
        isKiwiQueue(this.queueId) &&
        this.championId &&
        getRecommendRenderer() !== 'overlay'
      ) {
        void this.applyRendererChoice();
      }
    }
  }

  private async loadForChampion(championId: number): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading = true;
    this.error = null;
    this.pushState();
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
      this.error = `${error?.message ?? error}`;
      console.warn('[RECOMMEND] 评级加载失败:', error);
    } finally {
      if (seq === this.loadSeq) {
        this.loading = false;
        this.pushState();
        void this.applyRendererChoice();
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

  /**
   * 按设置选渲染器：
   * - overlay：只用自己的覆盖层窗口；
   * - auto/blitz：先显示自己的覆盖层兜底（注入等待最长 60 秒），再试 Blitz DLL
   *   （注入 + 发数据）；DLL 就绪时隐藏自己的窗口，避免两个覆盖层叠着。
   */
  private async applyRendererChoice(): Promise<void> {
    if (!getRecommendEnabled() || !isKiwiQueue(this.queueId)) {
      return;
    }
    if (getRecommendRenderer() === 'overlay') {
      this.showOverlay();
      return;
    }
    this.showOverlay();
    const status = await blitzRenderer.sendForChampion(
      this.championId,
      this.recommend,
      this.currentGameLocale(),
      // 等游戏进程/注入期间状态会变，实时推送让覆盖层提示跟上
      () => this.pushState()
    );
    this.pushState();
    if (status === 'ready') {
      if (!getRecommendEnabled()) {
        // 等待期间用户把总开关关了：DLL 就绪后直接关掉它的评级
        blitzRenderer.setAugmentsEnabled(false);
      } else {
        this.hideOverlay();
      }
    }
  }

  /** 当前状态（覆盖层窗口与未来设置页都用它） */
  getState(): RecommendOverlayState {
    return {
      enabled: getRecommendEnabled(),
      source: getRecommendSource(),
      renderer: getRecommendRenderer(),
      blitz: blitzRenderer.getStatus(),
      inKiwiGame: isKiwiQueue(this.queueId),
      queueId: this.queueId,
      championId: this.championId,
      recommend: this.recommend,
      loading: this.loading,
      error: this.error,
      visible: !!this.overlayWin && !this.overlayWin.isDestroyed() && this.overlayWin.isVisible()
    };
  }

  private pushState(): void {
    try {
      const win = this.overlayWin;
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send(OVERLAY_CHANNEL, this.getState());
      }
    } catch {
      // webContents 可能已销毁，忽略即可
    }
  }

  /** 手动刷新当前对局的推荐（重读队列 + 重拉评级） */
  async refresh(): Promise<RecommendOverlayState> {
    const queueId = await this.readQueueId();
    if (queueId !== null) {
      this.queueId = queueId;
    }
    if (this.championId && isKiwiQueue(this.queueId)) {
      await this.loadForChampion(this.championId);
    } else {
      this.pushState();
    }
    return this.getState();
  }

  /** 任意英雄的推荐（调试 / 未来应用内页面用） */
  async getForChampion(championId: number): Promise<ChampionRecommend | null> {
    return loadChampionTiers(championId, getRecommendSource());
  }

  /** 启用开关：关掉时隐藏覆盖层；打开时若在局内立即拉数据 */
  setEnabled(enabled: boolean): RecommendOverlayState {
    writeEnabled(enabled);
    if (enabled) {
      if (isKiwiQueue(this.queueId) && this.championId) {
        void this.loadForChampion(this.championId);
      } else if (isKiwiQueue(this.queueId)) {
        void this.applyRendererChoice();
      }
    } else {
      blitzRenderer.setAugmentsEnabled(false);
      this.hideOverlay();
    }
    return this.getState();
  }

  /** 切换数据源：在局内时立即按新源重拉 */
  setSource(source: string): RecommendOverlayState {
    writeSource(source);
    if (isKiwiQueue(this.queueId) && this.championId) {
      void this.loadForChampion(this.championId);
    }
    return this.getState();
  }

  /** 切换渲染器：auto（优先 Blitz DLL、失败回退自己的覆盖层）/ blitz / overlay */
  setRenderer(renderer: string): RecommendOverlayState {
    const next = writeRenderer(renderer);
    if (next === 'overlay') {
      blitzRenderer.cleanupOnGameEnd();
      if (getRecommendEnabled() && isKiwiQueue(this.queueId)) {
        this.showOverlay();
      }
    } else if (getRecommendEnabled() && isKiwiQueue(this.queueId)) {
      void this.applyRendererChoice();
    }
    return this.getState();
  }

  private ensureOverlayWindow(): BrowserWindow | null {
    if (this.overlayWin && !this.overlayWin.isDestroyed()) {
      return this.overlayWin;
    }
    const position = getOverlayPosition() ?? defaultOverlayPosition();
    const win = new BrowserWindow({
      x: position.x,
      y: position.y,
      width: OVERLAY_WIDTH,
      height: OVERLAY_HEIGHT,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: true,
      minimizable: false,
      maximizable: false,
      show: false,
      webPreferences: {
        preload: resolvePreload('index'),
        nodeIntegration: true,
        contextIsolation: false
      }
    });
    let saveTimer: NodeJS.Timeout | null = null;
    win.on('move', () => {
      if (saveTimer) {
        clearTimeout(saveTimer);
      }
      saveTimer = setTimeout(() => {
        saveTimer = null;
        try {
          if (!win.isDestroyed()) {
            saveOverlayPosition({ x: win.getBounds().x, y: win.getBounds().y });
          }
        } catch {
          // 记不住位置不影响使用
        }
      }, 800);
    });
    win.on('ready-to-show', () => {
      try {
        if (!win.isDestroyed()) {
          win.show();
          this.pushState();
        }
      } catch {
        // 窗口已关
      }
    });
    win.on('closed', () => {
      if (this.overlayWin === win) {
        this.overlayWin = null;
      }
    });
    if (process.env.VITE_DEV_SERVER_URL) {
      void win.loadURL(`${process.env.VITE_DEV_SERVER_URL}#/recommend-overlay`);
    } else {
      void win.loadURL(pathToFileURL(join(process.env.DIST, 'index.html')).href + '#/recommend-overlay');
    }
    this.overlayWin = win;
    return win;
  }

  /** 显示覆盖层（未启用时什么都不做） */
  showOverlay(): void {
    if (!getRecommendEnabled()) {
      return;
    }
    const win = this.ensureOverlayWindow();
    if (!win || win.isDestroyed()) {
      return;
    }
    if (win.isVisible()) {
      this.pushState();
      return;
    }
    // 还在加载首屏时交给 ready-to-show 显示，避免闪白窗
    if (!win.webContents.isLoading()) {
      win.show();
      this.pushState();
    }
  }

  /** 隐藏覆盖层（对局结束 / 用户手动关） */
  hideOverlay(): void {
    try {
      const win = this.overlayWin;
      if (win && !win.isDestroyed() && win.isVisible()) {
        win.hide();
      }
    } catch {
      // 窗口已关
    }
    this.pushState();
  }

  /** 退出清理：关掉覆盖层窗口（幂等） */
  dispose(): void {
    const win = this.overlayWin;
    this.overlayWin = null;
    try {
      if (win && !win.isDestroyed()) {
        win.destroy();
      }
    } catch {
      // 已关
    }
    blitzRenderer.dispose();
  }
}

export const recommendService = new RecommendService();

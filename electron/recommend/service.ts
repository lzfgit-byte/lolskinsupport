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
import { readLolDataFile } from '../export/lol-data';
import { configPath } from '../const';
import { readJsonConfig } from '../utils/json-config';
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
import {
  ARAM_BUILDS_QUEUE_GQL,
  SR_BUILDS_QUEUE_GQL,
  buildAramView,
  loadChampionBuilds,
  loadChampionBuildVariants,
  type BuildsView
} from './builds';
import {
  buildLoadoutPatch,
  buildPlaystyleItemSets,
  buildRunePageIds,
  buildTierItemSets,
  loadChampionKeys,
  loadRunesTable,
  normalizeChampionKey,
  pickLoadoutPage,
  resolveRecommendedConfigDir,
  writeRecommendedItemSets,
  MAX_RUNE_PAGES,
  RUNE_PAGE_PREFIX,
  type RecommendedItemSet,
  type RunePageIds
} from './game-import';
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
    // 出装/符文自动导入进游戏（用户拍板）：英雄锁定就写物品组 + 符文页
    if (getRecommendEnabled()) {
      void this.importToGame(championId);
    }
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
    // 对局结束清场（相位集合与 wadalign 还原兜底一致）。
    // 注意：这里不清 championId/recommend —— LCU 抖动（崩溃重连时游戏进程消失几秒）
    // 也会走 None 相位清理（2026-12-30 实测：None 清掉后重连回来的 GameStart 无法再触发
    // 注入，整局没有海克斯评级）。下一次英雄锁定/切换队列会覆盖或清掉它们。
    if (phase === 'EndOfGame' || phase === 'PreEndOfGame' || phase === 'WaitingForStats' || phase === 'None') {
      blitzRenderer.cleanupOnGameEnd(`相位 ${phase}`);
    } else if (phase === 'InProgress' || phase === 'GameStart') {
      // 对局开始（游戏进程此时才真正起来）：重新拉评级（带缓存）再注入——重连后旧
      // recommend 可能过期。英雄锁定发生在选人阶段、进程往往还没启动，主路径靠
      // waitForGameProcess 轮询兜底，就算相位没触发，轮询也会接管。
      if (getRecommendEnabled() && isKiwiQueue(this.queueId) && this.championId) {
        void this.loadForChampion(this.championId);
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

  /**
   * 任意英雄的出装/符文推荐（皮肤页英雄面板用）。模式跟当前对局走：
   * 海克斯大乱斗（KIWI）没有符文，只有装备分级表/命运武器（强制走 Blitz 源，
   * 官方源 kevxo 没有装备表）；其它情况（含大厅未连接）走峡谷单双排出装+符文。
   */
  async getBuilds(championId: number): Promise<BuildsView | null> {
    const queueId = await this.readQueueId();
    if (isKiwiQueue(queueId)) {
      const recommend = await loadChampionTiers(championId, 'blitz');
      return recommend ? buildAramView(recommend) : null;
    }
    return loadChampionBuilds(championId);
  }

  /** 启用开关：关掉时关掉游戏内评级；打开时若在局内立即拉数据注入 */
  setEnabled(enabled: boolean): RecommendSettingsView {
    writeEnabled(enabled);
    if (enabled) {
      // 重新打开时，已锁定英雄的对局补一次自动导入
      if (this.championId) {
        void this.importToGame(this.championId);
      }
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

  /** 随包英雄列表（heroId → 中文名/别名）；读不到时是空表 */
  private heroEntries: Record<string, { name?: string; alias?: string }> | null = null;
  private getHeroEntries(): Record<string, { name?: string; alias?: string }> {
    if (!this.heroEntries) {
      this.heroEntries = {};
      try {
        const text = readLolDataFile('hero_list.json');
        if (text) {
          const parsed = JSON.parse(text) as { hero?: Array<{ heroId?: string | number; name?: string; alias?: string }> };
          for (const entry of parsed.hero ?? []) {
            const id = `${entry.heroId ?? ''}`.trim();
            if (id) this.heroEntries[id] = entry;
          }
        }
      } catch {
        // 数据包缺失就用空表（名字回退 ID、key 回退 alias 规范化）
      }
    }
    return this.heroEntries;
  }

  /** 英雄显示名（随包数据包的中文名，物品组标题用） */
  private championDisplayName(championId: number): string {
    const entry = this.getHeroEntries()[String(championId)];
    return entry?.name || entry?.alias || String(championId);
  }

  /** 游戏用的英雄 key（DataDragon 口径）；拉不到时按 alias 规范化兜底 */
  private async resolveChampionKey(championId: number): Promise<string> {
    const keys = await loadChampionKeys('').catch(() => null);
    const byId = keys?.[String(championId)];
    if (byId) return byId;
    return normalizeChampionKey(this.getHeroEntries()[String(championId)]?.alias ?? '');
  }

  /**
   * 出装/符文推荐自动导入进游戏（用户拍板 2026-12-29：「出装推荐自动全部加到游戏里，
   * 符文默认使用第一个」）。装备写客户端 Config\Global\Recommended（!!!lss-*.json）；
   * 符文（仅召唤峡谷，海克斯大乱斗没有）走 LCU 写「LSS: <英雄>」页并激活。
   * 全程失败只记日志（blitzDebugLog + 控制台），不影响主流程。
   */
  private async importToGame(championId: number): Promise<void> {
    try {
      const championName = this.championDisplayName(championId);
      const championKey = await this.resolveChampionKey(championId);
      const queueId = await this.readQueueId();
      const sets: RecommendedItemSet[] = [];
      let runeView: BuildsView | null = null;
      if (isKiwiQueue(queueId)) {
        // 海克斯大乱斗：builds 接口没有 KIWI 行（恒 0 条），物品组借用经典斗魂竞技场
        // （450）的 build 行，每个打法一组；命运武器仍来自评级表（aram_mayhem_champion）。
        // 450 也没有行时回退评级分块（S/A/B）。
        const tierView = await this.getBuilds(championId);
        const variants = await loadChampionBuildVariants(championId, ARAM_BUILDS_QUEUE_GQL, {}).catch(() => null);
        if (variants?.length && tierView) {
          sets.push(...buildPlaystyleItemSets(variants, championKey, championName, 'LSS 评级', tierView.weapons));
        } else if (tierView) {
          sets.push(...buildTierItemSets(tierView, championKey, championName));
        }
      } else {
        // 召唤峡谷：每个打法（build_id 标签）一个物品组；符文仍取最热门一行
        const variants = await loadChampionBuildVariants(championId, SR_BUILDS_QUEUE_GQL, {}).catch(() => null);
        if (variants?.length) {
          sets.push(...buildPlaystyleItemSets(variants, championKey, championName, 'LSS 推荐'));
          runeView = variants[0].view;
        }
      }
      if (sets.length) {
        const gamePath = `${readJsonConfig(configPath).GAME_PATH ?? ''}`.trim();
        const configDir = resolveRecommendedConfigDir(gamePath);
        if (configDir) {
          const written = writeRecommendedItemSets(sets, configDir);
          blitzDebugLog(
            `import: 英雄 ${championId}（${championName}）装备集写入 ${written} 个文件（${sets
              .map((set) => set.title)
              .join('、')}） → ${configDir}`
          );
        } else {
          blitzDebugLog(`import: 没找到游戏 Config 目录（GAME_PATH=${gamePath || '未配置'}），跳过装备导入`);
        }
      }
      if (runeView && runeView.mode === 'sr') {
        const table = await loadRunesTable(runeView.patch).catch(() => null);
        const page = buildRunePageIds(runeView, table);
        if (!page) {
          blitzDebugLog('import: 符文页数据不全（缺基石/小符文/次树/碎片），跳过符文导入');
          return;
        }
        await this.importRunePage(page, championName);
      }
    } catch (error: any) {
      blitzDebugLog(`import: 英雄 ${championId} 导入失败：${error?.message ?? error}`);
      console.warn('[RECOMMEND] 自动导入失败:', error);
    }
  }

  /** LCU 写符文页并激活（GET loadouts → 挑页 → PATCH） */
  private async importRunePage(page: RunePageIds, championName: string): Promise<void> {
    const loadouts = await lcuConnector.request('GET', '/lol-loadouts/v4/loadouts/scope/account');
    const entry = Array.isArray(loadouts) ? loadouts[0] : null;
    if (!entry?.loadout) {
      blitzDebugLog('import: 读不到符文页配置（loadouts 为空），跳过符文导入');
      return;
    }
    const picked = pickLoadoutPage(entry.loadout);
    if (!picked) {
      blitzDebugLog(`import: ${MAX_RUNE_PAGES} 页符文页全被占用，跳过符文导入`);
      return;
    }
    const pageName = `${RUNE_PAGE_PREFIX} ${championName}`;
    const body = buildLoadoutPatch(entry.loadout, picked, page.perkIds, pageName);
    await lcuConnector.request('PATCH', `/lol-loadouts/v4/loadouts/${entry.id}`, body);
    blitzDebugLog(
      `import: 符文页已写入并激活（第 ${picked.pageNumber} 页，${page.perkIds.length} 个符文，页名「${pageName}」）`
    );
  }
}

export const recommendService = new RecommendService();

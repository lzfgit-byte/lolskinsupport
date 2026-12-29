/**
 * 推荐覆盖层渲染层 IPC 封装。
 * 主进程对应实现位于 electron/export/recommend.ts（自动注册为 IPC 方法）；
 * 状态推送通道 recommend-overlay-state 由 electron/recommend/service.ts 发出。
 */
import { ipcRenderer } from 'electron';
import { executeFunction } from '@/utils/ipc';
import type { ChampionRecommend, RecommendOverlayState } from './types';

/** 状态推送通道名（与主进程 service.ts 的 OVERLAY_CHANNEL 一致） */
export const RECOMMEND_STATE_CHANNEL = 'recommend-overlay-state';

/** 当前推荐状态（覆盖层挂载时先拉一次，之后靠推送） */
export const recGetState = (): Promise<RecommendOverlayState> =>
  executeFunction('recGetState');

/** 当前设置（启用开关 / 数据源 / 渲染器） */
export const recGetSettings = (): Promise<{
  enabled: boolean;
  source: RecommendOverlayState['source'];
  renderer: RecommendOverlayState['renderer'];
}> => executeFunction('recGetSettings');

/** 取任意英雄的推荐（抓取/缓存） */
export const recGetForChampion = (championId: number): Promise<ChampionRecommend | null> =>
  executeFunction('recGetForChampion', championId);

/** 启用/关闭推荐覆盖层；返回最新状态 */
export const recSetEnabled = (enabled: boolean): Promise<RecommendOverlayState> =>
  executeFunction('recSetEnabled', enabled);

/** 切换数据源：auto / official / blitz；返回最新状态 */
export const recSetSource = (source: string): Promise<RecommendOverlayState> =>
  executeFunction('recSetSource', source);

/** 切换渲染器：auto（优先 Blitz DLL、失败回退自己的覆盖层）/ blitz / overlay；返回最新状态 */
export const recSetRenderer = (renderer: string): Promise<RecommendOverlayState> =>
  executeFunction('recSetRenderer', renderer);

/** 手动刷新当前对局的推荐；返回最新状态 */
export const recRefresh = (): Promise<RecommendOverlayState> =>
  executeFunction('recRefresh');

/** 手动显示/隐藏覆盖层窗口 */
export const recShowOverlay = (): Promise<unknown> => executeFunction('recShowOverlay');
export const recHideOverlay = (): Promise<unknown> => executeFunction('recHideOverlay');

/** 订阅状态推送；返回取消订阅函数 */
export const onRecommendState = (callback: (state: RecommendOverlayState) => void): (() => void) => {
  const handler = (_event: unknown, state: RecommendOverlayState) => callback(state);
  ipcRenderer.on(RECOMMEND_STATE_CHANNEL, handler);
  return () => {
    ipcRenderer.off(RECOMMEND_STATE_CHANNEL, handler);
  };
};
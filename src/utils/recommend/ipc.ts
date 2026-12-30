/**
 * 海克斯大乱斗游戏内推荐的渲染层 IPC 封装（设置页「海克斯推荐」用）。
 * 主进程对应实现位于 electron/export/recommend.ts（自动注册为 IPC 方法）。
 * 2026-12-29 起覆盖层窗口移除：不再有状态推送通道与显示/隐藏接口，
 * 只剩设置相关调用。
 */
import { executeFunction } from '@/utils/ipc';
import type { BuildsView, ChampionRecommend, RecommendSettingsView } from './types';

/** 当前设置 + Blitz 渲染器状态（设置页打开时拉一次） */
export const recGetSettings = (): Promise<RecommendSettingsView> =>
  executeFunction('recGetSettings');

/** 取任意英雄的推荐（抓取/缓存） */
export const recGetForChampion = (championId: number): Promise<ChampionRecommend | null> =>
  executeFunction('recGetForChampion', championId);

/** 取任意英雄的出装/符文推荐（英雄面板用；模式跟当前对局走） */
export const recGetBuilds = (championId: number): Promise<BuildsView | null> =>
  executeFunction('recGetBuilds', championId);

/** 启用/关闭游戏内推荐；返回最新设置 */
export const recSetEnabled = (enabled: boolean): Promise<RecommendSettingsView> =>
  executeFunction('recSetEnabled', enabled);

/** 切换数据源：auto / official / blitz；返回最新设置 */
export const recSetSource = (source: string): Promise<RecommendSettingsView> =>
  executeFunction('recSetSource', source);

/**
 * 海克斯大乱斗游戏内推荐的 IPC 接口（设置页「海克斯推荐」用）。
 *
 * 函数名要和这里导出的名字一致 —— use-ipc-main 会把 ../export 桶里的导出
 * 自动注册成 ipcMain.handle；渲染层封装在 src/utils/recommend/ipc.ts。
 * 2026-12-29 起覆盖层窗口移除：不再有状态推送 / 显示隐藏 / 渲染器切换接口。
 */
import { recommendService } from '../recommend/service';

/** 当前设置 + Blitz DLL 渲染器状态 */
export const recGetSettings = () => recommendService.getSettings();

/** 取任意英雄的推荐（抓取/缓存）；调试用 */
export const recGetForChampion = (championId: number) =>
  recommendService.getForChampion(Number(championId));

/** 取任意英雄的出装/符文推荐（皮肤页英雄面板用；模式跟当前对局走） */
export const recGetBuilds = (championId: number) => recommendService.getBuilds(Number(championId));

/** 启用/关闭游戏内推荐 */
export const recSetEnabled = (enabled: boolean) => recommendService.setEnabled(!!enabled);

/** 切换数据源：auto（官方优先回退 Blitz）/ official / blitz */
export const recSetSource = (source: string) => recommendService.setSource(`${source ?? ''}`);

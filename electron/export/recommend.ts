/**
 * 海克斯大乱斗推荐覆盖层的 IPC 接口。
 *
 * 函数名要和这里导出的名字一致 —— use-ipc-main 会把 ../export 桶里的导出
 * 自动注册成 ipcMain.handle；渲染层封装在 src/utils/recommend/ipc.ts。
 * 状态推送通道 recommend-overlay-state 由 electron/recommend/service.ts 发出。
 */
import { recommendService } from '../recommend/service';
import { getRecommendEnabled, getRecommendRenderer, getRecommendSource } from '../recommend/settings';

/** 当前推荐状态（覆盖层窗口挂载时先拉一次，之后靠推送） */
export const recGetState = () => recommendService.getState();

/** 当前设置（启用开关 / 数据源 / 渲染器） */
export const recGetSettings = () => ({
  enabled: getRecommendEnabled(),
  source: getRecommendSource(),
  renderer: getRecommendRenderer()
});

/** 取任意英雄的推荐（抓取/缓存）；调试与未来应用内页面用 */
export const recGetForChampion = (championId: number) =>
  recommendService.getForChampion(Number(championId));

/** 启用/关闭推荐覆盖层 */
export const recSetEnabled = (enabled: boolean) => recommendService.setEnabled(!!enabled);

/** 切换数据源：auto（官方优先回退 Blitz）/ official / blitz */
export const recSetSource = (source: string) => recommendService.setSource(`${source ?? ''}`);

/** 切换渲染器：auto（优先 Blitz DLL、失败回退自己的覆盖层）/ blitz / overlay */
export const recSetRenderer = (renderer: string) => recommendService.setRenderer(`${renderer ?? ''}`);

/** 手动刷新当前对局的推荐 */
export const recRefresh = () => recommendService.refresh();

/** 手动显示/隐藏覆盖层窗口 */
export const recShowOverlay = () => recommendService.showOverlay();
export const recHideOverlay = () => recommendService.hideOverlay();

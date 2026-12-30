import type { ShowSliderConfirmType } from '@ghs/constant';
import { requestHtmlByWindows } from '../../electron/http';
import { executeFunction } from '@/utils/ipc';

/**
 * 获取图片
 * export const getSkinPath = () => {
 * @param url
 */
export const f_getSkinPath = async (): Promise<string> => {
  return executeFunction('getSkinPath');
};
/**
 * export const getScreenshotPath = () => {
 */
export const f_getScreenshotPath = async (): Promise<string> => {
  return executeFunction('getScreenshotPath');
};
/**
 * export const getMultiKillCaptureEnabled = () => {
 * 多杀截图：总开关
 */
export const f_getMultiKillCaptureEnabled = async (): Promise<boolean> => {
  return executeFunction('getMultiKillCaptureEnabled');
};
/**
 * export const setMultiKillCaptureEnabled = () => {
 */
export const f_setMultiKillCaptureEnabled = async (value: boolean): Promise<boolean> => {
  return executeFunction('setMultiKillCaptureEnabled', value);
};
/**
 * export const getMultiKillCaptureDelay = () => {
 * 多杀截图：事件后等待多少毫秒再开始连拍
 */
export const f_getMultiKillCaptureDelay = async (): Promise<number> => {
  return executeFunction('getMultiKillCaptureDelay');
};
/**
 * export const setMultiKillCaptureDelay = () => {
 */
export const f_setMultiKillCaptureDelay = async (value: number): Promise<number> => {
  return executeFunction('setMultiKillCaptureDelay', value);
};
/**
 * export const getMultiKillCaptureWindow = () => {
 * 多杀截图：连拍总时长
 */
export const f_getMultiKillCaptureWindow = async (): Promise<number> => {
  return executeFunction('getMultiKillCaptureWindow');
};
/**
 * export const setMultiKillCaptureWindow = () => {
 */
export const f_setMultiKillCaptureWindow = async (value: number): Promise<number> => {
  return executeFunction('setMultiKillCaptureWindow', value);
};
/**
 * export const getMultiKillCaptureDebug = () => {
 * 多杀截图：是否保存连拍过程中的每一帧（调试用）
 */
export const f_getMultiKillCaptureDebug = async (): Promise<boolean> => {
  return executeFunction('getMultiKillCaptureDebug');
};
/**
 * export const setMultiKillCaptureDebug = () => {
 */
export const f_setMultiKillCaptureDebug = async (value: boolean): Promise<boolean> => {
  return executeFunction('setMultiKillCaptureDebug', value);
};
/**
 * export const getSkinDefaultSuffix = () => {
 */
export const f_getSkinDefaultSuffix = async (): Promise<string> => {
  return executeFunction('getSkinDefaultSuffix');
};
/**
 * export const getGamePath = () => {
 */
export const f_getGamePath = async (): Promise<string> => {
  return executeFunction('getGamePath');
};
/**
 * export const getOverlayPath = () => {
 */
export const f_getOverlayPath = async (): Promise<string> => {
  return executeFunction('getOverlayPath');
};
/**
 * export const getOverlayConfigPath = () => {
 */
export const f_getOverlayConfigPath = async (): Promise<string> => {
  return executeFunction('getOverlayConfigPath');
};
/**
 * export const getModToolsPath = () => {
 */
export const f_getModToolsPath = async (): Promise<string> => {
  return executeFunction('getModToolsPath');
};
/**
 * 注入后端：wadalign（新版，默认）/ ltk（旧版 LTK Manager 桥）
 * export const getInjectionBackend = () => {}
 */
export const f_getInjectionBackend = async (): Promise<'wadalign' | 'ltk'> => {
  return executeFunction('getInjectionBackend');
};
/**
 * export const setInjectionBackend = (value: string) => {}
 */
export const f_setInjectionBackend = async (value: string): Promise<'wadalign' | 'ltk'> => {
  return executeFunction('setInjectionBackend', value);
};
/**
 * 换肤总开关：关闭后「使用皮肤 / 注入全部」不写入游戏补丁，关闭时已生效的补丁还原
 * export const getSkinSwapEnabled = () => {}
 */
export const f_getSkinSwapEnabled = async (): Promise<boolean> => {
  return executeFunction('getSkinSwapEnabled');
};
/**
 * export const setSkinSwapEnabled = (enabled: boolean) => {}
 */
export const f_setSkinSwapEnabled = async (enabled: boolean): Promise<boolean> => {
  return executeFunction('setSkinSwapEnabled', enabled);
};
/**
 * export const loadSkin = async (...args: string[]) => {
 */
export const f_loadSkin = async (heroId: string, skinId: string, skinImage: string) => {
  return executeFunction('loadSkin', heroId, skinId, skinImage);
};
/**
 * export const getInstalledPath = () => {
 */
export const f_getInstalledPath = async (): Promise<string> => {
  return executeFunction('getInstalledPath');
};
/**
 * export const checkHasSkins = (...args: string[]) => {}
 */
export const f_checkHasSkins = async (heroId: string, skinId: string) => {
  return executeFunction('checkHasSkins', heroId, skinId);
};
/**
 * 没有皮肤时直接构建（后台静默，进度发到独立的构建窗口）
 * export const autoBuildSkin = (wadPath, heroId, skinId, force = false) => {}
 */
export const f_autoBuildSkin = async (wadPath: string, heroId: string, skinId: string) => {
  return executeFunction('autoBuildSkin', wadPath, heroId, skinId, false);
};
/**
 * 强制重新构建一个皮肤包（无视已有的包）——「构建并注入」按钮用，
 * 保证点一下拿到的就是当前代码产出的包
 */
export const f_rebuildSkin = async (wadPath: string, heroId: string, skinId: string) => {
  return executeFunction('autoBuildSkin', wadPath, heroId, skinId, true);
};
/**
 * 工具环境状态（关键工具是否齐全、工具目录在哪）
 * export const getToolsEnvState = () => {}
 */
export const f_getToolsEnvState = async () => {
  return executeFunction('getToolsEnvState');
};
/**
 * export const getHeroChoseSkin = (heroId: string) => {
 */
export const f_getHeroChoseSkin = async (heroId: string) => {
  return executeFunction('getHeroChoseSkin', heroId);
};
/**
 * export const setHeroChoseSkin = (heroId: string, skinId: string) => {
 */
export const f_setHeroChoseSkin = async (heroId: string, skinId: string) => {
  return executeFunction('setHeroChoseSkin', heroId, skinId);
};
/**
 * export const checkCanAutoConfirm = (msg: string, delay = 3000) => {
 */
export const f_checkCanAutoConfirm = async (opt: ShowSliderConfirmType) => {
  return executeFunction('checkCanAutoConfirm', opt);
};
/**
 * export const openPath = (path_: string) => {
 */
export const f_openPath = async (path_: string) => {
  return executeFunction('openPath', path_);
};
/**
 * export const emptyPah = (path_: string) => {
 */
export const f_emptyPah = async (path_: string, silent = false) => {
  return executeFunction('emptyPah', path_, silent);
};
/**
 * export const confirmChoseSkin = async (msg: string, imageSrc: string) => {
 */
export const f_confirmChoseSkin = async (msg: string, imageSrc: string) => {
  return executeFunction('confirmChoseSkin', msg, imageSrc);
};
/**
 * export const showToast = async (msg: string) => {
 */
export const f_showToast = async (msg: string) => {
  return executeFunction('showToast', msg);
};
/**
 * export const removePath = (path_: string) => {
 */
export const f_removePath = async (path_: string, silent = false) => {
  return executeFunction('removePath', path_, silent);
};
/**
 * export const request_string_get = (url: string, suffix = FileType.TEXT): Promise<string> => {
 */
export const f_request_string_get = async (url: string): Promise<string> => {
  return executeFunction('request_string_get', url);
};
/**
 * export const requestHtmlByWindows = async (url: string) => {
 */
export const f_requestHtmlByWindows = async (url: string) => {
  return executeFunction('requestHtmlByWindows', url);
};
/**
 * export const winGetData = async (code: string, url: string, show = false) => {
 */
export const f_winGetData = async (code: string, url: string, show = false) => {
  return executeFunction('winGetData', code, url, show);
};
/**
 * export const openUrl = (url: string) => {
 */
export const f_openUrl = async (url: string) => {
  return executeFunction('openUrl', url);
};
/**
 * export const setConfig = (key: string, value: string) => {
 */
export const f_setConfig = async (key: string, value: string) => {
  return executeFunction('setConfig', key, value);
};
/**
 * export const selectPathOrFile = async (
 *   properties: 'openFile' | 'openDirectory' | 'all' = 'all',
 *   defaultPath: string
 * )
 */
export const f_selectPathOrFile = async (
  properties: 'openFile' | 'openDirectory' | 'all' = 'all',
  defaultPath: string
) => {
  return executeFunction('selectPathOrFile', properties, defaultPath);
};
/**
 * export const loadSkins = async () => {
 */
export const f_loadSkins = async () => {
  return executeFunction('loadSkins');
};
/**
 * export const importLeagueSkinsPackage = async () => {
 */
export const f_importLeagueSkinsPackage = async () => {
  return executeFunction('importLeagueSkinsPackage');
};
/**
 * export const importLeagueSkinsFolder = async () => {
 */
export const f_importLeagueSkinsFolder = async () => {
  return executeFunction('importLeagueSkinsFolder');
};
/**
 * export const getSkinCleanupInfo = async () => {
 */
export const f_getSkinCleanupInfo = async () => {
  return executeFunction('getSkinCleanupInfo');
};
/**
 * export const clearAllSkins = async (options?: { disableSync?: boolean }) => {
 */
export const f_clearAllSkins = async (options?: { disableSync?: boolean }) => {
  return executeFunction('clearAllSkins', options);
};
/**
 * export const getSkinCacheInfo = async () => { ... } / clearSkinCache
 * 缓存清理（%TEMP%\lol-skin-cache，纯派生物）：预览与清空
 */
export const f_getSkinCacheInfo = async (): Promise<any> => {
  return executeFunction('getSkinCacheInfo');
};
export const f_clearSkinCache = async (): Promise<any> => {
  return executeFunction('clearSkinCache');
};
/**
 * export const getSkinImage = (skinId: string) => {
 */
export const f_getSkinImage = async (skinId: string) => {
  return executeFunction('getSkinImage', skinId);
};
/**
 * export const getAllLoadSkins = () => {
 */
export const f_getAllLoadSkins = async () => {
  return executeFunction('getAllLoadSkins');
};
/**
 * export const clearSkinImage = () => {
 */
export const f_clearSkinImage = async (skinId?: string) => {
  return executeFunction('clearSkinImage', skinId);
};
/**
 * export const mkOverlay = async (heroId: string, skinId: string, skinImage: string) => {
 */
export const f_mkOverlay = async (heroId: string, skinId: string, skinImage: string) => {
  return executeFunction('mkOverlay', heroId, skinId, skinImage);
};
/**
 * export const setIdName = (heroList: any[]) => {
 */
export const f_setIdName = async (heroList: any[]) => {
  return executeFunction('setIdName', heroList);
};
/**
 * export const loadSkinDataIdName = () => {
 */
export const f_loadSkinDataIdName = async (chuckSize = 20) => {
  return executeFunction('loadSkinDataIdName', chuckSize);
};
/**
 * export const loadSkinDataByFilePath = async (fullWadPath: string, current = -1) => {
 */
export const f_loadSkinDataByFilePath = async (fullWadPath: string, current = -1) => {
  return executeFunction('loadSkinDataByFilePath', fullWadPath, current);
};
/**
 * export const shoutDownModTools = async () => {
 */
export const f_shoutDownModTools = async () => {
  return executeFunction('shoutDownModTools');
};
/**
 * export const unpackWadFileTo = async (fullWadPath) => {
 */
export const f_unpackWadFileTo = async (fullWadPath) => {
  return executeFunction('unpackWadFileTo', fullWadPath);
};
/**
 * export const setIsUseCommand = (isUseCommand: boolean) => {
 */
export const f_setIsUseCommand = async (isUseCommand: boolean) => {
  return executeFunction('setIsUseCommand', isUseCommand);
};
/**
 * 语言自动修复（迁移自 LOLauncher）
 */
/** export const getLocaleCodes = () => {} */
export const f_getLocaleCodes = async (): Promise<Record<string, string>> => {
  return executeFunction('getLocaleCodes');
};
/** export const detectLocaleConfigFile = () => {} */
export const f_detectLocaleConfigFile = async (): Promise<string[]> => {
  return executeFunction('detectLocaleConfigFile');
};
/** export const readLocaleConfigFile = (filePath: string) => {} */
export const f_readLocaleConfigFile = async (filePath: string) => {
  return executeFunction('readLocaleConfigFile', filePath);
};
/** export const getLocaleWatcherState = () => {} */
export const f_getLocaleWatcherState = async (): Promise<any> => {
  return executeFunction('getLocaleWatcherState');
};
/** export const startLocaleWatcher = (opts?: { filePath?: string; locale?: string }) => {} */
export const f_startLocaleWatcher = async (opts?: { filePath?: string; locale?: string }) => {
  return executeFunction('startLocaleWatcher', opts);
};
/** export const stopLocaleWatcher = () => {} */
export const f_stopLocaleWatcher = async () => {
  return executeFunction('stopLocaleWatcher');
};
/**
 * 英雄联盟启动（迁移自 LOLauncher）
 */
/** export const findRiotClients = () => {} */
export const f_findRiotClients = async (): Promise<string[]> => {
  return executeFunction('findRiotClients');
};
/** export const launchLeagueOfLegends = () => {} */
export const f_launchLeagueOfLegends = async (): Promise<{
  ok: boolean;
  msg: string;
  candidates: string[];
}> => {
  return executeFunction('launchLeagueOfLegends');
};
/** export const launchLeagueOfLegendsAt = async (clientPath: string) => {} */
export const f_launchLeagueOfLegendsAt = async (clientPath: string) => {
  return executeFunction('launchLeagueOfLegendsAt', clientPath);
};
/** export const isGameRunning = async () => {} */
export const f_isGameRunning = async (): Promise<boolean> => {
  return executeFunction('isGameRunning');
};
/**
 * wadalign：立即把改过的游戏 WAD 还回原始字节（设置页「立即还原游戏文件」）。
 * 还原没完成（游戏占着文件）时 ok=false、记录保留，对局中还原监视会继续重试。
 */
export const f_restoreGameFilesNow = async (): Promise<{
  ok: boolean;
  applied: boolean;
  error?: string;
}> => {
  return executeFunction('restoreGameFilesNow');
};
/** export const stopLeagueOfLegends = async () => {} */
export const f_stopLeagueOfLegends = async (): Promise<{
  ok: boolean;
  msg: string;
  killed: string[];
}> => {
  return executeFunction('stopLeagueOfLegends');
};
/**
 * 皮肤自动同步（定时检查 LeagueSkins 清单，通过代理下载新增/变化的皮肤）
 */
export const f_getSkinSyncState = async (): Promise<any> => {
  return executeFunction('getSkinSyncState');
};
export const f_syncSkinsNow = async (force = false): Promise<any> => {
  return executeFunction('syncSkinsNow', force);
};
export const f_setSkinSyncSettings = async (settings: {
  enabled?: boolean;
  proxy?: string;
  intervalMin?: number;
  missingOnly?: boolean;
}): Promise<any> => {
  return executeFunction('setSkinSyncSettings', settings);
};
export const f_testSkinSyncProxy = async (): Promise<any> => {
  return executeFunction('testSkinSyncProxy');
};

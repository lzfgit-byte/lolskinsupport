import fs, { appendFileSync } from 'node:fs';
import { exec } from 'node:child_process';
import Path from 'node:path';
import { dialog, shell } from 'electron';
import { ensureFileSync, existsSync, writeFileSync } from 'fs-extra';
import {
  GAME_PATH,
  HERO_SKIN,
  INSTALLED_PATH,
  MOD_TOOLS_PATH,
  OVERLAY_CONFIG_PATH,
  OVERLAY_PATH,
  SCREENSHOT_PATH,
  SKIN_PATH,
} from '@ghs/constant';
import type { ShowSliderConfirmType } from '@ghs/constant';
import {
  IS_USE_COMMAND,
  SKIN_IMAGE_KEY,
  configPath,
  defaultGamePath,
  defaultInstalledPath,
  defaultOverlayConfigPath,
  defaultOverlayPath,
  defaultScreenshotPath,
  defaultSkinPath,
  modToolsWrapper,
  setUseCommand,
  tempPath,
} from '../const';
import { LogMsgUtil, MessageUtil } from '../utils/message';
import { showSliderConfirm } from '../hooks/use-confirm-window';
import { closeBuildWindow, showBuildWindow, updateBuildWindow } from '../hooks/build-window';
import { lcuConnector } from '../http/lcuConnector';
import { patchJsonConfig, readJsonConfig } from '../utils/json-config';
import { isManagedToolsPath, resolveToolsDir } from '../utils/tools-path';
import { isUnderDir, removeFilesUnder } from '../utils/skin-archive';
import { clearSkinOutput, formatBytes, inspectSkinOutput } from '../utils/skin-cleanup';
import { cacheRootDir, clearCache, inspectCache } from '../utils/cache-cleanup';
import {
  loadSkinData,
  loadSkinDataByFile,
  setBuildLogSink,
  setConfigData,
  unpackWadFile,
} from './load-skin-data';
import { getToolsEnvStatus } from './tools-env';
import {
  blockedSkinCheck,
  builtForOtherBackend,
  describeSkinCheck,
  isStaleSkinCheck,
  readSkinCheck,
  skinCheckPath,
} from './skin-check';
import { toSkinIndex as resolveSkinIndex } from './skin-id';
import { ltfInjector } from './ltfSession';
import { getInjectionBackend } from './injection-backend';
import { getSkinSwapEnabled, setSkinSwapEnabledValue } from './skin-swap-settings';
import { wadAlignInjector } from './wadalign-injector';
import { importLeagueSkinsFromFolder, importLeagueSkinsFromZip } from './league-skins-import';
import {
  forgetSkinSyncStateUnder,
  getSkinSyncState,
  setSkinSyncSettings,
  syncSkinsNow,
  testSkinSyncProxy,
} from './skin-sync';

export * from '../http';
export * from './locale-watcher';
export * from './launch-game';
export * from './lol-data';
export * from './match-history';
// 海克斯大乱斗推荐覆盖层（IPC 名称要和这里导出的函数名一致）
export * from './recommend';
export * from './remote-cache';
export * from '../utils/screenshot-config';

// 皮肤自动同步（IPC 名称要和这里导出的函数名一致）
export { getSkinSyncState, setSkinSyncSettings, syncSkinsNow, testSkinSyncProxy };
// 注入后端选型（IPC 名称要和这里导出的函数名一致）
export { getInjectionBackend, setInjectionBackend } from './injection-backend';
// 换肤总开关（IPC 名称要和这里导出的函数名一致；setSkinSwapEnabled 在下方，带还原动作）
export { getSkinSwapEnabled } from './skin-swap-settings';
const idName = {};
const SKIN_DEFAULT_SUFFIX_CONFIG_KEY = 'SKIN_DEFAULT_SUFFIX';
const defaultSkinSuffix = 'leagueSkins';
export const setIdName = (heroList: any[]) => {
  setConfigData(getGamePath(), getSkinPath(), getModToolsPath(), getSkinDefaultSuffix());
  heroList?.forEach((item) => {
    idName[item.heroId] = item.alias;
  });
  LogMsgUtil.sendLogMsg(tempPath);
};
export const loadSkinDataIdName = async (chuckSize = 20) => {
  setConfigData(getGamePath(), getSkinPath(), getModToolsPath(), getSkinDefaultSuffix());
  await loadSkinData(idName, chuckSize);
};
export const loadSkinDataByFilePath = async (fullWadPath: string, current = -1) => {
  setConfigData(getGamePath(), getSkinPath(), getModToolsPath(), getSkinDefaultSuffix());
  await loadSkinDataByFile(idName, fullWadPath, null, current);
};

const SKIN_ARCHIVE_MIN_BYTES = 8 * 1024;

/**
 * 空包判定：正常的皮肤包至少几十 KB；工具失败时以前会静默写出 335 字节的 zip
 * （里面只有一个 272 字节的空 WAD）。这种包 LTK 导入后覆盖数是 0，游戏里什么都不换，
 * 但 `.check.json` 还是 `ok: true`，所以不能只信 sidecar。
 */
const isEmptySkinArchive = (file: string): boolean => {
  try {
    return fs.statSync(file).size < SKIN_ARCHIVE_MIN_BYTES;
  } catch {
    return false;
  }
};

/** 工具环境状态：关键工具齐不齐、工具目录在哪（工具随安装包走，不需要手动初始化） */
export const getToolsEnvState = () => getToolsEnvStatus();

/**
 * 皮肤列表里的 id 是「英雄 id + 序号」（`59` + `59005`），生成皮肤要的是序号（`5`，
 * 对应游戏里的 `skin5.bin`）。换算在 `skin-id.ts`，这里和 `buildSkinPath()` 共用。
 */
const toSkinIndex = (heroId: string, skinId: string): number =>
  resolveSkinIndex(`${heroId}`, `${skinId}`);

/**
 * 删掉一个已生成的包（zip + 旁边的 `.check.json`），给强制重建用。
 *
 * 只动 `skins/` 目录下的文件：路径由 heroId/skinId 拼出来，万一哪天拼错也不至于
 * 删到别处。返回是否真的删了东西。
 */
const discardSkinArchive = (skinPath: string): boolean => {
  const root = getSkinPath();
  const target = Path.resolve(skinPath);
  if (!isUnderDir(target, root)) {
    LogMsgUtil.sendLogMsg(`[构建] 不删 ${target}：不在皮肤目录 ${root} 下`);
    return false;
  }
  return removeFilesUnder(root, [target, skinCheckPath(target)]) > 0;
};

/**
 * 「没有皮肤就直接构建」用：后台静默构建一个皮肤包。
 *
 * 页面日志抽屉不动（`setBuildLogSink` 把日志改道到构建窗口），进度和结果都发到
 * 侧边通知；已经有包时直接返回 —— `force` 为真时跳过这个复用，「构建并注入」
 * 按钮就靠它保证每次点了都重新出包。
 */
export const autoBuildSkin = async (
  wadPath: string,
  heroId: string,
  skinId: string,
  /** 无条件重新构建：已有的包就算能通过检查也重做 */
  force = false
) => {
  setConfigData(getGamePath(), getSkinPath(), getModToolsPath(), getSkinDefaultSuffix());
  const skinPath = buildSkinPath(`${heroId}`, `${skinId}`);
  // 「构建并注入」要求每次都重新构建：旧包能过检查也不复用，否则改过生成逻辑
  // 以后点按钮，注入的还是上一次的旧包。
  if (!force && existsSync(skinPath)) {
    // 上次生成没通过 LTK 检查（可能是旧版本留下的包）：重新生成一次
    const check = readSkinCheck(skinPath);
    const backend = getInjectionBackend();
    if (isEmptySkinArchive(skinPath)) {
      LogMsgUtil.sendLogMsg(`[检查] ${skinPath} 是空包（只有几百字节），重新生成`);
    } else if (isStaleSkinCheck(check, backend)) {
      // 旧版本出的包（比如还没有皮肤自己的动画图）或按另一个后端生成的包：按需重新生成一次
      LogMsgUtil.sendLogMsg(`[检查] ${skinPath} 是旧版本/其它后端生成的包，重新生成`);
    } else if (!check || check.ok) {
      return { ok: true, existed: true, path: skinPath };
    } else if (backend === 'wadalign') {
      // 名字检查只对 LTK 的 patcher 有意义：wadalign 下包没过检查也照样能用，不重生成
      LogMsgUtil.sendLogMsg(`[检查] ${skinPath} 没过 LTK 名字检查（wadalign 不需要），直接复用`);
      return { ok: true, existed: true, path: skinPath };
    } else {
      LogMsgUtil.sendLogMsg(`[检查] ${skinPath} 上次没过 LTK 检查，重新生成`);
    }
  }
  if (!wadPath || !existsSync(wadPath)) {
    const error = `找不到英雄 WAD：${wadPath}`;
    showBuildWindow('构建皮肤');
    updateBuildWindow({ state: 'error', percent: 100, message: '找不到英雄 WAD', detail: error });
    return { ok: false, existed: false, path: skinPath, error };
  }
  const skinIndex = toSkinIndex(`${heroId}`, `${skinId}`);
  if (!Number.isFinite(skinIndex) || skinIndex < 0) {
    const error = `皮肤 id 解析失败：heroId=${heroId} skinId=${skinId}`;
    showBuildWindow('构建皮肤');
    updateBuildWindow({ state: 'error', percent: 100, message: '皮肤 id 解析失败', detail: error });
    return { ok: false, existed: false, path: skinPath, error };
  }
  const toolsState = getToolsEnvStatus();
  if (!toolsState.ready) {
    const error = `工具环境不完整（缺 ${toolsState.missing.join(', ')}），请重新安装本程序`;
    showBuildWindow('构建皮肤');
    updateBuildWindow({ state: 'error', percent: 100, message: '工具环境未初始化', detail: error });
    return { ok: false, existed: false, path: skinPath, error };
  }

  // 走到这里就是要重新出包（没包 / 旧版本 / 上次没过检查 / 强制重建）：先把旧包和
  // 检查结果删掉。上面那些前置检查（WAD、皮肤 id、工具环境）没过时不能删 —— 但一旦
  // 开始构建，失败也不能留着旧包冒充成功（这里和 `loadSkinDataByFile` 都靠文件在不在
  // 判断结果，以前中途失败时旧 zip 还在，页面就弹「构建成功」）。
  const removed = discardSkinArchive(skinPath);
  LogMsgUtil.sendLogMsg(
    `[构建] 重新构建 ${heroId}_${skinId}${removed ? '（已删掉旧包和检查结果）' : '（原来没有包）'}`
  );

  showBuildWindow(`构建皮肤 ${heroId}_${skinId}`);
  let lastError = '';
  setBuildLogSink((line) => updateBuildWindow({ detail: line }));
  try {
    await loadSkinDataByFile(idName, wadPath, null, skinIndex, undefined, (percent, message) =>
      updateBuildWindow({ percent, message, state: 'running' })
    );
  } catch (error) {
    lastError = (error as Error)?.message ?? `${error}`;
  } finally {
    setBuildLogSink(null);
  }

  // 只认「这次构建真的产出了可用的包」：zip 存在还要不是几百字节的空包
  // （以前只判 existsSync，mid-build 失败留下的旧包 / 空包都会被报成成功）。
  const ok = existsSync(skinPath) && !isEmptySkinArchive(skinPath);
  updateBuildWindow({
    percent: 100,
    state: ok ? 'success' : 'error',
    message: ok ? '构建成功' : '构建失败',
    detail: ok ? skinPath : lastError || '没有生成皮肤文件',
  });
  if (ok) {
    closeBuildWindow(2500);
  }
  return {
    ok,
    existed: false,
    path: skinPath,
    error: ok ? undefined : lastError || '没有生成皮肤文件',
  };
};
export const readConfig = () => readJsonConfig(configPath);
export const setConfig = (key: string, value: string) => {
  patchJsonConfig(configPath, { [key]: value });
};
export const readConfigValue = (key: string) => {
  const config = readConfig();
  return config[key];
};
export const readConfigOrDefault = (key: string, defaultValue: string) => {
  const value = readConfigValue(key);
  if (value) {
    return value;
  }
  setConfig(key, defaultValue);
  return defaultValue;
};

export const getSkinPath = () => {
  return readConfigOrDefault(SKIN_PATH, defaultSkinPath);
};
export const getScreenshotPath = () => {
  return readConfigOrDefault(SCREENSHOT_PATH, defaultScreenshotPath);
};
export const setScreenshotPath = (path_: string) => {
  setConfig(SCREENSHOT_PATH, path_);
};
export const getSkinDefaultSuffix = () => {
  const suffix = readConfigOrDefault(SKIN_DEFAULT_SUFFIX_CONFIG_KEY, defaultSkinSuffix);
  return suffix?.trim() || defaultSkinSuffix;
};
export const getGamePath = () => {
  return readConfigOrDefault(GAME_PATH, defaultGamePath);
};
export const getOverlayPath = () => {
  return readConfigOrDefault(OVERLAY_PATH, defaultOverlayPath);
};
export const getOverlayConfigPath = () => {
  const r = readConfigOrDefault(OVERLAY_CONFIG_PATH, defaultOverlayConfigPath);
  if (!existsSync(r)) {
    ensureFileSync(r);
    writeFileSync(r, JSON.stringify([], null, 2));
  }
  return r;
};
export const setHeroChoseSkin = (heroId: string, skinId: string) => {
  const data = readConfigOrDefault(HERO_SKIN, '{}');
  const d = JSON.parse(data);
  d[heroId] = skinId;
  setConfig(HERO_SKIN, JSON.stringify(d, null, 2));
};
export const getHeroChoseSkin = (heroId: string) => {
  const data = readConfigOrDefault(HERO_SKIN, '{}');
  const d = JSON.parse(data);
  return d[heroId] || '';
};
export const setSkinImage = (skinId: string, skinImage: string) => {
  const data = readConfigOrDefault(SKIN_IMAGE_KEY, '{}');
  const d = JSON.parse(data);
  if (skinImage) {
    d[skinId] = skinImage;
  } else {
    delete d[skinId];
  }
  setConfig(SKIN_IMAGE_KEY, JSON.stringify(d, null, 2));
};
export const clearSkinImage = async (skinId?: string) => {
  if (skinId) {
    setSkinImage(skinId, null);
    return;
  }
  setConfig(SKIN_IMAGE_KEY, '{}');
};
export const getSkinImage = (skinId: string) => {
  const data = readConfigOrDefault(SKIN_IMAGE_KEY, '{}');
  const d = JSON.parse(data);
  return d[skinId] || '';
};
/**
 * 实际生效的工具路径。
 *
 * 工具现在放在 `resources\tools`（安装包自带），所以配置里那串旧的
 * `%LOCALAPPDATA%\lol-skin-ll\tools\mod-tools.exe` 不再权威：
 * 只有「用户自己指定、文件还在」的路径才照用，其它情况都走随包那份。
 */
export const getModToolsPath = () => {
  const raw = readConfigValue(MOD_TOOLS_PATH);
  const configured = `${raw ?? ''}`.trim().replace(/^"|"$/g, '');
  if (configured && existsSync(configured) && !isManagedToolsPath(configured)) {
    return configured;
  }
  return Path.join(resolveToolsDir(), 'mod-tools.exe');
};
export const getInstalledPath = () => {
  return readConfigOrDefault(INSTALLED_PATH, defaultInstalledPath);
};
export const findFile = (dir, targetFile) => {
  if (!fs.existsSync(dir)) {
    return null;
  }
  const files = fs.readdirSync(dir);

  for (const file of files) {
    const fullPath = Path.join(dir, file);
    const stat = fs.statSync(fullPath);

    if (stat.isDirectory()) {
      // 递归搜索子目录
      const result = findFile(fullPath, targetFile);
      if (result) {
        return result;
      }
    } else if (file === targetFile) {
      return fullPath;
    }
  }
  return null;
};
const buildSkinPath = (heroId: string, skinId: string) => {
  const curSkinId = resolveSkinIndex(heroId, skinId);
  const skinBasePath = getSkinDefaultSuffix();
  const skinPath = Path.join(
    getSkinPath(),
    skinBasePath,
    `${heroId}`,
    `${heroId}_${curSkinId}.zip`
  );
  if (fs.existsSync(skinPath)) {
    return skinPath;
  }

  const foundPath = findFile(
    Path.join(getSkinPath(), skinBasePath, heroId),
    `${heroId}_${curSkinId}.zip`
  );
  if (foundPath) {
    return foundPath;
  }

  return Path.join(
    getSkinPath(),
    getSkinDefaultSuffix(),
    `${heroId}`,
    `${heroId}_${curSkinId}.zip`
  );
};
export const checkHasSkins = (heroId: string, skinId: string) => {
  const skinPath = buildSkinPath(`${heroId}`, `${skinId}`);
  if (!existsSync(skinPath) || isEmptySkinArchive(skinPath)) {
    // 空包当作「没有」：否则界面上会以为已经有包，跳过重新生成，最后注入时才失败
    return false;
  }
  const backend = getInjectionBackend();
  // 旧版本出的包（缺动画图等）、或按另一个后端生成的包，也当作「没有」，让界面自动重新生成
  if (isStaleSkinCheck(readSkinCheck(skinPath), backend)) {
    return false;
  }
  // LTK 的名字检查只对 patcher 有意义：wadalign 下没过检查的包照样能用，不必重生成
  if (backend !== 'wadalign') {
    const check = readSkinCheck(skinPath);
    if (check && !check.ok) {
      return false;
    }
  }
  return true;
};
/** 已启用皮肤的账本：overlays/<heroId>_<skinId> 目录，「皮肤使用中」页面按它列皮肤 */
const markAppliedSkin = (heroId: string, skinId: string) => {
  fs.mkdirSync(Path.join(getOverlayPath(), `${heroId}_${skinId}`), { recursive: true });
};

const listAppliedSkins = () => {
  const overlayPath = getOverlayPath();
  if (!fs.existsSync(overlayPath)) {
    return [];
  }
  return fs
    .readdirSync(overlayPath, { withFileTypes: true })
    .filter((dirent) => dirent.isDirectory() && dirent.name !== 'all')
    .map((dirent) => dirent.name)
    .map((name) => name.split('_'))
    .filter((parts) => parts.length >= 2)
    .map(([heroId, skinId]) => ({ heroId, skinId }));
};

/**
 * 注入皮肤 —— 按 Rose 1.5 的方式：
 *   皮肤压缩包原样装进 LTK Manager 的模组库 → 只启用它 → 让 LTK Manager 启动
 *   自己的 patcher。不再生成 overlay，也不再用 mod-tools.exe import / mkoverlay
 *   或用户自备的 ltk_patcher_host.exe。
 *
 * *record* 为 true 时把皮肤记进「皮肤使用中」列表。
 */
const injectSkin = async (
  heroId: string,
  skinId: string,
  skinImage: string,
  record: boolean
): Promise<boolean> => {
  // 换肤总开关关着：不写入补丁，提示去设置里打开（选择本身也不记，打开后再点）
  if (!getSkinSwapEnabled()) {
    LogMsgUtil.sendLogMsg(`[注入] 换肤已禁用，跳过注入 ${heroId}_${skinId}`);
    showToast('换肤已禁用：在设置 → 皮肤设置里打开后再注入');
    return false;
  }
  const skinPath = buildSkinPath(heroId, skinId);
  if (!existsSync(skinPath)) {
    showToast(`${skinPath} not exists`);
    return false;
  }
  // 空包（只有几百字节、里面是空 WAD）导进 LTK 是 0 个覆盖，游戏里什么都看不到：
  // 直接拒绝，提示重新生成，比让用户以为「挂载失败」好排查
  if (isEmptySkinArchive(skinPath)) {
    const size = fs.statSync(skinPath).size;
    LogMsgUtil.sendLogMsg(`[检查] ${skinPath} 是空包（${size} 字节），不注入`);
    MessageUtil.error(`皮肤 ${heroId}_${skinId} 的包是空的（${size} 字节），请重新生成这个皮肤`);
    showToast(`--${heroId}_${skinId}-- 是空包，请重新生成`);
    return false;
  }
  // 按设置里选的后端注入：wadalign（新版，默认）/ ltk（旧版）
  // 新版放不下的包（自带大网格）自动回退 LTK，别让默认后端把皮肤卡死
  const backend = getInjectionBackend();
  // 生成时做过一次 LTK 名字检查：不通过就别注入 —— patcher 一进游戏就会把整个
  // overlay 关掉（`Integrity scan rejected ... c0000229`），用户只看到「没挂载成功」。
  // wadalign 没有 patcher，也没有这道检查，直接跳过。
  if (backend !== 'wadalign') {
    // 按「WAD 对齐」模式生成的包（网格原样复制、没查过名字）在 LTK 下会被判 skinhack：
    // 直接拦下来让用户重新生成，别等进游戏才「没挂载成功」
    if (builtForOtherBackend(readSkinCheck(skinPath), backend)) {
      LogMsgUtil.sendLogMsg(`[检查] ${skinPath} 是按 WAD 对齐模式生成的包，LTK 需要重新生成`);
      MessageUtil.error(
        `皮肤 ${heroId}_${skinId} 是按「WAD 对齐」模式生成的包，LTK 用不了；` +
          `请重新生成这个皮肤，或把注入方式切回 WAD 对齐`
      );
      showToast('这个包需要重新生成（或切回 WAD 对齐）');
      return false;
    }
    const blocked = blockedSkinCheck(skinPath);
    if (blocked) {
      const detail = describeSkinCheck(blocked);
      LogMsgUtil.sendLogMsg(`[检查] ${skinPath} 没过 LTK 名字检查：${detail}`);
      MessageUtil.error(
        `皮肤 ${heroId}_${skinId} 会被 LTK 判 skinhack（${detail}），已停止加载。` +
          `请换一个皮肤，或重新生成这个皮肤`
      );
      showToast(`该皮肤会被判 skinhack，已停止加载`);
      return false;
    }
  }
  setHeroChoseSkin(heroId, skinId);
  setSkinImage(skinId, skinImage);
  const payload = [{ archive: skinPath, heroId, skinId }];
  let applied: { ok: boolean; error?: string; fallbackToLtk?: boolean };
  if (backend === 'wadalign') {
    applied = await wadAlignInjector.applySkins(payload);
    if (!applied.ok && applied.fallbackToLtk) {
      LogMsgUtil.sendLogMsg(`[注入][wadalign] ${applied.error}`);
      MessageUtil.warning(applied.error ?? '新版后端放不下这个包，已改用 LTK');
      applied = await ltfInjector.applySkins(payload);
    }
  } else {
    applied = await ltfInjector.applySkins(payload);
  }
  if (!applied.ok) {
    if (applied.error) {
      LogMsgUtil.sendLogMsg(`[注入] ${applied.error}`);
      MessageUtil.error(applied.error);
    }
    return false;
  }
  if (record) {
    markAppliedSkin(heroId, skinId);
    fs.writeFileSync(getOverlayConfigPath(), JSON.stringify([skinId]), { encoding: 'utf-8' });
  }
  showToast(`已注入 --${heroId}_${skinId}--`);
  return true;
};

/** 使用皮肤：注入并记录到「皮肤使用中」 */
export const loadSkin = async (heroId: string, skinId: string, skinImage: string) => {
  return injectSkin(heroId, skinId, skinImage, true);
};

/** 设置页「立即还原游戏文件」：马上把改过的游戏 WAD 还回原始字节（wadalign）。
 *  还原没完成（游戏占着文件）时记录保留、对局中还原监视照旧重试 */
export const restoreGameFilesNow = () => wadAlignInjector.restoreNow();

/**
 * 换肤总开关（IPC setSkinSwapEnabled）：写设置；关闭时把已生效的补丁还原
 * （两个后端各自幂等 stop，和「停止注入」同一套收尾），打开后下一次注入照常生效。
 */
export const setSkinSwapEnabled = async (enabled: boolean): Promise<boolean> => {
  const next = setSkinSwapEnabledValue(enabled);
  if (next) {
    MessageUtil.success('换肤已启用，下一次注入生效');
    return next;
  }
  const wasApplied = wadAlignInjector.isRunning() || ltfInjector.isRunning();
  await Promise.all([ltfInjector.stop(), wadAlignInjector.stop()]);
  MessageUtil.success(wasApplied ? '换肤已禁用，已还原游戏文件' : '换肤已禁用');
  return next;
};

/** 只注入，不记录（原来「构建 overlay」的位置，现在没有中间 overlay 了） */
export const mkOverlay = async (heroId: string, skinId: string, skinImage: string) => {
  return injectSkin(heroId, skinId, skinImage, false);
};

export const loadSkins = async () => {
  // 换肤总开关关着：不注入任何皮肤（「皮肤使用中」页的批量注入入口）
  if (!getSkinSwapEnabled()) {
    MessageUtil.warning('换肤已禁用，未注入皮肤');
    showToast('换肤已禁用');
    return;
  }
  const overlayPathConfig = getOverlayConfigPath();
  const backend = getInjectionBackend();
  const applied = listAppliedSkins();
  if (applied.length === 0) {
    MessageUtil.error('没有皮肤');
    showToast('没有皮肤');
    return;
  }

  const skins = [];
  let missing = 0;
  let blocked = 0;
  let empty = 0;
  let stale = 0;
  for (const { heroId, skinId } of applied) {
    const archive = buildSkinPath(heroId, skinId);
    if (!existsSync(archive)) {
      missing++;
      continue;
    }
    // 空包（只有几百字节）导入 LTK 是 0 个覆盖，等于没装：跳过并让用户重新生成
    if (isEmptySkinArchive(archive)) {
      empty++;
      continue;
    }
    // 旧版本出的包（比如没有动画图）：还能用，但提示一下重新生成
    if (isStaleSkinCheck(readSkinCheck(archive), backend)) {
      stale++;
    }
    // LTK 的 skinhack 名字检查只在 ltk 后端有意义（wadalign 直接写 WAD，不检查）
    if (backend !== 'wadalign') {
      if (builtForOtherBackend(readSkinCheck(archive), backend)) {
        // 按 WAD 对齐模式生成的包：LTK 用不了，跳过并让用户重新生成
        blocked++;
        continue;
      }
      const check = blockedSkinCheck(archive);
      if (check) {
        blocked++;
        continue;
      }
    }
    skins.push({ archive, heroId, skinId });
  }
  if (missing > 0) {
    MessageUtil.warning(`有 ${missing} 个皮肤文件不存在，已跳过`);
  }
  if (empty > 0) {
    MessageUtil.warning(`有 ${empty} 个皮肤包是空的（生成失败），已跳过，请重新生成`);
  }
  if (stale > 0) {
    MessageUtil.warning(
      `有 ${stale} 个皮肤包是旧版本生成的，建议重新生成一次（否则可能缺动作/音效）`
    );
  }
  if (blocked > 0) {
    MessageUtil.warning(
      `有 ${blocked} 个皮肤不能用于 LTK（没过名字检查，或是按 WAD 对齐模式生成的），已跳过；重新生成即可`
    );
  }
  if (skins.length === 0) {
    MessageUtil.error('没有可注入的皮肤文件');
    return;
  }

  // 全部一起注入：wadalign 合成一份补丁；LTK 则一次 patcher 覆盖所有英雄
  let result: { ok: boolean; error?: string; fallbackToLtk?: boolean };
  if (backend === 'wadalign') {
    result = await wadAlignInjector.applySkins(skins);
    if (!result.ok && result.fallbackToLtk) {
      LogMsgUtil.sendLogMsg(`[注入][wadalign] ${result.error}`);
      MessageUtil.warning(result.error ?? '新版后端放不下这些包，已改用 LTK');
      result = await ltfInjector.applySkins(skins);
    }
  } else {
    result = await ltfInjector.applySkins(skins);
  }
  if (!result.ok) {
    if (result.error) {
      LogMsgUtil.sendLogMsg(`[注入] ${result.error}`);
      MessageUtil.error(result.error);
    }
    return;
  }
  fs.writeFileSync(overlayPathConfig, JSON.stringify(skins.map((item) => item.skinId)), {
    encoding: 'utf-8',
    flag: 'w',
  });
  showToast(`已注入 ${skins.length} 个皮肤`);
};
export const getAllLoadSkins = () => {
  const overlayPath = getOverlayPath();
  const folders = fs
    .readdirSync(overlayPath, { withFileTypes: true })
    .filter((dirent) => dirent.isDirectory() && dirent.name !== 'all')
    .map((dirent) => dirent.name);

  // 提取 skinId
  return folders.map((name) => name.split('_'));
};
export const checkCanAutoConfirm = (opt: ShowSliderConfirmType) => {
  return new Promise((resolve) => {
    showSliderConfirm(
      opt,
      () => {
        resolve(true);
      },
      () => {
        resolve(false);
      }
    );
  });
};
export const openPath = (path_: string) => {
  const normalized = Path.normalize(path_);
  try {
    const stat = fs.statSync(normalized);
    if (stat.isFile()) {
      // 如果是文件，打开父级目录
      shell.openPath(Path.dirname(normalized));
    } else {
      // 如果是目录，直接打开
      shell.openPath(normalized);
    }
  } catch (err) {
    console.error('路径不存在或无法访问:', err);
  }
};
export const emptyPah = async (path_: string, silent = false) => {
  const normalized = Path.normalize(path_);
  try {
    if (!fs.existsSync(normalized)) {
      return;
    }
    const stat = fs.statSync(normalized);
    if (!stat.isFile()) {
      // 如果是目录，直接打开
      await modToolsWrapper.ensureCleanDirectoryWithRetry(normalized);
    }
  } catch (err) {
    MessageUtil.error(`清空文件夹：${err.message}`);
    return;
  }
  if (!silent) {
    MessageUtil.success(`清空文件夹:${path_}`);
  }
};
export const removePath = async (path_: string, silent = false) => {
  const normalized = Path.normalize(path_);
  try {
    if (!fs.existsSync(normalized)) {
      return;
    }
    const stat = fs.statSync(normalized);
    if (stat.isFile()) {
      // 如果是文件，打开父级目录
      fs.rmdirSync(Path.dirname(normalized));
    } else {
      // 如果是目录，直接打开
      await modToolsWrapper.ensureCleanDirectoryWithRetry(normalized);
      fs.rmdirSync(normalized);
    }
  } catch (err) {
    console.error('路径不存在或无法访问:', err);
    MessageUtil.error(`删除失败${err.message}`);
    return;
  }
  if (!silent) {
    MessageUtil.success(`删除成功:${path_}`);
  }
};
export const openUrl = (url: string) => {
  shell.openExternal(url);
};

export const confirmChoseSkin = async (msg: string, imageSrc: string) => {
  return checkCanAutoConfirm({
    title: '提示',
    msg,
    src: imageSrc,
    showBtn: true,
    height: 250,
    delay: 3000,
  });
};
export const showToast = async (msg: string) => {
  showSliderConfirm({
    title: '提示',
    msg,
    height: 80,
    delay: 3000,
  });
};
export const selectPathOrFile = async (
  properties: 'openFile' | 'openDirectory' | 'all' = 'all',
  defaultPath: string
) => {
  const cp = properties === 'all' ? ['openFile', 'openDirectory'] : [properties];
  const result = await dialog.showOpenDialog({
    properties: cp as any, // 允许选择文件或文件夹
    defaultPath,
  });

  if (result.canceled) {
    return null;
  }

  const selectedPath = result.filePaths[0];
  return selectedPath;
};

/**
 * 导入 LeagueSkins 的整包（`skins/<英雄>/<皮肤>/<皮肤>.fantome`）。
 *
 * 真正的解压在 league-skins-import.ts 里，按需流式读取，整包多大都不会
 * 撑爆内存（adm-zip 会 readFileSync 整个包，超过 2 GiB 直接抛
 * ERR_FS_FILE_TOO_LARGE）。
 */
export const importLeagueSkinsPackage = async () => {
  LogMsgUtil.sendLogMsg('[LeagueSkins导入] 开始选择压缩包');
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    defaultPath: getSkinPath(),
    filters: [{ name: 'Zip', extensions: ['zip'] }],
  });

  if (result.canceled || !result.filePaths[0]) {
    LogMsgUtil.sendLogMsg('[LeagueSkins导入] 已取消');
    return { canceled: true, count: 0, outDir: '' };
  }

  const imported = await importLeagueSkinsFromZip({
    zipPath: result.filePaths[0],
    skinRoot: getSkinPath(),
    suffix: getSkinDefaultSuffix(),
    log: (message) => LogMsgUtil.sendLogMsg(message),
  });

  if (imported.failed > 0 && imported.count === 0) {
    MessageUtil.error(`导入失败：${imported.failed} 个皮肤都没能写入，详见日志`);
  } else if (imported.error && imported.count === 0) {
    MessageUtil.error(imported.error);
  } else if (imported.count === 0) {
    MessageUtil.error(
      imported.skipped > 0
        ? `无需导入：${imported.skipped} 个皮肤的内容已经和压缩包里一致`
        : '未找到可导入的 LeagueSkins 皮肤文件'
    );
  } else {
    MessageUtil.success(
      `导入 LeagueSkins 皮肤成功：写入 ${imported.count} 个${
        imported.replaced ? `（其中覆盖 ${imported.replaced} 个）` : ''
      }${imported.skipped ? `，内容一致跳过 ${imported.skipped} 个` : ''}${
        imported.failed ? `，失败 ${imported.failed} 个` : ''
      }`
    );
  }

  return imported;
};

/** 记住本次进程内上次选的 LeagueSkins 文件夹，下次打开对话框直接定位过去 */
let lastLeagueSkinsFolder = '';

/**
 * 从本地文件夹导入（不需要先压成 zip）。
 *
 * 选择 `...\LeagueSkins\skins` 或它上一级的仓库目录，目录结构为
 * `skins/<英雄>/<皮肤>/<皮肤>.fantome`；落盘结果与整包导入一致。
 */
export const importLeagueSkinsFolder = async () => {
  LogMsgUtil.sendLogMsg('[LeagueSkins导入] 开始选择文件夹');
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    defaultPath: lastLeagueSkinsFolder || getSkinPath(),
  });

  if (result.canceled || !result.filePaths[0]) {
    LogMsgUtil.sendLogMsg('[LeagueSkins导入] 已取消');
    return { canceled: true, count: 0, outDir: '' };
  }

  lastLeagueSkinsFolder = result.filePaths[0];
  const imported = await importLeagueSkinsFromFolder({
    folderPath: lastLeagueSkinsFolder,
    skinRoot: getSkinPath(),
    suffix: getSkinDefaultSuffix(),
    log: (message) => LogMsgUtil.sendLogMsg(message),
  });

  if (imported.error && imported.count === 0) {
    MessageUtil.error(imported.error);
  } else if (imported.failed > 0 && imported.count === 0) {
    MessageUtil.error(`导入失败：${imported.failed} 个皮肤都没能写入，详见日志`);
  } else if (imported.count === 0) {
    MessageUtil.error(
      imported.skipped > 0
        ? `无需导入：${imported.skipped} 个皮肤的内容已经和源文件夹里一致`
        : '未找到可导入的 LeagueSkins 皮肤文件'
    );
  } else {
    MessageUtil.success(
      `从文件夹导入皮肤成功：写入 ${imported.count} 个${
        imported.replaced ? `（其中覆盖 ${imported.replaced} 个）` : ''
      }${imported.skipped ? `，内容一致跳过 ${imported.skipped} 个` : ''}${
        imported.failed ? `，失败 ${imported.failed} 个` : ''
      }`
    );
  }

  return imported;
};

/**
 * 「一键清理所有皮肤」的预览数据：目录名是否合法、目录在不在、多少文件 / 多大，
 * 以及皮肤自动同步的状态。页面用它渲染自己的确认弹窗（和设置页同一个 a-modal），
 * 不走系统原生对话框。
 */
export const getSkinCleanupInfo = async () => {
  const skinRoot = getSkinPath();
  const suffix = getSkinDefaultSuffix();
  const info = await inspectSkinOutput(skinRoot, suffix);
  const sync = getSkinSyncState();
  return {
    ...info,
    skinRoot,
    syncEnabled: !!sync.settings?.enabled,
    syncRunning: sync.running,
  };
};

/**
 * 一键清理所有皮肤：删除 `<皮肤存储路径>/<皮肤目录名称>` 整个目录。
 *
 * 确认弹窗在渲染进程（`config-page.vue` 的 a-modal），这里只做最后的路径校验、
 * 删除和提示；`disableSync` 来自弹窗里的勾选项。删之前会再查一次皮肤同步状态，
 * 避免弹窗开着的时候同步刚好开始。
 */
export const clearAllSkins = async (options?: { disableSync?: boolean }) => {
  const skinRoot = getSkinPath();
  const suffix = getSkinDefaultSuffix();
  const info = await inspectSkinOutput(skinRoot, suffix);
  if (!info.ok) {
    MessageUtil.error(`清理失败：${info.error}`);
    return { ...info, canceled: false, removed: false };
  }
  if (!info.exists) {
    MessageUtil.info(`皮肤目录不存在，不需要清理：${info.dir}`);
    return { ...info, canceled: false, removed: false };
  }
  const sync = getSkinSyncState();
  if (sync.running) {
    MessageUtil.warning('皮肤同步正在进行，请等同步结束（或先关闭自动同步）再清理');
    return { ...info, ok: false, canceled: true, removed: false, error: '皮肤同步正在进行' };
  }
  const syncEnabled = !!sync.settings?.enabled;

  LogMsgUtil.sendLogMsg(`[清理皮肤] 开始删除 ${info.dir}（${info.files} 个文件）`);
  const cleared = await clearSkinOutput(skinRoot, suffix);
  if (!cleared.ok || !cleared.removed) {
    const error = cleared.error || '未知错误';
    MessageUtil.error(`清理失败：${error}`);
    LogMsgUtil.sendLogMsg(`[清理皮肤] 失败：${error}`);
    return { ...cleared, canceled: false };
  }

  let syncClosed = false;
  if (syncEnabled && options?.disableSync) {
    try {
      setSkinSyncSettings({ enabled: false });
      syncClosed = true;
    } catch (error) {
      // 皮肤已经删掉了，别因为写配置失败把整个操作报成「清理失败」
      LogMsgUtil.sendLogMsg(
        `[清理皮肤] 关闭自动同步失败：${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  // 记录留着会被下次同步当成「本地改动」重新下载，删完顺手清掉属于这个目录的记录
  try {
    const forgotten = forgetSkinSyncStateUnder(skinRoot, suffix);
    if (forgotten > 0) {
      LogMsgUtil.sendLogMsg(`[清理皮肤] 已清掉 ${forgotten} 条皮肤同步记录`);
    }
  } catch (error) {
    // 皮肤已经删掉了，同步记录清不掉只是下次可能多重下一遍，不能报成清理失败
    LogMsgUtil.sendLogMsg(
      `[清理皮肤] 清同步记录失败：${error instanceof Error ? error.message : String(error)}`
    );
  }
  const summary = `已清理全部皮肤：${cleared.files} 个文件（${formatBytes(cleared.bytes)}）${
    syncClosed ? '；皮肤自动同步已关闭' : ''
  }`;
  MessageUtil.success(summary);
  LogMsgUtil.sendLogMsg(`[清理皮肤] ${summary}`);
  return { ...cleared, canceled: false };
};

/**
 * 「清理缓存」的预览数据：缓存根目录、文件数、体积、按顶层条目分组。
 * 页面用它渲染自己的确认弹窗（和「一键清理所有皮肤」同一个 a-modal 模式）。
 */
export const getSkinCacheInfo = async () => inspectCache(cacheRootDir());

/**
 * 清理缓存：删除缓存根目录（%TEMP%\lol-skin-cache）下的全部内容。
 * 里面全是纯派生物（皮肤 WAD 索引解压、海克斯评级表、offsets、诊断日志），
 * 清完下次用到自动重抓/重解压；不碰用户数据目录。
 */
export const clearSkinCache = async () => {
  const dir = cacheRootDir();
  const info = await inspectCache(dir);
  if (!info.exists) {
    MessageUtil.info(`缓存目录不存在，不需要清理：${dir}`);
    return { ok: true, removed: false, files: 0, bytes: 0 };
  }
  LogMsgUtil.sendLogMsg(`[清理缓存] 开始删除 ${dir}（${info.files} 个文件）`);
  const cleared = await clearCache(dir);
  if (!cleared.ok) {
    const error = cleared.error || '未知错误';
    MessageUtil.error(`清理失败：${error}`);
    LogMsgUtil.sendLogMsg(`[清理缓存] 失败：${error}`);
    return cleared;
  }
  const summary = `已清理缓存：${cleared.files} 个文件（${formatBytes(cleared.bytes)}）`;
  MessageUtil.success(summary);
  LogMsgUtil.sendLogMsg(`[清理缓存] ${summary}`);
  return cleared;
};

export const shoutDownModTools = async () => {
  // 停止注入：两个后端都停（各自幂等），谁在跑就还原谁
  await Promise.all([ltfInjector.stop(), wadAlignInjector.stop()]);
  MessageUtil.success('已停止注入');
};
export const unpackWadFileTo = async (fullWadPath) => {
  return unpackWadFile(fullWadPath);
};
export const setIsUseCommand = (isUseCommand: boolean) => {
  setUseCommand(isUseCommand);
};

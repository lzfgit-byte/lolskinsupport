/**
 * 英雄联盟启动（迁移自 LOLauncher）
 *
 * 功能：启动游戏前先应用所选语言（并启动语言监听），再通过 Riot 客户端启动英雄联盟。
 * 等价于 LOLauncher 中「启动游戏」按钮的行为：
 *   1. 更新语言配置文件（apply 所选语言）
 *   2. 启动配置文件监听
 *   3. 找到 RiotClientServices.exe 并启动游戏
 *
 * 停止（stopLeagueOfLegends，2026-12-20 加）：游戏 + Riot 客户端一起关，但顺序是
 * 「先关游戏本体 → 确认游戏进程已退出 → 再关 Riot 客户端」（用户要求）。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import yaml from 'js-yaml';
import { LogMsgUtil, MessageUtil } from '../utils/message';
import { readJsonConfig } from '../utils/json-config';
import { RIOT_CLIENT_PATH, configPath } from '../const';
import { detectLocaleConfigFile, startLocaleWatcher } from './locale-watcher';

// ===================== 配置读写（与 locale-watcher 保持一致，避免循环依赖） =====================
const readConfig = (): Record<string, any> => readJsonConfig(configPath);

/** 读取语言配置文件的 product_install_root（游戏安装根目录） */
const readProductInstallRoot = (filePath: string): string | null => {
  try {
    const content = yaml.load(readFileSync(filePath, 'utf8'));
    return content?.product_install_root || null;
  } catch (e) {
    console.error(`[LaunchGame] 读取 ${filePath} 失败:`, e);
    return null;
  }
};

/**
 * 查找所有可用的 RiotClientServices.exe 路径
 * 来源：手动配置、语言配置文件的 product_install_root、配置的游戏路径
 */
export const findRiotClients = (): string[] => {
  const candidates = new Set<string>();

  // 1. 手动配置的 Riot 客户端路径
  const manual = readConfig()[RIOT_CLIENT_PATH];
  if (manual) {
    candidates.add(manual);
  }

  // 2. 从语言配置文件的 product_install_root 推导（同 LOLauncher：<root>/Riot Client/RiotClientServices.exe）
  for (const settingFile of detectLocaleConfigFile()) {
    const root = readProductInstallRoot(settingFile);
    if (root) {
      candidates.add(path.join(root, 'Riot Client', 'RiotClientServices.exe'));
    }
  }

  // 3. 从配置的游戏路径推导（<gamePath>/../Riot Client/RiotClientServices.exe）
  const gamePath = readConfig().GAME_PATH;
  if (gamePath) {
    candidates.add(path.resolve(gamePath, '..', 'Riot Client', 'RiotClientServices.exe'));
  }

  // @ts-ignore
  return [...candidates].filter((p) => p && existsSync(p));
};

/**
 * 启动英雄联盟：先应用所选语言并启动监听，再启动游戏
 * @returns 若找到多个 Riot 客户端，返回 candidates 由前端选择
 */
export const launchLeagueOfLegends = (): { ok: boolean; msg: string; candidates: string[] } => {
  // 1. 应用语言并启动监听（打开软件后一般已自动监听，这里确保语言已应用）
  startLocaleWatcher({ silent: true });

  // 2. 查找 Riot 客户端
  const clients = findRiotClients();
  if (clients.length === 0) {
    const msg = '未找到 RiotClientServices.exe，请先在设置中配置游戏路径或语言配置文件。';
    MessageUtil.error(msg);
    return { ok: false, msg, candidates: [] };
  }
  if (clients.length > 1) {
    return { ok: false, msg: '找到多个游戏路径，请选择一个', candidates: clients };
  }
  return { ok: true, msg: '准备启动', candidates: clients };
};

/** 使用指定 Riot 客户端路径启动英雄联盟 */
export const launchLeagueOfLegendsAt = async (
  clientPath: string
): Promise<{ ok: boolean; msg: string }> => {
  if (!clientPath || !existsSync(clientPath)) {
    const msg = `Riot 客户端不存在: ${clientPath}`;
    MessageUtil.error(msg);
    return { ok: false, msg };
  }
  try {
    LogMsgUtil.sendLogMsg(`英雄联盟，启动！ ${clientPath}`);
    // 通过 Riot Client 直接启动英雄联盟（正式服）
    spawn(clientPath, ['--launch-product=league_of_legends', '--launch-patchline=live'], {
      detached: true,
      stdio: 'ignore',
    }).unref();
    MessageUtil.success('英雄联盟，启动！');
    return { ok: true, msg: '启动成功' };
  } catch (e) {
    const msg = `启动失败: ${e}`;
    MessageUtil.error(msg);
    return { ok: false, msg };
  }
};

/** 通过 tasklist 判断指定进程是否正在运行 */
const isProcessRunning = (imageName: string): Promise<boolean> => {
  return new Promise((resolve) => {
    try {
      execFile(
        'tasklist',
        ['/FI', `ImageName eq ${imageName}`, '/FO', 'CSV', '/NH'],
        (error, stdout) => {
          if (error) {
            // tasklist 找不到匹配进程时也可能返回非 0，此时视为未运行
            resolve(false);
            return;
          }
          resolve(stdout.toLowerCase().includes(imageName.toLowerCase()));
        }
      );
    } catch {
      resolve(false);
    }
  });
};

/**
 * 判断“英雄联盟是否已启动”：只要 Riot 客户端（RiotClientServices.exe）已打开，
 * 或游戏本体（League of Legends.exe）正在运行，即视为已启动。
 * 用于在主界面隐藏“英雄联盟，启动！”按钮。
 */
export const isGameRunning = async (): Promise<boolean> => {
  const [clientRunning, gameRunning] = await Promise.all([
    isProcessRunning('RiotClientServices.exe'),
    isProcessRunning('League of Legends.exe'),
  ]);
  return clientRunning || gameRunning;
};

// ===================== 停止英雄联盟 =====================

/** 游戏本体进程（现行名与旧名，和 wadalign 注入器的 GAME_EXECUTABLES 一致） */
const GAME_PROCESSES = ['League of Legends.exe', 'League of Legends (TM) Client.exe'];
/** Riot 客户端进程（含新版客户端界面；没在跑的会被下面的检查直接跳过） */
const RIOT_CLIENT_PROCESSES = ['RiotClientServices.exe', 'RClient.exe', 'RiotClientCrashHandler.exe'];

/** 强杀后等进程退出的轮询确认；taskkill /F 通常即时生效，这里只是兜底 */
const PROCESS_GONE_TIMEOUT_MS = 10_000;
const PROCESS_GONE_POLL_MS = 300;

/** 按镜像名强杀；返回它是否真的在跑（没跑就什么都不做） */
const killImageName = async (imageName: string): Promise<boolean> => {
  if (!(await isProcessRunning(imageName))) return false;
  await new Promise<void>((resolve) => {
    execFile('taskkill', ['/F', '/IM', imageName], { windowsHide: true }, () => resolve());
  });
  return true;
};

/** 等进程从 tasklist 里消失；返回是否已经没了 */
const waitProcessGone = async (imageName: string): Promise<boolean> => {
  const deadline = Date.now() + PROCESS_GONE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!(await isProcessRunning(imageName))) return true;
    await new Promise((resolve) => setTimeout(resolve, PROCESS_GONE_POLL_MS));
  }
  return !(await isProcessRunning(imageName));
};

/**
 * 停止英雄联盟：先关游戏本体并确认它退出，再关 Riot 客户端。
 * 游戏进程关不掉时报错返回（不动 Riot 客户端）；本来就没在跑时返回 killed 为空。
 */
export const stopLeagueOfLegends = async (): Promise<{
  ok: boolean;
  msg: string;
  killed: string[];
}> => {
  const killed: string[] = [];
  // 1. 先关游戏本体
  for (const name of GAME_PROCESSES) {
    if (await killImageName(name)) killed.push(name);
  }
  // 2. 确认游戏进程已退出（用户要求：确认游戏关闭之后才关 Riot 客户端）
  for (const name of GAME_PROCESSES) {
    if (!(await waitProcessGone(name))) {
      const msg = `游戏进程没退出: ${name}`;
      MessageUtil.error(msg);
      return { ok: false, msg, killed };
    }
  }
  // 3. 再关 Riot 客户端
  for (const name of RIOT_CLIENT_PROCESSES) {
    if (await killImageName(name)) killed.push(name);
  }
  for (const name of RIOT_CLIENT_PROCESSES) {
    await waitProcessGone(name);
  }
  if (killed.length === 0) {
    const msg = '英雄联盟没在运行';
    MessageUtil.warning(msg);
    return { ok: true, msg, killed };
  }
  LogMsgUtil.sendLogMsg(`英雄联盟，停止！已关闭: ${killed.join('、')}`);
  MessageUtil.success('英雄联盟，停止！');
  return { ok: true, msg: `已关闭: ${killed.join('、')}`, killed };
};

import fs from 'node:fs';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { webContents } from 'electron';
import { getGamePath } from '../export';
import { LogMsgUtil, MessageUtil } from '../utils/message';
import { IS_USE_COMMAND } from '../const';
import { ltfInjector } from '../export/ltfSession';
import { wadAlignInjector } from '../export/wadalign-injector';
import { gameflowMonitor } from './gameflowMonitor';
import { lcuConnector } from './lcuConnector';

export const getLockfile = () => {
  const gamePath = getGamePath();
  const lockfilePath = path.normalize(path.join(gamePath, `\\..\\lockfile`));
  const content = fs.readFileSync(lockfilePath, 'utf8');
  const [name, pid, port, password, protocol] = content.split(':');
  return { port, password, protocol, username: 'riot', address: '127.0.0.1' };
};

/** 安全发送消息：窗口已销毁时静默忽略，避免 "Object has been destroyed" 报错 */
const safeSend = (win: BrowserWindow, channel: string, ...args: any[]) => {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, ...args);
    }
  } catch {
    // webContents 可能已销毁，忽略即可
  }
};

export const initLcu = async (win: BrowserWindow) => {
  lcuConnector.startAutoConnect();
  await gameflowMonitor.start();
  gameflowMonitor.on('champion-selected', (args) => {
    safeSend(win, 'champion-selected', args?.championId);
  });
  gameflowMonitor.on('phase-changed', (phase: string) => {
    // 一局结束后把游戏 WAD 还回去：下一局选人时会按记住的皮肤重新注入
    // （Rose 也是在游戏结束后还原；不还原的话 WAD 会一直带着补丁）
    if (phase === 'EndOfGame' || phase === 'PreEndOfGame' || phase === 'WaitingForStats') {
      void wadAlignInjector.stop();
    }
  });
  setInterval(() => {
    safeSend(win, 'notify-lcu-connect', lcuConnector.isConnected());
    // 注入是否在生效：两个后端取并集（新版 wadalign 写进游戏 WAD，旧版是 LTK patcher）
    safeSend(win, 'notify-mod-tools-connect', ltfInjector.isRunning() || wadAlignInjector.isRunning());
    safeSend(win, 'notify-state', { IS_USE_COMMAND });
  }, 1000);
};

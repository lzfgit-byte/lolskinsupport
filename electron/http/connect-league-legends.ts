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
  // wadalign 对局中还原（Bullet #100）：用 LCU live client data 判断「游戏已进入
  // 对局并报告数据加载」。从此游戏把皮肤读进内存后几秒就把 WAD 还回原始字节，
  // 不再整局带着补丁（Vanguard 完整性扫描只看到游戏自己的文件）。
  wadAlignInjector.setLiveRestoreProbe(() => lcuConnector.hasEnteredGame());
  // 当前对局的地图（LCU gameflow 的 queue.mapId）：注入时优先按它建补丁，音效 bank 借的
  // 槽才在正在打的这张图里（见 wadalign-injector.applySkins）。大厅/没开局时读到 0/空，
  // 返回 null 让注入器退回阶梯猜测。
  wadAlignInjector.setMapIdSource(async () => {
    const session = await lcuConnector.getGameflowSession();
    const mapId = session?.gameData?.queue?.mapId;
    return typeof mapId === 'number' && mapId > 0 ? mapId : null;
  });
  gameflowMonitor.on('champion-selected', (args) => {
    safeSend(win, 'champion-selected', args?.championId);
  });
  gameflowMonitor.on('phase-changed', (phase: string) => {
    // 一局结束后把游戏 WAD 还回去：正常情况对局中还原已经做过了（还原是幂等的，
    // 这里只是兜底——加载页崩了、LCU 没连上等场景由它收尾）；下一局选人时会按
    // 记住的皮肤重新注入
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

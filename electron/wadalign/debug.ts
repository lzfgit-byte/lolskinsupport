/**
 * wadalign 注入链路的诊断日志。
 *
 * 写到 %TEMP%\lol-skin-cache\wadalign\debug.log（纯派生物，不碰用户数据目录；
 * 与 Blitz DLL 的 debug.log 同一套约定）。超过 1 MB 直接清空重来（只保留最近
 * 一轮）。尽力而为：任何失败都不影响主流程。
 *
 * 2026-12-29 加：那天 Vanguard 报完整性违规、退出重连后皮肤还在——局内还原
 * 失败一次就没再重试，而日志只进页面抽屉（关掉就没了），磁盘上零线索。
 * 现在「武装 / 取消 / 触发还原 / 还原结果」都落盘，再出问题能直接看。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 日志文件路径（LOL_SKIN_CACHE_DIR 可整体覆盖缓存根） */
export const wadalignDebugLogPath = (): string =>
  path.join(process.env.LOL_SKIN_CACHE_DIR || path.join(os.tmpdir(), 'lol-skin-cache'), 'wadalign', 'debug.log');

export const wadalignDebugLog = (message: string): void => {
  try {
    const file = wadalignDebugLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > 1024 * 1024) {
        fs.writeFileSync(file, '', 'utf-8');
      }
    } catch {
      // 文件不存在，直接追加
    }
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 23);
    fs.appendFileSync(file, `[${stamp}] ${message}\n`, 'utf-8');
  } catch {
    // 日志写不进去也不影响注入
  }
};
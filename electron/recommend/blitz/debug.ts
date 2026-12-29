/**
 * Blitz DLL 注入链路的诊断日志。
 *
 * 写到 %TEMP%\lol-skin-cache\recommend\blitz\debug.log（纯派生物，不碰用户数据目录；
 * 与评级缓存同一套目录约定）。超过 1 MB 直接清空重来（只保留最近一轮）。
 * 尽力而为：任何失败都不影响主流程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { blitzCacheDir } from './offsets';

export const blitzDebugLogPath = (): string => path.join(blitzCacheDir(), 'debug.log');

export const blitzDebugLog = (message: string): void => {
  try {
    const file = blitzDebugLogPath();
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
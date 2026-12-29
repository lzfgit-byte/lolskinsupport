/**
 * 推荐数据的本地缓存（纯派生物，不碰用户数据目录）。
 *
 * 目录约定与 wad-index.ts 一致：%TEMP%\lol-skin-cache\recommend\
 * （可用 LOL_SKIN_CACHE_DIR 覆盖）。服务端数据每日更新（dt），
 * 缓存超过 maxAgeMs 视为过期；抓取失败时过期缓存仍可作兜底。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChampionRecommend } from './types';

/** 默认缓存目录：%TEMP%\lol-skin-cache\recommend（与皮肤解压缓存同约定） */
export const defaultRecommendCacheDir = (): string =>
  process.env.LOL_SKIN_CACHE_DIR || path.join(os.tmpdir(), 'lol-skin-cache', 'recommend');

/** 某英雄的缓存文件路径 */
export const championCachePath = (dir: string, championId: number): string =>
  path.join(dir, `blitz-champion-${championId}.json`);

export interface CachedChampion {
  payload: ChampionRecommend;
  cachedAt: number;
}

/** 读缓存；文件不存在 / 损坏都返回 null */
export const readCachedChampion = async (
  dir: string,
  championId: number
): Promise<CachedChampion | null> => {
  try {
    const text = await fs.readFile(championCachePath(dir, championId), 'utf-8');
    const parsed = JSON.parse(text) as CachedChampion;
    if (!parsed || typeof parsed !== 'object' || !parsed.payload || typeof parsed.cachedAt !== 'number') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

/** 写缓存：先写 .tmp 再改名，避免留下半个文件（与 json-config 同一做法） */
export const writeCachedChampion = async (
  dir: string,
  championId: number,
  payload: ChampionRecommend
): Promise<void> => {
  await fs.mkdir(dir, { recursive: true });
  const file = championCachePath(dir, championId);
  const temp = `${file}.tmp`;
  const cached: CachedChampion = { payload, cachedAt: Date.now() };
  await fs.writeFile(temp, JSON.stringify(cached), 'utf-8');
  await fs.rename(temp, file);
};

/** 缓存是否还在有效期内 */
export const isFresh = (cached: CachedChampion, now: number, maxAgeMs: number): boolean =>
  now - cached.cachedAt <= maxAgeMs;
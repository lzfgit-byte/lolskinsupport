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

/** 某英雄的官方源（kevxo）缓存文件路径；与 Blitz 分开，互不遮蔽 */
export const kevxoChampionCachePath = (dir: string, championId: number): string =>
  path.join(dir, `kevxo-champion-${championId}.json`);

export interface CachedChampion {
  payload: ChampionRecommend;
  cachedAt: number;
}

/** 读指定文件的缓存；文件不存在 / 损坏都返回 null */
const readCachedChampionAt = async (file: string): Promise<CachedChampion | null> => {
  try {
    const text = await fs.readFile(file, 'utf-8');
    const parsed = JSON.parse(text) as CachedChampion;
    if (!parsed || typeof parsed !== 'object' || !parsed.payload || typeof parsed.cachedAt !== 'number') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

/** 写缓存到指定文件：先写 .tmp 再改名，避免留下半个文件（与 json-config 同一做法） */
const writeCachedChampionAt = async (file: string, payload: ChampionRecommend): Promise<void> => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  const cached: CachedChampion = { payload, cachedAt: Date.now() };
  await fs.writeFile(temp, JSON.stringify(cached), 'utf-8');
  await fs.rename(temp, file);
};

/** 读 Blitz 缓存；文件不存在 / 损坏都返回 null */
export const readCachedChampion = (dir: string, championId: number): Promise<CachedChampion | null> =>
  readCachedChampionAt(championCachePath(dir, championId));

/** 写 Blitz 缓存 */
export const writeCachedChampion = (dir: string, championId: number, payload: ChampionRecommend): Promise<void> =>
  writeCachedChampionAt(championCachePath(dir, championId), payload);

/** 读官方源（kevxo）缓存 */
export const readCachedKevxoChampion = (dir: string, championId: number): Promise<CachedChampion | null> =>
  readCachedChampionAt(kevxoChampionCachePath(dir, championId));

/** 写官方源（kevxo）缓存 */
export const writeCachedKevxoChampion = (dir: string, championId: number, payload: ChampionRecommend): Promise<void> =>
  writeCachedChampionAt(kevxoChampionCachePath(dir, championId), payload);

/** 缓存是否还在有效期内 */
export const isFresh = (cached: CachedChampion, now: number, maxAgeMs: number): boolean =>
  now - cached.cachedAt <= maxAgeMs;

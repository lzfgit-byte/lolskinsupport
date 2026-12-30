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

/** 某英雄的出装/符文缓存文件路径（Blitz champion_builds_tags） */
export const buildsCachePath = (dir: string, championId: number): string =>
  path.join(dir, `blitz-builds-${championId}.json`);

/** 某英雄 + 队列的 build 变体缓存路径（sr = 召唤峡谷单双排、aram = 经典斗魂竞技场）；
 *  一个英雄每个队列一个文件，里面是按打法区分的多行变体 */
export const buildVariantsCachePath = (dir: string, queueSlug: string, championId: number): string =>
  path.join(dir, `blitz-builds-${queueSlug}-${championId}.json`);

/** 静态符文表缓存路径（Blitz DataDragon 镜像 runes.json，按版本号缓存；版本不可变） */
export const runesTableCachePath = (dir: string, version: string): string =>
  path.join(dir, `blitz-runes-${version}.json`);

/** 英雄 key 映射缓存路径（官方 DataDragon champion.json，按版本号缓存） */
export const championKeysCachePath = (dir: string, version: string): string =>
  path.join(dir, `champion-keys-${version}.json`);

export interface CachedChampion {
  payload: ChampionRecommend;
  cachedAt: number;
}

/** 读指定文件的缓存；文件不存在 / 损坏都返回 null */
const readCachedAt = async <T>(file: string): Promise<{ payload: T; cachedAt: number } | null> => {
  try {
    const text = await fs.readFile(file, 'utf-8');
    const parsed = JSON.parse(text) as { payload: T; cachedAt: number };
    if (!parsed || typeof parsed !== 'object' || !parsed.payload || typeof parsed.cachedAt !== 'number') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

/** 写缓存到指定文件：先写 .tmp 再改名，避免留下半个文件（与 json-config 同一做法） */
const writeCachedAt = async <T>(file: string, payload: T): Promise<void> => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  const cached = { payload, cachedAt: Date.now() };
  await fs.writeFile(temp, JSON.stringify(cached), 'utf-8');
  await fs.rename(temp, file);
};

/** 读 Blitz 缓存；文件不存在 / 损坏都返回 null */
export const readCachedChampion = (dir: string, championId: number): Promise<CachedChampion | null> =>
  readCachedAt<ChampionRecommend>(championCachePath(dir, championId));

/** 写 Blitz 缓存 */
export const writeCachedChampion = (dir: string, championId: number, payload: ChampionRecommend): Promise<void> =>
  writeCachedAt(championCachePath(dir, championId), payload);

/** 读官方源（kevxo）缓存 */
export const readCachedKevxoChampion = (dir: string, championId: number): Promise<CachedChampion | null> =>
  readCachedAt<ChampionRecommend>(kevxoChampionCachePath(dir, championId));

/** 写官方源（kevxo）缓存 */
export const writeCachedKevxoChampion = (dir: string, championId: number, payload: ChampionRecommend): Promise<void> =>
  writeCachedAt(kevxoChampionCachePath(dir, championId), payload);

/** 读出装/符文缓存 */
export const readCachedBuilds = (
  dir: string,
  championId: number
): Promise<{ payload: import('./builds').BuildsView; cachedAt: number } | null> =>
  readCachedAt<import('./builds').BuildsView>(buildsCachePath(dir, championId));

/** 写出装/符文缓存 */
export const writeCachedBuilds = (
  dir: string,
  championId: number,
  payload: import('./builds').BuildsView
): Promise<void> => writeCachedAt(buildsCachePath(dir, championId), payload);

/** 读 build 变体缓存（按队列区分） */
export const readCachedBuildVariants = (
  dir: string,
  queueSlug: string,
  championId: number
): Promise<{ payload: import('./builds').BuildVariant[]; cachedAt: number } | null> =>
  readCachedAt<import('./builds').BuildVariant[]>(buildVariantsCachePath(dir, queueSlug, championId));

/** 写 build 变体缓存（按队列区分） */
export const writeCachedBuildVariants = (
  dir: string,
  queueSlug: string,
  championId: number,
  payload: import('./builds').BuildVariant[]
): Promise<void> => writeCachedAt(buildVariantsCachePath(dir, queueSlug, championId), payload);

/** 读静态符文表缓存 */
export const readCachedRunesTable = (
  dir: string,
  version: string
): Promise<{ payload: import('./game-import').CachedRunesTablePayload; cachedAt: number } | null> =>
  readCachedAt<import('./game-import').CachedRunesTablePayload>(runesTableCachePath(dir, version));

/** 写静态符文表缓存 */
export const writeCachedRunesTable = (
  dir: string,
  version: string,
  payload: import('./game-import').CachedRunesTablePayload
): Promise<void> => writeCachedAt(runesTableCachePath(dir, version), payload);

/** 读英雄 key 映射缓存 */
export const readCachedChampionKeys = (
  dir: string,
  version: string
): Promise<{ payload: import('./game-import').CachedChampionKeysPayload; cachedAt: number } | null> =>
  readCachedAt<import('./game-import').CachedChampionKeysPayload>(championKeysCachePath(dir, version));

/** 写英雄 key 映射缓存 */
export const writeCachedChampionKeys = (
  dir: string,
  version: string,
  payload: import('./game-import').CachedChampionKeysPayload
): Promise<void> => writeCachedAt(championKeysCachePath(dir, version), payload);

/** 缓存是否还在有效期内 */
export const isFresh = (cached: CachedChampion, now: number, maxAgeMs: number): boolean =>
  now - cached.cachedAt <= maxAgeMs;

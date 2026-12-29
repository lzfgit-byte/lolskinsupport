/**
 * 推荐数据的抓取与合并。
 *
 * 官方源：腾讯 CDN 目前只有静态海克斯数据（kiwi_augments.json，渲染层已用于
 * 名字/图标/品质），还没有评级表；等官方评级接口可用时，把地址加进
 * OFFICIAL_CHAMPION_TIER_URLS 并实现解析即可（auto 模式会自动优先它）。
 * Blitz 源：data.v2.iesdev.com（Blitz 的 Databricks 数据湖 REST 镜像，免登录）：
 *   /aram_mayhem_champion?champion_id=<id>  → 每英雄的海克斯/装备/命运武器评级表
 * 合并规则（loadChampionTiers）：
 *   - auto：先试官方，没有则用 Blitz；
 *   - official：只用官方（当前恒为 null）；
 *   - blitz：只用 Blitz；
 *   - Blitz 抓取失败时回退过期缓存；成功时写缓存。
 * 纯 Node、fetch/时钟/缓存目录都可注入，方便单测（npm run recommend:test）。
 */
import { tierToGrade } from './grades';
import { defaultRecommendCacheDir, isFresh, readCachedChampion, writeCachedChampion } from './store';
import type { ChampionRecommend, RecommendSource, TierEntry, WeaponEntry } from './types';

/** Blitz 公开数据接口基地址（prod 环境） */
export const BLITZ_OBJECTS_BASE = 'https://data.v2.iesdev.com/api/v1/query_objects/prod/lol';

/** 缓存默认有效期：6 小时（服务端数据每日更新） */
export const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** 官方评级接口地址列表（当前为空：腾讯 CDN 还没有评级数据） */
export const OFFICIAL_CHAMPION_TIER_URLS: readonly string[] = [];

export interface SourceDeps {
  /** 可注入的 fetch（单测用） */
  fetchImpl?: (input: string, init?: Record<string, unknown>) => Promise<{
    ok: boolean;
    status: number;
    json(): Promise<any>;
  }>;
  /** 可注入的时钟（单测用） */
  now?: () => number;
  /** 缓存目录；默认 %TEMP%\lol-skin-cache\recommend */
  cacheDir?: string;
  /** 缓存有效期（毫秒） */
  maxAgeMs?: number;
}

const globalFetch = (input: string, init?: Record<string, unknown>): Promise<any> =>
  globalThis.fetch(input, init as RequestInit);

/** 解析 { id: { tier } } 形态的评级表；非法条目跳过 */
const parseTierRecord = (raw: unknown): Record<number, TierEntry> => {
  const result: Record<number, TierEntry> = {};
  if (!raw || typeof raw !== 'object') {
    return result;
  }
  for (const [key, value] of Object.entries(raw as Record<string, any>)) {
    const id = Number(key);
    const tier = Number(value?.tier);
    if (!Number.isFinite(id) || !Number.isFinite(tier)) {
      continue;
    }
    result[id] = { tier, grade: tierToGrade(tier) };
  }
  return result;
};

/** 解析命运武器列表（[{ item_id, rank }]）；非法条目跳过 */
const parseWeapons = (raw: unknown): WeaponEntry[] => {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: WeaponEntry[] = [];
  for (const entry of raw) {
    const itemId = Number(entry?.item_id ?? entry?.itemId);
    const rank = Number(entry?.rank);
    if (!Number.isFinite(itemId) || !Number.isFinite(rank)) {
      continue;
    }
    result.push({ itemId, rank });
  }
  return result;
};

/** 从 Blitz 抓某英雄的评级表；该英雄没有数据时返回 null */
export const fetchBlitzChampionTiers = async (
  championId: number,
  deps: SourceDeps = {}
): Promise<ChampionRecommend | null> => {
  const fetchImpl = deps.fetchImpl ?? globalFetch;
  const now = deps.now ?? (() => Date.now());
  const url = `${BLITZ_OBJECTS_BASE}/aram_mayhem_champion?champion_id=${encodeURIComponent(championId)}`;
  const response = await fetchImpl(url, { headers: { 'User-Agent': 'lolskinsupport' } });
  if (!response.ok) {
    throw new Error(`Blitz 推荐接口 HTTP ${response.status}`);
  }
  const json = (await response.json()) as any;
  const entry = Array.isArray(json?.data) ? json.data[0] : null;
  const data = entry?.data;
  if (!data) {
    return null;
  }
  const championTier = Number(data.tier);
  return {
    championId,
    source: 'blitz',
    patch: typeof entry.patch === 'string' ? entry.patch : '',
    dt: typeof entry.dt === 'string' ? entry.dt : '',
    augments: parseTierRecord(data.augments),
    items: parseTierRecord(data.items),
    weapons: parseWeapons(data.weapon_of_destiny_items),
    championTier: Number.isFinite(championTier) ? championTier : null,
    fetchedAt: now(),
    fromCache: false
  };
};

/** 从官方评级接口抓（当前没有官方评级数据，恒返回 null；有接口后在这里解析） */
export const fetchOfficialChampionTiers = async (
  championId: number,
  deps: SourceDeps = {}
): Promise<ChampionRecommend | null> => {
  const fetchImpl = deps.fetchImpl ?? globalFetch;
  for (const url of OFFICIAL_CHAMPION_TIER_URLS) {
    try {
      const response = await fetchImpl(url, { headers: { 'User-Agent': 'lolskinsupport' } });
      if (!response.ok) {
        continue;
      }
      const json = (await response.json()) as any;
      // TODO: 官方接口可用后按它的响应形状解析成 ChampionRecommend
      if (json) {
        return null;
      }
    } catch {
      continue;
    }
  }
  return null;
};

/**
 * 按数据源设置取某英雄的推荐集。
 * auto：官方优先、回退 Blitz；Blitz 失败时回退过期缓存。
 */
export const loadChampionTiers = async (
  championId: number,
  source: RecommendSource,
  deps: SourceDeps = {}
): Promise<ChampionRecommend | null> => {
  const dir = deps.cacheDir ?? defaultRecommendCacheDir();
  const now = deps.now ?? (() => Date.now());
  const maxAgeMs = deps.maxAgeMs ?? DEFAULT_MAX_AGE_MS;

  if (source === 'official') {
    return fetchOfficialChampionTiers(championId, deps);
  }
  if (source === 'auto') {
    const official = await fetchOfficialChampionTiers(championId, deps).catch(() => null);
    if (official) {
      return official;
    }
  }

  const cached = await readCachedChampion(dir, championId).catch(() => null);
  if (cached && isFresh(cached, now(), maxAgeMs)) {
    return { ...cached.payload, fromCache: true };
  }
  try {
    const fresh = await fetchBlitzChampionTiers(championId, deps);
    if (fresh) {
      await writeCachedChampion(dir, championId, fresh).catch(() => {});
    }
    return fresh;
  } catch (error) {
    // 抓取失败：有过期缓存就用它兜底
    if (cached) {
      return { ...cached.payload, fromCache: true };
    }
    throw error;
  }
};
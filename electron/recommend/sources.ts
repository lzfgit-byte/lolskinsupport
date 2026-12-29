/**
 * 推荐数据的抓取与合并。
 *
 * 官方源：kevxo.com（海克斯图鉴，国服公开统计、数据来自腾讯 101 数据站）。
 * 全部是 JSON 接口（见 kevxo.ts）：先 GET /data/meta.json 拿数据版本指针
 * （version / statsDate / assetVersion），再 GET /data/<version>/pages/champions/<id>.json
 * 拿该英雄的海克斯评级数组（grade S/A/B/C/D → tier 1-5）。
 * Blitz 源：data.v2.iesdev.com（Blitz 的 Databricks 数据湖 REST 镜像，免登录）：
 *   /aram_mayhem_champion?champion_id=<id>  → 每英雄的海克斯/装备/命运武器评级表
 * 合并规则（loadChampionTiers）：
 *   - auto：先试官方（kevxo，带独立缓存），没有则用 Blitz；
 *   - official：只用官方（抓取失败回退过期缓存；该英雄没数据时返回 null）；
 *   - blitz：只用 Blitz；
 *   - 两个源的缓存都是「首次使用时抓、有效期内直接用、失败回退过期缓存」
 *     （kevxo-champion-<id>.json / blitz-champion-<id>.json，分开存、互不遮蔽）。
 * 纯 Node、fetch/时钟/缓存目录都可注入，方便单测（npm run recommend:test）。
 */
import { tierToGrade } from './grades';
import {
  KEVXO_META_URL,
  kevxoDataUrl,
  parseKevxoChampionJson,
  parseKevxoMeta,
  type KevxoMeta
} from './kevxo';
import {
  defaultRecommendCacheDir,
  isFresh,
  readCachedChampion,
  readCachedKevxoChampion,
  writeCachedChampion,
  writeCachedKevxoChampion
} from './store';
import type { ChampionRecommend, RecommendSource, TierEntry, WeaponEntry } from './types';

/** Blitz 公开数据接口基地址（prod 环境） */
export const BLITZ_OBJECTS_BASE = 'https://data.v2.iesdev.com/api/v1/query_objects/prod/lol';

/** 缓存默认有效期：6 小时（服务端数据每日更新） */
export const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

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

/** 取 kevxo 元数据（数据版本指针 / 统计日期 / 补丁号）；HTTP 失败抛错 */
export const fetchKevxoMeta = async (deps: SourceDeps = {}): Promise<KevxoMeta> => {
  const fetchImpl = deps.fetchImpl ?? globalFetch;
  const response = await fetchImpl(KEVXO_META_URL, {
    headers: { 'User-Agent': 'lolskinsupport' }
  });
  if (!response.ok) {
    throw new Error(`kevxo 元数据 HTTP ${response.status}`);
  }
  const meta = parseKevxoMeta(await response.json());
  if (!meta) {
    throw new Error('kevxo 元数据缺少 version');
  }
  return meta;
};

/** 从官方源（kevxo 海克斯图鉴）抓某英雄的评级表；该英雄没有数据时返回 null */
export const fetchKevxoChampionTiers = async (
  championId: number,
  deps: SourceDeps = {}
): Promise<ChampionRecommend | null> => {
  const fetchImpl = deps.fetchImpl ?? globalFetch;
  const now = deps.now ?? (() => Date.now());
  // 先拿数据版本指针，再按版本号取该英雄的 JSON（version 随每日更新变化）
  const meta = await fetchKevxoMeta(deps);
  const response = await fetchImpl(kevxoDataUrl(meta.version, championId), {
    headers: { 'User-Agent': 'lolskinsupport' }
  });
  if (!response.ok) {
    throw new Error(`kevxo 官方源 HTTP ${response.status}`);
  }
  const augments = parseKevxoChampionJson(await response.json());
  if (!augments) {
    return null;
  }
  return {
    championId,
    source: 'official',
    // assetVersion 是游戏补丁号（如 "16.24"），与静态海克斯表目录名一致，可直接用；
    // 缺失时留空，由渲染器从游戏进程版本推导（renderer.ts 的 patchFromVersion 兜底）
    patch: meta.assetVersion,
    dt: meta.statsDate,
    augments,
    // kevxo 只有装备「胜率/选择率」组合，没有按 itemID 的评级表；
    // DLL 的 KIWI 分支只用海克斯评级，装备留空不影响游戏内显示
    items: {},
    weapons: [],
    championTier: null,
    fetchedAt: now(),
    fromCache: false
  };
};

/**
 * 官方源带缓存：新鲜缓存直接用；抓取成功写缓存；抓取失败回退过期缓存；
 * 无缓存且失败 → 抛错（auto 模式下由调用方 catch 后回退 Blitz）。
 */
const loadKevxoWithCache = async (
  championId: number,
  deps: SourceDeps,
  dir: string,
  now: () => number,
  maxAgeMs: number
): Promise<ChampionRecommend | null> => {
  const cached = await readCachedKevxoChampion(dir, championId).catch(() => null);
  if (cached && isFresh(cached, now(), maxAgeMs)) {
    return { ...cached.payload, fromCache: true };
  }
  try {
    const fresh = await fetchKevxoChampionTiers(championId, deps);
    if (fresh) {
      await writeCachedKevxoChampion(dir, championId, fresh).catch(() => {});
    }
    return fresh;
  } catch (error) {
    if (cached) {
      return { ...cached.payload, fromCache: true };
    }
    throw error;
  }
};

/**
 * 按数据源设置取某英雄的推荐集。
 * auto：官方（kevxo）优先、回退 Blitz；Blitz 失败时回退过期缓存。
 */
export const loadChampionTiers = async (
  championId: number,
  source: RecommendSource,
  deps: SourceDeps = {}
): Promise<ChampionRecommend | null> => {
  const dir = deps.cacheDir ?? defaultRecommendCacheDir();
  const now = deps.now ?? (() => Date.now());
  const maxAgeMs = deps.maxAgeMs ?? DEFAULT_MAX_AGE_MS;

  if (source === 'official' || source === 'auto') {
    const official = await loadKevxoWithCache(championId, deps, dir, now, maxAgeMs).catch(() => null);
    if (official) {
      return official;
    }
    if (source === 'official') {
      return null;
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

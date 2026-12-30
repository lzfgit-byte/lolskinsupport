/**
 * 英雄出装/符文推荐（Blitz 公开数据接口 champion_builds_tags）。
 *
 * GET https://data.v2.iesdev.com/api/v1/query_objects/prod/lol/champion_builds_tags
 *     ?champion_id=<id>&queue_id=RANKED_SOLO_5X5
 * （带 role 时还要 individual_position；不带 role 时不能带 build_tier，
 * 接口按 allowed_filter_combinations 校验，实测踩过 invalid_filter_combination。）
 * 返回按分路/段位的若干行：核心装、出门装、情境装、召唤师技能、技能加点、
 * 符文（runeId/treeId/pick_rate）、基石、三色碎片。数据每日更新（patch 16.24 实测）。
 *
 * 缓存与评级表同一套约定：%TEMP%\lol-skin-cache\recommend\blitz-builds-<id>.json，
 * 6 小时有效、抓取失败回退过期缓存。
 *
 * 海克斯大乱斗（KIWI）没有符文：装备推荐走 aram_mayhem_champion 的 items 分级表
 * （sources.ts 的 ChampionRecommend.items），service.getBuilds() 按当前对局队列选模式。
 *
 * 纯 Node、fetch/时钟/缓存目录都可注入，方便单测（npm run recommend:test）。
 */
import { BLITZ_OBJECTS_BASE, DEFAULT_MAX_AGE_MS, type SourceDeps } from './sources';
import {
  defaultRecommendCacheDir,
  isFresh,
  readCachedBuilds,
  readCachedBuildVariants,
  writeCachedBuildVariants,
  writeCachedBuilds
} from './store';
import type { ChampionRecommend, TierEntry, WeaponEntry } from './types';

/** 召唤峡谷单双排（Blitz 的 gql 队列名，大写 X） */
export const SR_BUILDS_QUEUE_GQL = 'RANKED_SOLO_5X5';

/**
 * 经典斗魂竞技场（嚎哭深渊，queue 450）。海克斯大乱斗（KIWI，2400）在 builds 接口里
 * **没有行**（英雄 3/64/75/161/222/895 实测全 0 条；有行的是 420 单双排/450/1900 URF），
 * KIWI 的物品组借用这个队列的 build 行——同一张地图、同一个物品池，build 按打法标签
 * （build_id.primary_tags_f3pie）分好，正是 Blitz 多个物品组的来源。
 */
export const ARAM_BUILDS_QUEUE_GQL = 'HOWLING_ABYSS_ARAM';

export interface BuildItemEntry {
  itemIds: number[];
  games: number;
  pickRate: number;
  winRate: number;
}

export interface BuildSpellEntry {
  spellIds: number[];
  games: number;
  pickRate: number;
}

export interface BuildRuneEntry {
  runeId: number;
  treeId: number;
  /** 行内序号（0 起）；界面按它排主/次树 */
  index: number;
  games: number;
  pickRate: number;
}

export interface BuildShardEntry {
  slot: 'offense' | 'defense' | 'flex';
  shardId: number;
  games: number;
  pickRate: number;
}

export interface AramItemEntry {
  itemId: number;
  tier: number;
  grade: TierEntry['grade'];
}

/** 面板展示视图：两种模式共用一个形状，空数组表示该模式没有这块数据 */
export interface BuildsView {
  championId: number;
  /** aram = 海克斯大乱斗（只有装备分级/命运武器）；sr = 召唤峡谷（出装+符文+加点） */
  mode: 'aram' | 'sr';
  patch: string;
  fetchedAt: number;
  fromCache: boolean;
  /** ARAM：装备分级表（tier 升序 = 最好在前） */
  items: AramItemEntry[];
  /** ARAM：命运武器 */
  weapons: WeaponEntry[];
  /** SR：核心装（最多 3 组） */
  core: BuildItemEntry[];
  /** SR：出门装（最多 2 组） */
  starting: BuildItemEntry[];
  /** SR：情境装（按 pick_rate 取前 8，去重） */
  situational: Array<{ itemId: number; games: number; pickRate: number; winRate: number }>;
  /** SR：召唤师技能组合（最多 2 组） */
  spells: BuildSpellEntry[];
  /** SR：符文（按 games 取前 8） */
  runes: BuildRuneEntry[];
  /** SR：基石 */
  keystone: BuildRuneEntry | null;
  /** SR：三色碎片（每类取 pick_rate 最高的一个） */
  shards: BuildShardEntry[];
  /** SR：技能加点（1=Q 2=W 3=E 4=R） */
  skillOrder: number[] | null;
}

/**
 * 一个 build 变体 = 接口里的一行（按打法标签区分）。Blitz 每个英雄会写多个物品组
 * （Heal & Shield / Tank / AP…），就是这些行；我们照做：一行一个物品组，标题带打法。
 */
export interface BuildVariant {
  /** 打法标签（build_id.primary_tags_f3pie，如「AP, Bruiser」「Tank」）；缺失为空串 */
  tag: string;
  /** 该行场次（排序用；最热门的排最前、做默认组） */
  games: number;
  view: BuildsView;
}

const num = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** itemIds 有两种形态：逗号分隔字符串（core/starting）与数字数组（shards 等） */
const itemIdsFrom = (raw: unknown): number[] => {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  return list
    .map((v) => Number(String(v).trim()))
    .filter((v) => Number.isFinite(v) && v > 0);
};

const byGamesDesc = (a: { games: number }, b: { games: number }): number => b.games - a.games;

/**
 * 把接口里的单行 build 解析成面板视图（纯函数）。行之间按打法标签区分
 * （build_id.primary_tags_f3pie），一行一个变体；调用方决定用几个。
 */
const parseBuildRow = (best: Record<string, any>, championId: number): BuildsView => {
  const core: BuildItemEntry[] = [];
  for (const entry of Array.isArray(best.coreItems) ? best.coreItems : []) {
    const itemIds = itemIdsFrom(entry?.itemIds);
    if (itemIds.length === 0) continue;
    core.push({
      itemIds,
      games: num(entry?.games) ?? 0,
      pickRate: num(entry?.pick_rate) ?? 0,
      winRate: num(entry?.win_rate) ?? 0
    });
    if (core.length >= 3) break;
  }
  core.sort(byGamesDesc);

  const starting: BuildItemEntry[] = [];
  for (const entry of Array.isArray(best.startingItems) ? best.startingItems : []) {
    const itemIds = itemIdsFrom(entry?.itemIds);
    if (itemIds.length === 0) continue;
    starting.push({
      itemIds,
      games: num(entry?.games) ?? 0,
      pickRate: num(entry?.pick_rate) ?? 0,
      winRate: num(entry?.win_rate) ?? 0
    });
    if (starting.length >= 2) break;
  }
  starting.sort(byGamesDesc);

  const situationalSeen = new Set<number>();
  const situational: BuildsView['situational'] = [];
  for (const entry of Array.isArray(best.situationalItems) ? best.situationalItems : []) {
    const itemId = num(entry?.itemId);
    if (itemId === null || situationalSeen.has(itemId)) continue;
    situationalSeen.add(itemId);
    situational.push({
      itemId,
      games: num(entry?.games) ?? 0,
      pickRate: num(entry?.pick_rate) ?? 0,
      winRate: num(entry?.win_rate) ?? 0
    });
  }
  situational.sort((a, b) => b.pickRate - a.pickRate);
  situational.length = Math.min(situational.length, 8);

  const spells: BuildSpellEntry[] = [];
  for (const entry of Array.isArray(best.summonerSpells) ? best.summonerSpells : []) {
    const spellIds = itemIdsFrom(entry?.summonerSpellIds);
    if (spellIds.length === 0) continue;
    spells.push({
      spellIds,
      games: num(entry?.games) ?? 0,
      pickRate: num(entry?.pick_rate) ?? 0
    });
    if (spells.length >= 2) break;
  }
  spells.sort(byGamesDesc);

  const runes: BuildRuneEntry[] = [];
  for (const entry of Array.isArray(best.runes) ? best.runes : []) {
    const runeId = num(entry?.runeId);
    const treeId = num(entry?.treeId);
    if (runeId === null || treeId === null) continue;
    runes.push({
      runeId,
      treeId,
      index: num(entry?.index) ?? 0,
      games: num(entry?.games) ?? 0,
      pickRate: num(entry?.pick_rate) ?? 0
    });
  }
  runes.sort(byGamesDesc);
  // 注意：这里不截断 —— 自动导入要按槽位（index 0/1/2 = 树槽位 1/2/3）在全量候选里挑，
  // 截断会让某些槽位没有候选；面板展示在渲染层自己截前 8 个。

  // keystone 实测是数组（多个候选按 games 区分），兼容旧的单对象形态；取 games 最高的一个
  let keystone: BuildRuneEntry | null = null;
  const keystoneList: unknown[] = Array.isArray(best.keystone)
    ? best.keystone
    : best.keystone
      ? [best.keystone]
      : [];
  let bestKeystone: Record<string, unknown> | null = null;
  for (const entry of keystoneList) {
    if (!entry || typeof entry !== 'object') continue;
    if (num((entry as Record<string, unknown>).keystone_id) === null) continue;
    if (!bestKeystone || (num((entry as any).games) ?? 0) > (num((bestKeystone as any).games) ?? 0)) {
      bestKeystone = entry as Record<string, unknown>;
    }
  }
  if (bestKeystone) {
    const runeId = num(bestKeystone.keystone_id);
    const treeId = num(bestKeystone.treeId ?? bestKeystone.tree_id);
    if (runeId !== null) {
      keystone = {
        runeId,
        treeId: treeId ?? 0,
        index: 0,
        games: num(bestKeystone.games) ?? 0,
        pickRate: num(bestKeystone.pick_rate) ?? 0
      };
    }
  }

  const shards: BuildShardEntry[] = [];
  const shardGroups: Array<[BuildShardEntry['slot'], unknown]> = [
    ['offense', best.shards?.offenseShard],
    ['defense', best.shards?.defenseShard],
    ['flex', best.shards?.flexShard]
  ];
  for (const [slot, list] of shardGroups) {
    let top: BuildShardEntry | null = null;
    for (const entry of Array.isArray(list) ? list : []) {
      const shardId = num(entry?.shard_id);
      if (shardId === null) continue;
      const candidate: BuildShardEntry = {
        slot,
        shardId,
        games: num(entry?.games) ?? 0,
        pickRate: num(entry?.pick_rate) ?? 0
      };
      if (!top || candidate.pickRate > top.pickRate) top = candidate;
    }
    if (top) shards.push(top);
  }

  let skillOrder: number[] | null = null;
  for (const entry of Array.isArray(best.skillOrders) ? best.skillOrders : []) {
    const order = Array.isArray(entry?.skillOrder) ? entry.skillOrder : [];
    if (order.length === 0) continue;
    skillOrder = order.map((v) => Number(v)).filter((v) => Number.isFinite(v));
    break; // 接口已按 games 降序，第一行就是最热门加点
  }

  return {
    championId,
    mode: 'sr',
    patch: typeof best.patch === 'string' ? best.patch : '',
    fetchedAt: Date.now(),
    fromCache: false,
    items: [],
    weapons: [],
    core,
    starting,
    situational,
    spells,
    runes,
    keystone,
    shards,
    skillOrder
  };
};

/**
 * 打法标签里的标点换成空格（用户 2026-12-30：「里边把标点符号换成空格」）。
 * Blitz 原文带逗号等标点（如「AP, Bruiser」）；除 ASCII 字母数字和中文以外的
 * 连续字符都当一个标点，替换成单个空格后合并空白、去首尾。
 * （不用 `\p{L}` 的 `u` 标志：tsconfig.node.json 没写 target，默认 ES5 报 TS1501。）
 */
export const normalizePlaystyleTag = (raw: string): string =>
  raw.replace(/[^A-Za-z0-9\u4e00-\u9fff]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * 解析 champion_builds_tags 响应（纯函数）：每行一个变体（按 games 降序），
 * [0] 是最热门的一行（默认推荐）。没有行时返回 null。
 */
export const parseChampionBuildsVariantsJson = (json: unknown, championId: number): BuildVariant[] | null => {
  const rows = Array.isArray((json as any)?.data) ? (json as any).data : [];
  const variants: BuildVariant[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, any>;
    const tagRaw = record.build_id?.primary_tags_f3pie;
    variants.push({
      tag: typeof tagRaw === 'string' ? normalizePlaystyleTag(tagRaw) : '',
      games: num(record.games) ?? 0,
      view: parseBuildRow(record, championId)
    });
  }
  if (!variants.length) return null;
  variants.sort((a, b) => b.games - a.games);
  return variants;
};

/** 最热门单行视图（面板展示用）；与老调用方兼容 */
export const parseChampionBuildsJson = (json: unknown, championId: number): BuildsView | null =>
  parseChampionBuildsVariantsJson(json, championId)?.[0]?.view ?? null;

/** 抓取某队列下某英雄的 build 变体（纯网络，不带缓存）；没有行时返回 null */
export const fetchChampionBuildsVariantsForQueue = async (
  championId: number,
  queueGql: string,
  deps: SourceDeps = {}
): Promise<BuildVariant[] | null> => {
  const fetchImpl = deps.fetchImpl ?? ((input: string, init?: Record<string, unknown>) => globalThis.fetch(input, init as RequestInit));
  const url = `${BLITZ_OBJECTS_BASE}/champion_builds_tags?champion_id=${encodeURIComponent(
    championId
  )}&queue_id=${encodeURIComponent(queueGql)}`;
  const response = await fetchImpl(url, { headers: { 'User-Agent': 'lolskinsupport' } });
  if (!response.ok) {
    throw new Error(`Blitz 出装接口 HTTP ${response.status}`);
  }
  return parseChampionBuildsVariantsJson(await response.json(), championId);
};

/** 从 Blitz 抓某英雄召唤峡谷的出装/符文（最热门一行）；没有数据时返回 null */
export const fetchChampionBuilds = async (
  championId: number,
  deps: SourceDeps = {}
): Promise<BuildsView | null> =>
  (await fetchChampionBuildsVariantsForQueue(championId, SR_BUILDS_QUEUE_GQL, deps))?.[0]?.view ?? null;

const queueCacheSlug = (queueGql: string): string =>
  queueGql === SR_BUILDS_QUEUE_GQL ? 'sr' : queueGql === ARAM_BUILDS_QUEUE_GQL ? 'aram' : queueGql.toLowerCase();

const withCacheFlag = (variants: BuildVariant[]): BuildVariant[] =>
  variants.map((variant) => ({ ...variant, view: { ...variant.view, fromCache: true } }));

/**
 * build 变体带缓存：新鲜缓存直接用；抓取成功写缓存；抓取失败回退过期缓存；
 * 无缓存且失败 → 抛错（面板提示「加载失败」）。SR/ARAM 各自一个缓存文件。
 */
export const loadChampionBuildVariants = async (
  championId: number,
  queueGql: string,
  deps: SourceDeps = {}
): Promise<BuildVariant[] | null> => {
  const dir = deps.cacheDir ?? defaultRecommendCacheDir();
  const now = deps.now ?? (() => Date.now());
  const maxAgeMs = deps.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const slug = queueCacheSlug(queueGql);

  const cached = await readCachedBuildVariants(dir, slug, championId).catch(() => null);
  if (cached && isFresh(cached, now(), maxAgeMs)) {
    return withCacheFlag(cached.payload);
  }
  try {
    const fresh = await fetchChampionBuildsVariantsForQueue(championId, queueGql, deps);
    if (fresh) {
      await writeCachedBuildVariants(dir, slug, championId, fresh).catch(() => {});
    }
    return fresh;
  } catch (error) {
    if (cached) {
      return withCacheFlag(cached.payload);
    }
    throw error;
  }
};

/**
 * 出装推荐带缓存（面板用，最热门单行视图）：语义与老版本一致——新鲜缓存直接用、
 * 抓取失败回退过期缓存、无缓存且失败抛错。
 */
export const loadChampionBuilds = async (
  championId: number,
  deps: SourceDeps = {}
): Promise<BuildsView | null> =>
  (await loadChampionBuildVariants(championId, SR_BUILDS_QUEUE_GQL, deps))?.[0]?.view ?? null;

/** 海克斯大乱斗视图：装备分级表转成面板要的数组（tier 升序），命运武器照抄 */
export const buildAramView = (recommend: ChampionRecommend): BuildsView => {
  const items: AramItemEntry[] = Object.entries(recommend.items)
    .map(([key, value]) => ({ itemId: Number(key), tier: value.tier, grade: value.grade }))
    .filter((entry) => Number.isFinite(entry.itemId))
    .sort((a, b) => a.tier - b.tier);
  return {
    championId: recommend.championId,
    mode: 'aram',
    patch: recommend.patch,
    fetchedAt: recommend.fetchedAt,
    fromCache: recommend.fromCache,
    items,
    weapons: recommend.weapons,
    core: [],
    starting: [],
    situational: [],
    spells: [],
    runes: [],
    keystone: null,
    shards: [],
    skillOrder: null
  };
};
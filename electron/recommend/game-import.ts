/**
 * 出装/符文推荐自动导入进游戏（用户 2026-12-29 拍板：「出装推荐自动全部加到游戏里，
 * 符文默认使用第一个」）。
 *
 * 装备（照 Blitz 的做法）：写游戏客户端 Config\Global\Recommended\ 下的 JSON 物品组，
 * 客户端商店的「推荐」页会读这些文件。Blitz 的文件前缀是 `!!!blitz-`，我们用
 * `!!!lss-`；每次导入先清掉全部工具写的旧物品组（所有 `!!!` 前缀，含 Blitz 的
 * `!!!blitz-*`，用户 2026-12-30 拍板「没有先清理原先的推荐装备」）再写当前英雄的，
 * 商店下拉只剩当前推荐。**每个打法一个物品组**（Blitz 同款：build_id 打法标签各写一组，
 * 下拉里并列可切换；用户 2026-12-30「不是应该会有好几个种类吗」）——召唤峡谷用 420 的
 * build 行、海克斯大乱斗借用 450 的行（KIWI 2400 在接口里恒 0 行），块式样对齐 Blitz。文件结构取自
 * 磁盘上的真实 Blitz 文件（Karma，2026-12-29 实读）：
 *   {title, championKey, map:'any', mode:'any', type:'custom', priority, sortrank, blocks:[...]}
 *   block：{recMath:false, minSummonerLevel:-1, maxSummonerLevel:-1,
 *           showIfSummonerSpell:'', hideIfSummonerSpell:'', type:<中文标题>, items:[{id:'<itemId>',count:1}]}
 * championKey 是游戏用的英雄 key（DataDragon 口径：Wukong 的 key 是 MonkeyKing），
 * 从官方 champion.json 拿映射，拿不到时用随包英雄列表的 alias 规范化兜底。
 *
 * 符文（照 Blitz 的 importClassicMasteries）：LCU
 *   GET   /lol-loadouts/v4/loadouts/scope/account   （取第一条）
 *   PATCH /lol-loadouts/v4/loadouts/<id>            {loadout: {...}}
 * 把推荐符文写进一页「LSS: <英雄名>」符文页（优先复用已有的同名页，否则用第一个
 * 空页 1..20），并把 ACTIVE_MASTERY_PAGE 指向它 —— 客户端选人界面自动切到这一页。
 *
 * 符文页构成（对照 Blitz 3.0.41 覆盖层源码 + DataDragon runes.json 实测核实）：
 *   fullPage = [主树ID, 基石, 小符文1, 小符文2, 小符文3, 次树ID, 次树1, 次树2, 攻碎片, 适碎片, 防碎片]
 *   共 9 个符文：基石 + 主树槽位 1/2/3 + 次树 2 个 + 三色碎片各 1。
 * champion_builds_tags 的 runes 数组里 index 0/1/2 = 树槽位 1/2/3（基石在单独的
 * keystone 数组里，实测是数组、取 games 最高的）；idx3/4 是跨补丁聚合的混杂数据，
 * 用静态符文表（runes.json）核对 tree/slot 过滤掉。
 *
 * 纯模块，fetch/缓存目录都可注入（npm run recommend:test）。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  championKeysCachePath,
  defaultRecommendCacheDir,
  readCachedChampionKeys,
  readCachedRunesTable,
  writeCachedChampionKeys,
  writeCachedRunesTable
} from './store';
import type { BuildsView, BuildRuneEntry, BuildVariant } from './builds';
import type { SourceDeps } from './sources';
import type { WeaponEntry } from './types';

/** 旧符文页名字前缀（清理时兼容识别旧页；新页名不带前缀，见 buildRunePages） */
export const RUNE_PAGE_PREFIX = 'LSS:';
/** Blitz 软件写的符文页前缀（清理时一并删掉） */
export const BLITZ_PAGE_PREFIX = 'Blitz:';
/**
 * 主/次树 ID → 中文名（页名「英雄(主树/次树)」用）。只有这 5 个主树；与客户端
 * primaryStyleName/secondaryStyleName 一致（实测 8000 精密 / 8300 启迪 / 8400 坚决）。
 */
export const TREE_CN_NAMES: Readonly<Record<number, string>> = {
  8000: '精密',
  8100: '统治',
  8200: '巫师',
  8300: '启迪',
  8400: '坚决'
};
const treeCnName = (treeId: number): string => TREE_CN_NAMES[treeId] ?? String(treeId);
/** 我们写的物品组文件名前缀（Blitz 用 !!!blitz-） */
export const ITEM_FILE_PREFIX = '!!!lss-';
/** 客户端符文页上限（与 Blitz 一致：1..20） */
export const MAX_RUNE_PAGES = 20;
/** 物品组排序基数（与 Blitz 一致：第一组占最前） */
export const ITEM_SORT_BASE = 1_000_000_000;

/** Blitz DataDragon 镜像基址（runes.json 只有这里有；官方 ddragon 该文件 403） */
export const BLITZ_DDRAGON_BASE = 'https://blitz-cdn-plain.blitz.gg/blitz/ddragon';
/** 官方 DataDragon 基址（champion.json 这里可用） */
export const DDRAGON_OFFICIAL_BASE = 'https://ddragon.leagueoflegends.com/cdn';

export interface CachedRunesTablePayload {
  version: string;
  byRune: Record<string, { tree: number; slot: number }>;
}

export interface CachedChampionKeysPayload {
  version: string;
  byId: Record<string, string>;
}

export interface RunesTable {
  /** runeId → {tree, slot}；slot 0 = 基石行 */
  byRune: Record<string, { tree: number; slot: number }>;
}

const num = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** 解析 DataDragon runes.json（顶层是树对象/数组，每棵 slots[].runes[]） */
export const parseRunesTableJson = (json: unknown): RunesTable | null => {
  const raw = Array.isArray(json) ? json : json && typeof json === 'object' ? Object.values(json) : null;
  if (!raw || !raw.length) return null;
  const byRune: RunesTable['byRune'] = {};
  for (const tree of raw as Array<Record<string, unknown>>) {
    const treeId = num(tree?.id);
    if (treeId === null) continue;
    const slots = Array.isArray(tree?.slots) ? tree.slots : [];
    slots.forEach((slot, slotIndex) => {
      for (const rune of Array.isArray((slot as Record<string, unknown>)?.runes) ? (slot as any).runes : []) {
        const runeId = num((rune as Record<string, unknown>)?.id);
        if (runeId === null) continue;
        byRune[String(runeId)] = { tree: treeId, slot: slotIndex };
      }
    });
  }
  return Object.keys(byRune).length ? { byRune } : null;
};

export interface RunePageIds {
  primaryTreeId: number;
  subTreeId: number;
  /** 9 个符文：基石 + 主树槽位 1/2/3 + 次树 2 个 + 攻/适/防碎片 */
  perkIds: number[];
  /** 11 个：perkIds 里插入两个树 ID（与 Blitz 的 fullPage 同构） */
  fullPage: number[];
}

const byGamesDesc = (a: { games: number }, b: { games: number }): number => b.games - a.games;

/** 在候选里按场次挑一个，静态表在场时核对 tree/slot（对不上的旧数据跳过） */
const pickSlotRune = (
  candidates: BuildRuneEntry[],
  treeId: number,
  expectedSlot: number | null,
  table: RunesTable | null,
  excludeIds: readonly number[]
): number | null => {
  const sorted = [...candidates].filter((r) => !excludeIds.includes(r.runeId)).sort(byGamesDesc);
  for (const candidate of sorted) {
    if (table) {
      const info = table.byRune[String(candidate.runeId)];
      if (info && (info.tree !== treeId || (expectedSlot !== null && info.slot !== expectedSlot))) {
        continue;
      }
    }
    return candidate.runeId;
  }
  return null;
};

/**
 * 从面板视图组装符文页（默认第一套：每槽位取场次最高的候选）。
 * 基石/主树小符文/次树/碎片任一缺失都返回 null（页面不完整就不导入，
 * 免得客户端里显示半套）。静态表不在场时信任数据的 index（0/1/2 = 槽位 1/2/3）。
 */
export const buildRunePageIds = (view: BuildsView, table: RunesTable | null): RunePageIds | null => {
  const keystone = view.keystone;
  if (!keystone || !Number.isFinite(keystone.runeId) || !Number.isFinite(keystone.treeId)) {
    return null;
  }
  const primaryTreeId = keystone.treeId;
  if (table) {
    const info = table.byRune[String(keystone.runeId)];
    if (info && (info.tree !== primaryTreeId || info.slot !== 0)) return null;
  }

  const minorIds: number[] = [];
  for (let index = 0; index < 3; index += 1) {
    const candidates = view.runes.filter((r) => r.treeId === primaryTreeId && r.index === index);
    const picked = pickSlotRune(candidates, primaryTreeId, index + 1, table, [keystone.runeId, ...minorIds]);
    if (picked === null) return null;
    minorIds.push(picked);
  }

  // 次树：非主树的符文按树聚合场次，取总场次最高的（最热门搭配）
  const treeGames = new Map<number, number>();
  for (const rune of view.runes) {
    if (rune.treeId === primaryTreeId) continue;
    treeGames.set(rune.treeId, (treeGames.get(rune.treeId) ?? 0) + rune.games);
  }
  const subTreeId = Array.from(treeGames.entries()).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (subTreeId === undefined) return null;
  const subIds: number[] = [];
  for (const index of [0, 1, 2]) {
    if (subIds.length >= 2) break;
    const candidates = view.runes.filter((r) => r.treeId === subTreeId && r.index === index);
    const picked = pickSlotRune(candidates, subTreeId, index + 1, table, subIds);
    if (picked !== null && !subIds.includes(picked)) subIds.push(picked);
  }
  if (subIds.length < 2) return null;

  // 碎片：Blitz 的顺序是 offense/flex/defense
  const shardIds: number[] = [];
  for (const slot of ['offense', 'flex', 'defense'] as const) {
    const shard = view.shards.find((entry) => entry.slot === slot);
    if (shard && Number.isFinite(shard.shardId)) shardIds.push(shard.shardId);
  }
  if (shardIds.length !== 3) return null;

  const perkIds = [keystone.runeId, ...minorIds, ...subIds, ...shardIds];
  if (perkIds.length !== 9) return null;
  const fullPage = [
    primaryTreeId,
    ...perkIds.slice(0, 4),
    subTreeId,
    ...perkIds.slice(4, 6),
    ...perkIds.slice(6, 9)
  ];
  return { primaryTreeId, subTreeId, perkIds, fullPage };
};

export interface NamedRunePage extends RunePageIds {
  /** 页名「<英雄名>(<主树>/<次树>)」（用户拍板：有意义、不带 LSS 前缀） */
  name: string;
}

/**
 * 从多个 build 变体组装符文页（2026-12-30 改多套：用户拍板「每个英雄的符文推荐不止一个」）。
 * 每个变体各组装一页、按 9 个符文 ID 去重（相同组合只留场次最高的那页），页名「英雄(主树/次树)」、
 * 同名追加序号。顺序保持变体顺序（最热门在前 = 默认页，由调用方最后导入激活）。
 */
export const buildRunePages = (
  views: readonly BuildsView[],
  championName: string,
  table: RunesTable | null
): NamedRunePage[] => {
  const seen = new Set<string>();
  const pages: NamedRunePage[] = [];
  for (const view of views) {
    const page = buildRunePageIds(view, table);
    if (!page) continue;
    const key = page.perkIds.join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    pages.push({ ...page, name: '' });
  }
  const used = new Set<string>();
  for (const page of pages) {
    const base = `${championName}(${treeCnName(page.primaryTreeId)}/${treeCnName(page.subTreeId)})`;
    let name = base;
    let n = 2;
    while (used.has(name)) {
      name = `${base} ${n}`;
      n += 1;
    }
    used.add(name);
    page.name = name;
  }
  return pages;
};

/**
 * 清理时判断符文页名是否「工具生成」（2026-12-30）：旧「LSS:」页、Blitz 的「Blitz:」页、
 * 新格式「英雄(主树/次树)」（括号内两段都是已知树名）。用户手动建的页名不匹配、不会被删。
 */
export const isManagedRunePageName = (name: string): boolean => {
  if (name.startsWith(RUNE_PAGE_PREFIX) || name.startsWith(BLITZ_PAGE_PREFIX)) return true;
  const m = name.match(/\(([^()]+)\/([^()]+)\)$/);
  if (!m) return false;
  const treeNames = new Set(Object.values(TREE_CN_NAMES));
  return treeNames.has(m[1]) && treeNames.has(m[2]);
};

export interface RecommendedItemBlock {
  recMath: boolean;
  minSummonerLevel: number;
  maxSummonerLevel: number;
  showIfSummonerSpell: string;
  hideIfSummonerSpell: string;
  /** 块标题（客户端原样显示，用中文） */
  type: string;
  items: Array<{ id: string; count: number }>;
}

export interface RecommendedItemSet {
  title: string;
  championKey: string;
  map: string;
  mode: string;
  type: string;
  priority: boolean;
  sortrank: number;
  blocks: RecommendedItemBlock[];
}

const makeBlock = (type: string, itemIds: readonly number[]): RecommendedItemBlock => ({
  recMath: false,
  minSummonerLevel: -1,
  maxSummonerLevel: -1,
  showIfSummonerSpell: '',
  hideIfSummonerSpell: '',
  type,
  items: itemIds.map((id) => ({ id: String(id), count: 1 }))
});

const dedup = (ids: readonly number[]): number[] => Array.from(new Set(ids));

/**
 * 每个打法一个物品组（Blitz 的做法：build_id 打法标签各写一组，商店下拉里并列可切换；
 * 用户 2026-12-30：「不是应该会有好几个种类吗」——之前只取最热门一行、只写一组）。
 * 块：出门装 / 核心出装顺序 / 备选装备；KIWI 另加命运之武器装备（武器来自评级表，
 * 各打法共用）。第一组（场次最多）sortrank 最高，是默认组。
 * 标题 = 打法标签 + 英雄名（用户 2026-12-30：「LSS评级这几个字就不要了」——不再带
 * 「LSS 推荐/评级」前缀；标签里的标点已由 builds.ts 的 normalizePlaystyleTag 换成空格）。
 */
export const buildPlaystyleItemSets = (
  variants: readonly BuildVariant[],
  championKey: string,
  championName: string,
  weapons?: readonly WeaponEntry[]
): RecommendedItemSet[] => {
  const sets: RecommendedItemSet[] = [];
  for (const variant of variants) {
    const view = variant.view;
    const blocks: RecommendedItemBlock[] = [];
    const starting = dedup(view.starting.flatMap((group) => group.itemIds)).slice(0, 6);
    if (starting.length) blocks.push(makeBlock('出门装', starting));
    const core = view.core[0];
    if (core && core.itemIds.length) blocks.push(makeBlock('核心出装顺序', core.itemIds));
    const situational = view.situational.map((item) => item.itemId);
    if (situational.length) blocks.push(makeBlock('备选装备', situational));
    if (weapons?.length) {
      const weaponIds = [...weapons].sort((a, b) => a.rank - b.rank).map((weapon) => weapon.itemId);
      if (weaponIds.length) blocks.push(makeBlock('命运之武器装备', weaponIds));
    }
    if (!blocks.length) continue;
    sets.push({
      title: variant.tag ? `${variant.tag} ${championName}` : championName,
      championKey,
      map: 'any',
      mode: 'any',
      type: 'custom',
      priority: true,
      sortrank: ITEM_SORT_BASE - sets.length * 1000,
      blocks
    });
  }
  return sets;
};

/**
 * 海克斯大乱斗回退：builds 接口没有该英雄的行（KIWI 队列恒 0 行，个别英雄 450 也没有）时，
 * 按评级分一个物品组：S/A/B 各一块（tier 1/2/3，映射与 grades.ts 一致）+ 命运之武器装备。
 */
export const buildTierItemSets = (
  view: BuildsView,
  championKey: string,
  championName: string
): RecommendedItemSet[] => {
  const blocks: RecommendedItemBlock[] = [];
  const tierBlocks: ReadonlyArray<[string, number]> = [
    ['S级装备', 1],
    ['A级装备', 2],
    ['B级装备', 3]
  ];
  for (const [title, tier] of tierBlocks) {
    const ids = view.items.filter((item) => item.tier === tier).map((item) => item.itemId).sort((a, b) => a - b);
    if (ids.length) blocks.push(makeBlock(title, ids));
  }
  const weapons = [...view.weapons].sort((a, b) => a.rank - b.rank).map((weapon) => weapon.itemId);
  if (weapons.length) blocks.push(makeBlock('命运之武器装备', weapons));
  if (!blocks.length) return [];
  return [
    {
      title: championName,
      championKey,
      map: 'any',
      mode: 'any',
      type: 'custom',
      priority: true,
      sortrank: ITEM_SORT_BASE,
      blocks
    }
  ];
};

export interface LoadoutPage {
  pageNumber: number;
  order: string;
}

const MASTERY_SLOT_RE = /^MASTERY_PAGE_(\d+)_MASTERY_\d+$/;
const MASTERY_NAME_RE = /^MASTERY_PAGE_(\d+)_NAME$/;

/**
 * 挑一页写符文（照 Blitz 的 d()）：优先复用已有的「LSS:」页（按 order 取最前），
 * 否则用第一个没被占用的页（有 NAME 或 MASTERY 槽就算占用）；20 页全满返回 null。
 */
export const pickLoadoutPage = (loadout: unknown): LoadoutPage | null => {
  if (!loadout || typeof loadout !== 'object') return null;
  const used = new Set<number>();
  const owned: LoadoutPage[] = [];
  for (const [key, value] of Object.entries(loadout as Record<string, unknown>)) {
    const slotMatch = key.match(MASTERY_SLOT_RE);
    const nameMatch = slotMatch ? null : key.match(MASTERY_NAME_RE);
    const page = Number(slotMatch?.[1] ?? nameMatch?.[1]);
    if (!Number.isSafeInteger(page) || page < 1 || page > MAX_RUNE_PAGES) continue;
    if (slotMatch) {
      used.add(page);
      continue;
    }
    const data = (value as { data?: unknown } | undefined)?.data;
    if (data && typeof data === 'object') {
      const record = data as Record<string, unknown>;
      const name = record.name;
      const order = record.order;
      if (typeof name === 'string' && typeof order === 'string') {
        used.add(page);
        if (name.startsWith(RUNE_PAGE_PREFIX)) {
          owned.push({ pageNumber: page, order });
        }
      }
    }
  }
  if (owned.length) {
    owned.sort((a, b) => Number(a.order) - Number(b.order) || a.pageNumber - b.pageNumber);
    return owned[0];
  }
  for (let page = 1; page <= MAX_RUNE_PAGES; page += 1) {
    if (!used.has(page)) return { pageNumber: page, order: String(used.size + 1) };
  }
  return null;
};

/** PATCH 的 loadout 体（照 Blitz 的 f()）：激活目标页、清掉该页旧槽位、写入新符文 */
export const buildLoadoutPatch = (
  loadout: unknown,
  page: LoadoutPage,
  perkIds: readonly number[],
  pageName: string
): { loadout: Record<string, unknown> } => {
  const next: Record<string, unknown> = { ...(loadout as Record<string, unknown>) };
  next.ACTIVE_MASTERY_PAGE = {
    contentId: '',
    data: {},
    inventoryType: 'JADE_MASTERY_PAGE',
    itemId: page.pageNumber
  };
  const slotPrefix = `MASTERY_PAGE_${page.pageNumber}_MASTERY_`;
  for (const key of Object.keys(next)) {
    if (key.startsWith(slotPrefix)) delete next[key];
  }
  next[`MASTERY_PAGE_${page.pageNumber}_NAME`] = {
    contentId: '',
    data: { name: pageName, order: page.order },
    inventoryType: 'JADE_MASTERY_PAGE',
    itemId: page.pageNumber
  };
  let slot = 1;
  for (const runeId of perkIds) {
    if (slot > 30) break;
    next[`${slotPrefix}${slot}`] = {
      contentId: '',
      data: {},
      inventoryType: 'JADE_MASTERY',
      itemId: runeId
    };
    slot += 1;
  }
  return { loadout: next };
};

/**
 * DataDragon key 与别名对不上的特例（实测 champion.json 口径）：Wukong 的 key 是
 * MonkeyKing；撇号后字母的大小写不规律（Kai'Sa → Kaisa、Cho'Gath → Chogath，
 * 但 Rek'Sai 保留大写 S、Kha'Zix 保留大写 Z），规范化规则覆盖不了，只能逐个记。
 */
const CHAMPION_KEY_SPECIAL: Readonly<Record<string, string>> = {
  wukong: 'MonkeyKing',
  kaisa: 'Kaisa',
  chogath: 'Chogath',
  velkoz: 'Velkoz',
  ksante: 'Ksante'
};

/** 兜底：alias 去掉标点/空格后查特例表（主路径是 champion.json 的权威映射） */
export const normalizeChampionKey = (alias: string): string => {
  const cleaned = `${alias ?? ''}`.trim().replace(/[^A-Za-z0-9]/g, '');
  return CHAMPION_KEY_SPECIAL[cleaned.toLowerCase()] ?? cleaned;
};

/** 解析 DataDragon champion.json：数字英雄 ID → championKey（游戏用的 key） */
export const parseChampionKeysJson = (json: unknown): Record<string, string> | null => {
  const data = (json as { data?: unknown } | undefined)?.data;
  if (!data || typeof data !== 'object') return null;
  const byId: Record<string, string> = {};
  for (const [key, entry] of Object.entries(data as Record<string, unknown>)) {
    const numeric = `${(entry as { key?: unknown } | undefined)?.key ?? ''}`.trim();
    if (/^\d+$/.test(numeric) && key) byId[numeric] = key;
  }
  return Object.keys(byId).length ? byId : null;
};

const globalFetchLike = (input: string, init?: Record<string, unknown>): Promise<any> =>
  globalThis.fetch(input, init as RequestInit);

const fetchImplOf = (deps: SourceDeps): NonNullable<SourceDeps['fetchImpl']> =>
  deps.fetchImpl ?? globalFetchLike;

/** 解析 DataDragon 版本号：优先游戏补丁对应的版本（16.24 → 16.24.1），没有则最新 */
const resolveDdragonVersion = async (
  fetchImpl: NonNullable<SourceDeps['fetchImpl']>,
  patch: string
): Promise<string | null> => {
  try {
    const response = await fetchImpl(`${BLITZ_DDRAGON_BASE}/versions.json`, {
      headers: { 'User-Agent': 'lolskinsupport' }
    });
    if (response.ok) {
      const list = (await response.json()) as unknown;
      if (Array.isArray(list) && list.length) {
        const matched = patch
          ? list.find((v) => typeof v === 'string' && v.startsWith(`${patch}.`))
          : undefined;
        return matched ?? list[0];
      }
    }
  } catch {
    // 落到下面的猜测
  }
  return patch ? `${patch}.1` : null;
};

/** 版本号比较（点分数字） */
const compareVersions = (a: string, b: string): number => {
  const pa = a.split('.').map((part) => Number(part) || 0);
  const pb = b.split('.').map((part) => Number(part) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

/** 抓取失败时的兜底：用缓存目录里最新版本的旧文件（符文表/key 映射跨版本几乎不变） */
const latestCachedVersion = async (dir: string, prefix: string): Promise<string | null> => {
  try {
    const names = await fsp.readdir(dir);
    const versions = names
      .filter((name) => name.startsWith(prefix) && name.endsWith('.json'))
      .map((name) => name.slice(prefix.length, -'.json'.length))
      .filter((version) => /^\d+(\.\d+)*$/.test(version))
      .sort(compareVersions);
    return versions[0] ?? null;
  } catch {
    return null;
  }
};

/** 拉静态符文表（Blitz 镜像，按版本缓存；失败回退最新旧缓存） */
export const loadRunesTable = async (patch: string, deps: SourceDeps = {}): Promise<RunesTable | null> => {
  const fetchImpl = fetchImplOf(deps);
  const dir = deps.cacheDir ?? defaultRecommendCacheDir();
  const version = await resolveDdragonVersion(fetchImpl, patch);
  if (!version) return null;
  const cached = await readCachedRunesTable(dir, version).catch(() => null);
  if (cached && cached.payload?.byRune) return { byRune: cached.payload.byRune };
  try {
    const response = await fetchImpl(`${BLITZ_DDRAGON_BASE}/${version}/data/en_US/runes.json`, {
      headers: { 'User-Agent': 'lolskinsupport' }
    });
    if (response.ok) {
      const table = parseRunesTableJson(await response.json());
      if (table) {
        await writeCachedRunesTable(dir, version, { version, byRune: table.byRune }).catch(() => {});
        return table;
      }
    }
  } catch {
    // 落到下面的缓存兜底
  }
  const fallbackVersion = await latestCachedVersion(dir, 'blitz-runes-');
  if (fallbackVersion && fallbackVersion !== version) {
    const fallback = await readCachedRunesTable(dir, fallbackVersion).catch(() => null);
    if (fallback?.payload?.byRune) return { byRune: fallback.payload.byRune };
  }
  return null;
};

/** 拉英雄 key 映射（官方 champion.json，按版本缓存；失败回退最新旧缓存） */
export const loadChampionKeys = async (patch: string, deps: SourceDeps = {}): Promise<Record<string, string> | null> => {
  const fetchImpl = fetchImplOf(deps);
  const dir = deps.cacheDir ?? defaultRecommendCacheDir();
  const version = await resolveDdragonVersion(fetchImpl, patch);
  if (!version) return null;
  const cached = await readCachedChampionKeys(dir, version).catch(() => null);
  if (cached && cached.payload?.byId) return cached.payload.byId;
  try {
    const response = await fetchImpl(`${DDRAGON_OFFICIAL_BASE}/${version}/data/en_US/champion.json`, {
      headers: { 'User-Agent': 'lolskinsupport' }
    });
    if (response.ok) {
      const byId = parseChampionKeysJson(await response.json());
      if (byId) {
        await writeCachedChampionKeys(dir, version, { version, byId }).catch(() => {});
        return byId;
      }
    }
  } catch {
    // 落到下面的缓存兜底
  }
  const fallbackVersion = await latestCachedVersion(dir, 'champion-keys-');
  if (fallbackVersion && fallbackVersion !== version) {
    const fallback = await readCachedChampionKeys(dir, fallbackVersion).catch(() => null);
    if (fallback?.payload?.byId) return fallback.payload.byId;
  }
  return null;
};

/**
 * 找游戏客户端的 Config 目录。GAME_PATH 通常指向 Game 子目录，真实 Config 在客户端
 * 根目录（LeagueClient.exe 所在处，Blitz 也按它定位）。规则：
 * 1. 已存在的 Config 优先（不管哪个候选）；
 * 2. 都不存在时按游戏根目录推导：优先 LeagueClient.exe 所在根目录的候选；
 * 3. 再退一步：根目录存在即可（调用方 ensureDir）。
 */
export const resolveRecommendedConfigDir = (gamePath: string): string | null => {
  if (!gamePath) return null;
  const candidates: Array<{ configDir: string; root: string }> = [
    { configDir: path.join(gamePath, 'Config'), root: gamePath },
    { configDir: path.resolve(gamePath, '..', 'Config'), root: path.resolve(gamePath, '..') }
  ];
  const existing = candidates.find((candidate) => fs.existsSync(candidate.configDir));
  if (existing) return existing.configDir;
  const withClient = candidates.find(
    (candidate) => fs.existsSync(candidate.root) && fs.existsSync(path.join(candidate.root, 'LeagueClient.exe'))
  );
  if (withClient) return withClient.configDir;
  return candidates.find((candidate) => fs.existsSync(candidate.root))?.configDir ?? null;
};

/**
 * 写物品组：先清掉全部工具写的旧物品组（所有 `!!!` 前缀，含 Blitz 的 `!!!blitz-*`
 * 与我们的旧 `!!!lss-*`），商店下拉只留当前英雄的推荐（用户 2026-12-30：「没有先
 * 清理原先的推荐装备」）；无前缀文件（客户端自带）不碰。
 */
export const writeRecommendedItemSets = (sets: readonly RecommendedItemSet[], configDir: string): number => {
  const recommendedDir = path.join(configDir, 'Global', 'Recommended');
  fs.mkdirSync(recommendedDir, { recursive: true });
  for (const name of fs.readdirSync(recommendedDir)) {
    if (name.startsWith('!!!') && name.endsWith('.json')) {
      fs.rmSync(path.join(recommendedDir, name), { force: true });
    }
  }
  sets.forEach((set, index) => {
    fs.writeFileSync(path.join(recommendedDir, `${ITEM_FILE_PREFIX}${index}.json`), JSON.stringify(set), 'utf-8');
  });
  return sets.length;
};

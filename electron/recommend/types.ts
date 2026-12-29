/**
 * 海克斯大乱斗（KIWI）推荐数据类型。
 *
 * 评级数据对应 Blitz 用的公开接口（Blitz.gg / iesdev 的 Databricks 数据湖 REST 镜像）：
 *   GET https://data.v2.iesdev.com/api/v1/query_objects/prod/lol/aram_mayhem_champion?champion_id=<id>
 * 返回每英雄一张表：每个海克斯（augment）、装备各有 tier 1-5。
 * 评级字母映射与 Blitz 的 tier 图标一致（tier-s/a/b/c/d.svg）：
 *   tier 1 → S，2 → A，3 → B，4 → C，5 → D；范围外为 null（不显示）。
 * 海克斯 ID 与腾讯 CDN kiwi_augments.json 的 augmentID 是同一套（实测 146/146 重合）。
 */

/** 数据源设置：auto = 官方优先、无则回退 Blitz；official / blitz 强制只用一个 */
export type RecommendSource = 'auto' | 'official' | 'blitz';
/** 实际生效的数据源 */
export type ResolvedSource = 'official' | 'blitz';
export type TierGrade = 'S' | 'A' | 'B' | 'C' | 'D';

/** Blitz DLL 渲染器状态（waiting = 英雄已锁定但游戏进程还没启动） */
export type BlitzStatus = 'off' | 'unavailable' | 'idle' | 'waiting' | 'injecting' | 'ready' | 'failed';
export interface BlitzRendererStatus {
  status: BlitzStatus;
  lastError: string | null;
  /** 当前对局进程里是否已注入 */
  injected: boolean;
}

export interface TierEntry {
  /** 原始 tier 值（1-5） */
  tier: number;
  /** 评级字母；超出范围时为 null */
  grade: TierGrade | null;
}

/** 命运武器（KIWI 机制）：装备 + 名次 */
export interface WeaponEntry {
  itemId: number;
  rank: number;
}

/** 单个英雄的推荐集（海克斯 + 装备 + 命运武器） */
export interface ChampionRecommend {
  championId: number;
  source: ResolvedSource;
  /** 游戏版本，如 16.24 */
  patch: string;
  /** 数据日期，如 2026-12-28（服务端每日更新） */
  dt: string;
  /** 海克斯：augmentID → 评级 */
  augments: Record<number, TierEntry>;
  /** 装备：itemID → 评级 */
  items: Record<number, TierEntry>;
  /** 命运武器推荐 */
  weapons: WeaponEntry[];
  /** 该英雄在本模式的综合评级（响应里的 data.tier）；没有时为 null */
  championTier: number | null;
  /** 抓取时间戳（毫秒） */
  fetchedAt: number;
  /** 是否来自本地缓存 */
  fromCache: boolean;
}

/** 设置页用的视图：当前设置 + Blitz 渲染器状态（2026-12-29 覆盖层窗口移除后，
 * 不再往窗口推完整状态，设置页只关心这三样） */
export interface RecommendSettingsView {
  enabled: boolean;
  source: RecommendSource;
  /** Blitz DLL 渲染器状态 */
  blitz: BlitzRendererStatus;
}

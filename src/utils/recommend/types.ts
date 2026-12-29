/**
 * 推荐覆盖层渲染层类型（与 electron/recommend/types.ts 保持同步）。
 */

/** 数据源设置：auto = 官方优先、无则回退 Blitz；official / blitz 强制只用一个 */
export type RecommendSource = 'auto' | 'official' | 'blitz';
/** 实际生效的数据源 */
export type ResolvedSource = 'official' | 'blitz';
export type TierGrade = 'S' | 'A' | 'B' | 'C' | 'D';

/** 渲染器设置：auto = 优先 Blitz DLL（游戏内）、失败回退自己的覆盖层窗口 */
export type RecommendRenderer = 'auto' | 'blitz' | 'overlay';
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
  /** 该英雄在本模式的综合评级；没有时为 null */
  championTier: number | null;
  /** 抓取时间戳（毫秒） */
  fetchedAt: number;
  /** 是否来自本地缓存 */
  fromCache: boolean;
}

/** 主进程推来的状态 */
export interface RecommendOverlayState {
  enabled: boolean;
  source: RecommendSource;
  /** 渲染器：auto / blitz / overlay */
  renderer: RecommendRenderer;
  /** Blitz DLL 渲染器状态 */
  blitz: BlitzRendererStatus;
  /** 当前是否在海克斯大乱斗对局里（queueId 2400/3270） */
  inKiwiGame: boolean;
  queueId: number | null;
  championId: number | null;
  recommend: ChampionRecommend | null;
  loading: boolean;
  error: string | null;
  visible: boolean;
}
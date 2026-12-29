/**
 * KIWI（海克斯大乱斗）海克斯评级 payload 构造。
 *
 * 对应 blitz-app 覆盖层路由的构造代码（blitz-desktop 3.0.41 的
 * chunks_DPHY0-Jf2.js，LOL_SET_ARENA_AUGMENTS_DATA 事件）：
 * 每个海克斯同时写三个键 —— 图标基础名、iconLargeHash、displayName，值都是
 * { tier, pick_rate }。DLL 从游戏 UI 状态树读当前弹出的海克斯（图标资源/名字文本），
 * 用任意一种键都能对上，所以三种键一起写（与语言无关的哈希兜底）。
 *
 * KIWI 分支与标准 ARAM 分支的差别（Blitz 原样）：
 *  - 只读 tier，pick_rate 固定 0（KIWI 的统计表没有 pick_rate）；
 *  - 不带 items（装备评级只在标准 ARAM 分支发）；
 *  - 没有静态数据（iconLarge）的条目跳过。
 * 顶层另有 Logo（英雄原画的 base64 data URL），由 renderer 单独附加。
 */

/** 静态海克斯条目（utils.iesdev.com mayham augments 表的一项） */
export interface StaticAugmentEntry {
  iconLarge?: string;
  iconLargeHash?: string;
  displayName?: string;
}

/** 图标文件名 → 基础名。Blitz 的正则：去掉 Icon_Stat_ 前缀与 .tex/.dds/.png 扩展 */
const ICON_BASE_RE = /(?:Icon_Stat_)?(\w+)(?=\.(tex|dds|png)$)/;

export const iconBaseName = (iconLarge: string): string | null => {
  const match = iconLarge.match(ICON_BASE_RE);
  return match ? match[1] : null;
};

/** 发往 DLL 的 payload：键 → { tier, pick_rate }（Logo 键另为字符串） */
export type AugmentsPayload = Record<string, { tier: number; pick_rate: number }>;

/**
 * @param championStats  augmentID(字符串) → { tier, pick_rate? }（一期评级表转出来的）
 * @param staticAugments augmentID(字符串) → 静态条目（图标/哈希/名字）
 */
export const buildKiwiAugmentsPayload = (
  championStats: Record<string, { tier?: unknown; pick_rate?: unknown } | undefined | null>,
  staticAugments: Record<string, StaticAugmentEntry | undefined | null>
): AugmentsPayload => {
  const payload: AugmentsPayload = {};
  if (!championStats) {
    return payload;
  }
  for (const id of Object.keys(championStats)) {
    const entry = championStats[id];
    if (!entry) {
      continue;
    }
    const tier = Number(entry.tier);
    if (!Number.isFinite(tier)) {
      continue;
    }
    const stat = staticAugments?.[id];
    // Blitz：没有 iconLarge 的条目跳过（连哈希/名字键都建不出来）
    if (!stat || !stat.iconLarge) {
      continue;
    }
    const keys: Array<string | null | undefined> = [
      iconBaseName(stat.iconLarge),
      stat.iconLargeHash,
      stat.displayName
    ];
    for (const key of keys) {
      if (key) {
        payload[key] = { tier, pick_rate: 0 };
      }
    }
  }
  return payload;
};
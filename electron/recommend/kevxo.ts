/**
 * 官方数据源：kevxo.com（海克斯图鉴）。
 *
 * 国服公开统计的镜像站（meta.json 自注 source: "Tencent 101"，数据来自腾讯 101
 * 数据站）。全部是 JSON 接口，不用解析 HTML：
 *
 *   1. GET /data/meta.json
 *      → { version: "tx-16.24-20261228-<hash>", statsDate: "2026-12-28",
 *          assetVersion: "16.24", patch: "26.24", ... }
 *      version 是数据版本指针（随每日更新变化）；assetVersion 是游戏补丁号，
 *      与静态海克斯表的目录名一致（utils.iesdev.com 的 mayham/16.24/…）。
 *      注意 meta 里的 patch（"26.24"）是 kevxo 自己的编号，与游戏补丁号对不上。
 *   2. GET /data/<version>/pages/champions/<id>.json
 *      → { champion: {...}, date: "20261228", augments: [ { id, name, key,
 *          rarity, stats: { rank, grade: "S"|"A"|"B"|"C"|"D", pickRate } } ],
 *          builds, items, ... }
 *
 * 评级字母映射与 Blitz 的 tier 图标一致：S→tier 1、A→2、B→3、C→4、D→5（grades.ts）。
 * augmentID 与 Blitz / 腾讯 static 表是同一套 ID 空间。
 * 装备：kevxo 的 builds 只有「胜率/选择率」组合，没有按 itemID 的评级表
 * （items 留空；DLL 的 KIWI 分支只用海克斯评级，不影响游戏内显示）。
 */
import { tierToGrade } from './grades';
import type { TierEntry } from './types';

/** kevxo 站点基地址 */
export const KEVXO_BASE = 'https://kevxo.com';

/** 元数据接口（数据版本指针 + 统计日期 + 补丁号） */
export const KEVXO_META_URL = `${KEVXO_BASE}/data/meta.json`;

/** 某英雄的数据 JSON 地址；version 取自 meta.json 的 version 字段 */
export const kevxoDataUrl = (version: string, championId: number): string =>
  `${KEVXO_BASE}/data/${encodeURIComponent(version)}/pages/champions/${encodeURIComponent(championId)}.json`;

/** 评级字母 → tier（与 Blitz 的 tier 图标一致；范围外没有） */
const GRADE_TO_TIER: Readonly<Record<string, number>> = {
  S: 1,
  A: 2,
  B: 3,
  C: 4,
  D: 5
};

export interface KevxoMeta {
  /** 数据版本指针（拼数据 URL 用），如 "tx-16.24-20261228-e0444854f5" */
  version: string;
  /** 统计日期，如 "2026-12-28"；缺失为空串 */
  statsDate: string;
  /** 游戏补丁号，如 "16.24"（与静态海克斯表目录名一致）；缺失为空串 */
  assetVersion: string;
}

/** 解析 meta.json；version 缺失/非法返回 null */
export const parseKevxoMeta = (json: unknown): KevxoMeta | null => {
  if (!json || typeof json !== 'object') {
    return null;
  }
  const version = `${(json as any).version ?? ''}`.trim();
  if (!version) {
    return null;
  }
  return {
    version,
    statsDate: `${(json as any).statsDate ?? ''}`.trim(),
    assetVersion: `${(json as any).assetVersion ?? ''}`.trim()
  };
};

/** 解析英雄数据 JSON 里的 augments 数组；没有可识别的条目返回 null */
export const parseKevxoChampionJson = (json: unknown): Record<number, TierEntry> | null => {
  const list = (json as any)?.augments;
  if (!Array.isArray(list)) {
    return null;
  }
  const augments: Record<number, TierEntry> = {};
  for (const entry of list) {
    const id = Number(entry?.id);
    const grade = `${entry?.stats?.grade ?? ''}`.trim().toUpperCase();
    if (!Number.isFinite(id) || !GRADE_TO_TIER[grade]) {
      continue; // 非法条目跳过
    }
    if (augments[id]) {
      continue; // 同一 ID 重复出现时保留第一条
    }
    const tier = GRADE_TO_TIER[grade];
    augments[id] = { tier, grade: tierToGrade(tier) };
  }
  if (Object.keys(augments).length === 0) {
    return null;
  }
  return augments;
};
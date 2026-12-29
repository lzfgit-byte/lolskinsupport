/**
 * 官方数据源：kevxo.com（海克斯图鉴）。
 *
 * 国服公开统计的镜像站（页脚自注：数据来源腾讯 101 数据站），英雄页服务端渲染，
 * 数据全部内嵌在 HTML 里（无 JSON 接口）。英雄页 `/champions/<id>/` 的「全部海克斯」
 * 表（`<table class="data-table augment-table">`）每行一个海克斯：
 *
 *   <td><span class="grade grade-S">S</span></td>          评级字母（S/A/B/C/D）
 *   <td><a class="augment-name" href="/augments/<augmentID>/?champion=<id>">  海克斯
 *   <td class="description">…</td>                         效果描述
 *   <td class="muted">15.79%</td>                          选择率
 *
 * 评级映射与 Blitz 的 tier 图标一致：S→tier 1、A→2、B→3、C→4、D→5（grades.ts）。
 * augmentID 与 Blitz / 腾讯 static 表是同一套 ID 空间（页面链接里的 ID 即如此）。
 *
 * 注意：页面上的「版本 26.24」是 kevxo 自己的版本编号，与静态海克斯表的目录名
 * （utils.iesdev.com 的 mayham/16.24/…，26.24 实测 404）对不上，所以 sources.ts
 * 转出来的 ChampionRecommend.patch 留空，让渲染器从游戏进程版本推导。
 */
import { tierToGrade } from './grades';
import type { TierEntry } from './types';

/** kevxo 站点基地址 */
export const KEVXO_BASE = 'https://kevxo.com';

/** 某英雄的页面地址 */
export const kevxoChampionUrl = (championId: number): string =>
  `${KEVXO_BASE}/champions/${encodeURIComponent(championId)}/`;

/** 评级字母 → tier（与 Blitz 的 tier 图标一致；范围外没有） */
const GRADE_TO_TIER: Readonly<Record<string, number>> = {
  S: 1,
  A: 2,
  B: 3,
  C: 4,
  D: 5
};

export interface KevxoChampionData {
  /** augmentID → 评级（已按 S=1…D=5 映射） */
  augments: Record<number, TierEntry>;
  /** 数据日期（页脚「国服公开统计 · YYYY-MM-DD」）；解析不到为空串 */
  dt: string;
}

/**
 * 解析英雄页 HTML 里的「全部海克斯」表。纯函数，单测直接喂夹具。
 * 找不到表 / 表里没有可识别的行 → null（让上层回退 Blitz）。
 */
export const parseKevxoChampionHtml = (html: string): KevxoChampionData | null => {
  const tableStart = html.indexOf('augment-table');
  if (tableStart < 0) {
    return null;
  }
  const tableEnd = html.indexOf('</table>', tableStart);
  const area = html.slice(tableStart, tableEnd > 0 ? tableEnd : html.length);

  const augments: Record<number, TierEntry> = {};
  const rowRe = /<tr>([\s\S]*?)<\/tr>/g;
  let match: RegExpExecArray | null;
  while ((match = rowRe.exec(area)) !== null) {
    const row = match[1];
    const grade = row.match(/class="grade grade-([SABCD])"/)?.[1];
    const id = Number(row.match(/href="\/augments\/(\d+)/)?.[1]);
    if (!grade || !Number.isFinite(id)) {
      continue;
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
  const dt = html.match(/国服公开统计 · (\d{4}-\d{2}-\d{2})/)?.[1] ?? '';
  return { augments, dt };
};
/**
 * 海克斯大乱斗的队列识别与评级映射。
 *
 * 海克斯大乱斗内部代号 KIWI（Blitz 叫 ARAM Mayhem）：
 *   queueId 2400（以及 3270 变体队列）、gameMode=KIWI、地图 12（嚎哭深渊）。
 * 评级映射与 Blitz 的 tier 图标（tier-s/a/b/c/d.svg）一致：
 *   tier 1=S、2=A、3=B、4=C、5=D；范围外为 null（不显示）。
 */
import type { TierGrade } from './types';

/** 海克斯大乱斗的队列 ID */
export const KIWI_QUEUE_IDS: readonly number[] = [2400, 3270];

/** 是否海克斯大乱斗队列（容忍字符串形式的 queueId） */
export const isKiwiQueue = (queueId: unknown): boolean =>
  KIWI_QUEUE_IDS.includes(Number(queueId));

const TIER_GRADES: Readonly<Record<number, TierGrade>> = {
  1: 'S',
  2: 'A',
  3: 'B',
  4: 'C',
  5: 'D'
};

/** tier（1-5）→ 评级字母；范围外返回 null */
export const tierToGrade = (tier: number): TierGrade | null => TIER_GRADES[tier] ?? null;

/** 评级排序（S 最前） */
export const GRADE_ORDER: readonly TierGrade[] = ['S', 'A', 'B', 'C', 'D'];

/** 评级排序值：数字越小越靠前；null 排最后 */
export const gradeSortValue = (grade: TierGrade | null): number => {
  const index = grade ? GRADE_ORDER.indexOf(grade) : -1;
  return index < 0 ? GRADE_ORDER.length : index;
};
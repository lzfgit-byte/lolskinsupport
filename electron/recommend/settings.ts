/**
 * 海克斯大乱斗游戏内推荐的设置（config.json）。
 *
 * 读写统一走 json-config（容忍 BOM、坏文件先备份、原子写），和 injection-backend
 * 同一套做法；配置里缺键、或值不合法时回退默认，老配置无需迁移。
 *
 * 2026-12-29 起移除了我们自己的覆盖层窗口（用户拍板）：RECOMMEND_RENDERER
 * （渲染器选择）与 RECOMMEND_OVERLAY_POS（窗口位置）不再使用，读取侧直接忽略。
 */
import {
  RECOMMEND_ENABLED,
  RECOMMEND_SOURCE,
  configPath,
  defaultRecommendEnabled,
  defaultRecommendSource,
  type RecommendSourceSetting
} from '../const';
import { patchJsonConfig, readJsonConfig } from '../utils/json-config';

const SOURCES: readonly string[] = ['auto', 'official', 'blitz'];

/** 游戏内推荐是否启用；默认启用 */
export const getRecommendEnabled = (): boolean => {
  const value = readJsonConfig(configPath)[RECOMMEND_ENABLED];
  return typeof value === 'boolean' ? value : defaultRecommendEnabled;
};

/** 写入启用开关；返回真正存下的值 */
export const setRecommendEnabled = (enabled: boolean): boolean => {
  const next = !!enabled;
  patchJsonConfig(configPath, { [RECOMMEND_ENABLED]: next });
  return next;
};

/** 数据源；非法/缺失一律回退默认 auto */
export const getRecommendSource = (): RecommendSourceSetting => {
  const raw = `${readJsonConfig(configPath)[RECOMMEND_SOURCE] ?? ''}`.trim();
  return (SOURCES as readonly string[]).includes(raw) ? (raw as RecommendSourceSetting) : defaultRecommendSource;
};

/** 写入数据源；值不合法时落回默认。返回真正存下的值 */
export const setRecommendSource = (value: string): RecommendSourceSetting => {
  const text = `${value ?? ''}`.trim();
  const next: RecommendSourceSetting = (SOURCES as readonly string[]).includes(text)
    ? (text as RecommendSourceSetting)
    : defaultRecommendSource;
  patchJsonConfig(configPath, { [RECOMMEND_SOURCE]: next });
  return next;
};
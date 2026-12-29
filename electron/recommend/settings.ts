/**
 * 推荐功能的设置（config.json）。
 *
 * 读写统一走 json-config（容忍 BOM、坏文件先备份、原子写），和 injection-backend
 * 同一套做法；配置里缺键、或值不合法时回退默认，老配置无需迁移。
 */
import {
  RECOMMEND_ENABLED,
  RECOMMEND_OVERLAY_POS,
  RECOMMEND_RENDERER,
  RECOMMEND_SOURCE,
  configPath,
  defaultRecommendEnabled,
  defaultRecommendRenderer,
  defaultRecommendSource,
  type RecommendRendererSetting,
  type RecommendSourceSetting
} from '../const';
import { patchJsonConfig, readJsonConfig } from '../utils/json-config';

const SOURCES: readonly string[] = ['auto', 'official', 'blitz'];
const RENDERERS: readonly string[] = ['auto', 'blitz', 'overlay'];

/** 推荐覆盖层是否启用；默认启用 */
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

/** 渲染器；非法/缺失一律回退默认 auto */
export const getRecommendRenderer = (): RecommendRendererSetting => {
  const raw = `${readJsonConfig(configPath)[RECOMMEND_RENDERER] ?? ''}`.trim();
  return (RENDERERS as readonly string[]).includes(raw) ? (raw as RecommendRendererSetting) : defaultRecommendRenderer;
};

/** 写入渲染器；值不合法时落回默认。返回真正存下的值 */
export const setRecommendRenderer = (value: string): RecommendRendererSetting => {
  const text = `${value ?? ''}`.trim();
  const next: RecommendRendererSetting = (RENDERERS as readonly string[]).includes(text)
    ? (text as RecommendRendererSetting)
    : defaultRecommendRenderer;
  patchJsonConfig(configPath, { [RECOMMEND_RENDERER]: next });
  return next;
};

export interface OverlayPosition {
  x: number;
  y: number;
}

/** 覆盖层窗口位置；没有或非法时返回 null */
export const getOverlayPosition = (): OverlayPosition | null => {
  const value = readJsonConfig(configPath)[RECOMMEND_OVERLAY_POS];
  if (value && typeof value === 'object') {
    const x = Number((value as Record<string, unknown>).x);
    const y = Number((value as Record<string, unknown>).y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { x, y };
    }
  }
  return null;
};

/** 记住覆盖层窗口位置（拖动后调用） */
export const saveOverlayPosition = (position: OverlayPosition): void => {
  patchJsonConfig(configPath, { [RECOMMEND_OVERLAY_POS]: position });
};

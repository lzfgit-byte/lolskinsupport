/**
 * KIWI 静态海克斯数据（对应 blitz-app 的 getAramMayhemAugments）：
 *   https://utils.iesdev.com/static/json/lol/mayham/<patch>/augments_<locale 小写>
 * 每个 patch/语言一份，约 244 条：{ id, name, displayName, iconLarge, iconLargeHash,
 * rarity, enabled, description, tooltip, ... }。键是 augmentID（与评级表同一套 ID）。
 *
 * 用途：把一期的评级表（augmentID → tier）翻译成 DLL 能匹配的键
 * （图标基础名 / iconLargeHash / displayName，见 payload.ts）。
 *
 * 语言：DLL 读的是游戏客户端语言的海克斯名字文本，所以要按客户端语言取文件；
 * 该语言文件不存在（404）时回退 en_us（哈希键与语言无关，仍能匹配）。
 * 缓存 7 天（Blitz 同样按周缓存），抓取失败回退过期缓存。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { defaultRecommendCacheDir } from '../store';
import type { StaticAugmentEntry } from './payload';

export const STATIC_AUGMENTS_BASE = 'https://utils.iesdev.com/static/json/lol/mayham';
/** 回退语言（实测 en_us / zh_cn / en_gb 都存在） */
export const FALLBACK_LOCALE = 'en_us';
/** 缓存有效期：7 天（与 Blitz 的静态数据缓存一致） */
export const STATIC_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const staticAugmentsUrl = (patch: string, locale: string): string =>
  `${STATIC_AUGMENTS_BASE}/${encodeURIComponent(patch)}/augments_${`${locale}`.toLowerCase()}`;

export const staticAugmentsCachePath = (dir: string, patch: string, locale: string): string =>
  path.join(dir, `mayham-augments-${patch}-${`${locale}`.toLowerCase()}.json`);

interface CachedFile<T> {
  cachedAt: number;
  payload: T;
}

export interface StaticAugmentsDeps {
  /** 可注入的 fetch（单测用） */
  fetchImpl?: (input: string, init?: Record<string, unknown>) => Promise<{
    ok: boolean;
    status: number;
    json(): Promise<any>;
  }>;
  /** 可注入的时钟（单测用） */
  now?: () => number;
  /** 缓存目录；默认 %TEMP%\lol-skin-cache\recommend\blitz */
  cacheDir?: string;
  /** 缓存有效期（毫秒），默认 7 天 */
  maxAgeMs?: number;
}

const globalFetch = (input: string, init?: Record<string, unknown>): Promise<any> =>
  globalThis.fetch(input, init as RequestInit);

/**
 * 取某 patch/语言的静态海克斯表。
 * 先试请求的语言，404 再试 en_us；全部失败时回退过期缓存；都没有则返回 null。
 */
export const fetchStaticAugments = async (
  patch: string,
  locale: string,
  deps: StaticAugmentsDeps = {}
): Promise<Record<string, StaticAugmentEntry> | null> => {
  const fetchImpl = deps.fetchImpl ?? globalFetch;
  const now = deps.now ?? (() => Date.now());
  const dir = deps.cacheDir ?? path.join(defaultRecommendCacheDir(), 'blitz');
  const maxAgeMs = deps.maxAgeMs ?? STATIC_CACHE_MAX_AGE_MS;

  const locales = [`${locale}`.toLowerCase()];
  if (locales[0] !== FALLBACK_LOCALE) {
    locales.push(FALLBACK_LOCALE);
  }

  for (const item of locales) {
    const cacheFile = staticAugmentsCachePath(dir, patch, item);
    // 1. 缓存优先（有效期内不再抓网）
    try {
      const parsed = JSON.parse(await fs.readFile(cacheFile, 'utf-8')) as CachedFile<
        Record<string, StaticAugmentEntry>
      >;
      if (parsed && typeof parsed.cachedAt === 'number' && now() - parsed.cachedAt <= maxAgeMs) {
        return parsed.payload ?? null;
      }
    } catch {
      // 无缓存或损坏，继续抓
    }
    // 2. 抓网
    try {
      const response = await fetchImpl(staticAugmentsUrl(patch, item), {
        headers: { 'User-Agent': 'lolskinsupport' }
      });
      if (response.ok) {
        const data = (await response.json()) as Record<string, StaticAugmentEntry>;
        await fs.mkdir(dir, { recursive: true }).catch(() => {});
        const temp = `${cacheFile}.tmp`;
        await fs.writeFile(temp, JSON.stringify({ cachedAt: now(), payload: data }), 'utf-8');
        await fs.rename(temp, cacheFile).catch(() => {});
        return data;
      }
      // 404 → 试下一个语言；其它状态码同样换语言再试
    } catch {
      // 网络失败 → 试下一个语言
    }
  }

  // 3. 全部失败：回退任意一个语言的过期缓存
  for (const item of locales) {
    try {
      const parsed = JSON.parse(
        await fs.readFile(staticAugmentsCachePath(dir, patch, item), 'utf-8')
      ) as CachedFile<Record<string, StaticAugmentEntry>>;
      if (parsed?.payload) {
        return parsed.payload;
      }
    } catch {
      // 没有缓存
    }
  }
  return null;
};
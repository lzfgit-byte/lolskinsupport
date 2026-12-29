/**
 * Blitz 覆盖层 offsets 下载（对应 blitz-asar 的 gameHandlers/lol/overlayOffsets.js
 * + constants.js 的 LOL_OFFSETS）。
 *
 * 版本表：https://blitz-native.blitz.gg/stage/prod/version.json，分 global / china
 * 两张表，每条 { file, last_modified }。实测（2026-12-28）china 表是空的、global 有
 * 17 个版本 —— 所以按游戏版本号查表：先查 china（国服客户端），没有再回退 global。
 * Blitz 原版按用户区域选服务器，我们按「版本在哪张表里」选，对两种客户端都成立。
 *
 * 缓存：%TEMP%\lol-skin-cache\recommend\blitz\（纯派生物，不碰用户数据目录）。
 * 版本表缓存 1 小时；offsets 文件按版本号缓存（版本不可变，长期有效），
 * 抓取失败时回退已缓存的文件。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { defaultRecommendCacheDir } from '../store';

export const OFFSETS_BASE_URL = 'https://blitz-native.blitz.gg/stage/prod/';
export const OFFSETS_VERSION_URL = 'version.json';

export interface OffsetsEntry {
  file: string;
  last_modified: number;
}

export interface OffsetsVersionTable {
  global?: Record<string, OffsetsEntry>;
  china?: Record<string, OffsetsEntry>;
}

/** 按游戏版本挑 offsets 文件：china 优先（国服），没有则 global */
export const pickOffsetsEntry = (
  table: OffsetsVersionTable | null | undefined,
  version: string
): { server: 'china' | 'global'; entry: OffsetsEntry } | null => {
  if (!table || !version) {
    return null;
  }
  for (const server of ['china', 'global'] as const) {
    const entry = table[server]?.[version];
    if (entry && typeof entry.file === 'string' && entry.file) {
      return { server, entry };
    }
  }
  return null;
};

export const blitzCacheDir = (): string => path.join(defaultRecommendCacheDir(), 'blitz');

interface CachedFile<T> {
  cachedAt: number;
  payload: T;
}

const readCacheFile = async <T>(file: string, maxAgeMs: number, now: number): Promise<T | null> => {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf-8')) as CachedFile<T>;
    if (!parsed || typeof parsed.cachedAt !== 'number' || parsed.payload === undefined) {
      return null;
    }
    if (Number.isFinite(maxAgeMs) && now - parsed.cachedAt > maxAgeMs) {
      return null;
    }
    return parsed.payload;
  } catch {
    return null;
  }
};

const writeCacheFile = async <T>(file: string, payload: T): Promise<void> => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  const wrapped: CachedFile<T> = { cachedAt: Date.now(), payload };
  await fs.writeFile(temp, JSON.stringify(wrapped), 'utf-8');
  await fs.rename(temp, file);
};

export interface OffsetsDeps {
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
  /** 版本表缓存有效期（毫秒），默认 1 小时 */
  versionTableMaxAgeMs?: number;
}

const globalFetch = (input: string, init?: Record<string, unknown>): Promise<any> =>
  globalThis.fetch(input, init as RequestInit);

/**
 * 取某游戏版本的 offsets（hash → hash 映射对象）。
 * 没有对应版本的表、或抓取失败且无缓存时返回 null（上层回退自己的覆盖层）。
 */
export const fetchOffsetsForVersion = async (
  version: string,
  deps: OffsetsDeps = {}
): Promise<Record<string, unknown> | null> => {
  const fetchImpl = deps.fetchImpl ?? globalFetch;
  const now = deps.now ?? (() => Date.now());
  const dir = deps.cacheDir ?? blitzCacheDir();
  const tableMaxAge = deps.versionTableMaxAgeMs ?? 60 * 60 * 1000;

  // 1. 版本表：缓存优先，过期/缺失才抓网
  let table = await readCacheFile<OffsetsVersionTable>(path.join(dir, 'version.json'), tableMaxAge, now());
  if (!table) {
    try {
      const response = await fetchImpl(OFFSETS_BASE_URL + OFFSETS_VERSION_URL, {
        headers: { 'User-Agent': 'lolskinsupport' }
      });
      if (response.ok) {
        table = (await response.json()) as OffsetsVersionTable;
        await writeCacheFile(path.join(dir, 'version.json'), table).catch(() => {});
      }
    } catch {
      // 抓不到版本表：继续用下面的缓存兜底（table 仍为 null）
    }
  }

  const picked = pickOffsetsEntry(table, version);
  if (!picked) {
    return null;
  }

  // 2. offsets 文件：按版本号缓存，长期有效；抓取失败回退缓存
  const filePath = path.join(dir, `offsets-${version}.json`);
  try {
    const response = await fetchImpl(OFFSETS_BASE_URL + picked.entry.file, {
      headers: { 'User-Agent': 'lolskinsupport' }
    });
    if (response.ok) {
      const offsets = (await response.json()) as Record<string, unknown>;
      await writeCacheFile(filePath, offsets).catch(() => {});
      return offsets;
    }
  } catch {
    // 落到下面的缓存兜底
  }
  return readCacheFile<Record<string, unknown>>(filePath, Number.POSITIVE_INFINITY, now());
};
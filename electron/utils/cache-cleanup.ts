/**
 * 「清理缓存」的纯函数实现：统计 → 删除。
 *
 * 缓存根 `%TEMP%\lol-skin-cache`（`LOL_SKIN_CACHE_DIR` 可覆盖），里面全是纯派生物：
 *  - 根目录散文件：皮肤 WAD 索引解压结果（wad-*.json / skinbins-*.txt）；
 *  - recommend/：海克斯评级表、静态表、offsets、Blitz DLL 诊断日志；
 *  - wadalign/：wadalign 注入/还原诊断日志。
 * 清完下次用到会自动重抓/重解压，不碰用户数据目录（%LOCALAPPDATA%\lol-skin-ll
 * 里的配置与补丁记录不在这里）。主进程只负责弹确认框（`electron/export/index.ts`
 * 的 `clearSkinCache`），真正动文件的部分放在这里，方便测试跑在临时目录里
 * （`npm run cache:test`）。
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** 缓存根目录（与 wad-index / recommend store 同一套约定） */
export const cacheRootDir = (): string =>
  process.env.LOL_SKIN_CACHE_DIR || path.join(os.tmpdir(), 'lol-skin-cache');

/** 根目录下的散文件归到哪一组（它们没有自己的目录名） */
const LOOSE_SECTION = '(根目录散文件)';

export interface CacheSection {
  /** 顶层条目名；散文件组用固定名 */
  name: string;
  files: number;
  bytes: number;
}

export interface CacheInfo {
  dir: string;
  exists: boolean;
  files: number;
  bytes: number;
  /** 按顶层条目分组（目录一组、散文件一组）；目录不存在时为空 */
  sections: CacheSection[];
}

export interface ClearCacheResult {
  ok: boolean;
  /** 是否真的删掉了内容（目录本来就不存在时也是 false） */
  removed: boolean;
  files: number;
  bytes: number;
  error?: string;
}

/**
 * 清理前的预览：目录在不在、多少文件 / 多大、按顶层条目分组。不写任何东西，
 * 确认框用它展示影响范围。单个文件 stat 失败就跳过，不中断统计。
 */
export const inspectCache = async (dir: string): Promise<CacheInfo> => {
  const base: CacheInfo = { dir, exists: false, files: 0, bytes: 0, sections: [] };
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return base;
  }
  base.exists = true;
  const sections = new Map<string, CacheSection>();
  const sectionOf = (name: string): CacheSection => {
    let found = sections.get(name);
    if (!found) {
      found = { name, files: 0, bytes: 0 };
      sections.set(name, found);
    }
    return found;
  };
  const loose = sectionOf(LOOSE_SECTION);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const section = sectionOf(entry.name);
      const stack: string[] = [full];
      while (stack.length > 0) {
        const current = stack.pop() as string;
        let children;
        try {
          children = await fsp.readdir(current, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const child of children) {
          const childFull = path.join(current, child.name);
          if (child.isDirectory()) {
            stack.push(childFull);
            continue;
          }
          section.files += 1;
          try {
            section.bytes += (await fsp.stat(childFull)).size;
          } catch {
            // 统计不到大小不影响删除
          }
        }
      }
      continue;
    }
    // 顶层散文件（符号链接也按 1 个文件计）
    loose.files += 1;
    try {
      loose.bytes += (await fsp.stat(full)).size;
    } catch {
      // 同上
    }
  }
  let files = 0;
  let bytes = 0;
  sections.forEach((section) => {
    files += section.files;
    bytes += section.bytes;
  });
  base.files = files;
  base.bytes = bytes;
  base.sections = Array.from(sections.values());
  return base;
};

/**
 * 删除缓存根目录下的全部内容（根目录本身留着，代码写缓存时会 mkdir）。
 * 逐条删是为了报错能带上具体条目；Windows 上被杀软/索引短暂占用靠重试兜底。
 */
export const clearCache = async (dir: string): Promise<ClearCacheResult> => {
  const info = await inspectCache(dir);
  if (!info.exists) {
    return { ok: true, removed: false, files: 0, bytes: 0 };
  }
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      await fsp.rm(path.join(dir, entry.name), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    }
  } catch (error) {
    return {
      ...info,
      ok: false,
      removed: false,
      error: `删除失败：${(error as Error).message}（可能有程序正在使用里面的文件）`,
    };
  }
  return { ok: true, removed: true, files: info.files, bytes: info.bytes };
};
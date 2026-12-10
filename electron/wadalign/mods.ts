/**
 * 通用 mod 的摆放规则：把包里的文件按路径哈希放进游戏对应的槽，放不下的借
 * Global.wad.client 的闲置槽（`host_slots.json`），并把 BIN 里指向它的路径/哈希
 * 改指到新位置；BIN 太大就切成几份借多个槽、用一个 stub 链接。
 *
 * 对应 Rose 1.6.0 `injection/wadalign/mods.py`（提交 a9b755cd）。
 *
 * 与皮肤规则（`build.ts` 的 `_place`）的分工：
 *  - 皮肤规则把包当成「skin0.bin + 少量替换文件」，网格必须能塞回它自己那一格；
 *  - 本模块是「通用 mod」规则：包里的每个文件各自找位置（自己的槽 → 借来的槽），
 *    名字/哈希被改指，因此自带网格/贴图/新路径的包也能放下。
 * `PatchBuilder` 只在皮肤规则失败时通过注入的 `ModsAdapter` 调到这里。
 *
 * 已移植（逐条对应 mods.py）：
 *   ModFile(163)、_layer_order(169)、read_mod_files(215)、package_wads(297)、
 *   zf_meta(314)、path_strings(327)、wanted_hashes(364)、hash_offsets(372)、
 *   prop_strings(419)、tex_as_dds(424，委托 `textures.ts`)、raw_slot_takes(484)、
 *   _same_empty_bank(490)、_bank_kind(503)、_fills_its_slot(511)、_as_dds(517)、
 *   _reach(526)、pad_payload(557)、_starts_with(574)、bin_index(617)、
 *   _font_strings(654)、other_language_fonts(671)、font_hosts(703)、HostPool(754)、
 *   _is_sound_pack(840)、_host_order(846)、DeferredMisfit(857)、ModPlacer(862) 全部方法。
 *
 * 未移植（及影响）：
 *  - `.modpkg`（is_modpkg / _read_modpkg_files，181-200）：`read_mod_files` 遇到
 *    `.modpkg` 直接抛 FitError，说明不支持（本项目的包都是 zip）。
 *  - `package_maps`(307)：只被 plans/选择界面用，本项目没人调。
 *  - `apply_gamedata`(1388) 的 YAML 编辑（gamedata.py）：只检测声明并记警告，
 *    YAML 编辑不应用、文件原样返回（用户 2026-12-10 要求不再整包拒绝）。
 *  - `_borrowed_from_game`(1184) 依赖 objindex 的 GameIndex（本项目没移植）：
 *    改为直接扫「其它英雄」的 WAD（`finalDir` 下 champions 文件夹里的），按路径
 *    顺序找第一个有该路径哈希的 WAD（`find_files` 的语义）。
 *  - plans（放置缓存）、GameIndex/GameReader、`.ptch` 覆盖文件：不影响放置决策。
 */

// 打包时全局 Buffer 可能被别的依赖换成 polyfill（feross/buffer），和 zlib/adm-zip 的原生
// Buffer 混用会在 .equals() 处抛「Argument must be a Buffer」：这里固定用 Node 原生的。
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import AdmZip from 'adm-zip';
import hostSlotsJson from './host_slots.json';
import {
  buildLog,
  FitError,
  MAP_EVENTS_DONORS,
  padBnkExact,
  padPropExact,
  readSlotBytes,
  slotKey,
  splitProp,
  wkey,
  type Chunk,
  type MapBin,
  type ModsAdapter,
  type PatchBuilder,
  type Placement,
} from './build';
import {
  decompress,
  holdsPatch,
  makeFrame,
  pathHash,
  readHeadAndToc,
  wadTocData,
  type Toc,
  type TocEntry,
} from './wad';
import { prefixBudget } from './xxh3-align';
import { PropBin, PropError } from './propbin';
import {
  CONTAINERS,
  decodeObject,
  encodeObject,
  FILE,
  fnv1a,
  MAP,
  OPTION,
  rewritePaths,
  STRING,
  STRUCTS,
  type Field,
  type Value,
} from './bintree';
import { xxh3_128Hex } from './xxh3';
import {
  bgraTexAsDxt5,
  TEX_BGRA8,
  TEX_DXT5,
  TEX_HEADER,
  texAsDds,
  texInfo,
} from './textures';

export { texAsDds };

// ==================== 常量（mods.py:98-159） ====================

/** 可借槽的清单（Global.wad.client 的 TFT / Little Legends 资产） */
export const HOST_SLOTS: readonly string[] = Object.freeze(
  ((hostSlotsJson as { slots?: string[] }).slots ?? []).slice()
);

/** `<base>.<locale>.wad.client`：语言 WAD（mods.py:99） */
const LOCALE = /^(.+)\.([a-z]{2}_[a-z]{2})\.wad\.client$/i;
/** 一张地图自己的 WAD（Map11.wad.client、Map11.fr_FR.wad.client）：只在那张图加载 */
const MAP_WAD = /^map(\d+)\./i;
/** 比这还大的 BIN 不扫它指名的路径（mods.py:103） */
const MAX_SCANNED_BIN = 16 * 1024 * 1024;
/** 这么大的文件在自己的槽里只试快速压缩级别（mods.py:106） */
const FAST_ONLY_ABOVE = 256 * 1024;
/** BIN 里的「像路径的字符串」（prop_strings 也是这样读的，mods.py:111-112） */
const PATHLIKE = /[A-Za-z0-9_/. -]{4,512}\.[A-Za-z0-9]{2,8}/g;
const PATHLIKE_WHOLE = /^[A-Za-z0-9_/. -]{1,512}\.[A-Za-z0-9]{2,8}$/;

/** mods.py:115 `_target_hash`：重定向指向的哈希（`#<16 位十六进制>.<ext>` 也行） */
export const targetHash = (target: string): bigint =>
  target.startsWith('#') ? BigInt(`0x${target.slice(1, 17)}`) : pathHash(target);

/** 文件按开头字节的常用扩展名（BIN 只按哈希指名它时用，mods.py:151） */
const EXT_OF_MAGIC = new Map<string, string>([
  ['TEX\u0000', 'tex'],
  ['DDS ', 'dds'],
  ['r3d2', 'anm'],
  ['PROP', 'bin'],
  ['BKHD', 'bnk'],
  ['r3d3', 'anm'],
  ['[Obj', 'sco'],
]);

export const VFX_CLASS = fnv1a('VfxSystemDefinitionData');
/** 地图 BIN 不管托管什么都留在自己槽里的对象（游戏跟着链接前先读，mods.py:157） */
const KEEP_IN_PLACE = new Set<number>([fnv1a('MapSkin'), fnv1a('GameModeMapData')]);
/** 每张地图的主 BIN（data/maps/shipping/mapN/mapN.bin）：从不整个托管（mods.py:159） */
export const MAP_BINS: Set<bigint> = new Set(
  Array.from({ length: 100 }, (_, n) => pathHash(`data/maps/shipping/map${n}/map${n}.bin`))
);

const PROP_MAGIC = Buffer.from('PROP', 'latin1');
const BKHD_MAGIC = Buffer.from('BKHD', 'latin1');
const TEX_MAGIC = Buffer.from('TEX\u0000', 'latin1');

// ==================== 数据与读取（mods.py:162-320） ====================

/** 包里的一个文件（mods.py:162） */
export class ModFile {
  constructor(
    readonly wad: string,
    readonly ph: bigint,
    readonly data: Buffer
  ) {}

  /** 换字节内容，路径与 WAD 不变（mods.py:522 的 `ModFile(f.wad, f.ph, dds)`） */
  withData(data: Buffer): ModFile {
    return new ModFile(this.wad, this.ph, data);
  }
}

const isMagic = (data: Buffer, magic: Buffer): boolean =>
  data.length >= magic.length && data.subarray(0, magic.length).equals(magic);
const isProp = (data: Buffer): boolean => isMagic(data, PROP_MAGIC);

const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');
const sha1 = (data: Uint8Array): string => crypto.createHash('sha1').update(data).digest('hex');

/** 包的 META/info.json（没有就是 `{}`，mods.py:314） */
export function zfMeta(packagePath: string): Buffer {
  const zip = new AdmZip(packagePath);
  try {
    const entry = zip.getEntry('META/info.json');
    return entry ? entry.getData() : Buffer.from('{}', 'latin1');
  } catch {
    return Buffer.from('{}', 'latin1');
  }
}

/** 每一层生效的顺序：base 层先，然后按优先级、再按名字（mods.py:169） */
export function layerOrder(packagePath: string): Map<string, number> {
  let layers: Record<string, { Priority?: number } | null> = {};
  try {
    const info = JSON.parse(zfMeta(packagePath).toString('utf8').replace(/^\uFEFF/, '')) as {
      Layers?: Record<string, { Priority?: number } | null>;
    } | null;
    layers = (info?.Layers ?? {}) as Record<string, { Priority?: number } | null>;
  } catch {
    layers = {};
  }
  const ordered = Object.entries(layers).sort((a, b) => {
    const rankA = a[0].toLowerCase() === 'base' ? 0 : 1;
    const rankB = b[0].toLowerCase() === 'base' ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    const priA = a[1]?.Priority ?? 0;
    const priB = b[1]?.Priority ?? 0;
    if (priA !== priB) return priA - priB;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });
  const out = new Map<string, number>();
  ordered.forEach(([name], rank) => out.set(name.toLowerCase(), rank));
  return out;
}

/** 这个包是不是 `.modpkg`（mods.py:181） */
export const isModpkg = (packagePath: string): boolean => packagePath.toLowerCase().endsWith('.modpkg');

const HASH_NAME = /^[0-9a-f]{16}$/i;

/** 解压后的 WAD 文件夹里一个文件的路径哈希：游戏路径，或文件名本身就是哈希（mods.py:206） */
function folderFileHash(inner: string): bigint {
  const last = inner.includes('/') ? inner.slice(inner.lastIndexOf('/') + 1) : inner;
  const stem = last.includes('.') ? inner.slice(0, inner.lastIndexOf('.')) : inner;
  if (!inner.includes('/') && HASH_NAME.test(stem)) return BigInt(`0x${stem}`);
  return pathHash(inner);
}

/**
 * 一个 mod 每一层里的所有文件：base 层（WAD/ 下的，或根下的），然后其它层
 * （WAD_<layer>/）按层序；后一层的同名文件替换前一层的。WAD 是归档
 * （Name.wad.client）或同名文件夹（里面的文件按游戏路径或哈希命名）。
 * 对应 mods.py:215。
 */
export function readModFiles(packagePath: string, check: () => void = () => {}): ModFile[] {
  if (isModpkg(packagePath)) {
    throw new FitError(`${path.basename(packagePath)}: .modpkg packages are not supported (unzip it into .zip)`);
  }
  const rank = layerOrder(packagePath);
  /** 每层：[WAD 名, 归档字节] */
  const archives = new Map<string, Array<[string, Buffer]>>();
  /** 每层：{WAD 名: {路径哈希: 字节}}（解压后的文件夹） */
  const folders = new Map<string, Map<string, Map<bigint, Buffer>>>();
  const zip = new AdmZip(packagePath);
  for (const zi of zip.getEntries()) {
    check();
    const name = zi.entryName.replace(/\\/g, '/');
    if (name.endsWith('/')) continue;
    const parts = name.split('/');
    const at = parts.findIndex((part) => part.toLowerCase().endsWith('.wad.client'));
    if (at < 0 || at > 1) continue;
    const folder = at === 1 ? parts[0].toLowerCase() : 'wad';
    let layer: string;
    if (folder === 'wad') layer = 'base';
    else if (folder.startsWith('wad_')) layer = folder.slice(4);
    else continue; // 不是层的文件夹
    if (at === parts.length - 1) {
      const list = archives.get(layer) ?? [];
      list.push([parts[at], zip.readFile(zi.entryName) ?? Buffer.alloc(0)]);
      archives.set(layer, list);
    } else {
      const inner = parts.slice(at + 1).join('/');
      const perWad = folders.get(layer) ?? new Map<string, Map<bigint, Buffer>>();
      const entries = perWad.get(parts[at]) ?? new Map<bigint, Buffer>();
      entries.set(folderFileHash(inner), zip.readFile(zi.entryName) ?? Buffer.alloc(0));
      perWad.set(parts[at], entries);
      folders.set(layer, perWad);
    }
  }

  const rankOf = (layer: string): number => rank.get(layer) ?? (layer === 'base' ? 0 : rank.size + 1);
  const layers = new Set<string>([...archives.keys(), ...folders.keys()]);
  const order = [...layers].sort((a, b) => rankOf(a) - rankOf(b) || (a < b ? -1 : a > b ? 1 : 0));
  const files = new Map<string, ModFile>();
  for (const layer of order) {
    for (const [wadName, raw] of archives.get(layer) ?? []) {
      // 同一个文件常被存成多个路径（每种语言一份字体）：相同字节只解压一次
      const seen = new Map<string, Buffer>();
      for (const [ph, entry] of wadTocData(raw)) {
        const chunk = raw.subarray(entry.off, entry.off + entry.csz);
        let data: Buffer;
        if (entry.type === 3 || entry.type === 4) {
          // type 3：一个 zstd 帧；type 4：多个（大文件切成子块）
          const key = sha1(chunk);
          const hit = seen.get(key);
          if (hit !== undefined) data = hit;
          else {
            check();
            data = decompress(chunk);
            seen.set(key, data);
          }
        } else {
          data = Buffer.from(chunk);
        }
        files.set(`${wadName.toLowerCase()}|${ph}`, new ModFile(wadName, ph, data));
      }
    }
    for (const [wadName, entries] of folders.get(layer) ?? new Map<string, Map<bigint, Buffer>>()) {
      for (const [ph, data] of entries) {
        files.set(`${wadName.toLowerCase()}|${ph}`, new ModFile(wadName, ph, data));
      }
    }
  }
  return [...files.values()];
}

const packageWadsCache = new Map<string, Set<string>>();

/** 包的目录里有哪些 WAD（小写）；读不出来的包是空集（mods.py:297） */
export function packageWads(packagePath: string): Set<string> {
  let stamp: string;
  try {
    const st = fs.statSync(packagePath);
    stamp = `${path.resolve(packagePath)}|${st.size}|${Math.floor(st.mtimeMs * 1e6)}`;
  } catch {
    return new Set();
  }
  const hit = packageWadsCache.get(stamp);
  if (hit) return hit;
  const names = new Set<string>();
  try {
    if (isModpkg(packagePath)) throw new FitError('.modpkg is not supported');
    const zip = new AdmZip(packagePath);
    for (const zi of zip.getEntries()) {
      const parts = zi.entryName.replace(/\\/g, '/').split('/');
      const at = parts.findIndex((part) => part.toLowerCase().endsWith('.wad.client'));
      if (at >= 0 && at <= 1) names.add(parts[at].toLowerCase());
    }
  } catch {
    return new Set();
  }
  if (packageWadsCache.size > 512) packageWadsCache.clear();
  packageWadsCache.set(stamp, names);
  return names;
}

// ==================== BIN 的字符串与哈希（mods.py:323-421、526-554、613-646） ====================

const pathStringsCache = new WeakMap<Buffer, Array<[number, string]>>();

/**
 * PROP BIN 里每个「像路径的字符串」的 (偏移, 文本)：每个都在它的 u16 长度之后，
 * 靠这个把真正的字符串和只是看起来像文本的字节分开。对应 mods.py:327。
 * *check* 在读大 BIN 时被调用（构建被叫停时抛）。
 */
export function pathStrings(raw: Buffer, check: () => void = () => {}): Array<[number, string]> {
  const hit = pathStringsCache.get(raw);
  if (hit) return hit;
  const out: Array<[number, string]> = [];
  const text = raw.toString('latin1');
  const re = new RegExp(PATHLIKE.source, 'g');
  let nMatch = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    if (nMatch++ % 32 === 31) check();
    const mStart = m.index;
    const mEnd = m.index + m[0].length;
    // 存下来的长度说明字符串在哪结束：它后面的字节（字段名的哈希）可能
    // 看起来像路径的其余部分
    const last = Math.min(mEnd - 4, mStart + 64);
    for (let start = mStart; start < last; start++) {
      if (start < 2) continue;
      const size = raw.readUInt16LE(start - 2);
      if (size >= 4 && start + size <= mEnd) {
        const candidate = raw.toString('latin1', start, start + size);
        if (PATHLIKE_WHOLE.test(candidate)) {
          out.push([start, candidate]);
          break;
        }
      }
    }
  }
  pathStringsCache.set(raw, out);
  return out;
}

/** mods.py:364 `wanted_hashes`：hash_offsets 查的那组哈希（集合就够了） */
export const wantedHashes = (hashes: Iterable<bigint>): Set<bigint> =>
  hashes instanceof Set ? (hashes as Set<bigint>) : new Set(hashes);

/** 地图的键或值能是哪些定长类型（bintree 的，不含哈希：宽度会变，mods.py:360） */
const FIXED_SIZE: Record<number, number> = {
  1: 1,
  2: 1,
  3: 1,
  4: 2,
  5: 2,
  6: 4,
  7: 4,
  8: 8,
  9: 8,
  10: 4,
  11: 8,
  12: 12,
  13: 16,
  14: 64,
  15: 4,
  18: 8,
  132: 4,
  135: 1,
};

/**
 * *raw*（一个 BIN）里每个命中 *hashes* 的 file 值的 (偏移, 哈希)：file 值跟在
 * 它的类型字节（0x12）后面，单独一个，或作为 file 列表的项。对应 mods.py:372。
 */
export function hashOffsets(raw: Buffer, hashes: Iterable<bigint>): Array<[number, bigint]> {
  const wanted = wantedHashes(hashes);
  const n = raw.length;
  if (wanted.size === 0 || n < 9) return [];
  const starts: number[] = [];
  const marks: number[] = [];
  for (let i = 0; i + 8 < n; i++) if (raw[i] === 0x12) marks.push(i);
  for (const m of marks) starts.push(m + 1);
  // file 列表：0x80/0x81、项类型 0x12、大小、数量，然后各项
  for (const m of marks) {
    if (m > 0 && (raw[m - 1] & 0xfe) === 0x80 && m + 9 <= n) {
      const count = raw.readUInt32LE(m + 5);
      if (count > 0 && m + 9 + 8 * count <= n) {
        for (let k = 0; k < count; k++) starts.push(m + 9 + 8 * k);
      }
    }
  }
  // file 的 option：0x85、项类型 0x12、数量 1、值
  for (const m of marks) {
    if (m > 0 && raw[m - 1] === 0x85 && raw[m + 1] === 1) starts.push(m + 2);
  }
  // 以 file 为键或值的 map：0x86、键类型、值类型、大小、数量、键值对
  for (let m = 0; m + 12 < n; m++) {
    if (raw[m] !== 0x86) continue;
    const kk = raw[m + 1];
    const vk = raw[m + 2];
    if (kk !== 0x12 && vk !== 0x12) continue;
    const ks = FIXED_SIZE[kk];
    const vs = FIXED_SIZE[vk];
    if (ks === undefined || vs === undefined || m + 11 > n) continue;
    const size = raw.readUInt32LE(m + 3);
    const count = raw.readUInt32LE(m + 7);
    if (count === 0 || size !== 4 + count * (ks + vs) || m + 11 + count * (ks + vs) > n) continue;
    const first = m + 11 + (kk === 0x12 ? 0 : ks);
    for (let k = 0; k < count; k++) starts.push(first + (ks + vs) * k);
    if (kk === 0x12 && vk === 0x12) {
      for (let k = 0; k < count; k++) starts.push(first + 8 + (ks + vs) * k);
    }
  }
  const positions = [...new Set(starts)].sort((a, b) => a - b);
  const out: Array<[number, bigint]> = [];
  for (const pos of positions) {
    if (pos + 8 > n) continue;
    const value = raw.readBigUInt64LE(pos);
    if (wanted.has(value)) out.push([pos, value]);
  }
  return out;
}

/** PROP BIN 里的 {路径哈希: 字符串}（mods.py:419） */
export function propStrings(raw: Buffer, check: () => void = () => {}): Map<bigint, string> {
  const out = new Map<bigint, string>();
  for (const [, text] of pathStrings(raw, check)) out.set(pathHash(text), text);
  return out;
}

// ==================== 文件判断（mods.py:476-581） ====================

/** 读者可能读它后面字节的文件（或填充是它自己的）：从不写进未压缩槽（mods.py:479） */
const RAW_UNSAFE: readonly Buffer[] = [
  Buffer.from('PROP', 'latin1'),
  Buffer.from('PTCH', 'latin1'),
  Buffer.from('BKHD', 'latin1'),
  Buffer.from('TEX\u0000', 'latin1'),
  Buffer.from('DDS ', 'latin1'),
];
/** 未压缩槽在文件后留的余地（那些保持校验和的字节，mods.py:481） */
export const RAW_ROOM = 2048;

/** usz 字节的未压缩（type 0）槽能不能放下 *data*（mods.py:484） */
export function rawSlotTakes(data: Buffer, usz: number): boolean {
  if (RAW_UNSAFE.some((magic) => isMagic(data, magic))) return false;
  return data.length + RAW_ROOM <= usz;
}

/**
 * 两个是不是同一个「只有头」的 Wwise bank：只有 BKHD，版本与 ID 相同
 * （语言和构建版本不同才不同；游戏自己的就代表 mod 的）。对应 mods.py:490。
 */
export function sameEmptyBank(mine: Buffer, game: Buffer): boolean {
  if (!isMagic(mine, BKHD_MAGIC) || !isMagic(game, BKHD_MAGIC)) return false;
  if (mine.length !== game.length || !(mine.length >= 16 && mine.length <= 64)) return false;
  return mine.readUInt32LE(4) === mine.length - 8 && mine.subarray(4, 16).equals(game.subarray(4, 16));
}

const BANK_KINDS = ['_events.bnk', '_audio.bnk'] as const;

/** 槽名必须以什么结尾才能放 bank *name*（mods.py:503） */
export function bankKind(name: string): string {
  const low = name.toLowerCase();
  return BANK_KINDS.find((kind) => low.endsWith(kind)) ?? '.bnk';
}

/** TEX 是不是正好等于自己（zstd）槽的大小（mods.py:511） */
function fillsItsSlot(f: ModFile, slot: TocEntry): boolean {
  return isMagic(f.data, TEX_MAGIC) && slot.type === 3 && f.data.length === slot.usz;
}

/** *f* 的 TEX 字节换成 DDS（tex_as_dds），能转才转（mods.py:517） */
function asDds(f: ModFile): ModFile {
  if (!isMagic(f.data, TEX_MAGIC)) return f;
  const dds = texAsDds(f.data);
  return dds === null ? f : f.withData(dds);
}

/** 把 *data* 弄成 *usz* 字节，读者的读法忽略它（mods.py:557） */
export function padPayload(data: Buffer, usz: number, dummyIndex = 100): Buffer {
  if (data.length === usz) return data;
  if (isProp(data)) return padPropExact(data, usz, dummyIndex);
  if (isMagic(data, BKHD_MAGIC)) return padBnkExact(data, usz);
  return Buffer.concat([data, Buffer.alloc(Math.max(0, usz - data.length))]);
}

const PREFIX_SLICE = 1 << 18;

/**
 * zstd chunk 开头的前 *n* 字节，不把整个 chunk 都解压（mods.py:574）。
 * 只把前 256 KiB 喂给解压器（zstd 块最大 128 KiB，够解出第一块），
 * 用 Z_SYNC_FLUSH 容忍被截断的输入；解出的仍是完整输出的前缀。
 */
export function startsWith(chunk: Buffer, n = 4): Buffer {
  if (chunk.length === 0) return Buffer.alloc(0);
  try {
    const head = chunk.subarray(0, Math.min(chunk.length, PREFIX_SLICE));
    const out = zlib.zstdDecompressSync(head, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    return out.subarray(0, n);
  } catch {
    return Buffer.alloc(0);
  }
}

// ==================== 游戏 WAD 的 BIN 索引（mods.py:613-646） ====================

interface BinIndexCacheRow {
  index: Map<bigint, Array<[bigint, string]>>;
}
const binIndexCache = new Map<string, BinIndexCacheRow>();

/**
 * 游戏某个 WAD 里 {路径哈希: [(BIN 的路径哈希, 指名它的字符串)]}；目录不变就复用。
 * *check* 在读 BIN 时被调用（被叫停就什么都不留）。对应 mods.py:617。
 */
export function binIndex(
  wadPath: string,
  toc: Toc,
  check: () => void = () => {}
): Map<bigint, Array<[bigint, string]>> {
  let head: Buffer;
  let rawToc: Buffer;
  try {
    [head, rawToc] = readHeadAndToc(wadPath);
  } catch {
    return new Map();
  }
  const key = `${wkey(wadPath)}|${sha1(Buffer.concat([head, rawToc]))}`;
  const hit = binIndexCache.get(key);
  if (hit) return hit.index;
  const index = new Map<bigint, Array<[bigint, string]>>();
  let fd: number | null = null;
  try {
    fd = fs.openSync(wadPath, 'r');
    for (const [binPh, e] of toc) {
      if (e.type !== 3 || e.usz > MAX_SCANNED_BIN) continue;
      const chunk = Buffer.alloc(e.csz);
      const got = fs.readSync(fd, chunk, 0, e.csz, e.off);
      if (got !== e.csz) continue;
      if (chunk.length < 4 || !startsWith(chunk).equals(PROP_MAGIC)) continue;
      check();
      let data: Buffer;
      try {
        data = decompress(chunk);
      } catch {
        continue; // 不是 Rose 读得了的 zstd chunk：不是 BIN
      }
      for (const [h, s] of propStrings(data, check)) {
        const list = index.get(h) ?? [];
        list.push([binPh, s]);
        index.set(h, list);
      }
    }
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  if (binIndexCache.size > 8) binIndexCache.clear();
  binIndexCache.set(key, { index });
  return index;
}

// ==================== BIN 图（mods.py:526-554） ====================

/**
 * 从 *roots* 出发，一个 BIN 图能到达的路径哈希：链接、路径字符串和
 * file 哈希（在 *known* 里的），每个都先过 *follow*；以及字符串给出的名字。
 * *read*(路径哈希) 是一个 BIN 的字节或 null。对应 mods.py:526。
 */
export function reach(
  roots: bigint[],
  read: (ph: bigint) => Buffer | null,
  known: Set<bigint>,
  follow: Map<bigint, bigint>,
  check: () => void = () => {}
): [Set<bigint>, Map<bigint, string>] {
  const seen = new Set<bigint>();
  const names = new Map<bigint, string>();
  const todo = [...roots];
  while (todo.length > 0) {
    let ph = todo.pop() as bigint;
    ph = follow.get(ph) ?? ph;
    if (seen.has(ph)) continue;
    seen.add(ph);
    const data = read(ph);
    if (data === null) continue;
    check();
    let links: Buffer[] = [];
    try {
      links = PropBin.parse(data).dependencies;
    } catch {
      links = []; // Rose 读不了的 BIN 什么都不指名
    }
    const texts = links.map((d) => d.toString('latin1')).concat(pathStrings(data, check).map(([, t]) => t));
    for (const text of texts) {
      const h = pathHash(text);
      if (!names.has(h)) names.set(h, text);
      todo.push(h);
    }
    for (const [, h] of hashOffsets(data, known)) todo.push(h);
  }
  return [seen, names];
}

// ==================== 字体（mods.py:649-751） ====================

const FONT_FILE = /\.(?:ttf|otf|ttc)$/i;
const FONTS_BIN = 'ux/fonts'; // 游戏自己的字体，每种语言一份
const FONT_WADS = ['UI.wad.client', 'Bootstrap.windows.wad.client']; // 两个都带字体

/** 一个值里所有字体路径字符串（mods.py:654） */
function fontStrings(v: Value, out: Set<string>): void {
  if (v.kind === STRING) {
    const text = (v.data as Buffer).toString('latin1');
    if (FONT_FILE.test(text)) out.add(text);
    return;
  }
  if (STRUCTS.includes(v.kind) && v.data !== null) {
    for (const f of (v.data as { fields: Field[] }).fields) fontStrings(f.value, out);
    return;
  }
  if (CONTAINERS.includes(v.kind) || v.kind === OPTION) {
    for (const item of (v.data as [number, Value[]])[1]) fontStrings(item, out);
    return;
  }
  if (v.kind === MAP) {
    for (const [key, item] of (v.data as [number, number, Array<[Value, Value]>])[2]) {
      fontStrings(key, out);
      fontStrings(item, out);
    }
  }
}

/**
 * 只有「不是 *locales*（小写：fr_fr）的语言」才用的字体文件，按游戏自己
 * 对字体的描述：一个字体类型列出默认字体和每种语言一个（localeTypes）。
 * 一个字体属于别的语言，当且仅当所有提到它的地方都是「语言不在客户端里」的
 * 条目；默认字体、字体族的、或在别处被指名的（其它字母表的回退）都不算。
 * 对应 mods.py:671。
 */
export function otherLanguageFonts(fontsBin: Buffer, locales: Set<string>): string[] {
  const pb = PropBin.parse(fontsBin);
  const localeTypes = fnv1a('localeTypes');
  const localeName = fnv1a('localeName');
  const used = new Set<string>();
  const others = new Set<string>();
  for (let i = 0; i < pb.objectCount; i++) {
    const blob = pb.objects[i].toString('latin1').toLowerCase();
    if (!blob.includes('.ttf') && !blob.includes('.otf') && !blob.includes('.ttc')) continue;
    const obj = decodeObject(pb.classes[i], pb.objects[i]);
    for (const field of obj.fields) {
      const entries =
        field.name === localeTypes && CONTAINERS.includes(field.value.kind)
          ? ((field.value.data as [number, Value[]])[1] as Value[])
          : null;
      if (entries === null) {
        fontStrings(field.value, used);
        continue;
      }
      for (const entry of entries) {
        const named = new Set<string>();
        fontStrings(entry, named);
        const struct = (entry.data ?? null) as { fields: Field[] } | null;
        const fields = new Map<number, Value>();
        if (struct !== null) for (const f of struct.fields) fields.set(f.name, f.value);
        const locale = fields.get(localeName);
        const language =
          locale !== undefined && locale.kind === STRING
            ? (locale.data as Buffer).toString('latin1').toLowerCase()
            : null;
        const target = language !== null && !locales.has(language) ? others : used;
        for (const name of named) target.add(name);
      }
    }
  }
  const inUse = new Set([...used].map((name) => name.toLowerCase()));
  const out = [...others].filter((name) => !inUse.has(name.toLowerCase()));
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** 借用槽的一行：(路径, 路径哈希, 槽, WAD)（mods.py:757） */
export interface HostRow {
  path: string;
  ph: bigint;
  slot: TocEntry;
  wad: string;
}

/**
 * 这个客户端的语言从不加载的字体槽（每个几 MB：自定义皮肤的网格或语音包要的），
 * 在 UI.wad.client 里，带它们在另一个也带字体的 WAD 里的孪生：托管在那里的文件
 * 两边都写，游戏读哪个都行。两份不同的字体不借。读不出来时返回空。
 * 对应 mods.py:703。
 */
export function fontHosts(builder: PatchBuilder): [HostRow[], Map<string, Array<[string, TocEntry]>>] {
  const wads = FONT_WADS.map((n) => gameWadOf(builder, n)).filter((w): w is string => w !== null);
  const locales = builder.clientLocales();
  if (wads.length === 0 || locales.size === 0) return [[], new Map()];
  const [toc, shared] = builder.slots(wads[0]);
  const e = toc.get(pathHash(FONTS_BIN));
  if (e === undefined || e.type !== 3) return [[], new Map()];
  let names: string[];
  try {
    const chunk = readSlotBytes(wads[0], e);
    if (holdsPatch(chunk)) return [[], new Map()];
    names = otherLanguageFonts(decompress(chunk), locales);
  } catch (error) {
    buildLog.debug(`The game's fonts could not be read (${(error as Error).message}): no font slot is borrowed`);
    return [[], new Map()];
  }
  const rows: HostRow[] = [];
  const twins = new Map<string, Array<[string, TocEntry]>>();
  for (const name of names) {
    const ph = pathHash(name);
    const slot = toc.get(ph);
    if (slot === undefined || slot.type !== 3 || slot.dup !== 0 || shared.has(slot.off)) continue;
    let same: Array<[string, TocEntry]> | null = [];
    for (const other of wads.slice(1)) {
      const [otherToc, otherShared] = builder.slots(other);
      const twin = otherToc.get(ph);
      if (twin === undefined) continue;
      if (
        twin.csz !== slot.csz ||
        twin.usz !== slot.usz ||
        twin.ck !== slot.ck ||
        twin.type !== 3 ||
        twin.dup !== 0 ||
        otherShared.has(twin.off)
      ) {
        same = null;
        break;
      }
      same.push([other, twin]);
    }
    if (same === null) continue;
    rows.push({ path: name, ph, slot, wad: wads[0] });
    if (same.length > 0) twins.set(slotKey(wads[0], ph), same);
  }
  return [rows, twins];
}

// ==================== 借槽池（mods.py:754-837） ====================

/**
 * 自定义 mod 的文件可以借的槽：Global.wad.client 的（host_slots.json，对着游戏的
 * 目录核过），加上 placer 为一个包加进来的（withSlots）。
 */
export class HostPool {
  slots: HostRow[] = [];
  /** 每个包都能拿的槽（按路径哈希分两侧，两次分开的摆放不会抢同一个） */
  shared = new Set<string>();
  /** 一个槽的孪生：别的 WAD 里同路径的同一个文件 */
  twins = new Map<string, Array<[string, TocEntry]>>();
  private byExt = new Map<string, { sizes: number[]; rows: Array<{ row: HostRow; budget: number }> }>();

  constructor(globalToc?: Toc, sharedOffsets?: Set<number>, wad = '') {
    if (globalToc === undefined) return;
    const sharedOff = sharedOffsets ?? new Set<number>();
    for (const p of HOST_SLOTS) {
      const ph = pathHash(p);
      const e = globalToc.get(ph);
      if (e && e.type === 3 && e.dup === 0 && !sharedOff.has(e.off)) {
        this.slots.push({ path: p, ph, slot: e, wad });
      }
    }
    this.shared = new Set(this.slots.map((r) => slotKey(r.wad, r.ph)));
    this.index();
  }

  /** 这个池加上 *extra* 槽（zstd 或未压缩），带它们的 *twins*（mods.py:781） */
  withSlots(
    extra: HostRow[],
    twins?: Map<string, Array<[string, TocEntry]>> | null,
    shared = false
  ): HostPool {
    const pool = new HostPool();
    const known = new Set(this.slots.map((r) => slotKey(r.wad, r.ph)));
    const added = extra.filter((r) => !known.has(slotKey(r.wad, r.ph)));
    pool.slots = [...this.slots, ...added];
    pool.shared = new Set(this.shared);
    if (shared) for (const r of added) pool.shared.add(slotKey(r.wad, r.ph));
    pool.twins = new Map([...this.twins, ...(twins ?? new Map())]);
    pool.index();
    return pool;
  }

  /** *side* 的包是不是先拿这个槽：它自己的（为它加的），或它那一侧的共享槽（mods.py:796） */
  onSide(wad: string, ph: bigint, side: number): boolean {
    if (!this.shared.has(slotKey(wad, ph))) return true;
    return Number((ph >> 3n) & 1n) === side;
  }

  private index(): void {
    this.slots.sort((a, b) => a.slot.usz - b.slot.usz || a.slot.csz - b.slot.csz);
    // 按扩展名分组的 (槽, 它给一个帧的预算)，每组按大小排序
    this.byExt = new Map();
    const groups = new Map<string, Array<{ row: HostRow; budget: number }>>();
    groups.set('', []);
    for (const row of this.slots) {
      const item = { row, budget: row.slot.type === 3 ? prefixBudget(row.slot.csz) : 0 };
      (groups.get('') as Array<{ row: HostRow; budget: number }>).push(item);
      const ext = row.path.slice(row.path.lastIndexOf('.') + 1).toLowerCase();
      const list = groups.get(ext) ?? [];
      list.push(item);
      groups.set(ext, list);
    }
    for (const [ext, rows] of groups) {
      this.byExt.set(ext, { sizes: rows.map((r) => r.row.slot.usz), rows });
    }
  }

  /**
   * 能装下 *size* 字节、帧是 *frameLen* 字节的空闲槽（*free*(WAD, 路径哈希)），
   * 小的先：先是扩展名 *ext* 的，然后任意别的。未压缩槽直接装文件本身，前提是
   * 文件的种类（*head*：开头几个字节）允许（raw_slot_takes）。有 *side* 时那一侧
   * 的槽先，另一侧的只在它那边没有能装的之后。对应 mods.py:813。
   */
  *candidates(
    size: number,
    frameLen: number,
    free: (wad: string, ph: bigint) => boolean,
    ext: string | null = null,
    head: Buffer = Buffer.alloc(0),
    side: number | null = null
  ): Generator<HostRow> {
    const need = frameLen + 8;
    const order: string[] = [];
    if (ext && this.byExt.has(ext)) order.push(ext);
    order.push('');
    const sides: Array<boolean | null> = side !== null ? [true, false] : [null];
    for (const own of sides) {
      for (let n = 0; n < order.length; n++) {
        const group = this.byExt.get(order[n]);
        if (!group) continue;
        const { sizes, rows } = group;
        // bisect_left(sizes, size)
        let at = 0;
        {
          let lo = 0;
          let hi = sizes.length;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (sizes[mid] < size) lo = mid + 1;
            else hi = mid;
          }
          at = lo;
        }
        for (let i = at; i < rows.length; i++) {
          const { row, budget } = rows[i];
          if (n > 0 && ext && row.path.toLowerCase().endsWith(`.${ext}`)) continue;
          if (own !== null && this.onSide(row.wad, row.ph, side as number) !== own) continue;
          if (row.slot.type === 0) {
            if (RAW_UNSAFE.some((magic) => isMagic(head, magic)) || size + RAW_ROOM > row.slot.usz) {
              continue;
            }
          } else if (budget < need) {
            continue;
          }
          if (free(row.wad, row.ph)) yield row;
        }
      }
    }
  }
}

// ==================== 托管顺序（mods.py:840-859） ====================

/** 声音包（.wpk）："r3d2"，然后是版本（同开头的动画或网格接着是字母，mods.py:840） */
function isSoundPack(data: Buffer): boolean {
  if (!isMagic(data, Buffer.from('r3d2', 'latin1'))) return false;
  const tail = data.subarray(4, 8).toString('latin1');
  return !(tail.length > 0 && /^[A-Za-z]+$/.test(tail));
}

/**
 * 托管文件拿槽的顺序：bank 先（只有同类的槽装得下它）；然后模型看得见的
 * （贴图、网格、动画）；然后声音包。每组里大的先。对应 mods.py:846。
 */
function hostOrder(data: Buffer): [number, number] {
  const kind = isMagic(data, BKHD_MAGIC) ? 0 : isSoundPack(data) ? 2 : 1;
  return [kind, -data.length];
}

const compareHostOrder = (a: [number, number], b: [number, number]): number => a[0] - b[0] || a[1] - b[1];

/** 托管文件没装进给它选的槽：包要重新摆，每个托管文件单独做、单独核槽（mods.py:857） */
export class DeferredMisfit extends FitError {}

/** GameData 的 YAML 编辑（gamedata.py）没有移植：检测到就抛这个 */
/** 旧版：GameData 不允许应用时抛这个。现在只记警告，保留导出是为了兼容旧调用方 */
export class UnsupportedGameData extends FitError {}

/** Python 里被 `except ValueError` 吞掉的异常：FitError 与 PropError（PropError 是它的子类） */
const isFitLike = (error: unknown): boolean => error instanceof FitError || error instanceof PropError;

const gameWadsCache = new WeakMap<PatchBuilder, Map<string, string>>();

/** 游戏的全部 WAD：文件名（小写）→ 绝对路径（先找到的那个，build.py:882-887） */
function gameWadsOf(builder: PatchBuilder): Map<string, string> {
  let map = gameWadsCache.get(builder);
  if (map) return map;
  map = new Map();
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.toLowerCase().endsWith('.wad.client')) {
        const key = entry.name.toLowerCase();
        if (!map!.has(key)) map!.set(key, path.resolve(full));
      }
    }
  };
  walk(builder.finalDir);
  gameWadsCache.set(builder, map);
  return map;
}

/**
 * 一个 mod 的 WAD 名对应游戏里的哪个 WAD：客户端没有的语言 WAD（Map11.ja_JP）
 * 就是它自己语言的（Map11.fr_FR），里面的路径一样。对应 build.py:876。
 */
export function gameWadOf(builder: PatchBuilder, name: string): string | null {
  const map = gameWadsOf(builder);
  const found = map.get(name.toLowerCase());
  if (found !== undefined) return found;
  const m = LOCALE.exec(name);
  if (!m) return null;
  const base = m[1].toLowerCase();
  const sameBase: string[] = [];
  for (const [other] of map) {
    const lm = LOCALE.exec(other);
    if (lm && lm[1].toLowerCase() === base) sameBase.push(other);
  }
  if (sameBase.length === 1) return map.get(sameBase[0]) as string;
  return null;
}

const hostPoolCache = new WeakMap<PatchBuilder, HostPool>();

/** Global 的可借槽池（含字体槽，build.py:938-947） */
export function hostPoolFor(builder: PatchBuilder): HostPool {
  let pool = hostPoolCache.get(builder);
  if (pool) return pool;
  const [toc, shared] = builder.slots(builder.globalWad);
  const base = new HostPool(toc, shared, builder.globalWad);
  const [rows, twins] = fontHosts(builder);
  pool = base.withSlots(rows, twins, true);
  hostPoolCache.set(builder, pool);
  return pool;
}

/** 读一个槽的原始字节（循环里用一个打开的 fd） */
function readAt(fd: number, off: number, csz: number): Buffer {
  const buf = Buffer.alloc(csz);
  const got = fs.readSync(fd, buf, 0, csz, off);
  if (got !== csz) throw new FitError(`truncated slot at ${off}`);
  return buf;
}

/** place() 里一组同字节文件的成员 */
interface GroupRow {
  name: string | null;
  f: ModFile;
  wad: string;
  slot: TocEntry;
  refs: Array<[string, bigint, string]>;
}

/** 一个目标 WAD 的目录（place() 里的 targets） */
interface TargetWad {
  wad: string;
  toc: Toc;
  shared: Set<number>;
}

/** `finish` 才做字节的托管文件（mods.py:875） */
interface DeferredJob {
  wad: string;
  slot: TocEntry;
  data: Buffer;
  key: string;
  dummyIndex: number;
  ph: bigint;
}

// ==================== 摆一个 mod（mods.py:862-1886） ====================

/**
 * 给一个 PatchBuilder 摆一个自定义 mod：它要写什么，以及它占了哪些槽
 * （builder 只在整包都摆下时才留下这些槽）。对应 mods.py:862。
 */
export class ModPlacer {
  private readonly b: PatchBuilder;
  private readonly defer: boolean;
  usedPool: Set<bigint>;
  usedSlots: Set<string>;
  readonly label: string;
  chunks: Chunk[] = [];
  /** 槽已选好、字节最后做的托管文件 */
  private deferred: DeferredJob[] = [];
  /** sha256 → 文件 3 级帧的长度 */
  private frames = new Map<string, number>();
  mapBin: MapBin | null;
  mapRebuilt = false;
  private pool: HostPool | null = null;
  /** 先拿共享槽的哪一侧：英雄的 mod 是 0，别的（和地图 BIN）是 1 */
  side = 1;
  /** 它英雄的、它的皮肤不再用到的声音 bank 槽：只借给它的 bank */
  private lentBanks: HostRow[] = [];

  constructor(
    builder: PatchBuilder,
    usedPool: Set<bigint>,
    usedSlots: Set<string>,
    label: string,
    defer = true
  ) {
    this.b = builder;
    this.defer = defer;
    this.usedPool = usedPool;
    this.usedSlots = usedSlots;
    this.label = label;
    this.mapBin = builder.mapBin;
  }

  // -- 小工具

  private hosts(): HostPool {
    return this.pool ?? hostPoolFor(this.b);
  }

  /** 这个可借槽没被任何包占（mods.py:898） */
  private free(wad: string, ph: bigint): boolean {
    if (!wad || wkey(wad) === wkey(this.b.globalWad)) return !this.usedPool.has(ph);
    if (this.usedSlots.has(slotKey(wad, ph))) return false;
    // 它的孪生会跟它一起写（字体在两个 WAD 里）：它们也得是空的
    for (const [twinWad] of this.hosts().twins.get(slotKey(wad, ph)) ?? []) {
      if (this.usedSlots.has(slotKey(twinWad, ph))) return false;
    }
    return true;
  }

  /** 占下一个可借槽（mods.py:911） */
  private claim(wad: string, ph: bigint): void {
    if (!wad || wkey(wad) === wkey(this.b.globalWad)) {
      this.usedPool.add(ph);
      return;
    }
    this.usedSlots.add(slotKey(wad, ph));
    for (const [twinWad] of this.hosts().twins.get(slotKey(wad, ph)) ?? []) {
      this.usedSlots.add(slotKey(twinWad, ph));
    }
  }

  /** 借来的槽里写的字节，它的孪生里也写（mods.py:921） */
  private writeTwins(wad: string, ph: bigint, aligned: Buffer): void {
    if (!wad) return;
    for (const [twinWad, twinSlot] of this.hosts().twins.get(slotKey(wad, ph)) ?? []) {
      this.chunks.push([twinWad, twinSlot, aligned]);
    }
  }

  private take(wad: string, ph: bigint): boolean {
    const key = slotKey(wad, ph);
    if (this.usedSlots.has(key)) return false;
    this.usedSlots.add(key);
    return true;
  }

  private write(
    wad: string,
    slot: TocEntry,
    payload: Buffer,
    key: string,
    dummyIndex = 100,
    thorough = false
  ): void {
    this.chunks.push([wad, slot, this.made(slot, payload, key, dummyIndex, thorough)]);
  }

  /**
   * *payload* 给 *slot* 的字节：未压缩槽里原样，否则是对齐到槽的填充过的 zstd 帧
   * （FitError：装不下）。*thorough*：大文件也试慢级别（mods.py:942）。
   */
  private made(slot: TocEntry, payload: Buffer, key: string, dummyIndex: number, thorough = false): Buffer {
    if (slot.type === 0) {
      if (isMagic(payload, BKHD_MAGIC)) {
        // 它自己的槽：bank 保留它的 ID
        return this.b.chunks.alignedRawBnk(payload, slot, null, key);
      }
      if (!rawSlotTakes(payload, slot.usz)) {
        throw new FitError(`${key}: an uncompressed slot does not take this file`);
      }
      return this.b.chunks.alignedRaw(payload, slot, key);
    }
    // 大文件只试快的级别：慢的要好几秒，装不下的还会去托管
    const big = payload.length >= FAST_ONLY_ABOVE;
    const maxLevel = thorough || !big ? 22 : 9;
    // 按文件自己的大小选压缩设置：填充于是只多几个字节
    return this.b.chunks.aligned(
      padPayload(payload, slot.usz, dummyIndex),
      slot,
      key,
      thorough && big ? 19 : 3,
      true,
      maxLevel,
      payload.length
    )[0];
  }

  private fits(slot: TocEntry, data: Buffer): boolean {
    return slot.type === 3 && data.length <= slot.usz;
  }

  private frameLen(data: Buffer): number {
    const digest = sha256(data);
    let len = this.frames.get(digest);
    if (len === undefined) {
      len = makeFrame(data, 3, data.length).length;
      this.frames.set(digest, len);
    }
    return len;
  }

  /** 一次量很多文件的帧长（mods.py:971；Python 用线程，这里顺序做，结果一样） */
  private measure(datas: Buffer[]): void {
    const todo = new Map<string, Buffer>();
    for (const data of datas) {
      const digest = sha256(data);
      if (!this.frames.has(digest) && !todo.has(digest)) todo.set(digest, data);
    }
    if (todo.size < 4) return;
    for (const [digest, data] of todo) this.frames.set(digest, makeFrame(data, 3, data.length).length);
  }

  /** *data* 的借槽，字节最后做（finish）：它的路径，没有槽装得下就是 null（mods.py:981） */
  private hostLater(data: Buffer, key: string, ext: string | null = null): string | null {
    if (!this.defer) return this.host(data, key, ext);
    const frameLen = this.frameLen(data);
    const dummyIndex = 1000 * (this.chunks.length + this.deferred.length + 1);
    for (const row of this.hosts().candidates(
      data.length,
      frameLen,
      (w, ph) => this.free(w, ph),
      ext,
      data.subarray(0, 4),
      this.side
    )) {
      // 零填充每个 128 KiB 块多几个字节，也改变最后一块怎么压（3800 个 mod 文件里最多多 216 B）
      const margin = 512 + 8 * (Math.floor((row.slot.usz - data.length) / (128 * 1024)) + 1);
      if (row.slot.type === 3 && prefixBudget(row.slot.csz) < frameLen + 8 + margin) continue;
      this.claim(row.wad, row.ph);
      this.deferred.push({
        wad: row.wad || this.b.globalWad,
        slot: row.slot,
        data,
        key: `${key}|${row.ph}`,
        dummyIndex,
        ph: row.ph,
      });
      return row.path;
    }
    return null;
  }

  /** 把推迟的托管文件的字节做出来（mods.py:1000） */
  finish(): void {
    const jobs = this.deferred;
    this.deferred = [];
    if (jobs.length === 0) return;
    const made: Buffer[] = [];
    try {
      for (const job of jobs) made.push(this.made(job.slot, job.data, job.key, job.dummyIndex));
    } catch (error) {
      if (isFitLike(error)) throw new DeferredMisfit((error as Error).message);
      throw error;
    }
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      this.chunks.push([job.wad, job.slot, made[i]]);
      this.writeTwins(job.wad, job.ph, made[i]);
    }
  }

  /** 把 *data* 写进一个借来的槽；它的路径，没有槽装得下就是 null（mods.py:1018） */
  private host(data: Buffer, key: string, ext: string | null = null): string | null {
    const frameLen = this.frameLen(data); // 装得下这个的槽一定装得下文件
    // 它的填充对象从不与链接它的 BIN、也不与兄弟分片同路径
    const dummyIndex = 1000 * (this.chunks.length + 1);
    for (const row of this.hosts().candidates(
      data.length,
      frameLen,
      (w, ph) => this.free(w, ph),
      ext,
      data.subarray(0, 4),
      this.side
    )) {
      try {
        this.write(row.wad || this.b.globalWad, row.slot, data, `${key}|${row.ph}`, dummyIndex);
      } catch (error) {
        if (!isFitLike(error)) throw error;
        continue; // 它压缩后的字节装不进这个
      }
      this.claim(row.wad, row.ph);
      this.writeTwins(row.wad, row.ph, this.chunks[this.chunks.length - 1][2]);
      return row.path;
    }
    return null;
  }

  /** 文件 *name* 的借槽：Wwise bank 的必须是同类的槽（hostBank），别的都不是（mods.py:1035） */
  private hostFile(data: Buffer, key: string, name: string, ext: string | null): string | null {
    if (isMagic(data, BKHD_MAGIC)) return this.hostBank(data, name, 'mod|bank');
    return this.hostLater(data, key, ext);
  }

  /**
   * 一个 Wwise bank 放进同类（bankKind）的借槽里，装得下它的最小那个：
   * 先同名文件的槽，然后它的皮肤空出来的别的槽，然后它英雄的别的皮肤（播它的
   * 皮肤时谁都不加载那些），然后地图借的（MAP_EVENTS_DONORS）。换成别的名字
   * 时 bank 按 Wwise 会在那里建的样子改名。未压缩槽（音频 bank 的）把它的头
   * 填充后装下。它的路径，没有槽装得下就是 null。对应 mods.py:1044。
   */
  private hostBank(data: Buffer, name: string, key: string): string | null {
    const kind = bankKind(name);
    const base = name.toLowerCase().slice(name.lastIndexOf('/') + 1);
    const basenameOf = (p: string): string => p.toLowerCase().slice(p.lastIndexOf('/') + 1);
    let tiers: Array<[number, HostRow]> = [];
    for (const row of this.hosts().slots) if (row.path.toLowerCase().endsWith(kind)) tiers.push([0, row]);
    for (const row of this.lentBanks) if (row.path.toLowerCase().endsWith(kind)) tiers.push([1, row]);
    if (kind === '_events.bnk' || kind === '_audio.bnk') {
      for (const [rel, donorPath] of MAP_EVENTS_DONORS[this.b.mapId ?? -1] ?? []) {
        const target = donorPath.slice(0, donorPath.length - '_events.bnk'.length) + kind;
        const wad = path.resolve(this.b.finalDir, rel);
        if (!fs.existsSync(wad)) continue;
        const [toc, shared] = this.b.slots(wad);
        const e = toc.get(pathHash(target));
        if (e && e.dup === 0 && !shared.has(e.off)) {
          tiers.push([2, { path: target, ph: pathHash(target), slot: e, wad }]);
        }
      }
    }
    tiers = tiers.filter(([, r]) => (r.slot.type === 0 || r.slot.type === 3) && r.slot.usz >= data.length);
    tiers.sort(
      (a, b) =>
        (basenameOf(a[1].path) !== base ? 1 : 0) - (basenameOf(b[1].path) !== base ? 1 : 0) ||
        a[0] - b[0] ||
        a[1].slot.usz - b[1].slot.usz
    );
    for (const [tier, row] of tiers) {
      if (tier === 2) this.b.mapDependent = true; // 这张图借的槽：别的地图的不一样
      if (!this.free(row.wad, row.ph)) continue;
      let aligned: Buffer;
      try {
        if (row.slot.type === 0) {
          aligned = this.b.chunks.alignedRawBnk(data, row.slot, row.path, `${key}|${row.ph}`);
        } else {
          aligned = this.b.chunks.alignedBnk(data, row.slot, row.path, `${key}|${row.ph}`)[0];
        }
      } catch (error) {
        if (!isFitLike(error)) throw error;
        continue; // 这个装不下
      }
      this.claim(row.wad, row.ph);
      this.chunks.push([row.wad || this.b.globalWad, row.slot, aligned]);
      return row.path;
    }
    this.b.mapDependent = true; // 这里没放下：别的地图可能借出一个装得下的槽
    return null;
  }

  /** 一个 BIN 在自己的路径上：自己的槽，或把一部分对象托管到 Global 再链接（mods.py:1091） */
  private placeBin(wad: string, ph: bigint, slot: TocEntry, data: Buffer): boolean {
    if (!this.take(wad, ph)) {
      buildLog.warn(`${this.label}: another mod already changes ${ph.toString(16)}`);
      return false;
    }
    if (this.placeHosted(wad, ph, slot, data)) return true;
    buildLog.warn(`${this.label}: left out BIN ${ph.toString(16)} (${data.length} B): no slot holds it`);
    return false;
  }

  /**
   * 把一个 BIN 写进它的槽，装不下就把对象托管到 Global（mods.py:1102）：
   * 1. 整个 BIN 在自己的槽里；
   * 2. 它的粒子定义（VfxSystemDefinitionData）托管，别的对象都留在自己槽里；
   * 3. 它最大的对象托管，直到剩下的装得下；
   * 4. 每个对象都托管，它的槽只链接它们（地图的 BIN 不做）。
   */
  placeHosted(wad: string, ph: bigint, slot: TocEntry, data: Buffer): boolean {
    try {
      this.write(wad, slot, data, `mod|bin|${ph}`);
      return true;
    } catch (error) {
      if (!isFitLike(error)) throw error;
    }
    const pb = PropBin.parse(data);
    const objects = pb.classes.map((cls, i) => ({ cls, obj: pb.objects[i] }));
    const movable: number[] = [];
    objects.forEach((o, i) => {
      if (!KEEP_IN_PLACE.has(o.cls)) movable.push(i);
    });
    const plans: number[][] = [];
    const vfx = movable.filter((i) => objects[i].cls === VFX_CLASS);
    if (vfx.length > 0) plans.push(vfx);
    const bySize = [...movable].sort((a, b) => objects[b].obj.length - objects[a].obj.length);
    const moved: number[] = [];
    let size = 0;
    const rest = objects.reduce((sum, o) => sum + o.obj.length + 8, 0);
    for (const i of bySize) {
      if (rest - size <= slot.usz * 0.8 && moved.length > 0) break;
      moved.push(i);
      size += objects[i].obj.length + 8;
    }
    const sameSorted = (a: number[], b: number[]): boolean => {
      const x = [...a].sort((p, q) => p - q);
      const y = [...b].sort((p, q) => p - q);
      return x.length === y.length && x.every((v, k) => v === y[k]);
    };
    if (moved.length > 0 && !sameSorted(moved, vfx)) plans.push(moved);
    if (!MAP_BINS.has(ph)) plans.push(objects.map((_, i) => i));
    for (const plan of plans) {
      this.b.check();
      if (this.hostObjects(wad, ph, slot, pb, objects, new Set(plan))) return true;
    }
    return false;
  }

  /** 把 *hosted* 这些对象托管，剩下的进自己的槽（mods.py:1143） */
  private hostObjects(
    wad: string,
    ph: bigint,
    slot: TocEntry,
    pb: PropBin,
    objects: Array<{ cls: number; obj: Buffer }>,
    hosted: Set<number>
  ): boolean {
    const sortedHosted = [...hosted].sort((a, b) => a - b);
    // 第一份带着 BIN 自己的链接：它们还是先加载
    const partBin = new PropBin(
      pb.version,
      [...pb.dependencies],
      sortedHosted.map((i) => objects[i].cls),
      sortedHosted.map((i) => objects[i].obj)
    ).toBytes();
    const keep: Array<{ cls: number; obj: Buffer }> = [];
    objects.forEach((o, i) => {
      if (!hosted.has(i)) keep.push(o);
    });
    const maxParts = Math.min(8, hosted.size);
    for (let parts = 1; parts <= maxParts; parts++) {
      const taken: [Set<bigint>, Set<string>] = [new Set(this.usedPool), new Set(this.usedSlots)];
      const written = this.chunks.length;
      const links: string[] = [];
      let failed = false;
      for (const part of splitProp(partBin, parts)) {
        const host = this.host(part, `mod|binpart|${ph}`);
        if (host === null) {
          failed = true;
          break;
        }
        links.push(host);
      }
      if (!failed) {
        // 链接的文件按顺序先于 BIN 自己的对象加载
        const deps = links.map((h) => Buffer.from(h, 'latin1'));
        const stub = new PropBin(
          pb.version,
          deps,
          keep.map((o) => o.cls),
          keep.map((o) => o.obj)
        ).toBytes();
        try {
          this.write(wad, slot, stub, `mod|stub|${ph}`);
          buildLog.debug(
            `${this.label}: BIN ${ph.toString(16)}: ${hosted.size} object(s) in ${links.length} borrowed slot(s), ` +
              `${keep.length} in its own`
          );
          return true;
        } catch (error) {
          if (!isFitLike(error)) throw error;
          // 留下的装不进它的槽：再多几份也只是多几个链接
          this.restore(taken);
          this.chunks.length = written;
          return false;
        }
      }
      this.restore(taken);
      this.chunks.length = written;
    }
    return false;
  }

  /** 借来的和写过的槽回到 *taken* 记下的样子（mods.py:1177） */
  private restore(taken: [Set<bigint>, Set<string>]): void {
    this.usedPool.clear();
    for (const v of taken[0]) this.usedPool.add(v);
    this.usedSlots.clear();
    for (const v of taken[1]) this.usedSlots.add(v);
  }

  /**
   * mod 的 BIN 指名、它自己和它要进的 WAD 都没有、但别的游戏 WAD 有的文件
   * （另一个英雄的粒子）：一起带过来，当成这些 WAD 的新文件（mods.py:1184）。
   */
  private borrowedFromGame(
    modNames: Map<bigint, string>,
    files: ModFile[],
    targets: Map<string, TargetWad>
  ): ModFile[] {
    if (targets.size === 0) return [];
    const have = new Set<bigint>(files.map((f) => f.ph));
    for (const target of targets.values()) for (const ph of target.toc.keys()) have.add(ph);
    for (const ph of this.b.slots(this.b.globalWad)[0].keys()) have.add(ph);
    const missing = new Set<bigint>();
    for (const [h, s] of modNames) {
      const base = s.slice(s.lastIndexOf('/') + 1);
      if (!have.has(h) && base.includes('.')) missing.add(h);
    }
    if (missing.size === 0) return [];
    // 只要别的英雄的 WAD：mod 自己英雄的（每种语言）、地图的和 Global 都会加载
    const championOf = (w: string): string | null => {
      const parts = wkey(w).split(path.sep);
      if (!parts.includes('champions')) return null;
      return path.basename(w).split('.')[0].toLowerCase();
    };
    const mine = new Set<string>();
    for (const target of targets.values()) {
      const champ = championOf(target.wad);
      if (champ !== null) mine.add(champ);
    }
    const others = [...gameWadsOf(this.b).values()]
      .filter((w) => {
        const champ = championOf(w);
        return champ !== null && !mine.has(champ);
      })
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const home = targets.keys().next().value as string;
    const found = new Map<bigint, string>();
    for (const wad of others) {
      if (found.size === missing.size) break;
      let toc: Toc;
      try {
        toc = this.b.slots(wad)[0];
      } catch {
        continue;
      }
      for (const h of missing) {
        if (!found.has(h) && toc.has(h)) found.set(h, wad);
      }
    }
    const out: ModFile[] = [];
    for (const [h, wad] of found) {
      const data = this.readGameFile(wad, h);
      if (data !== null) out.push(new ModFile(path.basename(home), h, data));
    }
    if (out.length > 0) {
      buildLog.info(`${this.label}: ${out.length} file(s) it names come from other game WADs: brought along`);
    }
    return out;
  }

  /** 游戏文件的字节（解压过）；槽里是补丁就是 null（objindex.read_file 的语义） */
  private readGameFile(wad: string, ph: bigint): Buffer | null {
    const e = this.b.slots(wad)[0].get(ph);
    if (e === undefined) return null;
    const chunk = readSlotBytes(wad, e);
    if (e.type === 3 || e.type === 4) {
      if (holdsPatch(chunk)) return null;
      try {
        return decompress(chunk);
      } catch {
        return null;
      }
    }
    return e.type === 0 ? Buffer.from(chunk) : null;
  }

  // -- 游戏已经有的文件，和被替换的皮肤空出来的槽

  /** 字节等于游戏在自己路径上的那份的 (WAD, 路径哈希)（mods.py:1216） */
  private sameAsOwn(located: Array<[ModFile, string, TocEntry]>): Set<string> {
    const out = new Set<string>();
    const byWad = new Map<string, Array<[ModFile, TocEntry]>>();
    for (const [f, wad, slot] of located) {
      if (slot.usz === f.data.length && (slot.type === 0 || slot.type === 3)) {
        const list = byWad.get(wad) ?? [];
        list.push([f, slot]);
        byWad.set(wad, list);
      }
    }
    for (const [wad, items] of byWad) {
      items.sort((a, b) => a[1].off - b[1].off);
      const fd = fs.openSync(wad, 'r');
      try {
        for (const [f, slot] of items) {
          const chunk = readAt(fd, slot.off, slot.csz);
          let same: boolean;
          if (slot.type === 0) {
            // 为别的语言做的空 bank 就是游戏自己的（sameEmptyBank）
            same = chunk.equals(f.data) || sameEmptyBank(f.data, chunk);
          } else {
            same =
              !holdsPatch(chunk) &&
              startsWith(chunk, 64).equals(f.data.subarray(0, 64)) &&
              decompress(chunk).equals(f.data);
          }
          if (same) out.add(slotKey(wad, f.ph));
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    return out;
  }

  /** 找 mod 的副本时看哪些 WAD（mods.py:1238） */
  private copyWads(targets: Map<string, TargetWad>, champions: Set<string>): string[] {
    const wads: string[] = [...targets.values()].map((t) => t.wad);
    for (const target of targets.values()) {
      const base = this.b.baseWad(target.wad);
      if (base) wads.push(base);
    }
    for (const championWads of this.b.championWads(champions).values()) wads.push(...championWads);
    wads.push(this.b.globalWad);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const w of wads) {
      const abs = path.resolve(w);
      const key = wkey(abs);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(abs);
    }
    return out;
  }

  /** {路径哈希: (游戏 WAD, 路径哈希)}：*files* 与 *wads* 里另一个路径的文件逐字节相同（mods.py:1252） */
  private gameCopies(files: ModFile[], wads: string[]): Map<bigint, [string, bigint]> {
    const bySize = new Map<number, ModFile[]>();
    for (const f of files) {
      const list = bySize.get(f.data.length) ?? [];
      list.push(f);
      bySize.set(f.data.length, list);
    }
    if (bySize.size === 0) return new Map();
    const borrowable = new Set<string>();
    for (const row of hostPoolFor(this.b).slots) borrowable.add(slotKey(row.wad, row.ph));
    const found = new Map<bigint, [string, bigint]>();
    for (const wad of wads) {
      const [toc] = this.b.slots(wad);
      const wanted: Array<[bigint, TocEntry]> = [];
      for (const [ph, e] of toc) {
        if (
          bySize.has(e.usz) &&
          (e.type === 0 || e.type === 3 || e.type === 4) &&
          !borrowable.has(slotKey(wad, ph)) &&
          !this.usedSlots.has(slotKey(wad, ph))
        ) {
          wanted.push([ph, e]);
        }
      }
      if (wanted.length === 0) continue;
      wanted.sort((a, b) => a[1].off - b[1].off);
      const fd = fs.openSync(wad, 'r');
      try {
        for (let n = 0; n < wanted.length; n++) {
          if (n % 256 === 0) this.b.check();
          const [ph, e] = wanted[n];
          let cands = (bySize.get(e.usz) as ModFile[]).filter((f) => !found.has(f.ph) && f.ph !== ph);
          if (cands.length === 0) continue;
          const chunk = readAt(fd, e.off, e.csz);
          if (e.type === 3 && holdsPatch(chunk)) continue;
          const head = e.type === 0 ? chunk.subarray(0, 64) : startsWith(chunk, 64);
          for (const f of cands) {
            if (sameEmptyBank(f.data, head)) found.set(f.ph, [wad, ph]);
          }
          cands = cands.filter((f) => f.data.subarray(0, 64).equals(head) && !found.has(f.ph));
          if (cands.length === 0) continue;
          let data: Buffer;
          try {
            data = e.type === 0 ? chunk : decompress(chunk);
          } catch {
            continue; // 有原样存着的子块
          }
          for (const f of cands) if (f.data.equals(data)) found.set(f.ph, [wad, ph]);
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    return found;
  }

  /** *wad*（或它语言的 base WAD）的 BIN 用来指名文件 *ph* 的路径（mods.py:1300） */
  private gameName(wad: string, ph: bigint): string | null {
    if (wkey(wad) === wkey(this.b.globalWad)) return null;
    for (const w of [wad, this.b.baseWad(wad)]) {
      if (!w) continue;
      const refs = binIndex(w, this.b.slots(w)[0], () => this.b.check()).get(ph);
      if (refs && refs.length > 0) return refs[0][1];
    }
    return null;
  }

  /**
   * 它替换的游戏版皮肤 BIN 指名（过它们的链接和引用）、它自己的版本不再指名的
   * 英雄 WAD 的槽：播它的皮肤时谁都不加载它们。只算按路径指名的文件，从不算 BIN，
   * 且只算没有包占过的槽。*follow*：mod 里游戏文件的副本，与它们代表的游戏文件。
   * 另外给出同样 WAD 里它的版本也到不了的声音 bank 槽（别的皮肤的 bank，皮肤
   * 规则也这么借）：单独放，只借给它的 bank。对应 mods.py:1311。
   */
  private freedSlots(
    mod: Map<bigint, Buffer>,
    follow: Map<bigint, bigint>,
    champions: Set<string>
  ): [HostRow[], HostRow[]] {
    const out: HostRow[] = [];
    const lent: HostRow[] = [];
    for (const [champion, wads] of this.b.championWads(champions)) {
      const roots: bigint[] = [];
      for (let n = 0; n < 256; n++) {
        const h = pathHash(`data/characters/${champion}/skins/skin${n}.bin`);
        if (mod.has(h)) roots.push(h);
      }
      if (roots.length === 0) continue;
      const scan = [...wads, this.b.globalWad];
      const tocs: Array<[string, Toc]> = scan.map((w) => [w, this.b.slots(w)[0]]);
      const known = new Set<bigint>(mod.keys());
      for (const [, toc] of tocs) for (const ph of toc.keys()) known.add(ph);
      const gameBins = new Map<bigint, Buffer | null>();
      const gameBin = (ph: bigint): Buffer | null => {
        if (!gameBins.has(ph)) {
          gameBins.set(ph, null);
          for (const [w, toc] of tocs) {
            const e = toc.get(ph);
            if (e === undefined) continue;
            if (e.type === 3 && e.usz <= MAX_SCANNED_BIN) {
              const chunk = readSlotBytes(w, e);
              if (startsWith(chunk).equals(PROP_MAGIC) && !holdsPatch(chunk)) {
                gameBins.set(ph, decompress(chunk));
              }
            }
            break;
          }
        }
        return gameBins.get(ph) ?? null;
      };
      const modBin = (ph: bigint): Buffer | null => {
        if (mod.has(ph)) {
          const data = mod.get(ph) as Buffer;
          return isProp(data) ? data : null;
        }
        return gameBin(ph);
      };
      const [before, names] = reach(roots, gameBin, known, new Map(), () => this.b.check());
      const [after] = reach(roots, modBin, known, follow, () => this.b.check());
      const freedHere = new Set<string>();
      for (const w of wads) {
        const [toc, shared] = this.b.slots(w);
        for (const ph of before) {
          if (after.has(ph)) continue;
          const e = toc.get(ph);
          const name = names.get(ph);
          if (
            e === undefined ||
            name === undefined ||
            name.toLowerCase().endsWith('.bin') ||
            mod.has(ph) ||
            e.dup !== 0 ||
            shared.has(e.off) ||
            (e.type !== 0 && e.type !== 3) ||
            this.usedSlots.has(slotKey(w, ph))
          ) {
            continue;
          }
          freedHere.add(slotKey(w, ph));
          out.push({ path: name, ph, slot: e, wad: w });
        }
      }
      // 别的皮肤的 bank：英雄的 BIN 指名、它的任何版本都到不了
      const named = new Map<bigint, string>();
      for (const w of wads) {
        for (const [ph, refs] of binIndex(w, this.b.slots(w)[0], () => this.b.check())) {
          if (!named.has(ph)) named.set(ph, refs[0][1]);
        }
      }
      for (const w of wads) {
        const [toc, shared] = this.b.slots(w);
        for (const [ph, e] of toc) {
          const name = named.get(ph);
          if (
            name === undefined ||
            !(name.toLowerCase().endsWith('_events.bnk') || name.toLowerCase().endsWith('_audio.bnk')) ||
            after.has(ph) ||
            mod.has(ph) ||
            freedHere.has(slotKey(w, ph)) ||
            e.dup !== 0 ||
            shared.has(e.off) ||
            (e.type !== 0 && e.type !== 3) ||
            this.usedSlots.has(slotKey(w, ph))
          ) {
            continue;
          }
          lent.push({ path: name, ph, slot: e, wad: w });
        }
      }
    }
    return [out, lent];
  }

  // -- GameData

  /**
   * *files*，加上包的 GameData 编辑过的 BIN（它有副本就用它的，否则用游戏的）。
   * 本项目不解析 YAML（gamedata.py 没移植），所以 GameData 编辑**不应用**：
   * 记一条警告、把文件原样返回，让包的其他内容照常生效（用户 2026-12-10 要求）。
   * 对应 mods.py:1388。
   */
  applyGamedata(packagePath: string, files: ModFile[], which: string = 'all'): ModFile[] {
    void which;
    if (hasGameData(packagePath)) {
      buildLog.warn(
        `${this.label}: its GameData edits are ignored (YAML GameData edits are not supported)`
      );
    }
    return files;
  }

  /** (wad, ph) 是不是这个游戏所在地图的主 BIN（mods.py:1467） */
  private isMapBin(wad: string, ph: bigint): boolean {
    if (this.b.mapId === null) return false;
    const name = `data/maps/shipping/map${this.b.mapId}/map${this.b.mapId}.bin`;
    return ph === pathHash(name) && path.basename(wad).toLowerCase() === `map${this.b.mapId}.wad.client`;
  }

  private setMapBin(wad: string, ph: bigint, data: Buffer): void {
    if (this.mapBin === null) {
      const slot = this.b.slots(wad)[0].get(ph) as TocEntry;
      const gameBin = decompress(readSlotBytes(wad, slot));
      this.mapBin = [wad, slot, gameBin, gameBin];
    }
    this.mapBin = [this.mapBin[0], this.mapBin[1], this.mapBin[2], data];
    this.mapRebuilt = true;
  }

  // -- 这个 mod

  /** 摆这些文件（mods.py:1486） */
  place(files: ModFile[]): void {
    // 每个文件去哪：(游戏 WAD 路径, 它的目录, 槽)
    const targets = new Map<string, TargetWad>();
    let located: Array<[ModFile, string, TocEntry]> = [];
    let newFiles: ModFile[] = []; // 游戏没有的路径上的文件
    const blocked = new Set<string>(); // 自己的槽装不下它们的文件
    const champions = new Set<string>(); // 它要进的 WAD 的英雄
    let otherMaps = 0; // 它给「不是这张地图」的 WAD 的文件
    const siblings = new Map<string, TargetWad>();

    for (const f of files) {
      let wad = gameWadOf(this.b, f.wad);
      if (wad === null) {
        buildLog.info(`${this.label}: the game has no ${f.wad}: its files are left out`);
        continue;
      }
      // 别的地图的 WAD 在这一局不加载：把它们放进去只会占这张地图的文件要的槽
      const ofMap = MAP_WAD.exec(path.basename(wad));
      if (ofMap) this.b.mapDependent = true; // 地图自己的文件：只在那个地图上摆
      if (ofMap && this.b.mapId !== null && Number(ofMap[1]) !== this.b.mapId) {
        otherMaps++;
        continue;
      }
      if (wkey(wad).split(path.sep).includes('champions')) {
        champions.add(path.basename(wad).split('.')[0].toLowerCase());
      }
      let target = targets.get(wkey(wad));
      if (!target) {
        const [toc, shared] = this.b.slots(wad);
        target = { wad, toc, shared };
        targets.set(wkey(wad), target);
      }
      let slot = target.toc.get(f.ph) ?? null;
      if (slot === null) {
        // 游戏可能在这个英雄（或地图）的另一个 WAD 里有这个路径：语音常和本体
        // 打在一起，而游戏把它放在语言的 WAD 里。它的槽在那儿
        for (const other of this.b.siblingWads(wad)) {
          const ok = wkey(other);
          let sib = siblings.get(ok);
          if (!sib) {
            const [toc, shared] = this.b.slots(other);
            sib = { wad: other, toc, shared };
            siblings.set(ok, sib);
          }
          if (sib.toc.has(f.ph)) {
            wad = other;
            target = targets.get(ok) ?? sib;
            targets.set(ok, target);
            slot = target.toc.get(f.ph) as TocEntry;
            break;
          }
        }
      }
      if (slot === null) {
        newFiles.push(f);
        continue;
      }
      if (slot.dup !== 0 || target.shared.has(slot.off) || slot.type !== 3) {
        // 自己的槽装不下它（别人的数据和它共用，或它是未压缩存的）：
        // 它要托管，指名它的被改指过去
        if (isProp(f.data)) {
          newFiles.push(f);
          continue;
        }
        blocked.add(slotKey(wad, f.ph));
      }
      located.push([f, wad, slot]);
    }

    located = this.inTheGamesFormat(located);
    // 和游戏在自己路径上的那份一样的文件：不用写
    const same = this.sameAsOwn(located);
    if (same.size > 0) {
      located = located.filter(([f, wad]) => !same.has(slotKey(wad, f.ph)));
      buildLog.debug(`${this.label}: ${same.size} file(s) are the game's own: not written`);
    }
    this.side = champions.size > 0 ? 0 : 1;
    if (otherMaps > 0) {
      buildLog.debug(`${this.label}: ${otherMaps} file(s) are for other maps than this game's: not placed`);
    }
    if (located.length === 0 && newFiles.length === 0) {
      if (this.mapRebuilt) {
        buildLog.info(`Placed ${this.label}: its edits of the map's BIN`);
        return;
      }
      if (otherMaps > 0) {
        buildLog.info(`Placed ${this.label}: nothing of it is for map ${this.b.mapId}`);
        return;
      }
      throw new FitError('none of its files can be placed in this game');
    }

    const bins = located.filter(([f]) => isProp(f.data));
    const others = located.filter(([f]) => !isProp(f.data));

    // 每个涉及的 BIN 指名的路径：mod 自己的 BIN 和游戏的
    const redirects = new Map<bigint, string>(); // 路径哈希 → 要改指加载的路径
    const modNames = new Map<bigint, string>();
    const modBins = bins.map(([f]) => f.data).concat(newFiles.filter((f) => isProp(f.data)).map((f) => f.data));
    for (const data of modBins) {
      this.b.check();
      for (const [h, s] of propStrings(data, () => this.b.check())) modNames.set(h, s);
    }
    // mod 的 BIN 指名、它和它要进的 WAD 都没有、但别的游戏 WAD 有的文件
    newFiles.push(...this.borrowedFromGame(modNames, files, targets));

    // 新路径上、但就是游戏文件副本的文件（mod 把用到的游戏文件挪到自己文件夹下）：
    // 指名它的 BIN 改指游戏自己的那份，它不占槽
    const follow = new Map<bigint, bigint>(); // 它的路径哈希 → 那份游戏副本的
    const copies = this.gameCopies(newFiles, this.copyWads(targets, champions));
    for (const f of [...newFiles]) {
      const copy = copies.get(f.ph);
      if (copy === undefined) continue;
      const [wad, gamePh] = copy;
      let name = this.gameName(wad, gamePh);
      if (name === null) {
        if (modNames.has(f.ph)) continue; // 按文本指名的：只有副本自己的路径才行
        const ext = EXT_OF_MAGIC.get(f.data.subarray(0, 4).toString('latin1')) ?? 'bin';
        name = `#${gamePh.toString(16).padStart(16, '0')}.${ext}`;
      }
      redirects.set(f.ph, name);
      follow.set(f.ph, gamePh);
      newFiles = newFiles.filter((x) => x !== f);
    }
    if (follow.size > 0) {
      buildLog.info(`${this.label}: ${follow.size} of its files are copies of the game's: pointed at the game's own`);
    }

    // TEX 写成 DDS（tex_as_dds）：每个不正好填满自己槽的都会被填充，游戏会读错。
    // 正好填满自己槽的原样留着（DDS 更长的头塞不进去）；要托管时它才变 DDS
    newFiles = newFiles.map(asDds);
    const othersOut: Array<[ModFile, string, TocEntry]> = others.map(([f, wad, slot]) =>
      fillsItsSlot(f, slot) ? [f, wad, slot] : [asDds(f), wad, slot]
    );

    // 它替换的皮肤指名、它的版本不再指名的文件的槽（基础网格、贴图、声音）：
    // 这个包可以先借它们
    const modMap = new Map<bigint, Buffer>();
    for (const f of [...newFiles, ...bins.map((b) => b[0]), ...othersOut.map((o) => o[0])]) {
      modMap.set(f.ph, f.data);
    }
    const [freed, lent] = this.freedSlots(modMap, follow, champions);
    this.lentBanks = lent;
    if (freed.length > 0) {
      this.pool = hostPoolFor(this.b).withSlots(freed);
      const mb = freed.reduce((sum, r) => sum + r.slot.usz, 0) / 1e6;
      buildLog.info(
        `${this.label}: ${freed.length} slot(s) its skins no longer use (${mb.toFixed(1)} MB) take its files first`
      );
    }

    // BIN 只按哈希（file 值：路径的 XXH64）指名、不按文本指名的文件
    const unnamed = new Map<bigint, ModFile>();
    for (const f of [...newFiles, ...othersOut.map((o) => o[0])]) {
      if (!modNames.has(f.ph)) unnamed.set(f.ph, f);
    }
    const unnamedHashes = new Set(unnamed.keys());
    for (const data of modBins) {
      for (const [, h] of hashOffsets(data, unnamedHashes)) {
        const f = unnamed.get(h) as ModFile;
        const ext = EXT_OF_MAGIC.get(f.data.subarray(0, 4).toString('latin1')) ?? 'bin';
        modNames.set(h, `#${h.toString(16).padStart(16, '0')}.${ext}`);
      }
    }

    /** 指名 *ph* 的游戏 BIN 的 (WAD, BIN 路径哈希, 字符串)：*wad* 的，和它语言 base WAD 的 */
    const namesOf = (wad: string, ph: bigint): Array<[string, bigint, string]> => {
      const refs: Array<[string, bigint, string]> = [];
      for (const [bPh, s] of binIndex(wad, this.b.slots(wad)[0], () => this.b.check()).get(ph) ?? []) {
        refs.push([wad, bPh, s]);
      }
      const base = this.b.baseWad(wad);
      if (base && wkey(base) !== wkey(wad)) {
        for (const [bPh, s] of binIndex(base, this.b.slots(base)[0], () => this.b.check()).get(ph) ?? []) {
          refs.push([base, bPh, s]);
        }
      }
      return refs;
    };

    // 别的文件：相同字节只写一次
    const groups = new Map<string, Array<[ModFile, string, TocEntry]>>();
    for (const item of othersOut) {
      const key = sha256(item[0].data);
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }
    const gameRefs = new Map<string, [string, bigint]>(); // 指名被移动文件的游戏 BIN
    const toHost: Array<{ data: Buffer; moved: GroupRow[] }> = []; // 没有自己的槽能装下的
    for (const group of groups.values()) {
      this.b.check();
      const data = group[0][0].data;
      const named: GroupRow[] = [];
      for (const item of group) {
        const [f, wad] = item;
        const refs = namesOf(wad, f.ph);
        const name = (refs.length > 0 ? refs[0][2] : null) ?? modNames.get(f.ph) ?? null;
        named.push({ name, f, wad, slot: item[2], refs });
      }
      const inPlace = (f: ModFile, wad: string, slot: TocEntry, thorough = false): boolean => {
        if (blocked.has(slotKey(wad, f.ph))) {
          // 未压缩存的（语音包、音频 bank），没有别的条目共用它的数据：
          // 它的种类允许时原样写（made）
          if (slot.type !== 0 || slot.dup !== 0 || (targets.get(wkey(wad)) as TargetWad).shared.has(slot.off)) {
            return false;
          }
          if (!this.take(wad, f.ph)) return false;
          try {
            this.write(wad, slot, data, `mod|file|${f.ph}`);
            return true;
          } catch (error) {
            if (!isFitLike(error)) throw error;
            this.usedSlots.delete(slotKey(wad, f.ph));
            return false;
          }
        }
        if (this.fits(slot, data) && this.take(wad, f.ph)) {
          try {
            this.write(wad, slot, data, `mod|file|${f.ph}`, 100, thorough);
            return true;
          } catch (error) {
            if (!isFitLike(error)) throw error; // 它压缩后的字节装不下
            this.usedSlots.delete(slotKey(wad, f.ph));
          }
        }
        return false;
      };

      // 什么都不指名的文件留在自己的路径，或干脆不放：没有东西能改指到别处
      for (const row of named) {
        // 自己的槽是它唯一的地方：慢级别也试，然后才放弃
        if (!row.name && !inPlace(row.f, row.wad, row.slot) && !inPlace(row.f, row.wad, row.slot, true)) {
          buildLog.warn(`${this.label}: left out ${row.f.ph.toString(16)}: it does not fit and nothing names it`);
        }
      }
      const moved = named.filter((row) => row.name);
      if (moved.length === 0) continue;
      // 其它：字节只写一次，进装得下它们的最小自有槽（对齐的时间与槽的大小成正比），
      // 否则借一个槽；别的都被改指过去
      let home: GroupRow | null = null;
      const sortedMoved = [...moved].sort(
        (a, b) => a.slot.csz - b.slot.csz || (a.name as string).length - (b.name as string).length
      );
      for (const row of sortedMoved) {
        if (inPlace(row.f, row.wad, row.slot)) {
          home = row;
          break;
        }
      }
      if (home === null) {
        // 自己的槽都装不下：和新文件一起托管，按「稀缺的大槽留给最需要的」顺序
        // （TEX 变成 DDS：借来的槽不是它的大小）
        const payload = isMagic(data, TEX_MAGIC) ? texAsDds(data) ?? data : data;
        toHost.push({ data: payload, moved });
        continue;
      }
      for (const row of moved) {
        if (row.f.ph !== home.f.ph) {
          redirects.set(row.f.ph, home.name as string);
          for (const [refWad, binPh] of row.refs) gameRefs.set(slotKey(refWad, binPh), [refWad, binPh]);
        }
      }
    }

    // 游戏没有的路径上的文件（自定义皮肤自己的网格和贴图）：托管，指名它们的 BIN
    // 被改指过去。字节相同的只写一次；没有东西指名的文件不放
    const newGroups = new Map<string, ModFile[]>();
    for (const f of newFiles) {
      const key = sha256(f.data);
      const list = newGroups.get(key) ?? [];
      list.push(f);
      newGroups.set(key, list);
    }
    const newBins = [...newGroups.values()].filter((g) => isProp(g[0].data));
    this.measure(
      [...newGroups.values()]
        .filter((g) => !isProp(g[0].data) && g.some((f) => modNames.get(f.ph)))
        .map((g) => g[0].data)
    );
    let unnamedCount = 0;
    const hosting: Array<{ data: Buffer; group: ModFile[] | null; moved: GroupRow[] | null }> = [
      ...[...newGroups.values()]
        .filter((g) => !isProp(g[0].data))
        .map((g) => ({ data: g[0].data, group: g, moved: null })),
      ...toHost.map((h) => ({ data: h.data, group: null, moved: h.moved })),
    ];
    hosting.sort((a, b) => compareHostOrder(hostOrder(a.data), hostOrder(b.data)));
    for (const item of hosting) {
      this.b.check();
      if (item.moved !== null) {
        const moved = item.moved;
        const host = this.hostFile(item.data, 'mod|file', moved[0].name as string, null);
        if (host === null) {
          if (moved.length > 1) {
            buildLog.warn(
              `${this.label}: left out ${moved[0].name} and ${moved.length - 1} more (${item.data.length} B): ` +
                'no slot holds them'
            );
          } else {
            buildLog.warn(`${this.label}: left out ${moved[0].name} (${item.data.length} B): no slot holds it`);
          }
          continue;
        }
        for (const row of moved) {
          redirects.set(row.f.ph, host);
          for (const [refWad, binPh] of row.refs) gameRefs.set(slotKey(refWad, binPh), [refWad, binPh]);
        }
        continue;
      }
      const group = item.group as ModFile[];
      const names = group.map((f) => modNames.get(f.ph) ?? null);
      const named = names.filter((n): n is string => n !== null);
      if (named.length === 0) {
        unnamedCount += group.length;
        continue;
      }
      const host = this.hostFile(item.data, 'mod|new', named[0], extOfName(named[0]));
      if (host === null) {
        buildLog.warn(`${this.label}: left out ${named[0]} (${item.data.length} B): no slot holds it`);
        continue;
      }
      for (let i = 0; i < group.length; i++) {
        if (names[i]) redirects.set(group[i].ph, host);
      }
    }
    for (const group of newBins) {
      this.b.check();
      const names = group.map((f) => modNames.get(f.ph) ?? null);
      const named = names.filter((n): n is string => n !== null);
      if (named.length === 0) {
        unnamedCount += group.length;
        continue;
      }
      const data = this.repointed(group[0].data, redirects);
      const host = this.hostFile(data, 'mod|new', named[0], extOfName(named[0]));
      if (host === null) {
        buildLog.warn(`${this.label}: left out ${named[0]} (${data.length} B): no slot holds it`);
        continue;
      }
      for (let i = 0; i < group.length; i++) {
        if (names[i]) redirects.set(group[i].ph, host);
      }
    }
    if (unnamedCount > 0) buildLog.debug(`${this.label}: left out ${unnamedCount} new file(s) nothing names`);

    // mod 自己的 BIN，改指到被移动的文件
    const replaced = new Set<string>();
    for (const [f, wad, slot] of bins) {
      const data = this.repointed(f.data, redirects);
      this.placeBin(wad, f.ph, slot, data);
      replaced.add(slotKey(wad, f.ph));
    }
    // 指名被移动文件的游戏 BIN
    if (redirects.size > 0) {
      const refs = [...gameRefs.values()].sort(
        (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
      );
      for (const [wad, binPh] of refs) {
        if (replaced.has(slotKey(wad, binPh))) continue;
        const [toc] = this.b.slots(wad);
        const slot = toc.get(binPh) as TocEntry;
        let original: Buffer;
        if (this.isMapBin(wad, binPh) && this.mapBin !== null) {
          original = this.mapBin[3];
        } else {
          original = decompress(readSlotBytes(wad, slot));
        }
        const data = this.repointed(original, redirects);
        if (data.equals(original)) continue;
        if (this.isMapBin(wad, binPh)) this.setMapBin(wad, binPh, data);
        else this.placeBin(wad, binPh, slot, data);
        replaced.add(slotKey(wad, binPh));
      }
    }
    this.finish();
    if (this.chunks.length === 0 && !this.mapRebuilt) {
      throw new FitError('none of its files could be placed');
    }
    buildLog.info(`Placed ${this.label}: ${this.chunks.length} slot(s), ${redirects.size} file(s) moved`);
  }

  /**
   * *located*，每个 mod 未压缩存的贴图写成游戏在该路径存的样子（textures.py）：
   * DXT5，同一张图四分之一大小，正好填满它自己的槽。只在这个比槽还大、而游戏
   * 自己的那份是同样宽高的无 mipmap DXT5 时。对应 mods.py:1782。
   */
  private inTheGamesFormat(located: Array<[ModFile, string, TocEntry]>): Array<[ModFile, string, TocEntry]> {
    const out: Array<[ModFile, string, TocEntry]> = [];
    let converted = 0;
    for (const [f, wad, slot] of located) {
      const info = f.data.length > slot.usz && slot.type === 3 ? texInfo(f.data) : null;
      if (info !== null && info.format === TEX_BGRA8 && !info.mipmaps) {
        this.b.check();
        let own: Buffer = Buffer.alloc(0);
        try {
          own = startsWith(readSlotBytes(wad, slot), TEX_HEADER);
        } catch {
          own = Buffer.alloc(0);
        }
        const game = texInfo(own);
        if (
          game !== null &&
          game.width === info.width &&
          game.height === info.height &&
          game.format === TEX_DXT5 &&
          !game.mipmaps
        ) {
          const smaller = bgraTexAsDxt5(f.data, own);
          if (smaller !== null && smaller.length === slot.usz) {
            out.push([f.withData(smaller), wad, slot]);
            converted++;
            continue;
          }
        }
      }
      out.push([f, wad, slot]);
    }
    if (converted > 0) {
      buildLog.info(
        `${this.label}: ${converted} texture(s) stored uncompressed are written in the game's own format (DXT5): ` +
          'they take their own slots'
      );
    }
    return out;
  }

  /**
   * 一个 BIN，把指向被移动文件的引用改到它们现在的位置：路径字符串（任何大小写）、
   * file 哈希（路径的 XXH64）和链接。只有提到它们的对象才重写。对应 mods.py:1817。
   */
  private repointed(data: Buffer, redirects: Map<bigint, string>): Buffer {
    if (redirects.size === 0 || !isProp(data)) return data;
    const pb = PropBin.parse(data);
    const found = pathStrings(data);
    const fileValues = hashOffsets(data, new Set(redirects.keys()));
    // 这个 BIN 指名的被移动文件决定了它的结果：同样的 BIN 同样的移动就不再重写
    const moved = new Set<bigint>();
    for (const [, text] of found) moved.add(pathHash(text));
    for (const [, h] of fileValues) moved.add(h);
    for (const d of pb.dependencies) moved.add(pathHash(d.toString('latin1')));
    const moves: Array<[bigint, string]> = [];
    for (const h of moved) {
      const target = redirects.get(h);
      if (target !== undefined) moves.push([h, target]);
    }
    if (moves.length === 0) return data;
    moves.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const memoKey = `${xxh3_128Hex(data)}|${moves.map(([h, t]) => `${h}:${t}`).join(',')}`;
    const kept = repointedCache.get(memoKey);
    if (kept !== undefined) return kept;
    const out = ModPlacer.repoint(data, pb, found, fileValues, redirects);
    repointedCache.set(memoKey, out);
    return out;
  }

  /** mods.py:1843 */
  private static repoint(
    data: Buffer,
    pb: PropBin,
    found: Array<[number, string]>,
    fileValues: Array<[number, bigint]>,
    redirects: Map<bigint, string>
  ): Buffer {
    // 每个对象的字节在 BIN 里的哪里
    const starts: number[] = [];
    let pos = pb.objects.length > 0 ? data.indexOf(pb.objects[0]) : 0;
    for (const blob of pb.objects) {
      pos = data.indexOf(blob, pos);
      starts.push(pos);
      pos += blob.length;
    }
    const upperBound = (value: number): number => {
      let lo = 0;
      let hi = starts.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= value) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    // 要重写的对象，以及每个里要替换的值的位置
    const hit = new Map<number, number[]>();
    const strings = new Map<string, Buffer>();
    for (const [at, text] of found) {
      const h = pathHash(text);
      const target = redirects.get(h);
      if (target === undefined || target.startsWith('#')) continue;
      strings.set(text.toLowerCase(), Buffer.from(target, 'latin1'));
      const i = upperBound(at) - 1;
      const list = hit.get(i) ?? [];
      list.push(at - 2 - starts[i]);
      hit.set(i, list);
    }
    const files = new Map<bigint, bigint>();
    for (const [at, h] of fileValues) {
      files.set(h, targetHash(redirects.get(h) as string));
      const i = upperBound(at) - 1;
      const list = hit.get(i) ?? [];
      list.push(at - starts[i]);
      hit.set(i, list);
    }
    let changed = false;
    const deps: Buffer[] = [];
    for (const d of pb.dependencies) {
      const lower = d.toString('latin1').toLowerCase();
      let replacement = strings.get(lower) ?? null;
      if (replacement === null) {
        const h = pathHash(d.toString('latin1'));
        const target = redirects.get(h);
        replacement = target === undefined ? null : Buffer.from(target, 'latin1');
      }
      deps.push(replacement ?? d);
      if (replacement !== null) changed = true;
    }
    pb.dependencies = deps;
    const strText = new Map<string, string>();
    for (const [k, v] of strings) strText.set(k, v.toString('latin1'));
    for (const i of [...hit.keys()].filter((i) => i >= 0).sort((a, b) => a - b)) {
      const blob = pb.objects[i];
      const targets = (hit.get(i) as number[]).slice().sort((a, b) => a - b);
      let out = rewritePaths(blob, strings, files, targets);
      if (out === null) {
        // 8 字节的哈希：完整读一遍
        const obj = decodeObject(pb.classes[i], blob);
        let any = false;
        for (const f of obj.fields) any = repointValue(f.value, strText, files) || any;
        if (any) out = encodeObject(obj);
      }
      if (out !== null && !out.equals(blob)) {
        pb.objects[i] = out;
        changed = true;
      }
    }
    return changed ? pb.toBytes() : data;
  }
}

/** 重写过的 BIN（mods.py:588-611，这里只留内存缓存） */
const repointedCache = new Map<string, Buffer>();

/** 路径字符串的扩展名（`name.rsplit(".", 1)[-1].lower()`） */
function extOfName(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1);
  return (base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : base).toLowerCase();
}

/** mods.py:123 `_repoint_value` */
function repointValue(v: Value, strings: Map<string, string>, files: Map<bigint, bigint>): boolean {
  if (v.kind === STRING) {
    const text = (v.data as Buffer).toString('latin1').toLowerCase();
    const replacement = strings.get(text);
    if (replacement !== undefined && replacement) {
      v.data = Buffer.from(replacement, 'latin1');
      return true;
    }
    return false;
  }
  if (v.kind === FILE) {
    const raw = v.data as Buffer;
    const current = raw.length >= 8 ? raw.readBigUInt64LE(0) : 0n;
    const replacement = files.get(current);
    if (replacement !== undefined) {
      const buf = Buffer.alloc(8);
      buf.writeBigUInt64LE(replacement, 0);
      v.data = buf;
      return true;
    }
    return false;
  }
  let hit = false;
  if (CONTAINERS.includes(v.kind) || v.kind === OPTION) {
    for (const item of (v.data as [number, Value[]])[1]) hit = repointValue(item, strings, files) || hit;
  } else if (v.kind === MAP) {
    for (const [k, item] of (v.data as [number, number, Array<[Value, Value]>])[2]) {
      hit = repointValue(k, strings, files) || hit;
      hit = repointValue(item, strings, files) || hit;
    }
  } else if (STRUCTS.includes(v.kind) && v.data !== null) {
    for (const f of (v.data as { fields: Field[] }).fields) hit = repointValue(f.value, strings, files) || hit;
  }
  return hit;
}

/** 包声明了 GameData 吗（gamedata.read_declarations 的 zip 分支，mods.py:1388 调用它） */
export function hasGameData(packagePath: string): boolean {
  let zip: AdmZip;
  try {
    zip = new AdmZip(packagePath);
  } catch {
    return false;
  }
  const names = new Map<string, string>();
  for (const zi of zip.getEntries()) names.set(zi.entryName.replace(/\\/g, '/').toLowerCase(), zi.entryName);
  for (const name of names.keys()) {
    if (name.startsWith('meta/game_data/') && name.split('/').length >= 4) return true;
  }
  const infoName = names.get('meta/info.json');
  if (infoName !== undefined) {
    try {
      const info = JSON.parse((zip.readFile(infoName) as Buffer).toString('utf8').replace(/^\uFEFF/, '')) as {
        Layers?: Record<string, { GameData?: unknown } | null>;
      };
      for (const layer of Object.values(info.Layers ?? {})) {
        if (layer && layer.GameData) return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

// ==================== 注入点（build.ts 的 ModsAdapter） ====================

/**
 * 通用 mod 规则的实现：`PatchBuilder.add` 在皮肤规则放不下时调它。
 * 对应 build.py:1207 的 `_place_mod`（含 `DeferredMisfit` 时的逐个文件重摆）。
 */
export class ModsAdapterImpl implements ModsAdapter {
  /** build.ts 的皮肤路径用它拦住「有 GameData 但还没移植编辑」的包（不能静默丢编辑） */
  hasGameData(packagePath: string): boolean {
    return hasGameData(packagePath);
  }

  place(builder: PatchBuilder, packagePath: string, label: string): Placement {
    const files = readModFiles(packagePath, () => builder.check());
    let placer: ModPlacer | null = null;
    for (const defer of [true, false]) {
      placer = new ModPlacer(builder, new Set(builder.usedPool), new Set(builder.usedSlots), label, defer);
      try {
        placer.place(placer.applyGamedata(packagePath, files));
        break;
      } catch (error) {
        if (!(error instanceof DeferredMisfit)) throw error;
        buildLog.info(`${label}: placed again file by file (${(error as Error).message})`);
        if (!defer) throw error;
      }
    }
    if (placer === null) throw new FitError(`${label}: not placed`);
    return {
      chunks: placer.chunks,
      usedPool: placer.usedPool,
      usedSlots: placer.usedSlots,
      mapBin: placer.mapBin,
      mapRebuilt: placer.mapRebuilt,
    };
  }
}

export const createModsAdapter = (): ModsAdapter => new ModsAdapterImpl();

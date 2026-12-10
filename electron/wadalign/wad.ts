/**
 * WAD v3 归档的读写辅助（移植自 Rose 1.6.0 `injection/wadalign/wad.py`，提交 a9b755cd）。
 *
 * 归档 = 272 字节头 + 目录：每项 32 字节
 *   路径哈希 u64 | 数据偏移 u32 | 压缩大小 u32 | 解压大小 u32 | 类型/标志 | 存储字节的 XXH3_64。
 *
 * 这一层只做「读」和「造形状正确的新字节」：补丁永远不改头与目录，
 * 只把某个槽的 `csz` 个字节换成「同长度、同 XXH3_64、解压后等于目标内容」的
 * `zstd 帧 + skippable 帧 + 填充`（见 `xxh3-align.ts`）。
 *
 * 与 Python 侧的差异：
 *  - zstd 用 Node 内建 `node:zlib`（Electron 42 = Node 24，自带 zstd），
 *    不引入 `zstandard` 原生依赖；Python 的 `stream_reader(read_across_frames=True)`
 *    在这里用 `zstdFrameEnd` 逐帧解压来复刻（WAD 的 type 4 就是多个帧拼接）。
 *  - `make_frame` 的 `size_hint` 在 Node 里没有等价参数（窗口大小按内容自动选），
 *    只保留签名以便和调用方对齐；正确性只取决于「解压回来等于 payload」。
 */

// 打包时全局 Buffer 可能被别的依赖换成 polyfill（feross/buffer），和 zlib/adm-zip 的原生
// Buffer 混用会在 .equals() 处抛「Argument must be a Buffer」：这里固定用 Node 原生的。
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { wadPathHashBigInt } from '../utils/wad-hash';
import { xxh3_128Hex, xxh3_64 } from './xxh3';

export const HEADER_SIZE = 272;
export const ENTRY_SIZE = 32;
export const SKIP_MAGIC = 0x184d2a50;

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 目录项 */
export interface TocEntry {
  idx: number;
  off: number;
  csz: number;
  usz: number;
  ck: bigint;
  type: number;
  dup: number;
}

export type Toc = Map<bigint, TocEntry>;

/** 槽的校验和：存储字节的 XXH3-64（`wad.py:31` 的 `xx3`） */
export const xx3 = (b: Uint8Array): bigint => xxh3_64(b, 0n);

/** 补丁记录用来区分「同校验和、不同字节」的摘要：seeded XXH3-128（`wad.py:36-47`） */
const DIGEST_SEED = 0x526f7365n;

export const contentDigest = (data: Uint8Array): string => xxh3_128Hex(data, DIGEST_SEED);

/** 归档的路径键：小写路径的 XXH64（`wad.py:50`） */
export const pathHash = (filePath: string): bigint => wadPathHashBigInt(filePath);

/**
 * 解压一个槽的存储字节。WAD 的 type 4 是「多个 zstd 帧」拼接，
 * 而补丁写进去的槽是「zstd 帧 + skippable 帧 + 填充」——
 * skippable 帧（magic 0x184D2A50..5F）只是对齐用的，必须跳过，
 * 不能当成内容（Rose 的 zstandard stream_reader 会自动跳过它）。
 */
export function decompress(buf: Uint8Array): Buffer {
  const src = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const parts: Buffer[] = [];
  let at = 0;
  while (at + 4 <= src.length) {
    const magic = src.readUInt32LE(at);
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      // skippable 帧：[magic u32][payload_len u32][payload]
      if (at + 8 > src.length) break;
      at += 8 + src.readUInt32LE(at + 4);
      continue;
    }
    const end = zstdFrameEnd(src.subarray(at));
    if (end === null) break;
    parts.push(zlib.zstdDecompressSync(src.subarray(at, at + end)));
    at += end;
  }
  return Buffer.concat(parts);
}

/**
 * zstd 帧在 *chunk* 起始处的结束偏移；不是完整的帧则返回 null。
 * 只读帧头与各块头，不解压（RFC 8878 §3.1.1），对应 `wad.py:64`。
 */
export function zstdFrameEnd(chunk: Uint8Array): number | null {
  const n = chunk.length;
  if (n < 6) return null;
  for (let i = 0; i < 4; i++) {
    if (chunk[i] !== ZSTD_MAGIC[i]) return null;
  }
  const descriptor = chunk[4];
  if (descriptor & 0x08) return null; // 保留位
  const singleSegment = descriptor & 0x20;
  const fcsFlag = (descriptor >> 6) & 3;
  const dictFlag = descriptor & 3;
  let at = 5;
  if (!singleSegment) at += 1;
  at += [0, 1, 2, 4][dictFlag];
  at += singleSegment ? [1, 2, 4, 8][fcsFlag] : [0, 2, 4, 8][fcsFlag];
  while (true) {
    if (at + 3 > n) return null;
    const header = chunk[at] | (chunk[at + 1] << 8) | (chunk[at + 2] << 16);
    const kind = (header >> 1) & 3;
    if (kind === 3) return null; // 保留
    at += 3 + (kind === 1 ? 1 : header >>> 3);
    if (header & 1) break; // 最后一个块
  }
  if (descriptor & 0x04) at += 4; // 内容校验和
  return at <= n ? at : null;
}

/**
 * 这个槽里是不是我们写过的补丁：一个 zstd 帧后紧跟对齐用的 skippable 帧。
 * 游戏自己的槽只有一个 zstd 帧，后面什么都没有（`wad.py:92`）。
 */
export function holdsPatch(chunk: Uint8Array): boolean {
  const end = zstdFrameEnd(chunk);
  if (end === null || chunk.length - end < 8) return false;
  const magic = chunk[end] | (chunk[end + 1] << 8) | (chunk[end + 2] << 16) | (chunk[end + 3] << 24);
  return magic >= 0x184d2a50 && magic <= 0x184d2a5f;
}

/**
 * 把 *data* 压成 zstd 帧（`wad.py:103`）。
 * `sizeHint` 在 Node 侧没有对应旋钮（窗口按内容自适应），保留参数只是为了和 Rose 的调用点对齐。
 */
export function makeFrame(data: Uint8Array, level = 3, sizeHint?: number): Buffer {
  void sizeHint;
  return zlib.zstdCompressSync(Buffer.from(data), {
    params: {
      [zlib.constants.ZSTD_c_compressionLevel]: level,
      [zlib.constants.ZSTD_c_checksumFlag]: 0,
      [zlib.constants.ZSTD_c_contentSizeFlag]: 1,
    },
  });
}

/** 可复现的填充：SHA-256 计数器流，构建结果可逐字节复现（`wad.py:117`） */
export function detFiller(key: string, n: number): Buffer {
  const out: Buffer[] = [];
  let len = 0;
  for (let i = 0; len < n; i++) {
    const block = crypto.createHash('sha256').update(`${key}|${i}`, 'utf8').digest();
    out.push(block);
    len += block.length;
  }
  return Buffer.concat(out).subarray(0, n);
}

/** `wad.py:162`：解析目录字节 */
export function parseToc(toc: Buffer, count: number): Toc {
  const entries: Toc = new Map();
  for (let i = 0; i < count; i++) {
    const o = i * ENTRY_SIZE;
    const ph = toc.readBigUInt64LE(o);
    entries.set(ph, {
      idx: i,
      off: toc.readUInt32LE(o + 8),
      csz: toc.readUInt32LE(o + 12),
      usz: toc.readUInt32LE(o + 16),
      type: toc[o + 20] & 0xf,
      dup: toc[o + 21],
      ck: toc.readBigUInt64LE(o + 24),
    });
  }
  return entries;
}

/** 内存里的归档的目录（`wad.py:173`） */
export function wadTocData(data: Uint8Array): Toc {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (buf[0] !== 0x52 || buf[1] !== 0x57) throw new Error('not a RW archive');
  const n = buf.readUInt32LE(268);
  return parseToc(buf.subarray(HEADER_SIZE, HEADER_SIZE + n * ENTRY_SIZE), n);
}

/** 归档的头与原始目录字节（`wad.py:181`） */
export function readHeadAndToc(file: string): [Buffer, Buffer] {
  const fd = fs.openSync(file, 'r');
  try {
    return headAndTocOf(fd, file);
  } finally {
    fs.closeSync(fd);
  }
}

/** 已打开的归档：头 + 原始目录（`wad.py:187`） */
export function headAndTocOf(fd: number, name: string): [Buffer, Buffer] {
  const head = Buffer.alloc(HEADER_SIZE);
  const read = fs.readSync(fd, head, 0, HEADER_SIZE, 0);
  if (read < HEADER_SIZE || head[0] !== 0x52 || head[1] !== 0x57) {
    throw new Error(`${name}: not a RW archive`);
  }
  const n = head.readUInt32LE(268);
  const toc = Buffer.alloc(n * ENTRY_SIZE);
  const got = fs.readSync(fd, toc, 0, toc.length, HEADER_SIZE);
  if (got !== toc.length) throw new Error(`${name}: truncated table of contents`);
  return [head, toc];
}

/** 归档的头与解析后的目录（`wad.py:200`） */
export function wadTocFile(file: string): [Buffer, Toc] {
  const [head, toc] = readHeadAndToc(file);
  return [head, parseToc(toc, head.readUInt32LE(268))];
}

/**
 * 目录缓存：目录字节不变就复用解析结果（`wad.py:209`）。
 * 补丁只改槽数据、不改目录，而 Global 的目录有 ~6.8 万项，解析是构建里的大头。
 */
const tocCache = new Map<string, { stamp: string; toc: Toc }>();

export function cachedToc(file: string): Toc {
  const key = path.resolve(file).toLowerCase();
  const [head, raw] = readHeadAndToc(file);
  const stamp = crypto.createHash('sha1').update(head).update(raw).digest('hex');
  const hit = tocCache.get(key);
  if (hit && hit.stamp === stamp) return hit.toc;
  const toc = parseToc(raw, head.readUInt32LE(268));
  tocCache.set(key, { stamp, toc });
  return toc;
}

/** 清掉目录缓存（测试/游戏更新后用） */
export const clearTocCache = (): void => {
  tocCache.clear();
};

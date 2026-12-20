/**
 * 把一个皮肤包摆放进游戏自己的 WAD，产出「就地打补丁」的字节。
 * 移植自 Rose 1.6.0 `injection/wadalign/build.py`（提交 a9b755cd）。
 *
 * 思路（照抄 Rose，别改）：
 *  - 包是 `.zip` / `.fantome`，里面有若干 `WAD/*.wad.client`；
 *  - 每个槽的新字节必须**恰好等于槽的压缩后大小**、**XXH3-64 等于槽原来的校验和**，
 *    并且解压回来正好是目标文件 —— 这是 `ChunkMaker` 用 `xxh3-align` 解出来的；
 *  - 头与目录一个字节都不改；写的时候只改槽的数据区（`patch-store.ts`）。
 *
 * 移植范围（皮肤路径 + 通用 mod 回退的挂载点）：
 *  - 已移植：常量、异常、`pad_prop_exact` / `split_prop` / `pad_bnk_exact` /
 *    `trim_skn_to_fit` / `replace_prop_string_values` / `wwise_hash` /
 *    `retarget_play_actions`、`ChunkMaker`、`read_package`、`PatchBuilder`
 *    （`add` / `_place_skin` / `_place` / `_place_own_bin` / `patch`）、`build_patch`。
 *  - 未移植（在 `mods.ts` 里，通过 `ModsAdapter` 注入）：`_place_mod` 的具体规则
 *    （借 Global 槽、BIN 拆分/重定向、字体/地图 mod、GameData）。
 *    `PatchBuilder` 只持有适配器，不 import `mods.ts`，避免循环依赖。
 *  - 未移植：plans（放置缓存）、objindex（对象索引）、gamedata（YAML 编辑）。
 *    本项目皮肤包没有 GameData，且 `plans`/`index_dir` 传 null，行为等价。
 */

// 打包时全局 Buffer 可能被别的依赖换成 polyfill（feross/buffer），和 zlib/adm-zip 的原生
// Buffer 混用会在 .equals() 处抛「Argument must be a Buffer」：这里固定用 Node 原生的。
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import {
  cachedToc,
  contentDigest,
  decompress,
  detFiller,
  holdsPatch,
  makeFrame,
  pathHash,
  readHeadAndToc,
  SKIP_MAGIC,
  wadTocData,
  xx3,
  type Toc,
  type TocEntry,
} from './wad';
import { chooseConstruction, prefixBudget, solveXxh3_64AtBlock, solveXxh3_64Suffix } from './xxh3-align';
import { dummyEntryCost, PropBin, PropError } from './propbin';
import type { Patch, SlotPatch, WadPatch } from './types';

// ==================== 常量（build.py:69-127） ====================

/** Global.wad.client 里 TFT/Loot 的闲置槽，BIN/大文件借它们落脚 */
export const GLOBAL_BORROW_SLOTS: readonly string[] = [
  'ASSETS/UX/TFT/Mograph/Playbooks/Champions/Legend_FullScreen_AurelionSol_2048.tex',
  'ASSETS/UX/TFT/Mograph/Playbooks/Champions/Legend_FullScreen_TwistedFate_2048.tex',
  'ASSETS/UX/TFT/Mograph/Playbooks/Champions/Legend_FullScreen_TahmKench_2048.tex',
  'ASSETS/UX/TFT/Mograph/Playbooks/Champions/Legend_FullScreen_LeeSin_2048.tex',
  'ASSETS/UX/TFT/Mograph/Playbooks/Champions/Legend_FullScreen_Caitlyn_2048.tex',
  'ASSETS/Maps/Particles/TFT/Booms/UnboundLeblanc_Coven/PetStyleTwoLeblanc_Coven_Boom_AlterEgo.skn',
  'ASSETS/Maps/Particles/TFT/Booms/Chibi_Leesin_DragonFist/PetChibiLeeSin_DragonFist_Boom_ANM2.skn',
  'ASSETS/Maps/Particles/TFT/Zooms/Portal2_Worlds2025/TFT_Portal2_Worlds2025_Yunara_Ani_ZoomArrive.skn',
  'ASSETS/Loot/Companions/Ghosty/Loot_Ghosty_Sentinel_Sentinel1_Tier1.tex',
  'ASSETS/Loot/Companions/Buglet/Loot_Buglet_Sentinel_Sentinel1_Tier1.tex',
  'ASSETS/Loot/Companions/Gargoyle/Loot_Gargoyle_Sentinel_Sentinel1_Tier1.tex',
  'ASSETS/Loot/Companions/SGPig/Loot_SGPig_Lovestruck_Tier3.tex',
  'ASSETS/Loot/Companions/SGPig/Loot_SGPig_Firecracker_Tier3.tex',
  'ASSETS/Loot/Companions/SGPig/Loot_SGPig_Fuwa_Tier3.tex',
];

/** 每张地图上「这一局不会播」的 _events.bnk 槽，借给放不进英雄 WAD 的事件 bank */
export const MAP_EVENTS_DONORS: Record<number, ReadonlyArray<readonly [string, string]>> = {
  11: [
    ['Maps/Shipping/Map11.wad.client', 'assets/sounds/wwise2016/sfx/shared/mode_ruby_global_sfx_events.bnk'],
    ['Maps/Shipping/Map11.wad.client', 'assets/sounds/wwise2016/sfx/shared/items_sightward_skin09_events.bnk'],
    ['Maps/Shipping/Map11.wad.client', 'assets/sounds/wwise2016/sfx/shared/env_map11_bloom2025_events.bnk'],
  ],
  12: [
    ['Maps/Shipping/Map12.wad.client', 'assets/sounds/wwise2016/sfx/shared/mode_jade_sfx_events.bnk'],
    ['Maps/Shipping/Map12.wad.client', 'assets/sounds/wwise2016/sfx/shared/mode_slime2018_sfx_events.bnk'],
    ['Maps/Shipping/Map12.wad.client', 'assets/sounds/wwise2016/sfx/shared/items_sightward_skin09_events.bnk'],
    ['Maps/Shipping/Map12.wad.client', 'assets/sounds/wwise2016/sfx/shared/env_map11_bloom2025_events.bnk'],
    ['Maps/Shipping/Map12.wad.client', 'assets/sounds/wwise2016/sfx/shared/env_map14_sfx_events.bnk'],
  ],
};

/** 每张地图上未被占用的 _events.bnk 槽，借给包的共享 bank（路径长度必须相同才能原地换串） */
export const SHARED_BANK_DONORS: Record<number, ReadonlyArray<readonly [string, string]>> = {
  11: [['Maps/Shipping/Map11.wad.client', 'assets/sounds/wwise2016/sfx/shared/mus_map11_seasonal_25s1_boba_events.bnk']],
  12: [['Maps/Shipping/Map12.{locale}.wad.client', 'assets/sounds/wwise2016/vo/en_us/shared/npc_map12_bilgewater_vo_events.bnk']],
};

export const VO_LOCALES = [
  'fr_FR', 'de_DE', 'es_ES', 'it_IT', 'ko_KR', 'ja_JP', 'zh_CN', 'pt_BR', 'ru_RU', 'pl_PL', 'tr_TR',
] as const;

export const SKN_MAGIC = Buffer.from([0x33, 0x22, 0x11, 0x00]);

// ==================== 异常（build.py:130-144） ====================

/** 对应 Python 的 `ValueError`：这份内容放不进这个槽 / 这个槽不适合它 */
export class FitError extends Error {}
/** 包本身放不进游戏：对应 Python `PackageError(ValueError)` */
export class PackageError extends FitError {}
/** 包里没有英雄的 skin0.bin（是自定义 mod） */
export class NotASkin extends PackageError {}
/** 构建被叫停（注入在阈值处要文件了） */
export class BuildCancelled extends Error {}
/** 游戏 WAD 里还留着没人知道怎么撤的补丁 */
export class GameFilesPatched extends FitError {}

/** 日志：默认走 console，Electron 侧可替换成项目日志 */
export const buildLog = {
  debug: (...args: unknown[]): void => console.debug('[WADALIGN]', ...args),
  info: (...args: unknown[]): void => console.info('[WADALIGN]', ...args),
  warn: (...args: unknown[]): void => console.warn('[WADALIGN]', ...args),
};

// ==================== 纯函数（build.py:149-451） ====================

/**
 * 用合法的 dummy PROP 对象把 BIN 填充到**精确**的 targetSize（build.py:149）。
 * dummy 的路径从 dummyIndex 开始编号，链接在一起的两个 BIN 不会撞对象。
 */
export function padPropExact(rawBin: Buffer, targetSize: number, dummyIndex = 100): Buffer {
  if (rawBin.length === targetSize) return rawBin;
  if (rawBin.length > targetSize) {
    throw new FitError(`PROP bin (${rawBin.length} B) exceeds slot usz (${targetSize} B)`);
  }
  const pb = PropBin.parse(rawBin);
  const need = targetSize - pb.toBytes().length;
  const overhead = dummyEntryCost(0);
  if (need < overhead) {
    throw new FitError(`PROP bin needs ${need} B pad (min dummy is ${overhead} B)`);
  }
  const maxStr = 65_500;
  const maxPer = overhead + maxStr;
  const k = Math.ceil(need / maxPer);
  let rem = need - overhead * k;
  for (let i = 0; i < k; i++) {
    const slen = Math.min(maxStr, rem);
    rem -= slen;
    pb.appendDummy(slen, dummyIndex + i);
  }
  const out = pb.toBytes();
  if (out.length !== targetSize) {
    throw new FitError(`padded PROP is ${out.length} B, expected ${targetSize} B`);
  }
  PropBin.parse(out);
  return out;
}

/**
 * 把 BIN 切成 `parts` 份，按大小均衡（build.py:179）。
 * 第一份保留依赖；用 stub 按顺序链接，加载出来的对象与顺序和原文件一致。
 */
export function splitProp(rawBin: Buffer, parts: number): Buffer[] {
  if (parts === 1) return [rawBin];
  const pb = PropBin.parse(rawBin);
  if (pb.objectCount < parts) {
    throw new FitError(`${pb.objectCount} objects cannot make ${parts} parts`);
  }
  const sizes = pb.objects.map((o) => o.length + 8);
  const total = sizes.reduce((a, b) => a + b, 0);
  const cuts = [0];
  let run = 0;
  let k = 1;
  for (let i = 0; i < sizes.length; i++) {
    if (k < parts && run >= (total * k) / parts && i > cuts[cuts.length - 1]) {
      cuts.push(i);
      k++;
    }
    run += sizes[i];
  }
  while (cuts.length < parts) {
    cuts.push(Math.max(cuts[cuts.length - 1] + 1, pb.objectCount - (parts - cuts.length)));
  }
  cuts.push(pb.objectCount);
  const out: Buffer[] = [];
  for (let n = 0; n < cuts.length - 1; n++) {
    const a = cuts[n];
    const b = cuts[n + 1];
    const part = new PropBin(
      pb.version,
      n === 0 ? pb.dependencies : [],
      pb.classes.slice(a, b),
      pb.objects.slice(a, b)
    );
    out.push(part.toBytes());
  }
  const merged = PropBin.parse(out[0]);
  for (const extra of out.slice(1)) {
    const p = PropBin.parse(extra);
    merged.classes.push(...p.classes);
    merged.objects.push(...p.objects);
  }
  if (!merged.toBytes().equals(rawBin)) {
    throw new FitError('split parts do not add back up to the BIN');
  }
  return out;
}

/** 把 Wwise .bnk 用 BKHD 里的零字节填充到精确大小（build.py:216） */
export function padBnkExact(rawBnk: Buffer, targetSize: number): Buffer {
  const need = targetSize - rawBnk.length;
  if (need === 0) return rawBnk;
  if (need < 0) throw new FitError(`BNK (${rawBnk.length} B) exceeds slot usz (${targetSize} B)`);
  if (rawBnk.length < 8 || !rawBnk.subarray(0, 4).equals(Buffer.from('BKHD'))) {
    throw new FitError('invalid Wwise .bnk header (expected BKHD)');
  }
  const bkhdSize = rawBnk.readUInt32LE(4);
  const bkhdEnd = 8 + bkhdSize;
  if (bkhdEnd > rawBnk.length) {
    throw new FitError(`truncated BKHD chunk (${bkhdEnd} > ${rawBnk.length})`);
  }
  return Buffer.concat([
    rawBnk.subarray(0, 4),
    u32(bkhdSize + need),
    rawBnk.subarray(8, bkhdEnd),
    Buffer.alloc(need),
    rawBnk.subarray(bkhdEnd),
  ]);
}

/** 把 SKN v4.x 的最后一个「有几何的子网格」清零，使加上零几何标记后能塞进 targetUsz（build.py:242） */
export function trimSknToFit(skn: Buffer, targetUsz: number): Buffer {
  if (skn.length <= targetUsz) return Buffer.concat([skn, Buffer.alloc(targetUsz - skn.length)]);
  const magic = skn.readUInt32LE(0);
  const major = skn.readUInt16LE(4);
  const minor = skn.readUInt16LE(6);
  if (magic !== 0x00112233 || major < 4) {
    throw new FitError(`unsupported SKN version ${major}.${minor} (${magic.toString(16)})`);
  }
  const nsub = skn.readUInt32LE(8);
  interface Sub {
    name: Buffer;
    sv: number;
    nv: number;
    si: number;
    ni: number;
  }
  const subs: Sub[] = [];
  let pos = 12;
  for (let i = 0; i < nsub; i++) {
    const name = skn.subarray(pos, pos + 64);
    subs.push({
      name,
      sv: skn.readUInt32LE(pos + 64),
      nv: skn.readUInt32LE(pos + 68),
      si: skn.readUInt32LE(pos + 72),
      ni: skn.readUInt32LE(pos + 76),
    });
    pos += 80;
  }
  const flags = skn.readUInt32LE(pos);
  let nidx = skn.readUInt32LE(pos + 4);
  let nvert = skn.readUInt32LE(pos + 8);
  const vtxSize = skn.readUInt32LE(pos + 12);
  const vtxType = skn.readUInt32LE(pos + 16);
  const bbox = skn.subarray(pos + 20, pos + 60);
  const dataOff = pos + 60;
  const idxBytes = nidx * 2;
  const vtxBytes = nvert * vtxSize;
  if (dataOff + idxBytes + vtxBytes > skn.length) throw new FitError('SKN buffer layout mismatch');
  const tail = skn.subarray(dataOff + idxBytes + vtxBytes);

  let lastGeo: number | null = null;
  for (let i = nsub - 1; i >= 0; i--) {
    if (subs[i].nv > 0) {
      lastGeo = i;
      break;
    }
  }
  if (lastGeo === null) throw new FitError('SKN has no geometry submesh to trim');
  const last = subs[lastGeo];
  if (last.sv + last.nv !== nvert || last.si + last.ni !== nidx) {
    throw new FitError(`last geometry submesh ${lastGeo} is not at buffer end`);
  }
  // 先记下「最后一个有几何的子网格」的起点（裁掉它之后缓冲区就到这里），再清零
  const newNidx = last.si;
  const newNvert = last.sv;
  last.sv = 0;
  last.nv = 0;
  last.si = 0;
  last.ni = 0;

  const parts: Buffer[] = [u32(magic), u16(major), u16(minor), u32(nsub)];
  for (const s of subs) {
    parts.push(s.name, u32(s.sv), u32(s.nv), u32(s.si), u32(s.ni));
  }
  parts.push(u32(flags), u32(newNidx), u32(newNvert), u32(vtxSize), u32(vtxType), bbox);
  parts.push(skn.subarray(dataOff, dataOff + newNidx * 2));
  parts.push(skn.subarray(dataOff + idxBytes, dataOff + idxBytes + newNvert * vtxSize));
  parts.push(tail);
  let out = Buffer.concat(parts);
  if (out.length > targetUsz) {
    throw new FitError(`SKN still ${out.length} B after trimming submesh ${lastGeo} (target ${targetUsz} B)`);
  }
  out = Buffer.concat([out, Buffer.alloc(targetUsz - out.length)]);
  return out;
}

/** 把 BIN 里写死的路径字符串（大小写不敏感）换成新路径（build.py:299） */
export function replacePropStringValues(rawBin: Buffer, replacements: Map<string, string>): Buffer {
  const pb = PropBin.parse(rawBin);
  const lowMap = new Map<string, string>();
  for (const [k, v] of replacements) lowMap.set(k.toLowerCase(), v);

  pb.dependencies = pb.dependencies.map((d) => {
    const ds = d.toString('latin1');
    const rep = lowMap.get(ds.toLowerCase());
    return rep === undefined ? d : Buffer.from(rep, 'latin1');
  });

  const keyBytes = [...lowMap.keys()].map((k) => Buffer.from(k, 'latin1'));
  for (let idx = 0; idx < pb.objects.length; idx++) {
    const blob = pb.objects[idx];
    const lowBlob = blob.toString('latin1').toLowerCase();
    if (keyBytes.some((kb) => lowBlob.includes(kb.toString('latin1')))) {
      pb.objects[idx] = patchBlobStrings(blob, pb.classes[idx], lowMap);
    }
  }
  const out = pb.toBytes();
  PropBin.parse(out);
  return out;
}

/** 走一个 PROP 对象 blob，替换匹配的字符串并重算外层 u32 长度（build.py:323） */
function patchBlobStrings(blob: Buffer, clsHash: number, lowMap: Map<string, string>): Buffer {
  const out: Buffer[] = [blob.subarray(0, 6)];
  const propCount = blob.readUInt16LE(4);
  let pos = 6;
  for (let i = 0; i < propCount; i++) {
    const nh = blob.subarray(pos, pos + 4);
    const nhVal = blob.readUInt32LE(pos);
    const tid = blob[pos + 4];
    pos += 5;
    const effTid = tid === 17 && clsHash === 0xff9d3409 && nhVal === 0x8d39bde6 ? 18 : tid;
    const [valBytes, next] = patchValue(blob, pos, effTid, lowMap);
    out.push(nh, Buffer.from([tid]), valBytes);
    pos = next;
  }
  if (pos !== blob.length) {
    throw new FitError(`string walker ended at ${pos}, expected ${blob.length}`);
  }
  return Buffer.concat(out);
}

const PATCH_FIXED: Record<number, number> = {
  0: 0, 1: 1, 2: 1, 3: 1, 4: 2, 5: 2, 6: 4, 7: 4, 8: 8, 9: 8,
  10: 4, 11: 8, 12: 12, 13: 16, 14: 64, 15: 4, 17: 4, 18: 8,
  0x84: 4, 0x87: 1,
};

function patchValue(
  blob: Buffer,
  pos: number,
  tid: number,
  lowMap: Map<string, string>
): [Buffer, number] {
  if (tid in PATCH_FIXED) {
    const n = PATCH_FIXED[tid];
    return [blob.subarray(pos, pos + n), pos + n];
  }
  if (tid === 0x10) {
    const ln = blob.readUInt16LE(pos);
    const s = blob.subarray(pos + 2, pos + 2 + ln).toString('latin1');
    const rep = lowMap.get(s.toLowerCase());
    if (rep !== undefined) {
      const rb = Buffer.from(rep, 'latin1');
      return [Buffer.concat([u16(rb.length), rb]), pos + 2 + ln];
    }
    return [blob.subarray(pos, pos + 2 + ln), pos + 2 + ln];
  }
  if (tid === 0x80 || tid === 0x81) {
    const elemT = blob[pos];
    const sz = blob.readUInt32LE(pos + 1);
    const cnt = blob.readUInt32LE(pos + 5);
    const end = pos + 5 + sz;
    let cur = pos + 9;
    const body: Buffer[] = [u32(cnt)];
    for (let i = 0; i < cnt; i++) {
      const [eb, next] = patchValue(blob, cur, elemT, lowMap);
      body.push(eb);
      cur = next;
    }
    if (cur !== end) throw new FitError(`list walk mismatch ${cur} != ${end}`);
    const bodyBuf = Buffer.concat(body);
    return [Buffer.concat([Buffer.from([elemT]), u32(bodyBuf.length), bodyBuf]), end];
  }
  if (tid === 0x82 || tid === 0x83) {
    const cls = blob.readUInt32LE(pos);
    if (tid === 0x82 && cls === 0) return [blob.subarray(pos, pos + 4), pos + 4];
    const sz = blob.readUInt32LE(pos + 4);
    const fcnt = blob.readUInt16LE(pos + 8);
    const end = pos + 8 + sz;
    let cur = pos + 10;
    const body: Buffer[] = [u16(fcnt)];
    for (let i = 0; i < fcnt; i++) {
      const nh = blob.subarray(cur, cur + 4);
      const ft = blob[cur + 4];
      cur += 5;
      const [vb, next] = patchValue(blob, cur, ft, lowMap);
      body.push(nh, Buffer.from([ft]), vb);
      cur = next;
    }
    if (cur !== end) throw new FitError(`struct walk mismatch ${cur} != ${end}`);
    const bodyBuf = Buffer.concat(body);
    return [Buffer.concat([u32(cls), u32(bodyBuf.length), bodyBuf]), end];
  }
  if (tid === 0x85) {
    const elemT = blob[pos];
    const present = blob[pos + 1];
    if (!present) return [blob.subarray(pos, pos + 2), pos + 2];
    const [vb, end] = patchValue(blob, pos + 2, elemT, lowMap);
    return [Buffer.concat([Buffer.from([elemT, present]), vb]), end];
  }
  if (tid === 0x86) {
    const kt = blob[pos];
    const vt = blob[pos + 1];
    const sz = blob.readUInt32LE(pos + 2);
    const cnt = blob.readUInt32LE(pos + 6);
    const end = pos + 6 + sz;
    let cur = pos + 10;
    const body: Buffer[] = [u32(cnt)];
    for (let i = 0; i < cnt; i++) {
      const [kb, n1] = patchValue(blob, cur, kt, lowMap);
      const [vb, n2] = patchValue(blob, n1, vt, lowMap);
      body.push(kb, vb);
      cur = n2;
    }
    if (cur !== end) throw new FitError(`map walk mismatch ${cur} != ${end}`);
    const bodyBuf = Buffer.concat(body);
    return [Buffer.concat([Buffer.from([kt, vt]), u32(bodyBuf.length), bodyBuf]), end];
  }
  throw new PropError(`unsupported PROP type ${tid.toString(16)} at ${pos}`);
}

/** Wwise 32 位 FNV-1 哈希（小写 bank 主干名；注意不是 FNV-1a） */
export function wwiseHash(name: string): number {
  let h = 2166136261;
  for (const b of Buffer.from(name.toLowerCase(), 'ascii')) {
    h = Math.imul(h, 16777619) ^ b;
    h >>>= 0;
  }
  return h >>> 0;
}

/** 把 bank 里指名的 Play action 改指 newId，返回改了几个（build.py:423） */
export function retargetPlayActions(bnk: Buffer, start: number, oldId: number, newId: number): number {
  const oldBuf = u32(oldId);
  let renamed = 0;
  let q = start;
  while (q + 8 <= bnk.length) {
    const size = bnk.readUInt32LE(q + 4);
    if (bnk.subarray(q, q + 4).equals(Buffer.from('HIRC'))) {
      const end = q + 8 + size;
      let p = q + 12;
      const count = bnk.readUInt32LE(q + 8);
      for (let i = 0; i < count; i++) {
        const objType = bnk[p];
        const bodySize = bnk.readUInt32LE(p + 1);
        const body = p + 5;
        if (
          objType === 3 &&
          bodySize >= 14 &&
          bnk[body + 4] === 0x03 &&
          bnk[body + 5] === 0x04 &&
          bnk.subarray(body + bodySize - 8, body + bodySize - 4).equals(oldBuf)
        ) {
          u32(newId).copy(bnk, body + bodySize - 8);
          renamed++;
        }
        p = body + bodySize;
      }
      if (p !== end) throw new FitError(`HIRC objects end at ${p}, chunk at ${end}`);
    }
    q += 8 + size;
  }
  if (q !== bnk.length) throw new FitError(`bank sections end at ${q}, file at ${bnk.length}`);
  return renamed;
}

const u16 = (v: number): Buffer => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v, 0);
  return b;
};
const u32 = (v: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0, 0);
  return b;
};

// ==================== 对齐的 chunk（build.py:459-700） ====================

const MEMORY_LIMIT = 256 * 1024 * 1024;
const memoryCache = new Map<string, { aligned: Buffer | null; level: number; text: string }>();
let memoryBytes = 0;

const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

/**
 * 把 payload 变成「精确 csz 字节、XXH3-64 等于槽校验和」的 chunk。
 * 字节排布：zstd 帧 + skippable 帧 + 填充（filler 只被校验和读到）。
 */
export class ChunkMaker {
  /** 每次压缩前调用；构建被叫停时抛 BuildCancelled */
  check: () => void = () => {};

  constructor(private readonly cacheDir: string | null = null) {}

  private memoryKey(payload: Buffer, slot: TocEntry, key: string, minLevel: number, zeroFiller: boolean, maxLevel: number): string {
    const h = crypto.createHash('sha256');
    const parts = [
      Buffer.from(key, 'utf8'),
      Buffer.from(`${minLevel}-${maxLevel}`, 'utf8'),
      Buffer.from([zeroFiller ? 0x7a : 0x64]),
      Buffer.from(`${slot.csz}:${slot.usz}:${slot.ck.toString(16)}`, 'utf8'),
      crypto.createHash('sha256').update(payload).digest(),
    ];
    for (const part of parts) {
      const len = Buffer.alloc(4);
      len.writeUInt32LE(part.length, 0);
      h.update(len).update(part);
    }
    return h.digest('hex');
  }

  /**
   * payload 作为槽的精确字节（build.py:542）。
   * 抛 FitError：压缩后的字节塞不进这个槽。
   */
  aligned(
    payload: Buffer,
    slot: TocEntry,
    key: string,
    minLevel = 3,
    zeroFiller = false,
    maxLevel = 22,
    sizeHint?: number
  ): [Buffer, number, string] {
    const mkey = this.memoryKey(payload, slot, key, minLevel, zeroFiller, maxLevel);
    const hit = memoryCache.get(mkey);
    if (hit) {
      if (hit.aligned === null) throw new FitError(hit.text);
      memoryCache.delete(mkey);
      memoryCache.set(mkey, hit);
      return [hit.aligned, hit.level, `${hit.text}, in memory`];
    }
    try {
      const result = this.alignedUncached(payload, slot, key, minLevel, zeroFiller, maxLevel, sizeHint);
      this.memoryPut(mkey, { aligned: result[0], level: result[1], text: result[2] });
      return result;
    } catch (error) {
      this.memoryPut(mkey, { aligned: null, level: 0, text: (error as Error).message });
      throw error;
    }
  }

  private memoryPut(key: string, value: { aligned: Buffer | null; level: number; text: string }): void {
    if (memoryCache.has(key)) return;
    memoryCache.set(key, value);
    memoryBytes += value.aligned?.length ?? 0;
    while (memoryBytes > MEMORY_LIMIT && memoryCache.size > 0) {
      const oldest = memoryCache.keys().next().value as string;
      const old = memoryCache.get(oldest);
      memoryCache.delete(oldest);
      memoryBytes -= old?.aligned?.length ?? 0;
    }
  }

  private alignedUncached(
    payload: Buffer,
    slot: TocEntry,
    key: string,
    minLevel: number,
    zeroFiller: boolean,
    maxLevel: number,
    sizeHint?: number
  ): [Buffer, number, string] {
    const budget = prefixBudget(slot.csz);
    let frame: Buffer | null = null;
    let usedLevel = minLevel;
    let cand = Buffer.alloc(0);
    const levels = zeroFiller
      ? [...new Set([minLevel, ...[6, 9, 14, 19, 22].filter((lv) => minLevel < lv && lv <= maxLevel)])].sort((a, b) => a - b)
      : Array.from({ length: maxLevel - minLevel + 1 }, (_, i) => minLevel + i);
    for (const level of levels) {
      this.check();
      cand = makeFrame(payload, level, sizeHint);
      if (cand.length + 8 <= budget) {
        frame = cand;
        usedLevel = level;
        break;
      }
    }
    if (frame === null) {
      throw new FitError(
        `${key}: compressed payload (${cand.length + 8} B at lv${maxLevel}) exceeds slot budget ${budget} B (csz ${slot.csz})`
      );
    }
    const prefix = Buffer.concat([frame, u32(SKIP_MAGIC), u32(slot.csz - frame.length - 8)]);
    const mode = chooseConstruction(prefix.length, slot.csz);
    if (mode === null) throw new FitError(`${key}: no closed-form window for csz ${slot.csz}`);
    const need = slot.csz - prefix.length;
    const filler = zeroFiller ? Buffer.alloc(need) : detFiller(key, need);
    const solved = Buffer.from(solveXxh3_64Suffix(prefix, slot.csz, slot.ck, filler));
    if (xx3(solved) !== slot.ck) throw new FitError(`${key}: aligned digest mismatch`);
    if (!decompress(solved).equals(payload)) throw new FitError(`${key}: aligned chunk decompression mismatch`);
    return [solved, usedLevel, mode];
  }

  /** 未压缩（type 0）槽：文件 + 零填充，在最后 1 KiB 块里解 32 字节命中校验和（build.py:622） */
  alignedRaw(data: Buffer, slot: TocEntry, key: string): Buffer {
    const size = slot.csz;
    if (slot.type !== 0 || slot.usz !== size) throw new FitError(`${key}: not an uncompressed slot`);
    if (data.length + 2048 > size) {
      throw new FitError(`${key}: ${data.length} B leave no room in an uncompressed slot of ${size} B`);
    }
    const out = Buffer.from(solveXxh3_64Suffix(data, size, slot.ck, Buffer.alloc(size - data.length)));
    if (xx3(out) !== slot.ck || !out.subarray(0, data.length).equals(data)) {
      throw new FitError(`${key}: uncompressed slot alignment mismatch`);
    }
    return out;
  }

  /** 未压缩槽里的 Wwise bank：BKHD 里补零，32 字节解在填充里（build.py:637） */
  alignedRawBnk(rawBnk: Buffer, slot: TocEntry, targetPath: string | null, key: string): Buffer {
    const size = slot.csz;
    if (slot.type !== 0 || slot.usz !== size) throw new FitError(`${key}: not an uncompressed slot`);
    const bnk = Buffer.from(rawBnk);
    if (bnk.length < 16 || !bnk.subarray(0, 4).equals(Buffer.from('BKHD'))) {
      throw new FitError(`${key}: invalid Wwise .bnk header`);
    }
    const bkhdEnd = 8 + bnk.readUInt32LE(4);
    if (bkhdEnd > bnk.length) throw new FitError(`${key}: truncated BKHD chunk (${bkhdEnd} > ${bnk.length})`);
    if (targetPath !== null) {
      const newId = wwiseHash(path.parse(targetPath).name);
      const oldId = bnk.readUInt32LE(12);
      if (newId !== oldId) {
        u32(newId).copy(bnk, 12);
        retargetPlayActions(bnk, bkhdEnd, oldId, newId);
      }
    }
    const need = size - bnk.length;
    const block = Math.ceil(bkhdEnd / 1024);
    if (need < 0 || (block + 1) * 1024 > bkhdEnd + need || block >= Math.floor((size - 1) / 1024)) {
      throw new FitError(`${key}: ${bnk.length} B leave no room in an uncompressed slot of ${size} B`);
    }
    const padded = padBnkExact(bnk, size);
    const out = Buffer.from(solveXxh3_64AtBlock(padded, slot.ck, block));
    const at = block * 1024;
    if (
      xx3(out) !== slot.ck ||
      !out.subarray(0, at).equals(padded.subarray(0, at)) ||
      !out.subarray(at + 128).equals(padded.subarray(at + 128))
    ) {
      throw new FitError(`${key}: uncompressed bank alignment mismatch`);
    }
    return out;
  }

  /** 把 Wwise bank 放进 zstd 的 .bnk 槽（必要时按新文件名改 bank id），返回 [字节, 级别, 说明]（build.py:673） */
  alignedBnk(rawBnk: Buffer, slot: TocEntry, targetPath: string, key: string): [Buffer, number, string] {
    if (slot.type !== 3) throw new FitError(`${key}: expected a zstd (type 3) slot`);
    const bnk = Buffer.from(rawBnk);
    if (bnk.length < 16 || !bnk.subarray(0, 4).equals(Buffer.from('BKHD'))) {
      throw new FitError(`${key}: invalid Wwise .bnk header`);
    }
    const bkhdEnd = 8 + bnk.readUInt32LE(4);
    if (bkhdEnd > bnk.length) throw new FitError(`${key}: truncated BKHD chunk (${bkhdEnd} > ${bnk.length})`);
    const newId = wwiseHash(path.parse(targetPath).name);
    const oldId = bnk.readUInt32LE(12);
    let renamed = 0;
    if (newId !== oldId) {
      u32(newId).copy(bnk, 12);
      renamed = retargetPlayActions(bnk, bkhdEnd, oldId, newId);
    }
    const padded = padBnkExact(bnk, slot.usz);
    const [aligned, level, mode] = this.aligned(padded, slot, key);
    return [aligned, level, `${mode}, ${renamed} play actions renamed`];
  }
}

// ==================== 包（build.py:758-801） ====================

export interface SkinPackage {
  /** 包里的 WAD 名推出来的英雄（Ziggs）；注意游戏里的大小写 */
  champion: string;
  /** 路径哈希 → (WAD 名, 解压后的字节) */
  modFiles: Map<bigint, [string, Buffer]>;
}

/** 读一个皮肤包：里面所有 `WAD/*.wad.client` 的条目（build.py:758） */
export function readPackage(packagePath: string): SkinPackage {
  interface WadEntry {
    rank: number;
    layer: string;
    name: string;
  }
  const entries: WadEntry[] = [];
  const wads: Array<[string, Buffer, Toc]> = [];
  let zip: AdmZip;
  try {
    zip = new AdmZip(packagePath);
  } catch (error) {
    throw new PackageError(`${path.basename(packagePath)}: not a readable skin package (${(error as Error).message})`);
  }
  try {
    for (const entry of zip.getEntries()) {
      const name = entry.entryName;
      if (!name.toLowerCase().endsWith('.wad.client')) continue;
      const parts = name.replace(/\\/g, '/').split('/');
      const folder = parts.length > 1 ? parts[0].toLowerCase() : 'wad';
      const layer = folder === 'wad' ? 'base' : folder.startsWith('wad_') ? folder.slice(4) : folder;
      entries.push({ rank: layer === 'base' ? 0 : 1_000_000, layer, name });
    }
    entries.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.layer !== b.layer ? (a.layer < b.layer ? -1 : 1) : a.name < b.name ? -1 : 1));
    for (const e of entries) {
      const raw = zip.readFile(e.name);
      if (!raw) continue;
      wads.push([path.basename(e.name), raw, wadTocData(raw)]);
    }
  } catch (error) {
    if (error instanceof PackageError) throw error;
    throw new PackageError(`${path.basename(packagePath)}: not a readable skin package (${(error as Error).message})`);
  }

  const hashes = new Set<bigint>();
  for (const [, , toc] of wads) for (const hash of toc.keys()) hashes.add(hash);

  let champion: string | null = null;
  for (const [wname] of wads) {
    const name = wname.split('.')[0];
    if (hashes.has(pathHash(`data/characters/${name}/skins/skin0.bin`))) {
      champion = name;
      break;
    }
  }
  if (champion === null) {
    throw new NotASkin(
      `${path.basename(packagePath)}: no champion's skin0.bin in it (${wads.map((w) => w[0]).join(', ') || 'no WAD'})`
    );
  }

  const modFiles = new Map<bigint, [string, Buffer]>();
  for (const [wname, raw, toc] of wads) {
    for (const [ph, entry] of toc) {
      modFiles.set(ph, [wname, readEntry(raw, entry)]);
    }
  }
  return { champion, modFiles };
}

/** 目录条目的字节（zstd 的解压，type 4 = 多帧） */
export function readEntry(raw: Buffer, entry: TocEntry): Buffer {
  const chunk = raw.subarray(entry.off, entry.off + entry.csz);
  return entry.type === 3 || entry.type === 4 ? decompress(chunk) : Buffer.from(chunk);
}

const parseTocOf = (raw: Buffer): Toc => wadTocData(raw);

// ==================== 摆一个包（build.py:820-1558） ====================

export type Chunk = [string, TocEntry, Buffer];
/** [地图 WAD, 槽, 游戏自己的 BIN, 当前（可能改过的）BIN] */
export type MapBin = [string, TocEntry, Buffer, Buffer];
export type UsedSlots = Set<string>;

export interface Placement {
  chunks: Chunk[];
  usedPool: Set<bigint>;
  usedSlots: UsedSlots;
  mapBin: MapBin | null;
  mapRebuilt: boolean;
}

/**
 * 通用 mod 规则的挂载点（`mods.ts` 实现，注入进来避免循环依赖）。
 * 皮肤规则放不下时（例如我们这种自带大 SKN 的包），Rose 会回退到这套规则。
 */
export interface ModsAdapter {
  place(builder: PatchBuilder, packagePath: string, label: string): Placement;
  /**
   * 这个包带 GameData（`META/game_data/*.yaml` 或 info.json 的 `Layers[].GameData`）吗。
   * 本项目还没移植 GameData 编辑：有就必须报错让整包 leaving out，
   * 绝不能「放下但悄悄丢掉编辑」（Rose 会应用它们）。
   */
  hasGameData?: (packagePath: string) => boolean;
}

export const wkey = (p: string): string => path.resolve(p).toLowerCase();
export const slotKey = (wad: string, ph: bigint): string => `${wkey(wad)}|${ph.toString(16)}`;

/**
 * 把一个或多个包摆进游戏 WAD，全部合成一份补丁（build.py:820）。
 * `finalDir` 是游戏的 `DATA/FINAL`，`mapId` 是当前地图（不知道就 null：
 * 共享 bank 会被跳过，其余照常）。
 */
export class PatchBuilder {
  readonly finalDir: string;
  readonly championsDir: string;
  readonly globalWad: string;
  readonly mapId: number | null;
  readonly chunks: ChunkMaker;
  readonly pool: Array<[string, bigint, TocEntry]> = [];
  usedPool = new Set<bigint>();
  usedSlots: UsedSlots = new Set();
  chunksByWad = new Map<string, [string, Chunk[]]>();
  mapBin: MapBin | null = null;
  mapRebuilt = false;
  mapDependent = false;
  skins: string[] = [];
  cancelled: (() => boolean) | null = null;
  readonly mods: ModsAdapter | null;

  private readonly slotCache = new Map<string, [Toc, Set<number>]>();
  private gameWads: Map<string, string> | null = null;

  constructor(
    finalDir: string,
    mapId: number | null,
    options: { cacheDir?: string | null; cancelled?: (() => boolean) | null; mods?: ModsAdapter | null } = {}
  ) {
    this.finalDir = finalDir;
    this.championsDir = path.join(finalDir, 'Champions');
    this.mapId = mapId;
    this.cancelled = options.cancelled ?? null;
    this.mods = options.mods ?? null;
    this.chunks = new ChunkMaker(options.cacheDir ?? null);
    this.chunks.check = () => this.check();
    this.globalWad = path.resolve(finalDir, 'Global.wad.client');
    const globalToc = cachedToc(this.globalWad);
    for (const p of GLOBAL_BORROW_SLOTS) {
      const ph = pathHash(p);
      const e = globalToc.get(ph);
      if (e && e.type === 3 && !e.dup) this.pool.push([p, ph, e]);
    }
  }

  /** 构建被叫停时抛 BuildCancelled */
  check(): void {
    if (this.cancelled && this.cancelled()) throw new BuildCancelled();
  }

  /** WAD 的目录，以及被多个条目共用的数据偏移（写这种槽会一起改坏） */
  slots(wadPath: string): [Toc, Set<number>] {
    const key = wkey(wadPath);
    const hit = this.slotCache.get(key);
    if (hit) return hit;
    const toc = cachedToc(wadPath);
    const seen = new Map<number, number>();
    for (const e of toc.values()) seen.set(e.off, (seen.get(e.off) ?? 0) + 1);
    const shared = new Set<number>();
    for (const [off, n] of seen) if (n > 1) shared.add(off);
    const value: [Toc, Set<number>] = [toc, shared];
    this.slotCache.set(key, value);
    return value;
  }

  /** 游戏里叫 name 的 WAD（语言 WAD 缺了就找同名的本体） */
  gameWad(name: string): string | null {
    if (this.gameWads === null) {
      this.gameWads = new Map();
      const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.toLowerCase().endsWith('.wad.client')) {
            this.gameWads!.set(entry.name.toLowerCase(), full);
          }
        }
      };
      walk(this.finalDir);
    }
    return this.gameWads.get(name.toLowerCase()) ?? null;
  }

  /** 同一个英雄/地图的其它 WAD（同目录下的语言 WAD，或本体）：mod 的语音常和本体打包在一起 */
  siblingWads(wad: string): string[] {
    this.gameWad('global.wad.client'); // 顺便列出游戏的全部 WAD
    const base = path.basename(wad).split('.')[0].toLowerCase();
    const folder = wkey(path.dirname(wad));
    const me = wkey(wad);
    return [...this.gameWads!.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .filter(([name, full]) => name.split('.')[0] === base && wkey(path.dirname(full)) === folder && wkey(full) !== me)
      .map(([, full]) => full);
  }

  /** 语言 WAD 的本体（Map11.fr_FR → Map11）；不是语言 WAD 或本体不存在返回 null */
  baseWad(wad: string): string | null {
    const name = path.basename(wad);
    const at = name.indexOf('.');
    if (at < 0) return null;
    const rest = name.slice(at + 1);
    // 只有「<base>.<locale>.wad.client」才算
    const m = /^[a-z]{2}_[a-z]{2}\.wad\.client$/i.exec(rest);
    if (!m) return null;
    const base = path.join(path.dirname(wad), `${name.slice(0, at)}.wad.client`);
    return fs.existsSync(base) ? base : null;
  }

  /** 客户端装了哪些语言（小写，如 fr_fr），按 WAD 文件名判断 */
  clientLocales(): Set<string> {
    this.gameWad('global.wad.client');
    const out = new Set<string>();
    for (const name of this.gameWads!.keys()) {
      const m = /\.([a-z]{2}_[a-z]{2})\.wad\.client$/i.exec(name);
      if (m) out.add(m[1].toLowerCase());
    }
    return out;
  }

  /** {英雄(小写): 它的所有 WAD}（客户端装的每种语言），只返回游戏里有的 */
  championWads(champions: Set<string>): Map<string, string[]> {
    this.gameWad('global.wad.client');
    const out = new Map<string, string[]>();
    for (const [name, full] of [...this.gameWads!.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const parts = wkey(full).split(path.sep);
      const champion = name.split('.')[0];
      if (champions.has(champion) && parts.length > 1 && parts[parts.length - 2] === 'champions') {
        const list = out.get(champion) ?? [];
        list.push(full);
        out.set(champion, list);
      }
    }
    return out;
  }

  /** 摆一个包；放不下就返回 false（补丁不变），被叫停抛 BuildCancelled（build.py:984） */  add(packagePath: string): boolean {
    this.check();
    const before = { pool: new Set(this.usedPool), slots: new Set(this.usedSlots), mapBin: this.mapBin, mapRebuilt: this.mapRebuilt };
    try {
      let skin: SkinPackage | null;
      try {
        skin = readPackage(packagePath);
      } catch (error) {
        if (error instanceof NotASkin) skin = null;
        else throw error;
      }
      // 没有英雄 skin0.bin 的包（地图/地形、字体、播报、界面……）不再直接拒绝：
      // 通用 mod 规则（mods.ts）能按路径哈希把它们摆进游戏 WAD（用户 2026-12-10 要求）。
      let placed: Placement | null = null;
      if (skin !== null) {
        // 有 GameData 的包：YAML 编辑没移植，但包里的文件照摆，只是那些编辑不生效
        // （以前整包拒绝，连改地形的皮肤都进不来；用户 2026-12-10 要求去掉这道拦截）
        if (this.mods?.hasGameData?.(packagePath)) {
          buildLog.warn(
            `${path.basename(packagePath)}: its GameData edits are ignored (only its files are applied)`
          );
        }
        try {
          placed = this.placeSkin(skin, path.basename(packagePath));
        } catch (error) {
          if (error instanceof GameFilesPatched || error instanceof BuildCancelled) throw error;
          // 皮肤规则的槽位放不下（自带大网格/贴图的包）：用通用 mod 规则把「皮肤的文件」放进去
          buildLog.info(`${path.basename(packagePath)}: not a skin the skin rules place (${(error as Error).message}): placed as a mod`);
        }
      } else {
        buildLog.info(`${path.basename(packagePath)}: not a champion skin package: placed as a mod`);
      }
      if (placed === null) {
        if (this.mods === null) return false;
        placed = this.mods.place(this, packagePath, path.basename(packagePath));
      }
      for (const [wadPath, slot, data] of placed.chunks) {
        const key = wkey(wadPath);
        const entry = this.chunksByWad.get(key);
        if (entry) entry[1].push([slot, data]);
        else this.chunksByWad.set(key, [path.resolve(wadPath), [[slot, data]]]);
      }
      this.usedPool = placed.usedPool;
      this.usedSlots = placed.usedSlots;
      this.mapBin = placed.mapBin;
      this.mapRebuilt = this.mapRebuilt || placed.mapRebuilt;
      this.skins.push(path.basename(packagePath));
      return true;
    } catch (error) {
      if (error instanceof BuildCancelled) throw error;
      buildLog.warn(`left out ${path.basename(packagePath)}: ${(error as Error).message}`);
      this.usedPool = before.pool;
      this.usedSlots = before.slots;
      this.mapBin = before.mapBin;
      this.mapRebuilt = before.mapRebuilt;
      return false;
    }
  }

  /** 皮肤规则（build.py:1178；没有 GameData 时等价于 `_place`） */
  placeSkin(skin: SkinPackage, label: string): Placement {
    return this.place(skin, label);
  }

  /** 皮肤包的核心摆放（build.py:1223） */
  private place(pkg: SkinPackage, label: string): Placement {
    const champion = pkg.champion;
    const modFiles = pkg.modFiles;
    const usedPool = new Set(this.usedPool);
    const usedSlots = new Set(this.usedSlots);
    let mapBin = this.mapBin;
    const chunks: Chunk[] = [];

    const champWad = path.resolve(this.championsDir, `${champion}.wad.client`);
    if (!fs.existsSync(champWad)) throw new PackageError(`the game has no ${champion}.wad.client`);
    const champEnts = this.slots(champWad)[0];
    const locales = fs
      .readdirSync(this.championsDir)
      .filter(
        (n) =>
          n.toLowerCase().startsWith(`${champion.toLowerCase()}.`) &&
          n.toLowerCase().endsWith('.wad.client') &&
          n.toLowerCase() !== `${champion.toLowerCase()}.wad.client`
      )
      .map((n) => n.slice(champion.length + 1, -'.wad.client'.length));
    const locale = locales.length === 1 ? locales[0] : null;

    const allocGlobalSlot = (minUsz: number, minCsz: number): [string, bigint, TocEntry] => {
      const cands = this.pool.filter(
        ([, ph, e]) => !usedPool.has(ph) && e.usz >= minUsz && prefixBudget(e.csz) >= minCsz
      );
      if (cands.length === 0) {
        throw new FitError(`no unused Global.wad.client slot fits usz>=${minUsz}, csz>=${minCsz}`);
      }
      cands.sort((a, b) => (a[2].usz - b[2].usz) || (a[2].csz - b[2].csz) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      const pick = cands[0];
      usedPool.add(pick[1]);
      return pick;
    };

    const freeSlot = (wadPath: string, ph: bigint, size: number): TocEntry | null => {
      if (!fs.existsSync(wadPath)) return null;
      const [ents, sharedOffs] = this.slots(wadPath);
      const e = ents.get(ph);
      if (
        e &&
        e.type === 3 &&
        !e.dup &&
        !sharedOffs.has(e.off) &&
        !usedSlots.has(slotKey(wadPath, ph)) &&
        e.usz >= size
      ) {
        return e;
      }
      return null;
    };

    const take = (wadPath: string, ph: bigint): void => {
      if (usedSlots.has(slotKey(wadPath, ph))) {
        throw new PackageError(`another skin in this game already uses ${path.basename(wadPath)}'s slot ${ph.toString(16)}`);
      }
      usedSlots.add(slotKey(wadPath, ph));
    };

    const skin0Path = `data/characters/${champion.toLowerCase()}/skins/skin0.bin`;
    const anim0Path = `data/characters/${champion.toLowerCase()}/animations/skin0.bin`;
    const skin0Ph = pathHash(skin0Path);
    const anim0Ph = pathHash(anim0Path);
    const replacements = new Map<string, string>();

    const skin0Entry = modFiles.get(skin0Ph);
    if (!skin0Entry) throw new PackageError(`${label}: no ${skin0Path}`);
    const skin0Raw = skin0Entry[1];

    // Rose build.py:1289-1292 的 foreign 检查（本项目之前漏移植），并放宽到「皮肤规则摆不了的
    // 任何英雄 WAD 文件」：骨架 .skl、贴图 .tex/.dds、自定义动画等。这类包是「自定义皮肤」——
    // 皮肤规则只会把网格裁剪硬塞进小槽、把这些文件悄悄丢掉，游戏载入时拿到不匹配的网格+骨架就崩
    // （31_5 Jade Chogath 就是这么崩的：2 个 .skl 被 skip，载入界面退出）。抛 PackageError 让它回退
    // 到通用 mod 规则：mod 规则会把这些文件摆进（借用的）槽并把 BIN 指过去。共享 WAD 的非 bank
    // 文件不算——皮肤规则本来就只摆共享 WAD 的 bank，那是故意的（Rose 同款）。
    const unplaceable: string[] = [];
    for (const [ph, [wname, dec]] of modFiles) {
      if (ph === skin0Ph) continue;
      if (!wname.toLowerCase().startsWith(`${champion.toLowerCase()}.`)) continue;
      const m = dec.subarray(0, 4);
      if (m.equals(SKN_MAGIC) || m.equals(Buffer.from('PROP')) || m.equals(Buffer.from('BKHD'))) continue;
      unplaceable.push(`${wname} ${ph.toString(16)} (${m.toString('hex')}, ${dec.length} B)`);
    }
    if (unplaceable.length > 0) {
      throw new PackageError(
        `${label}: ${unplaceable.length} file(s) the skin rules do not place (skeleton/texture/effect) — the general mod rules host them: ${unplaceable.join('; ')}`
      );
    }

    const hashToPath = new Map<bigint, string>();
    hashToPath.set(anim0Ph, `DATA/Characters/${champion}/Animations/Skin0.bin`);
    const pathRe = /[A-Za-z0-9_/.-]{8,180}\.(?:bin|skn|skl|bnk|wpk|tex|dds)/gi;
    const skin0Text = skin0Raw.toString('latin1');
    for (const m of skin0Text.matchAll(pathRe)) {
      const s = m[0];
      hashToPath.set(pathHash(s), s);
      if (s.toLowerCase().includes('/vo/en_us/')) {
        for (const loc of VO_LOCALES) {
          const ls = s.toLowerCase().replace(/\/vo\/en_us\//g, `/vo/${loc.toLowerCase()}/`);
          hashToPath.set(pathHash(ls), s);
        }
      }
    }

    const banks: Array<[string, bigint, Buffer, string | null]> = [];
    const sharedBanks: Array<[string, bigint, Buffer]> = [];
    const ownBins: Array<[bigint, Buffer]> = [];

    for (const [ph, [wname, dec]] of modFiles) {
      if (ph === skin0Ph) continue;
      const magic = dec.subarray(0, 4);
      const origPath = hashToPath.get(ph) ?? null;
      if (!wname.toLowerCase().startsWith(`${champion.toLowerCase()}.`)) {
        if (magic.equals(Buffer.from('BKHD'))) sharedBanks.push([wname, ph, dec]);
        else buildLog.debug(`${label}: skipped ${wname} ${ph.toString(16)} (${magic.toString('latin1')}): only banks of shared WADs are applied`);
        continue;
      }
      if (magic.equals(SKN_MAGIC)) {
        const slot = champEnts.get(ph);
        if (!slot) throw new PackageError(`mesh ${origPath ?? ph.toString(16)} has no slot in ${champion}.wad.client`);
        take(champWad, ph);
        const trimmed = trimSknToFit(dec, slot.usz);
        const [aligned] = this.chunks.aligned(trimmed, slot, `${champion}|skn|${ph}`, 19);
        chunks.push([champWad, slot, aligned]);
      } else if (magic.equals(Buffer.from('PROP')) && origPath === null && ph !== anim0Ph && champEnts.has(ph)) {
        ownBins.push([ph, dec]);
      } else if (magic.equals(Buffer.from('PROP'))) {
        const estCsz = makeFrame(dec, 3).length + 64;
        const [gpath, gph, gslot] = allocGlobalSlot(dec.length + 21, estCsz);
        const padded = padPropExact(dec, gslot.usz);
        const [aligned] = this.chunks.aligned(padded, gslot, `Global|prop|${gph}`);
        chunks.push([this.globalWad, gslot, aligned]);
        if (origPath) {
          replacements.set(origPath, gpath);
          replacements.set(`DATA/Characters/${champion.toLowerCase()}/Animations/Skin0.bin`, gpath);
        }
      } else if (magic.equals(Buffer.from('BKHD'))) {
        banks.push([wname, ph, dec, origPath]);
      } else {
        buildLog.debug(`${label}: skipped ${ph.toString(16)} (${magic.toString('latin1')}, ${dec.length} B)`);
      }
    }

    const movedOut = new Set<string>();
    const referenced = skin0Text.toLowerCase();
    const champEvents: string[] = [];
    for (const s of ['Base', ...Array.from({ length: 99 }, (_, i) => `Skin${i + 1}`)]) {
      for (const kind of ['SFX', 'MUS']) {
        champEvents.push(`ASSETS/Sounds/Wwise2016/SFX/Characters/${champion}/Skins/${s}/${champion}_${s}_${kind}_events.bnk`);
      }
    }

    const bankSlots = (wname: string, origPath: string, size: number): Array<[string, string, bigint, TocEntry]> => {
      const own: Array<[string, string]> = wname.toLowerCase() === path.basename(champWad).toLowerCase() ? [[champWad, origPath]] : [];
      const lent: Array<[string, string]> = champEvents
        .filter((p) => p.toLowerCase() !== origPath.toLowerCase() && (!referenced.includes(p.toLowerCase()) || movedOut.has(p.toLowerCase())))
        .map((p) => [champWad, p]);
      const onMap: Array<[string, string]> = (MAP_EVENTS_DONORS[this.mapId ?? -1] ?? []).map(([rel, p]) => [
        path.resolve(this.finalDir, rel),
        p,
      ]);
      const out: Array<[string, string, bigint, TocEntry]> = [];
      for (const tier of [own, lent, onMap]) {
        const rows: Array<[number, string, string, bigint, TocEntry]> = [];
        for (const [wadPath, p] of tier) {
          const sph = pathHash(p);
          const e = freeSlot(wadPath, sph, size);
          if (e) rows.push([e.usz, wadPath, p, sph, e]);
        }
        rows.sort((a, b) => a[0] - b[0]);
        for (const r of rows) out.push([r[1], r[2], r[3], r[4]]);
      }
      return out;
    };

    for (const [wname, ph, dec, origPath] of banks.sort((a, b) => b[2].length - a[2].length)) {
      if (!origPath) throw new PackageError(`bank ${ph.toString(16)}: skin0.bin does not name it, so nothing would load it`);
      let hosted: [string, string, bigint, TocEntry, Buffer] | null = null;
      for (const [wadPath, target, sph, slot] of bankSlots(wname, origPath, dec.length)) {
        try {
          const [aligned] = this.chunks.alignedBnk(dec, slot, target, `${path.basename(wadPath)}|bnk|${sph}`);
          hosted = [wadPath, target, sph, slot, aligned];
          break;
        } catch (error) {
          if (!(error instanceof FitError)) throw error;
        }
      }
      if (hosted === null) {
        this.mapDependent = true;
        buildLog.warn(`${label}: left out bank ${origPath}: no _events.bnk slot holds its ${dec.length} B on map ${this.mapId} (the game's own sound plays)`);
        continue;
      }
      const [wadPath, target, sph, slot, aligned] = hosted;
      if (wkey(wadPath) !== wkey(champWad)) this.mapDependent = true;
      usedSlots.add(slotKey(wadPath, sph));
      chunks.push([wadPath, slot, aligned]);
      if (target.toLowerCase() !== origPath.toLowerCase()) {
        replacements.set(origPath, target);
        movedOut.add(origPath.toLowerCase());
      }
    }

    if (sharedBanks.length > 0 && this.mapId === null) {
      buildLog.warn(`${label}: left out its shared banks: the game's map is not known`);
      sharedBanks.length = 0;
    }
    if (sharedBanks.length > 0) {
      this.mapDependent = true;
      const mapWad = path.resolve(this.finalDir, 'Maps', 'Shipping', `Map${this.mapId}.wad.client`);
      const mapBinName = `data/maps/shipping/map${this.mapId}/map${this.mapId}.bin`;
      if (mapBin === null) {
        const slot = this.slots(mapWad)[0].get(pathHash(mapBinName));
        if (!slot) throw new PackageError(`${path.basename(mapWad)}: no ${mapBinName}`);
        const gameBin = decompress(readSlotBytes(mapWad, slot));
        mapBin = [mapWad, slot, gameBin, gameBin];
      }
      const currentBin = mapBin[3];
      const mapBinLow = currentBin.toString('latin1').toLowerCase();
      const binPaths = new Map<bigint, Buffer>();
      for (const m of mapBin[2].toString('latin1').matchAll(/[A-Za-z0-9_/.-]{8,200}\.bnk/g)) {
        binPaths.set(pathHash(m[0]), Buffer.from(m[0], 'latin1'));
      }
      const asWritten = (p: string): Buffer => {
        const at = p.lastIndexOf('/');
        const folder = at >= 0 ? p.slice(0, at) : '';
        const name = at >= 0 ? p.slice(at + 1) : p;
        const found = mapBinLow.indexOf(`${folder.toLowerCase()}/`);
        const head = found >= 0 ? currentBin.subarray(found, found + folder.length + 1) : Buffer.from(`${folder}/`, 'latin1');
        return Buffer.concat([head, Buffer.from(name, 'latin1')]);
      };
      let newMapBin = currentBin;
      for (const [wname, ph, dec] of sharedBanks) {
        const orig = binPaths.get(ph);
        if (!orig) throw new PackageError(`${wname} bank ${ph.toString(16)}: ${mapBinName} does not name it`);
        let hosted: { wad: string; sph: bigint; slot: TocEntry; target: Buffer; aligned: Buffer } | null = null;
        for (const folder of [path.join(this.finalDir, 'Maps', 'Shipping'), this.finalDir, this.championsDir]) {
          const ownWad = path.resolve(folder, wname);
          const own = freeSlot(ownWad, ph, dec.length);
          if (own) {
            try {
              const [aligned] = this.chunks.alignedBnk(dec, own, orig.toString('latin1'), `${wname}|bnk|${ph}`);
              hosted = { wad: ownWad, sph: ph, slot: own, target: orig, aligned };
            } catch (error) {
              if (!(error instanceof FitError)) throw error;
            }
            break;
          }
        }
        if (hosted === null) {
          for (const [relRaw, p] of SHARED_BANK_DONORS[this.mapId ?? -1] ?? []) {
            let rel = relRaw;
            if (rel.includes('{locale}')) {
              if (locale === null) continue;
              rel = rel.replace('{locale}', locale);
            }
            const target = asWritten(p);
            if (target.length !== orig.length) continue;
            const wadPath = path.resolve(this.finalDir, rel);
            const sph = pathHash(p);
            const slot = freeSlot(wadPath, sph, dec.length);
            if (!slot) continue;
            try {
              const [aligned] = this.chunks.alignedBnk(dec, slot, p, `${path.basename(wadPath)}|bnk|${sph}`);
              hosted = { wad: wadPath, sph, slot, target, aligned };
              break;
            } catch (error) {
              if (!(error instanceof FitError)) throw error;
            }
          }
        }
        if (hosted === null) {
          buildLog.warn(`${label}: left out shared bank ${orig.toString('latin1')}: no slot holds its ${dec.length} B on map ${this.mapId}`);
          continue;
        }
        usedSlots.add(slotKey(hosted.wad, hosted.sph));
        chunks.push([hosted.wad, hosted.slot, hosted.aligned]);
        if (!hosted.target.equals(orig)) newMapBin = replaceAllBytes(newMapBin, orig, hosted.target);
      }
      mapBin = [mapBin[0], mapBin[1], mapBin[2], newMapBin];
    }

    // 2. 重写 skin0.bin 里的路径，塞进 Global（整块塞不下就切几份）
    const rewrittenSkin0 = replacePropStringValues(skin0Raw, replacements);
    let hosts: Array<[Buffer, string, bigint, TocEntry]> | null = null;
    for (let nParts = 1; nParts <= 4; nParts++) {
      const parts = splitProp(rewrittenSkin0, nParts);
      const taken = new Set(usedPool);
      try {
        const rows: Array<[Buffer, string, bigint, TocEntry]> = [];
        for (const part of parts) {
          const estCsz = makeFrame(part, 3).length + 64;
          rows.push([part, ...allocGlobalSlot(part.length + 21, estCsz)]);
        }
        hosts = rows;
        break;
      } catch (error) {
        if (!(error instanceof FitError)) throw error;
        usedPool.clear();
        for (const ph of taken) usedPool.add(ph);
      }
    }
    if (hosts === null) {
      throw new PackageError(`${skin0Path} (${rewrittenSkin0.length} B) does not fit Global's slots, even in 4 parts`);
    }
    const links: string[] = [];
    for (const [part, gpath, gph, gslot] of hosts) {
      const padded = padPropExact(part, gslot.usz);
      const [aligned] = this.chunks.aligned(padded, gslot, `Global|skin0|${gph}`);
      chunks.push([this.globalWad, gslot, aligned]);
      links.push(gpath);
    }

    // 3. 英雄 WAD 的 skin0.bin 只放一个小的 PROP stub，按顺序链接 Global 里的分片
    const champS0Slot = champEnts.get(skin0Ph);
    if (!champS0Slot) throw new PackageError(`${champion}.wad.client has no ${skin0Path}`);
    take(champWad, skin0Ph);
    const stubParts: Buffer[] = [Buffer.from('PROP'), u32(3), u32(links.length)];
    for (const link of links) {
      const linkBuf = Buffer.from(link, 'latin1');
      stubParts.push(u16(linkBuf.length), linkBuf);
    }
    stubParts.push(u32(0));
    const stub = Buffer.concat(stubParts);
    const paddedStub = padPropExact(stub, champS0Slot.usz);
    const [alignedStub] = this.chunks.aligned(paddedStub, champS0Slot, `${champion}|stub|${skin0Ph}`);
    chunks.push([champWad, champS0Slot, alignedStub]);

    // 4. 别的英雄/召唤物的 BIN：原地放得下就原地，否则借 Global 再链接
    for (const [ph, dec] of ownBins) {
      const mark = { pool: new Set(usedPool), slots: new Set(usedSlots), n: chunks.length };
      try {
        this.placeOwnBin(ph, dec, champion, champWad, champEnts.get(ph)!, usedPool, chunks, allocGlobalSlot, take);
      } catch (error) {
        if (!(error instanceof FitError)) throw error;
        usedPool.clear();
        for (const v of mark.pool) usedPool.add(v);
        usedSlots.clear();
        for (const v of mark.slots) usedSlots.add(v);
        chunks.length = mark.n;
        buildLog.warn(`${label}: left out BIN ${ph.toString(16)} (another character's): ${(error as Error).message}`);
      }
    }

    buildLog.info(`placed ${label} (${champion}): skin0.bin in ${links.length} Global slot(s), ${chunks.length} slot(s) in all`);
    return { chunks, usedPool, usedSlots, mapBin, mapRebuilt: false };
  }

  /** 别的角色的 BIN：原地放不下就切块借 Global，再用 stub 链接（build.py:1519） */
  private placeOwnBin(
    ph: bigint,
    dec: Buffer,
    champion: string,
    champWad: string,
    slot: TocEntry,
    usedPool: Set<bigint>,
    chunks: Chunk[],
    allocGlobalSlot: (minUsz: number, minCsz: number) => [string, bigint, TocEntry],
    take: (wadPath: string, ph: bigint) => void
  ): void {
    take(champWad, ph);
    try {
      const padded = padPropExact(dec, slot.usz);
      const [aligned] = this.chunks.aligned(padded, slot, `${champion}|bin|${ph}`);
      chunks.push([champWad, slot, aligned]);
      return;
    } catch (error) {
      if (!(error instanceof FitError)) throw error;
    }
    const objectCount = PropBin.parse(dec).objectCount;
    let hosts: Array<[Buffer, string, bigint, TocEntry]> | null = null;
    for (let nParts = 1; nParts <= Math.min(4, objectCount); nParts++) {
      const parts = splitProp(dec, nParts);
      const taken = new Set(usedPool);
      try {
        const rows: Array<[Buffer, string, bigint, TocEntry]> = [];
        for (const part of parts) rows.push([part, ...allocGlobalSlot(part.length + 21, makeFrame(part, 3).length + 64)]);
        hosts = rows;
        break;
      } catch (error) {
        if (!(error instanceof FitError)) throw error;
        usedPool.clear();
        for (const v of taken) usedPool.add(v);
      }
    }
    if (hosts === null) throw new PackageError(`${dec.length} B fit neither its slot nor Global's`);
    const links: string[] = [];
    for (const [part, gpath, gph, gslot] of hosts) {
      const [aligned] = this.chunks.aligned(padPropExact(part, gslot.usz), gslot, `Global|bin|${gph}`);
      chunks.push([this.globalWad, gslot, aligned]);
      links.push(gpath);
    }
    const stubParts: Buffer[] = [Buffer.from('PROP'), u32(3), u32(links.length)];
    for (const link of links) {
      const linkBuf = Buffer.from(link, 'latin1');
      stubParts.push(u16(linkBuf.length), linkBuf);
    }
    stubParts.push(u32(0));
    const [alignedStub] = this.chunks.aligned(padPropExact(Buffer.concat(stubParts), slot.usz), slot, `${champion}|stub|${ph}`);
    chunks.push([champWad, slot, alignedStub]);
  }

  /** 把所有摆放合成一份补丁，并对游戏 WAD 复核（build.py:1615） */
  patch(): Patch {
    const chunksByWad = new Map<string, [string, Chunk[]]>();
    for (const [key, [src, chunks]] of this.chunksByWad) chunksByWad.set(key, [src, [...chunks]]);

    if (this.mapBin !== null && !this.mapBin[3].equals(this.mapBin[2])) {
      const [mapWad, slot, oldBin, newBin] = this.mapBin;
      if (newBin.length !== oldBin.length) {
        throw new FitError('map BIN changed size');
      }
      try {
        const [aligned] = this.chunks.aligned(newBin, slot, `Map${this.mapId}|bin`, 19);
        const key = wkey(mapWad);
        const entry = chunksByWad.get(key);
        if (entry) entry[1].push([slot, aligned]);
        else chunksByWad.set(key, [mapWad, [[slot, aligned]]]);
      } catch (error) {
        if (!(error instanceof FitError)) throw error;
        buildLog.warn(`left out the map BIN's bank paths: ${(error as Error).message}`);
      }
    }

    const championsPrefix = `${wkey(this.championsDir)}${path.sep}`;
    const globalKey = wkey(this.globalWad);
    const ordered = [...chunksByWad.values()].sort((a, b) => {
      const rank = (p: string): number => (wkey(p) === globalKey ? 0 : wkey(p).startsWith(championsPrefix) ? 2 : 1);
      return rank(a[0]) - rank(b[0]) || (wkey(a[0]) < wkey(b[0]) ? -1 : 1);
    });

    const wads: WadPatch[] = [];
    for (const [src, chunks] of ordered) {
      this.check();
      const [head, toc] = readHeadAndToc(src);
      const wp: WadPatch = {
        game: src,
        size: fs.statSync(src).size,
        tocSha256: sha256(Buffer.concat([head, toc])),
        slots: [],
      };
      const rows = [...chunks].sort((a, b) => a[0].off - b[0].off);
      for (let i = 0; i + 1 < rows.length; i++) {
        if (rows[i][0].off + rows[i][0].csz > rows[i + 1][0].off) {
          throw new FitError(`${src}: two chunks overlap at ${rows[i + 1][0].off}`);
        }
      }
      const fd = fs.openSync(src, 'r');
      try {
        for (const [slot, data] of rows) {
          const orig = Buffer.alloc(slot.csz);
          const got = fs.readSync(fd, orig, 0, slot.csz, slot.off);
          if (got !== slot.csz) throw new FitError(`${src}: truncated slot at ${slot.off}`);
          if (data.length !== slot.csz || xx3(data) !== slot.ck) {
            throw new FitError(`${src}: chunk at ${slot.off} does not match its slot`);
          }
          if (xx3(orig) !== slot.ck) {
            throw new FitError(`${src}: the slot at ${slot.off} does not hold the game's data`);
          }
          // 补丁过后的槽校验和不变：只能靠「形状」区分
          if (orig.equals(data) || holdsPatch(orig)) {
            throw new GameFilesPatched(`${path.basename(src)} still holds a patch (slot at ${slot.off})`);
          }
          const sp: SlotPatch = {
            off: slot.off,
            csz: slot.csz,
            data,
            origDigest: contentDigest(orig),
            newDigest: contentDigest(data),
            orig,
          };
          wp.slots.push(sp);
        }
      } finally {
        fs.closeSync(fd);
      }
      wads.push(wp);
    }
    return { wads, skins: [...this.skins], finalDir: this.finalDir };
  }
}

/** 摆一批包成一份补丁；一个都摆不下时返回 null（build.py:1671） */
export function buildPatch(
  packages: string[],
  finalDir: string,
  mapId: number | null,
  options: { cacheDir?: string | null; cancelled?: (() => boolean) | null; mods?: ModsAdapter | null } = {}
): Patch | null {
  const builder = new PatchBuilder(finalDir, mapId, options);
  for (const pkg of packages) builder.add(pkg);
  if (builder.skins.length === 0) return null;
  return builder.patch();
}

// ==================== 小工具 ====================

/** 读槽的原始字节 */
export function readSlotBytes(wadPath: string, slot: TocEntry): Buffer {
  const fd = fs.openSync(wadPath, 'r');
  try {
    const buf = Buffer.alloc(slot.csz);
    const got = fs.readSync(fd, buf, 0, slot.csz, slot.off);
    if (got !== slot.csz) throw new FitError(`${wadPath}: truncated slot at ${slot.off}`);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

const replaceAllBytes = (haystack: Buffer, needle: Buffer, replacement: Buffer): Buffer => {
  if (needle.length === 0) return haystack;
  const out: Buffer[] = [];
  let at = 0;
  for (;;) {
    const found = haystack.indexOf(needle, at);
    if (found < 0) break;
    out.push(haystack.subarray(at, found), replacement);
    at = found + needle.length;
  }
  out.push(haystack.subarray(at));
  return Buffer.concat(out);
};

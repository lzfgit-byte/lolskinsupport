/**
 * XXH3-64 校验和的闭式反解（O(1) 后缀解算器），对应 Rose 1.6.0
 * `injection/wadalign/xxh3_align.py`（提交 a9b755cd）。
 *
 * 用途：WAD 补丁把「新 zstd 帧 + skippable 帧 + 填充」塞进一个固定 `csz` 字节的槽，
 * 并让整槽字节的 XXH3-64 仍然等于槽原来的校验和（游戏只校验这个）。
 * 这里解的是：给定前缀、总长、目标摘要，改 32 个字节（落在 skippable 帧尾部）命中目标。
 *
 * 三种构造（选择逻辑与 Python 完全一致，见 `chooseConstruction`）：
 *  - tail  ：最后一块不完整的块里，取两条相邻 stripe 的 lane 0/1；
 *  - block ：最后一条完整 1024 字节块里取两条相邻 stripe（s0 为偶数），
 *            并把解反向穿过该块的 scramble；
 *  - last32：最后 32 字节（末尾 64 字节 stripe 的 lane 4..7）。
 * 三者都只改 32 字节，前缀不动。
 *
 * 移植约定：
 *  - 64 位运算一律 BigInt + `& M64`（掩码来自 `xxh3.ts`）；
 *  - Python 的 `pow(x, -1, 1 << 64)` 是模 2^64 逆元，这里用扩展欧几里得（`modInverse64`）算，
 *    不用浮点；
 *  - Python 的 `//` 是向下取整，这里用 `floordiv` 复刻（负数也对）；
 *  - `filler=None` 时 Python 用 `os.urandom`，这里用 `node:crypto` 的 `randomBytes`；
 *    调用方可以传 `filler`（测试与可复现构建要用）。
 *
 * 已移植的底层原语（`readLE64` / `writeLE64` / `mul32x32` / `mul128Fold64` /
 * `scrambleAcc` / `kSecret` …）全部复用 `xxh3.ts`，不在这里重写。
 */

import crypto from 'node:crypto';
import {
  M64,
  PRIME32_1,
  PRIME32_2,
  PRIME32_3,
  PRIME64_1,
  PRIME64_2,
  PRIME64_3,
  PRIME64_4,
  PRIME64_5,
  PRIME_MX1,
  kSecret,
  mul128Fold64,
  mul32x32,
  readLE64,
  scrambleAcc,
  u64,
  writeLE64,
} from './xxh3';

/** 向下取整除法（Python 的 `//`；本文件里只处理小整数，`Math.floor` 足够精确） */
const floordiv = (a: number, b: number): number => Math.floor(a / b);

/** Python 的 `%`（结果符号跟除数走；本文件只用来取 0/1 奇偶位与 32 位低位） */
const pymod = (a: number, b: number): number => ((a % b) + b) % b;

/**
 * 模 2^64 的乘法逆元：Python `pow(a, -1, 1 << 64)`（第 41-42 行）的 BigInt 版。
 * 扩展欧几里得，不做任何浮点运算；`a` 为奇数时必然存在。
 */
export function modInverse64(a: bigint): bigint {
  const mod = 1n << 64n;
  let r0 = ((a % mod) + mod) % mod;
  let r1 = mod;
  let s0 = 1n;
  let s1 = 0n;
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  if (r0 !== 1n) throw new Error(`modInverse64: ${a} is not invertible mod 2^64`);
  return ((s0 % mod) + mod) % mod;
}

/** `INV_AVALANCHE_PRIME`（第 41 行）：XXH3_avalanche 乘数的模逆 */
export const INV_AVALANCHE_PRIME = modInverse64(PRIME_MX1);
/** `INV_PRIME32_1`（第 42 行）：scramble 乘数的模逆 */
export const INV_PRIME32_1 = modInverse64(PRIME32_1);

/** 对应 Python `_acc_512`（第 60 行）：一条 64 字节 stripe 的 8 条 lane */
export function acc512(
  acc: bigint[],
  data: Uint8Array,
  dataOff: number,
  sec: Uint8Array,
  secOff: number,
  startLane = 0
): void {
  for (let i = startLane; i < 8; i++) {
    const dv = readLE64(data, dataOff + i * 8);
    const sk = readLE64(sec, secOff + i * 8);
    const dk = dv ^ sk;
    acc[i ^ 1] = u64(acc[i ^ 1] + dv);
    acc[i] = u64(acc[i] + mul32x32(Number(dk & 0xffffffffn), Number(dk >> 32n)));
  }
}

/**
 * 对应 Python `_block_sums`（第 76 行）：`[first, last)` 里每条完整块的 16 条 stripe
 * 给 8 条 lane 各加了多少（块内的 stripe 只做加法，scramble 在块尾）。
 */
export function blockSums(buf: Uint8Array, first: number, last: number): bigint[][] {
  const out: bigint[][] = [];
  for (let b = first; b < last; b++) {
    const sums: bigint[] = [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n];
    const blockOff = b * 1024;
    for (let s = 0; s < 16; s++) {
      const stripeOff = blockOff + s * 64;
      for (let i = 0; i < 8; i++) {
        const dv = readLE64(buf, stripeOff + i * 8);
        const dk = dv ^ readLE64(kSecret, s * 8 + i * 8);
        // 与 _acc_512 相同：dv 加到 lane i^1，32x32 乘积加到 lane i
        sums[i ^ 1] = u64(sums[i ^ 1] + dv);
        sums[i] = u64(sums[i] + mul32x32(Number(dk & 0xffffffffn), Number(dk >> 32n)));
      }
    }
    out.push(sums);
  }
  return out;
}

/** 对应 Python `_accumulate_blocks`（第 92 行）：跑完整块，先累加 16 条 stripe 再 scramble */
export function accumulateBlocks(acc: bigint[], buf: Uint8Array, first: number, last: number): void {
  for (const sums of blockSums(buf, first, last)) {
    for (let i = 0; i < 8; i++) {
      let x = u64(acc[i] + sums[i]);
      x ^= x >> 47n;
      acc[i] = u64((x ^ readLE64(kSecret, 128 + i * 8)) * PRIME32_1);
    }
  }
}

/**
 * 对应 Python `_scramble`（第 102 行）：8 条 lane 一起 scramble。
 * 语义与 `xxh3.ts` 的 `scrambleAcc` 完全一致，直接复用（secret 从 128 起）。
 */
const scramble = (acc: bigint[]): void => scrambleAcc(acc, kSecret, 128);

/** 对应 Python `_scramble_lane`（第 110 行） */
export const scrambleLane = (x: bigint, sk: bigint): bigint => {
  let v = x;
  v ^= v >> 47n;
  v ^= sk;
  return u64(v * PRIME32_1);
};

/** 对应 Python `_inv_scramble_lane`（第 116 行）：scrambleLane 的逆 */
export const invScrambleLane = (x: bigint, sk: bigint): bigint => {
  let v = u64(x * INV_PRIME32_1);
  v ^= sk;
  return u64(v ^ (v >> 47n));
};

/** 对应 Python `_inv_avalanche`（第 122 行）：XXH3_avalanche 的逆 */
export const invAvalanche = (out: bigint): bigint => {
  const h2 = u64(out ^ (out >> 32n));
  const h1 = u64(h2 * INV_AVALANCHE_PRIME);
  return u64(h1 ^ (h1 >> 37n));
};

/** 对应 Python `_acc_init`（第 128 行） */
export const accInit = (): bigint[] => [
  PRIME32_3,
  PRIME64_1,
  PRIME64_2,
  PRIME64_3,
  PRIME64_4,
  PRIME32_2,
  PRIME64_5,
  PRIME32_1,
];

/** 对应 Python `_target_mix`（第 135 行）：(acc[0], acc[1]) 那项合并时必须产出的值 */
export function targetMix(targetHash: bigint, totalLen: number, acc: bigint[]): bigint {
  const targetRes = invAvalanche(targetHash);
  let otherMix = u64(BigInt(totalLen) * PRIME64_1);
  for (let i = 1; i < 4; i++) {
    const s0 = readLE64(kSecret, 11 + i * 16);
    const s1 = readLE64(kSecret, 11 + i * 16 + 8);
    const mix = mul128Fold64(acc[2 * i] ^ s0, acc[2 * i + 1] ^ s1);
    otherMix = u64(otherMix + mix);
  }
  return u64(targetRes - otherMix);
}

/** 对应 Python `_write_window`（第 146 行）：写入让 acc[0] += delta0、acc[1] += delta1 的 4 个 lane 字 */
export function writeWindow(
  buf: Uint8Array,
  offA: number,
  offB: number,
  delta0: bigint,
  delta1: bigint,
  k0A: bigint,
  k1A: bigint,
  k0B: bigint,
  k1B: bigint
): void {
  // 每个字都让「与 lane 密钥异或」后有一半为 0，于是 32x32 乘积项消失；
  // delta 的两半分别由 stripe a 与 stripe b 的字携带（两条 stripe 的密钥不同）。
  const t0 = u64(delta0 - (k1A & 0xffffffffn) - ((k1B >> 32n) << 32n));
  const d1A = ((t0 >> 32n) << 32n) | (k1A & 0xffffffffn);
  const d1B = (k1B & 0xffffffff00000000n) | (t0 & 0xffffffffn);

  const t1 = u64(delta1 - (k0A & 0xffffffffn) - ((k0B >> 32n) << 32n));
  const d0A = ((t1 >> 32n) << 32n) | (k0A & 0xffffffffn);
  const d0B = (k0B & 0xffffffff00000000n) | (t1 & 0xffffffffn);

  writeLE64(buf, offA, d0A);
  writeLE64(buf, offA + 8, d1A);
  writeLE64(buf, offB, d0B);
  writeLE64(buf, offB + 8, d1B);
}

/**
 * 对应 Python `_tail_plan`（第 175 行）：在最后一条不完整的块里挑两条相邻 stripe，
 * 且都在前缀之后；放不下返回 null。
 */
export function tailPlan(totalLen: number, lastStart: number, prefixLen: number): [number, number] | null {
  const nbStripes = floordiv(totalLen - 1 - lastStart, 64);
  const s0 = Math.max(0, floordiv(prefixLen - lastStart + 63, 64));
  const s1 = s0 + 1;
  if (s1 >= nbStripes) return null;
  if (lastStart + s1 * 64 + 16 > totalLen - 64) return null;
  return [s0, s1];
}

/** 对应 Python `_solve_tail`（第 187 行） */
export function solveTail(
  acc: bigint[],
  buf: Uint8Array,
  totalLen: number,
  targetHash: bigint,
  nbBlocks: number,
  lastStart: number,
  plan: [number, number]
): void {
  const [s0, s1] = plan;
  accumulateBlocks(acc, buf, 0, nbBlocks);

  const nbStripes = floordiv(totalLen - 1 - lastStart, 64);
  for (let s = 0; s < nbStripes; s++) {
    // 选中的两条 stripe 的 lane 0/1 在下面直接解，所以这里从 lane 2 起累加。
    const startLane = s === s0 || s === s1 ? 2 : 0;
    acc512(acc, buf, lastStart + s * 64, kSecret, s * 8, startLane);
  }
  acc512(acc, buf, totalLen - 64, kSecret, 121);

  const mix0 = targetMix(targetHash, totalLen, acc);
  const k0 = readLE64(kSecret, 11);
  const k1 = readLE64(kSecret, 19);
  const wantAcc0 = mix0 ^ k0;
  const wantAcc1 = 1n ^ k1;
  const wantD0 = u64(wantAcc0 - acc[0]);
  const wantD1 = u64(wantAcc1 - acc[1]);

  writeWindow(
    buf,
    lastStart + s0 * 64,
    lastStart + s1 * 64,
    wantD0,
    wantD1,
    readLE64(kSecret, 8 * s0),
    readLE64(kSecret, 8 * s0 + 8),
    readLE64(kSecret, 8 * s1),
    readLE64(kSecret, 8 * s1 + 8)
  );
}

/** 对应 Python `_block_ok`（第 306 行）：最后一条完整块里还有放窗口的位置吗 */
export function blockOk(totalLen: number, nbBlocks: number, prefixLen: number): boolean {
  if (nbBlocks < 1) return false;
  const base = (nbBlocks - 1) * 1024;
  let s0 = 0;
  while (base + s0 * 64 < prefixLen) s0 += 2;
  return s0 + 1 < 16 && base + (s0 + 1) * 64 + 16 <= totalLen - 64;
}

/** 对应 Python `_solve_block`（第 233 行）：窗口在最后一条完整块里，解要倒推过该块的 scramble */
export function solveBlock(
  acc: bigint[],
  buf: Uint8Array,
  totalLen: number,
  targetHash: bigint,
  nbBlocks: number,
  lastStart: number,
  prefixLen: number
): void {
  // 在最后一条完整块里挑两条相邻 stripe，且都在前缀之后（s0 取偶数，和 Python 一致）。
  const base = (nbBlocks - 1) * 1024;
  let s0 = 0;
  while (base + s0 * 64 < prefixLen) s0 += 2;
  if (s0 + 1 >= 16) throw new Error('prefix reaches too far into the last full block to solve');
  const s1 = s0 + 1;

  accumulateBlocks(acc, buf, 0, nbBlocks - 1);
  const bb = (nbBlocks - 1) * 1024;
  for (let s = 0; s < 16; s++) {
    acc512(acc, buf, bb + s * 64, kSecret, s * 8, s === s0 || s === s1 ? 2 : 0);
  }
  const pre = acc.slice();
  scramble(acc);

  const nbStripes = floordiv(totalLen - 1 - lastStart, 64);
  for (let s = 0; s < nbStripes; s++) {
    acc512(acc, buf, lastStart + s * 64, kSecret, s * 8);
  }
  acc512(acc, buf, totalLen - 64, kSecret, 121);

  const mix0 = targetMix(targetHash, totalLen, acc);
  const k0 = readLE64(kSecret, 11);
  const k1 = readLE64(kSecret, 19);
  const wantAcc0 = mix0 ^ k0;
  const wantAcc1 = 1n ^ k1;

  // 参考 acc 不含窗口。把想要的值倒推过「部分累加的不完整块」，再倒推过 scramble。
  const sk0 = readLE64(kSecret, 128);
  const sk1 = readLE64(kSecret, 136);
  const d0 = u64(wantAcc0 - acc[0]);
  const d1 = u64(wantAcc1 - acc[1]);
  const pre0 = invScrambleLane(u64(scrambleLane(pre[0], sk0) + d0), sk0);
  const pre1 = invScrambleLane(u64(scrambleLane(pre[1], sk1) + d1), sk1);
  const delta0 = u64(pre0 - pre[0]);
  const delta1 = u64(pre1 - pre[1]);

  writeWindow(
    buf,
    base + s0 * 64,
    base + s1 * 64,
    delta0,
    delta1,
    readLE64(kSecret, 8 * s0),
    readLE64(kSecret, 8 * s0 + 8),
    readLE64(kSecret, 8 * s1),
    readLE64(kSecret, 8 * s1 + 8)
  );
}

/** 对应 Python `_last32_ok`（第 301 行）：最后 32 字节不与最后一条常规 stripe 重叠吗 */
export const last32Ok = (totalLen: number, prefixLen: number): boolean =>
  pymod(totalLen - 1, 64) >= 31 && prefixLen <= totalLen - 32;

/** 对应 Python `_solve_last32`（第 316 行）：解最后 32 字节（末尾 stripe 的 lane 4..7） */
export function solveLast32(
  acc: bigint[],
  buf: Uint8Array,
  totalLen: number,
  targetHash: bigint,
  nbBlocks: number,
  lastStart: number
): void {
  accumulateBlocks(acc, buf, 0, nbBlocks);

  const nbStripes = floordiv(totalLen - 1 - lastStart, 64);
  for (let s = 0; s < nbStripes; s++) {
    acc512(acc, buf, lastStart + s * 64, kSecret, s * 8);
  }

  const off = totalLen - 64;
  // 末尾 stripe 的 secret 偏移：128 - SECRET_LASTACC_START(7) = 121
  const secOff = 121;
  for (let i = 0; i < 4; i++) {
    const dv = readLE64(buf, off + i * 8);
    const sk = readLE64(kSecret, secOff + i * 8);
    const dk = dv ^ sk;
    acc[i ^ 1] = u64(acc[i ^ 1] + dv);
    acc[i] = u64(acc[i] + mul32x32(Number(dk & 0xffffffffn), Number(dk >> 32n)));
  }

  const k0 = readLE64(kSecret, 11);
  const k1 = readLE64(kSecret, 19);
  const k2 = readLE64(kSecret, 27);
  const k3 = readLE64(kSecret, 35);
  const k4 = readLE64(kSecret, 43);
  const k5 = readLE64(kSecret, 51);
  const k6 = readLE64(kSecret, 59);
  const k7 = readLE64(kSecret, 67);
  const headMix = u64(mul128Fold64(acc[0] ^ k0, acc[1] ^ k1) + mul128Fold64(acc[2] ^ k2, acc[3] ^ k3));
  const wantSum = u64(invAvalanche(targetHash) - u64(BigInt(totalLen) * PRIME64_1));
  const want4567 = u64(wantSum - headMix);

  const sk4 = readLE64(kSecret, secOff + 32);
  const sk5 = readLE64(kSecret, secOff + 40);
  const sk6 = readLE64(kSecret, secOff + 48);
  const sk7 = readLE64(kSecret, secOff + 56);
  const dv4 = u64((1n ^ k5) - acc[5]);
  const dv6 = u64(((1n << 32n) ^ k7) - acc[7]);

  const d4 = dv4 ^ sk4;
  const d6 = dv6 ^ sk6;
  const sk5Lo = sk5 & 0xffffffffn;
  const sk7Lo = sk7 & 0xffffffffn;
  const acc4Base = u64(acc[4] + sk5Lo + mul32x32(Number(d4 & 0xffffffffn), Number(d4 >> 32n)));
  const acc6Base = u64(acc[6] + sk7Lo + mul32x32(Number(d6 & 0xffffffffn), Number(d6 >> 32n)));

  const x6Lo = (acc6Base ^ k6) & 0xffffffffn;
  const m45Lo = (acc4Base ^ k4) & 0xffffffffn;
  const wantM67Lo = (want4567 - m45Lo) & 0xffffffffn;
  const dv7Hi = u64((wantM67Lo ^ (k6 >> 32n)) - (acc6Base >> 32n)) & 0xffffffffn;
  const mix67 = (x6Lo << 32n) | wantM67Lo;

  const wantM45 = u64(want4567 - mix67);
  const wantAcc4Hi = (wantM45 ^ k4) >> 32n;
  const dv5Hi = u64(wantAcc4Hi - (acc4Base >> 32n)) & 0xffffffffn;

  const dv5 = (dv5Hi << 32n) | sk5Lo;
  const dv7 = (dv7Hi << 32n) | sk7Lo;
  writeLE64(buf, off + 32, dv4);
  writeLE64(buf, off + 40, dv5);
  writeLE64(buf, off + 48, dv6);
  writeLE64(buf, off + 56, dv7);
}

/** 构造类型；`null` 表示这个长度/前缀无解 */
export type Construction = 'tail' | 'block' | 'last32' | null;

/** 对应 Python `choose_construction`（第 371 行） */
export function chooseConstruction(prefixLen: number, totalLen: number): Construction {
  if (totalLen <= 240) return null;
  const nbBlocks = floordiv(totalLen - 1, 1024);
  const lastStart = nbBlocks * 1024;
  if (tailPlan(totalLen, lastStart, prefixLen) !== null) return 'tail';
  if (blockOk(totalLen, nbBlocks, prefixLen)) return 'block';
  if (last32Ok(totalLen, prefixLen)) return 'last32';
  return null;
}

/**
 * 对应 Rose `wad.py:127` 的 `prefix_budget`：解算器还能把窗口放在其后的最长前缀
 * （frame + skippable 头）。比 `csz - 8` 更紧：那 32 个解出来的字节必须落在前缀之后，
 * 或在最后一条不完整块（tail），或在最后一条完整块（block）。
 */
export function prefixBudget(csz: number): number {
  if (csz <= 240) return 0;
  const nbBlocks = floordiv(csz - 1, 1024);
  const lastStart = nbBlocks * 1024;
  // 有 tail 解法的前缀是 1..n 的区间：前缀越长窗口越靠后，所以二分。
  let tail = 0;
  if (tailPlan(csz, lastStart, 1) !== null) {
    let lo = 1;
    let hi = csz;
    while (lo < hi) {
      const mid = floordiv(lo + hi + 1, 2);
      if (tailPlan(csz, lastStart, mid) !== null) lo = mid;
      else hi = mid - 1;
    }
    tail = lo;
  }
  let block = 0;
  if (nbBlocks >= 1) {
    const base = (nbBlocks - 1) * 1024;
    // 窗口是 (s0, s0 + 1)，s0 为偶数且 <= 14；第二条 stripe 必须在
    // XXH3 末尾那条不解的 64 字节 stripe 之前结束。
    let s0 = Math.min(14, floordiv(csz - base - 80, 64) - 1);
    s0 -= pymod(s0, 2);
    if (s0 >= 0) block = base + s0 * 64;
  }
  const last32 = pymod(csz - 1, 64) >= 31 ? csz - 32 : 0;
  return Math.max(tail, block, last32);
}

/**
 * 对应 Python `solve_xxh3_64_at_block`（第 386 行）：解任意完整 1024 字节块
 * `solveBlock` 的 stripe (0, 1) 处的 32 字节。
 *
 * 把解反向走过其后每条块的 scramble，于是这 32 字节可以待在内部填充区（如 Wwise BKHD），
 * 文件其余部分不动。返回新数组，入参不修改。
 */
export function solveXxh3_64AtBlock(buf: Uint8Array, targetHash: bigint, solveBlock: number): Uint8Array {
  const out = new Uint8Array(buf);
  const totalLen = out.length;
  const nbBlocks = floordiv(totalLen - 1, 1024);
  const lastStart = nbBlocks * 1024;
  if (!(solveBlock >= 0 && solveBlock < nbBlocks)) {
    throw new Error(`solveBlock ${solveBlock} out of range (nbBlocks=${nbBlocks})`);
  }

  const acc = accInit();
  accumulateBlocks(acc, out, 0, solveBlock);

  const base = solveBlock * 1024;
  for (let s = 0; s < 16; s++) {
    acc512(acc, out, base + s * 64, kSecret, s * 8, s === 0 || s === 1 ? 2 : 0);
  }
  const preSolve = acc.slice();
  scramble(acc);

  const blockDeltas: Array<[bigint, bigint]> = [];
  for (const d of blockSums(out, solveBlock + 1, nbBlocks)) {
    for (let i = 0; i < 8; i++) acc[i] = u64(acc[i] + d[i]);
    blockDeltas.push([d[0], d[1]]);
    scramble(acc);
  }

  const tailD: bigint[] = [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n];
  const nbStripes = floordiv(totalLen - 1 - lastStart, 64);
  for (let s = 0; s < nbStripes; s++) {
    acc512(tailD, out, lastStart + s * 64, kSecret, s * 8);
  }
  acc512(tailD, out, totalLen - 64, kSecret, 121);
  for (let i = 0; i < 8; i++) acc[i] = u64(acc[i] + tailD[i]);

  const mix0 = targetMix(targetHash, totalLen, acc);
  const k0 = readLE64(kSecret, 11);
  const k1 = readLE64(kSecret, 19);
  let w0 = u64((mix0 ^ k0) - tailD[0]);
  let w1 = u64((1n ^ k1) - tailD[1]);
  const sk0 = readLE64(kSecret, 128);
  const sk1 = readLE64(kSecret, 136);
  for (let i = blockDeltas.length - 1; i >= 0; i--) {
    w0 = u64(invScrambleLane(w0, sk0) - blockDeltas[i][0]);
    w1 = u64(invScrambleLane(w1, sk1) - blockDeltas[i][1]);
  }
  w0 = invScrambleLane(w0, sk0);
  w1 = invScrambleLane(w1, sk1);

  const delta0 = u64(w0 - preSolve[0]);
  const delta1 = u64(w1 - preSolve[1]);
  // k0_a, k1_a = secret[0..16)，k0_b, k1_b = secret[8..24)：即 k0, k1, k1, k2
  writeWindow(
    out,
    base,
    base + 64,
    delta0,
    delta1,
    readLE64(kSecret, 0),
    readLE64(kSecret, 8),
    readLE64(kSecret, 8),
    readLE64(kSecret, 16)
  );
  return out;
}

/**
 * 对应 Python `solve_xxh3_64_suffix`（第 452 行）：返回长度 `totalLen`、以 `prefix` 开头、
 * XXH3-64 等于 `targetHash` 的字节串。
 *
 * `filler` 省略时用 `crypto.randomBytes` 填满余下部分（Python 是 `os.urandom`）；
 * 给了 `filler` 就要求 `prefix.length + filler.length === totalLen`（可复现构建用）。
 */
export function solveXxh3_64Suffix(
  prefix: Uint8Array,
  totalLen: number,
  targetHash: bigint,
  filler?: Uint8Array
): Uint8Array {
  if (totalLen <= 240) throw new Error('totalLen must be > 240 bytes');
  const nbBlocks = floordiv(totalLen - 1, 1024);
  const lastStart = nbBlocks * 1024;
  const tail = totalLen - lastStart;

  const buf = new Uint8Array(totalLen);
  if (filler === undefined) {
    if (prefix.length > totalLen) {
      throw new Error('prefix must not be longer than totalLen');
    }
    buf.set(prefix, 0);
    buf.set(crypto.randomBytes(totalLen - prefix.length), prefix.length);
  } else {
    if (prefix.length + filler.length !== totalLen) {
      throw new Error('prefix.length + filler.length must equal totalLen');
    }
    buf.set(prefix, 0);
    buf.set(filler, prefix.length);
  }

  const acc = accInit();
  const mode = chooseConstruction(prefix.length, totalLen);
  if (mode === 'tail') {
    const plan = tailPlan(totalLen, lastStart, prefix.length);
    if (plan === null) throw new Error('internal: tail plan vanished');
    solveTail(acc, buf, totalLen, targetHash, nbBlocks, lastStart, plan);
  } else if (mode === 'block') {
    solveBlock(acc, buf, totalLen, targetHash, nbBlocks, lastStart, prefix.length);
  } else if (mode === 'last32') {
    solveLast32(acc, buf, totalLen, targetHash, nbBlocks, lastStart);
  } else {
    throw new Error(
      `No closed-form window fits a ${totalLen}-byte chunk with a ` +
        `${prefix.length}-byte prefix (tail ${tail} bytes, ${nbBlocks} full blocks).`
    );
  }
  return buf;
}

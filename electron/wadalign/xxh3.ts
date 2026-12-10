/**
 * XXH3-64 / XXH3-128（带 seed），移植自 xxHash v0.8.2 的参考实现。
 *
 * 为什么自己写：Rose 1.6 的 WAD 补丁靠 XXH3 才能成立 ——
 *   - 每个 WAD chunk 的校验和是 `xxhash.xxh3_64_intdigest(存储字节)`（`injection/wadalign/wad.py:31`）；
 *   - 补丁记录用 seeded XXH3-128 区分「同一校验和、不同字节」的槽（`wad.py:39`，seed 0x526F7365）。
 * Node 内建只有 xxhash64（见 `electron/utils/wad-hash.ts`），没有 XXH3，所以这里补上。
 *
 * 对照：Rose 的 Python 侧用 `xxhash==4.0.1`；本文件所有分支都在
 * `test/wadalign/xxh3.test.mjs` 里与该版本逐位对拍（0~64 KiB 多种长度、随机 seed、
 * 以及 >240 字节的长路径/多 block 路径和 seeded 自定义 secret）。
 *
 * 64 位运算一律 BigInt + 掩码，避免 JS Number 的 53 位精度问题。
 * 底层原语（`accumulate512` / `scrambleAcc` / `avalanche` …）额外导出，
 * 供 `xxh3-align.ts` 反解校验和时复用。
 */

/** 64 位掩码 */
export const M64 = (1n << 64n) - 1n;

export const PRIME32_1 = 0x9e3779b1n;
export const PRIME32_2 = 0x85ebca77n;
export const PRIME32_3 = 0xc2b2ae3dn;
export const PRIME64_1 = 0x9e3779b185ebca87n;
export const PRIME64_2 = 0xc2b2ae3d27d4eb4fn;
export const PRIME64_3 = 0x165667b19e3779f9n;
export const PRIME64_4 = 0x85ebca77c2b2ae63n;
export const PRIME64_5 = 0x27d4eb2f165667c5n;
/** XXH3 专用乘数（avalanche / rrmxmx 用） */
export const PRIME_MX1 = 0x165667919e3779f9n;
export const PRIME_MX2 = 0x9fb21c651e98df25n;

/** xxHash 的默认 secret（192 字节；取自 xxhash 4.0.1 模块内嵌的 kSecret，逐字节核对过） */
export const kSecret: Uint8Array = Uint8Array.from([
  0xb8, 0xfe, 0x6c, 0x39, 0x23, 0xa4, 0x4b, 0xbe, 0x7c, 0x01, 0x81, 0x2c, 0xf7, 0x21, 0xad, 0x1c, 0xde,
  0xd4, 0x6d, 0xe9, 0x83, 0x90, 0x97, 0xdb, 0x72, 0x40, 0xa4, 0xa4, 0xb7, 0xb3, 0x67, 0x1f, 0xcb, 0x79,
  0xe6, 0x4e, 0xcc, 0xc0, 0xe5, 0x78, 0x82, 0x5a, 0xd0, 0x7d, 0xcc, 0xff, 0x72, 0x21, 0xb8, 0x08, 0x46,
  0x74, 0xf7, 0x43, 0x24, 0x8e, 0xe0, 0x35, 0x90, 0xe6, 0x81, 0x3a, 0x26, 0x4c, 0x3c, 0x28, 0x52, 0xbb,
  0x91, 0xc3, 0x00, 0xcb, 0x88, 0xd0, 0x65, 0x8b, 0x1b, 0x53, 0x2e, 0xa3, 0x71, 0x64, 0x48, 0x97, 0xa2,
  0x0d, 0xf9, 0x4e, 0x38, 0x19, 0xef, 0x46, 0xa9, 0xde, 0xac, 0xd8, 0xa8, 0xfa, 0x76, 0x3f, 0xe3, 0x9c,
  0x34, 0x3f, 0xf9, 0xdc, 0xbb, 0xc7, 0xc7, 0x0b, 0x4f, 0x1d, 0x8a, 0x51, 0xe0, 0x4b, 0xcd, 0xb4, 0x59,
  0x31, 0xc8, 0x9f, 0x7e, 0xc9, 0xd9, 0x78, 0x73, 0x64, 0xea, 0xc5, 0xac, 0x83, 0x34, 0xd3, 0xeb, 0xc3,
  0xc5, 0x81, 0xa0, 0xff, 0xfa, 0x13, 0x63, 0xeb, 0x17, 0x0d, 0xdd, 0x51, 0xb7, 0xf0, 0xda, 0x49, 0xd3,
  0x16, 0x55, 0x26, 0x29, 0xd4, 0x68, 0x9e, 0x2b, 0x16, 0xbe, 0x58, 0x7d, 0x47, 0xa1, 0xfc, 0x8f, 0xf8,
  0xb8, 0xd1, 0x7a, 0xd0, 0x31, 0xce, 0x45, 0xcb, 0x3a, 0x8f, 0x95, 0x16, 0x04, 0x28, 0xaf, 0xd7, 0xfb,
  0xca, 0xbb, 0x4b, 0x40, 0x7e,
]);

// ==================== 底层原语（xxh3-align.ts 复用） ====================

/** 64 位无符号取模 */
export const u64 = (x: bigint): bigint => x & M64;

export const rotl64 = (x: bigint, r: number): bigint => u64((x << BigInt(r)) | (x >> BigInt(64 - r)));

export const swap32 = (x: number): number =>
  (((x << 24) & 0xff000000) | ((x << 8) & 0x00ff0000) | ((x >> 8) & 0x0000ff00) | (x >>> 24)) >>> 0;

export function swap64(x: bigint): bigint {
  const v = u64(x);
  let r = 0n;
  for (let i = 0; i < 8; i++) {
    r = (r << 8n) | ((v >> BigInt(i * 8)) & 0xffn);
  }
  return r;
}

export const readLE32 = (b: Uint8Array, off: number): number =>
  (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;

export function readLE64(b: Uint8Array, off: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) {
    v = (v << 8n) | BigInt(b[off + i]);
  }
  return v;
}

export function writeLE64(b: Uint8Array, off: number, v: bigint): void {
  const x = u64(v);
  for (let i = 0; i < 8; i++) {
    b[off + i] = Number((x >> BigInt(i * 8)) & 0xffn);
  }
}

/** 64x64 → (lo, hi) */
export function mult64to128(a: bigint, b: bigint): [bigint, bigint] {
  const p = u64(a) * u64(b);
  return [p & M64, (p >> 64n) & M64];
}

/** XXH3_mul128_fold64：128 位乘积的高低 64 位异或 */
export const mul128Fold64 = (a: bigint, b: bigint): bigint => {
  const p = u64(a) * u64(b);
  return ((p & M64) ^ ((p >> 64n) & M64)) & M64;
};

/** 32x32 → 64 位无符号乘法（16 位分块，避免 Math.imul 的符号问题） */
export function mul32x32(a: number, b: number): bigint {
  const al = a & 0xffff;
  const ah = (a >>> 16) & 0xffff;
  const bl = b & 0xffff;
  const bh = (b >>> 16) & 0xffff;
  const ll = BigInt(al) * BigInt(bl);
  const hl = BigInt(ah) * BigInt(bl);
  const lh = BigInt(al) * BigInt(bh);
  const hh = BigInt(ah) * BigInt(bh);
  return u64(ll + ((hl + lh) << 16n) + (hh << 32n));
}

/** 64 位异或右移 */
export const xorshift64 = (x: bigint, shift: number): bigint => u64(x ^ (x >> BigInt(shift)));

/** XXH3_avalanche */
export const avalanche = (h: bigint): bigint => {
  let x = u64(h);
  x ^= x >> 37n;
  x = u64(x * PRIME_MX1);
  x ^= x >> 32n;
  return x;
};

/** XXH64_avalanche（短输入的分支用它） */
export const xxh64Avalanche = (h: bigint): bigint => {
  let x = u64(h);
  x ^= x >> 33n;
  x = u64(x * PRIME64_2);
  x ^= x >> 29n;
  x = u64(x * PRIME64_3);
  x ^= x >> 32n;
  return x;
};

export const rrmxmx = (h: bigint, len: number): bigint => {
  let x = u64(h);
  x ^= rotl64(x, 49) ^ rotl64(x, 24);
  x = u64(x * PRIME_MX2);
  x ^= u64(BigInt(len) + (x >> 35n));
  x = u64(x * PRIME_MX2);
  return u64(x ^ (x >> 28n));
};

/** XXH3_mix16B */
export function mix16B(
  input: Uint8Array,
  iOff: number,
  secret: Uint8Array,
  sOff: number,
  seed: bigint
): bigint {
  const lo = readLE64(input, iOff) ^ u64(readLE64(secret, sOff) + seed);
  const hi = readLE64(input, iOff + 8) ^ u64(readLE64(secret, sOff + 8) - seed);
  return mul128Fold64(lo, hi);
}

const SECRET_SIZE_MIN = 136;
const MIDSIZE_STARTOFFSET = 3;
const MIDSIZE_LASTOFFSET = 17;
const SECRET_LASTACC_START = 7;
const SECRET_MERGEACCS_START = 11;
const SECRET_CONSUME_RATE = 8;
const STRIPE_LEN = 64;
const SECRET_DEFAULT_SIZE = 192;

/** 生成带 seed 的自定义 secret（长路径用） */
export function initCustomSecret(seed: bigint): Uint8Array {
  const out = new Uint8Array(SECRET_DEFAULT_SIZE);
  for (let i = 0; i < SECRET_DEFAULT_SIZE / 16; i++) {
    writeLE64(out, i * 16, readLE64(kSecret, i * 16) + seed);
    writeLE64(out, i * 16 + 8, readLE64(kSecret, i * 16 + 8) - seed);
  }
  return out;
}

// ==================== 长路径：累加器 ====================

/** XXH3_accumulate_512_scalar：一次处理 64 字节（8 条 lane） */
export function accumulate512(
  acc: bigint[],
  input: Uint8Array,
  iOff: number,
  secret: Uint8Array,
  sOff: number
): void {
  for (let i = 0; i < 8; i++) {
    const dataVal = readLE64(input, iOff + 8 * i);
    const dataKey = dataVal ^ readLE64(secret, sOff + 8 * i);
    acc[i ^ 1] = u64(acc[i ^ 1] + dataVal);
    const lo = Number(dataKey & 0xffffffffn);
    const hi = Number((dataKey >> 32n) & 0xffffffffn);
    acc[i] = u64(acc[i] + mul32x32(lo, hi));
  }
}

/** XXH3_scrambleAcc_scalar */
export function scrambleAcc(acc: bigint[], secret: Uint8Array, sOff: number): void {
  for (let i = 0; i < 8; i++) {
    let x = acc[i];
    x ^= x >> 47n;
    x ^= readLE64(secret, sOff + 8 * i);
    x = u64(x * PRIME32_1);
    acc[i] = x;
  }
}

/** XXH3_accumulate：nbStripes 条 64 字节 stripe，secret 每条纹前进 8 字节 */
export function accumulate(
  acc: bigint[],
  input: Uint8Array,
  iOff: number,
  secret: Uint8Array,
  sOff: number,
  nbStripes: number
): void {
  for (let n = 0; n < nbStripes; n++) {
    accumulate512(acc, input, iOff + n * STRIPE_LEN, secret, sOff + n * SECRET_CONSUME_RATE);
  }
}

const INIT_ACC = (): bigint[] => [
  PRIME32_3,
  PRIME64_1,
  PRIME64_2,
  PRIME64_3,
  PRIME64_4,
  PRIME32_2,
  PRIME64_5,
  PRIME32_1,
];

const mergeAccs = (acc: bigint[], secret: Uint8Array, sOff: number, start: bigint): bigint => {
  let result = u64(start);
  for (let i = 0; i < 4; i++) {
    result = u64(
      result +
        mul128Fold64(acc[2 * i] ^ readLE64(secret, sOff + 16 * i), acc[2 * i + 1] ^ readLE64(secret, sOff + 16 * i + 8))
    );
  }
  return avalanche(result);
};

/**
 * 长路径（len > 240）的累加过程，64 位与 128 位共用。
 * 返回累加器终态；调用方再用 mergeAccs 收尾（128 位收尾两次）。
 */
function hashLongAcc(input: Uint8Array, len: number, secret: Uint8Array): bigint[] {
  const acc = INIT_ACC();
  const secretSize = secret.length;
  const secretLimit = secretSize - STRIPE_LEN; // 192 - 64 = 128
  const nbBlocks = Math.floor((len - 1) / (STRIPE_LEN * 16));

  for (let n = 0; n < nbBlocks; n++) {
    accumulate(acc, input, n * 1024, secret, 0, 16);
    scrambleAcc(acc, secret, secretLimit);
  }

  // 最后不完整的一块
  const nbStripes = Math.floor((len - 1 - nbBlocks * 1024) / STRIPE_LEN);
  accumulate(acc, input, nbBlocks * 1024, secret, 0, nbStripes);
  // 末尾 64 字节单独累加
  accumulate512(acc, input, len - STRIPE_LEN, secret, secretLimit - SECRET_LASTACC_START);
  return acc;
}

function hashLong64(input: Uint8Array, len: number, secret: Uint8Array): bigint {
  const acc = hashLongAcc(input, len, secret);
  return mergeAccs(acc, secret, SECRET_MERGEACCS_START, u64(BigInt(len) * PRIME64_1));
}

function hashLong128(input: Uint8Array, len: number, secret: Uint8Array): [bigint, bigint] {
  const acc = hashLongAcc(input, len, secret);
  const lo = mergeAccs(acc, secret, SECRET_MERGEACCS_START, u64(BigInt(len) * PRIME64_1));
  const hi = mergeAccs(
    acc,
    secret,
    secret.length - STRIPE_LEN - SECRET_MERGEACCS_START,
    ~u64(BigInt(len) * PRIME64_2)
  );
  return [lo, hi];
}

// ==================== 短输入：64 位 ====================

const len1to3_64 = (input: Uint8Array, len: number, secret: Uint8Array, seed: bigint): bigint => {
  const c1 = input[0];
  const c2 = input[len >> 1];
  const c3 = input[len - 1];
  const combined = ((c1 << 16) | (c2 << 24) | c3 | (len << 8)) >>> 0;
  const bitflip = u64(BigInt((readLE32(secret, 0) ^ readLE32(secret, 4)) >>> 0) + seed);
  return xxh64Avalanche(BigInt(combined) ^ bitflip);
};

const len4to8_64 = (input: Uint8Array, len: number, secret: Uint8Array, seedIn: bigint): bigint => {
  let seed = seedIn;
  seed = u64(seed ^ (BigInt(swap32(Number(seed & 0xffffffffn))) << 32n));
  const input1 = readLE32(input, 0);
  const input2 = readLE32(input, len - 4);
  const bitflip = u64(u64(readLE64(secret, 8) ^ readLE64(secret, 16)) - seed);
  const input64 = u64(BigInt(input2) + (BigInt(input1) << 32n));
  return rrmxmx(input64 ^ bitflip, len);
};

const len9to16_64 = (input: Uint8Array, len: number, secret: Uint8Array, seed: bigint): bigint => {
  const bitflip1 = u64(u64(readLE64(secret, 24) ^ readLE64(secret, 32)) + seed);
  const bitflip2 = u64(u64(readLE64(secret, 40) ^ readLE64(secret, 48)) - seed);
  const inputLo = readLE64(input, 0) ^ bitflip1;
  const inputHi = readLE64(input, len - 8) ^ bitflip2;
  const acc = u64(
    BigInt(len) + swap64(inputLo) + inputHi + mul128Fold64(inputLo, inputHi)
  );
  return avalanche(acc);
};

const len0to16_64 = (input: Uint8Array, len: number, secret: Uint8Array, seed: bigint): bigint => {
  if (len > 8) return len9to16_64(input, len, secret, seed);
  if (len >= 4) return len4to8_64(input, len, secret, seed);
  if (len > 0) return len1to3_64(input, len, secret, seed);
  return xxh64Avalanche(u64(seed ^ readLE64(secret, 56) ^ readLE64(secret, 64)));
};

const len17to128_64 = (input: Uint8Array, len: number, secret: Uint8Array, seed: bigint): bigint => {
  let acc = u64(BigInt(len) * PRIME64_1);
  if (len > 32) {
    if (len > 64) {
      if (len > 96) {
        acc = u64(acc + mix16B(input, 48, secret, 96, seed));
        acc = u64(acc + mix16B(input, len - 64, secret, 112, seed));
      }
      acc = u64(acc + mix16B(input, 32, secret, 64, seed));
      acc = u64(acc + mix16B(input, len - 48, secret, 80, seed));
    }
    acc = u64(acc + mix16B(input, 16, secret, 32, seed));
    acc = u64(acc + mix16B(input, len - 32, secret, 48, seed));
  }
  acc = u64(acc + mix16B(input, 0, secret, 0, seed));
  acc = u64(acc + mix16B(input, len - 16, secret, 16, seed));
  return avalanche(acc);
};

const len129to240_64 = (input: Uint8Array, len: number, secret: Uint8Array, seed: bigint): bigint => {
  let acc = u64(BigInt(len) * PRIME64_1);
  const nbRounds = Math.floor(len / 16);
  for (let i = 0; i < 8; i++) {
    acc = u64(acc + mix16B(input, 16 * i, secret, 16 * i, seed));
  }
  acc = avalanche(acc);
  for (let i = 8; i < nbRounds; i++) {
    acc = u64(acc + mix16B(input, 16 * i, secret, 16 * (i - 8) + MIDSIZE_STARTOFFSET, seed));
  }
  acc = u64(acc + mix16B(input, len - 16, secret, SECRET_SIZE_MIN - MIDSIZE_LASTOFFSET, seed));
  return avalanche(acc);
};

// ==================== 短输入：128 位 ====================

const len1to3_128 = (input: Uint8Array, len: number, secret: Uint8Array, seed: bigint): [bigint, bigint] => {
  const c1 = input[0];
  const c2 = input[len >> 1];
  const c3 = input[len - 1];
  const combinedl = ((c1 << 16) | (c2 << 24) | c3 | (len << 8)) >>> 0;
  const combinedh = ((swap32(combinedl) << 13) | (swap32(combinedl) >>> 19)) >>> 0;
  const bitflipl = u64(BigInt((readLE32(secret, 0) ^ readLE32(secret, 4)) >>> 0) + seed);
  const bitfliph = u64(BigInt((readLE32(secret, 8) ^ readLE32(secret, 12)) >>> 0) - seed);
  return [xxh64Avalanche(BigInt(combinedl) ^ bitflipl), xxh64Avalanche(BigInt(combinedh) ^ bitfliph)];
};

const len4to8_128 = (input: Uint8Array, len: number, secret: Uint8Array, seedIn: bigint): [bigint, bigint] => {
  let seed = seedIn;
  seed = u64(seed ^ (BigInt(swap32(Number(seed & 0xffffffffn))) << 32n));
  const inputLo = readLE32(input, 0);
  const inputHi = readLE32(input, len - 4);
  const input64 = u64(BigInt(inputLo) + (BigInt(inputHi) << 32n));
  const bitflip = u64(u64(readLE64(secret, 16) ^ readLE64(secret, 24)) + seed);
  const keyed = input64 ^ bitflip;
  const prod = keyed * u64(PRIME64_1 + BigInt(len << 2));
  let low = prod & M64;
  let high = (prod >> 64n) & M64;
  high = u64(high + u64(low << 1n));
  low = u64(low ^ (high >> 3n));
  low = xorshift64(low, 35);
  low = u64(low * PRIME_MX2);
  low = xorshift64(low, 28);
  high = avalanche(high);
  return [low, high];
};

const len9to16_128 = (input: Uint8Array, len: number, secret: Uint8Array, seed: bigint): [bigint, bigint] => {
  const bitflipl = u64(u64(readLE64(secret, 32) ^ readLE64(secret, 40)) - seed);
  const bitfliph = u64(u64(readLE64(secret, 48) ^ readLE64(secret, 56)) + seed);
  const inputLo = readLE64(input, 0);
  let inputHi = readLE64(input, len - 8);
  const m = mult64to128(inputLo ^ inputHi ^ bitflipl, PRIME64_1);
  let lo = u64(m[0] + (BigInt(len - 1) << 54n));
  let hi = m[1];
  inputHi ^= bitfliph;
  hi = u64(hi + inputHi + mul32x32(Number(inputHi & 0xffffffffn), Number(PRIME32_2 - 1n)));
  lo ^= swap64(hi);
  const h = mult64to128(lo, PRIME64_2);
  lo = h[0];
  hi = u64(h[1] + u64(hi * PRIME64_2));
  return [avalanche(lo), avalanche(hi)];
};

const len0to16_128 = (input: Uint8Array, len: number, secret: Uint8Array, seed: bigint): [bigint, bigint] => {
  if (len > 8) return len9to16_128(input, len, secret, seed);
  if (len >= 4) return len4to8_128(input, len, secret, seed);
  if (len > 0) return len1to3_128(input, len, secret, seed);
  const bitflipl = u64(readLE64(secret, 64) ^ readLE64(secret, 72));
  const bitfliph = u64(readLE64(secret, 80) ^ readLE64(secret, 88));
  return [xxh64Avalanche(seed ^ bitflipl), xxh64Avalanche(seed ^ bitfliph)];
};

const mix32B = (
  acc: [bigint, bigint],
  input: Uint8Array,
  i1: number,
  i2: number,
  secret: Uint8Array,
  sOff: number,
  seed: bigint
): [bigint, bigint] => {
  let lo = u64(acc[0] + mix16B(input, i1, secret, sOff, seed));
  lo = u64(lo ^ (readLE64(input, i2) + readLE64(input, i2 + 8)));
  let hi = u64(acc[1] + mix16B(input, i2, secret, sOff + 16, seed));
  hi = u64(hi ^ (readLE64(input, i1) + readLE64(input, i1 + 8)));
  return [lo, hi];
};

const len17to128_128 = (input: Uint8Array, len: number, secret: Uint8Array, seed: bigint): [bigint, bigint] => {
  let acc: [bigint, bigint] = [u64(BigInt(len) * PRIME64_1), 0n];
  if (len > 32) {
    if (len > 64) {
      if (len > 96) {
        acc = mix32B(acc, input, 48, len - 64, secret, 96, seed);
      }
      acc = mix32B(acc, input, 32, len - 48, secret, 64, seed);
    }
    acc = mix32B(acc, input, 16, len - 32, secret, 32, seed);
  }
  acc = mix32B(acc, input, 0, len - 16, secret, 0, seed);
  let lo = u64(acc[0] + acc[1]);
  const hi = u64(u64(acc[0] * PRIME64_1) + u64(acc[1] * PRIME64_4) + u64((BigInt(len) - seed) * PRIME64_2));
  lo = avalanche(lo);
  return [lo, u64(0n - avalanche(hi))];
};

const len129to240_128 = (input: Uint8Array, len: number, secret: Uint8Array, seed: bigint): [bigint, bigint] => {
  let acc: [bigint, bigint] = [u64(BigInt(len) * PRIME64_1), 0n];
  const nbRounds = Math.floor(len / 32);
  for (let i = 0; i < 4; i++) {
    acc = mix32B(acc, input, 32 * i, 32 * i + 16, secret, 32 * i, seed);
  }
  acc = [avalanche(acc[0]), avalanche(acc[1])];
  for (let i = 4; i < nbRounds; i++) {
    acc = mix32B(acc, input, 32 * i, 32 * i + 16, secret, 32 * (i - 4) + MIDSIZE_STARTOFFSET, seed);
  }
  // 最后一个 32 字节块：参考实现这里传的是 `0ULL - seed`（与 64 位分支传 seed 不同）
  acc = mix32B(acc, input, len - 16, len - 32, secret, SECRET_SIZE_MIN - MIDSIZE_LASTOFFSET - 16, u64(0n - seed));
  let lo = u64(acc[0] + acc[1]);
  const hi = u64(u64(acc[0] * PRIME64_1) + u64(acc[1] * PRIME64_4) + u64((BigInt(len) - seed) * PRIME64_2));
  lo = avalanche(lo);
  return [lo, u64(0n - avalanche(hi))];
};

// ==================== 对外接口 ====================

/**
 * XXH3-64（`xxhash.xxh3_64_intdigest(data, seed=0)`）。
 * 返回无符号 64 位 BigInt，比较时用 BigInt 而不是 Number。
 */
export function xxh3_64(data: Uint8Array, seed: bigint = 0n): bigint {
  const len = data.length;
  seed = u64(seed);
  if (len <= 16) return len0to16_64(data, len, kSecret, seed);
  if (len <= 128) return len17to128_64(data, len, kSecret, seed);
  if (len <= 240) return len129to240_64(data, len, kSecret, seed);
  return hashLong64(data, len, seed === 0n ? kSecret : initCustomSecret(seed));
}

/** XXH3-64 的便捷封装：结果的 16 位十六进制（与 Python `hex()` 去掉前缀一致） */
export const xxh3_64Hex = (data: Uint8Array, seed = 0n): string =>
  xxh3_64(data, seed).toString(16).padStart(16, '0');

/** XXH3-128，返回 [low64, high64] */
export function xxh3_128(data: Uint8Array, seed: bigint = 0n): [bigint, bigint] {
  const len = data.length;
  seed = u64(seed);
  if (len <= 16) return len0to16_128(data, len, kSecret, seed);
  if (len <= 128) return len17to128_128(data, len, kSecret, seed);
  if (len <= 240) return len129to240_128(data, len, kSecret, seed);
  return hashLong128(data, len, seed === 0n ? kSecret : initCustomSecret(seed));
}

/**
 * XXH3-128 的十六进制摘要：`xxhash.xxh3_128(data, seed=...).hexdigest()`。
 * 高位在前（32 个十六进制字符）。
 */
export function xxh3_128Hex(data: Uint8Array, seed = 0n): string {
  const [lo, hi] = xxh3_128(data, seed);
  return hi.toString(16).padStart(16, '0') + lo.toString(16).padStart(16, '0');
}

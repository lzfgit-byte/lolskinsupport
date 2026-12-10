// 打包时全局 Buffer 可能被别的依赖换成 polyfill（feross/buffer），和 zlib/adm-zip 的原生
// Buffer 混用会在 .equals() 处抛「Argument must be a Buffer」：这里固定用 Node 原生的。
import { Buffer } from 'node:buffer';

/**
 * PROP 对象 blob 的类型化树解码 / 编码。
 *
 * 对应 Rose 1.6.0 的 `injection/wadalign/bintree.py`（提交 a9b755cd）。
 * propbin 把每个对象当成不透明字节；要改其中某个属性就得先解出树：字段、
 * 嵌套结构、list、map。只解要改的对象（decodeObject），编码时重算每一层的
 * size 字段。定长值保留原始字节，所以没改过的值（含 float NaN）逐位还原。
 *
 * 值类型（格式里的类型字节）：
 *
 *   0 none  1 bool  2 i8  3 u8  4 i16  5 u16  6 i32  7 u32  8 i64  9 u64
 *   10 f32  11 vec2  12 vec3  13 vec4  14 mtx44  15 rgba  16 string
 *   17 hash（FNV-1a 32；26.21 之后也有 8 字节的 XXH3）  18 file（XXH64）
 *   128 list  129 list2  130 pointer  131 embed  132 link  133 option
 *   134 map  135 flag
 *
 * 文件里不存 hash 的宽度。和 LeagueToolkit 的 ltk_meta 一样，每块有尺寸的
 * 区域（对象、结构、list、map）各自推断：list 的 hash 由 size 和 count 反推；
 * map 的 key/value 找唯一一种正好结束在 size 上的组合；对象/结构的字段按文件
 * 顺序先试 4 字节再试 8 字节，走到头不对就回溯。见 Python `_read_fields`。
 *
 * 与 Python 的差异（均为有意为之，见报告）：
 *  - Python 用 `struct.error` / `IndexError` 表示截断，这里统一是 BinTreeError；
 *    但 decodeObject / rewritePaths 的成功 / 失败判定与 Python 一致。
 *  - Python 是任意精度 int；这里的 8 字节整数（i64/u64/file/8 字节 hash）
 *    读出来是 bigint，4 字节以内是 number。写入时按 bigint 计算、超范围抛错
 *    （Python 是 struct.error / OverflowError）。
 *  - `rewritePaths` 的 `strings` 键是「小写字节串」的 latin1 字符串（Python 的
 *    bytes 键），`files` 的键是 u64（number 或 bigint 都可以查）。
 */

export class BinTreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BinTreeError';
  }
}

// ==================== 常量（bintree.py:30..49） ====================

export const NONE = 0;
export const BOOL = 1;
export const I8 = 2;
export const U8 = 3;
export const I16 = 4;
export const U16 = 5;
export const I32 = 6;
export const U32 = 7;
export const I64 = 8;
export const U64 = 9;
export const F32 = 10;
export const VEC2 = 11;
export const VEC3 = 12;
export const VEC4 = 13;
export const MTX44 = 14;
export const RGBA = 15;
export const STRING = 16;
export const HASH = 17;
export const FILE = 18;
export const LIST = 128;
export const LIST2 = 129;
export const POINTER = 130;
export const EMBED = 131;
export const LINK = 132;
export const OPTION = 133;
export const MAP = 134;
export const FLAG = 135;

/** 定长值（含 link / flag / file）的字节数；不在表里的（string、hash、容器）单独处理。 */
export const FIXED_SIZES: Record<number, number> = Object.freeze({
  [NONE]: 0,
  [BOOL]: 1,
  [I8]: 1,
  [U8]: 1,
  [I16]: 2,
  [U16]: 2,
  [I32]: 4,
  [U32]: 4,
  [I64]: 8,
  [U64]: 8,
  [F32]: 4,
  [VEC2]: 8,
  [VEC3]: 12,
  [VEC4]: 16,
  [MTX44]: 64,
  [RGBA]: 4,
  [FILE]: 8,
  [LINK]: 4,
  [FLAG]: 1,
});

/** hash 允许的宽度，回溯推断时按这个顺序试。 */
export const HASH_WIDTHS: readonly number[] = Object.freeze([4, 8]);

/**
 * 整数类型。Python 里是 struct 格式串（"<b" 等），TS 没有 struct，
 * 换成本模块写 encode / scalar 要用的 (字节数, 是否有符号)。
 */
export interface IntFormat {
  size: number;
  signed: boolean;
}

export const INT_FORMATS: Record<number, IntFormat> = Object.freeze({
  [I8]: { size: 1, signed: true },
  [U8]: { size: 1, signed: false },
  [I16]: { size: 2, signed: true },
  [U16]: { size: 2, signed: false },
  [I32]: { size: 4, signed: true },
  [U32]: { size: 4, signed: false },
  [I64]: { size: 8, signed: true },
  [U64]: { size: 8, signed: false },
});

/** f32 / vec2 / vec3 / vec4 / mtx44 的浮点个数。 */
export const FLOAT_COUNTS: Record<number, number> = Object.freeze({
  [F32]: 1,
  [VEC2]: 2,
  [VEC3]: 3,
  [VEC4]: 4,
  [MTX44]: 16,
});

/** 两种 list 容器。 */
export const CONTAINERS: readonly number[] = Object.freeze([LIST, LIST2]);

/** pointer / embed，值是 Struct（或 null）。 */
export const STRUCTS: readonly number[] = Object.freeze([POINTER, EMBED]);

/** 名字 -> 类型字节（gamedata.py 用）。 */
export const KIND_NAMES: Record<string, number> = Object.freeze({
  none: NONE,
  bool: BOOL,
  i8: I8,
  u8: U8,
  i16: I16,
  u16: U16,
  i32: I32,
  u32: U32,
  i64: I64,
  u64: U64,
  f32: F32,
  vec2: VEC2,
  vec3: VEC3,
  vec4: VEC4,
  mtx44: MTX44,
  rgba: RGBA,
  string: STRING,
  hash: HASH,
  file: FILE,
  list: LIST,
  list2: LIST2,
  pointer: POINTER,
  embed: EMBED,
  link: LINK,
  option: OPTION,
  map: MAP,
  flag: FLAG,
});

/** 除 hash 以外只有 4 字节一种宽度的种类（回溯时单宽度）。 */
const ONLY_4: readonly number[] = Object.freeze([4]);

const isContainerKind = (kind: number): boolean => kind === LIST || kind === LIST2;

const isStructKind = (kind: number): boolean => kind === POINTER || kind === EMBED;

// ==================== 基础读写 ====================

const asBuffer = (data: Uint8Array): Uint8Array =>
  Buffer.isBuffer(data) ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

const need = (buf: Uint8Array, off: number, size: number, what: string): void => {
  if (off < 0 || off + size > buf.length) {
    throw new BinTreeError(`truncated ${what} at ${off}`);
  }
};

const u16 = (buf: Uint8Array, off: number): number => buf[off] | (buf[off + 1] << 8);

const u32 = (buf: Uint8Array, off: number): number =>
  (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;

const u64 = (buf: Uint8Array, off: number): bigint => {
  let value = 0n;
  for (let i = 7; i >= 0; i--) {
    value = (value << 8n) | BigInt(buf[off + i]);
  }
  return value;
};

/** 截断的拷贝：Value 里存的是 Python 的 bytes 切片（独立对象），不共享大 buffer。 */
const slice = (buf: Uint8Array, start: number, end: number): Buffer =>
  Buffer.from(buf.subarray(start, end));

/** 有符号 / 无符号小端整数 -> bigint（asInt 用）。 */
const readInt = (data: Uint8Array, size: number, signed: boolean): bigint => {
  let value = 0n;
  for (let i = size - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(data[i]);
  }
  if (signed) {
    const bits = BigInt(8 * size);
    const sign = 1n << (bits - 1n);
    if (value & sign) {
      value -= 1n << bits;
    }
  }
  return value;
};

/** bigint -> 定长小端字节（负数按补码）。 */
const intBytes = (value: bigint, size: number): Buffer => {
  const out = Buffer.alloc(size);
  let v = value < 0n ? value + (1n << BigInt(8 * size)) : value;
  for (let i = 0; i < size; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
};

// ==================== 值 / 结构 / 字段 / 对象（bintree.py:64..124） ====================

/**
 * 一个值。
 *
 * data 按 kind 区分：定长类型存原始字节；string 存字节；list / list2 / option
 * 存 `[元素类型, 值数组]`；map 存 `[key 类型, value 类型, [键值对]]`；
 * pointer / embed 存 Struct，空指针为 null。
 */
export type ValueData =
  | Uint8Array
  | [number, Value[]]
  | [number, number, Array<[Value, Value]>]
  | Struct
  | null;

export class Value {
  kind: number;
  data: ValueData;

  constructor(kind: number, data: ValueData) {
    this.kind = kind;
    this.data = data;
  }

  /** 按 Python 语义读成整数；8 字节整数返回 bigint，4 字节以内返回 number。 */
  asInt(): number | bigint {
    const data = this.data as Uint8Array;
    const format = INT_FORMATS[this.kind];
    if (format) {
      const value = readInt(data, format.size, format.signed);
      return format.size <= 4 ? Number(value) : value;
    }
    if (this.kind === HASH) {
      return data.length <= 4 ? u32(data, 0) : readInt(data, data.length, false);
    }
    if (this.kind === LINK) {
      return u32(data, 0);
    }
    if (this.kind === FILE) {
      return readInt(data, data.length, false);
    }
    if (this.kind === BOOL || this.kind === FLAG) {
      return data[0];
    }
    throw new BinTreeError(`kind ${this.kind} is not an integer`);
  }

  /** Python `Value.__eq__`：kind 相同、data 按值相等。 */
  equals(other: unknown): boolean {
    return other instanceof Value && this.kind === other.kind && deepEquals(this.data, other.data);
  }
}

/** 一个字段：名字的 FNV-1a 和值。 */
export class Field {
  name: number;
  value: Value;

  constructor(name: number, value: Value) {
    this.name = name;
    this.value = value;
  }

  equals(other: unknown): boolean {
    return other instanceof Field && this.name === other.name && this.value.equals(other.value);
  }
}

/** pointer / embed 的值：一个类哈希和按顺序的字段。 */
export class Struct {
  classHash: number;
  fields: Field[];

  constructor(classHash: number, fields: Field[] = []) {
    this.classHash = classHash;
    this.fields = fields;
  }

  get(nameHash: number): Field | undefined {
    return this.fields.find((field) => field.name === nameHash);
  }

  equals(other: unknown): boolean {
    if (!(other instanceof Struct) || this.classHash !== other.classHash) {
      return false;
    }
    return (
      this.fields.length === other.fields.length &&
      this.fields.every((field, i) => field.equals(other.fields[i]))
    );
  }
}

/** 一个解出来的对象：路径哈希、类哈希、顶层字段。 */
export class BinObject {
  pathHash: number;
  classHash: number;
  fields: Field[];

  constructor(pathHash: number, classHash: number, fields: Field[] = []) {
    this.pathHash = pathHash;
    this.classHash = classHash;
    this.fields = fields;
  }

  get(nameHash: number): Field | undefined {
    return this.fields.find((field) => field.name === nameHash);
  }

  /** 把自己当成 Struct（共享字段数组），路径遍历时对象和结构一样看待。 */
  get asStruct(): Struct {
    return new Struct(this.classHash, this.fields);
  }

  equals(other: unknown): boolean {
    if (
      !(other instanceof BinObject) ||
      this.pathHash !== other.pathHash ||
      this.classHash !== other.classHash
    ) {
      return false;
    }
    return (
      this.fields.length === other.fields.length &&
      this.fields.every((field, i) => field.equals(other.fields[i]))
    );
  }
}

const deepEquals = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) {
        return false;
      }
    }
    return true;
  }
  if (a instanceof Value && b instanceof Value) {
    return a.equals(b);
  }
  if (a instanceof Field && b instanceof Field) {
    return a.equals(b);
  }
  if (a instanceof Struct && b instanceof Struct) {
    return a.equals(b);
  }
  if (a instanceof BinObject && b instanceof BinObject) {
    return a.equals(b);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEquals(item, b[i]));
  }
  return false;
};

// ==================== 解码（bintree.py:128..252） ====================

/**
 * 读一个值，返回 [值, 结束偏移]。
 * 对应 Python `_read_value`（bintree.py:128）。
 */
const readValue = (buf: Uint8Array, off: number, kind: number, hashWidth = 4): [Value, number] => {
  const fixed = FIXED_SIZES[kind];
  if (fixed !== undefined) {
    need(buf, off, fixed, `value of kind ${kind}`);
    return [new Value(kind, slice(buf, off, off + fixed)), off + fixed];
  }
  if (kind === HASH) {
    need(buf, off, hashWidth, 'hash');
    return [new Value(kind, slice(buf, off, off + hashWidth)), off + hashWidth];
  }
  if (kind === STRING) {
    need(buf, off, 2, 'string length');
    const length = u16(buf, off);
    const end = off + 2 + length;
    if (end > buf.length) {
      throw new BinTreeError(`truncated string at ${off}`);
    }
    return [new Value(kind, slice(buf, off + 2, end)), end];
  }
  if (isContainerKind(kind)) {
    need(buf, off, 9, `list at ${off}`);
    const item = buf[off];
    const size = u32(buf, off + 1);
    const count = u32(buf, off + 5);
    const end = off + 5 + size;
    let width = 4;
    if (item === HASH && count) {
      // list 的 hash 宽度只能从 size 和 count 反推（bintree.py:150）
      width = Math.trunc((size - 4) / count);
      if (!HASH_WIDTHS.includes(width) || width * count !== size - 4) {
        throw new BinTreeError(`list of hashes at ${off}: ${size - 4} bytes for ${count} items`);
      }
    }
    let pos = off + 9;
    const items: Value[] = [];
    for (let i = 0; i < count; i++) {
      const [value, after] = readValue(buf, pos, item, width);
      items.push(value);
      pos = after;
    }
    if (pos !== end) {
      const delta = pos - end;
      throw new BinTreeError(`list at ${off}: ${delta >= 0 ? '+' : ''}${delta} bytes off its size`);
    }
    return [new Value(kind, [item, items]), end];
  }
  if (isStructKind(kind)) {
    need(buf, off, 4, 'struct class');
    const classHash = u32(buf, off);
    if (classHash === 0) {
      return [new Value(kind, null), off + 4];
    }
    need(buf, off + 4, 6, 'struct header');
    const size = u32(buf, off + 4);
    const count = u16(buf, off + 8);
    const end = off + 8 + size;
    if (end > buf.length) {
      throw new BinTreeError(`struct at ${off} runs past its container`);
    }
    return [new Value(kind, new Struct(classHash, readFields(buf, off + 10, end, count))), end];
  }
  if (kind === OPTION) {
    need(buf, off, 2, 'option');
    const item = buf[off];
    const count = buf[off + 1];
    let pos = off + 2;
    const items: Value[] = [];
    for (let i = 0; i < count; i++) {
      const [value, after] = readValue(buf, pos, item, hashWidth);
      items.push(value);
      pos = after;
    }
    return [new Value(kind, [item, items]), pos];
  }
  if (kind === MAP) {
    need(buf, off, 10, `map at ${off}`);
    const keyKind = buf[off];
    const valueKind = buf[off + 1];
    const size = u32(buf, off + 2);
    const count = u32(buf, off + 6);
    const end = off + 6 + size;
    const keyWidths = keyKind === HASH ? HASH_WIDTHS : ONLY_4;
    const valueWidths = valueKind === HASH ? HASH_WIDTHS : ONLY_4;
    const found: Array<Array<[Value, Value]>> = [];
    // 4/4 先试：能对上就直接定案（bintree.py:184）
    let decided = false;
    for (const keyWidth of keyWidths) {
      if (decided) {
        break;
      }
      for (const valueWidth of valueWidths) {
        let pos = off + 10;
        const pairs: Array<[Value, Value]> = [];
        try {
          for (let i = 0; i < count; i++) {
            const [key, afterKey] = readValue(buf, pos, keyKind, keyWidth);
            const [value, afterValue] = readValue(buf, afterKey, valueKind, valueWidth);
            pairs.push([key, value]);
            pos = afterValue;
          }
        } catch {
          continue;
        }
        if (pos === end) {
          found.push(pairs);
          if (keyWidth === 4 && valueWidth === 4) {
            decided = true;
            break;
          }
        }
      }
    }
    if (found.length !== 1) {
      throw new BinTreeError(
        `map at ${off}: ${found.length ? 'more than one' : 'no'} reading ends at its size`
      );
    }
    return [new Value(kind, [keyKind, valueKind, found[0]]), end];
  }
  throw new BinTreeError(`unknown value kind ${kind} at ${off}`);
};

/**
 * 从 pos 读 count 个字段，必须正好结束在 end：hash 字段（或装着 hash 的
 * option）先按 4 字节读，不对再按 8 字节，按文件顺序回溯。
 * 对应 Python `_read_fields`（bintree.py:203）。
 */
const readFields = (buf: Uint8Array, pos: number, end: number, count: number): Field[] => {
  const fields: Field[] = [];
  // Python 用一个单元素列表存预算，递归里递减
  let steps = 1024 + 16 * Math.max(0, end - pos);

  const walk = (start: number): boolean => {
    if (fields.length === count) {
      return start === end;
    }
    steps -= 1;
    if (steps < 0) {
      throw new BinTreeError(`fields at ${pos}: too many hash width combinations`);
    }
    if (start + 5 > buf.length) {
      return false;
    }
    const name = u32(buf, start);
    const kind = buf[start + 4];
    const widths = holdsHash(buf, start) ? HASH_WIDTHS : ONLY_4;
    for (const width of widths) {
      let value: Value;
      let after: number;
      try {
        [value, after] = readValue(buf, start + 5, kind, width);
      } catch {
        continue;
      }
      if (after > end) {
        continue;
      }
      fields.push(new Field(name, value));
      if (walk(after)) {
        return true;
      }
      fields.pop();
    }
    return false;
  };

  if (!walk(pos)) {
    throw new BinTreeError(`fields at ${pos}: no reading ends at offset ${end}`);
  }
  return fields;
};

/**
 * start 处的字段是不是 hash、或装着 hash 的 option（这种字段才有第二种宽度）。
 * 对应 Python `_holds_hash`（bintree.py:237）。
 */
const holdsHash = (buf: Uint8Array, start: number): boolean => {
  const kind = start + 4 < buf.length ? buf[start + 4] : undefined;
  if (kind === HASH) {
    return true;
  }
  if (kind === OPTION && start + 6 < buf.length) {
    return buf[start + 5] === HASH && buf[start + 6] === 1;
  }
  return false;
};

/**
 * 把对象 blob（路径哈希、字段数、字段）解成树。
 * 对应 Python `decode_object`（bintree.py:246）。
 */
export const decodeObject = (classHash: number, blob: Uint8Array): BinObject => {
  const buf = asBuffer(blob);
  if (buf.length < 6) {
    throw new BinTreeError(`truncated object: ${buf.length} bytes, needs at least 6`);
  }
  const pathHash = u32(buf, 0);
  const count = u16(buf, 4);
  return new BinObject(pathHash, classHash, readFields(buf, 6, buf.length, count));
};

// ==================== 编码（bintree.py:257..333） ====================

/** 可增长的小端写入器；size 字段先占位、写完再回填。 */
class Writer {
  private buf: Buffer = Buffer.alloc(1024);
  length = 0;

  private ensure(size: number): void {
    if (this.length + size <= this.buf.length) {
      return;
    }
    let capacity = this.buf.length * 2;
    while (capacity < this.length + size) {
      capacity *= 2;
    }
    const next = Buffer.alloc(capacity);
    this.buf.copy(next, 0, 0, this.length);
    this.buf = next;
  }

  bytes(data: Uint8Array): void {
    this.ensure(data.length);
    this.buf.set(data, this.length);
    this.length += data.length;
  }

  u8(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new BinTreeError(`u8 out of range: ${value}`);
    }
    this.ensure(1);
    this.buf[this.length++] = value;
  }

  u16(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new BinTreeError(`u16 out of range: ${value}`);
    }
    this.ensure(2);
    this.buf.writeUInt16LE(value, this.length);
    this.length += 2;
  }

  u32(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new BinTreeError(`u32 out of range: ${value}`);
    }
    this.ensure(4);
    this.buf.writeUInt32LE(value, this.length);
    this.length += 4;
  }

  patchU32(at: number, value: number): void {
    this.buf.writeUInt32LE(value >>> 0, at);
  }

  take(): Buffer {
    return Buffer.from(this.buf.subarray(0, this.length));
  }
}

/** 对应 Python `_check_kind`（bintree.py:311）。 */
const checkKind = (value: Value, kind: number): void => {
  if (value.kind !== kind) {
    throw new BinTreeError(`a value of kind ${value.kind} where kind ${kind} goes`);
  }
};

/** 对应 Python `_write_value`（bintree.py:257），所有 size 字段重算。 */
const writeValue = (out: Writer, value: Value): void => {
  const { kind, data } = value;
  const fixed = FIXED_SIZES[kind];
  if (fixed !== undefined) {
    const bytes = data as Uint8Array;
    if (bytes.length !== fixed) {
      throw new BinTreeError(`value of kind ${kind} holds ${bytes.length} bytes, not ${fixed}`);
    }
    out.bytes(bytes);
    return;
  }
  if (kind === HASH) {
    const bytes = data as Uint8Array;
    if (!HASH_WIDTHS.includes(bytes.length)) {
      throw new BinTreeError(`a hash of ${bytes.length} bytes`);
    }
    out.bytes(bytes);
    return;
  }
  if (kind === STRING) {
    const bytes = data as Uint8Array;
    if (bytes.length > 0xffff) {
      throw new BinTreeError('string longer than 65,535 bytes');
    }
    out.u16(bytes.length);
    out.bytes(bytes);
    return;
  }
  if (isContainerKind(kind)) {
    const [item, items] = data as [number, Value[]];
    const start = out.length;
    out.u8(item);
    out.u32(0);
    out.u32(items.length);
    for (const value of items) {
      checkKind(value, item);
      writeValue(out, value);
    }
    out.patchU32(start + 1, out.length - start - 5);
    return;
  }
  if (isStructKind(kind)) {
    const struct = data as Struct | null;
    if (struct === null) {
      out.u32(0);
      return;
    }
    const start = out.length;
    out.u32(struct.classHash);
    out.u32(0);
    out.u16(struct.fields.length);
    for (const field of struct.fields) {
      writeField(out, field);
    }
    out.patchU32(start + 4, out.length - start - 8);
    return;
  }
  if (kind === OPTION) {
    const [item, items] = data as [number, Value[]];
    if (items.length > 1) {
      throw new BinTreeError('an option holds at most one value');
    }
    out.u8(item);
    out.u8(items.length);
    for (const value of items) {
      checkKind(value, item);
      writeValue(out, value);
    }
    return;
  }
  if (kind === MAP) {
    const [keyKind, valueKind, pairs] = data as [number, number, Array<[Value, Value]>];
    const start = out.length;
    out.u8(keyKind);
    out.u8(valueKind);
    out.u32(0);
    out.u32(pairs.length);
    for (const [key, value] of pairs) {
      checkKind(key, keyKind);
      checkKind(value, valueKind);
      writeValue(out, key);
      writeValue(out, value);
    }
    out.patchU32(start + 2, out.length - start - 6);
    return;
  }
  throw new BinTreeError(`unknown value kind ${kind}`);
};

/** 对应 Python `_write_field`（bintree.py:316）。 */
const writeField = (out: Writer, field: Field): void => {
  out.u32(field.name);
  out.u8(field.value.kind);
  writeValue(out, field.value);
};

/**
 * 编码一个对象（类哈希存在对象外面，所以这里不写）。
 * 对应 Python `encode_object`（bintree.py:321）。
 */
export const encodeObject = (obj: BinObject): Buffer => {
  const out = new Writer();
  out.u32(obj.pathHash);
  out.u16(obj.fields.length);
  for (const field of obj.fields) {
    writeField(out, field);
  }
  return out.take();
};

/** 编码单个值（Python `encode_value`，bintree.py:329）。 */
export const encodeValue = (value: Value): Buffer => {
  const out = new Writer();
  writeValue(out, value);
  return out.take();
};

/**
 * 深拷贝 Value / Struct / Field / BinObject / 数组，不共享可变部分
 * （字节串按 Python 的 bytes 一样共享，因为它不可变）。
 * 对应 Python `clone`（bintree.py:335）。
 */
export const clone = (value: Value | Struct | Field | BinObject | unknown): any => {
  if (value instanceof Value) {
    const { kind, data } = value;
    if (isContainerKind(kind) || kind === OPTION) {
      const [item, items] = data as [number, Value[]];
      return new Value(kind, [item, items.map((itemValue) => clone(itemValue))]);
    }
    if (kind === MAP) {
      const [keyKind, valueKind, pairs] = data as [number, number, Array<[Value, Value]>];
      const copied = pairs.map(([key, item]) => [clone(key), clone(item)] as [Value, Value]);
      return new Value(kind, [keyKind, valueKind, copied]);
    }
    if (isStructKind(kind)) {
      return new Value(kind, data === null ? null : clone(data as Struct));
    }
    return new Value(kind, data);
  }
  if (value instanceof Struct) {
    return new Struct(
      value.classHash,
      value.fields.map((field) => clone(field))
    );
  }
  if (value instanceof Field) {
    return new Field(value.name, clone(value.value));
  }
  if (value instanceof BinObject) {
    return new BinObject(
      value.pathHash,
      value.classHash,
      value.fields.map((field) => clone(field))
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => clone(item));
  }
  const name = (value as { constructor?: { name?: string } })?.constructor?.name ?? typeof value;
  throw new TypeError(`cannot clone ${name}`);
};

// ==================== 不解码、只改字符串 / file 的快速重写（bintree.py:358..484） ====================

/** 内部信号：读不下去（Python 的 `_Mismatch`）。 */
class Mismatch extends Error {}

/** 当前调用的 targets（Python 的模块级全局 `_TARGETS`）。 */
let currentTargets: number[] | null = null;

/** 二分找第一个 >= start 的下标（Python bisect.bisect_left）。 */
const bisectLeft = (sorted: number[], value: number): number => {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
};

/** [start, end) 里没有 target 时返回 true。注意 targets 为空数组时和 Python 一样恒为 true。 */
const untouched = (start: number, end: number): boolean => {
  if (currentTargets === null) {
    return false;
  }
  const index = bisectLeft(currentTargets, start);
  return index === currentTargets.length || currentTargets[index] >= end;
};

/**
 * 把字节串按键做小写（只转 ASCII，和 Python 的 bytes.lower 一致），再按 latin1
 * 解成字符串 —— 这样和 Python 用 bytes 当字典键等价（一字节对一字符）。
 */
const lowerAsciiLatin1 = (data: Uint8Array): string => {
  let text = '';
  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    text += String.fromCharCode(byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte);
  }
  return text;
};

const replacementFor = (
  table: Map<string, Uint8Array> | Record<string, Uint8Array>,
  key: string
): Uint8Array | undefined => {
  if (table instanceof Map) {
    return table.get(key);
  }
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
};

const fileReplacementFor = (
  table: Map<number | bigint, number | bigint> | Record<string, number | bigint>,
  key: bigint
): number | bigint | undefined => {
  if (table instanceof Map) {
    const direct = table.get(key);
    if (direct !== undefined) {
      return direct;
    }
    const asNumber = Number(key);
    return Number.isSafeInteger(asNumber) ? table.get(asNumber) : undefined;
  }
  const text = key.toString(10);
  return Object.prototype.hasOwnProperty.call(table, text) ? table[text] : undefined;
};

const readAt = (buf: Uint8Array, off: number, size: number): Uint8Array => {
  if (off < 0 || off + size > buf.length) {
    throw new Mismatch();
  }
  return buf.subarray(off, off + size);
};

/**
 * 走一遍 blob，把 text 命中 `strings` 的 string 值和命中 `files` 的 file 值换掉，
 * 周围的 size 全部重算。hash 一律按 4 字节读；读不通就返回 null（交给 decodeObject）。
 * 对应 Python `rewrite_paths`（bintree.py:364）。
 *
 * `strings` 的键是小写字节串的 latin1 字符串；`files` 的键是 u64。
 * `targets` 是待替换值在 blob 里的偏移（升序）：list / map / struct 里没有
 * 目标时整块原样拷贝，连读都不读。
 */
export const rewritePaths = (
  blob: Uint8Array,
  strings: Map<string, Uint8Array> | Record<string, Uint8Array>,
  files: Map<number | bigint, number | bigint> | Record<string, number | bigint>,
  targets: number[] | null = null
): Buffer | null => {
  const buf = asBuffer(blob);
  currentTargets = targets ?? null;
  const out = new Writer();

  const rewriteValue = (off: number, kind: number): number => {
    const fixed = FIXED_SIZES[kind];
    if (fixed !== undefined) {
      if (kind === FILE) {
        const raw = readAt(buf, off, 8);
        const replacement = fileReplacementFor(files, u64(buf, off));
        if (replacement === undefined) {
          out.bytes(raw);
        } else {
          // Python 的 struct.pack("<Q", new) 对负数 / 超过 2^64-1 / 非整数抛
          // struct.error，被 rewrite_paths 吞掉后返回 None —— 这里同样放弃。
          let value: bigint;
          if (typeof replacement === 'bigint') {
            value = replacement;
          } else if (Number.isInteger(replacement)) {
            value = BigInt(replacement);
          } else {
            throw new Mismatch();
          }
          if (value < 0n || value >= 1n << 64n) {
            throw new Mismatch();
          }
          out.bytes(intBytes(value, 8));
        }
      } else {
        out.bytes(readAt(buf, off, fixed));
      }
      return off + fixed;
    }
    if (kind === HASH) {
      out.bytes(readAt(buf, off, 4));
      return off + 4;
    }
    if (kind === STRING) {
      if (off + 2 > buf.length) {
        throw new Mismatch();
      }
      const length = u16(buf, off);
      const end = off + 2 + length;
      if (end > buf.length) {
        throw new Mismatch();
      }
      const replacement = strings
        ? replacementFor(strings, lowerAsciiLatin1(buf.subarray(off + 2, end)))
        : undefined;
      if (replacement === undefined) {
        out.bytes(buf.subarray(off, end));
      } else {
        out.u16(replacement.length);
        out.bytes(replacement);
      }
      return end;
    }
    if (isContainerKind(kind)) {
      readAt(buf, off, 9);
      const item = buf[off];
      const size = u32(buf, off + 1);
      const count = u32(buf, off + 5);
      const end = off + 5 + size;
      if (untouched(off, end)) {
        out.bytes(readAt(buf, off, end - off));
        return end;
      }
      const start = out.length;
      out.bytes(buf.subarray(off, off + 9));
      let pos = off + 9;
      for (let i = 0; i < count; i++) {
        pos = rewriteValue(pos, item);
      }
      if (pos !== end) {
        throw new Mismatch();
      }
      out.patchU32(start + 1, out.length - start - 5);
      return end;
    }
    if (isStructKind(kind)) {
      readAt(buf, off, 4);
      const classHash = u32(buf, off);
      if (classHash === 0) {
        out.bytes(buf.subarray(off, off + 4));
        return off + 4;
      }
      readAt(buf, off + 4, 6);
      const size = u32(buf, off + 4);
      const count = u16(buf, off + 8);
      const end = off + 8 + size;
      if (untouched(off, end)) {
        out.bytes(readAt(buf, off, end - off));
        return end;
      }
      const start = out.length;
      out.bytes(buf.subarray(off, off + 10));
      let pos = off + 10;
      for (let i = 0; i < count; i++) {
        readAt(buf, pos, 5);
        out.bytes(buf.subarray(pos, pos + 5));
        pos = rewriteValue(pos + 5, buf[pos + 4]);
      }
      if (pos !== end) {
        throw new Mismatch();
      }
      out.patchU32(start + 4, out.length - start - 8);
      return end;
    }
    if (kind === OPTION) {
      readAt(buf, off, 2);
      const item = buf[off];
      const count = buf[off + 1];
      out.bytes(buf.subarray(off, off + 2));
      let pos = off + 2;
      for (let i = 0; i < count; i++) {
        pos = rewriteValue(pos, item);
      }
      return pos;
    }
    if (kind === MAP) {
      readAt(buf, off, 10);
      const keyKind = buf[off];
      const valueKind = buf[off + 1];
      const size = u32(buf, off + 2);
      const count = u32(buf, off + 6);
      const end = off + 6 + size;
      if (untouched(off, end)) {
        out.bytes(readAt(buf, off, end - off));
        return end;
      }
      const start = out.length;
      out.bytes(buf.subarray(off, off + 10));
      let pos = off + 10;
      for (let i = 0; i < count; i++) {
        pos = rewriteValue(pos, keyKind);
        pos = rewriteValue(pos, valueKind);
      }
      if (pos !== end) {
        throw new Mismatch();
      }
      out.patchU32(start + 2, out.length - start - 6);
      return end;
    }
    throw new Mismatch();
  };

  try {
    if (buf.length < 6) {
      throw new Mismatch();
    }
    const count = u16(buf, 4);
    out.bytes(buf.subarray(0, 6));
    let pos = 6;
    for (let i = 0; i < count; i++) {
      if (pos + 5 > buf.length) {
        throw new Mismatch();
      }
      out.bytes(buf.subarray(pos, pos + 5));
      pos = rewriteValue(pos + 5, buf[pos + 4]);
    }
    if (pos !== buf.length) {
      return null;
    }
  } catch (error) {
    if (error instanceof Mismatch || error instanceof BinTreeError) {
      return null;
    }
    throw error;
  } finally {
    currentTargets = null;
  }
  return out.take();
};

// ==================== 用 TS 值造 Value（bintree.py:489..508） ====================

/** struct.pack 能接受的范围（含），用于把 Python 的 struct.error 换成 BinTreeError。 */
const INT_RANGES: Record<number, [bigint, bigint]> = {
  [I8]: [-0x80n, 0x7fn],
  [U8]: [0n, 0xffn],
  [I16]: [-0x8000n, 0x7fffn],
  [U16]: [0n, 0xffffn],
  [I32]: [-0x80000000n, 0x7fffffffn],
  [U32]: [0n, 0xffffffffn],
  [I64]: [-(1n << 63n), (1n << 63n) - 1n],
  [U64]: [0n, (1n << 64n) - 1n],
};

export type ScalarInput = number | bigint | boolean | string | Uint8Array | readonly number[];

const toBigInt = (value: ScalarInput, kind: number): bigint => {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === 'boolean') {
    return value ? 1n : 0n;
  }
  throw new BinTreeError(`kind ${kind} is not an integer`);
};

const toByteArray = (value: ScalarInput, kind: number): Buffer => {
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  if (typeof value === 'number') {
    // Python 的 bytes(n)：n 个零字节（bytes(-1) 报 ValueError）
    if (!Number.isInteger(value) || value < 0) {
      throw new BinTreeError(`kind ${kind}: byte count ${value} out of range`);
    }
    return Buffer.alloc(value);
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    const items = Array.from(value as ArrayLike<number>);
    const out = Buffer.alloc(items.length);
    items.forEach((item, i) => {
      if (!Number.isInteger(item) || item < 0 || item > 0xff) {
        throw new BinTreeError(`kind ${kind}: byte ${item} out of range`);
      }
      out[i] = item;
    });
    return out;
  }
  throw new BinTreeError(`kind ${kind} is not a byte sequence`);
};

/**
 * 用 TS 值造一个定长或 string 的 Value（除了 struct.pack 的范围检查没有别的检查）。
 * 对应 Python `scalar`（bintree.py:489）。
 */
export const scalar = (kind: number, python: ScalarInput): Value => {
  const format = INT_FORMATS[kind];
  if (format) {
    const big = toBigInt(python, kind);
    const [low, high] = INT_RANGES[kind];
    if (big < low || big > high) {
      throw new BinTreeError(`integer ${big} out of range for kind ${kind}`);
    }
    return new Value(kind, intBytes(big, format.size));
  }
  if (kind === BOOL || kind === FLAG) {
    return new Value(kind, Buffer.from([python ? 1 : 0]));
  }
  if (FLOAT_COUNTS[kind] !== undefined) {
    const items = kind === F32 ? [python as number] : Array.from(python as ArrayLike<number>);
    if (items.length !== FLOAT_COUNTS[kind]) {
      throw new BinTreeError(
        `kind ${kind} needs ${FLOAT_COUNTS[kind]} floats, got ${items.length}`
      );
    }
    const out = Buffer.alloc(items.length * 4);
    items.forEach((item, i) => {
      out.writeFloatLE(Number(item), i * 4);
    });
    return new Value(kind, out);
  }
  if (kind === RGBA) {
    return new Value(kind, toByteArray(python, kind));
  }
  if (kind === HASH) {
    const big = toBigInt(python, kind);
    if (big < 0n || big >= 1n << 64n) {
      throw new BinTreeError(`hash ${big} does not fit in 8 bytes`);
    }
    return new Value(kind, intBytes(big, big > 0xffffffffn ? 8 : 4));
  }
  if (kind === LINK) {
    const big = toBigInt(python, kind);
    if (big < 0n || big > 0xffffffffn) {
      throw new BinTreeError(`link ${big} out of range`);
    }
    return new Value(kind, intBytes(big, 4));
  }
  if (kind === FILE) {
    const big = toBigInt(python, kind);
    if (big < 0n || big >= 1n << 64n) {
      throw new BinTreeError(`file ${big} does not fit in 8 bytes`);
    }
    return new Value(kind, intBytes(big, 8));
  }
  if (kind === STRING) {
    if (typeof python === 'string') {
      return new Value(kind, Buffer.from(python, 'utf8'));
    }
    return new Value(kind, toByteArray(python, kind));
  }
  throw new BinTreeError(`kind ${kind} is not a scalar`);
};

/**
 * 32 位 FNV-1a（名字 / 类 / 对象路径 / link 的哈希，ASCII 小写）。
 * 对应 Python `fnv1a`（bintree.py:56）；和 propbin 的 `fnv1a32` 结果一致。
 */
export const fnv1a = (text: string): number => {
  let hash = 0x811c9dc5;
  const bytes = Buffer.from(text.toLowerCase(), 'utf8');
  for (const byte of bytes) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash;
};

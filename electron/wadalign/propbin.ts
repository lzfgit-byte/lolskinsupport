// 打包时全局 Buffer 可能被别的依赖换成 polyfill（feross/buffer），和 zlib/adm-zip 的原生
// Buffer 混用会在 .equals() 处抛「Argument must be a Buffer」：这里固定用 Node 原生的。
import { Buffer } from 'node:buffer';

/**
 * League of Legends PROP（属性 bin）v3 容器的最小读写实现。
 *
 * 对应 Rose 1.6.0 的 `injection/wadalign/propbin.py`（提交 a9b755cd）。
 *
 * 真实皮肤路径需要的不只是尾部原始字节：WAD 目录里的解压后大小必须精确，
 * 而且 .bin 必须仍然可解析。本模块把每个对象 blob 原样保留，只做真正需要的
 * 修改：
 *
 *  * 依赖列表（追加来源皮肤 bin 的路径），
 *  * 根对象的路径哈希（把 ``SkinN`` 重映射到目标槽位），
 *  * 根对象上的两个字符串（entry name 和 description），
 *  * 合成填充对象，每个装一个长 ASCII 字符串。
 *
 * 合成对象和常量都对齐参考实现（``data/chunks/1112190965948679243.sample.zst``）：
 * 类哈希 ``0x45cd899f``、一个字符串属性 ``0xecf1c6bc``、路径哈希从 ``0x7f9a0001``
 * 起、65500 字节的 ``0x61`` 字符串（在 u16 上限 65535 以下）。用这些规则从装好的
 * ``skin1.bin``/``skin0.bin`` 重建，能逐字节复现参考 payload。
 *
 * 只支持 PROP v3。v1/v2 的 header 不同，这里用不到。
 *
 * ---------------------------------------------------------------------------
 * 已移植（wadalign 主路径用到的全部）：
 *   PropError、PropHeader、SIMPLE_SIZES 等常量、PropBin.parse、toBytes、
 *   objectPath、findObject、rootIndex、properties、findProperty、getString、
 *   setString、replacePathHash、addDependency、appendDummy、appendDummyCount、
 *   stripToSkinCore、objectCount、summary、PropBin.valueEnd（Python `_value_end`）、
 *   fnv1a32、skinRootHashes、skinDependency、dummyEntryCost。
 *
 * 未移植（1.5 时代遗留的构造器，wadalign 主路径不再走；1.6.0 里只被旧流程 /
 * finisher / emote / icon / title / companion 使用）：
 *   build_skin_payload、build_companion_payload、build_emote_payload、
 *   build_icon_payload、build_title_payload、build_finisher_payload、
 *   build_finisher_ui_payload、discover_finishers，
 *   以及它们的私有辅助：_get_u32、_set_u32、_get_embed_item_id、
 *   _rebalance_string_field，和这些函数专用的常量
 *   （CEREMONY_CLASS、FINISHER_FIELD、HASH_TYPE、NEXUS_FINISHER_CLASS、
 *   FINISHER_FOLDER_RE、EMOTE_ID_HASH、EMOTE_DESC_HASH、ICON_ID_HASH、
 *   ICON_TEX_HASH、ICON_TAG_HASH、CATALOG_ENTRY_HASH、ITEM_ID_HASH、
 *   LOCALIZED_NAME_HASH、TITLE_ACQ_HASH、U32_TYPE、EMBED_TYPE）。
 *   调用方若还需要它们，得在本次移植之外单独补（它们依赖 finisher/emote 的业务
 *   决策，不属于纯算法模块）。
 *
 * 字节级无损：parse 后再 toBytes() 与输入逐字节相等；除非显式调用
 * setString / replacePathHash / addDependency / appendDummy / stripToSkinCore。
 */

export const VERSION = 3;

/** PROP 魔数（Python `PROP_MAGIC = b"PROP"`）。 */
export const PROP_MAGIC = Buffer.from([0x50, 0x52, 0x4f, 0x50]);

export const STRING_TYPE = 16;
export const NAME_HASH = 0x2d78c328;
export const DESCRIPTION_HASH = 0x939e7b29;

export const DUMMY_CLASS_HASH = 0x45cd899f;
export const DUMMY_FIELD_HASH = 0xecf1c6bc;
export const DUMMY_PATH_BASE = 0x7f9a0001;
/** Python 是 `DUMMY_BYTE = b"a"`；填充字节。 */
export const DUMMY_BYTE = 0x61;
export const DUMMY_STRING_MAX = 65_500;
export const STRING_MAX = 65_535;

/**
 * 定长标量 / 向量的属性值字节数。字符串（16）和容器单独处理；12..15 是
 * 向量 / 矩阵。
 */
export const SIMPLE_SIZES: Record<number, number> = Object.freeze({
  0: 0,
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
  17: 4,
  18: 8,
});

/** 属性 bin 解析 / 重建不安全时抛出（Python 里是 ValueError 的子类）。 */
export class PropError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PropError';
  }
}

/** 一个顶层属性头（Python 的 PropHeader 数据类）。 */
export interface PropHeader {
  nameHash: number;
  type: number;
  valueOff: number;
  end: number;
}

/** `summary()` 的返回结构；字段名对齐 Python 版本。 */
export interface PropSummary {
  version: number;
  dependencies: string[];
  objects: number;
  classes: string[];
  bytes: number;
}

/** Python 的 f"{n:#010x}"：0x + 至少 8 位十六进制。 */
const hex32 = (value: number): string => `0x${(value >>> 0).toString(16).padStart(8, '0')}`;

/** Python 的 f"{n:,}"。 */
const fmt = (value: number): string => {
  const text = String(value);
  return text.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
};

const asBuffer = (data: Uint8Array): Buffer =>
  Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

/** Python `bytes.replace` 的等价实现：从左到右替换非重叠的 old。 */
const replaceAllBytes = (blob: Buffer, oldBytes: Buffer, newBytes: Buffer): Buffer => {
  let at = blob.indexOf(oldBytes);
  if (at < 0) {
    return blob;
  }
  const chunks: Buffer[] = [];
  let from = 0;
  while (at >= 0) {
    chunks.push(blob.subarray(from, at));
    chunks.push(newBytes);
    from = at + oldBytes.length;
    at = blob.indexOf(oldBytes, from);
  }
  chunks.push(blob.subarray(from));
  return Buffer.concat(chunks);
};

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && Buffer.compare(a as Buffer, b as Buffer) === 0;

export class PropBin {
  version: number;
  dependencies: Buffer[];
  classes: number[];
  /** 每个对象：路径哈希（u32）+ 属性数（u16）+ 原始属性字节。 */
  objects: Buffer[];
  meta: Record<string, unknown>;

  constructor(
    version: number = VERSION,
    dependencies: Buffer[] = [],
    classes: number[] = [],
    objects: Buffer[] = [],
    meta: Record<string, unknown> = {}
  ) {
    this.version = version;
    this.dependencies = dependencies;
    this.classes = classes;
    this.objects = objects;
    this.meta = meta;
  }

  // ---------------------------------------------------------------- 解析

  /** 对应 Python `PropBin.parse`（propbin.py:88）。 */
  static parse(data: Uint8Array): PropBin {
    const buf = asBuffer(data);
    if (buf.length < 12 || !buf.subarray(0, 4).equals(PROP_MAGIC)) {
      throw new PropError('not a PROP file');
    }
    const version = buf.readUInt32LE(4);
    const depCount = buf.readUInt32LE(8);
    if (version !== VERSION) {
      throw new PropError(`unsupported PROP version ${version}`);
    }
    let pos = 12;
    const dependencies: Buffer[] = [];
    for (let i = 0; i < depCount; i++) {
      if (pos + 2 > buf.length) {
        throw new PropError('truncated dependency length');
      }
      const size = buf.readUInt16LE(pos);
      pos += 2;
      if (pos + size > buf.length) {
        throw new PropError('truncated dependency string');
      }
      dependencies.push(Buffer.from(buf.subarray(pos, pos + size)));
      pos += size;
    }
    if (pos + 4 > buf.length) {
      throw new PropError('truncated object count');
    }
    const objectCount = buf.readUInt32LE(pos);
    pos += 4;
    if (objectCount > 100_000) {
      throw new PropError(`implausible object count ${fmt(objectCount)}`);
    }
    if (pos + 4 * objectCount > buf.length) {
      throw new PropError('truncated class hash table');
    }
    const classes: number[] = [];
    for (let i = 0; i < objectCount; i++) {
      classes.push(buf.readUInt32LE(pos));
      pos += 4;
    }
    const objects: Buffer[] = [];
    for (let index = 0; index < objectCount; index++) {
      if (pos + 4 > buf.length) {
        throw new PropError(`truncated object ${index} size`);
      }
      const size = buf.readUInt32LE(pos);
      pos += 4;
      if (size < 6 || pos + size > buf.length) {
        throw new PropError(`object ${index} size ${fmt(size)} does not fit`);
      }
      const blob = Buffer.from(buf.subarray(pos, pos + size));
      const propCount = blob.readUInt16LE(4);
      if (propCount > 10_000) {
        throw new PropError(`object ${index} has implausible prop count`);
      }
      objects.push(blob);
      pos += size;
    }
    if (pos !== buf.length) {
      throw new PropError(`${fmt(buf.length - pos)} trailing bytes after last object`);
    }
    return new PropBin(version, dependencies, classes, objects);
  }

  // ---------------------------------------------------------------- 写回

  /** 对应 Python `to_bytes`（propbin.py:136）。 */
  toBytes(): Buffer {
    if (this.classes.length !== this.objects.length) {
      throw new PropError('class/object count mismatch');
    }
    if (!Number.isInteger(this.version) || this.version < 0 || this.version > 0xffffffff) {
      throw new PropError(`version ${this.version} does not fit in a u32`);
    }
    const chunks: Buffer[] = [];
    chunks.push(PROP_MAGIC);
    const head = Buffer.alloc(8);
    head.writeUInt32LE(this.version, 0);
    head.writeUInt32LE(this.dependencies.length, 4);
    chunks.push(head);
    for (const dependency of this.dependencies) {
      if (dependency.length > STRING_MAX) {
        throw new PropError('dependency path is over the u16 limit');
      }
      const size = Buffer.alloc(2);
      size.writeUInt16LE(dependency.length, 0);
      chunks.push(size, dependency);
    }
    const count = Buffer.alloc(4);
    count.writeUInt32LE(this.classes.length, 0);
    chunks.push(count);
    for (const classHash of this.classes) {
      if (!Number.isInteger(classHash) || classHash < 0 || classHash > 0xffffffff) {
        throw new PropError(`class hash ${classHash} does not fit in a u32`);
      }
      const field = Buffer.alloc(4);
      field.writeUInt32LE(classHash, 0);
      chunks.push(field);
    }
    for (const blob of this.objects) {
      const size = Buffer.alloc(4);
      size.writeUInt32LE(blob.length, 0);
      chunks.push(size, blob);
    }
    return Buffer.concat(chunks);
  }

  objectPath(index: number): number {
    const blob = this.objects[index];
    if (blob === undefined) {
      throw new PropError(`object index ${index} out of range`);
    }
    if (blob.length < 4) {
      throw new PropError(`object ${index}: truncated path hash`);
    }
    return blob.readUInt32LE(0);
  }

  /** 对应 Python `find_object`（propbin.py:153）。 */
  findObject(pathHash: number): number {
    for (let index = 0; index < this.objects.length; index++) {
      if (this.objectPath(index) === pathHash) {
        return index;
      }
    }
    throw new PropError(`no object with path hash ${hex32(pathHash)}`);
  }

  /** 对应 Python `root_index`（propbin.py:159）。 */
  rootIndex(preferred: number | null = null): number {
    if (preferred !== null) {
      if (!Number.isInteger(preferred) || preferred < 0 || preferred >= this.objects.length) {
        throw new PropError(`object index ${preferred} out of range`);
      }
      return preferred;
    }
    return 0;
  }

  // ---------------------------------------------------------------- 属性

  /**
   * 一个属性值占多少字节；返回它在 blob 里的结束偏移。
   * 对应 Python `PropBin._value_end`（propbin.py:168）。
   */
  static valueEnd(blob: Buffer, off: number, typeId: number): number {
    if (Object.prototype.hasOwnProperty.call(SIMPLE_SIZES, typeId)) {
      return off + SIMPLE_SIZES[typeId];
    }
    if (typeId === 16) {
      if (off + 2 > blob.length) {
        throw new PropError('truncated string length');
      }
      return off + 2 + blob.readUInt16LE(off);
    }
    if (typeId === 128 || typeId === 129) {
      if (off + 9 > blob.length) {
        throw new PropError('truncated list header');
      }
      return off + 9 + blob.readUInt32LE(off + 1);
    }
    if (typeId === 130 || typeId === 131) {
      if (off + 8 > blob.length) {
        throw new PropError('truncated embedded header');
      }
      return off + 8 + blob.readUInt32LE(off + 4);
    }
    if (typeId === 132) {
      return off + 4;
    }
    if (typeId === 133) {
      if (off + 2 > blob.length) {
        throw new PropError('truncated option header');
      }
      const elemType = blob[off];
      const present = blob[off + 1];
      return present ? PropBin.valueEnd(blob, off + 2, elemType) : off + 2;
    }
    if (typeId === 134) {
      if (off + 10 > blob.length) {
        throw new PropError('truncated map header');
      }
      return off + 10 + blob.readUInt32LE(off + 2);
    }
    if (typeId === 135) {
      return off + 1;
    }
    throw new PropError(`unsupported property type ${typeId} at offset ${fmt(off)}`);
  }

  /** 对应 Python `properties`（propbin.py:202）。 */
  properties(objIndex: number): PropHeader[] {
    const blob = this.objects[objIndex];
    if (blob === undefined) {
      throw new PropError(`object index ${objIndex} out of range`);
    }
    if (blob.length < 6) {
      throw new PropError(`object ${objIndex}: truncated object header`);
    }
    const propCount = blob.readUInt16LE(4);
    const out: PropHeader[] = [];
    let pos = 6;
    for (let i = 0; i < propCount; i++) {
      if (pos + 5 > blob.length) {
        throw new PropError(`object ${objIndex}: truncated property header`);
      }
      const nameHash = blob.readUInt32LE(pos);
      const type = blob[pos + 4];
      const valueOff = pos + 5;
      const end = PropBin.valueEnd(blob, valueOff, type);
      if (end > blob.length) {
        throw new PropError(`object ${objIndex}: property overruns its object`);
      }
      out.push({ nameHash, type, valueOff, end });
      pos = end;
    }
    if (pos !== blob.length) {
      throw new PropError(`object ${objIndex}: parsed ${fmt(pos)} of ${fmt(blob.length)} bytes`);
    }
    return out;
  }

  /**
   * 找第一个名字哈希匹配的顶层属性。故意只找到第一个就停：根对象的
   * entry name / description 都是靠前的属性，不必为了改它们去趟后面的不透明类型。
   * 对应 Python `find_property`（propbin.py:224）。
   */
  findProperty(objIndex: number, nameHash: number): PropHeader {
    const blob = this.objects[objIndex];
    if (blob === undefined) {
      throw new PropError(`object index ${objIndex} out of range`);
    }
    if (blob.length < 6) {
      throw new PropError(`object ${objIndex}: truncated object header`);
    }
    const propCount = blob.readUInt16LE(4);
    let pos = 6;
    for (let i = 0; i < propCount; i++) {
      if (pos + 5 > blob.length) {
        throw new PropError(`object ${objIndex}: truncated property header`);
      }
      const found = blob.readUInt32LE(pos);
      const type = blob[pos + 4];
      const valueOff = pos + 5;
      const end = PropBin.valueEnd(blob, valueOff, type);
      if (end > blob.length) {
        throw new PropError(`object ${objIndex}: property overruns its object`);
      }
      if (found === nameHash) {
        return { nameHash: found, type, valueOff, end };
      }
      pos = end;
    }
    throw new PropError(
      `object ${objIndex}: no property ${hex32(nameHash)} in its first ${propCount} headers`
    );
  }

  /** 对应 Python `get_string`（propbin.py:251）。 */
  getString(objIndex: number, nameHash: number): Buffer {
    const prop = this.findProperty(objIndex, nameHash);
    if (prop.type !== STRING_TYPE) {
      throw new PropError(
        `object ${objIndex}: property ${hex32(nameHash)} is type ${prop.type}, not string`
      );
    }
    const blob = this.objects[objIndex];
    const length = blob.readUInt16LE(prop.valueOff);
    return Buffer.from(blob.subarray(prop.valueOff + 2, prop.valueOff + 2 + length));
  }

  /** 对应 Python `set_string`（propbin.py:261）。 */
  setString(objIndex: number, nameHash: number, value: Uint8Array): void {
    if (value.length > STRING_MAX) {
      throw new PropError(`string is ${fmt(value.length)} bytes, over the u16 limit`);
    }
    const prop = this.findProperty(objIndex, nameHash);
    if (prop.type !== STRING_TYPE) {
      throw new PropError(
        `object ${objIndex}: property ${hex32(nameHash)} is type ${prop.type}, not string`
      );
    }
    const blob = this.objects[objIndex];
    const size = Buffer.alloc(2);
    size.writeUInt16LE(value.length, 0);
    this.objects[objIndex] = Buffer.concat([
      blob.subarray(0, prop.valueOff),
      size,
      Buffer.from(value),
      blob.subarray(prop.end),
    ]);
  }

  // ---------------------------------------------------------------- 结构改动

  /**
   * 在每个对象 blob 里把 32 位路径哈希 old 换成 new。
   *
   * 这对应厂商的重映射：根对象的路径和指向它的 ObjectLink 引用都会变。
   * 返回发生变化的 blob 个数。依赖与类哈希不动。
   * 对应 Python `replace_path_hash`（propbin.py:279）。
   */
  replacePathHash(oldHash: number, newHash: number): number {
    if (!Number.isInteger(oldHash) || oldHash < 0 || oldHash > 0xffffffff) {
      throw new PropError(`path hash ${oldHash} does not fit in a u32`);
    }
    if (!Number.isInteger(newHash) || newHash < 0 || newHash > 0xffffffff) {
      throw new PropError(`path hash ${newHash} does not fit in a u32`);
    }
    const oldBytes = Buffer.alloc(4);
    oldBytes.writeUInt32LE(oldHash, 0);
    const newBytes = Buffer.alloc(4);
    newBytes.writeUInt32LE(newHash, 0);
    let changed = 0;
    for (let index = 0; index < this.objects.length; index++) {
      const blob = this.objects[index];
      const replaced = replaceAllBytes(blob, oldBytes, newBytes);
      if (!sameBytes(replaced, blob)) {
        this.objects[index] = replaced;
        changed += 1;
      }
    }
    return changed;
  }

  /** 对应 Python `add_dependency`（propbin.py:296）。返回是否真的追加了。 */
  addDependency(path: string | Uint8Array): boolean {
    const dependency = typeof path === 'string' ? Buffer.from(path, 'utf8') : Buffer.from(path);
    if (this.dependencies.some((existing) => sameBytes(existing, dependency))) {
      return false;
    }
    if (dependency.length > STRING_MAX) {
      throw new PropError('dependency path is over the u16 limit');
    }
    this.dependencies.push(dependency);
    return true;
  }

  /**
   * 追加一个合成填充对象：一个类哈希、一个长 ASCII 字符串属性。
   * 对应 Python `append_dummy`（propbin.py:305）。
   */
  appendDummy(stringLen: number, pathIndex = 0): void {
    if (!Number.isInteger(stringLen) || stringLen < 0 || stringLen > DUMMY_STRING_MAX) {
      throw new PropError(`dummy string length ${stringLen} out of range`);
    }
    const pathHash = DUMMY_PATH_BASE + pathIndex;
    if (!Number.isInteger(pathHash) || pathHash < 0 || pathHash > 0xffffffff) {
      throw new PropError(`dummy path hash ${pathHash} does not fit in a u32`);
    }
    for (let index = 0; index < this.objects.length; index++) {
      if (this.objectPath(index) === pathHash) {
        throw new PropError(`dummy path hash ${hex32(pathHash)} already exists`);
      }
    }
    const header = Buffer.alloc(13);
    header.writeUInt32LE(pathHash, 0);
    header.writeUInt16LE(1, 4);
    header.writeUInt32LE(DUMMY_FIELD_HASH, 6);
    header[10] = STRING_TYPE;
    header.writeUInt16LE(stringLen, 11);
    this.objects.push(Buffer.concat([header, Buffer.alloc(stringLen, DUMMY_BYTE)]));
    this.classes.push(DUMMY_CLASS_HASH);
  }

  /** 对应 Python `append_dummy_count`（propbin.py:334）。 */
  appendDummyCount(count: number, stringLen: number = DUMMY_STRING_MAX): void {
    for (let index = 0; index < count; index++) {
      this.appendDummy(stringLen, index);
    }
  }

  /**
   * 只保留根 / resolver 对象，依赖只留原始皮肤 bin 一条。
   * 对应 Python `strip_to_skin_core`（propbin.py:319）。
   */
  stripToSkinCore(dep: string | Uint8Array, rootHash: number, resolverHash: number): boolean {
    const keep: number[] = [];
    for (let index = 0; index < this.classes.length; index++) {
      const classHash = this.classes[index];
      if (
        classHash === 0x9b67e9f6 ||
        classHash === 0xef3a0f33 ||
        this.objectPath(index) === rootHash ||
        this.objectPath(index) === resolverHash
      ) {
        keep.push(index);
      }
    }
    if (keep.length === 0) {
      return false;
    }
    this.objects = keep.map((index) => this.objects[index]);
    this.classes = keep.map((index) => this.classes[index]);
    this.dependencies = [typeof dep === 'string' ? Buffer.from(dep, 'utf8') : Buffer.from(dep)];
    return true;
  }

  // ---------------------------------------------------------------- 辅助

  get objectCount(): number {
    return this.objects.length;
  }

  /** 对应 Python `summary`（propbin.py:344）。 */
  summary(): PropSummary {
    return {
      version: this.version,
      dependencies: this.dependencies.map((dependency) => dependency.toString('latin1')),
      objects: this.objectCount,
      classes: this.classes.map((classHash) => hex32(classHash)),
      bytes: this.toBytes().length,
    };
  }
}

/**
 * Riot 的 FNV-1a 32 位路径哈希（小写）。
 * 对应 Python `fnv1a_32`（propbin.py:354）。
 */
export const fnv1a32 = (text: string): number => {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(text.toLowerCase(), 'utf8')) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash;
};

/** 对应 Python `skin_root_hashes`（propbin.py:362）。 */
export const skinRootHashes = (champion: string, skin: number): [number, number] => {
  const base = `Characters/${champion}/Skins/Skin${skin}`;
  return [fnv1a32(base), fnv1a32(`${base}/Resources`)];
};

/** 对应 Python `skin_dependency`（propbin.py:367）。 */
export const skinDependency = (champion: string, skin: number): string =>
  `DATA/Characters/${champion}/Skins/Skin${skin}.bin`;

/**
 * 每个填充对象增加的字节数（含类哈希）。
 * 对应 Python `dummy_entry_cost`（propbin.py:371）。
 */
export const dummyEntryCost = (stringLen: number = DUMMY_STRING_MAX): number =>
  4 + 4 + 4 + 2 + 5 + 2 + stringLen;

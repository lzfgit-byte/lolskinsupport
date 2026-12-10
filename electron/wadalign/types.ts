/**
 * WAD 补丁的数据结构（`Patch` / `WadPatch` / `SlotPatch`）。
 *
 * 对应 Rose 1.6.0 `injection/wadalign/build.py` 里同名的 dataclass。
 * 单独放一个文件，是为了让 `build.ts`（造补丁）和 `patch-store.ts`（写/还原补丁）
 * 都能引用，而不必互相 import。
 */

/** 一个槽的替换：`data` 恰好 `csz` 字节，且 XXH3-64 等于槽原来的校验和 */
export interface SlotPatch {
  /** 槽在 WAD 文件里的偏移 */
  off: number;
  /** 槽的压缩后大小（= 槽在目录里登记的 csz） */
  csz: number;
  /** 新的存储字节（长度 == csz） */
  data: Buffer;
  /** 原始字节的内容摘要（seeded XXH3-128，见 wad.ts 的 contentDigest） */
  origDigest: string;
  /** 新字节的内容摘要 */
  newDigest: string;
  /**
   * 原始字节。预构建的补丁在「保留原始字节」之后会把它置空（`keepOriginals`），
   * 表示已经落到 originals.pack 里，写入时不必再复制。
   */
  orig: Buffer | null;
}

/** 一个 WAD 文件的补丁 */
export interface WadPatch {
  /** WAD 的完整路径 */
  game: string;
  /** 构建时该文件的字节数（写入前用来确认是同一版本） */
  size: number;
  /** 头 + 目录的 sha256（同上） */
  tocSha256: string;
  slots: SlotPatch[];
}

/** 一次注入的整份补丁 */
export interface Patch {
  wads: WadPatch[];
  /** 参与这次补丁的包名（写进记录，便于排查） */
  skins: string[];
  /** 游戏 DATA/FINAL 目录（游戏搬家时用来找 WAD） */
  finalDir: string;
}

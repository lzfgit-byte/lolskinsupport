// 打包时全局 Buffer 可能被别的依赖换成 polyfill（feross/buffer），和 zlib/adm-zip 的原生
// Buffer 混用会在 .equals() 处抛「Argument must be a Buffer」：这里固定用 Node 原生的。
import { Buffer } from 'node:buffer';

/**
 * TEX 贴图 ↔ 游戏自己存的样子（DDS / DXT5）。
 * 移植自 Rose 1.6.0 `injection/wadalign/textures.py`（提交 a9b755cd），
 * 以及 `mods.py` 的 `tex_as_dds`（同文件，行 424-473）。
 *
 * 为什么：游戏的界面贴图是 DXT5 的 TEX（一个像素一个字节），自定义 mod 常存成
 * 未压缩的 BGRA8（四个字节一个像素）——游戏给那个路径的槽装不下四倍大小。
 * 转成 DXT5 正好是游戏自己的大小。另外 TEX 后面被填充会让游戏读错（半张空白），
 * 所以塞不满槽的贴图要转成 DDS（DDS 头写明每个 mipmap 的位置，游戏在 TEX 的位置
 * 也能读 DDS）。
 *
 * 无第三方依赖：numpy 的向量化在 TS 里就是逐块循环。
 */

export const TEX_MAGIC = Buffer.from([0x54, 0x45, 0x58, 0x00]); // "TEX\0"
export const TEX_HEADER = 12;
export const TEX_DXT5 = 12;
export const TEX_BGRA8 = 20;
export const TEX_DXT1 = 10;

export interface TexInfo {
  width: number;
  height: number;
  format: number;
  mipmaps: boolean;
}

/** TEX 头里的宽高/格式/有没有 mipmap；不是 TEX 返回 null */
export function texInfo(tex: Uint8Array): TexInfo | null {
  if (tex.length < TEX_HEADER || !Buffer.from(tex.buffer, tex.byteOffset, 4).equals(TEX_MAGIC)) return null;
  const width = tex.readUInt16LE(4);
  const height = tex.readUInt16LE(6);
  const format = tex[9];
  const flags = tex[11];
  return { width, height, format, mipmaps: (flags & 1) !== 0 };
}

const to565 = (r: number, g: number, b: number): number =>
  ((((r * 31 + 127) / 255) | 0) << 11) | ((((g * 63 + 127) / 255) | 0) << 5) | ((b * 31 + 127) / 255) | 0;

const from565 = (v: number): [number, number, number] => {
  const r = (v >> 11) & 31;
  const g = (v >> 5) & 63;
  const b = v & 31;
  return [((r * 255 + 15) / 31) | 0, ((g * 255 + 31) / 63) | 0, ((b * 255 + 15) / 31) | 0];
};

/**
 * BGRA8 图像 → DXT5（BC3）块：宽高都必须是 4 的倍数。
 * 逐 4x4 块：alpha 取块内最大/最小并分 8 级；颜色取「看得见的像素」的包围盒，
 * 两个角量化成 565 后分 4 级（与 games 自己的界面一致的编码方式）。
 */
export function encodeDxt5(bgra: Uint8Array, width: number, height: number): Buffer {
  const blocksX = width / 4;
  const blocksY = height / 4;
  const out = Buffer.alloc(blocksX * blocksY * 16);
  let at = 0;
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      // 收集这一块的 16 个像素（B,G,R,A）
      const alpha = new Array<number>(16);
      const r = new Array<number>(16);
      const g = new Array<number>(16);
      const b = new Array<number>(16);
      for (let i = 0; i < 16; i++) {
        const px = ((by * 4 + ((i / 4) | 0)) * width + (bx * 4 + (i % 4))) * 4;
        b[i] = bgra[px];
        g[i] = bgra[px + 1];
        r[i] = bgra[px + 2];
        alpha[i] = bgra[px + 3];
      }
      // alpha：块内最高/最低，六步之间分 8 级
      let a0 = alpha[0];
      let a1 = alpha[0];
      for (let i = 1; i < 16; i++) {
        if (alpha[i] > a0) a0 = alpha[i];
        if (alpha[i] < a1) a1 = alpha[i];
      }
      const span = Math.max(a0 - a1, 1);
      let aBits = 0n;
      for (let i = 0; i < 16; i++) {
        let index: number;
        if (a0 === a1) {
          index = 0;
        } else {
          const level = Math.floor(((a0 - alpha[i]) * 14 + span) / (2 * span));
          index = level === 0 ? 0 : level === 7 ? 1 : level + 1;
        }
        aBits |= BigInt(index) << BigInt(3 * i);
      }
      // 颜色：只有 alpha>0 的像素算数
      let highR = -1;
      let highG = -1;
      let highB = -1;
      let lowR = 256;
      let lowG = 256;
      let lowB = 256;
      let shown = false;
      for (let i = 0; i < 16; i++) {
        if (alpha[i] <= 0) continue;
        shown = true;
        if (r[i] > highR) highR = r[i];
        if (g[i] > highG) highG = g[i];
        if (b[i] > highB) highB = b[i];
        if (r[i] < lowR) lowR = r[i];
        if (g[i] < lowG) lowG = g[i];
        if (b[i] < lowB) lowB = b[i];
      }
      if (!shown) {
        highR = highG = highB = 0;
        lowR = lowG = lowB = 0;
      }
      let c0 = to565(highR, highG, highB);
      let c1 = to565(lowR, lowG, lowB);
      if (c0 < c1) {
        const t = c0;
        c0 = c1;
        c1 = t;
      }
      const e0 = from565(c0);
      const e1 = from565(c1);
      const axis = [e0[0] - e1[0], e0[1] - e1[1], e0[2] - e1[2]];
      const length = Math.max(axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2], 1);
      const choose = [1, 3, 2, 0];
      let cBits = 0;
      for (let i = 0; i < 16; i++) {
        let index = 0;
        if (c0 !== c1) {
          const along = (r[i] - e1[0]) * axis[0] + (g[i] - e1[1]) * axis[1] + (b[i] - e1[2]) * axis[2];
          const step = Math.min(Math.max(Math.floor((along * 6 + length) / (2 * length)), 0), 3);
          index = choose[step];
        }
        cBits |= index << (2 * i);
      }
      out[at] = a0;
      out[at + 1] = a1;
      for (let k = 0; k < 6; k++) out[at + 2 + k] = Number((aBits >> BigInt(8 * k)) & 0xffn);
      out[at + 8] = c0 & 0xff;
      out[at + 9] = (c0 >> 8) & 0xff;
      out[at + 10] = c1 & 0xff;
      out[at + 11] = (c1 >> 8) & 0xff;
      for (let k = 0; k < 4; k++) out[at + 12 + k] = (cBits >> (8 * k)) & 0xff;
      at += 16;
    }
  }
  return out;
}

/** DXT5 块 → BGRA8 图像（测试用：拿它和源图比） */
export function decodeDxt5(blocks: Uint8Array, width: number, height: number): Buffer {
  const blocksX = width / 4;
  const blocksY = height / 4;
  const out = Buffer.alloc(width * height * 4);
  for (let bi = 0; bi < blocksX * blocksY; bi++) {
    const base = bi * 16;
    const a0 = blocks[base];
    const a1 = blocks[base + 1];
    let aBits = 0n;
    for (let k = 0; k < 6; k++) aBits |= BigInt(blocks[base + 2 + k]) << BigInt(8 * k);
    const aPalette = new Array<number>(8);
    aPalette[0] = a0;
    aPalette[1] = a1;
    for (let i = 1; i <= 6; i++) {
      // 与 Python 的 decode_dxt5 一致（a0>a1 时用 7 步，否则第 5/6 个是 0/255）
      const few = i < 5 ? Math.floor(((5 - i) * a0 + i * a1) / 5) : i === 5 ? 0 : 255;
      aPalette[i + 1] = a0 > a1 ? Math.floor(((7 - i) * a0 + i * a1) / 7) : few;
    }
    const c0 = blocks[base + 8] | (blocks[base + 9] << 8);
    const c1 = blocks[base + 10] | (blocks[base + 11] << 8);
    const e0 = from565(c0);
    const e1 = from565(c1);
    const cPalette = [
      e0,
      e1,
      [Math.floor((2 * e0[0] + e1[0]) / 3), Math.floor((2 * e0[1] + e1[1]) / 3), Math.floor((2 * e0[2] + e1[2]) / 3)],
      [Math.floor((e0[0] + 2 * e1[0]) / 3), Math.floor((e0[1] + 2 * e1[1]) / 3), Math.floor((e0[2] + 2 * e1[2]) / 3)],
    ];
    let cBits = 0;
    for (let k = 0; k < 4; k++) cBits |= blocks[base + 12 + k] << (8 * k);
    const bx = bi % blocksX;
    const by = Math.floor(bi / blocksX);
    for (let i = 0; i < 16; i++) {
      const a = aPalette[Number((aBits >> BigInt(3 * i)) & 7n)];
      const c = cPalette[(cBits >> (2 * i)) & 3];
      const x = bx * 4 + (i % 4);
      const y = by * 4 + Math.floor(i / 4);
      const px = (y * width + x) * 4;
      out[px] = c[2];
      out[px + 1] = c[1];
      out[px + 2] = c[0];
      out[px + 3] = a;
    }
  }
  return out;
}

/**
 * 未压缩（BGRA8、无 mipmap）的 TEX 转成同图的 DXT5（`header` 给了就用它当 12 字节头）。
 * 不是这种文件返回 null。
 */
export function bgraTexAsDxt5(tex: Buffer, header?: Buffer | null): Buffer | null {
  const info = texInfo(tex);
  if (info === null) return null;
  const { width, height, format, mipmaps } = info;
  if (
    format !== TEX_BGRA8 ||
    mipmaps ||
    width % 4 !== 0 ||
    height % 4 !== 0 ||
    !width ||
    !height ||
    tex.length !== TEX_HEADER + width * height * 4
  ) {
    return null;
  }
  const outHeader = header ?? Buffer.concat([tex.subarray(0, 9), Buffer.from([TEX_DXT5]), tex.subarray(10, TEX_HEADER)]);
  const blocks = encodeDxt5(tex.subarray(TEX_HEADER), width, height);
  return Buffer.concat([outHeader.subarray(0, TEX_HEADER), blocks]);
}

/**
 * TEX（DXT1 / DXT5 / BGRA8，可带 mipmap）转成同图的 DDS；不能转的返回 null。
 * 对应 `mods.py:424` 的 `tex_as_dds`。
 */
export function texAsDds(tex: Buffer): Buffer | null {
  if (tex.length < 12 || !tex.subarray(0, 4).equals(TEX_MAGIC)) return null;
  const w = tex.readUInt16LE(4);
  const h = tex.readUInt16LE(6);
  const format = tex[9];
  const flags = tex[11];
  if (!w || !h || (flags & ~1) !== 0) return null;
  let four: Buffer | null;
  let block: number;
  if (format === TEX_DXT1 || format === TEX_DXT5) {
    four = format === TEX_DXT1 ? Buffer.from('DXT1') : Buffer.from('DXT5');
    block = format === TEX_DXT1 ? 8 : 16;
  } else if (format === TEX_BGRA8) {
    four = null;
    block = 0;
  } else {
    return null;
  }
  const levelSize = (mw: number, mh: number): number =>
    four ? Math.max(1, Math.ceil(mw / 4)) * Math.max(1, Math.ceil(mh / 4)) * block : mw * mh * 4;

  const sizes: number[] = [];
  let mw = w;
  let mh = h;
  for (;;) {
    sizes.push(levelSize(mw, mh));
    if (!(flags & 1) || (mw === 1 && mh === 1)) break;
    mw = Math.max(1, Math.floor(mw / 2));
    mh = Math.max(1, Math.floor(mh / 2));
  }
  const body = tex.subarray(12);
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total > body.length) return null;
  // TEX 的 mipmap 小的在前，DDS 大的在前
  const mips: Buffer[] = [];
  let pos = 0;
  for (const n of [...sizes].reverse()) {
    mips.push(body.subarray(pos, pos + n));
    pos += n;
  }
  mips.reverse();
  const count = mips.length;
  const ddsFlags = 0x1 | 0x2 | 0x4 | 0x1000 | (count > 1 ? 0x20000 : 0) | (four ? 0x80000 : 0x8);
  const caps = 0x1000 | (count > 1 ? 0x400008 : 0);

  const head = Buffer.alloc(128);
  head.write('DDS ', 0, 'ascii');
  head.writeUInt32LE(124, 4);
  head.writeUInt32LE(ddsFlags >>> 0, 8);
  head.writeUInt32LE(h, 12);
  head.writeUInt32LE(w, 16);
  head.writeUInt32LE(mips[0].length, 20);
  head.writeUInt32LE(0, 24);
  head.writeUInt32LE(count, 28);
  // 32..71 的 44 字节保留区已经是 0
  // DDS 头 128 字节：0..75 是主头，76..107 是 pixel format，108..127 是 caps
  if (four) {
    head.writeUInt32LE(32, 76);
    head.writeUInt32LE(0x4, 80);
    four.copy(head, 84);
    // 88..107 全 0
  } else {
    head.writeUInt32LE(32, 76);
    head.writeUInt32LE(0x41, 80);
    // fourCC（84..87）为 0
    head.writeUInt32LE(32, 88);
    head.writeUInt32LE(0x00ff0000, 92);
    head.writeUInt32LE(0x0000ff00, 96);
    head.writeUInt32LE(0x000000ff, 100);
    head.writeUInt32LE(0xff000000, 104);
  }
  head.writeUInt32LE(caps >>> 0, 108);
  return Buffer.concat([head, ...mips]);
}

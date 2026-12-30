/**
 * 把补丁就地写进游戏的 WAD，再原样还回去。
 * 对应 Rose 1.6.0 `injection/wadalign/patch.py`（提交 a9b755cd，WadAlign 的
 * `tools/swap_wad.py --applied`）。
 *
 * 关键保证（照抄 Rose，别改顺序）：
 *  1. **先记录、后改游戏文件**：原始字节与 `applied.json` 在写第一个字节之前
 *     已经落盘并 fsync，所以程序被杀/崩溃后，下次启动一定能把槽还原。
 *  2. 写入顺序：宿主 WAD（Global、地图、UI…）先，英雄 WAD 最后；
 *     还原顺序相反 —— 英雄先、宿主后，中途失败就停，绝不留下「英雄 skin0
 *     指向已被还原的宿主文件」的中间态。
 *  3. 每个 WAD 写前都校验「字节数 + 头/目录 sha256」，并确认每个槽仍是游戏
 *     自己的字节（内容摘要）；不匹配就是游戏更新过，直接放弃这个 WAD。
 *  4. 写游戏文件时**不 fsync**（游戏读的是页缓存）；还原时才 fsync 并复核。
 *
 * 与 Python 侧的差异：
 *  - `os.utime(ns=...)` 在 Node 里只能用秒（`fs.utimesSync`），时间戳精度会掉到
 *    亚秒：只影响「文件时间看起来变了」，不影响游戏。
 *  - 全部同步 IO：注入必须在选人倒计时的几十毫秒里完成，异步反而更复杂。
 */

// 打包时全局 Buffer 可能被别的依赖换成 polyfill（feross/buffer），和 zlib/adm-zip 的原生
// Buffer 混用会在 .equals() 处抛「Argument must be a Buffer」：这里固定用 Node 原生的。
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { contentDigest, readHeadAndToc } from './wad';
import type { Patch } from './types';

/** 补丁写不进去、或者还不了原 */
export class PatchError extends Error {}

/** 游戏 WAD 被别的程序占着（客户端、杀毒软件） */
export class WadLocked extends PatchError {}

/** 记录不可用：它在游戏文件里改过的东西已经还不回去了（要靠修复游戏） */
export class PatchRecordLost extends PatchError {}

export const STATE_VERSION = 2;
const STATE_JSON = 'applied.json';
const STATE_BIN = 'applied.bin';
const STATE_PACK = 'originals.pack';
/** 没有补丁生效时，原始字节包超过这个大小就重来 */
const PACK_LIMIT = 512 * 1024 * 1024;
/** 被占用的 WAD 每 250 ms 重试一次 */
export const LOCK_RETRY_MS = 250;

const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

/** 记录里的行：`which` 是 orig / new */
const same = (row: Record<string, any>, which: string, data: Buffer): boolean => {
  if (`${which}_digest` in row) {
    return contentDigest(data) === row[`${which}_digest`];
  }
  return sha256(data) === row[`${which}_sha256`]; // version 1 的记录
};

/** 同步休眠（重试被占用的文件用） */
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * 原始字节包：按内容摘要保存槽的原始字节，一个文件追加写。
 * 每条是 [magic RWO1][digest 16B][size u64][bytes]；崩溃留下的半条不算条目。
 */
export class OriginalsPack {
  private static MAGIC = Buffer.from('RWO1', 'ascii');
  private static HEAD = 4 + 16 + 8;

  private index: Map<string, { at: number; size: number }> | null = null;
  private end = 0;
  private fileSize = 0;
  private checked = new Set<string>();

  constructor(private readonly file: string) {}

  size(): number {
    try {
      return fs.statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  private scan(): void {
    const index = new Map<string, { at: number; size: number }>();
    let end = 0;
    let size = this.size();
    try {
      const fd = fs.openSync(this.file, 'r');
      try {
        while (end + OriginalsPack.HEAD <= size) {
          const head = Buffer.alloc(OriginalsPack.HEAD);
          const got = fs.readSync(fd, head, 0, OriginalsPack.HEAD, end);
          const n = got === OriginalsPack.HEAD ? Number(head.readBigUInt64LE(20)) : 0;
          if (
            got !== OriginalsPack.HEAD ||
            !head.subarray(0, 4).equals(OriginalsPack.MAGIC) ||
            end + OriginalsPack.HEAD + n > size
          ) {
            break;
          }
          index.set(head.subarray(4, 20).toString('hex'), { at: end + OriginalsPack.HEAD, size: n });
          end += OriginalsPack.HEAD + n;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch (e: any) {
      if (e?.code === 'ENOENT') {
        size = 0;
      } else {
        index.clear();
        end = 0;
      }
    }
    this.index = index;
    this.end = end;
    this.fileSize = size;
    this.checked = new Set();
  }

  refresh(): void {
    if (this.index === null || this.size() !== this.fileSize) this.scan();
  }

  has(digest: string): boolean {
    return this.checked.has(digest);
  }

  private readRaw(digest: string): Buffer | null {
    const where = this.index?.get(digest);
    if (!where) return null;
    try {
      const fd = fs.openSync(this.file, 'r');
      try {
        const buf = Buffer.alloc(where.size);
        const got = fs.readSync(fd, buf, 0, where.size, where.at);
        if (got !== where.size) return null;
        return contentDigest(buf) === digest ? buf : null;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  /** 保留每个 (digest, bytes)：返回时已经落盘并 fsync */
  add(items: Array<[string, Buffer]>): void {
    this.refresh();
    const fresh = new Map<string, Buffer>();
    for (const [digest, data] of items) {
      if (this.checked.has(digest) || fresh.has(digest)) continue;
      if (contentDigest(data) !== digest) continue; // 绝不按不属于它的名字保存
      if (this.index?.has(digest) && this.readRaw(digest) !== null) {
        this.checked.add(digest);
        continue;
      }
      fresh.set(digest, data);
    }
    if (fresh.size === 0) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const added = new Map<string, { at: number; size: number }>();
    let at = this.end;
    const fd = fs.existsSync(this.file) ? fs.openSync(this.file, 'r+') : fs.openSync(this.file, 'w+');
    try {
      fs.ftruncateSync(fd, at); // 崩掉留下的半条去掉
      fresh.forEach((data, digest) => {
        const head = Buffer.alloc(OriginalsPack.HEAD);
        OriginalsPack.MAGIC.copy(head, 0);
        Buffer.from(digest, 'hex').copy(head, 4);
        head.writeBigUInt64LE(BigInt(data.length), 20);
        fs.writeSync(fd, head, 0, head.length, at);
        fs.writeSync(fd, data, 0, data.length, at + OriginalsPack.HEAD);
        added.set(digest, { at: at + OriginalsPack.HEAD, size: data.length });
        at += OriginalsPack.HEAD + data.length;
      });
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    added.forEach((where, digest) => {
      this.index?.set(digest, where);
      this.checked.add(digest);
    });
    this.end = at;
    this.fileSize = at;
  }

  read(digest: string): Buffer | null {
    this.refresh();
    let data = this.readRaw(digest);
    if (data === null) {
      this.scan(); // 文件是真相，不是这个对象记住的样子
      data = this.readRaw(digest);
    }
    if (data !== null) this.checked.add(digest);
    return data;
  }

  startOver(): void {
    try {
      fs.unlinkSync(this.file);
    } catch (e: any) {
      if (e?.code !== 'ENOENT') return;
    }
    this.index = new Map();
    this.end = 0;
    this.fileSize = 0;
    this.checked = new Set();
  }
}

/** WAD 的头+目录的 sha256：区分游戏的版本 */
export const tocId = (file: string): string => {
  const [head, toc] = readHeadAndToc(file);
  return sha256(Buffer.concat([head, toc]));
};

/** 整份写：临时文件 → fsync → 原子改名 */
const writeDurably = (file: string, data: Buffer): void => {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, data, 0, data.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
};

/** 以写方式打开，被别的程序占着就重试（`patch.py:256`） */
const openRw = (file: string, timeoutMs: number, cancelled?: () => boolean): number => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return fs.openSync(file, 'r+');
    } catch (e: any) {
      if (e?.code !== 'EPERM' && e?.code !== 'EACCES' && e?.code !== 'EBUSY') throw e;
      if (Date.now() >= deadline || (cancelled && cancelled())) {
        throw new WadLocked(`${path.basename(file)} is in use by another program`);
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
};

/** 把访问/修改时间还回去（尽力而为；Node 只有秒级精度） */
const keepTimes = (file: string, timesNs?: [number, number]): void => {
  if (!timesNs) return;
  try {
    fs.utimesSync(file, timesNs[0] / 1e9, timesNs[1] / 1e9);
  } catch {
    /* 时间戳不是关键 */
  }
};

/** 用已持有的句柄还时间戳：游戏局中占着文件时 utimesSync 的新开句柄会被共享冲突挡掉 */
const keepTimesFd = (fd: number, timesNs?: [number, number]): void => {
  if (!timesNs) return;
  try {
    fs.futimesSync(fd, timesNs[0] / 1e9, timesNs[1] / 1e9);
  } catch {
    /* 时间戳不是关键 */
  }
};

/**
 * 已生效的补丁（记录 + 原始字节）。
 * 记录（`applied.json`）存在就代表「有补丁生效」。
 */
export class PatchStore {
  private readonly jsonFile: string;
  private readonly binFile: string;
  readonly pack: OriginalsPack;
  /** apply 时保留不关的句柄（游戏路径 → fd）。游戏整局占着 WAD 句柄，局中新开写句柄
   *  会吃共享冲突（2026-12-29 实测：对局中还原一直「被占用」，游戏退出才成功）；
   *  对局中还原走保留句柄——共享检查只在 CreateFile 时做（Bullet #100 的
   *  「prepared copies stay open until the game exits」）。 */
  private readonly held = new Map<string, number>();
  /** 最近一次还原失败的原因（WAD 名 + errno/message），给调用方写日志用 */
  lastError: string | null = null;

  constructor(private readonly stateDir: string) {
    this.jsonFile = path.join(stateDir, STATE_JSON);
    this.binFile = path.join(stateDir, STATE_BIN);
    this.pack = new OriginalsPack(path.join(stateDir, STATE_PACK));
  }

  /** 当前保留的句柄数（测试/诊断用） */
  heldCount(): number {
    return this.held.size;
  }

  private closeHeld(): void {
    this.held.forEach((fd) => {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    });
    this.held.clear();
  }

  applied(): boolean {
    return fs.existsSync(this.jsonFile);
  }

  appliedSkins(): string[] {
    try {
      return JSON.parse(fs.readFileSync(this.jsonFile, 'utf8')).skins ?? [];
    } catch {
      return [];
    }
  }

  // ---------- 阈值之前：先把原始字节存起来 ----------

  /**
   * 预构建的补丁在阈值到来前，先把要改的槽的原始字节存进 pack（阈值时就不用再复制）。
   * 之后补丁不再持有原始字节。
   */
  keepOriginals(patch: Patch): void {
    const items: Array<[string, Buffer]> = [];
    for (const w of patch.wads) {
      for (const s of w.slots) {
        if (s.orig !== null) items.push([s.origDigest, s.orig]);
      }
    }
    try {
      if (!this.applied() && this.pack.size() > PACK_LIMIT) this.pack.startOver();
      this.pack.add(items);
    } catch {
      /* 内存里还留着 orig，阈值时再补存 */
    }
    for (const w of patch.wads) {
      for (const s of w.slots) s.orig = null;
    }
  }

  // ---------- 写入 ----------

  /**
   * 把补丁写进游戏的 WAD，写之前先把原始字节与记录落盘。
   * 抛 PatchError（什么都没写，或者已经全部撤回）。
   */
  apply(patch: Patch, opts: { lockTimeoutMs?: number; cancelled?: () => boolean } = {}): void {
    const lockTimeoutMs = opts.lockTimeoutMs ?? 5000;
    const cancelled = opts.cancelled;
    if (this.applied()) throw new PatchError('a patch is already applied: restore it first');

    let recorded = false;
    const opened: number[] = [];
    try {
      const { files, stateWads, originals } = this.checked(patch, opened, lockTimeoutMs, cancelled);
      try {
        fs.mkdirSync(this.stateDir, { recursive: true });
        writeDurably(this.binFile, originals);
        writeDurably(
          this.jsonFile,
          Buffer.from(
            JSON.stringify(
              {
                version: STATE_VERSION,
                bin_digest: contentDigest(originals),
                skins: patch.skins,
                final_dir: patch.finalDir ?? '',
                applied_at: Date.now() / 1000,
                wads: stateWads,
              },
              null,
              2
            ),
            'utf8'
          )
        );
      } catch (e: any) {
        this.discard(); // 游戏文件还一个字节都没动
        throw new PatchError(`cannot save the game's original bytes: ${e?.message ?? e}`);
      }
      recorded = true;

      for (let i = 0; i < patch.wads.length; i++) {
        if (cancelled && cancelled()) {
          throw new PatchError('cancelled: the game started, or the injection was stopped');
        }
        const w = patch.wads[i];
        const fd = files[i];
        for (const s of w.slots) {
          fs.writeSync(fd, s.data, 0, s.data.length, s.off);
        }
        // 不关：句柄保留到还原（游戏整局占着 WAD 句柄，局中还原走保留句柄，见 restore()）
        this.held.set(w.game, fd);
        opened.splice(opened.indexOf(fd), 1);
        // 交给系统、不 fsync：游戏读得到；断电靠记录 + 原始字节还原
        keepTimes(w.game, stateWads[i].times_ns);
      }
      for (const w of patch.wads) {
        for (const s of w.slots) s.orig = null;
      }
    } catch (e: any) {
      for (const fd of opened) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      this.closeHeld(); // 撤回时的 restore 会新开句柄（此时游戏还没起）
      if (!recorded) throw e;
      // 游戏文件已经动过：尽量撤回（记录留着，下次还能还原）
      try {
        this.restore({ lockTimeoutMs: Math.max(lockTimeoutMs, 10000) });
      } catch {
        /* 留给下次启动还原 */
      }
      if (e instanceof PatchError) throw e;
      if (e?.code === 'EPERM' || e?.code === 'EACCES') throw new WadLocked(String(e?.message ?? e));
      throw new PatchError(`writing the patch failed: ${e?.message ?? e}`);
    }
  }

  /** 打开并校验补丁的所有 WAD，返回句柄、记录行、以及没在 pack 里的原始字节 */
  private checked(
    patch: Patch,
    opened: number[],
    lockTimeoutMs: number,
    cancelled?: () => boolean
  ): { files: number[]; stateWads: Record<string, any>[]; originals: Buffer } {
    const files: number[] = [];
    const stateWads: Record<string, any>[] = [];
    const originals: Buffer[] = [];
    let originalsLen = 0;
    this.pack.refresh();

    for (const w of patch.wads) {
      const name = path.basename(w.game);
      let fd: number;
      try {
        fd = openRw(w.game, lockTimeoutMs, cancelled);
      } catch (e) {
        if (e instanceof WadLocked) throw e;
        throw new PatchError(`cannot open ${name}: ${(e as Error)?.message ?? e}`);
      }
      try {
        const st = fs.fstatSync(fd);
        const [head, toc] = readHeadAndToc(w.game);
        if (st.size !== w.size || sha256(Buffer.concat([head, toc])) !== w.tocSha256) {
          throw new PatchError(`${name} is not the version the patch was built for (did the game update?)`);
        }
        const rows: Record<string, any>[] = [];
        for (const s of w.slots) {
          if (s.data.length !== s.csz || contentDigest(s.data) !== s.newDigest) {
            throw new PatchError(`${name}: the patch's slot at ${s.off} is damaged`);
          }
          const cur = Buffer.alloc(s.csz);
          const got = fs.readSync(fd, cur, 0, s.csz, s.off);
          if (got !== s.csz || contentDigest(cur) !== s.origDigest) {
            throw new PatchError(`${name}: the slot at ${s.off} no longer holds the game's own bytes`);
          }
          const row: Record<string, any> = {
            off: s.off,
            csz: s.csz,
            orig_digest: s.origDigest,
            new_digest: s.newDigest,
          };
          if (this.pack.has(s.origDigest)) {
            row.packed = true;
          } else {
            row.orig_at = originalsLen;
            originals.push(cur);
            originalsLen += cur.length;
          }
          rows.push(row);
        }
        const row: Record<string, any> = {
          game: w.game,
          size: w.size,
          toc_sha256: w.tocSha256,
          times_ns: [Number(st.atimeMs) * 1e6, Number(st.mtimeMs) * 1e6],
          slots: rows,
        };
        if (patch.finalDir) {
          const rel = path.relative(patch.finalDir, w.game);
          if (!rel.startsWith('..')) row.rel = rel.split(path.sep).join('/');
        }
        files.push(fd);
        opened.push(fd);
        stateWads.push(row);
      } catch (e) {
        fs.closeSync(fd);
        throw e;
      }
    }
    return { files, stateWads, originals: Buffer.concat(originals) };
  }

  // ---------- 还原 ----------

  /** 记录里的 WAD 现在在哪（游戏搬家了就按 rel 找） */
  private locate(w: Record<string, any>, state: Record<string, any>, finalDir?: string): string | null {
    const game: string = w.game;
    if (fs.existsSync(game) && fs.statSync(game).isFile()) return game;
    if (finalDir && w.rel && finalDir.toLowerCase() !== `${state.final_dir ?? ''}`.toLowerCase()) {
      const moved = path.join(finalDir, ...w.rel.split('/'));
      if (fs.existsSync(moved)) return moved;
    }
    if (fs.existsSync(path.dirname(game))) return game;
    return null;
  }

  /**
   * 把已生效补丁的原始字节还回去。
   * 返回 true = 游戏文件里再没有我们的字节；false = 还有个 WAD 还原不了（被占用/目录不在），
   * 记录留着下次再试。记录彻底不可用时抛 PatchRecordLost（并丢弃记录）。
   */
  restore(opts: { lockTimeoutMs?: number; cancelled?: () => boolean; finalDir?: string } = {}): boolean {
    const lockTimeoutMs = opts.lockTimeoutMs ?? 10000;
    const cancelled = opts.cancelled;
    const finalDir = opts.finalDir;
    if (!this.applied()) return true;
    this.lastError = null;

    let state: Record<string, any>;
    let originals: Buffer;
    try {
      state = JSON.parse(fs.readFileSync(this.jsonFile, 'utf8'));
      originals = fs.readFileSync(this.binFile);
    } catch (e: any) {
      if (e?.code === 'ENOENT') {
        if (!this.applied()) return true;
        this.discard();
        throw new PatchRecordLost(`the saved original bytes are gone (${e?.message ?? e})`);
      }
      if (e instanceof SyntaxError) {
        this.discard();
        throw new PatchRecordLost(`the record of the applied patch cannot be read (${e?.message ?? e})`);
      }
      return false; // 多半是杀毒软件正扫着：记录留着
    }
    if (typeof state !== 'object' || state === null || !Array.isArray(state.wads)) {
      this.discard();
      throw new PatchRecordLost('the record of the applied patch is not one this Rose knows');
    }
    const binOk =
      'bin_digest' in state
        ? state.bin_digest === contentDigest(originals)
        : state.bin_sha256 === sha256(originals);
    if (!binOk) {
      this.discard();
      throw new PatchRecordLost('the saved original bytes are damaged');
    }

    const packed = new Map<string, Buffer>();
    for (const w of state.wads) {
      for (const row of Array.isArray(w?.slots) ? w.slots : []) {
        if (row?.packed && !packed.has(row.orig_digest)) {
          const kept = this.pack.read(row.orig_digest ?? '');
          if (kept === null) {
            this.discard();
            throw new PatchRecordLost('the original bytes kept ahead are gone or damaged');
          }
          packed.set(row.orig_digest, kept);
        }
      }
    }

    const original = (row: Record<string, any>): Buffer =>
      row.packed ? packed.get(row.orig_digest)! : originals.subarray(row.orig_at, row.orig_at + row.csz);

    const wads = [...state.wads];
    // 英雄先、宿主后：还原不了就停，别让英雄指向已经还原的宿主
    for (let i = wads.length - 1; i >= 0; i--) {
      const w = wads[i];
      const name = path.basename(w?.game ?? '?');
      try {
        const game = this.locate(w, state, finalDir);
        if (game === null) throw new PatchError(`its folder is not there (${path.dirname(w.game)})`);
        if (!fs.existsSync(game)) continue;
        if (fs.statSync(game).size !== w.size || tocId(game) !== w.toc_sha256) continue;

        // 读检查用读句柄（游戏占着文件时读不被挡）；保留句柄优先用于写回
        const held = game === w.game ? this.held.get(w.game) : undefined;
        const checkFd = held ?? fs.openSync(game, 'r');
        let changed = false;
        try {
          for (const s of w.slots) {
            const cur = Buffer.alloc(s.csz);
            fs.readSync(checkFd, cur, 0, s.csz, s.off);
            if (!same(s, 'orig', cur)) {
              changed = true;
              break;
            }
          }
        } finally {
          if (held === undefined) fs.closeSync(checkFd);
        }
        if (!changed) {
          keepTimes(game, w.times_ns);
          continue;
        }

        const ownOpen = held === undefined;
        const fd = ownOpen ? openRw(game, lockTimeoutMs, cancelled) : held!;
        try {
          for (const s of w.slots) {
            const cur = Buffer.alloc(s.csz);
            fs.readSync(fd, cur, 0, s.csz, s.off);
            if (same(s, 'orig', cur)) continue;
            fs.writeSync(fd, original(s), 0, s.csz, s.off);
          }
          fs.fsyncSync(fd);
          for (const s of w.slots) {
            const cur = Buffer.alloc(s.csz);
            fs.readSync(fd, cur, 0, s.csz, s.off);
            if (!same(s, 'orig', cur)) {
              throw new PatchError(`${name}: the slot at ${s.off} did not take its original bytes`);
            }
          }
          if (ownOpen) fs.closeSync(fd);
          if (ownOpen) keepTimes(game, w.times_ns);
          else keepTimesFd(fd, w.times_ns);
        } catch (e) {
          if (ownOpen) {
            try {
              fs.closeSync(fd);
            } catch {
              /* ignore */
            }
          }
          throw e;
        }
      } catch (e: any) {
        this.lastError = `${name}: ${e?.code ? `${e.code} ` : ''}${e?.message ?? e}`;
        state.wads = wads.slice(0, i + 1);
        try {
          writeDurably(this.jsonFile, Buffer.from(JSON.stringify(state, null, 2), 'utf8'));
        } catch {
          /* 完整记录留着也无害：重复还原同一个 WAD 是幂等的 */
        }
        return false;
      }
    }
    this.discard();
    return true;
  }

  /** 忘掉已生效的补丁（游戏文件里已经没它的字节了）。先删 json —— 没有它就什么都不算生效。 */
  discard(): void {
    this.closeHeld();
    for (const f of [this.jsonFile, this.binFile]) {
      try {
        fs.unlinkSync(f);
      } catch (e: any) {
        if (e?.code !== 'ENOENT') {
          /* ignore */
        }
      }
    }
  }
}

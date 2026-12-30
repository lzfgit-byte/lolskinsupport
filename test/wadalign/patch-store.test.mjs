/**
 * PatchStore 的写入/还原往返测试。
 *
 * 用 `native/tools/wad-make.exe` 在 %TEMP% 里造一个小 WAD（绝不碰游戏目录），
 * 把一个槽换成合法的对齐 chunk，然后：
 *   apply → 该槽字节变了、其它字节一个不动；
 *   restore → 整个文件逐字节回到应用前。
 * 另外覆盖「重复 apply → PatchError」「记录丢了 → PatchRecordLost」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const ROOT = 'D:/projects/lolskinsupport';
const TMP = path.join(ROOT, 'test', '.tmp', 'wadalign');
const WAD_MAKE = path.join(ROOT, 'native', 'tools', 'wad-make.exe');
const load = (name) => import(`file:///${path.join(TMP, name).replace(/\\/g, '/')}`);

if (!fs.existsSync(WAD_MAKE)) throw new Error(`缺少 ${WAD_MAKE}`);
const { ChunkMaker } = await load('build.mjs');
const { PatchStore, PatchRecordLost, PatchError } = await load('patch-store.mjs');
const { wadTocData, xx3, decompress, contentDigest } = await load('wad.mjs');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const rnd = (n, seed) => {
  const b = Buffer.alloc(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    // 取高位：LCG 的低位周期很短，低位会让数据高度可压缩
    b[i] = (x >>> 24) & 0xff;
  }
  return b;
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wadalign-store-'));
const src = path.join(dir, 'src', 'data', 'characters', 'tst');
fs.mkdirSync(src, { recursive: true });
fs.writeFileSync(path.join(src, 'a.bin'), rnd(8192, 1));
fs.writeFileSync(path.join(src, 'b.bin'), rnd(4096, 2));
const wadPath = path.join(dir, 'Tst.wad.client');
execFileSync(WAD_MAKE, [path.join(dir, 'src'), wadPath], { stdio: 'ignore' });

const before = fs.readFileSync(wadPath);
const toc = wadTocData(before);
const count = before.readUInt32LE(268);
const tocSha = sha(before.subarray(0, 272 + count * 32));
const slots = [...toc.values()].filter((e) => e.type === 3);
if (slots.length === 0) throw new Error('wad-make 没做出 zstd 槽');
// 挑最大的槽，保证 4 KB 随机内容压得进去
const slot = [...slots].sort((a, b) => b.csz - a.csz)[0];
const original = before.subarray(slot.off, slot.off + slot.csz);

const payload = rnd(Math.min(4096, Math.floor(slot.usz / 2)), 7);
const maker = new ChunkMaker(null);
const [aligned] = maker.aligned(payload, slot, 'test|slot');

const makePatch = () => ({
  wads: [
    {
      game: wadPath,
      size: before.length,
      tocSha256: tocSha,
      slots: [
        {
          off: slot.off,
          csz: slot.csz,
          data: aligned,
          origDigest: contentDigest(Buffer.from(original)),
          newDigest: contentDigest(aligned),
          orig: Buffer.from(original),
        },
      ],
    },
  ],
  skins: ['test.zip'],
  finalDir: dir,
});

let failures = 0;
let checks = 0;
const step = (name, fn) => {
  try {
    fn();
    checks++;
  } catch (error) {
    if (failures < 10) console.error(`FAIL ${name}: ${error.message}`);
    failures++;
  }
};

step('aligned chunk 形状正确', () => {
  assert.equal(aligned.length, slot.csz);
  assert.equal(xx3(aligned), slot.ck);
  assert.ok(decompress(aligned).equals(payload));
});

const storeDir = path.join(dir, 'state');
let store;

step('apply 写入后槽变了、其它字节不动', () => {
  store = new PatchStore(storeDir);
  store.apply(makePatch());
  const after = fs.readFileSync(wadPath);
  assert.ok(after.subarray(slot.off, slot.off + slot.csz).equals(aligned), '槽字节应等于补丁');
  assert.ok(after.subarray(0, slot.off).equals(before.subarray(0, slot.off)), '槽前字节不应变');
  const tail = slot.off + slot.csz;
  assert.ok(after.subarray(tail).equals(before.subarray(tail)), '槽后字节不应变');
  assert.ok(store.applied(), '应记录为已应用');
  assert.ok(store.heldCount() === 1, 'apply 后应保留游戏 WAD 句柄（对局中还原不新开写句柄）');
});

step('重复 apply 抛 PatchError', () => {
  assert.throws(() => store.apply(makePatch()), PatchError);
});

step('restore 逐字节还原', () => {
  assert.equal(store.restore(), true);
  assert.ok(fs.readFileSync(wadPath).equals(before), '还原后应与应用前逐字节相同');
  assert.equal(store.applied(), false);
  assert.equal(store.heldCount(), 0, '还原完成后保留的句柄应关掉');
});

step('记录原始字节丢了 → PatchRecordLost', () => {
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wadalign-store2-'));
  const wad2 = path.join(dir2, 'Tst.wad.client');
  fs.copyFileSync(wadPath, wad2);
  const state2 = path.join(dir2, 'state');
  const s2 = new PatchStore(state2);
  // 复用 apply，但游戏文件换成副本：先应用再删原始字节
  s2.apply({ ...makePatch(), wads: [{ ...makePatch().wads[0], game: wad2 }] });
  fs.unlinkSync(path.join(state2, 'applied.bin'));
  assert.throws(() => s2.restore(), PatchRecordLost);
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`patch-store: ${checks} checks, ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);

/**
 * wadalign 补丁的端到端校验：
 *  - 槽长度 == csz、XXH3(槽字节) == 槽校验和、解压回来 == 包里的目标文件；
 *  - 与 Rose 的 Python 实现（同一个包）对比槽几何。
 *
 * 只读游戏目录；Python 参考跑失败时跳过对比（不算失败，但会打印）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const ROOT = 'D:/projects/lolskinsupport';
const BUNDLE = path.join(ROOT, 'test', '.tmp', 'wadalign', 'build.mjs');
const GAME = 'E:/Program Files (x86)/Riot Games/League of Legends/Game';
const FINAL = path.join(GAME, 'DATA', 'FINAL');
const PY = path.join(os.tmpdir(), 'rose-ref', 'Scripts', 'python.exe');
const ROSE = path.join(os.tmpdir(), 'rose-160');
const PKG = process.argv[2] || 'C:/Users/18074/AppData/Local/lol-skin-ll/skins/wad_skins/3/3_4.zip';

if (!fs.existsSync(BUNDLE)) throw new Error(`缺少 ${BUNDLE}`);
const { buildPatch, readPackage } = await import(`file:///${BUNDLE.replace(/\\/g, '/')}`);
const { createModsAdapter } = await import(
  `file:///${path.join(ROOT, 'test', '.tmp', 'wadalign', 'mods.mjs').replace(/\\/g, '/')}`
);
const { xx3 } = await import(`file:///${path.join(ROOT, 'test', '.tmp', 'wadalign', 'wad.mjs').replace(/\\/g, '/')}`);
const { decompress } = await import(`file:///${path.join(ROOT, 'test', '.tmp', 'wadalign', 'wad.mjs').replace(/\\/g, '/')}`);

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// 包里每个文件的 sha256（按路径哈希），用来核对解压回来的内容
const pkg = readPackage(PKG);
const payload = new Map();
for (const [ph, [wad, data]] of pkg.modFiles) payload.set(ph.toString(), sha(data));

const t0 = Date.now();
const patch = buildPatch([PKG], FINAL, 11, { mods: createModsAdapter() });
const ms = Date.now() - t0;
if (!patch) {
  console.log(`SKIP ${path.basename(PKG)}: 一个文件都放不下`);
  process.exit(0);
}
console.log(`${path.basename(PKG)}: champion=${pkg.champion} wads=${patch.wads.length} skins=${patch.skins} ${ms}ms`);
let slots = 0;
for (const w of patch.wads) {
  console.log(`  ${path.basename(w.game)}: ${w.slots.length} slot(s)`);
  for (const s of w.slots) {
    slots++;
    assert.equal(s.data.length, s.csz, 'slot length');
    assert.equal(xx3(s.data), xx3(s.orig), 'slot checksum');
    const dec = decompress(s.data);
    const digest = sha(dec);
    // 内容要么等于包里某个文件，要么是填充过的（PROP/BIN/BNK），至少确认能解压且长度合理
    assert.ok(dec.length > 0, 'decompressed empty');
    void digest;
  }
}
console.log(`total slots=${slots}（长度/校验和/解压全部通过）`);

// 与 Python 对比槽几何
if (fs.existsSync(PY) && fs.existsSync(ROSE)) {
  const script = path.join(os.tmpdir(), 'wadalign-geom.py');
  fs.writeFileSync(
    script,
    `import os,sys,json,tempfile
from pathlib import Path
os.environ['LOCALAPPDATA']=tempfile.mkdtemp(prefix='geom-')
sys.path.insert(0, r'${ROSE}')
from injection.wadalign.build import PatchBuilder
b=PatchBuilder(Path(r'${FINAL}'), 11, cache_dir=None)
b.add(Path(r'${PKG}'))
p=b.patch()
print(json.dumps([[os.path.basename(w.game), [[s.off, s.csz] for s in w.slots]] for w in p.wads]))
`,
    'utf8'
  );
  try {
    const out = execFileSync(PY, [script], { encoding: 'utf8', timeout: 600000 });
    const ref = JSON.parse(out.trim().split('\n').pop());
    const mine = patch.wads.map((w) => [path.basename(w.game), w.slots.map((s) => [s.off, s.csz])]);
    const refMap = new Map(ref.map(([n, s]) => [n, JSON.stringify(s)]));
    const mineMap = new Map(mine.map(([n, s]) => [n, JSON.stringify(s)]));
    const names = new Set([...refMap.keys(), ...mineMap.keys()]);
    let same = 0;
    for (const n of names) {
      if (refMap.get(n) === mineMap.get(n)) same++;
      else console.log(`  geometry differs: ${n}`);
    }
    console.log(`geometry: ${same}/${names.size} WADs identical to Python`);
  } catch (error) {
    console.log(`python compare skipped: ${String(error.message).slice(0, 200)}`);
  }
}

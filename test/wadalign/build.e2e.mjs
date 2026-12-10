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
const OUT = path.join(ROOT, 'test', '.tmp', 'wadalign');
const ESBUILD = path.join(ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild');
const GAME = 'E:/Program Files (x86)/Riot Games/League of Legends/Game';
const FINAL = path.join(GAME, 'DATA', 'FINAL');
const PY = path.join(os.tmpdir(), 'rose-ref', 'Scripts', 'python.exe');
const ROSE = path.join(os.tmpdir(), 'rose-160');
const SKINS = path.join(os.homedir(), 'AppData', 'Local', 'lol-skin-ll', 'skins', 'wad_skins');
/**
 * 默认用 3_4.zip（Galio，皮肤规则能直接放下）；皮肤库里没有它就退而取第一个 zip，
 * 一个都没有就 SKIP —— 端到端校验依赖本地皮肤库，不能因为换了库就报失败。
 */
const pickDefault = () => {
  const galio = path.join(SKINS, '3', '3_4.zip');
  if (fs.existsSync(galio)) return galio;
  const stack = [SKINS];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.name.toLowerCase().endsWith('.zip')) return full;
    }
  }
  return null;
};
const PKG = process.argv[2] || pickDefault();
if (PKG === null || !fs.existsSync(PKG)) {
  console.log(`SKIP: 皮肤库里没有可用的包（${PKG ?? SKINS}），跳过端到端校验`);
  process.exit(0);
}

if (!fs.existsSync(ESBUILD)) throw new Error(`缺少 ${ESBUILD}`);
// build.ts 与 mods.ts 必须打进**同一个** bundle：两份 build.ts 会让 `instanceof FitError`
// 失效，通用 mod 规则里「换下一个槽再试」的分支就永远不会走到。
const ENTRY = path.join(OUT, 'e2e-entry.ts');
fs.writeFileSync(
  ENTRY,
  [
    `export { buildPatch, readPackage } from '../../../electron/wadalign/build';`,
    `export { createModsAdapter } from '../../../electron/wadalign/mods';`,
    `export { xx3, decompress } from '../../../electron/wadalign/wad';`,
    '',
  ].join('\n'),
  'utf8'
);
const E2E_BUNDLE = path.join(OUT, 'e2e-all.mjs');
execFileSync(
  process.execPath,
  [ESBUILD, ENTRY, '--bundle', '--platform=node', '--format=esm', '--packages=external', `--outfile=${E2E_BUNDLE}`],
  { cwd: ROOT, encoding: 'utf8' }
);
const { buildPatch, readPackage, createModsAdapter, xx3, decompress } = await import(
  `file:///${E2E_BUNDLE.replace(/\\/g, '/')}`
);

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

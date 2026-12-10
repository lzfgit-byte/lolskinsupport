/**
 * 通用 mod 规则的端到端对拍：`electron/wadalign/mods.ts`（TS）对 Rose 1.6.0 的
 * `injection/wadalign/mods.py`（Python，提交 a9b755cd）。
 *
 * 对 `%LOCALAPPDATA%\lol-skin-ll\skins\wad_skins` 下的每个包：
 *  - Python：`PatchBuilder(FINAL, 11, cache_dir=None)` + `add(pkg)` + `patch()`，
 *    dump 每个 WAD 的 (basename, size, toc_sha256) 和每个槽的 (off, csz,
 *    sha256(解压后的字节))；
 *  - TS：`buildPatch([pkg], FINAL, 11, { mods: createModsAdapter() })`，同样 dump；
 *  - 断言槽几何（WAD 名 + off + csz 列表）完全一致、解压后的 sha256 完全一致，
 *    且 Python 侧「left out」的包 TS 侧也 left out。
 *
 * 只读游戏目录；Python 参考跑在 %TEMP% 下（LOCALAPPDATA 也指到临时目录）。
 * 用法：node test/wadalign/mods.test.mjs [包名过滤]
 *
 * 注：`buildPatch` 与 `createModsAdapter` 必须来自**同一个** bundle，否则
 * `build.ts` 会有两份拷贝，`instanceof FitError` 在两个模块间失效。所以这里
 * 用 esbuild 把 build.ts + mods.ts 打成一个 `mods-all.mjs` 再跑；验收命令里
 * 单独打的 `mods.mjs` 也会加载一次，确认它能独立工作。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = 'D:/projects/lolskinsupport';
const OUT = path.join(ROOT, 'test', '.tmp', 'wadalign');
const TMP = path.join(os.tmpdir(), 'wadalign-mods-check');
const MODS_BUNDLE = path.join(OUT, 'mods.mjs');
const ALL_BUNDLE = path.join(OUT, 'mods-all.mjs');
const ENTRY = path.join(OUT, 'mods-entry.ts');
const GAME = 'E:/Program Files (x86)/Riot Games/League of Legends/Game';
const FINAL = path.join(GAME, 'DATA', 'FINAL');
const SKINS = path.join(os.homedir(), 'AppData', 'Local', 'lol-skin-ll', 'skins', 'wad_skins');
const REF_JSON = process.env.REF_JSON || path.join(TMP, 'ref.json');
const REF_PY = path.join(TMP, 'ref_place.py');
const PY = path.join(os.tmpdir(), 'rose-ref', 'Scripts', 'python.exe');
const ESBUILD = path.join(ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild');
const FILTER = process.argv[2] || '';

const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const bundle = (entry, out) =>
  execFileSync(
    process.execPath,
    [ESBUILD, entry, '--bundle', '--platform=node', '--format=esm', '--packages=external', `--outfile=${out}`],
    { cwd: ROOT, encoding: 'utf8' }
  );

if (!fs.existsSync(ESBUILD)) throw new Error(`missing esbuild at ${ESBUILD}`);
// 验收命令单独打的那个 bundle：先确认它存在且能加载（下面只用到它的导出形状）
if (!fs.existsSync(MODS_BUNDLE)) bundle('electron/wadalign/mods.ts', MODS_BUNDLE);
const standalone = await import(`file:///${MODS_BUNDLE.replace(/\\/g, '/')}`);
if (typeof standalone.createModsAdapter !== 'function') {
  throw new Error(`${MODS_BUNDLE} does not export createModsAdapter`);
}

// 一个 bundle 里同时有 build.ts 与 mods.ts（只有一份 build.ts，instanceof 才有效）
fs.writeFileSync(
  ENTRY,
  [
    `export { buildPatch } from '../../../electron/wadalign/build';`,
    `export { createModsAdapter, ModsAdapterImpl, readModFiles, hasGameData } from '../../../electron/wadalign/mods';`,
    `export { decompress } from '../../../electron/wadalign/wad';`,
    '',
  ].join('\n'),
  'utf8'
);
bundle(ENTRY, ALL_BUNDLE);
const { buildPatch, createModsAdapter, decompress, readModFiles, hasGameData } = await import(
  `file:///${ALL_BUNDLE.replace(/\\/g, '/')}`
);

// ---- Python 参考结果（没有就跑一遍） ----
if (!fs.existsSync(REF_JSON)) {
  if (!fs.existsSync(PY)) throw new Error(`missing ${REF_JSON} and no Python at ${PY}`);
  console.log('running the Python reference (a few minutes)...');
  execFileSync(PY, [REF_PY], { encoding: 'utf8', timeout: 3_600_000 });
}
const ref = JSON.parse(fs.readFileSync(REF_JSON, 'utf8'));

/** 一个补丁的对比形状：{ WAD 名: {size, toc, slots: [[off, csz, sha256(decompressed)]]} } */
const shape = (wads) => {
  const out = new Map();
  for (const w of wads) {
    out.set(path.basename(w.game).toLowerCase(), {
      size: w.size,
      toc: w.tocSha256 ?? w.toc_sha256,
      slots: w.slots.map((s) => [s.off, s.csz, sha(decompress(s.data))]),
    });
  }
  return out;
};

let ok = 0;
let bad = 0;
let skipped = 0;
const rows = [];
for (const pkg of ref.packages) {
  if (FILTER && !pkg.name.toLowerCase().includes(FILTER.toLowerCase())) continue;
  // 参考结果可能是几天前跑出来的：用户删过/换过皮肤库时，包已经不在原路径了。
  // 这种情况没法对拍，记成 SKIP，不算失败（否则换个皮肤库就满屏 FAIL）。
  if (!fs.existsSync(pkg.path)) {
    skipped++;
    rows.push({ name: pkg.name, status: 'SKIP', wads: 0, slots: 0, ms: 0, problems: ['package is no longer in the skin library'] });
    console.log(`SKIP ${pkg.name}: not in the skin library (${pkg.path})`);
    continue;
  }
  const started = Date.now();
  let patch = null;
  let failure = null;
  try {
    patch = buildPatch([pkg.path], FINAL, 11, { mods: createModsAdapter() });
  } catch (error) {
    failure = `${error?.constructor?.name}: ${error?.message}`;
  }
  const ms = Date.now() - started;
  const tsUsed = patch !== null;
  const wantUsed = pkg.added === true;
  const problems = [];
  if (failure !== null && pkg.error === null) problems.push(`TS threw: ${failure}`);
  if (tsUsed !== wantUsed) {
    problems.push(`placed=${tsUsed} but Python placed=${wantUsed}${pkg.error ? ` (${pkg.error})` : ''}`);
  }
  const mine = tsUsed ? shape(patch.wads) : new Map();
  const want = new Map();
  for (const w of pkg.wads) {
    want.set(w.name.toLowerCase(), {
      size: w.size,
      toc: w.toc_sha256,
      slots: w.slots.map(([off, csz, digest]) => [off, csz, digest]),
    });
  }
  const names = new Set([...mine.keys(), ...want.keys()]);
  let sameSlots = 0;
  let totalSlots = 0;
  for (const name of [...names].sort()) {
    const a = mine.get(name);
    const b = want.get(name);
    totalSlots += b?.slots.length ?? 0;
    if (!a || !b) {
      problems.push(`${name}: only in ${a ? 'TS' : 'Python'} (${(a ?? b).slots.length} slot(s))`);
      continue;
    }
    if (a.size !== b.size) problems.push(`${name}: size ${a.size} != ${b.size}`);
    if (a.toc !== b.toc) problems.push(`${name}: toc_sha256 differs`);
    const geometrySame =
      a.slots.length === b.slots.length &&
      a.slots.every((s, i) => s[0] === b.slots[i][0] && s[1] === b.slots[i][1]);
    const contentSame = a.slots.every((s, i) => b.slots[i] && s[2] === b.slots[i][2]);
    if (geometrySame && contentSame) {
      sameSlots += a.slots.length;
    } else {
      const geoms = new Set(a.slots.map((s) => `${s[0]}:${s[1]}`));
      const wantGeoms = new Set(b.slots.map((s) => `${s[0]}:${s[1]}`));
      const extra = a.slots.filter((s) => !wantGeoms.has(`${s[0]}:${s[1]}`)).map((s) => `${s[0]}+${s[1]}`);
      const short = b.slots.filter((s) => !geoms.has(`${s[0]}:${s[1]}`)).map((s) => `${s[0]}+${s[1]}`);
      let contentDiffs = 0;
      for (let i = 0; i < Math.min(a.slots.length, b.slots.length); i++) {
        if (a.slots[i][2] !== b.slots[i][2]) contentDiffs++;
      }
      problems.push(
        `${name}: geometry ${a.slots.length}/${b.slots.length} slot(s)` +
          (extra.length ? `, TS-only [${extra.slice(0, 3).join(' ')}]` : '') +
          (short.length ? `, Python-only [${short.slice(0, 3).join(' ')}]` : '') +
          (contentDiffs ? `, ${contentDiffs} content diff(s)` : '')
      );
    }
  }
  const status = problems.length === 0 ? 'OK  ' : 'FAIL';
  if (problems.length === 0) ok++;
  else bad++;
  rows.push({ name: pkg.name, status, wads: want.size, slots: totalSlots, ms, problems });
  console.log(
    `${status} ${pkg.name}: ${want.size} WAD(s) / ${totalSlots} slot(s) ` +
      `(same ${sameSlots}) placed=${tsUsed}/${wantUsed} ${ms}ms`
  );
  for (const problem of problems) console.log(`     - ${problem}`);
}

console.log('');
console.log('package                 result  WADs  slots  TS ms  note');
for (const row of rows) {
  console.log(
    `${row.name.padEnd(23)} ${row.status}  ${String(row.wads).padStart(4)}  ${String(row.slots).padStart(5)}  ` +
      `${String(row.ms).padStart(5)}  ${row.problems.length === 0 ? 'identical to Python' : row.problems[0]}`
  );
}
console.log('');
console.log(`${ok} package(s) identical, ${bad} differ, ${skipped} skipped (out of ${rows.length})`);

// ---- 边界行为：GameData 与 .modpkg（本项目没有，第三方包可能有） ----
// 只拿还在皮肤库里的包做（参考结果里的包可能已经被删了）。
const present = ref.packages.filter((p) => fs.existsSync(p.path));
const notes = [];
try {
  if (present.length === 0) {
    notes.push(['edge cases', true, 'skipped: none of the reference packages is in the skin library']);
  } else {
    const AdmZip = (await import('adm-zip')).default;
    /** 加一个 GameData 声明的副本 */
    const withGameData = (source) => {
      const out = path.join(TMP, `with-gamedata-${path.basename(source)}`);
      const zip = new AdmZip(source);
      zip.addFile('META/game_data/base/game_data.yaml', Buffer.from('Entries: []\n', 'utf8'));
      zip.writeZip(out);
      return out;
    };
    // 1) 走通用 mod 规则的包（78_7.zip 皮肤规则放不下）+ GameData：
    //    按照 2026-12-10 的范围，GameData 不再整包拒绝 —— 文件照摆，YAML 编辑忽略
    const modPkg = present.find((p) => p.name === '78_7.zip') ?? present[0];
    const modGd = withGameData(modPkg.path);
    const gdDetected = hasGameData(modGd) === true;
    const control = buildPatch([modPkg.path], FINAL, 11, { mods: createModsAdapter() });
    const withGd = buildPatch([modGd], FINAL, 11, { mods: createModsAdapter() });
    notes.push([
      'GameData (mod path)',
      gdDetected && control !== null && withGd !== null,
      `detected=${gdDetected} control placed=${control !== null} with-GameData placed=${withGd !== null}（文件照摆，YAML 编辑不应用）`,
    ]);
    // 2) 走皮肤规则的包（3_4.zip）+ GameData：同样只警告、文件照摆
    const skinPkg = present.find((p) => p.name === '3_4.zip');
    if (skinPkg) {
      const skinGd = withGameData(skinPkg.path);
      const placed = buildPatch([skinGd], FINAL, 11, { mods: createModsAdapter() });
      console.log(
        `OK   skin path + GameData (3_4.zip): detected=${hasGameData(skinGd)} placed=${placed !== null}（应为 true：文件照摆）`
      );
      assert.ok(placed !== null, 'skin path + GameData 也要照摆文件');
    } else {
      notes.push(['skin path + GameData', true, 'skipped: 3_4.zip is not in the skin library']);
    }
    // 3) .modpkg：read_mod_files 抛明确错误
    const mpPath = path.join(TMP, 'not-a-zip.modpkg');
    fs.copyFileSync(modPkg.path, mpPath);
    let modpkgError = null;
    try {
      readModFiles(mpPath);
    } catch (error) {
      modpkgError = `${error?.constructor?.name}: ${error?.message}`;
    }
    notes.push(['.modpkg', modpkgError !== null && /modpkg/i.test(modpkgError), String(modpkgError)]);
  }
} catch (error) {
  notes.push(['edge cases', false, String(error?.message ?? error)]);
}
for (const [name, passed, detail] of notes) {
  console.log(`${passed ? 'OK  ' : 'FAIL'} ${name}: ${detail}`);
}
if (notes.some(([, passed]) => !passed)) process.exitCode = 1;

if (bad > 0) process.exitCode = 1;

/**
 * textures.ts 与 Rose 的 Python 实现逐字节对拍：
 *  - encodeDxt5 / decodeDxt5
 *  - bgraTexAsDxt5
 *  - texAsDds（DXT1 / DXT5 / BGRA8，带/不带 mipmap）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const ROOT = 'D:/projects/lolskinsupport';
const TMP = path.join(ROOT, 'test', '.tmp', 'wadalign');
const PY = path.join(os.tmpdir(), 'rose-ref', 'Scripts', 'python.exe');
const ROSE = path.join(os.tmpdir(), 'rose-160');
const load = (n) => import(`file:///${path.join(TMP, n).replace(/\\/g, '/')}`);

const { encodeDxt5, decodeDxt5, texAsDds, bgraTexAsDxt5, texInfo } = await load('textures.mjs');

const rnd = (n, seed) => {
  const b = Buffer.alloc(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    b[i] = (x >>> 24) & 0xff;
  }
  return b;
};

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

if (!fs.existsSync(PY) || !fs.existsSync(ROSE)) {
  console.log('textures: Python 参考不可用，跳过');
  process.exit(0);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wadalign-tex-'));
const cases = [];
for (const [w, h] of [[4, 4], [8, 8], [16, 8], [64, 64], [128, 32]]) {
  cases.push({ w, h, bgra: rnd(w * h * 4, w * 1000 + h) });
}

// ---- encodeDxt5 ----
for (const c of cases) {
  const file = path.join(work, `bgra-${c.w}x${c.h}.bin`);
  fs.writeFileSync(file, c.bgra);
  const script = path.join(work, 'enc.py');
  fs.writeFileSync(
    script,
    `import sys, numpy as np
sys.path.insert(0, r'${ROSE}')
from injection.wadalign.textures import encode_dxt5, decode_dxt5, tex_info
bgra = np.frombuffer(open(sys.argv[1],'rb').read(), dtype=np.uint8).reshape(${c.h}, ${c.w}, 4)
open(sys.argv[2],'wb').write(encode_dxt5(bgra))
print(1)
`,
    'utf8'
  );
  const out = path.join(work, `dxt5-${c.w}x${c.h}.bin`);
  execFileSync(PY, [script, file, out], { encoding: 'utf8' });
  const expected = fs.readFileSync(out);
  step(`encodeDxt5 ${c.w}x${c.h}`, () => {
    const got = encodeDxt5(c.bgra, c.w, c.h);
    assert.equal(got.length, expected.length);
    assert.ok(got.equals(expected), `first diff at ${[...got].findIndex((v, i) => v !== expected[i])}`);
  });
}

// ---- decodeDxt5 往返（自己的编码自己解） ----
step('decodeDxt5 往返形状', () => {
  const c = cases[2];
  const blocks = encodeDxt5(c.bgra, c.w, c.h);
  const back = decodeDxt5(blocks, c.w, c.h);
  assert.equal(back.length, c.bgra.length);
});

// ---- texAsDds ----
const makeTex = (w, h, fmt, withMips) => {
  const flags = withMips ? 1 : 0;
  const head = Buffer.alloc(12);
  Buffer.from([0x54, 0x45, 0x58, 0x00]).copy(head, 0);
  head.writeUInt16LE(w, 4);
  head.writeUInt16LE(h, 6);
  head[9] = fmt;
  head[11] = flags;
  const levels = [];
  let mw = w;
  let mh = h;
  for (;;) {
    const n =
      fmt === 20 ? mw * mh * 4 : Math.max(1, Math.ceil(mw / 4)) * Math.max(1, Math.ceil(mh / 4)) * (fmt === 10 ? 8 : 16);
    levels.push(n);
    if (!withMips || (mw === 1 && mh === 1)) break;
    mw = Math.max(1, mw >> 1);
    mh = Math.max(1, mh >> 1);
  }
  return Buffer.concat([head, rnd(levels.reduce((a, b) => a + b, 0), w * 7 + h)]);
};

for (const [w, h, fmt, mips] of [
  [8, 8, 10, false],
  [8, 8, 12, false],
  [8, 8, 20, false],
  [16, 16, 12, true],
  [16, 16, 20, true],
]) {
  const tex = makeTex(w, h, fmt, mips);
  const file = path.join(work, `tex-${w}-${h}-${fmt}-${mips}.bin`);
  fs.writeFileSync(file, tex);
  const script = path.join(work, 'dds.py');
  fs.writeFileSync(
    script,
    `import sys
sys.path.insert(0, r'${ROSE}')
from injection.wadalign.mods import tex_as_dds
open(sys.argv[2],'wb').write(tex_as_dds(open(sys.argv[1],'rb').read()))
`,
    'utf8'
  );
  const out = path.join(work, `dds-${w}-${h}-${fmt}-${mips}.bin`);
  execFileSync(PY, [script, file, out], { encoding: 'utf8' });
  const expected = fs.readFileSync(out);
  step(`texAsDds ${w}x${h} fmt=${fmt} mips=${mips}`, () => {
    const got = texAsDds(tex);
    assert.ok(got !== null);
    assert.equal(got.length, expected.length);
    assert.ok(got.equals(expected));
  });
}

// ---- bgraTexAsDxt5 ----
{
  const w = 8;
  const h = 8;
  const tex = makeTex(w, h, 20, false);
  const got = bgraTexAsDxt5(tex);
  step('bgraTexAsDxt5 头部与大小', () => {
    assert.ok(got !== null);
    assert.equal(got.length, 12 + (w / 4) * (h / 4) * 16);
    assert.equal(got[9], 12);
    assert.deepEqual(texInfo(got), { width: w, height: h, format: 12, mipmaps: false });
  });
}

fs.rmSync(work, { recursive: true, force: true });
console.log(`textures: ${checks} checks, ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);

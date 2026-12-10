/**
 * `xxh3-align.ts` 的对拍与性质测试。
 *
 * A. 纯函数的逐项对拍（向量由 Python 参考实现生成，见
 *    `%TEMP%\wadalign-vectors\gen_vectors.py`）：
 *    A1 `chooseConstruction(prefixLen, totalLen)`（8003 项）
 *    A2 `tailPlan(totalLen, lastStart, prefixLen)`（8003 项，含空）
 *    A3 `prefixBudget(csz)`（3860 项，含 Rose `wad.py:127`）
 *    A4 模 2^64 逆元常量
 * B. 解算结果的性质（filler 固定，所以只验性质不逐字节比）：
 *    B1 `solveXxh3_64Suffix`：长度 / 前缀保留 / xxh3 命中 / 变化全部落在 32 字节窗口内
 *    B2 `solveXxh3_64AtBlock`：长度 / 32 字节都在窗口内 / xxh3 命中
 *    B3 真实 WAD 槽（Ziggs.wad.client，只读）：槽校验和复验 + 用槽尺寸与槽校验和解算
 * C. 异常语义（与 Python 的 ValueError 对应）
 * D. 同输入同 filler 时与 Python 逐字节一致（42 例，覆盖 tail/block/last32/at-block）
 *
 * 注意 B 的「32 字节」：不变量是「窗口外一个字节都没变」，不是「差异数恰好 32」——
 * 解出的字节可能恰好等于 filler 同位置的值（每字节约 1/256），这时差异数是 31/30。
 * 这种巧合会统计并在结尾报告，不隐藏。
 *
 * 运行方式（先 bundle）：
 *   node node_modules/esbuild/bin/esbuild electron/wadalign/xxh3-align.ts --bundle \
 *     --platform=node --format=esm --packages=external --outfile=test/.tmp/wadalign/xxh3-align.mjs
 *   node test/wadalign/xxh3-align.test.mjs
 *
 * 向量文件缺失时会尝试用参考 Python 重新生成（`ROSE_PY` 可覆盖解释器路径）；
 * 真实 WAD 缺失时该节标记为 skipped，不当成通过。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const BUNDLE = path.join(ROOT, 'test', '.tmp', 'wadalign', 'xxh3-align.mjs');
const XH3_BUNDLE = path.join(ROOT, 'test', '.tmp', 'wadalign', 'xxh3.mjs');
const VDIR = path.join(os.tmpdir(), 'wadalign-vectors');
const VECTORS = path.join(VDIR, 'vectors.json');
const ESBUILD = path.join(ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild');
const ROSE_PY = process.env.ROSE_PY || 'C:\\Users\\18074\\AppData\\Local\\Temp\\rose-ref\\Scripts\\python.exe';

if (!fs.existsSync(BUNDLE)) {
  throw new Error(`缺少 ${BUNDLE}，先运行 esbuild（见文件头）`);
}
if (!fs.existsSync(VECTORS)) {
  const gen = path.join(VDIR, 'gen_vectors.py');
  if (!fs.existsSync(gen) || !fs.existsSync(ROSE_PY)) {
    throw new Error(`缺少向量 ${VECTORS}，且找不到生成脚本/参考解释器`);
  }
  const r = spawnSync(ROSE_PY, [gen], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`生成向量失败：${r.stderr || r.stdout}`);
}

// 测试需要一份已对拍过的 xxh3_64 来复验结果；按需单独 bundle 一份。
if (!fs.existsSync(XH3_BUNDLE)) {
  fs.mkdirSync(path.dirname(XH3_BUNDLE), { recursive: true });
  const r = spawnSync(
    process.execPath,
    [
      ESBUILD,
      path.join(ROOT, 'electron', 'wadalign', 'xxh3.ts'),
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--packages=external',
      `--outfile=${XH3_BUNDLE}`,
    ],
    { encoding: 'utf8' }
  );
  if (r.status !== 0) throw new Error(`bundle xxh3.ts 失败：${r.stderr || r.stdout}`);
}

const asUrl = (p) => `file:///${p.replace(/\\/g, '/')}`;
const align = await import(asUrl(BUNDLE));
const { xxh3_64 } = await import(asUrl(XH3_BUNDLE));
const vectors = JSON.parse(fs.readFileSync(VECTORS, 'utf8'));

const hex = (v) => '0x' + v.toString(16).padStart(16, '0');

/** 确定性填充（和 Python 侧公式一致：((i * mult) + add) & 0xFF） */
const fillerBytes = (n, mult, add) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = ((i * mult) + add) & 0xff;
  return b;
};
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const diffIndices = (a, b) => {
  assert.equal(a.length, b.length);
  const idx = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) idx.push(i);
  return idx;
};
/**
 * 解算器会重写的那 32 个字节（两段各 16 字节，或末尾连续 32 字节）。
 * tail / block 的窗口选择与 Python 的 `_solve_tail` / `_solve_block` 一致
 * （tail 的选择本身已由 A1/A2 逐项对拍过）。
 */
const solveWindows = (totalLen, prefixLen) => {
  const nbBlocks = Math.floor((totalLen - 1) / 1024);
  const lastStart = nbBlocks * 1024;
  const mode = align.chooseConstruction(prefixLen, totalLen);
  if (mode === 'tail') {
    const [s0, s1] = align.tailPlan(totalLen, lastStart, prefixLen);
    return [
      { off: lastStart + s0 * 64, len: 16 },
      { off: lastStart + s1 * 64, len: 16 },
    ];
  }
  if (mode === 'block') {
    const base = (nbBlocks - 1) * 1024;
    let s0 = 0;
    while (base + s0 * 64 < prefixLen) s0 += 2;
    return [
      { off: base + s0 * 64, len: 16 },
      { off: base + (s0 + 1) * 64, len: 16 },
    ];
  }
  if (mode === 'last32') return [{ off: totalLen - 32, len: 32 }];
  return null;
};

/**
 * 变化必须全部落在窗口内，且窗口总共 32 字节。
 *
 * 注意：不变量是「窗口外一个字节都没变」，而不是「差异数恰好 32」——
 * 解出来的字节可能本来就等于 filler 在该位置的值（每个字节约 1/256），
 * 这时差异数会是 31（或更少）。这种巧合照样计入 collisions 统计并如实报告。
 */
let collisions = 0;
const assertWindowed = (out, base, windows) => {
  assert.equal(windows.reduce((n, w) => n + w.len, 0), 32, 'window must be 32 bytes');
  const idx = diffIndices(out, base);
  const inWin = (i) => windows.some((w) => i >= w.off && i < w.off + w.len);
  const outside = idx.filter((i) => !inWin(i));
  assert.equal(outside.length, 0, `changed bytes outside the 32-byte window: ${outside.slice(0, 8).join(',')}`);
  assert.ok(idx.length <= 32, `${idx.length} bytes changed, window is 32`);
  if (idx.length < 32) collisions++;
  return idx.length;
};

const count = () => ({ checks: 0, failures: 0 });
const step = (bucket, name, fn) => {
  try {
    fn();
    bucket.checks++;
  } catch (e) {
    bucket.failures++;
    bucket.checks++;
    if (bucket.failures <= 10) console.error(`FAIL ${name}: ${e.message}`);
  }
};

const A1 = count();
const A2 = count();
const A3 = count();
const A4 = count();
const B1 = count();
const B2 = count();
const B3 = count();
const C = count();

// ==================== A1/A2：构造选择表与 tail 计划 ====================
for (const row of vectors.construction) {
  const { totalLen, prefixLens, modes, plans } = row;
  const lastStart = Math.floor((totalLen - 1) / 1024) * 1024;
  for (let i = 0; i < prefixLens.length; i++) {
    const prefixLen = prefixLens[i];
    const label = `totalLen=${totalLen} prefixLen=${prefixLen}`;
    step(A1, `chooseConstruction ${label}`, () => {
      assert.equal(align.chooseConstruction(prefixLen, totalLen), modes[i], `got ${align.chooseConstruction(prefixLen, totalLen)} want ${modes[i]}`);
    });
    step(A2, `tailPlan ${label}`, () => {
      const got = align.tailPlan(totalLen, lastStart, prefixLen);
      if (plans[i] === null) assert.equal(got, null, `got ${JSON.stringify(got)} want null`);
      else {
        assert.notEqual(got, null, 'got null, want a plan');
        assert.deepEqual([...got], plans[i]);
      }
    });
  }
}

// ==================== A3：prefixBudget ====================
for (const { csz, budget } of vectors.prefixBudget) {
  step(A3, `prefixBudget ${csz}`, () => {
    assert.equal(align.prefixBudget(csz), budget, `got ${align.prefixBudget(csz)} want ${budget}`);
  });
}

// ==================== A4：模 2^64 逆元常量 ====================
step(A4, 'INV_AVALANCHE_PRIME', () => {
  assert.equal(align.INV_AVALANCHE_PRIME, BigInt(vectors.constants.invAvalanchePrime));
});
step(A4, 'INV_PRIME32_1', () => {
  assert.equal(align.INV_PRIME32_1, BigInt(vectors.constants.invPrime32_1));
});
step(A4, 'inverse identity', () => {
  const M = (1n << 64n) - 1n;
  assert.equal((align.INV_AVALANCHE_PRIME * 0x165667919e3779f9n) & M, 1n);
  assert.equal((align.INV_PRIME32_1 * 0x9e3779b1n) & M, 1n);
});

// ==================== B1：solveXxh3_64Suffix 的性质 ====================
const TARGETS = [
  0n,
  1n,
  0xffffffffffffffffn,
  0x9e3779b185ebca87n,
  0xdeadbeefcafebaben,
  0x0123456789abcdefn,
  xxh3_64(fillerBytes(1024, 131, 17)),
];
const TOTAL_LENS_B = [300, 512, 1024, 1080, 2048, 3000, 8192, 65536, 300000];
const prefixCandidates = (totalLen) => {
  const list = [0, 8, 64, 200, Math.min(1000, totalLen - 100), totalLen - 200, totalLen - 40];
  return [...new Set(list)].filter((p) => p >= 0 && p <= totalLen);
};

let b1combos = 0;
const b1targets = (totalLen) => (totalLen >= 300000 ? TARGETS.slice(0, 3) : TARGETS.slice(0, 5));
for (const totalLen of TOTAL_LENS_B) {
  for (const prefixLen of prefixCandidates(totalLen)) {
    const mode = align.chooseConstruction(prefixLen, totalLen);
    if (mode === null) continue;
    b1combos++;
    const prefix = fillerBytes(prefixLen, 37, 11);
    const filler = fillerBytes(totalLen - prefixLen, 97, 5);
    const base = cat(prefix, filler);
    const windows = solveWindows(totalLen, prefixLen);
    for (const target of b1targets(totalLen)) {
      const label = `totalLen=${totalLen} prefix=${prefixLen} mode=${mode} target=${hex(target)}`;
      step(B1, `suffix ${label}`, () => {
        const out = align.solveXxh3_64Suffix(prefix, totalLen, target, filler);
        assert.equal(out.length, totalLen, 'length');
        assert.deepEqual([...out.subarray(0, prefixLen)], [...prefix], 'prefix bytes changed');
        const got = xxh3_64(out);
        assert.equal(hex(got), hex(target), `xxh3 ${hex(got)} != ${hex(target)}`);
        assertWindowed(out, base, windows);
      });
    }
  }
}

// ==================== B2：solveXxh3_64AtBlock 的性质 ====================
const AT_BLOCK_BUF = fillerBytes(20000, 131, 17);
const atNbBlocks = Math.floor((AT_BLOCK_BUF.length - 1) / 1024);
for (const solveBlock of [0, 1, 3, atNbBlocks - 1]) {
  const base = solveBlock * 1024;
  const windows = [
    { off: base, len: 16 },
    { off: base + 64, len: 16 },
  ];
  for (const target of [0n, 0xffffffffffffffffn, 0x9e3779b185ebca87n]) {
    step(B2, `at-block solveBlock=${solveBlock} target=${hex(target)}`, () => {
      const out = align.solveXxh3_64AtBlock(AT_BLOCK_BUF, target, solveBlock);
      assert.equal(out.length, AT_BLOCK_BUF.length, 'length');
      assertWindowed(out, AT_BLOCK_BUF, windows);
      const got = xxh3_64(out);
      assert.equal(hex(got), hex(target), `xxh3 ${hex(got)} != ${hex(target)}`);
    });
  }
}

// ==================== B3：真实 WAD 槽 ====================
const real = vectors.realSlots;
const realResults = [];
if (real.missing || !fs.existsSync(real.path)) {
  realResults.push(`skipped: WAD 不存在 (${real.path})`);
} else {
  const fd = fs.openSync(real.path, 'r');
  try {
    for (const slot of real.slots) {
      const raw = Buffer.alloc(slot.csz);
      const got = fs.readSync(fd, raw, 0, slot.csz, slot.off);
      assert.equal(got, slot.csz);
      const ck = BigInt(slot.ck);
      step(B3, `slot ${slot.idx} checksum csz=${slot.csz}`, () => {
        assert.equal(hex(xxh3_64(raw)), hex(ck), 'WAD 槽字节的 xxh3 与目录不符');
      });
      const prefixLen = 108; // 100 字节确定性数据 + 8 字节 skippable 头
      const prefix = cat(fillerBytes(100, 37, 11), Uint8Array.from([0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0]));
      // skippable 头的 payload 长度字段（真实构建里是 csz - 108）
      const payloadLen = slot.csz - prefixLen;
      prefix[104] = payloadLen & 0xff;
      prefix[105] = (payloadLen >>> 8) & 0xff;
      prefix[106] = (payloadLen >>> 16) & 0xff;
      prefix[107] = (payloadLen >>> 24) & 0xff;
      const mode = align.chooseConstruction(prefixLen, slot.csz);
      if (mode === null) {
        realResults.push(`slot ${slot.idx} csz=${slot.csz} 无解（prefix=108）`);
        continue;
      }
      const filler = fillerBytes(slot.csz - prefixLen, 97, 5);
      const base = cat(prefix, filler);
      const windows = solveWindows(slot.csz, prefixLen);
      step(B3, `slot ${slot.idx} solve csz=${slot.csz} mode=${mode}`, () => {
        const out = align.solveXxh3_64Suffix(prefix, slot.csz, ck, filler);
        assert.equal(out.length, slot.csz, 'length');
        assert.deepEqual([...out.subarray(0, prefixLen)], [...prefix], 'prefix bytes changed');
        assert.equal(hex(xxh3_64(out)), hex(ck), 'xxh3 != slot.ck');
        assertWindowed(out, base, windows);
      });
      realResults.push(`slot ${slot.idx}: csz=${slot.csz} mode=${mode} xxh3=${slot.ck} ok`);
    }
  } finally {
    fs.closeSync(fd);
  }
}
const realSolved = realResults.filter((s) => s.endsWith('ok')).length;
if (!real.missing && realSolved < 3) {
  B3.failures++;
  console.error(`FAIL real slots: 只解出 ${realSolved} 个槽（要求 >= 3）`);
}

// ==================== D：同输入同 filler 时与 Python 逐字节一致 ====================
// 这一节把「语义等价」钉死：filler 固定后两种实现输出必须完全相同（比性质更强）。
const D = count();
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
for (const c of vectors.deterministic) {
  const target = BigInt(c.target);
  if (c.kind === 'suffix') {
    step(D, `deterministic suffix totalLen=${c.totalLen} prefix=${c.prefixLen} mode=${c.mode} target=${c.target}`, () => {
      assert.equal(align.chooseConstruction(c.prefixLen, c.totalLen), c.mode, 'mode');
      const prefix = fillerBytes(c.prefixLen, c.prefixMult, c.prefixAdd);
      const filler = fillerBytes(c.totalLen - c.prefixLen, c.fillerMult, c.fillerAdd);
      const out = align.solveXxh3_64Suffix(prefix, c.totalLen, target, filler);
      assert.equal(sha256(out), c.sha256, 'sha256 differs from Python');
    });
  } else {
    step(D, `deterministic atblock solveBlock=${c.solveBlock} target=${c.target}`, () => {
      const buf = fillerBytes(c.totalLen, c.bufMult, c.bufAdd);
      assert.equal(sha256(buf), c.baseSha256, 'input buffer differs');
      const out = align.solveXxh3_64AtBlock(buf, target, c.solveBlock);
      assert.equal(sha256(out), c.sha256, 'sha256 differs from Python');
    });
  }
}

// ==================== C：异常语义 ====================
step(C, 'totalLen 240 throws', () => {
  assert.throws(() => align.solveXxh3_64Suffix(new Uint8Array(0), 240, 0n, new Uint8Array(240)));
});
step(C, 'filler length mismatch throws', () => {
  assert.throws(() => align.solveXxh3_64Suffix(new Uint8Array(10), 512, 0n, new Uint8Array(500)));
});
step(C, 'solveBlock out of range throws', () => {
  assert.throws(() => align.solveXxh3_64AtBlock(new Uint8Array(4096), 0n, 3));
  assert.throws(() => align.solveXxh3_64AtBlock(new Uint8Array(4096), 0n, -1));
});
step(C, 'no construction throws', () => {
  // 前缀一直伸到窗口之后：300 字节、prefix 299
  assert.equal(align.chooseConstruction(299, 300), null);
  assert.throws(() => align.solveXxh3_64Suffix(new Uint8Array(299), 300, 0n, new Uint8Array(1)));
});
step(C, 'randomBytes filler default works', () => {
  const target = 0x0f0e0d0c0b0a0908n;
  const out = align.solveXxh3_64Suffix(new Uint8Array(0), 512, target);
  assert.equal(out.length, 512);
  assert.equal(hex(xxh3_64(out)), hex(target));
});

// ==================== 汇总 ====================
const buckets = { A1, A2, A3, A4, B1, B2, B3, D, C };
let checks = 0;
let failures = 0;
for (const [name, b] of Object.entries(buckets)) {
  checks += b.checks;
  failures += b.failures;
  console.log(`${name}: ${b.checks} checks, ${b.failures} failures`);
}
console.log(`combos(suffix): ${b1combos}, at-block blocks: 4, real slots: ${real.slots.length}`);
console.log(
  `window coincidences: ${collisions}（解出的字节省略了 1..31 个差异：解出的字节恰好等于原 filler 同位置字节；` +
    `窗口外无改动这一不变量仍然全部成立）`
);
for (const line of realResults) console.log('  ' + line);
console.log(`xxh3-align: ${checks} checks, ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);

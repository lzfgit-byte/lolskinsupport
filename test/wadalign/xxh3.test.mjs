/**
 * XXH3-64 / XXH3-128 与 xxhash 4.0.1（Rose 用的版本）逐位对拍。
 *
 * 向量由 `%TEMP%\rose-spike\gen_xxh3.py` 用 Python 的 xxhash 生成，
 * 覆盖 0~64 KiB 的边界长度（16/128/240/1024 各分支）和 5 个 seed。
 * 没有向量文件时跳过（不假装通过），由调用方决定是否补生成。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const BUNDLE = path.join(ROOT, 'test', '.tmp', 'wadalign', 'xxh3.mjs');
const FIXTURES = path.join(os.tmpdir(), 'xxh3-fixtures');

const hx = (v) => v.toString(16).padStart(16, '0');

if (!fs.existsSync(BUNDLE)) {
  throw new Error(`缺少 ${BUNDLE}，先运行：npm run wadalign:xxh3:build`);
}
if (!fs.existsSync(path.join(FIXTURES, 'cases.json'))) {
  throw new Error(
    `缺少向量 ${FIXTURES}\\cases.json，先生成：python gen_xxh3.py（脚本见 %TEMP%\\rose-spike\\gen_xxh3.py）`
  );
}

const { xxh3_64, xxh3_128, xxh3_128Hex, xxh3_64Hex } = await import(`file:///${BUNDLE.replace(/\\/g, '/')}`);
const cases = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'cases.json'), 'utf8'));

let failures = 0;
let checked = 0;
const step = (name, fn) => {
  try {
    fn();
    checked++;
  } catch (e) {
    failures++;
    if (failures <= 20) console.error(`FAIL ${name}: ${e.message}`);
  }
};

for (const c of cases.cases) {
  const data = fs.readFileSync(path.join(FIXTURES, c.file));
  assert.equal(data.length, c.len);
  const seed = BigInt(c.seed);
  step(`h64 len=${c.len} seed=${c.seed}`, () => {
    const got = xxh3_64(data, seed);
    assert.equal(hx(got), c.h64, `got ${hx(got)} want ${c.h64}`);
  });
  step(`h128 len=${c.len} seed=${c.seed}`, () => {
    const [lo, hi] = xxh3_128(data, seed);
    const got = hx(hi) + hx(lo);
    assert.equal(got, c.h128, `got ${got} want ${c.h128}`);
  });
}

// Rose 真正用的两个摘要：content_digest（seeded XXH3-128）与槽校验和（XXH3-64）
const digest = fs.readFileSync(path.join(FIXTURES, 'digest-4096.bin'));
step('content_digest(4096) seeded 0x526F7365', () => {
  assert.equal(xxh3_128Hex(digest, BigInt(cases.extra.digestSeed)), cases.extra.digestHex);
});
step('slot checksum(4096)', () => {
  assert.equal(xxh3_64Hex(digest), cases.extra.plain64);
});

console.log(`xxh3: ${checked} checks, ${failures} failures（cases=${cases.cases.length}）`);
process.exit(failures === 0 ? 0 : 1);

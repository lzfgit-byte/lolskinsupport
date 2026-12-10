/**
 * 打包后的主进程里，某个依赖会在加载时把全局 Buffer 换成一份 buffer polyfill
 * （`dist-electron/main/index.js` 里有 `global.Buffer = require("buffer/").Buffer`）。
 * 那之后「全局 Buffer 造出来的」和「zlib / adm-zip 返回的原生 Buffer」混着用，
 * `.equals()` 会抛 `Argument must be a Buffer`（polyfill 自己的报错）。
 * wadalign 在 59_5.zip 上踩过：包里有一个未压缩（type 0）的条目，
 * `readEntry` 用 `Buffer.from(chunk)` 包了一层，就成了 polyfill Buffer。
 *
 * 修法：`electron/wadalign/*` 都显式 `import { Buffer } from 'node:buffer'`。
 * 这个测试把全局 Buffer 换成 polyfill，再检查模块产出的 Buffer 是**原生**的
 * （原型必须是 `node:buffer` 的 `Buffer.prototype`，polyfill 的实例不是）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = 'D:/projects/lolskinsupport';
const BUNDLE = path.join(ROOT, 'test', '.tmp', 'wadalign', 'wad.mjs');
if (!fs.existsSync(BUNDLE)) {
  throw new Error(`缺少 ${BUNDLE}，先 npm run wadalign:build`);
}

const native = require('node:buffer').Buffer;
// 注意 `require('buffer')` 会被 Node 解析成内置模块；打包里用的是 npm 的 `buffer/`
const polyfill = require('buffer/').Buffer;
assert.notEqual(Object.getPrototypeOf(polyfill.from('x')), native.prototype, 'polyfill 的原型应该和原生不同');

// 模拟主进程打包后的环境：全局 Buffer 已经是 polyfill
globalThis.Buffer = polyfill;

const wad = await import(`file:///${BUNDLE.replace(/\\/g, '/')}`);
const isNative = (buf) => Object.getPrototypeOf(buf) === native.prototype;

let checks = 0;
const check = (name, fn) => {
  try {
    fn();
    checks++;
    console.log(`  ok   ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
};

check('makeFrame() 造的是原生 Buffer', () => {
  const frame = wad.makeFrame(polyfill.from('hello'));
  assert.ok(isNative(frame), `原型不是原生 Buffer.prototype（${frame?.constructor?.name}）`);
});

check('detFiller() 造的是原生 Buffer', () => {
  const filler = wad.detFiller('key', 16);
  assert.ok(isNative(filler), `原型不是原生 Buffer.prototype（${filler?.constructor?.name}）`);
});

check('decompress() 的结果是原生 Buffer，且和 polyfill 输入 .equals() 不抛', () => {
  const payload = polyfill.from('hello world');
  const round = wad.decompress(wad.makeFrame(payload));
  assert.ok(isNative(round), 'decompress 返回原生 Buffer');
  assert.ok(round.equals(payload), '内容一致');
});

check('xx3() 对 polyfill Buffer 也算得出来', () => {
  assert.equal(wad.xx3(polyfill.from('abc')), wad.xx3(native.from('abc')));
});

console.log(`\nnative-buffer: ${checks} checks, ${process.exitCode ? '有失败' : '0 failures'}`);

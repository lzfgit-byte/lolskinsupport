/**
 * PROP 对象 blob 的类型化树（electron/wadalign/bintree.ts）和 Python 参考实现对拍。
 *
 * 基准：%TEMP%\propbin-fixtures\index.json（由 %TEMP%\make_propbin_fixtures.py
 * 用 Rose 1.6.0 injection/wadalign/bintree.py（提交 a9b755cd）生成）。
 *
 * 覆盖：
 *   c) 全部 fixture 的每个对象 decodeObject -> encodeObject 往返 == 原 blob，
 *      解码成功 / 失败的对象集合与 Python 完全一致（含 4/8 字节 hash 回溯）；
 *      scalar() 逐类型字节、合成嵌套树的编码字节、rewritePaths() 结果、
 *      clone() 深拷贝语义、常量表。
 *
 * 运行：
 *   node node_modules/esbuild/bin/esbuild electron/wadalign/propbin.ts \
 *       electron/wadalign/bintree.ts --bundle --platform=node --format=esm \
 *       --packages=external --outdir=test/.tmp/wadalign
 *   node test/wadalign/bintree.test.mjs
 *
 * 环境变量同 propbin.test.mjs。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUNDLE_DIR = process.env.WADALIGN_BUNDLE_DIR || path.join(ROOT, 'test', '.tmp', 'wadalign');
for (const name of ['bintree.js', 'propbin.js']) {
  if (!fs.existsSync(path.join(BUNDLE_DIR, name))) {
    throw new Error(`缺少 ${path.join(BUNDLE_DIR, name)}，先按文件头的命令用 esbuild 打包`);
  }
}
const FIXTURES_DIR = process.env.PROPBIN_FIXTURES || path.join(os.tmpdir(), 'propbin-fixtures');
const INDEX = path.join(FIXTURES_DIR, 'index.json');
if (!fs.existsSync(INDEX)) {
  throw new Error(`缺少 ${INDEX}，先运行 %TEMP%\\make_propbin_fixtures.py`);
}

const tree = await import(pathToFileURL(path.join(BUNDLE_DIR, 'bintree.js')).href);
const { PropBin, fnv1a32 } = await import(pathToFileURL(path.join(BUNDLE_DIR, 'propbin.js')).href);

const {
  BinTreeError,
  NONE,
  BOOL,
  I8,
  U8,
  I16,
  U16,
  I32,
  U32,
  I64,
  U64,
  F32,
  VEC2,
  VEC3,
  VEC4,
  MTX44,
  RGBA,
  STRING,
  HASH,
  FILE,
  LIST,
  LIST2,
  POINTER,
  EMBED,
  LINK,
  OPTION,
  MAP,
  FLAG,
  FIXED_SIZES,
  HASH_WIDTHS,
  INT_FORMATS,
  FLOAT_COUNTS,
  CONTAINERS,
  STRUCTS,
  KIND_NAMES,
  Value,
  Struct,
  Field,
  BinObject,
  fnv1a,
  decodeObject,
  encodeObject,
  encodeValue,
  clone,
  rewritePaths,
  scalar,
} = tree;

if (KIND_NAMES === undefined || INT_FORMATS === undefined) {
  throw new Error('bintree.js 缺少新版导出（INT_FORMATS / KIND_NAMES），请重新打包');
}

const index = JSON.parse(fs.readFileSync(INDEX, 'utf8'));

let failures = 0;
const step = (name, fn) => {
  try {
    const detail = fn();
    console.log(`  ok   ${name}${detail === undefined ? '' : ` -> ${detail}`}`);
  } catch (error) {
    failures++;
    console.error(`  FAIL ${name}: ${error.message}`);
  }
};

const readBin = (file) => fs.readFileSync(path.join(FIXTURES_DIR, file));
const sha1 = (data) => crypto.createHash('sha1').update(data).digest('hex');
const hex8 = (value) => (value >>> 0).toString(16).padStart(8, '0');

// 和 make_propbin_fixtures.py 的 value_canon / object_canon / tree_sha1 逐字一致：
// 把解码树写成确定性文本再取 sha1，hash 宽度选错会立刻暴露（字段名/分组都变）。
const valueCanon = (value) => {
  const kind = value.kind;
  if (kind in FIXED_SIZES || kind === HASH || kind === STRING) {
    return `${kind}:${value.data.toString('hex')}`;
  }
  if (kind === LIST || kind === LIST2 || kind === OPTION) {
    const [item, items] = value.data;
    return `${kind}:${item}[${items.map(valueCanon).join(',')}]`;
  }
  if (kind === MAP) {
    const [keyKind, valueKind, pairs] = value.data;
    const inner = pairs.map(([key, item]) => `${valueCanon(key)}=${valueCanon(item)}`).join(',');
    return `${kind}:${keyKind}:${valueKind}[${inner}]`;
  }
  if (kind === POINTER || kind === EMBED) {
    if (value.data === null) {
      return `${kind}:null`;
    }
    const inner = value.data.fields
      .map((field) => `${hex8(field.name)}:${valueCanon(field.value)}`)
      .join(',');
    return `${kind}:${hex8(value.data.classHash)}[${inner}]`;
  }
  throw new Error(`unexpected kind ${kind}`);
};

const objectCanon = (obj) =>
  `${hex8(obj.pathHash)}:${hex8(obj.classHash)}[${obj.fields
    .map((field) => `${hex8(field.name)}:${valueCanon(field.value)}`)
    .join(',')}]`;

const treeSha1 = (obj) => sha1(Buffer.from(objectCanon(obj), 'utf8'));

const eachFixture = (check) => {
  const errors = [];
  for (const fixture of index.fixtures) {
    try {
      check(fixture);
    } catch (error) {
      errors.push(`${fixture.file}: ${error.message}`);
    }
  }
  if (errors.length) {
    throw new Error(
      `${errors.length}/${index.fixtures.length} 个 fixture 失败；前 ${Math.min(
        5,
        errors.length
      )} 条：${errors.slice(0, 5).join(' | ')}`
    );
  }
  return `${index.fixtures.length} 个 fixture`;
};

/** JSON 里的 float 数组 / 大整数 / 字节数组 -> scalar() 的入参。 */
const scalarInput = (value) => {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'big' in value) {
    return BigInt(value.big);
  }
  return value;
};

/** JSON 的值树 -> Value（和 make_propbin_fixtures.py 的 build_value 一一对应）。 */
const buildValue = (spec) => {
  const kind = spec.kind;
  if (spec.hex !== undefined) {
    return new Value(kind, Buffer.from(spec.hex, 'hex'));
  }
  if (kind === LIST || kind === LIST2 || kind === OPTION) {
    return new Value(kind, [spec.item, spec.items.map(buildValue)]);
  }
  if (kind === MAP) {
    const pairs = spec.pairs.map(([key, value]) => [buildValue(key), buildValue(value)]);
    return new Value(kind, [spec.keyKind, spec.valueKind, pairs]);
  }
  if (kind === POINTER || kind === EMBED) {
    const classHash = spec.classHash ?? 0;
    if (classHash === 0) {
      return new Value(kind, null);
    }
    const fields = spec.fields.map((field) => new Field(field.name, buildValue(field.value)));
    return new Value(kind, new Struct(classHash, fields));
  }
  throw new Error(`无法构造的 spec: ${JSON.stringify(spec)}`);
};

const assertRewrite = (actual, expected, label) => {
  assert.equal(actual === null, !expected.ok, `${label} ok`);
  if (!expected.ok) {
    return;
  }
  assert.equal(actual.length, expected.bytes, `${label} 长度`);
  assert.equal(sha1(actual), expected.sha1, `${label} sha1`);
  if (expected.hex !== undefined) {
    assert.equal(actual.toString('hex'), expected.hex, `${label} 字节`);
  }
};

console.log('bintree: PROP 对象树与 Rose 1.6.0 对拍');

step('常量表（NONE..FLAG / FIXED_SIZES / HASH_WIDTHS / KIND_NAMES）', () => {
  const kinds = [NONE, BOOL, I8, U8, I16, U16, I32, U32, I64, U64];
  kinds.forEach((kind, i) => assert.equal(kind, i));
  const values = [F32, VEC2, VEC3, VEC4, MTX44, RGBA, STRING, HASH, FILE];
  values.forEach((kind, i) => assert.equal(kind, 10 + i));
  const containers = [LIST, LIST2, POINTER, EMBED, LINK, OPTION, MAP, FLAG];
  containers.forEach((kind, i) => assert.equal(kind, 128 + i));

  assert.deepEqual([...HASH_WIDTHS], [4, 8]);
  assert.equal(FIXED_SIZES[NONE], 0);
  assert.equal(FIXED_SIZES[BOOL], 1);
  assert.equal(FIXED_SIZES[U16], 2);
  assert.equal(FIXED_SIZES[U32], 4);
  assert.equal(FIXED_SIZES[I64], 8);
  assert.equal(FIXED_SIZES[MTX44], 64);
  assert.equal(FIXED_SIZES[FILE], 8);
  assert.equal(FIXED_SIZES[LINK], 4);
  assert.equal(FIXED_SIZES[FLAG], 1);
  assert.equal(FIXED_SIZES[STRING], undefined);
  assert.equal(FIXED_SIZES[HASH], undefined);
  assert.deepEqual([...CONTAINERS], [LIST, LIST2]);
  assert.deepEqual([...STRUCTS], [POINTER, EMBED]);
  assert.deepEqual(FLOAT_COUNTS[MTX44], 16);
  assert.deepEqual(INT_FORMATS[I8], { size: 1, signed: true });
  assert.deepEqual(INT_FORMATS[U64], { size: 8, signed: false });
  assert.equal(KIND_NAMES.hash, HASH);
  assert.equal(KIND_NAMES.flag, FLAG);
  return '26 种类型 + 尺寸表';
});

step('c) decodeObject -> encodeObject 往返 == 原 blob（全部对象）', () =>
  eachFixture((fixture) => {
    const pb = PropBin.parse(readBin(fixture.file));
    const expected = fixture.decode;
    const failed = [];
    let ok = 0;
    for (let i = 0; i < pb.objectCount; i++) {
      const blob = pb.objects[i];
      let decoded;
      try {
        decoded = decodeObject(pb.classes[i], blob);
      } catch (error) {
        assert.ok(error instanceof BinTreeError, `object ${i} 抛的不是 BinTreeError: ${error}`);
        failed.push(i);
        continue;
      }
      assert.equal(decoded.pathHash, fixture.summary.objects[i].pathHash, `object ${i} pathHash`);
      assert.equal(decoded.classHash, pb.classes[i], `object ${i} classHash`);
      assert.equal(
        treeSha1(decoded),
        fixture.summary.objects[i].treeSha1,
        `object ${i} 解码树摘要（hash 宽度 / 字段分组）`
      );
      const encoded = encodeObject(decoded);
      assert.equal(encoded.length, blob.length, `object ${i} 编码长度`);
      assert.deepEqual(encoded, blob, `object ${i} 编码字节`);
      // 再解一次必须结构相同（宽度推断稳定）
      assert.ok(decodeObject(pb.classes[i], encoded).equals(decoded), `object ${i} 二次解码`);
      ok += 1;
    }
    assert.equal(ok, expected.ok, `object 数 ok=${ok} vs Python ${expected.ok}`);
    assert.deepEqual(failed, expected.failedIndices, '解码失败集合');
  })
);

step('c2) decodeObject 的 hash 宽度/容器 size 回溯与 Python 一致（抽样统计）', () => {
  let hash4 = 0;
  let hash8 = 0;
  let hash8Objects = 0;
  const walk = (value) => {
    if (!(value instanceof Value)) {
      return;
    }
    if (value.kind === HASH) {
      assert.ok(HASH_WIDTHS.includes(value.data.length), `hash 宽度 ${value.data.length}`);
      if (value.data.length === 4) {
        hash4 += 1;
      } else {
        hash8 += 1;
      }
    } else if (value.kind === LIST || value.kind === LIST2 || value.kind === OPTION) {
      for (const item of value.data[1]) {
        walk(item);
      }
    } else if (value.kind === MAP) {
      for (const [key, item] of value.data[2]) {
        walk(key);
        walk(item);
      }
    } else if ((value.kind === POINTER || value.kind === EMBED) && value.data !== null) {
      for (const field of value.data.fields) {
        walk(field.value);
      }
    }
  };
  for (const fixture of index.fixtures) {
    const pb = PropBin.parse(readBin(fixture.file));
    for (let i = 0; i < pb.objectCount; i++) {
      const decoded = decodeObject(pb.classes[i], pb.objects[i]);
      const before = hash8;
      for (const field of decoded.fields) {
        walk(field.value);
      }
      if (hash8 > before) {
        hash8Objects += 1;
      }
    }
  }
  assert.ok(hash4 > 0 && hash8 > 0, `hash4=${hash4} hash8=${hash8}`);
  return `4 字节 hash ${hash4}，8 字节 hash ${hash8}（${hash8Objects} 个对象）`;
});

step('scalar() 逐类型字节与 Python 一致', () => {
  for (const expected of index.scalar) {
    const value = scalar(expected.kind, scalarInput(expected.value));
    assert.equal(value.kind, expected.kind, expected.label);
    assert.equal(encodeValue(value).toString('hex'), expected.hex, expected.label);
  }
  // asInt 的宽度约定：<=4 字节 number，8 字节 bigint
  assert.equal(scalar(U32, 4_000_000_000).asInt(), 4_000_000_000);
  assert.equal(scalar(I8, -5).asInt(), -5);
  assert.equal(scalar(I16, -300).asInt(), -300);
  assert.equal(scalar(U64, 18_000_000_000_000_000_000n).asInt(), 18_000_000_000_000_000_000n);
  assert.equal(scalar(HASH, 0x11223344).asInt(), 0x11223344);
  assert.equal(scalar(HASH, 0x1122334455).asInt(), 0x1122334455n);
  assert.equal(scalar(FILE, 12_345_678_901).asInt(), 12_345_678_901n);
  assert.equal(scalar(LINK, 0xdeadbeef).asInt(), 0xdeadbeef);
  assert.equal(scalar(BOOL, true).asInt(), 1);
  assert.equal(scalar(FLAG, false).asInt(), 0);
  assert.throws(() => scalar(U8, 256), BinTreeError);
  assert.throws(() => scalar(U8, -1), BinTreeError);
  assert.throws(() => scalar(HASH, -1), BinTreeError);
  assert.throws(() => scalar(VEC2, [1]), BinTreeError);
  assert.throws(() => scalar(NONE, 1), BinTreeError);
  return `${index.scalar.length} 种取值`;
});

step('合成嵌套树：encodeObject 字节与 Python 一致（所有 size 字段重算）', () => {
  for (const expected of index.synthetic) {
    const fields = expected.fields.map((field) => new Field(field.name, buildValue(field.value)));
    const obj = new BinObject(expected.pathHash, expected.classHash, fields);
    const encoded = encodeObject(obj);
    assert.equal(encoded.length, expected.hex.length / 2, `${expected.label} 长度`);
    assert.equal(encoded.toString('hex'), expected.hex, `${expected.label} 字节`);
    assert.equal(sha1(encoded), expected.sha1, `${expected.label} sha1`);

    // 解码回来必须还能编码成同样的字节（回溯推断能还原合成树）
    const decoded = decodeObject(expected.classHash, encoded);
    assert.equal(decoded.pathHash, expected.pathHash);
    assert.equal(decoded.classHash, expected.classHash);
    assert.equal(decoded.fields.length, fields.length);
    assert.equal(treeSha1(decoded), expected.treeSha1, `${expected.label} 解码树摘要`);
    assert.deepEqual(encodeObject(decoded), encoded, `${expected.label} 解码再编码`);
    // 每个字段的 kind 与 spec 一致
    expected.fields.forEach((field, i) => {
      assert.equal(decoded.fields[i].name, field.name);
      assert.equal(
        decoded.fields[i].value.kind,
        field.value.kind,
        `${expected.label} field ${i} kind`
      );
    });
  }
  return `${index.synthetic.length} 棵合成树（${index.synthetic
    .map((item) => item.hex.length / 2)
    .join(' / ')} 字节）`;
});

step('rewritePaths() 与 Python 一致（含 targets=[] 的捷径与 8 字节 hash 的放弃）', () => {
  let done = 0;
  for (const [caseIndex, expected] of index.rewrite.entries()) {
    const pb = PropBin.parse(readBin(expected.fixture));
    const blob = pb.objects[expected.objectIndex];
    const label = `case ${caseIndex} ${expected.fixture}#${expected.objectIndex}`;
    if (expected.keyLatin1 !== undefined) {
      const strings = new Map([[expected.keyLatin1, Buffer.from(expected.newHex, 'hex')]]);
      if (expected.noTargets) {
        assertRewrite(
          rewritePaths(blob, strings, new Map(), null),
          expected.noTargets,
          `${label} noTargets`
        );
      }
      if (expected.emptyTargets) {
        assertRewrite(
          rewritePaths(blob, strings, new Map(), []),
          expected.emptyTargets,
          `${label} emptyTargets`
        );
      }
      if (expected.result) {
        assertRewrite(
          rewritePaths(blob, strings, new Map(), null),
          expected.result,
          `${label} result`
        );
      }
      if (expected.oversizeResult) {
        const oversize = new Map([[expected.keyLatin1, Buffer.alloc(70_000, 0x78)]]);
        assertRewrite(
          rewritePaths(blob, oversize, new Map(), null),
          expected.oversizeResult,
          `${label} oversize`
        );
      }
    }
    if (expected.fileValue !== undefined) {
      const files = new Map([[BigInt(expected.fileValue), BigInt(expected.fileReplacement)]]);
      assertRewrite(rewritePaths(blob, new Map(), files, null), expected.result, `${label} file`);
      if (expected.negativeResult) {
        const negative = new Map([[BigInt(expected.fileValue), -1n]]);
        assertRewrite(
          rewritePaths(blob, new Map(), negative, null),
          expected.negativeResult,
          `${label} negative`
        );
      }
    }
    done += 1;
  }
  // 截断的 blob 直接放弃
  assert.equal(rewritePaths(Buffer.from([1, 2, 3]), new Map(), new Map(), null), null);
  return `${done} 个样本`;
});

step('rewritePaths() 的 targets 捷径（容器整块拷贝）与 Python 一致', () => {
  const expected = index.syntheticRewrite;
  const fields = expected.fields.map((field) => new Field(field.name, buildValue(field.value)));
  const obj = new BinObject(expected.pathHash, expected.classHash, fields);
  const blob = encodeObject(obj);
  assert.equal(blob.toString('hex'), expected.hex, '合成对象字节');
  const strings = new Map([[expected.keyLatin1, Buffer.from(expected.newHex, 'hex')]]);
  for (const item of expected.cases) {
    const targets = item.targets === null ? null : item.targets;
    assertRewrite(
      rewritePaths(blob, strings, new Map(), targets),
      item.result,
      `targets ${item.label}`
    );
  }
  const noTargets = expected.cases.find((item) => item.label === 'noTargets');
  const topOnly = expected.cases.find((item) => item.label === 'targetsTop');
  assert.notEqual(topOnly.result.sha1, noTargets.result.sha1, 'targets 捷径必须真的跳过容器');
  return `${expected.cases.length} 种 targets，偏移 ${expected.offsets.join('/')}`;
});

step('clone() 深拷贝语义（Value / Struct / Field / BinObject / 数组）', () => {
  const fixture = index.fixtures.find((item) => item.decode.ok > 0);
  const pb = PropBin.parse(readBin(fixture.file));
  const obj = decodeObject(pb.classes[0], pb.objects[0]);
  const copy = clone(obj);
  assert.ok(copy instanceof BinObject);
  assert.ok(copy.equals(obj));
  assert.notStrictEqual(copy, obj);
  assert.notStrictEqual(copy.fields, obj.fields);
  assert.notStrictEqual(copy.fields[0], obj.fields[0]);
  copy.fields.push(new Field(0x01020304, scalar(U32, 1)));
  assert.equal(obj.fields.length + 1, copy.fields.length, '改副本不能影响原对象');
  assert.equal(encodeObject(copy).length > encodeObject(obj).length, true);

  // 合成树里的 list / map / struct / option 深拷贝
  const synthetic = index.synthetic[0];
  const treeObject = decodeObject(synthetic.classHash, Buffer.from(synthetic.hex, 'hex'));
  const treeCopy = clone(treeObject);
  assert.ok(treeCopy.equals(treeObject));
  const listField = treeObject.fields.find(
    (field) => field.value.kind === LIST || field.value.kind === LIST2
  );
  assert.ok(listField, '合成树里应有 list 字段');
  const listCopy = clone(listField.value);
  assert.ok(listCopy.equals(listField.value));
  assert.notStrictEqual(listCopy.data[1], listField.value.data[1]);
  listCopy.data[1].push(scalar(U32, 7));
  assert.equal(listField.value.data[1].length + 1, listCopy.data[1].length);

  const clonedList = clone([listField.value, obj]);
  assert.equal(clonedList.length, 2);
  assert.ok(clonedList[0].equals(listField.value));
  assert.throws(() => clone(42), TypeError);
  return `${obj.fields.length} 个字段的对象 + list/map/struct 子树`;
});

step('fnv1a（bintree）与 fnv1a32（propbin）一致且 == Python 期望值', () => {
  for (const expected of index.fnv1a32) {
    assert.equal(fnv1a(expected.text), expected.hash, expected.text);
    assert.equal(fnv1a(expected.text), fnv1a32(expected.text), `两个模块不一致: ${expected.text}`);
    assert.equal(fnv1a(expected.text.toUpperCase()), expected.hash);
  }
  return `${index.fnv1a32.length} 条`;
});

step('错误路径：截断 / 未知类型 / 越界都抛 BinTreeError', () => {
  assert.ok(new BinTreeError('x') instanceof Error);
  assert.throws(() => decodeObject(0, Buffer.alloc(5)), BinTreeError);
  assert.throws(() => decodeObject(0, Buffer.from([0, 0, 0, 0, 1, 0])), BinTreeError);
  assert.throws(() => encodeObject(new BinObject(-1, 0, [])), BinTreeError);
  assert.throws(
    () => encodeObject(new BinObject(0, 0, new Array(0x10000).fill(new Field(0, scalar(U32, 0))))),
    BinTreeError
  );
  assert.throws(() => encodeValue(new Value(200, Buffer.alloc(0))), BinTreeError);
  assert.throws(() => encodeValue(new Value(STRING, Buffer.alloc(0x10000))), BinTreeError);
  assert.throws(() => encodeValue(new Value(HASH, Buffer.alloc(3))), BinTreeError);
  assert.throws(() => encodeValue(new Value(U32, Buffer.alloc(3))), BinTreeError);
  assert.throws(() => encodeValue(new Value(LIST, [U32, [scalar(U16, 1)]])), BinTreeError);
  return '截断对象 / 负数路径哈希 / 超长字段数 / 未知 kind / 错宽值';
});

console.log(failures === 0 ? '\nbintree: 全部通过' : `\nbintree: ${failures} 组失败`);
process.exitCode = failures === 0 ? 0 : 1;

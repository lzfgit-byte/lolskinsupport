/**
 * PROP v3 容器（electron/wadalign/propbin.ts）和 Python 参考实现对拍。
 *
 * 对拍基准由 %TEMP%\make_propbin_fixtures.py 生成（Rose 1.6.0
 * injection/wadalign/propbin.py，提交 a9b755cd），放在
 * %TEMP%\propbin-fixtures：原始 bin + index.json（结构摘要 / dummy 期望值 /
 * fnv1a32 期望值 / skin 路径哈希）。
 *
 * 覆盖：
 *   a) 每个 fixture 的 parse 结构摘要 == Python 的；
 *   b) toBytes() 与原始字节逐字节相等；
 *   d) appendDummy / dummyEntryCost / fnv1a32 / skinRootHashes / skinDependency
 *      与 Python 期望值一致。
 *（decodeObject→encodeObject 的往返在 bintree.test.mjs 里。）
 *
 * 运行：
 *   cd D:\projects\lolskinsupport
 *   node node_modules/esbuild/bin/esbuild electron/wadalign/propbin.ts \
 *       electron/wadalign/bintree.ts --bundle --platform=node --format=esm \
 *       --packages=external --outdir=test/.tmp/wadalign
 *   node test/wadalign/propbin.test.mjs
 *
 * 环境变量：
 *   WADALIGN_BUNDLE_DIR  打包产物目录（默认 test/.tmp/wadalign）
 *   PROPBIN_FIXTURES     fixture 目录（默认 %TEMP%\propbin-fixtures）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUNDLE_DIR = process.env.WADALIGN_BUNDLE_DIR || path.join(ROOT, 'test', '.tmp', 'wadalign');
const BUNDLE = path.join(BUNDLE_DIR, 'propbin.js');
if (!fs.existsSync(BUNDLE)) {
  throw new Error(`缺少 ${BUNDLE}，先按文件头的命令用 esbuild 打包`);
}
const FIXTURES_DIR = process.env.PROPBIN_FIXTURES || path.join(os.tmpdir(), 'propbin-fixtures');
const INDEX = path.join(FIXTURES_DIR, 'index.json');
if (!fs.existsSync(INDEX)) {
  throw new Error(`缺少 ${INDEX}，先运行 %TEMP%\\make_propbin_fixtures.py`);
}

const {
  PropBin,
  PropError,
  NAME_HASH,
  STRING_TYPE,
  STRING_MAX,
  DUMMY_STRING_MAX,
  DUMMY_CLASS_HASH,
  DUMMY_FIELD_HASH,
  VERSION,
  dummyEntryCost,
  fnv1a32,
  skinRootHashes,
  skinDependency,
} = await import(pathToFileURL(BUNDLE).href);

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
const hex32 = (value) => `0x${(value >>> 0).toString(16).padStart(8, '0')}`;

/** 按 Python `summary` + objects 明细复算结构摘要。 */
const summaryOf = (pb) => ({
  version: pb.version,
  dependencies: pb.summary().dependencies,
  classes: pb.summary().classes,
  objects: Array.from({ length: pb.objectCount }, (_, i) => ({
    pathHash: pb.objectPath(i),
    propCount: pb.objects[i].readUInt16LE(4),
    bytes: pb.objects[i].length,
  })),
  bytes: pb.toBytes().length,
});

/** 跑遍所有 fixture；失败汇总成一条错误（列前 5 条），而不是第一个就停。 */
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

console.log('propbin: PROP v3 容器与 Rose 1.6.0 对拍');

step('索引自检（fixture 数 / 大小范围 / 来源）', () => {
  assert.ok(index.fixtures.length >= 20, `fixture 只有 ${index.fixtures.length} 个`);
  assert.equal(index.rose.commit, 'a9b755cd');
  for (const fixture of index.fixtures) {
    const raw = readBin(fixture.file);
    assert.equal(raw.length, fixture.bytes, `${fixture.file} 字节数`);
    assert.equal(sha1(raw), fixture.sha1, `${fixture.file} sha1`);
  }
  const sizes = index.fixtures.map((fixture) => fixture.bytes);
  return `${index.fixtures.length} 个，${Math.min(...sizes)}..${Math.max(...sizes)} 字节，来源 ${
    index.sources.length
  } 个 zip`;
});

step('a) parse 结构摘要 == Python（dependencies / classes / objects）', () =>
  eachFixture((fixture) => {
    const pb = PropBin.parse(readBin(fixture.file));
    const expected = {
      ...fixture.summary,
      objects: fixture.summary.objects.map(({ pathHash, propCount, bytes }) => ({
        pathHash,
        propCount,
        bytes,
      })),
    };
    assert.deepEqual(summaryOf(pb), expected);
    assert.equal(pb.version, VERSION);
  })
);

step('a2) properties()/objectPath/valueEnd 与 Python 逐对象一致（含同样失败的对象）', () =>
  eachFixture((fixture) => {
    const pb = PropBin.parse(readBin(fixture.file));
    fixture.summary.objects.forEach((expected, i) => {
      assert.equal(pb.objectPath(i), expected.pathHash, `object ${i} pathHash`);
      assert.equal(pb.objects[i].length, expected.bytes, `object ${i} 长度`);
      let props = null;
      let error = null;
      try {
        props = pb.properties(i);
      } catch (caught) {
        assert.ok(caught instanceof PropError, `object ${i} 抛的不是 PropError: ${caught}`);
        error = caught;
      }
      if (expected.props === null) {
        assert.equal(props, null, `object ${i} Python 失败、TS 却解析成功`);
        assert.ok(error, `object ${i} 没有抛错`);
        return;
      }
      assert.ok(props, `object ${i} Python 成功、TS 却失败: ${error && error.message}`);
      assert.equal(props.length, expected.propCount, `object ${i} propCount`);
      assert.deepEqual(
        props.map((prop) => [prop.nameHash, prop.type, prop.valueOff, prop.end]),
        expected.props,
        `object ${i} 属性头`
      );
      let pos = 6;
      for (const prop of props) {
        assert.equal(prop.valueOff, pos + 5, `object ${i} valueOff`);
        assert.equal(prop.end, PropBin.valueEnd(pb.objects[i], prop.valueOff, prop.type));
        pos = prop.end;
      }
      assert.equal(pos, expected.bytes, `object ${i} 属性总长`);
    });
  })
);

step('b) toBytes() 与原始字节逐字节相等', () =>
  eachFixture((fixture) => {
    const raw = readBin(fixture.file);
    const pb = PropBin.parse(raw);
    const out = pb.toBytes();
    assert.equal(out.length, raw.length, '长度');
    assert.deepEqual(out, raw);
    // 再解析一次也必须稳定
    assert.deepEqual(PropBin.parse(out).toBytes(), raw);
  })
);

step('b2) replacePathHash 的计数与结果字节 == Python', () => {
  const expected = index.mutations.replace;
  const raw = readBin(expected.fixture);
  const pb = PropBin.parse(raw);
  assert.equal(pb.objectPath(0), expected.root);
  assert.equal(pb.replacePathHash(expected.root, expected.newHash), expected.changed);
  assert.equal(pb.findObject(expected.newHash), expected.findIndex);
  assert.equal(pb.replacePathHash(expected.root, expected.root), expected.sameAgain);
  const total = pb.toBytes();
  assert.equal(total.length, expected.totalBytes, '总长度');
  assert.equal(sha1(total), expected.totalSha1, '总字节');
  return `改变 ${expected.changed} 个 blob，findObject -> ${expected.findIndex}`;
});

step('b3) addDependency 的追加字节 == Python', () => {
  const expected = index.mutations.dependency;
  const pb = PropBin.parse(readBin(expected.fixture));
  assert.equal(pb.addDependency(expected.dep), expected.added);
  assert.equal(pb.addDependency(expected.dep), expected.addedAgain, '重复依赖必须返回 false');
  assert.equal(pb.dependencies.length, expected.dependencies);
  const total = pb.toBytes();
  assert.equal(total.length, expected.totalBytes);
  assert.equal(sha1(total), expected.totalSha1);
  return `+${
    expected.totalBytes - fs.statSync(path.join(FIXTURES_DIR, expected.fixture)).size
  } 字节`;
});

step('getString / setString：原值写回无损、加长 3 字节后的总字节 == Python', () => {
  const expected = index.stringProbe;
  const raw = readBin(expected.fixture);
  const pb = PropBin.parse(raw);
  const value = pb.getString(expected.objIndex, expected.nameHash);
  assert.equal(value.toString('hex'), expected.valueHex, 'getString');
  assert.equal(pb.toBytes().length, raw.length);

  pb.setString(expected.objIndex, expected.nameHash, value);
  assert.deepEqual(pb.toBytes(), raw, '写回原值必须逐字节不变');
  assert.equal(sha1(pb.toBytes()), expected.sameTotalSha1);

  const grown = Buffer.concat([value, Buffer.from('ABC')]);
  pb.setString(expected.objIndex, expected.nameHash, grown);
  assert.deepEqual(pb.getString(expected.objIndex, expected.nameHash), grown);
  const total = pb.toBytes();
  assert.equal(total.length, expected.grownTotalBytes, '加长后的总长度');
  assert.equal(sha1(total), expected.grownTotalSha1, '加长后的总字节');
  const reparsed = PropBin.parse(total);
  assert.equal(
    reparsed.getString(expected.objIndex, expected.nameHash).toString('hex'),
    expected.grownValueHex
  );
  return `${expected.fixture} object ${expected.objIndex}: ${value.length} -> ${grown.length} 字节`;
});

step('d) appendDummy / dummyEntryCost 与 Python 期望值一致（7 种长度）', () => {
  const baseRaw = readBin(index.dummy.base);
  const details = [];
  for (const expected of index.dummy.cases) {
    assert.equal(dummyEntryCost(expected.stringLen), expected.cost, `cost(${expected.stringLen})`);
    const pb = PropBin.parse(baseRaw);
    const before = pb.objectCount;
    pb.appendDummy(expected.stringLen, 0);
    assert.equal(pb.objectCount, before + 1);
    const blob = pb.objects.at(-1);
    assert.equal(sha1(blob), expected.blobSha1, `blob(${expected.stringLen}) sha1`);
    if (expected.blobHex !== null) {
      assert.equal(blob.toString('hex'), expected.blobHex, `blob(${expected.stringLen}) bytes`);
    }
    assert.equal(blob.readUInt32LE(0), expected.pathHash);
    assert.equal(pb.classes.at(-1), DUMMY_CLASS_HASH);
    assert.equal(blob.readUInt32LE(6), DUMMY_FIELD_HASH);
    assert.equal(blob[10], STRING_TYPE);
    assert.equal(blob.readUInt16LE(11), expected.stringLen);
    const total = pb.toBytes();
    assert.equal(total.length, expected.totalBytes, `total(${expected.stringLen}) 长度`);
    assert.equal(sha1(total), expected.totalSha1, `total(${expected.stringLen}) sha1`);
    PropBin.parse(total);
    details.push(`${expected.stringLen}:${expected.cost}`);
  }
  assert.equal(DUMMY_STRING_MAX, 65_500);
  return details.join(' ');
});

step('d1) appendDummyCount(3, 7) 的总字节 == Python', () => {
  const expected = index.mutations.dummyCount;
  const pb = PropBin.parse(readBin(expected.fixture));
  pb.appendDummyCount(expected.count, expected.stringLen);
  assert.equal(pb.objectCount, expected.objects);
  const total = pb.toBytes();
  assert.equal(total.length, expected.totalBytes);
  assert.equal(sha1(total), expected.totalSha1);
  return `+${expected.count * dummyEntryCost(expected.stringLen)} 字节`;
});

step('d2) fnv1a32 与 Python 期望值一致', () => {
  for (const expected of index.fnv1a32) {
    assert.equal(fnv1a32(expected.text), expected.hash, JSON.stringify(expected.text));
    assert.equal(
      fnv1a32(expected.text.toUpperCase()),
      expected.hash,
      `大写等价 ${JSON.stringify(expected.text)}`
    );
  }
  return `${index.fnv1a32.length} 条`;
});

step('d3) skinRootHashes / skinDependency 与 Python 期望值一致', () => {
  for (const expected of index.skinHashes) {
    const [root, resources] = skinRootHashes(expected.champion, expected.skin);
    assert.equal(root, expected.root, `${expected.champion}/${expected.skin} root`);
    assert.equal(resources, expected.resources, `${expected.champion}/${expected.skin} resources`);
    assert.equal(skinDependency(expected.champion, expected.skin), expected.dependency);
  }
  return `${index.skinHashes.length} 条`;
});

step('stripToSkinCore 的结果字节 / 类表 / 依赖 == Python', () => {
  const expected = index.mutations.strip;
  const pb = PropBin.parse(readBin(expected.fixture));
  assert.equal(pb.objectPath(0), expected.root);
  assert.equal(
    pb.stripToSkinCore('DATA/Characters/Ziggs/Skins/Skin24.bin', expected.root, expected.resolver),
    expected.ok
  );
  assert.equal(pb.objectCount, expected.objects, '保留的对象数');
  assert.deepEqual(pb.summary().classes, expected.classes, '类表');
  assert.deepEqual(pb.summary().dependencies, expected.dependencies, '依赖');
  assert.ok(pb.findObject(expected.root) >= 0, 'root 对象必须留下');
  const total = pb.toBytes();
  assert.equal(total.length, expected.totalBytes);
  assert.equal(sha1(total), expected.totalSha1);
  for (let i = 0; i < pb.objectCount; i++) {
    const classHash = pb.classes[i];
    const pathHash = pb.objectPath(i);
    assert.ok(
      classHash === 0x9b67e9f6 ||
        classHash === 0xef3a0f33 ||
        pathHash === expected.root ||
        pathHash === expected.resolver,
      `object ${i} 不该留下`
    );
  }
  assert.equal(new PropBin().stripToSkinCore('DATA/x.bin', 1, 2), false, '空 bin 返回 false');
  return `${expected.objects} 个对象`;
});

step('错误路径：都抛 PropError / 与 Python 的报错条件一致', () => {
  const fixture = index.fixtures.find((item) => item.summary.objects.length > 0);
  const raw = readBin(fixture.file);
  assert.throws(() => PropBin.parse(Buffer.from('NOPE')), PropError);

  const wrongVersion = Buffer.from(raw);
  wrongVersion.writeUInt32LE(2, 4);
  assert.throws(() => PropBin.parse(wrongVersion), PropError);

  assert.throws(() => PropBin.parse(Buffer.concat([raw, Buffer.from([0])])), PropError);
  assert.throws(() => PropBin.parse(raw.subarray(0, raw.length - 1)), PropError);
  assert.throws(() => PropBin.parse(Buffer.alloc(4)), PropError);

  const pb = PropBin.parse(raw);
  assert.throws(() => pb.findObject(0x01020304), PropError);
  assert.throws(() => pb.getString(0, 0x01020304), PropError);
  assert.throws(() => pb.setString(0, 0x01020304, Buffer.from('x')), PropError);
  assert.throws(() => pb.properties(9999), PropError);
  assert.throws(() => pb.objectPath(9999), PropError);
  assert.throws(() => pb.setString(0, 0x01020304, Buffer.alloc(STRING_MAX + 1)), PropError);
  assert.throws(() => pb.addDependency('x'.repeat(STRING_MAX + 1)), PropError);
  assert.throws(() => pb.appendDummy(DUMMY_STRING_MAX + 1), PropError);
  pb.appendDummy(7, 0);
  assert.throws(() => pb.appendDummy(7, 0), PropError);

  const broken = PropBin.parse(raw);
  broken.classes.pop();
  assert.throws(() => broken.toBytes(), PropError);
  return 'not a PROP / 版本 / 截断 / 尾随字节 / 缺属性 / 类对象数不匹配';
});

step('常量与默认值', () => {
  assert.equal(VERSION, 3);
  assert.equal(NAME_HASH, 0x2d78c328);
  assert.equal(STRING_MAX, 65535);
  assert.equal(DUMMY_STRING_MAX, 65500);
  assert.equal(DUMMY_CLASS_HASH, 0x45cd899f);
  assert.equal(DUMMY_FIELD_HASH, 0xecf1c6bc);
  assert.equal(dummyEntryCost(), 21 + 65500);
  assert.equal(hex32(0x7f9a0001), '0x7f9a0001');
});

step('边界：空容器 / 0 属性对象 / Uint8Array 视图', () => {
  // PROP v3 + 0 依赖 + 0 对象：Python 同样 parse -> to_bytes 逐字节相等
  const empty = Buffer.alloc(16);
  empty.write('PROP', 0, 'latin1');
  empty.writeUInt32LE(3, 4);
  empty.writeUInt32LE(0, 8);
  empty.writeUInt32LE(0, 12);
  const parsed = PropBin.parse(empty);
  assert.equal(parsed.objectCount, 0);
  assert.equal(parsed.dependencies.length, 0);
  assert.deepEqual(parsed.toBytes(), empty);

  // 只有 path hash + u16 属性数（0 个属性）的对象
  const blob = Buffer.alloc(6);
  blob.writeUInt32LE(0x11223344, 0);
  const one = new PropBin(3, [], [0x9b67e9f6], [blob]);
  assert.deepEqual(one.properties(0), []);
  assert.equal(one.properties(0).length, 0);
  assert.throws(() => one.getString(0, NAME_HASH), PropError);
  const roundTrip = PropBin.parse(one.toBytes());
  assert.equal(roundTrip.objectPath(0), 0x11223344);
  assert.deepEqual(roundTrip.properties(0), []);

  // 带 byteOffset 的 Uint8Array 视图也必须解析正确
  const fixture = index.fixtures[0];
  const raw = readBin(fixture.file);
  const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  assert.deepEqual(PropBin.parse(view).toBytes(), raw);

  // 按 byteOffset 切出来的视图（同一 ArrayBuffer 的中间段）
  const padded = Buffer.concat([Buffer.from([1, 2, 3]), raw]);
  const offsetView = new Uint8Array(padded.buffer, padded.byteOffset + 3, raw.length);
  assert.deepEqual(PropBin.parse(offsetView).toBytes(), raw);
  return '0 对象 PROP / 0 属性对象 / 偏移视图';
});

console.log(failures === 0 ? '\npropbin: 全部通过' : `\npropbin: ${failures} 组失败`);
process.exitCode = failures === 0 ? 0 : 1;

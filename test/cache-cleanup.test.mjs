/**
 * 缓存清理（cache-cleanup）单测：统计分组 / 删除。
 * 全程临时目录，不碰真实缓存根、不碰用户数据目录。
 * 运行：npm run cache:test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cacheRootDir, clearCache, inspectCache } from './.tmp/cacheCleanup.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cache-cleanup-test-'));

// ===== 1. 缓存根目录：LOL_SKIN_CACHE_DIR 可覆盖，默认 %TEMP%\lol-skin-cache =====
assert.ok(cacheRootDir().endsWith(path.join('lol-skin-cache')) || !!process.env.LOL_SKIN_CACHE_DIR);

// ===== 2. 统计：分组（子目录一组、根目录散文件一组）、文件数、体积 =====
{
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'sub1', 'sub2'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'empty-sub'));
  fs.writeFileSync(path.join(dir, 'sub1', 'a.txt'), 'x'.repeat(10));
  fs.writeFileSync(path.join(dir, 'sub1', 'sub2', 'b.txt'), 'y'.repeat(20));
  fs.writeFileSync(path.join(dir, 'loose.txt'), 'z'.repeat(5));
  const info = await inspectCache(dir);
  assert.equal(info.dir, dir);
  assert.equal(info.exists, true);
  assert.equal(info.files, 3);
  assert.equal(info.bytes, 35);
  const sub1 = info.sections.find((s) => s.name === 'sub1');
  const empty = info.sections.find((s) => s.name === 'empty-sub');
  const loose = info.sections.find((s) => s.name === '(根目录散文件)');
  assert.ok(sub1 && empty && loose, `分组应含子目录与散文件组：${JSON.stringify(info.sections)}`);
  assert.equal(sub1.files, 2); // 递归统计（sub1/sub2/b.txt 也算 sub1 的）
  assert.equal(sub1.bytes, 30);
  assert.equal(empty.files, 0);
  assert.equal(loose.files, 1);
  assert.equal(loose.bytes, 5);
}

// ===== 3. 目录不存在：exists=false、不计文件 =====
{
  const info = await inspectCache(path.join(tmpDir(), 'no-such-dir'));
  assert.equal(info.exists, false);
  assert.equal(info.files, 0);
  assert.deepEqual(info.sections, []);
}

// ===== 4. 删除：内容清掉、根目录本身留着（代码写缓存时会 mkdir） =====
{
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'recommend'));
  fs.writeFileSync(path.join(dir, 'recommend', 'champion.json'), '{}');
  fs.writeFileSync(path.join(dir, 'index.txt'), '12345');
  const before = await inspectCache(dir);
  assert.equal(before.files, 2);
  const cleared = await clearCache(dir);
  assert.equal(cleared.ok, true);
  assert.equal(cleared.removed, true);
  assert.equal(cleared.files, 2); // 报的是删掉前的量
  assert.equal(cleared.bytes, before.bytes);
  assert.ok(fs.existsSync(dir), '根目录本身应留着');
  assert.deepEqual(fs.readdirSync(dir), [], '根目录内容应清空');
  const after = await inspectCache(dir);
  assert.equal(after.exists, true);
  assert.equal(after.files, 0);
}

// ===== 5. 目录不存在时删除：成功但 removed=false（不假装删了东西） =====
{
  const cleared = await clearCache(path.join(tmpDir(), 'no-such-dir'));
  assert.equal(cleared.ok, true);
  assert.equal(cleared.removed, false);
  assert.equal(cleared.files, 0);
}

console.log('cache-cleanup: 5 组场景全部通过');
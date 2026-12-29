/**
 * 推荐数据层单测（纯 Node，不依赖 electron）。
 * 运行：npm run recommend:test
 *
 * 覆盖：评级映射、KIWI 队列识别、Blitz 响应解析（真实抓取的夹具）、
 * 本地缓存（读写/损坏/过期）、数据源合并策略（auto 回退、强制源、失败兜底）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GRADE_ORDER, gradeSortValue, isKiwiQueue, tierToGrade } from './.tmp/recommend/grades.mjs';
import {
  championCachePath,
  isFresh,
  readCachedChampion,
  writeCachedChampion
} from './.tmp/recommend/store.mjs';
import {
  BLITZ_OBJECTS_BASE,
  DEFAULT_MAX_AGE_MS,
  fetchBlitzChampionTiers,
  loadChampionTiers
} from './.tmp/recommend/sources.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(here, 'fixtures', 'recommend', 'blitz-champion-3.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf-8'));
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'recommend-test-'));

// ===== 1. 评级映射（tier 1-5 → S/A/B/C/D，与 Blitz 的 tier 图标一致） =====
assert.equal(tierToGrade(1), 'S');
assert.equal(tierToGrade(2), 'A');
assert.equal(tierToGrade(3), 'B');
assert.equal(tierToGrade(4), 'C');
assert.equal(tierToGrade(5), 'D');
assert.equal(tierToGrade(0), null);
assert.equal(tierToGrade(6), null);
assert.equal(tierToGrade(NaN), null);
assert.equal(GRADE_ORDER.join(''), 'SABCD');
assert.ok(gradeSortValue('S') < gradeSortValue('A'));
assert.ok(gradeSortValue(null) > gradeSortValue('D'));

// ===== 2. KIWI 队列识别 =====
assert.ok(isKiwiQueue(2400));
assert.ok(isKiwiQueue(3270));
assert.ok(isKiwiQueue('2400')); // 容忍字符串
assert.ok(!isKiwiQueue(450));
assert.ok(!isKiwiQueue(420));
assert.ok(!isKiwiQueue(920));
assert.ok(!isKiwiQueue(null));
assert.ok(!isKiwiQueue(undefined));

// ===== 3. Blitz 响应解析（真实夹具：英雄 3 = 加里奥，patch 16.24） =====
const okFetch = async () => ({ ok: true, status: 200, json: async () => fixture });
const recommend = await fetchBlitzChampionTiers(3, { fetchImpl: okFetch });
assert.ok(recommend);
assert.equal(recommend.championId, 3);
assert.equal(recommend.source, 'blitz');
assert.equal(recommend.patch, '16.24');
assert.equal(recommend.dt, '2026-12-28');
assert.equal(recommend.championTier, 1);
assert.equal(recommend.fromCache, false);
// 海克斯：夹具里 1156 tier=3、1353 tier=1
assert.equal(recommend.augments[1156].tier, 3);
assert.equal(recommend.augments[1156].grade, 'B');
assert.equal(recommend.augments[1353].tier, 1);
assert.equal(recommend.augments[1353].grade, 'S');
assert.ok(Object.keys(recommend.augments).length > 100);
// 装备：夹具里 3143 tier=1
assert.equal(recommend.items[3143].tier, 1);
assert.equal(recommend.items[3143].grade, 'S');
// 命运武器：[{item_id: 3084, rank: 1}, {item_id: 6665, rank: 2}]
assert.equal(recommend.weapons.length, 2);
assert.equal(recommend.weapons[0].itemId, 3084);
assert.equal(recommend.weapons[0].rank, 1);
assert.equal(recommend.weapons[1].itemId, 6665);
assert.equal(recommend.weapons[1].rank, 2);

// 空数据 → null
const emptyFetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) });
assert.equal(await fetchBlitzChampionTiers(999, { fetchImpl: emptyFetch }), null);

// HTTP 错误 → 抛错（让上层走缓存兜底）
const errFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
await assert.rejects(() => fetchBlitzChampionTiers(3, { fetchImpl: errFetch }));

// 非法条目跳过：tier 不是数字
const weirdFetch = async () => ({
  ok: true,
  status: 200,
  json: async () => ({
    data: [{ patch: 'x', dt: 'y', data: { augments: { '1': { tier: 'abc' }, '2': { tier: 2 } } } }]
  })
});
const weird = await fetchBlitzChampionTiers(3, { fetchImpl: weirdFetch });
assert.deepEqual(Object.keys(weird.augments), ['2']);

// ===== 4. 本地缓存 =====
const cacheDir = tmpDir();
await writeCachedChampion(cacheDir, 3, recommend);
const cached = await readCachedChampion(cacheDir, 3);
assert.ok(cached);
assert.equal(cached.payload.source, 'blitz');
assert.equal(cached.payload.augments[1353].grade, 'S');
// 不存在的英雄 → null
assert.equal(await readCachedChampion(cacheDir, 12345), null);
// 损坏文件 → null（不抛）
fs.writeFileSync(championCachePath(cacheDir, 7), '{broken json');
assert.equal(await readCachedChampion(cacheDir, 7), null);
// 过期判定
const now = Date.now();
assert.ok(isFresh({ cachedAt: now }, now, DEFAULT_MAX_AGE_MS));
assert.ok(!isFresh({ cachedAt: now - DEFAULT_MAX_AGE_MS - 1 }, now, DEFAULT_MAX_AGE_MS));

// ===== 5. 数据源合并策略 =====
// auto：官方当前无数据 → 走 Blitz；首次抓网并写缓存，二次命中新鲜缓存不再抓网
let calls = 0;
const countingFetch = async (url) => {
  calls++;
  assert.ok(url.startsWith(BLITZ_OBJECTS_BASE));
  return { ok: true, status: 200, json: async () => fixture };
};
const dirAuto = tmpDir();
const first = await loadChampionTiers(3, 'auto', { fetchImpl: countingFetch, cacheDir: dirAuto });
assert.equal(calls, 1);
assert.equal(first.fromCache, false);
assert.equal(first.source, 'blitz');
const second = await loadChampionTiers(3, 'auto', { fetchImpl: countingFetch, cacheDir: dirAuto });
assert.equal(calls, 1); // 缓存新鲜，没再发请求
assert.equal(second.fromCache, true);
assert.equal(second.source, 'blitz');

// 强制 official：当前官方无评级数据 → null，且不碰 Blitz
const dirOfficial = tmpDir();
assert.equal(
  await loadChampionTiers(3, 'official', { fetchImpl: countingFetch, cacheDir: dirOfficial }),
  null
);
assert.equal(calls, 1);

// 强制 blitz：绕过缓存目录里的旧数据直接抓
const dirBlitz = tmpDir();
const blitzForced = await loadChampionTiers(3, 'blitz', { fetchImpl: countingFetch, cacheDir: dirBlitz });
assert.equal(calls, 2);
assert.equal(blitzForced.fromCache, false);

// Blitz 抓取失败 → 回退过期缓存
const dirStale = tmpDir();
await writeCachedChampion(dirStale, 3, recommend);
const cacheFile = championCachePath(dirStale, 3);
const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
raw.cachedAt = now - 24 * 60 * 60 * 1000; // 改成过期
fs.writeFileSync(cacheFile, JSON.stringify(raw));
const failingFetch = async () => {
  throw new Error('network down');
};
const stale = await loadChampionTiers(3, 'blitz', {
  fetchImpl: failingFetch,
  cacheDir: dirStale,
  maxAgeMs: 60 * 1000
});
assert.ok(stale);
assert.equal(stale.fromCache, true);
assert.equal(stale.augments[1353].grade, 'S');

// 无缓存 + 抓取失败 → 抛错
await assert.rejects(() =>
  loadChampionTiers(8, 'blitz', { fetchImpl: failingFetch, cacheDir: tmpDir() })
);

// ===== 6. Blitz flatbuffers 消息（往返一致，线格式与 Blitz 相同） =====
const {
  generateOverlaySettings,
  generateJson,
  parseArenaAugmentsSettings,
  parseJson
} = await import('./.tmp/recommend/blitz-fb.mjs');

const jsonPayload = { 泰坦的坚决: { tier: 1, pick_rate: 0 } };
const jsonBuf = generateJson('1004', jsonPayload);
assert.ok(jsonBuf instanceof Uint8Array);
const parsedJson = parseJson(jsonBuf);
assert.ok(parsedJson.identifier && parsedJson.identifier.startsWith('1004'), `identifier: ${parsedJson.identifier}`);
assert.equal(parsedJson.text, JSON.stringify(jsonPayload));
// null/undefined → null（Blitz 同样跳过发送）；空对象仍生成（Blitz 对空表也发）
assert.equal(generateJson('1004', null), null);
assert.ok(generateJson('1004', {}) instanceof Uint8Array);

const settingsBuf = generateOverlaySettings('1001', true);
const parsedSettings = parseArenaAugmentsSettings(settingsBuf);
assert.ok(parsedSettings.identifier && parsedSettings.identifier.startsWith('1001'), `identifier: ${parsedSettings.identifier}`);
assert.equal(parsedSettings.enabled, true);
assert.equal(parseArenaAugmentsSettings(generateOverlaySettings('1001', false)).enabled, false);
// 完整 Configs：间接表必须全部在（缺表会让 DLL 当「默认开」初始化并退出覆盖层）
assert.equal(parsedSettings.wardTablePresent, true);
assert.equal(parsedSettings.healthTablePresent, true);
// 标量与 Blitz 实发一致：uiScale 显式写 1.0（schema 默认 0，写 0 或缺字段会让徽章缩成零尺寸），分辨率为实际窗口尺寸
assert.equal(parsedSettings.uiScale, 1);
const withRes = parseArenaAugmentsSettings(generateOverlaySettings('1001', true, { width: 1920, height: 1080 }));
assert.equal(withRes.gameResolutionX, 1920);
assert.equal(withRes.gameResolutionY, 1080);
// 没拿到分辨率时字段被跳过（value==defaultValue），DLL 回退 schema 默认 0
assert.equal(parseArenaAugmentsSettings(generateOverlaySettings('1001', true)).gameResolutionX, null);

// ===== 7. KIWI payload 构造（真实夹具：英雄 3 评级 × 真实静态海克斯表） =====
const { buildKiwiAugmentsPayload, iconBaseName } = await import('./.tmp/recommend/blitz-payload.mjs');
const staticFixture = JSON.parse(
  fs.readFileSync(path.join(here, 'fixtures', 'recommend', 'static-augments-sample.json'), 'utf-8')
);
const champEntry = Array.isArray(fixture.data) ? fixture.data[0] : fixture;
const champAugments = champEntry.data.augments; // { '1001': { tier: 1 }, ... }
const built = buildKiwiAugmentsPayload(champAugments, staticFixture);
// 1001（泰坦的坚决）：图标基础名 / iconLargeHash / 中文名 三个键同时写，值都是 { tier, pick_rate: 0 }
assert.deepEqual(built['iamthejuggernaut_large'], { tier: champAugments['1001'].tier, pick_rate: 0 });
assert.deepEqual(built['bfd2af9c6987224b'], { tier: champAugments['1001'].tier, pick_rate: 0 });
assert.deepEqual(built['泰坦的坚决'], { tier: champAugments['1001'].tier, pick_rate: 0 });
// 凡是有静态数据、tier 有限的条目都按哈希键写入
let keyedCount = 0;
for (const id of Object.keys(champAugments)) {
  const stat = staticFixture[id];
  const tier = Number(champAugments[id]?.tier);
  if (!stat?.iconLarge || !Number.isFinite(tier)) {
    continue;
  }
  keyedCount++;
  assert.deepEqual(built[stat.iconLargeHash], { tier, pick_rate: 0 });
}
assert.ok(keyedCount >= 3, `keyedCount: ${keyedCount}`);
// 没有静态数据 → 跳过；tier 非法 → 跳过
assert.deepEqual(buildKiwiAugmentsPayload({ 9999: { tier: 1 } }, {}), {});
assert.deepEqual(buildKiwiAugmentsPayload({ 1001: { tier: 'abc' } }, staticFixture), {});
// 图标基础名提取（Blitz 的正则）
assert.equal(iconBaseName('iamthejuggernaut_large.png'), 'iamthejuggernaut_large');
assert.equal(iconBaseName('Icon_Stat_x.dds'), 'x');
assert.equal(iconBaseName('no_extension'), null);

// ===== 8. offsets 版本表与文件选择 =====
const { OFFSETS_BASE_URL, fetchOffsetsForVersion, pickOffsetsEntry } = await import(
  './.tmp/recommend/blitz-offsets.mjs'
);
// china 表优先（国服客户端）；china 没有则回退 global；都没有 → null
assert.equal(
  pickOffsetsEntry(
    { china: { '16.24.1.1': { file: 'china_1.json' } }, global: { '16.24.1.1': { file: 'global_1.json' } } },
    '16.24.1.1'
  ).server,
  'china'
);
assert.equal(
  pickOffsetsEntry(
    { china: {}, global: { '16.24.846.9498': { file: 'global_16_24_846_9498.json' } } },
    '16.24.846.9498'
  )?.entry?.file,
  'global_16_24_846_9498.json'
);
assert.equal(pickOffsetsEntry({ global: {} }, '99.0.0.0'), null);
assert.equal(pickOffsetsEntry(null, '16.24'), null);

// 抓取流程：版本表 + offsets 文件（注入 fetch）
const offsetsFixture = { abc123: 456 };
let offsetsCalls = 0;
const offsetsFetch = async (url) => {
  offsetsCalls++;
  if (url.endsWith('version.json')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        global: { '16.24.846.9498': { file: 'global_16_24_846_9498.json', last_modified: 1 } }
      })
    };
  }
  assert.equal(url, OFFSETS_BASE_URL + 'global_16_24_846_9498.json');
  return { ok: true, status: 200, json: async () => offsetsFixture };
};
const offsetsDir = tmpDir();
const offsets = await fetchOffsetsForVersion('16.24.846.9498', { fetchImpl: offsetsFetch, cacheDir: offsetsDir });
assert.deepEqual(offsets, offsetsFixture);
assert.equal(offsetsCalls, 2); // 版本表 1 次 + offsets 文件 1 次
// 二次调用：版本表命中缓存，只重抓 offsets 文件（每局注入前都要重发）
const offsets2 = await fetchOffsetsForVersion('16.24.846.9498', { fetchImpl: offsetsFetch, cacheDir: offsetsDir });
assert.deepEqual(offsets2, offsetsFixture);
assert.equal(offsetsCalls, 3);
// 版本不在表里 → null（上层回退自己的覆盖层）
assert.equal(await fetchOffsetsForVersion('99.0.0.0', { fetchImpl: offsetsFetch, cacheDir: tmpDir() }), null);
// 抓取失败 → 回退已缓存的 offsets（版本不可变，缓存长期有效）
const staleOffsetsDir = tmpDir();
fs.mkdirSync(staleOffsetsDir, { recursive: true });
fs.writeFileSync(
  path.join(staleOffsetsDir, 'version.json'),
  JSON.stringify({
    cachedAt: Date.now(),
    payload: { global: { '16.24.846.9498': { file: 'f.json', last_modified: 1 } } }
  })
);
fs.writeFileSync(
  path.join(staleOffsetsDir, 'offsets-16.24.846.9498.json'),
  JSON.stringify({ cachedAt: Date.now() - 30 * 24 * 60 * 60 * 1000, payload: offsetsFixture })
);
const staleOffsets = await fetchOffsetsForVersion('16.24.846.9498', {
  fetchImpl: async () => {
    throw new Error('network down');
  },
  cacheDir: staleOffsetsDir
});
assert.deepEqual(staleOffsets, offsetsFixture);

// ===== 9. 静态海克斯数据（语言回退 + 缓存兜底） =====
const {
  FALLBACK_LOCALE,
  STATIC_AUGMENTS_BASE,
  fetchStaticAugments,
  staticAugmentsUrl
} = await import('./.tmp/recommend/blitz-static-augments.mjs');
assert.equal(staticAugmentsUrl('16.24', 'zh_CN'), `${STATIC_AUGMENTS_BASE}/16.24/augments_zh_cn`);
// 客户端语言文件 404 → 回退 en_us
const staticCalls = [];
const staticDir = tmpDir();
const staticFetch = async (url) => {
  staticCalls.push(url);
  if (url.endsWith('augments_ja_jp')) {
    return { ok: false, status: 404, json: async () => ({}) };
  }
  return { ok: true, status: 200, json: async () => staticFixture };
};
const staticData = await fetchStaticAugments('16.24', 'ja_jp', { fetchImpl: staticFetch, cacheDir: staticDir });
assert.deepEqual(staticData, staticFixture);
assert.equal(staticCalls.length, 2);
assert.ok(staticCalls[0].endsWith('augments_ja_jp'));
assert.ok(staticCalls[1].endsWith(`augments_${FALLBACK_LOCALE}`));
// 缓存命中：全部抓网失败时仍能从缓存拿到（en_us 已缓存）
const staticDataCached = await fetchStaticAugments('16.24', 'ja_jp', {
  fetchImpl: async () => {
    throw new Error('network down');
  },
  cacheDir: staticDir
});
assert.deepEqual(staticDataCached, staticFixture);
// 无缓存 + 全部失败 → null
assert.equal(
  await fetchStaticAugments('16.24', 'zh_CN', {
    fetchImpl: async () => {
      throw new Error('network down');
    },
    cacheDir: tmpDir()
  }),
  null
);

console.log('recommend:test 全部通过');

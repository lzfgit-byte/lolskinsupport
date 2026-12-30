/**
 * 推荐数据层单测（纯 Node，不依赖 electron）。
 * 运行：npm run recommend:test
 *
 * 覆盖：评级映射、KIWI 队列识别、Blitz 响应解析（真实抓取的夹具）、
 * 官方源 kevxo JSON 解析（meta + 英雄数据，真实抓取的夹具）、本地缓存（读写/损坏/过期）、
 * 数据源合并策略（auto 回退、强制源、失败兜底）。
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
  kevxoChampionCachePath,
  readCachedKevxoChampion,
  writeCachedChampion,
  writeCachedKevxoChampion
} from './.tmp/recommend/store.mjs';
import {
  BLITZ_OBJECTS_BASE,
  DEFAULT_MAX_AGE_MS,
  fetchBlitzChampionTiers,
  fetchKevxoChampionTiers,
  loadChampionTiers
} from './.tmp/recommend/sources.mjs';
import {
  buildAramView,
  fetchChampionBuilds,
  loadChampionBuilds,
  normalizePlaystyleTag,
  parseChampionBuildsJson,
  parseChampionBuildsVariantsJson
} from './.tmp/recommend/builds.mjs';
import {
  ITEM_FILE_PREFIX,
  RUNE_PAGE_PREFIX,
  buildLoadoutPatch,
  buildPlaystyleItemSets,
  buildRunePageIds,
  buildRunePages,
  buildTierItemSets,
  isManagedRunePageName,
  loadChampionKeys,
  loadRunesTable,
  normalizeChampionKey,
  parseChampionKeysJson,
  parseRunesTableJson,
  pickLoadoutPage,
  resolveRecommendedConfigDir,
  writeRecommendedItemSets
} from './.tmp/recommend/game-import.mjs';
import { KEVXO_BASE, parseKevxoChampionJson } from './.tmp/recommend/kevxo.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(here, 'fixtures', 'recommend', 'blitz-champion-3.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf-8'));
const kevxoMeta = JSON.parse(
  fs.readFileSync(path.join(here, 'fixtures', 'recommend', 'kevxo-meta.json'), 'utf-8')
);
const kevxoChampionJson = JSON.parse(
  fs.readFileSync(path.join(here, 'fixtures', 'recommend', 'kevxo-champion-4.json'), 'utf-8')
);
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
// auto：官方源（kevxo）404 → 回退 Blitz；Blitz 首次抓网并写缓存，二次命中新鲜缓存不再抓网
let calls = 0;
const countingFetch = async (url) => {
  calls++;
  if (url.startsWith(KEVXO_BASE)) {
    return { ok: false, status: 404, json: async () => ({}) };
  }
  assert.ok(url.startsWith(BLITZ_OBJECTS_BASE));
  return { ok: true, status: 200, json: async () => fixture };
};
const dirAuto = tmpDir();
const first = await loadChampionTiers(3, 'auto', { fetchImpl: countingFetch, cacheDir: dirAuto });
assert.equal(calls, 2); // 官方源 404 + Blitz 抓取
assert.equal(first.fromCache, false);
assert.equal(first.source, 'blitz');
const second = await loadChampionTiers(3, 'auto', { fetchImpl: countingFetch, cacheDir: dirAuto });
assert.equal(calls, 3); // 官方源又试了一次（404、无缓存），Blitz 命中缓存
assert.equal(second.fromCache, true);
assert.equal(second.source, 'blitz');

// 强制 official + 官方源 404 → null，且不碰 Blitz
const dirOfficial = tmpDir();
const before404 = calls;
assert.equal(
  await loadChampionTiers(3, 'official', { fetchImpl: countingFetch, cacheDir: dirOfficial }),
  null
);
assert.equal(calls - before404, 1); // 只抓了官方源

// 强制 official：官方源有数据 → 直接用并写独立缓存；二次命中缓存不再抓网
let officialCalls = 0;
const kevxoOkFetch = async (url) => {
  officialCalls++;
  if (url.includes('/data/meta.json')) {
    return { ok: true, status: 200, json: async () => kevxoMeta };
  }
  return { ok: true, status: 200, json: async () => kevxoChampionJson };
};
const dirOfficialKevxo = tmpDir();
const official = await loadChampionTiers(3, 'official', {
  fetchImpl: kevxoOkFetch,
  cacheDir: dirOfficialKevxo
});
assert.equal(officialCalls, 2); // meta + 英雄数据，两次请求
assert.equal(official.source, 'official');
assert.equal(official.fromCache, false);
assert.equal(official.patch, '16.24'); // assetVersion，与静态海克斯表目录名一致
assert.equal(official.dt, '2026-12-28'); // meta.statsDate
const officialCached = await loadChampionTiers(3, 'official', {
  fetchImpl: kevxoOkFetch,
  cacheDir: dirOfficialKevxo
});
assert.equal(officialCalls, 2); // 缓存新鲜，没再发请求
assert.equal(officialCached.fromCache, true);
assert.equal(officialCached.source, 'official');

// auto：官方源有数据时直接用，不碰 Blitz
const dirAutoKevxo = tmpDir();
const fromAutoKevxo = await loadChampionTiers(3, 'auto', {
  fetchImpl: kevxoOkFetch,
  cacheDir: dirAutoKevxo
});
assert.equal(fromAutoKevxo.source, 'official');
assert.equal(fromAutoKevxo.fromCache, false);

// 强制 blitz：不读官方源的缓存，直接抓 Blitz
const dirBlitz = tmpDir();
const beforeBlitz = calls;
const blitzForced = await loadChampionTiers(3, 'blitz', { fetchImpl: countingFetch, cacheDir: dirBlitz });
assert.equal(calls - beforeBlitz, 1); // 只抓了 Blitz（没碰官方源）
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

// ===== 6. 官方源（kevxo）JSON 解析与缓存 =====
// meta 夹具：版本指针 + 统计日期 + 游戏补丁号（与静态海克斯表目录名一致）
assert.ok(typeof kevxoMeta.version === 'string' && kevxoMeta.version.startsWith('tx-'));
assert.match(kevxoMeta.statsDate, /^\d{4}-\d{2}-\d{2}$/);
assert.equal(kevxoMeta.assetVersion, '16.24');
// 英雄数据夹具：英雄 4（崔斯特）—— 131 条：S 29 / A 36 / B 32 / C 34
const kevxoAugments = parseKevxoChampionJson(kevxoChampionJson);
assert.ok(kevxoAugments);
assert.equal(Object.keys(kevxoAugments).length, 131);
// 评级字母 → tier 映射（S=1…D=5，与 Blitz 一致）
assert.equal(kevxoAugments[2062].tier, 1); // 回响施放 S
assert.equal(kevxoAugments[2062].grade, 'S');
assert.equal(kevxoAugments[3075].tier, 1); // 反冲 S
assert.equal(kevxoAugments[1133].tier, 2); // 魔法飞弹 A
assert.equal(kevxoAugments[2087].tier, 3); // 大法师 B
assert.equal(kevxoAugments[1225].tier, 4); // 双刀流 C
// 非法条目跳过；重复 id 保留第一条；没有可识别条目 → null（让上层回退 Blitz）
const miniKevxo = parseKevxoChampionJson({
  augments: [
    { id: 999, stats: { grade: 'D' } },
    { id: 999, stats: { grade: 'S' } }, // 重复 id：保留第一条 D
    { id: 'x', stats: { grade: 'S' } },
    { id: 998, stats: { grade: 'Z' } },
    { id: 997 }
  ]
});
assert.equal(miniKevxo[999].tier, 5);
assert.equal(miniKevxo[999].grade, 'D');
assert.equal(Object.keys(miniKevxo).length, 1);
assert.equal(parseKevxoChampionJson({}), null);
assert.equal(parseKevxoChampionJson({ augments: [] }), null);
// fetch：meta HTTP 错误 → 抛错；英雄数据 HTTP 错误 → 抛错；正常 → ChampionRecommend
const kevxo404Fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
await assert.rejects(() => fetchKevxoChampionTiers(4, { fetchImpl: kevxo404Fetch }));
const kevxoChamp404Fetch = async (url) =>
  url.includes('/data/meta.json')
    ? { ok: true, status: 200, json: async () => kevxoMeta }
    : { ok: false, status: 404, json: async () => ({}) };
await assert.rejects(() => fetchKevxoChampionTiers(4, { fetchImpl: kevxoChamp404Fetch }));
const kevxoEmptyFetch = async (url) =>
  url.includes('/data/meta.json')
    ? { ok: true, status: 200, json: async () => kevxoMeta }
    : { ok: true, status: 200, json: async () => ({ augments: [] }) };
assert.equal(await fetchKevxoChampionTiers(4, { fetchImpl: kevxoEmptyFetch }), null);
const kevxoRecommend = await fetchKevxoChampionTiers(4, { fetchImpl: kevxoOkFetch });
assert.equal(kevxoRecommend.source, 'official');
assert.equal(kevxoRecommend.championId, 4);
assert.equal(kevxoRecommend.patch, '16.24'); // assetVersion，与静态表目录名一致
assert.equal(kevxoRecommend.dt, '2026-12-28'); // meta.statsDate
assert.equal(kevxoRecommend.augments[2062].grade, 'S');
assert.deepEqual(kevxoRecommend.items, {}); // 装备没有按 itemID 的评级表；DLL 的 KIWI 分支不用装备
assert.deepEqual(kevxoRecommend.weapons, []);
// 缓存：写独立文件 kevxo-champion-<id>.json，不碰 Blitz 的缓存文件
const kevxoDir = tmpDir();
await writeCachedKevxoChampion(kevxoDir, 4, kevxoRecommend);
const kevxoCached = await readCachedKevxoChampion(kevxoDir, 4);
assert.equal(kevxoCached.payload.source, 'official');
assert.equal(fs.existsSync(championCachePath(kevxoDir, 4)), false);
// 损坏文件 → null（不抛）
fs.writeFileSync(kevxoChampionCachePath(kevxoDir, 5), '{broken json');
assert.equal(await readCachedKevxoChampion(kevxoDir, 5), null);
// 官方源抓取失败 → 回退过期的官方缓存（不抛）
const dirKevxoStale = tmpDir();
await writeCachedKevxoChampion(dirKevxoStale, 4, kevxoRecommend);
const kevxoStaleFile = kevxoChampionCachePath(dirKevxoStale, 4);
const rawKevxo = JSON.parse(fs.readFileSync(kevxoStaleFile, 'utf-8'));
rawKevxo.cachedAt = now - 24 * 60 * 60 * 1000; // 改成过期
fs.writeFileSync(kevxoStaleFile, JSON.stringify(rawKevxo));
const kevxoStale = await loadChampionTiers(4, 'official', {
  fetchImpl: kevxo404Fetch,
  cacheDir: dirKevxoStale,
  maxAgeMs: 60 * 1000
});
assert.ok(kevxoStale);
assert.equal(kevxoStale.fromCache, true);
assert.equal(kevxoStale.augments[2062].grade, 'S');

// ===== 7. Blitz flatbuffers 消息（往返一致，线格式与 Blitz 相同） =====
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

// ===== 8. KIWI payload 构造（真实夹具：英雄 3 评级 × 真实静态海克斯表） =====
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

// ===== 9. offsets 版本表与文件选择 =====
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

// ===== 10. 静态海克斯数据（语言回退 + 缓存兜底） =====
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

// ===== 10. 出装/符文推荐（builds）=====
const buildsFixture = JSON.parse(
  fs.readFileSync(path.join(here, 'fixtures', 'recommend', 'blitz-champion-builds-3.json'), 'utf-8')
);
{
  // 解析：多行取 games 最多的行；各块都有上限/去重
  const view = parseChampionBuildsJson(buildsFixture, 3);
  assert.ok(view);
  assert.equal(view.mode, 'sr');
  assert.equal(view.patch, '16.24');
  assert.ok(view.core.length >= 1 && view.core.length <= 3);
  assert.ok(
    view.core[0].itemIds.length >= 1 && view.core[0].itemIds.every((n) => Number.isFinite(n) && n > 0)
  );
  assert.ok(view.starting.length <= 2);
  assert.ok(view.situational.length <= 8);
  const seen = new Set(view.situational.map((s) => s.itemId));
  assert.equal(seen.size, view.situational.length, '情境装应去重');
  assert.ok(view.spells.length >= 1 && view.spells.length <= 2);
  assert.ok(view.runes.length >= 8, '符文列表保留全量候选（导入页要按槽位挑）');
  assert.ok(view.runes.every((r) => Number.isFinite(r.runeId) && Number.isFinite(r.treeId)));
  assert.equal(view.keystone?.runeId, 8230, '基石取数组里场次最高的候选');
  assert.equal(view.keystone?.treeId, 8200);
  assert.ok(view.shards.length <= 3);
  assert.ok(Array.isArray(view.skillOrder) && view.skillOrder.length > 0);
  assert.ok(view.skillOrder.every((n) => n >= 1 && n <= 4), '加点只该有 1-4（Q/W/E/R）');

  // 抓取：URL 带峡谷单双排队列名；没有数据时返回 null
  let seenUrl = '';
  const fetched = await fetchChampionBuilds(3, {
    fetchImpl: async (url) => {
      seenUrl = url;
      return { ok: true, status: 200, json: async () => buildsFixture };
    }
  });
  assert.ok(fetched);
  assert.ok(seenUrl.includes('queue_id=RANKED_SOLO_5X5'), `URL 应带队列名：${seenUrl}`);
  assert.equal(
    await fetchChampionBuilds(3, {
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })
    }),
    null
  );
}
{
  // 缓存：首次抓取写缓存；命中新鲜缓存不请求；抓取失败回退过期缓存
  const dir = tmpDir();
  const okFetch = async () => ({ ok: true, status: 200, json: async () => buildsFixture });
  const first = await loadChampionBuilds(3, { fetchImpl: okFetch, cacheDir: dir });
  assert.ok(first && first.fromCache === false);
  const second = await loadChampionBuilds(3, {
    fetchImpl: async () => {
      throw new Error('net down');
    },
    cacheDir: dir
  });
  assert.ok(second && second.fromCache === true, '抓取失败应回退缓存');
  const stale = await loadChampionBuilds(3, {
    fetchImpl: async () => {
      throw new Error('net down');
    },
    cacheDir: dir,
    now: () => Date.now() + DEFAULT_MAX_AGE_MS + 60_000
  });
  assert.ok(stale && stale.fromCache === true, '过期缓存也应兜底');
}
{
  // ARAM 视图：装备分级转数组、tier 升序、命运武器照抄
  const rec = await fetchBlitzChampionTiers(3, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => fixture })
  });
  const view = buildAramView(rec);
  assert.equal(view.mode, 'aram');
  assert.ok(view.items.length > 0);
  for (let i = 1; i < view.items.length; i++) {
    assert.ok(view.items[i - 1].tier <= view.items[i].tier, 'items 应 tier 升序');
  }
  assert.equal(view.weapons.length, rec.weapons.length);
  assert.deepEqual(view.core, []);
}

console.log('recommend:test builds 段全部通过');

// ===== 11. 出装/符文自动导入游戏（game-import）=====
const runesTableFixture = JSON.parse(
  fs.readFileSync(path.join(here, 'fixtures', 'recommend', 'blitz-runes-16.24.json'), 'utf-8')
);
{
  // 静态符文表：5 棵树 × 4 槽位，槽位 0 是基石行
  const table = parseRunesTableJson(runesTableFixture);
  assert.ok(table);
  assert.deepEqual(table.byRune['8230'], { tree: 8200, slot: 0 });
  assert.deepEqual(table.byRune['8226'], { tree: 8200, slot: 1 });
  assert.deepEqual(table.byRune['8473'], { tree: 8400, slot: 2 });
  assert.ok(Object.keys(table.byRune).length > 50);

  // 盖伦页：基石 8230 + 小符文 8226/8210/8237 + 次树 8400（场次最多）8401/8473 + 碎片 5008/5008/5011
  const view = parseChampionBuildsJson(buildsFixture, 3);
  assert.ok(view);
  const page = buildRunePageIds(view, table);
  assert.ok(page);
  assert.equal(page.primaryTreeId, 8200);
  assert.equal(page.subTreeId, 8400);
  assert.deepEqual(page.perkIds, [8230, 8226, 8210, 8237, 8401, 8473, 5008, 5008, 5011]);
  assert.equal(page.fullPage.length, 11);
  assert.equal(page.fullPage[0], 8200);
  assert.equal(page.fullPage[5], 8400);
  // 静态表不在场时信任数据的 index（本夹具校验没滤掉任何首选，结果一致）
  assert.deepEqual(buildRunePageIds(view, null)?.perkIds, page.perkIds);
  // 页面不完整 → null（不往客户端写半套）
  assert.equal(buildRunePageIds({ ...view, keystone: null }, table), null);
  assert.equal(buildRunePageIds({ ...view, shards: view.shards.slice(0, 2) }, table), null);
  assert.equal(buildRunePageIds({ ...view, runes: view.runes.filter((r) => r.treeId !== 8200) }, table), null);
}
{
  // buildRunePages：多套去重 + 页名「英雄(主树/次树)」（中文树名、不带 LSS 前缀）+ 同名加序号
  const table = parseRunesTableJson(runesTableFixture);
  const view = parseChampionBuildsJson(buildsFixture, 3); // 盖伦：主 8200 巫师 / 次 8400 坚决
  assert.ok(view && table);

  // 相同 view 去重成一页；页名用中文树名
  const pages = buildRunePages([view, view], '盖伦', table);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].name, '盖伦(巫师/坚决)');
  assert.deepEqual(pages[0].perkIds, [8230, 8226, 8210, 8237, 8401, 8473, 5008, 5008, 5011]);

  // 不同符文组合（改碎片）→ 两页；同树名冲突 → 第二页追加序号
  const view2 = { ...view, shards: view.shards.map((s, i) => ({ ...s, shardId: 5000 + i })) };
  const pages2 = buildRunePages([view, view2], '盖伦', table);
  assert.equal(pages2.length, 2);
  assert.equal(pages2[0].name, '盖伦(巫师/坚决)');
  assert.equal(pages2[1].name, '盖伦(巫师/坚决) 2');
  assert.notDeepEqual(pages2[0].perkIds, pages2[1].perkIds);

  // isManagedRunePageName：旧 LSS/Blitz 前缀 + 新格式「英雄(树/树)」算工具页；手动页名不算
  assert.ok(isManagedRunePageName('LSS: 盖伦'));
  assert.ok(isManagedRunePageName('Blitz: 圣枪游侠 ADC'));
  assert.ok(isManagedRunePageName('盖伦(巫师/坚决)'));
  assert.ok(!isManagedRunePageName('我的符文页'));
  assert.ok(!isManagedRunePageName('盖伦(巫师/乱写)'));
  assert.ok(!isManagedRunePageName('盖伦'));
}
{
  // 符文页选择：空 → 第 1 页；被占 → 下一个空页；优先复用自己的 LSS 页；全满 → null
  assert.deepEqual(pickLoadoutPage({}), { pageNumber: 1, order: '1' });
  assert.deepEqual(
    pickLoadoutPage({ MASTERY_PAGE_1_MASTERY_1: {}, MASTERY_PAGE_2_MASTERY_1: {} }),
    { pageNumber: 3, order: '3' }
  );
  assert.deepEqual(
    pickLoadoutPage({ MASTERY_PAGE_1_NAME: { data: { name: '自定义页', order: '1' } } }),
    { pageNumber: 2, order: '2' },
    '有名字的页也算占用'
  );
  assert.deepEqual(
    pickLoadoutPage({
      MASTERY_PAGE_1_MASTERY_1: {},
      MASTERY_PAGE_2_NAME: { data: { name: `${RUNE_PAGE_PREFIX} 盖伦`, order: '7' } },
      MASTERY_PAGE_3_NAME: { data: { name: `${RUNE_PAGE_PREFIX} 安妮`, order: '2' } }
    }),
    { pageNumber: 3, order: '2' },
    '应复用 order 最小的 LSS 页'
  );
  const full = {};
  for (let i = 1; i <= 20; i += 1) full[`MASTERY_PAGE_${i}_MASTERY_1`] = {};
  assert.equal(pickLoadoutPage(full), null);
}
{
  // PATCH 体：激活目标页、清掉该页旧槽位、写入新符文、不碰其它页
  const old = {
    MASTERY_PAGE_1_NAME: { data: { name: `${RUNE_PAGE_PREFIX} 旧`, order: '1' } },
    MASTERY_PAGE_1_MASTERY_1: { itemId: 999 },
    MASTERY_PAGE_1_MASTERY_2: { itemId: 998 },
    ACTIVE_MASTERY_PAGE: { itemId: 5 }
  };
  const next = buildLoadoutPatch(
    old,
    { pageNumber: 1, order: '1' },
    [8230, 8226, 8210, 8237, 8401, 8473, 5008, 5008, 5011],
    `${RUNE_PAGE_PREFIX} 盖伦`
  ).loadout;
  assert.equal(next.ACTIVE_MASTERY_PAGE.itemId, 1);
  assert.equal(next.MASTERY_PAGE_1_NAME.data.name, `${RUNE_PAGE_PREFIX} 盖伦`);
  assert.equal(next.MASTERY_PAGE_1_MASTERY_1.itemId, 8230);
  assert.equal(next.MASTERY_PAGE_1_MASTERY_2.itemId, 8226);
  assert.equal(next.MASTERY_PAGE_1_MASTERY_9.itemId, 5011);
  assert.equal(next.MASTERY_PAGE_1_MASTERY_10, undefined);
}
{
  // 物品组：每个打法一个组（Blitz 的做法：build_id 打法标签各写一组、下拉里并列可切换）
  const variants = parseChampionBuildsVariantsJson(buildsFixture, 3);
  assert.ok(variants && variants.length === 3, '盖伦夹具是 3 个打法行');
  // 按场次降序：AP(243994) > Tank(220022) > AP Bruiser(46160)；标签里的逗号已换成空格
  assert.deepEqual(variants.map((v) => v.tag), ['AP', 'Tank', 'AP Bruiser']);
  // 标点归一化：任何非字母数字（含中文）的串都换成单个空格
  assert.equal(normalizePlaystyleTag('AD, Crit, Lethality'), 'AD Crit Lethality');
  assert.equal(normalizePlaystyleTag('AP／Bruiser·坦克'), 'AP Bruiser 坦克');
  assert.equal(normalizePlaystyleTag('  Tank  '), 'Tank');
  const sets = buildPlaystyleItemSets(variants, 'Galio', '盖伦');
  assert.equal(sets.length, 3);
  assert.deepEqual(
    sets.map((s) => s.title),
    ['AP 盖伦', 'Tank 盖伦', 'AP Bruiser 盖伦']
  );
  // 第一组（场次最多）sortrank 最高、做默认组；之后严格递减
  assert.equal(sets[0].sortrank, 1000000000);
  assert.ok(sets[0].sortrank > sets[1].sortrank && sets[1].sortrank > sets[2].sortrank);
  for (const set of sets) {
    assert.equal(set.championKey, 'Galio');
    assert.equal(set.priority, true);
    const blockTypes = set.blocks.map((b) => b.type);
    assert.ok(blockTypes.includes('核心出装顺序'), '每个打法组都有核心出装顺序块');
    for (const block of set.blocks) {
      assert.ok(block.items.length > 0);
      for (const item of block.items) {
        assert.equal(typeof item.id, 'string');
        assert.match(item.id, /^\d+$/);
        assert.equal(item.count, 1);
      }
    }
  }
  // KIWI 主路径：450 的 build 行 + 命运之武器装备（武器来自评级表、各打法共用）
  const kiwiSets = buildPlaystyleItemSets(variants, 'Galio', '盖伦', [
    { itemId: 6621, rank: 2 },
    { itemId: 4646, rank: 1 }
  ]);
  assert.equal(kiwiSets.length, 3);
  assert.equal(kiwiSets[0].title, 'AP 盖伦');
  assert.equal(kiwiSets[0].blocks[kiwiSets[0].blocks.length - 1].type, '命运之武器装备');
  assert.deepEqual(
    kiwiSets[0].blocks[kiwiSets[0].blocks.length - 1].items.map((i) => Number(i.id)),
    [4646, 6621],
    '命运武器按 rank 升序'
  );
  // KIWI 回退：450 没有行时按评级分块（S/A/B）+ 命运之武器装备
  const view = parseChampionBuildsJson(buildsFixture, 3);
  const tierView = {
    ...view,
    mode: 'aram',
    items: [
      { itemId: 3070, tier: 1, grade: 'S' },
      { itemId: 3089, tier: 2, grade: 'A' },
      { itemId: 4645, tier: 3, grade: 'B' },
      { itemId: 1054, tier: 4, grade: 'D' }
    ],
    weapons: [
      { itemId: 6621, rank: 2 },
      { itemId: 4646, rank: 1 }
    ]
  };
  const tierSets = buildTierItemSets(tierView, 'Galio', '盖伦');
  assert.equal(tierSets.length, 1);
  assert.deepEqual(
    tierSets[0].blocks.map((b) => b.type),
    ['S级装备', 'A级装备', 'B级装备', '命运之武器装备'],
    'S/A/B 各自成块；tier 4（D）不导入'
  );
  assert.deepEqual(tierSets[0].blocks[0].items.map((i) => Number(i.id)), [3070]);
  assert.deepEqual(tierSets[0].blocks[1].items.map((i) => Number(i.id)), [3089]);
  assert.deepEqual(tierSets[0].blocks[2].items.map((i) => Number(i.id)), [4645]);
  assert.deepEqual(tierSets[0].blocks[3].items.map((i) => Number(i.id)), [4646, 6621], '命运武器按 rank 升序');
}
{
  // championKey：DataDragon 解析 + alias 兜底（Wukong 特例 → MonkeyKing）
  assert.equal(normalizeChampionKey('Wukong'), 'MonkeyKing');
  assert.equal(normalizeChampionKey("Kai'Sa"), 'Kaisa');
  assert.equal(normalizeChampionKey('Jarvan IV'), 'JarvanIV');
  assert.equal(parseChampionKeysJson({ data: { Galio: { key: '3' }, MonkeyKing: { key: '62' } } })['3'], 'Galio');
  assert.equal(parseChampionKeysJson({ data: { Galio: { key: '3' } } })['62'], undefined);
  assert.equal(parseChampionKeysJson({ data: {} }), null);
}
{
  // 写文件：先清掉全部工具写的旧物品组（!!! 前缀，含 !!!blitz-），无前缀文件保留；
  // Config 目录按 GAME_PATH 推导
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lss-import-'));
  const root = path.join(tmp, 'League of Legends');
  const gamePath = path.join(root, 'Game');
  fs.mkdirSync(path.join(root, 'Config', 'Global', 'Recommended'), { recursive: true });
  fs.mkdirSync(gamePath, { recursive: true });
  fs.writeFileSync(path.join(root, 'Config', 'Global', 'Recommended', '!!!blitz-0.json'), '{}');
  fs.writeFileSync(path.join(root, 'Config', 'Global', 'Recommended', `${ITEM_FILE_PREFIX}9.json`), '{}');
  fs.writeFileSync(path.join(root, 'Config', 'Global', 'Recommended', 'client-own.json'), '{}');
  const configDir = resolveRecommendedConfigDir(gamePath);
  assert.equal(configDir, path.join(root, 'Config'));
  const oneSet = {
    title: 't',
    championKey: 'Galio',
    map: 'any',
    mode: 'any',
    type: 'custom',
    priority: true,
    sortrank: 1,
    blocks: []
  };
  assert.equal(writeRecommendedItemSets([oneSet], configDir), 1);
  const names = fs.readdirSync(path.join(configDir, 'Global', 'Recommended')).sort();
  assert.deepEqual(
    names,
    [`${ITEM_FILE_PREFIX}0.json`, 'client-own.json'],
    '旧 !!!blitz- 与 !!!lss- 都清掉，无前缀文件保留'
  );
  assert.equal(writeRecommendedItemSets([oneSet, { ...oneSet, title: 't2' }], configDir), 2);
  const names2 = fs.readdirSync(path.join(configDir, 'Global', 'Recommended')).sort();
  assert.deepEqual(names2, [`${ITEM_FILE_PREFIX}0.json`, `${ITEM_FILE_PREFIX}1.json`, 'client-own.json']);
  // Config 目录不存在但客户端根目录（有 LeagueClient.exe）存在 → 推导到根目录的 Config
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lss-import2-'));
  fs.mkdirSync(path.join(tmp2, 'Game'), { recursive: true });
  fs.writeFileSync(path.join(tmp2, 'LeagueClient.exe'), '');
  assert.equal(resolveRecommendedConfigDir(path.join(tmp2, 'Game')), path.join(tmp2, 'Config'));
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmp2, { recursive: true, force: true });
}
{
  // 静态表/英雄 key 缓存：首次抓取写缓存、命中缓存不重拉、抓取失败回退旧版本缓存
  const dir = tmpDir();
  let fetchCount = 0;
  const fakeFetch = async (url) => {
    fetchCount += 1;
    const text = String(url);
    if (text.endsWith('versions.json')) return { ok: true, status: 200, json: async () => ['16.24.1'] };
    if (text.includes('runes.json')) return { ok: true, status: 200, json: async () => runesTableFixture };
    if (text.includes('champion.json')) {
      return { ok: true, status: 200, json: async () => ({ data: { Galio: { key: '3' } } }) };
    }
    return { ok: false, status: 404 };
  };
  const table = await loadRunesTable('16.24', { fetchImpl: fakeFetch, cacheDir: dir });
  assert.ok(table);
  assert.equal(fetchCount, 2, '首次应拉 versions + runes 两个请求');
  const cached = await loadRunesTable('16.24', { fetchImpl: fakeFetch, cacheDir: dir });
  assert.equal(fetchCount, 3, '符文表应命中缓存不重拉');
  assert.deepEqual(cached.byRune['8230'], { tree: 8200, slot: 0 });
  const keys = await loadChampionKeys('16.24', { fetchImpl: fakeFetch, cacheDir: dir });
  assert.deepEqual(keys, { '3': 'Galio' });
  // 抓取全失败 → 回退到缓存里的旧版本（16.25 没缓存，回退 16.24.1）
  const stale = await loadRunesTable('16.25', {
    fetchImpl: async () => {
      throw new Error('net down');
    },
    cacheDir: dir
  });
  assert.ok(stale, '抓取失败应回退旧版本缓存');
  assert.deepEqual(stale.byRune['8230'], { tree: 8200, slot: 0 });
}

console.log('recommend:test game-import 段全部通过');

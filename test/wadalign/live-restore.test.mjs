/**
 * 对局中还原监视器（live-restore）测试。
 *
 * 对应 Bullet #100（6ead3be）的时机语义：补丁写入后盯着游戏进程；游戏报告数据
 * 加载完成几秒后把原始字节还回去；等不到报告就走兜底；游戏在载入期退出则保留补丁
 * 等它再次启动（2026-12-30 修，旧版立刻还 → 崩溃重连后那一局没皮肤）。
 * 2026-12-29 加：还原失败不再放弃——局内按 RESTORE_RETRY_MS 重试、游戏退出后
 * 也重试到成功（实测踩过：失败一次就 break，补丁留到下次启动才还）。
 * 全程假时钟（sleep 只推进时钟并跑场景钩子），不碰游戏目录、不碰用户数据目录。
 */
import assert from 'node:assert/strict';
import path from 'node:path';

const ROOT = 'D:/projects/lolskinsupport';
const TMP = path.join(ROOT, 'test', '.tmp', 'wadalign');
const load = (name) => import(`file:///${path.join(TMP, name).replace(/\\/g, '/')}`);

const {
  LiveRestoreWatcher,
  GAME_PROCESS_POLL_MS,
  LIVE_DATA_POLL_MS,
  RESTORE_DELAY_MS,
  FALLBACK_RESTORE_MS,
  RESTORE_RETRY_MS,
  PROBE_TIMEOUT_MS,
} = await load('live-restore.mjs');

assert.ok(GAME_PROCESS_POLL_MS > 0 && LIVE_DATA_POLL_MS > 0);
assert.ok(RESTORE_DELAY_MS > 0 && FALLBACK_RESTORE_MS > RESTORE_DELAY_MS);
assert.ok(RESTORE_RETRY_MS > 0 && PROBE_TIMEOUT_MS > 0);

/** 假时钟 harness：sleep 推进时钟并执行场景钩子；restore 记录调用次数与时刻 */
function harness(opts = {}) {
  let clock = 0;
  let sleeps = 0;
  const state = {
    gameRunning: !!opts.gameRunning,
    entered: !!opts.entered,
    restoreCalls: 0,
    /** 每次 restore 调用的假时钟时刻（看重试间隔用） */
    restoreClocks: [],
    restoreResult: opts.restoreResult ?? true,
    logs: [],
    enteredAt: null,
    clockAtRestore: null,
    onSleep: opts.onSleep ?? null,
  };
  const deps = {
    isGameRunning: async () => state.gameRunning,
    hasEnteredGame: opts.noProbe ? undefined : async () => state.entered,
    restore: async () => {
      state.restoreCalls += 1;
      state.restoreClocks.push(clock);
      state.clockAtRestore = clock;
      return state.restoreResult;
    },
    log: (message) => state.logs.push(message),
    sleep: async (ms) => {
      clock += ms;
      sleeps += 1;
      if (state.onSleep) await state.onSleep({ sleeps, clock, state });
    },
    now: () => clock,
  };
  return { state, deps, getClock: () => clock, getSleeps: () => sleeps };
}

const settleTurns = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

let passed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (error) {
    console.error(`  not ok - ${name}`);
    throw error;
  }
};

// 1. 完整路径：游戏启动 → 报告数据加载 → 几秒后还原
{
  const h = harness();
  const watcher = new LiveRestoreWatcher(h.deps);
  h.state.onSleep = ({ sleeps, state, clock }) => {
    if (sleeps === 3) state.gameRunning = true;
    if (sleeps === 8) {
      state.entered = true;
      state.enteredAt = clock;
    }
  };
  watcher.arm();
  await watcher.whenSettled();
  check('游戏报告数据加载后还原（完整路径）', () => {
    assert.equal(h.state.restoreCalls, 1);
    assert.ok(watcher.isRestored());
    assert.ok(!watcher.isPending());
    assert.ok(h.state.enteredAt !== null, '场景里应已报告数据加载');
    assert.ok(
      h.state.clockAtRestore - h.state.enteredAt >= RESTORE_DELAY_MS,
      `还原应在报告后至少 ${RESTORE_DELAY_MS} ms（实际 ${h.state.clockAtRestore - h.state.enteredAt} ms）`
    );
    assert.ok(h.state.logs.some((m) => m.includes('游戏进程已启动')));
    assert.ok(h.state.logs.some((m) => m.includes('游戏已报告数据加载完成')));
    assert.ok(h.state.logs.some((m) => m.includes('all_restored=true')));
  });
}

// 2. 兜底：游戏一直在跑但始终不报告 → 到兜底时限还原
{
  const h = harness({ gameRunning: true });
  const watcher = new LiveRestoreWatcher(h.deps);
  watcher.arm();
  await watcher.whenSettled();
  check('等不到数据加载报告时走兜底还原', () => {
    assert.equal(h.state.restoreCalls, 1);
    assert.ok(watcher.isRestored());
    assert.ok(h.getClock() >= FALLBACK_RESTORE_MS, `兜底应在 ${FALLBACK_RESTORE_MS} ms 后（实际 ${h.getClock()}）`);
    assert.ok(h.state.logs.some((m) => m.includes('兜底')));
    assert.ok(!h.state.logs.some((m) => m.includes('游戏已报告数据加载完成')));
  });
}

// 3. 没有探针（LCU 没连上）：只靠兜底计时
{
  const h = harness({ gameRunning: true, noProbe: true });
  const watcher = new LiveRestoreWatcher(h.deps);
  watcher.arm();
  await watcher.whenSettled();
  check('没有 LCU 探针时兜底还原仍然发生', () => {
    assert.equal(h.state.restoreCalls, 1);
    assert.ok(watcher.isRestored());
    assert.ok(h.getClock() >= FALLBACK_RESTORE_MS);
  });
}

// 4. 游戏载入期退出（崩溃/重连会重新拉起）：保留补丁，重启并报告数据加载后再还原
{
  const h = harness({ gameRunning: true });
  const watcher = new LiveRestoreWatcher(h.deps);
  let relaunched = false;
  h.state.onSleep = ({ sleeps, state }) => {
    if (sleeps === 3) state.gameRunning = false;
    if (sleeps === 6 && !relaunched) {
      state.gameRunning = true;
      relaunched = true;
    }
    if (sleeps === 9) {
      state.entered = true;
      state.enteredAt = h.getClock();
    }
  };
  watcher.arm();
  await watcher.whenSettled();
  check('载入期退出保留补丁，重启后还原', () => {
    assert.equal(h.state.restoreCalls, 1);
    assert.ok(watcher.isRestored());
    assert.ok(h.getClock() < FALLBACK_RESTORE_MS, '不应等满兜底时限');
    assert.ok(h.state.logs.some((m) => m.includes('游戏在载入期退出')));
    assert.ok(h.state.logs.some((m) => m.includes('游戏进程已启动')));
    assert.ok(h.state.clockAtRestore - h.state.enteredAt >= RESTORE_DELAY_MS);
  });
}

// 4b. 载入期退出且游戏一直没重启：补丁保留（不还原），停止/取消时兜底
{
  const h = harness({ gameRunning: true });
  const watcher = new LiveRestoreWatcher(h.deps);
  h.state.onSleep = ({ sleeps }) => {
    if (sleeps === 3) h.state.gameRunning = false;
    if (sleeps === 60) watcher.cancel();
  };
  watcher.arm();
  await watcher.whenSettled();
  check('载入期退出未重启时补丁保留（不还原）', () => {
    assert.equal(h.state.restoreCalls, 0);
    assert.ok(!watcher.isRestored());
    assert.ok(h.state.logs.some((m) => m.includes('游戏在载入期退出')));
    assert.ok(!h.state.logs.some((m) => m.includes('all_restored=true')));
  });
}

// 5. cancel()：取消后不再还原（换皮肤/停止注入/退出时调用）
{
  const h = harness({ gameRunning: true });
  const watcher = new LiveRestoreWatcher(h.deps);
  h.state.onSleep = () => watcher.cancel();
  watcher.arm();
  await watcher.whenSettled();
  check('cancel 后不再还原', () => {
    assert.equal(h.state.restoreCalls, 0);
    assert.ok(!watcher.isPending());
    assert.ok(!watcher.isRestored());
  });
}

// 6. 取消后重新 arm（换皮肤）：旧任务作废，只有新任务还原一次
{
  const h = harness();
  const watcher = new LiveRestoreWatcher(h.deps);
  let settled2 = null;
  let rearmed = false;
  h.state.onSleep = ({ sleeps, state, clock }) => {
    if (sleeps === 2 && !rearmed) {
      watcher.cancel();
      watcher.arm();
      settled2 = watcher.whenSettled();
      rearmed = true;
    }
    if (sleeps === 5) state.gameRunning = true;
    if (sleeps === 9) {
      state.entered = true;
      state.enteredAt = clock;
    }
  };
  watcher.arm();
  await settleTurns();
  assert.ok(rearmed && settled2, '钩子里应已完成取消+重新 arm');
  await settled2;
  check('取消后重新 arm 只还原一次（旧任务不抢跑）', () => {
    assert.equal(h.state.restoreCalls, 1);
    assert.ok(watcher.isRestored());
    assert.ok(h.state.clockAtRestore - h.state.enteredAt >= RESTORE_DELAY_MS);
  });
}

// 7. 还原失败（游戏占着文件）：不放弃——局内按重试间隔再来，直到成功
{
  const h = harness({ gameRunning: true, restoreResult: false });
  const watcher = new LiveRestoreWatcher(h.deps);
  // 重试几轮后文件释放、还原成功
  h.state.onSleep = ({ sleeps }) => {
    if (sleeps === 200) h.state.restoreResult = true;
  };
  watcher.arm();
  await watcher.whenSettled();
  check('还原失败时按重试间隔重试到成功', () => {
    assert.ok(h.state.restoreClocks.length >= 2, `至少重试过一次（实际 ${h.state.restoreClocks.length} 次）`);
    assert.ok(watcher.isRestored());
    for (let i = 1; i < h.state.restoreClocks.length; i++) {
      assert.ok(
        h.state.restoreClocks[i] - h.state.restoreClocks[i - 1] >= RESTORE_RETRY_MS,
        `相邻两次重试至少隔 ${RESTORE_RETRY_MS} ms（实际 ${h.state.restoreClocks[i] - h.state.restoreClocks[i - 1]}）`
      );
    }
    assert.ok(h.state.logs.some((m) => m.includes('未完成')));
    assert.ok(h.state.logs.some((m) => m.includes('all_restored=true')));
  });
}

// 8. 还原抛异常：同样重试，不当成还原成功；取消后收尾
{
  const h = harness({ gameRunning: true });
  const watcher = new LiveRestoreWatcher({
    ...h.deps,
    restore: async () => {
      h.state.restoreCalls += 1;
      h.state.restoreClocks.push(h.getClock());
      throw new Error('WadLocked');
    },
  });
  h.state.onSleep = ({ sleeps }) => {
    if (sleeps === 200) watcher.cancel();
  };
  watcher.arm();
  await watcher.whenSettled();
  check('还原抛异常时重试且不算成功', () => {
    assert.ok(h.state.restoreClocks.length >= 2, `至少重试过一次（实际 ${h.state.restoreClocks.length} 次）`);
    assert.ok(!watcher.isRestored());
    assert.ok(h.state.logs.some((m) => m.includes('出错')));
  });
}

// 9. 探针卡死（LCU 请求不返回）：超时当「没进入」并弃用探针，兜底照走
{
  const h = harness({ gameRunning: true });
  const watcher = new LiveRestoreWatcher({
    ...h.deps,
    hasEnteredGame: () => new Promise(() => {}), // 永远不返回
  });
  watcher.arm();
  await watcher.whenSettled();
  check('探针卡死时兜底还原仍然发生', () => {
    assert.equal(h.state.restoreCalls, 1);
    assert.ok(watcher.isRestored());
    assert.ok(h.getClock() >= FALLBACK_RESTORE_MS, `兜底应在 ${FALLBACK_RESTORE_MS} ms 后（实际 ${h.getClock()}）`);
    assert.ok(h.state.logs.some((m) => m.includes('探针卡死')));
  });
}

console.log(`live-restore: ${passed} 组场景全部通过`);

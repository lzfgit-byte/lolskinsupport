/**
 * wadalign「对局中还原」：游戏把皮肤读进内存后，立刻把原始字节还回去。
 *
 * 对应 Bullet #100（2026-12-19，提交 6ead3be「Release: in-match WAD restore,
 * functional on-disk provider」）：
 *  - `crates/bullet-app/src/trigger/live_restore.rs`（LiveRestoreTracker：游戏进入
 *    对局阶段即武装，到点触发还原任务）；
 *  - `crates/bullet-inject/src/provider/on_disk/restore.rs`（make_settle_hook：
 *    等游戏的加载标记，几秒后把原始文件还回去；等不到就走兜底）。
 *
 * 背景：2026-12-16 的 Vanguard 更新会对磁盘上的游戏文件做完整性扫描，整局都带着
 * 补丁的 WAD 会被判「your game files are corrupted, Riot Vanguard integrity
 * violation」（游戏退出码 0x1B6E，直接被踢出对局；Rose 1.6.x 因为仍然「等游戏退出
 * 再还原」而没修，见其 issue #644）。Bullet 的修法：游戏报告数据加载完成后几秒就
 * 还原原始字节——皮肤已经读进内存，磁盘文件几秒内回到原样，对局剩余时间的扫描
 * 看到的都是游戏自己的文件。
 *
 * 本模块是纯 Node（不 import electron），依赖全部可注入，方便单测：
 *  - `isGameRunning`：游戏本体进程是否在跑（对应 Bullet 的 game_is_running）；
 *  - `hasEnteredGame`：游戏是否已报告数据加载完成（对应 Bullet 的
 *    live_game::has_entered_game——allPlayers 非空且 gameTime>0 或出现 GameStart
 *    事件；由 LCU live client data 提供，缺省时只靠兜底计时）；
 *  - `restore`：把原始字节还回去（PatchStore.restore），返回是否全部还原。
 */

/** 游戏进程检测轮询间隔（Bullet 的 GAME_PROCESS_POLL 是 100 ms；这里用 tasklist
 *  查进程，2 s 足够，避免频繁起进程） */
export const GAME_PROCESS_POLL_MS = 2000;

/** 对局中轮询「游戏是否已报告数据加载」的间隔（Bullet 进入前 1 s / 进入后 5 s） */
export const LIVE_DATA_POLL_MS = 2000;

/** 游戏报告数据加载后再等几秒才还原（Bullet：「a few seconds after it」）——
 *  加载屏刚结束时游戏可能还在做收尾读取，留一点余量 */
export const RESTORE_DELAY_MS = 5000;

/** 兜底：游戏进程出现后这么久还没等到「数据加载完成」报告，就直接还原
 *  （LCU 没连上、live client data 一直不答等场景；对应 Bullet 的「or on the
 *  fallback」）。取 3 分钟：正常对局加载远快于此，比它长不会误伤慢机器。 */
export const FALLBACK_RESTORE_MS = 180_000;

export interface LiveRestoreDeps {
  /** 游戏本体（League of Legends.exe）是否在跑 */
  isGameRunning: () => Promise<boolean>;
  /** 游戏是否已报告数据加载完成；没提供时只靠兜底计时还原 */
  hasEnteredGame?: () => Promise<boolean>;
  /** 把原始字节还回去；返回是否全部还原（PatchStore.restore 的语义） */
  restore: () => Promise<boolean>;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * 对局中还原的监视器。`arm()` 之后开始盯游戏进程；游戏报告数据加载完成几秒后
 * 调 `restore()` 把原始字节还回去。重复 `arm()` 安全（旧任务作废）。
 */
export class LiveRestoreWatcher {
  private readonly deps: LiveRestoreDeps;
  /** 每次 arm() 加一；旧任务醒来后发现自己不是当前代就退出（不会两个循环并跑） */
  private generation = 0;
  private armed = false;
  private cancelled = false;
  private restored = false;
  private gameSeenAt: number | null = null;
  private settledResolve: (() => void) | null = null;
  private settled = new Promise<void>((resolve) => {
    this.settledResolve = resolve;
  });

  constructor(deps: LiveRestoreDeps) {
    this.deps = deps;
  }

  /** 武装：补丁已写进游戏 WAD、游戏还没起。开始盯着游戏进程。重复调用安全。 */
  arm(): void {
    this.generation += 1;
    const gen = this.generation;
    this.armed = true;
    this.cancelled = false;
    this.restored = false;
    this.gameSeenAt = null;
    this.settled = new Promise<void>((resolve) => {
      this.settledResolve = resolve;
    });
    void this.run(gen);
  }

  /** 取消监视（不还原；还原由调用方负责）。换皮肤 / 停止注入 / 退出时调。 */
  cancel(): void {
    this.armed = false;
    this.cancelled = true;
    this.resolveSettled();
  }

  /** 还原任务是否还挂着（已武装、未还原、未取消） */
  isPending(): boolean {
    return this.armed && !this.restored && !this.cancelled;
  }

  /** 是否已经对局中还原完成 */
  isRestored(): boolean {
    return this.restored;
  }

  /** 监视循环结束（还原完成 / 取消 / 还原失败）时 resolve；测试用 */
  whenSettled(): Promise<void> {
    return this.settled;
  }

  private resolveSettled(): void {
    const resolve = this.settledResolve;
    this.settledResolve = null;
    if (resolve) resolve();
  }

  private log(message: string): void {
    try {
      this.deps.log?.(message);
    } catch {
      // 日志失败不影响还原
    }
  }

  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? defaultSleep)(ms);
  }

  private now(): number {
    return (this.deps.now ?? (() => Date.now()))();
  }

  private async run(gen: number): Promise<void> {
    try {
      while (gen === this.generation && !this.cancelled && !this.restored) {
        if (!(await this.deps.isGameRunning())) {
          // 还没开局：继续等（选人/排队可能很久，补丁先带着）
          await this.sleep(GAME_PROCESS_POLL_MS);
          continue;
        }
        if (this.gameSeenAt === null) {
          this.gameSeenAt = this.now();
          this.log(
            '游戏进程已启动；等它报告数据加载完成，几秒后把原始游戏文件还回去（对局中还原）'
          );
        }
        const deadline = this.gameSeenAt + FALLBACK_RESTORE_MS;
        let reached = false;
        while (gen === this.generation && !this.cancelled && !this.restored) {
          if (!(await this.deps.isGameRunning())) {
            // 游戏没报告数据加载就退出了（加载页崩溃/直接关掉）：现在还原正合适
            this.log('游戏已退出且未报告数据加载；现在把原始文件还回去');
            reached = true;
            break;
          }
          if (this.deps.hasEnteredGame && (await this.deps.hasEnteredGame())) {
            this.log('游戏已报告数据加载完成；几秒后把原始文件还回去');
            await this.sleep(RESTORE_DELAY_MS);
            reached = true;
            break;
          }
          if (this.now() >= deadline) {
            this.log('兜底：等不到数据加载报告，现在把原始文件还回去');
            reached = true;
            break;
          }
          await this.sleep(LIVE_DATA_POLL_MS);
        }
        if (!reached) continue; // 被取消或换代
        await this.finish();
        // 还原没完成（游戏占着文件等）：记录还在，停止注入/下次启动时会重试，
        // 这里不再空转重试
        if (!this.restored) break;
      }
    } finally {
      // 只有当前代的任务才结算当前的 settled（旧任务别动新 promise）
      if (gen === this.generation) this.resolveSettled();
    }
  }

  private async finish(): Promise<void> {
    try {
      const ok = await this.deps.restore();
      if (ok) {
        this.restored = true;
        this.log('对局中还原完成：游戏文件已回到原始字节（all_restored=true）');
      } else {
        // 游戏还占着文件：记录还在，停止注入/下次启动时会再试（PatchStore 语义）
        this.log('对局中还原未完成；记录保留，停止注入或下次启动时会重试');
      }
    } catch (error) {
      this.log(`对局中还原出错：${(error as Error)?.message ?? String(error)}；记录保留，稍后重试`);
    }
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
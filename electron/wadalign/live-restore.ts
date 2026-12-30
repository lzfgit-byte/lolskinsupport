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
 * 2026-12-30 修：游戏在载入期退出（没报告数据加载）时保留补丁、等游戏再次启动——
 * 崩溃重连会几秒后重新拉起游戏，旧逻辑立刻还原 → 重连后那一局没皮肤；而且客户端
 * 重启窗口里重写文件会触发安装校验问题。一直不重启的话，由停止注入/退出/启动恢复兜底还原。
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

/** 一次还原没成功（游戏占着文件 / 抛异常）后的重试间隔：局内按这个节奏再试，
 *  游戏退出后没在跑时也按这个节奏再试——补丁绝不能留到「下次启动」才还
 *  （2026-12-29 实测踩过：局内还原失败一次就 break，玩家退出重连后客户端
 *  加载到带补丁的 WAD，Vanguard 报完整性违规、皮肤还在）。 */
export const RESTORE_RETRY_MS = 30_000;

/** 探针卡死上限：hasEnteredGame 超过这么久不返回就当本轮「没进入」，
 *  并把探针标记为坏掉（之后不再调），保证兜底计时继续走。 */
export const PROBE_TIMEOUT_MS = 10_000;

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
  /** 探针是否已卡死过一次（坏掉后不再调，避免每轮都等满超时） */
  private probeDead = false;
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

  /** 查询失败/抛异常时保守当「在跑」：宁可晚点还原，别在游戏占着文件时硬写 */
  private async safeIsGameRunning(): Promise<boolean> {
    try {
      return await this.deps.isGameRunning();
    } catch {
      return true;
    }
  }

  /** 探针抛异常当「没进入」；卡死超过 PROBE_TIMEOUT_MS 也当「没进入」且标记探针坏掉。
   *  超时定时器带引用（unref 的话别的挂起都没有时进程直接退出、超时不触发），
   *  探针先返回就 clearTimeout，不拖进程退出。 */
  private async safeHasEnteredGame(): Promise<boolean> {
    const probe = this.deps.hasEnteredGame;
    if (!probe || this.probeDead) {
      return false;
    }
    let timer: NodeJS.Timeout | null = null;
    const guard = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        this.probeDead = true;
        this.log('LCU 探针卡死超时；之后只靠兜底计时还原');
        resolve(false);
      }, PROBE_TIMEOUT_MS);
    });
    try {
      return await Promise.race([probe(), guard]);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private now(): number {
    return (this.deps.now ?? (() => Date.now()))();
  }

  private async run(gen: number): Promise<void> {
    try {
      /** 上一次还原失败后的下次重试时刻（Infinity = 还没失败过） */
      let retryAfter = Infinity;
      while (gen === this.generation && !this.cancelled && !this.restored) {
        if (!(await this.safeIsGameRunning())) {
          if (this.gameSeenAt !== null) {
            // 游戏见过且现在退出了：无论之前触发过没有都该还原了；没成功就按
            // 重试间隔再试（占用/杀软），别把补丁留到下次启动
            await this.finish();
            if (this.restored) {
              break;
            }
            await this.sleep(RESTORE_RETRY_MS);
            continue;
          }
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
          if (!(await this.safeIsGameRunning())) {
            // 载入期退出、没报告数据加载（崩溃/重连会几秒后重新拉起游戏）：皮肤还没被
            // 读进内存，现在还原会让下一次启动没皮肤（2026-12-30 实测：选人阶段游戏进程
            // 只活了 2 秒就还原，重连重启后整局没皮肤）。保留补丁回外层循环等下一次启动，
            // 游戏报告数据加载后照常还原；retryAfter 复位，防止旧的重试在下一轮载入期误触发。
            this.log('游戏在载入期退出且未报告数据加载；补丁保留，等待游戏再次启动');
            this.gameSeenAt = null;
            retryAfter = Infinity;
            break;
          }
          if (retryAfter !== Infinity) {
            // 已经失败过：只按重试间隔再来，不被 deadline/探针带着每轮空转
            if (this.now() < retryAfter) {
              await this.sleep(LIVE_DATA_POLL_MS);
              continue;
            }
            this.log('上一次还原未完成，按重试间隔再试一次（局内）');
            reached = true;
            break;
          }
          if (await this.safeHasEnteredGame()) {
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
        // 没完成：不再 break——回到外层循环，局内按 retryAfter 节奏重试、
        // 游戏退出后再试，直到成功或取消（停止注入/换皮肤/退出时 cancel）
        if (!this.restored) {
          retryAfter = this.now() + RESTORE_RETRY_MS;
        }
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
        // 游戏还占着文件：记录还在，按重试间隔继续试（外层循环），停止注入也会再试
        this.log('对局中还原未完成；记录保留，按重试间隔继续重试');
      }
    } catch (error) {
      this.log(`对局中还原出错：${(error as Error)?.message ?? String(error)}；记录保留，稍后重试`);
    }
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

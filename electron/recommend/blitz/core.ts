/**
 * Blitz 核心 native 模块加载 + DLL 注入 + IPC（对应 blitz-asar 的
 * native-utils.js / injection-manager.js / gameManager.js）。
 *
 * 流程与 Blitz 一致：
 *  1. 找 Blitz 安装目录（resources\binaries），createRequire 加载 blitz_core.node；
 *  2. CreateIpcProducer('blitz-to-game')，并每 2 秒发 1 字节心跳（HEARTBEAT_DISPATCH_INTERVAL）；
 *  3. CreateIpcConsumer('game-to-blitz')：DLL 注入成功连上后发 1 字节 ack（gameManager
 *     的 ack 检测：byteLength === 1 → 注入确认）；
 *  4. 起 safe_x64_injector.exe <pid> <dll> <foreground> <waitMode> <modules> 注入
 *     （injectSafe 的参数格式；waitModules = dxgi.dll,ws2_32.dll，模式 all）。
 *     注入器会等目标进程加载这两个模块（实测约 10 秒超时、退出码 258）——
 *     游戏刚起、渲染还没初始化时会失败，所以注入失败要重试；注入前还要等
 *     窗口「稳定可见 ≥2s + 可响应 ≥1s」（对应 gameManager waitUntilWindowIsReady），
 *     避免 DLL 过早钩 dxgi 拖慢游戏载入。
 *  5. SendIpc(通道, flatbuffer.buffer) 发 offsets/settings/augments。
 *
 * DLL 选型（Blitz 的 dllToInject）： classic = blitz-overlay.dll，16.24 之前用
 * blitz-overlay-old.dll；beta（blitz_league.dll）只在用户 opted-in 时用，不移植。
 *
 * 每一步都写诊断日志（见 debug.ts：%TEMP%\lol-skin-cache\recommend\blitz\debug.log），
 * 失败原因记在 lastFailure，覆盖层的状态行会显示出来。
 */
import { createRequire } from 'node:module';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { blitzDebugLog } from './debug';

/** 对局内进程（不是客户端 RClient） */
export const GAME_PROC_NAME = 'League of Legends.exe';
/** Blitz 主程序（它自己在跑时让它的覆盖层生效，我们不重复注入） */
export const BLITZ_PROC_NAME = 'Blitz.exe';

export const IPC_PRODUCER_GAME = 'blitz-to-game';
export const IPC_CONSUMER_GAME = 'game-to-blitz';
export const HEARTBEAT_INTERVAL_MS = 2000;
/** 注入器失败时的重试次数与间隔（游戏刚起时 dxgi/ws2_32 可能还没加载，注入器约 10s 超时退出 258） */
export const INJECT_ATTEMPTS = 3;
export const INJECT_RETRY_DELAY_MS = 5000;
/**
 * 等游戏进程出现的最长时间：英雄锁定发生在客户端选人阶段，这时 League of Legends.exe
 * 往往还没启动（全员锁定 + 确认后才拉起游戏进程）。2026-12-29 实测就是栽在这里：
 * 锁定时 findProcessId 返回 -1，直接判失败。轮询间隔 2 秒，对局结束自动中止。
 */
export const WAIT_GAME_PROCESS_MS = 5 * 60 * 1000;
export const PROCESS_POLL_INTERVAL_MS = 2000;
/** 游戏窗口标题（Blitz GAMES_WND_NAMES 的 LoL；国服客户端窗口标题就是这个） */
export const GAME_WND_NAME = 'League of Legends (TM) Client';
/** 等窗口就绪的最长时间；超时照常注入（注入重试兜底） */
export const WAIT_WINDOW_READY_MS = 2 * 60 * 1000;

/** blitz_core.node 的导出接口（只声明我们用的） */
export interface BlitzCoreApi {
  SendIpc(channel: string, buffer: ArrayBufferLike): boolean;
  CreateIpcProducer(channel: string): boolean;
  CreateIpcConsumer(callback: (buff: ArrayBuffer | Uint8Array) => void, channel: string): boolean;
  DeleteIpcProducer(channel: string): void;
  DeleteIpcConsumer(channel: string): void;
  findProcessId(processName: string): number;
  isProcessRunning(processName: string): boolean;
  getProcessVersion(processName: string): string;
  /** 目标进程是否以管理员权限运行（Blitz 对 elevated 进程走 UIPI 注入器） */
  isElevated(pid: number): boolean;
  /** 窗口信息（可见/尺寸/窗口 id）；没找到返回 null */
  GetWindowInfo(name: string): { win_id: number; visible: boolean; width: number; height: number } | null;
  /** 窗口是否可响应（消息泵没卡死） */
  checkWindowResponsiveness(winId: number): boolean;
}

/**
 * Blitz 安装目录候选：环境变量 LSS_BLITZ_BIN_DIR 优先，然后常见的安装位置。
 * 校验 blitz_core.node 与 safe_x64_injector.exe 都在才算数。
 */
export const findBlitzBinDir = (): string | null => {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const candidates = [
    process.env.LSS_BLITZ_BIN_DIR,
    path.join(localAppData, 'Programs', 'Blitz', 'resources', 'binaries'),
    path.join(programFiles, 'Blitz', 'resources', 'binaries'),
    path.join(programFilesX86, 'Blitz', 'resources', 'binaries')
  ].filter((dir): dir is string => Boolean(dir));
  for (const dir of candidates) {
    try {
      if (
        fs.existsSync(path.join(dir, 'blitz_core.node')) &&
        fs.existsSync(path.join(dir, 'safe_x64_injector.exe'))
      ) {
        return dir;
      }
    } catch {
      // 目录不可读，跳过
    }
  }
  return null;
};

/** 版本是否低于 16.24（对应 Blitz 的 semver.lt(semver.coerce(version), '16.24.0')） */
export const isOldPatch = (version: string): boolean => {
  const parts = `${version}`
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .filter((part) => Number.isFinite(part));
  if (parts.length < 2) {
    return false; // 解析不出版本 → 用新 DLL
  }
  const [major, minor] = parts;
  return major < 16 || (major === 16 && minor < 24);
};

/** 从完整进程版本（如 16.24.846.9498）取 patch（如 16.24） */
export const patchFromVersion = (version: string): string => {
  const parts = `${version}`.split('.');
  if (parts.length >= 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
    return `${parts[0]}.${parts[1]}`;
  }
  return '';
};

const isProcessRunningByName = (name: string): Promise<boolean> =>
  new Promise((resolve) => {
    try {
      execFile('tasklist', ['/FI', `ImageName eq ${name}`, '/FO', 'CSV', '/NH'], (error, stdout) => {
        resolve(!error && `${stdout}`.toLowerCase().includes(name.toLowerCase()));
      });
    } catch {
      resolve(false);
    }
  });

export class BlitzDll {
  private core: BlitzCoreApi | null = null;
  private binDir: string | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private ackResolvers: Array<() => void> = [];
  private injected = false;
  private injectedPid = 0;
  private injectPromise: Promise<boolean> | null = null;
  /** 最近一次注入失败的具体原因（给覆盖层状态行显示） */
  private lastFailure = '未尝试注入';
  /**
   * 代号：cleanup() 时递增。等游戏进程的轮询循环带上开始时的代号，
   * 代号变了说明对局已结束/渲染器被切走，立刻停止等待（别把 DLL 注进下一局）。
   */
  private generation = 0;

  get lastFailureReason(): string {
    return this.lastFailure;
  }

  /** 加载 native 模块；Blitz 没装时返回 false */
  load(): boolean {
    if (this.core) {
      return true;
    }
    const dir = findBlitzBinDir();
    if (!dir) {
      return false;
    }
    try {
      const require = createRequire(import.meta.url);
      this.core = require(path.join(dir, 'blitz_core.node')) as BlitzCoreApi;
      this.binDir = dir;
      return true;
    } catch {
      this.core = null;
      this.binDir = null;
      return false;
    }
  }

  get available(): boolean {
    return Boolean(this.core);
  }

  get injectedFlag(): boolean {
    return this.injected;
  }

  /** 对局进程 pid；没在跑返回 -1 */
  gamePid(): number {
    try {
      return this.core?.findProcessId(GAME_PROC_NAME) ?? -1;
    } catch {
      return -1;
    }
  }

  /** 对局进程版本（如 16.24.846.9498）；拿不到返回空串 */
  gameVersion(): string {
    try {
      return this.core?.getProcessVersion(GAME_PROC_NAME) ?? '';
    } catch {
      return '';
    }
  }

  /** 游戏窗口尺寸（1001 设置的 gameResolutionX/Y 用）；拿不到返回 null */
  gameWindowSize(): { width: number; height: number } | null {
    try {
      const info = this.core?.GetWindowInfo(GAME_WND_NAME);
      if (info && info.width > 1 && info.height > 1) {
        return { width: Math.round(info.width), height: Math.round(info.height) };
      }
    } catch {
      // 拿不到就回退 null（设置消息里写 0）
    }
    return null;
  }

  /** Blitz 主程序是否在跑（在跑就用它自己的覆盖层，避免两个 DLL 打架） */
  isBlitzRunning(): Promise<boolean> {
    return isProcessRunningByName(BLITZ_PROC_NAME);
  }

  /** 按版本选 DLL 路径；不存在返回 null */
  dllPath(): string | null {
    if (!this.binDir) {
      return null;
    }
    const name = isOldPatch(this.gameVersion()) ? 'blitz-overlay-old.dll' : 'blitz-overlay.dll';
    const full = path.join(this.binDir, name);
    return fs.existsSync(full) ? full : null;
  }

  /**
   * 等游戏进程出现：每 2 秒查一次，最长 WAIT_GAME_PROCESS_MS。
   * 英雄锁定时游戏进程常常还没启动（见常量注释），这是注入前的必经一步。
   * 返回 pid；<= 0 时 reason 说明是超时还是对局已结束（代号变了）。
   */
  async waitForGameProcess(timeoutMs = WAIT_GAME_PROCESS_MS): Promise<{ pid: number; reason: string }> {
    const generation = this.generation;
    const deadline = Date.now() + timeoutMs;
    let pid = this.gamePid();
    blitzDebugLog(`waitForGameProcess: 初始 pid=${pid}（最长等 ${Math.round(timeoutMs / 1000)}s）`);
    while (pid <= 0) {
      if (this.generation !== generation) {
        blitzDebugLog('waitForGameProcess: 对局已结束/渲染器被切走，停止等待');
        return { pid: -1, reason: '对局已结束' };
      }
      if (Date.now() >= deadline) {
        blitzDebugLog('waitForGameProcess: 等待超时');
        return { pid: -1, reason: '等待游戏进程超时（英雄锁定后进程一直没出现）' };
      }
      await new Promise((resolve) => setTimeout(resolve, PROCESS_POLL_INTERVAL_MS));
      pid = this.gamePid();
    }
    blitzDebugLog(`waitForGameProcess: 进程出现 pid=${pid}`);
    return { pid, reason: '' };
  }

  /**
   * 等游戏窗口就绪：稳定可见 ≥2s + 可响应 ≥1s（对应 Blitz gameManager 的
   * waitUntilWindowIsReady）。进程刚起就注入会让 DLL 过早钩 dxgi、拖慢载入
   * （2026-12-29 第三次实测观察到的现象）。超时或对局切换（代号变了）直接
   * 返回，调用方照常注入。
   */
  async waitForWindowReady(timeoutMs = WAIT_WINDOW_READY_MS): Promise<void> {
    const core = this.core;
    if (!core) {
      return;
    }
    const generation = this.generation;
    const deadline = Date.now() + timeoutMs;
    let visibleSince: number | undefined;
    let responsiveSince: number | undefined;
    blitzDebugLog(`waitForWindowReady: 等窗口「${GAME_WND_NAME}」就绪（最长 ${Math.round(timeoutMs / 1000)}s）`);
    while (this.generation === generation && !this.injected) {
      let info: { win_id: number; visible: boolean; width: number; height: number } | null = null;
      try {
        info = core.GetWindowInfo(GAME_WND_NAME);
      } catch {
        info = null;
      }
      if (info) {
        const visible = Boolean(info.visible) && info.width > 1 && info.height > 1;
        visibleSince = visible ? visibleSince ?? Date.now() : undefined;
        let responsive = true;
        try {
          responsive = Boolean(core.checkWindowResponsiveness(info.win_id));
        } catch {
          // 老版本核心没这个导出，按可响应处理
        }
        responsiveSince = responsive ? responsiveSince ?? Date.now() : undefined;
        const visibleOk = visibleSince !== undefined && Date.now() - visibleSince >= 2000;
        const responsiveOk = responsiveSince !== undefined && Date.now() - responsiveSince >= 1000;
        if (visibleOk && responsiveOk) {
          blitzDebugLog('waitForWindowReady: 窗口就绪');
          return;
        }
      } else {
        visibleSince = undefined;
      }
      if (Date.now() >= deadline) {
        blitzDebugLog('waitForWindowReady: 等待超时，照常注入');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /**
   * 确保当前对局进程里已注入。幂等；进程换了（新的一局）会重新注入。
   * ack 超时（默认 60 秒）或找不到进程 → false（上层回退自己的覆盖层）。
   */
  async ensureInjected(timeoutMs = 60_000): Promise<boolean> {
    if (!this.core || !this.binDir) {
      this.lastFailure = 'blitz_core 未加载';
      return false;
    }
    const pid = this.gamePid();
    blitzDebugLog(`ensureInjected: findProcessId(${GAME_PROC_NAME}) = ${pid}`);
    if (pid <= 0) {
      this.lastFailure = '没找到游戏进程（League of Legends.exe）';
      blitzDebugLog('ensureInjected: 进程未找到');
      this.cleanup();
      return false;
    }
    if (this.injected && this.injectedPid === pid) {
      return true;
    }
    if (this.injectPromise) {
      return this.injectPromise;
    }
    this.injectPromise = this.inject(pid, timeoutMs).finally(() => {
      this.injectPromise = null;
    });
    return this.injectPromise;
  }

  private async inject(pid: number, timeoutMs: number): Promise<boolean> {
    const core = this.core!;
    const dll = this.dllPath();
    let elevated = false;
    try {
      elevated = Boolean(core.isElevated(pid));
    } catch {
      // 老版本核心没有这个导出，忽略
    }
    this.lastFailure = '注入失败';
    blitzDebugLog(
      `inject: pid=${pid} version=${this.gameVersion() || '(未知)'} elevated=${elevated} dll=${dll ?? '(未找到)'}`
    );
    if (!dll) {
      this.lastFailure = '没找到要注入的 DLL 文件';
      return false;
    }
    // 清掉可能残留的通道（对应 gameManager 的 deleteGameIpcChannels）
    try {
      core.DeleteIpcConsumer(IPC_CONSUMER_GAME);
    } catch {
      // 没建过，忽略
    }
    try {
      core.DeleteIpcProducer(IPC_PRODUCER_GAME);
    } catch {
      // 没建过，忽略
    }
    if (!core.CreateIpcProducer(IPC_PRODUCER_GAME)) {
      this.lastFailure = '创建 IPC 生产通道失败';
      blitzDebugLog('inject: CreateIpcProducer 失败');
      return false;
    }
    // 心跳：每 2 秒 1 字节（对应 gameManager 的 HEARTBEAT_DISPATCH_INTERVAL）
    this.heartbeat = setInterval(() => {
      try {
        core.SendIpc(IPC_PRODUCER_GAME, new Uint8Array([1]).buffer);
      } catch {
        // 游戏刚退出等，忽略
      }
    }, HEARTBEAT_INTERVAL_MS);
    // 消费者：DLL 发来的 1 字节消息 = 注入确认（对应 gameManager 的 ack 检测）
    if (
      !core.CreateIpcConsumer(
        (buff) => {
          const length = buff instanceof Uint8Array ? buff.byteLength : buff?.byteLength ?? 0;
          blitzDebugLog(`consumer: 收到 ${length} 字节`);
          if (length === 1) {
            this.injected = true;
            this.injectedPid = pid;
            this.lastFailure = '';
            blitzDebugLog('consumer: 收到 1 字节 ack，注入确认');
            const resolvers = this.ackResolvers;
            this.ackResolvers = [];
            for (const resolve of resolvers) {
              resolve();
            }
          }
          // 其它消息（图形信息/热键等）暂不需要，忽略
        },
        IPC_CONSUMER_GAME
      )
    ) {
      this.stopHeartbeat();
      this.lastFailure = '创建 IPC 消费通道失败';
      blitzDebugLog('inject: CreateIpcConsumer 失败');
      return false;
    }
    // 注入循环：注入器失败（非零退出，常见是游戏还没加载完 dxgi/ws2_32）时重试。
    // Blitz 靠「窗口稳定+可响应」门槛避免过早注入；我们触发点晚（英雄锁定后），
    // 但进程可能仍在初始化，用重试兜底。
    for (let attempt = 1; attempt <= INJECT_ATTEMPTS; attempt++) {
      const exitCode = await this.runInjector(pid, dll, attempt);
      if (exitCode === 0) {
        // 注入动作完成，等 DLL 的 ack（连上 IPC 才算数）
        blitzDebugLog(`inject: 注入器成功，等 ack（最长 ${Math.round(timeoutMs / 1000)}s）`);
        const acknowledged = await this.waitAck(pid, timeoutMs);
        if (acknowledged) {
          return true;
        }
        this.lastFailure = `注入完成但 ${Math.round(timeoutMs / 1000)}s 内没收到 DLL 确认`;
        blitzDebugLog('inject: ack 超时');
        this.stopHeartbeat();
        return false;
      }
      this.lastFailure = `注入器退出码 ${exitCode ?? '(启动失败)'}`;
      if (attempt < INJECT_ATTEMPTS) {
        blitzDebugLog(`inject: 第 ${attempt} 次失败，${INJECT_RETRY_DELAY_MS / 1000}s 后重试`);
        await new Promise((resolve) => setTimeout(resolve, INJECT_RETRY_DELAY_MS));
        // 重试前确认进程还在（可能已经退出）
        if (this.gamePid() <= 0) {
          this.lastFailure = '游戏进程已退出';
          blitzDebugLog('inject: 重试前进程已退出');
          return false;
        }
      }
    }
    this.stopHeartbeat();
    blitzDebugLog(`inject: ${INJECT_ATTEMPTS} 次尝试都失败`);
    return false;
  }

  /** 起一次注入器，捕获输出与退出码（对应 injectSafe 的 spawn） */
  private runInjector(pid: number, dll: string, attempt: number): Promise<number | null> {
    const injector = path.join(this.binDir!, 'safe_x64_injector.exe');
    const args = [String(pid), dll, 'false', 'all', 'dxgi.dll,ws2_32.dll'];
    blitzDebugLog(`inject: 第 ${attempt} 次起注入器 ${args.join(' ')}`);
    return new Promise<number | null>((resolve) => {
      let output = '';
      try {
        const child = spawn(injector, args, {
          cwd: this.binDir ?? undefined,
          windowsHide: true
        });
        child.stdout?.on('data', (chunk) => {
          output += String(chunk);
        });
        child.stderr?.on('data', (chunk) => {
          output += String(chunk);
        });
        child.on('exit', (code) => {
          blitzDebugLog(`inject: 注入器退出码 ${code}，输出: ${output.trim().slice(0, 400) || '(空)'}`);
          resolve(code);
        });
        child.on('error', (error) => {
          blitzDebugLog(`inject: 注入器启动失败: ${error.message}`);
          resolve(null);
        });
      } catch (error: any) {
        blitzDebugLog(`inject: 注入器启动抛错: ${error?.message ?? error}`);
        resolve(null);
      }
    });
  }

  /** 等 DLL 的 ack；已经在等的不重复建计时器 */
  private waitAck(pid: number, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (this.injected && this.injectedPid === pid) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.ackResolvers.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** 发送 flatbuffer payload 到游戏（通道 blitz-to-game） */
  send(payload: Uint8Array, label = 'payload'): boolean {
    try {
      const ok = Boolean(this.core?.SendIpc(IPC_PRODUCER_GAME, payload.buffer));
      if (!ok) {
        blitzDebugLog(`send(${label}): SendIpc 返回 false（${payload.length} 字节）`);
      }
      return ok;
    } catch (error: any) {
      blitzDebugLog(`send(${label}): 抛错 ${error?.message ?? error}`);
      return false;
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  /** 一局结束/关闭：停心跳、删通道（DLL 随游戏进程卸载）；代号递增让等待中的轮询停止 */
  cleanup(): void {
    this.generation++;
    this.stopHeartbeat();
    try {
      this.core?.DeleteIpcConsumer(IPC_CONSUMER_GAME);
    } catch {
      // 没建过，忽略
    }
    try {
      this.core?.DeleteIpcProducer(IPC_PRODUCER_GAME);
    } catch {
      // 没建过，忽略
    }
    this.injected = false;
    this.injectedPid = 0;
    this.ackResolvers = [];
  }
}

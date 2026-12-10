/**
 * 注入后端的选型配置（`INJECTION_BACKEND`）。
 *
 * 两选一：
 *  - `wadalign`：Rose 1.6 的新版后端 —— 把皮肤包对齐进游戏自己的 WAD，就地打补丁、
 *    游戏前后自动写入/还原，不再依赖 LTK Manager（默认）。
 *  - `ltk`：旧版后端 —— LTK Manager + LeagueToolFlop 桥（保留，供回退）。
 *
 * 读写统一走 json-config（容忍 BOM、坏文件先备份、原子写），和 screenshot-config 同一套做法；
 * 配置里缺这个键、或值不是这两个之一，都回退到默认 `wadalign`，老配置无需迁移。
 */
import { INJECTION_BACKEND, configPath, defaultInjectionBackend, type InjectionBackend } from '../const';
import { patchJsonConfig, readJsonConfig } from '../utils/json-config';

const BACKENDS: readonly InjectionBackend[] = ['wadalign', 'ltk'];

/** 当前注入后端；非法/缺失一律回退默认（wadalign） */
export const getInjectionBackend = (): InjectionBackend => {
  const raw = `${readJsonConfig(configPath)[INJECTION_BACKEND] ?? ''}`.trim();
  return (BACKENDS as readonly string[]).includes(raw) ? (raw as InjectionBackend) : defaultInjectionBackend;
};

/** 写入注入后端；值不合法时落回默认。返回真正存下的值 */
export const setInjectionBackend = (value: string): InjectionBackend => {
  const text = `${value ?? ''}`.trim();
  const next: InjectionBackend = (BACKENDS as readonly string[]).includes(text)
    ? (text as InjectionBackend)
    : defaultInjectionBackend;
  patchJsonConfig(configPath, { [INJECTION_BACKEND]: next });
  return next;
};

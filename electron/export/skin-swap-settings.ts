/**
 * 换肤总开关（`SKIN_SWAP_ENABLED`）。
 *
 * 关闭后「使用皮肤 / 注入全部皮肤」不再把补丁写进游戏 WAD（`export/index.ts` 的
 * `injectSkin`/`loadSkins` 里直接拦下并提示）；关闭开关时主进程把已生效的补丁
 * 还原（见 `setSkinSwapEnabled`，两个后端各自幂等 stop）。
 *
 * 读写统一走 json-config（容忍 BOM、坏文件先备份、原子写），和 injection-backend
 * 同一套做法；配置里缺这个键、或值不是布尔，都回退默认（启用），老配置无需迁移。
 */
import { SKIN_SWAP_ENABLED, configPath, defaultSkinSwapEnabled } from '../const';
import { patchJsonConfig, readJsonConfig } from '../utils/json-config';

/** 换肤是否启用；缺键/非法值一律回退默认（启用） */
export const getSkinSwapEnabled = (): boolean => {
  const value = readJsonConfig(configPath)[SKIN_SWAP_ENABLED];
  return typeof value === 'boolean' ? value : defaultSkinSwapEnabled;
};

/** 写入开关；返回真正存下的值 */
export const setSkinSwapEnabledValue = (enabled: boolean): boolean => {
  const next = !!enabled;
  patchJsonConfig(configPath, { [SKIN_SWAP_ENABLED]: next });
  return next;
};
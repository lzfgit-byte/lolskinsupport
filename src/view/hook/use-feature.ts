import { onMounted } from 'vue';
import useGlobalState from '@/hooks/use-global-state';
import {
  f_getGamePath,
  f_getInjectionBackend,
  f_getInstalledPath,
  f_getModToolsPath,
  f_getMultiKillCaptureDebug,
  f_getMultiKillCaptureDelay,
  f_getMultiKillCaptureEnabled,
  f_getMultiKillCaptureWindow,
  f_getOverlayConfigPath,
  f_getOverlayPath,
  f_getSkinDefaultSuffix,
  f_getSkinPath,
  f_getSkinSwapEnabled,
  f_getScreenshotPath,
} from '@/utils/business';

export default () => {
  const {
    drawerOpen,
    skinPath,
    skinDefaultSuffix,
    screenshotPath,
    multiKillCaptureEnabled,
    multiKillCaptureDelay,
    multiKillCaptureWindow,
    multiKillCaptureDebug,
    gamePath,
    overlayPath,
    overlayConfigPath,
    toolsPath,
    installedPath,
    injectionBackend,
    skinSwapEnabled,
  } = useGlobalState();

  const handleDrawOpen = () => {
    drawerOpen.value = true;
  };
  const loadFilePath = async () => {
    skinPath.value = await f_getSkinPath();
    skinDefaultSuffix.value = await f_getSkinDefaultSuffix();
    injectionBackend.value = await f_getInjectionBackend();
    skinSwapEnabled.value = await f_getSkinSwapEnabled();
    screenshotPath.value = await f_getScreenshotPath();
    multiKillCaptureEnabled.value = await f_getMultiKillCaptureEnabled();
    multiKillCaptureDelay.value = await f_getMultiKillCaptureDelay();
    multiKillCaptureWindow.value = await f_getMultiKillCaptureWindow();
    multiKillCaptureDebug.value = await f_getMultiKillCaptureDebug();
    gamePath.value = await f_getGamePath();
    overlayPath.value = await f_getOverlayPath();
    overlayConfigPath.value = await f_getOverlayConfigPath();
    toolsPath.value = await f_getModToolsPath();
    installedPath.value = await f_getInstalledPath();
  };
  onMounted(async () => {
    await loadFilePath();
  });
  return {
    drawerOpen,
    handleDrawOpen,
    loadFilePath,
  };
};

import { ref, watch } from 'vue-demi';
import { useTitle } from '@vueuse/core';
import { shallowRef } from 'vue';
import { EditorView } from 'codemirror';
import type { mainHeroInfo } from '@/type/type';

const drawerOpen = ref(false);
const loading = ref(false);
const logs = ref([]);
const skinId = ref('');
const heroId = ref('');
const heroAlias = ref('');
const skinPath = ref('');
const skinDefaultSuffix = ref('');
const screenshotPath = ref('');
const multiKillCaptureEnabled = ref(true);
const multiKillCaptureDelay = ref(1200);
const multiKillCaptureWindow = ref(800);
const multiKillCaptureDebug = ref(false);
const gamePath = ref('');
const toolsPath = ref('');
const overlayPath = ref('');
const overlayConfigPath = ref('');
const installedPath = ref('');
const autoChose = ref(true);
const buildSkinZipBeforeApply = ref(false);
const lcuState = ref(false);
const modToolsState = ref(false);
const heros = ref<mainHeroInfo[]>();
const loadSkinIds = ref([]);
const logDrawOpen = ref(false);
const autoRoll = ref(true);
const title = useTitle('ghs');
const chuckValue = ref(200);
const choseDrawerOpen = ref(false);
const codeMirrorView = shallowRef();
const heroIdAliasMap = {};
const append = (text: string) => {
  if (!autoRoll.value) {
    return;
  }

  const view = codeMirrorView.value;
  const doc = view.state.doc;
  const lines = doc.lines;

  const insert = (doc.length ? '\n' : '') + text;

  // 超过限制，删前面的
  if (lines >= chuckValue.value) {
    const removeTo = doc.line(lines - (chuckValue.value - 1)).from;

    view.dispatch({
      changes: [
        { from: 0, to: removeTo },
        { from: doc.length, insert },
      ],
    });
  } else {
    view.dispatch({
      changes: {
        from: doc.length,
        insert,
      },
    });
  }

  // 只纵向滚到底，不动横向
  requestAnimationFrame(() => {
    const scroller = view.scrollDOM;
    scroller.scrollTop = scroller.scrollHeight;
  });
};
export const LogUtil = {
  log: (msg: string) => {
    if (msg.indexOf('【重要】') > -1) {
      title.value = msg;
    }
    append(msg);
  },
  clear: () => {
    codeMirrorView.value?.dispatch({
      changes: {
        from: 0,
        to: codeMirrorView.value?.state?.doc?.length,
        insert: '',
      },
    });
  },
};
const isUseCommand = ref(false);
/** 注入后端：wadalign（新版，默认）/ ltk（旧版 LTK Manager 桥） */
const injectionBackend = ref<'wadalign' | 'ltk'>('wadalign');
/** 换肤总开关（默认启用）：关闭后注入不生效，已生效的补丁会还原 */
const skinSwapEnabled = ref(true);
export default () => ({
  loading,
  drawerOpen,
  LogUtil,
  skinId,
  heroId,
  skinPath,
  skinDefaultSuffix,
  screenshotPath,
  multiKillCaptureEnabled,
  multiKillCaptureDelay,
  multiKillCaptureWindow,
  multiKillCaptureDebug,
  gamePath,
  toolsPath,
  overlayPath,
  overlayConfigPath,
  installedPath,
  autoChose,
  buildSkinZipBeforeApply,
  lcuState,
  heroAlias,
  heros,
  loadSkinIds,
  logDrawOpen,
  autoRoll,
  chuckValue,
  codeMirrorView,
  heroIdAliasMap,
  modToolsState,
  choseDrawerOpen,
  isUseCommand,
  injectionBackend,
  skinSwapEnabled,
});

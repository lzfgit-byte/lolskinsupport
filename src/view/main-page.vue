<template>
  <div class="skin-page">
    <div v-if="!heroId" class="top-entry-group">
      <button
        class="mh-entry-btn"
        title="已使用的皮肤"
        @click="router.push('/skin-in-use')"
      >
        🎨 已使用皮肤
      </button>
      <button
        class="mh-entry-btn"
        title="战绩查询"
        @click="router.push('/match-history')"
      >
        🏆 战绩查询
      </button>
    </div>
    <main class="skin-panel">
      <DoLolskinChoseSkin v-if="heroId" :key="heroId"></DoLolskinChoseSkin>
      <div v-else class="empty-panel">
        <div class="empty-title">选择一个英雄</div>
        <div class="empty-subtitle">皮肤列表和预览会显示在这里</div>
      </div>
    </main>

    <!-- 悬浮搜索窗 -->
    <div class="floating-search-window">
      <div class="search-body">
        <div class="search-input-wrapper">
          <input v-model="searchValue" placeholder="输入英雄名字..." class="search-input" />
          <button v-if="searchValue" class="clear-btn" title="清空" @click="searchValue = ''">
            ✕
          </button>
        </div>
      </div>
    </div>

    <!-- 悬浮英雄列表窗 -->
    <aside v-if="searchValue" class="hero-panel-floating">
      <div class="panel-header">
        <span class="panel-title">搜索结果 ({{ mainIMg.length }})</span>
      </div>
      <div class="panel-content">
        <div class="hero-grid">
          <HeroCard
            v-for="item in pagedImg"
            :key="item.heroId"
            :hero-id="`${item.heroId}`"
            :instance_id="item.instance_id"
            :title="`${item.name}`"
            :alias="item.alias"
            @click-hero="handlerClickHero"
          ></HeroCard>
        </div>
        <div class="pagination-bar">
          <button :disabled="currentPage === 1" @click="currentPage--">上一页</button>
          <span class="page-info">第 {{ currentPage }} / {{ totalPages || 1 }} 页</span>
          <button :disabled="currentPage >= totalPages" @click="currentPage++">下一页</button>
        </div>
      </div>
    </aside>
  </div>
  <FloatButtonGroup :handle-draw-open="handleDrawOpen"></FloatButtonGroup>

  <!-- 启动/停止英雄联盟：没在跑显示启动，在跑显示停止 -->
  <div v-if="!heroId" class="launch-game-bar">
    <button
      v-if="gameRunning"
      class="launch-game-btn stop-btn"
      :disabled="stopping"
      @click="handleStopGame"
    >
      <span class="launch-icon">■</span>
      <span>{{ stopping ? '停止中...' : '英雄联盟，停止！' }}</span>
    </button>
    <button v-else class="launch-game-btn" :disabled="launching" @click="handleLaunchGame">
      <span class="launch-icon">▶</span>
      <span>{{ launching ? '启动中...' : '英雄联盟，启动！' }}</span>
    </button>
  </div>

  <!-- LCU 连接状态（始终显示：游戏里应用皮肤、识别英雄都依赖 LCU） -->
  <div
    class="lcu-status"
    :class="lcuState ? 'lcu-on' : 'lcu-off'"
    :title="
      lcuState
        ? 'LCU 已连接：英雄联盟客户端在线'
        : 'LCU 未连接：请先启动英雄联盟客户端，否则游戏里应用皮肤、识别英雄都不生效'
    "
  >
    <span class="lcu-dot"></span>
    <span class="lcu-text">{{ lcuState ? 'LCU 已连接' : 'LCU 未连接' }}</span>
  </div>

  <!-- 多游戏路径选择 -->
  <a-modal
    v-model:open="clientModalOpen"
    title="选择游戏启动路径"
    ok-text="启动"
    cancel-text="取消"
    :confirm-loading="launching"
    @ok="confirmClientChoose"
  >
    <a-radio-group
      v-model:value="selectedClient"
      style="display: flex; flex-direction: column; gap: 8px"
    >
      <a-radio v-for="c in clientCandidates" :key="c" :value="c">{{ c }}</a-radio>
    </a-radio-group>
  </a-modal>
</template>
<script setup lang="ts">
  import { computed, onMounted, onUnmounted, ref, watchEffect } from 'vue';
  import { message } from 'ant-design-vue';
  import { useRouter } from 'vue-router';
  import HeroCard from '@/view/lolskin/hero-card.vue';
  import DoLolskinChoseSkin from '@/view/components/do-lolskin-chose-skin.vue';
  import FloatButtonGroup from '@/view/components/float-button-group.vue';
  import useGlobalState from '@/hooks/use-global-state';
  import bus from '@/utils/bus';
  import { HERO_LIST_CACHE_KEY, LOL_DATA, fetchJsonWithCache } from '@/utils/remote-cache';
  import type { mainHeroInfo } from '@/type/type';
  import {
    f_isGameRunning,
    f_launchLeagueOfLegends,
    f_launchLeagueOfLegendsAt,
    f_setIdName,
    f_stopLeagueOfLegends,
  } from '@/utils/business';

  const { heroId, heros, heroAlias, heroIdAliasMap, lcuState } = useGlobalState();
  const router = useRouter();

  // ===================== 启动/停止英雄联盟 =====================
  const launching = ref(false);
  const stopping = ref(false);
  const gameRunning = ref(false);
  const clientModalOpen = ref(false);
  const clientCandidates = ref<string[]>([]);
  const selectedClient = ref('');
  let gameCheckTimer: number | null = null;

  // 定时检测游戏是否已启动，已启动则隐藏“英雄联盟，启动！”按钮
  const checkGameRunning = async () => {
    try {
      gameRunning.value = !!(await f_isGameRunning());
    } catch {
      // 检测失败时保持现状
    }
  };

  const handleLaunchGame = async () => {
    if (launching.value) {
      return;
    }
    launching.value = true;
    try {
      const res = await f_launchLeagueOfLegends();
      if (!res?.ok) {
        if (res?.candidates && res.candidates.length > 1) {
          clientCandidates.value = res.candidates;
          selectedClient.value = res.candidates[0];
          clientModalOpen.value = true;
        } else if (res?.msg) {
          message.warning(res.msg);
        }
        return;
      }
      if (res.candidates?.length === 1) {
        await f_launchLeagueOfLegendsAt(res.candidates[0]);
      }
    } catch (e) {
      message.error(`启动失败: ${e}`);
    } finally {
      launching.value = false;
    }
  };

  const confirmClientChoose = async () => {
    if (!selectedClient.value) {
      return;
    }
    clientModalOpen.value = false;
    launching.value = true;
    try {
      await f_launchLeagueOfLegendsAt(selectedClient.value);
    } catch (e) {
      message.error(`启动失败: ${e}`);
    } finally {
      launching.value = false;
    }
  };

  const handleStopGame = async () => {
    if (stopping.value) {
      return;
    }
    stopping.value = true;
    try {
      await f_stopLeagueOfLegends();
      // 立刻刷新按钮状态（停止后换回「启动」按钮）；成功/失败提示由主进程发
      void checkGameRunning();
    } catch (e) {
      message.error(`停止失败: ${e}`);
    } finally {
      stopping.value = false;
    }
  };

  // 英雄列表数据
  const mainIMg = ref<mainHeroInfo[]>([]);
  let heros_: mainHeroInfo[] = [];
  const currentPage = ref(1);
  const pageSize = 50;

  const totalPages = computed(() => {
    return Math.ceil(mainIMg.value.length / pageSize);
  });

  const pagedImg = computed(() => {
    const start = (currentPage.value - 1) * pageSize;
    const end = start + pageSize;
    return mainIMg.value.slice(start, end);
  });

  // 获取英雄数据（优先读随包 JSON，后台自动刷新）
  const loadHeroList = async () => {
    const res = await fetchJsonWithCache<{ hero: mainHeroInfo[] }>(
      'https://game.gtimg.cn/images/lol/act/img/js/heroList/hero_list.js',
      HERO_LIST_CACHE_KEY,
      { localFile: LOL_DATA.heroList }
    ).catch(() => null);
    if (!res) {
      message.error('英雄列表加载失败，请检查网络后重试');
      return;
    }
    const heroList = res.data?.hero || [];
    heros_ = heroList;
    mainIMg.value = heroList;
    heros.value = heroList;
    f_setIdName(heroList);
    heroList.forEach((item) => {
      heroIdAliasMap[item.heroId] = item.alias;
    });
    // 英雄列表加载完成前就收到过后台选择事件（heroAlias 当时为空）：补上名字
    if (heroId.value && !heroAlias.value) {
      heroAlias.value = heroIdAliasMap[heroId.value] || '';
    }
  };
  loadHeroList();

  const handlerClickHero = (heroId_: string, heroAlias_: string) => {
    heroId.value = heroId_;
    heroAlias.value = heroAlias_;
    // 清除搜索框
    searchValue.value = '';
  };

  const searchValue = ref('');

  watchEffect(() => {
    const keyword = searchValue.value.trim();
    if (!keyword) {
      mainIMg.value = [];
      currentPage.value = 1;
      return;
    }
    // 输入 all 时展示全部英雄，不做过滤
    if (keyword.toLowerCase() === 'all') {
      mainIMg.value = heros_;
      currentPage.value = 1;
      return;
    }
    const searchLower = keyword.toLowerCase();
    const filtered = heros_.filter((item) => {
      // 搜索名字、别名、关键词
      return (
        item.name.toLowerCase().includes(searchLower) ||
        item.alias.toLowerCase().includes(searchLower) ||
        (item.keywords && item.keywords.includes(keyword))
      );
    });
    mainIMg.value = filtered;
    currentPage.value = 1;
  });

  onMounted(() => {
    bus.off('champion-selected');
    bus.on('champion-selected', (championId: string) => {
      currentPage.value = Math.max(
        1,
        Math.ceil(
          (mainIMg.value.findIndex((item) => `${item.heroId}` === championId) + 1) / pageSize
        )
      );
    });
    // 启动时检测一次游戏是否已运行
    checkGameRunning();
    // 每 3 秒检测一次，游戏启动后隐藏“英雄联盟，启动！”按钮
    gameCheckTimer = window.setInterval(checkGameRunning, 3000);
  });

  onUnmounted(() => {
    if (gameCheckTimer !== null) {
      window.clearInterval(gameCheckTimer);
      gameCheckTimer = null;
    }
  });

  const handleDrawOpen = () => {
    bus.emit('open-set');
  };
</script>

<style scoped lang="less">
  .skin-page {
    position: relative;
    width: 100%;
    height: 100%;
    background: #11161d;
    overflow: hidden;
  }

  .skin-panel {
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    border: 1px solid #27313b;
    background: #171e26;
    overflow: hidden;
  }

  .empty-panel {
    display: flex;
    height: 100%;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    color: #d8c99b;
  }

  .empty-title {
    font-size: 24px;
    font-weight: 700;
  }

  .empty-subtitle {
    margin-top: 8px;
    color: #82909d;
  }

  /* 悬浮搜索窗 */
  .floating-search-window {
    position: fixed;
    top: 0;
    left: 50%;
    transform: translateX(-50%);
    width: 400px;
    background: #0f141b;
    border: 1px solid #27313b;
    border-radius: 0 0 8px 8px;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
    z-index: 1000;
    backdrop-filter: blur(10px);
    transition: all 0.3s ease;
  }

  .search-title {
    font-size: 13px;
    font-weight: 600;
    color: #b8a67b;
  }

  .search-body {
    padding: 12px 16px;
    border-radius: 0 0 8px 8px;
  }

  .search-input-wrapper {
    position: relative;
    display: flex;
    align-items: center;
  }

  .search-input {
    width: 100%;
    height: 32px;
    background-color: #0c1117;
    border: 1px solid #2d3a45;
    border-radius: 4px;
    font-size: 12px;
    color: #f1e5bf;
    padding: 0 10px;
    padding-right: 30px;
    outline: none;
    box-sizing: border-box;
    transition: border-color 0.2s ease;

    &::placeholder {
      color: #546e7a;
    }

    &:focus {
      border-color: #6d9f43;
      box-shadow: 0 0 8px rgba(109, 159, 67, 0.3);
    }
  }

  .clear-btn {
    position: absolute;
    right: 8px;
    background: none;
    border: none;
    color: #82909d;
    cursor: pointer;
    font-size: 14px;
    padding: 4px 6px;
    transition: color 0.2s ease;
    display: flex;
    align-items: center;
    justify-content: center;

    &:hover {
      color: #6d9f43;
    }
  }

  /* 悬浮英雄列表窗 */
  .hero-panel-floating {
    position: fixed;
    top: 74px;
    left: 50%;
    transform: translateX(-50%);
    width: 400px;
    max-height: calc(100vh - 100px);
    background: #0f141b;
    border: 1px solid #27313b;
    border-radius: 0 0 12px 12px;
    box-shadow: 0 12px 48px rgba(0, 0, 0, 0.5);
    z-index: 999;
    backdrop-filter: blur(10px);
    display: flex;
    flex-direction: column;
    animation: slideDown 0.3s ease;
    overflow: hidden;
  }

  @keyframes slideDown {
    from {
      opacity: 0;
      transform: translateX(-50%) translateY(-10px);
    }
    to {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
  }

  .panel-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 14px 16px;
    border-bottom: 1px solid #27313b;
    background: #121820;
    border-radius: 0;
    flex-shrink: 0;
  }

  .panel-title {
    font-size: 14px;
    font-weight: 600;
    color: #b8a67b;
  }

  .panel-content {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
    overflow: hidden;
  }

  .hero-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 6px;
    padding: 8px;
    overflow-y: auto;
    flex: 1;
    min-height: 0;
  }

  .hero-grid::-webkit-scrollbar {
    width: 6px;
  }

  .hero-grid::-webkit-scrollbar-track {
    background: #0c1117;
    border-radius: 3px;
  }

  .hero-grid::-webkit-scrollbar-thumb {
    background: #27313b;
    border-radius: 3px;

    &:hover {
      background: #3a4550;
    }
  }

  .pagination-bar {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 8px;
    padding: 10px 8px;
    border-top: 1px solid #27313b;
    background: #121820;
    border-radius: 0 0 12px 12px;
    flex-shrink: 0;

    button {
      background: #1a2332;
      border: 1px solid #27313b;
      color: #b8a67b;
      cursor: pointer;
      padding: 6px 12px;
      border-radius: 4px;
      font-size: 12px;
      transition: all 0.2s ease;

      &:hover:not(:disabled) {
        background: #27313b;
        border-color: #6d9f43;
        color: #6d9f43;
      }

      &:disabled {
        color: #546e7a;
        cursor: not-allowed;
      }
    }

    .page-info {
      font-size: 12px;
      color: #82909d;
      min-width: 80px;
      text-align: center;
    }
  }

  /* 启动英雄联盟 */
  .launch-game-bar {
    position: fixed;
    bottom: 28px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 998;
  }

  .launch-game-btn {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 34px;
    font-size: 16px;
    font-weight: 700;
    color: #010a13;
    background: linear-gradient(135deg, #c8aa6e 0%, #f0e6d2 50%, #c8aa6e 100%);
    border: 1px solid #927934;
    border-radius: 8px;
    cursor: pointer;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
    transition: all 0.25s ease;

    &:hover:not(:disabled) {
      transform: translateY(-2px);
      box-shadow: 0 12px 32px rgba(200, 170, 110, 0.35);
    }

    &:active:not(:disabled) {
      transform: translateY(0);
    }

    &:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }
  }

  /* 停止按钮：和启动同款形状，换成红色 */
  .stop-btn {
    background: linear-gradient(135deg, #b0413e 0%, #eab6a8 50%, #b0413e 100%);
    border-color: #7e2c2a;

    &:hover:not(:disabled) {
      box-shadow: 0 12px 32px rgba(176, 65, 62, 0.35);
    }
  }

  .launch-icon {
    display: inline-flex;
    font-size: 14px;
  }

  /* LCU 连接状态指示（左下角，始终可见；和启动按钮同一水平线） */
  .lcu-status {
    position: fixed;
    bottom: 28px;
    left: 16px;
    z-index: 999;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    font-size: 13px;
    font-weight: 600;
    border-radius: 8px;
    border: 1px solid #27313b;
    background: #1a2332;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
    cursor: default;
    user-select: none;
  }

  .lcu-dot {
    flex-shrink: 0;
    width: 9px;
    height: 9px;
    border-radius: 50%;
  }

  .lcu-on {
    color: #86d47c;

    .lcu-dot {
      background: #4caf50;
      box-shadow: 0 0 6px rgba(76, 175, 80, 0.8);
    }
  }

  .lcu-off {
    color: #e08a8a;

    .lcu-dot {
      background: #e05252;
      box-shadow: 0 0 6px rgba(224, 82, 82, 0.8);
    }
  }

  /* 首页右上角入口按钮组 */
  .top-entry-group {
    position: fixed;
    top: 14px;
    right: 16px;
    z-index: 1001;
    display: flex;
    gap: 8px;
  }

  /* 战绩查询/已使用皮肤入口 */
  .mh-entry-btn {
    padding: 8px 16px;
    font-size: 13px;
    font-weight: 600;
    color: #d8c99b;
    background: #1a2332;
    border: 1px solid #27313b;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.2s ease;

    &:hover {
      background: #27313b;
      border-color: #6d9f43;
      color: #6d9f43;
    }
  }
</style>

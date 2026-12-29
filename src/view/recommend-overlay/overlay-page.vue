<template>
  <div class="recommend-overlay">
    <div class="ro-header">
      <img v-if="championIcon" class="ro-champion-icon" :src="championIcon" alt="" />
      <div class="ro-champion-info">
        <span class="ro-champion-name">{{ championName }}</span>
        <span class="ro-mode">海克斯大乱斗</span>
      </div>
      <div class="ro-header-actions">
        <a-dropdown trigger="click" placement="bottomRight">
          <span class="ro-action-btn" title="设置"><SettingOutlined /></span>
          <template #overlay>
            <div class="ro-settings">
              <div class="ro-setting-row">
                <span class="ro-setting-label">启用推荐</span>
                <a-switch size="small" :checked="state.enabled" @change="toggleEnabled" />
              </div>
              <div class="ro-setting-row">
                <span class="ro-setting-label">数据源</span>
                <a-select
                  size="small"
                  style="width: 150px"
                  :value="state.source"
                  :options="sourceOptions"
                  @change="changeSource"
                />
              </div>
              <div class="ro-setting-row">
                <span class="ro-setting-label">渲染器</span>
                <a-select
                  size="small"
                  style="width: 150px"
                  :value="state.renderer"
                  :options="rendererOptions"
                  @change="changeRenderer"
                />
              </div>
              <div class="ro-setting-row ro-setting-row-full">
                <a-button size="small" block :loading="state.loading" @click="refresh">
                  立即刷新
                </a-button>
              </div>
            </div>
          </template>
        </a-dropdown>
        <span class="ro-action-btn" title="隐藏（下一局选人后自动再出现）" @click="hide">
          <CloseOutlined />
        </span>
      </div>
    </div>

    <div class="ro-meta">
      <span v-if="recommend">
        版本 {{ recommend.patch || '?' }} · 更新 {{ recommend.dt || '?' }} ·
        源 {{ sourceLabel }}<template v-if="recommend.fromCache">（缓存）</template>
      </span>
      <span v-else-if="state.loading">正在加载评级…</span>
      <span v-else-if="state.error" class="ro-meta-error">{{ state.error }}</span>
      <span v-else>等待对局状态…</span>
      <span v-if="blitzHint" class="ro-meta-blitz">{{ blitzHint }}</span>
    </div>

    <div class="ro-tabs">
      <button class="ro-tab" :class="{ active: tab === 'augments' }" @click="tab = 'augments'">
        海克斯（{{ augmentCount }}）
      </button>
      <button class="ro-tab" :class="{ active: tab === 'items' }" @click="tab = 'items'">
        装备（{{ itemCount }}）
      </button>
      <a-input
        v-model:value="searchText"
        class="ro-search"
        size="small"
        allow-clear
        placeholder="搜索名称/ID"
      >
        <template #prefix><SearchOutlined /></template>
      </a-input>
    </div>

    <div class="ro-body">
      <div v-if="!state.championId" class="ro-empty">
        {{ state.inKiwiGame ? '等待英雄锁定…' : '当前不在海克斯大乱斗对局' }}
      </div>
      <template v-else-if="!recommend">
        <div class="ro-empty">
          {{
            state.loading
              ? '正在加载评级…'
              : state.error || '没有评级数据（官方源当前无评级表，可在设置里改用 auto 或 Blitz）'
          }}
        </div>
      </template>
      <template v-else>
        <div v-if="tab === 'items' && weaponRows.length" class="ro-group">
          <div class="ro-group-title">命运武器</div>
          <div v-for="weapon in weaponRows" :key="`w-${weapon.itemId}`" class="ro-row">
            <span class="ro-grade ro-grade-rank">{{ weapon.rank }}</span>
            <img class="ro-icon" :src="weapon.icon" loading="lazy" alt="" />
            <span class="ro-name">{{ weapon.name }}</span>
          </div>
        </div>
        <div v-if="rows.length" class="ro-list">
          <div v-for="row in rows" :key="row.id" class="ro-row">
            <span class="ro-grade" :class="`grade-${(row.grade || 'none').toLowerCase()}`">
              {{ row.grade || '—' }}
            </span>
            <img class="ro-icon" :class="row.rarityClass" :src="row.icon" loading="lazy" alt="" />
            <span class="ro-name" :title="row.name">{{ row.name }}</span>
            <span v-if="row.tier" class="ro-tier">T{{ row.tier }}</span>
          </div>
        </div>
        <div v-else class="ro-empty">没有符合条件的条目</div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { CloseOutlined, SearchOutlined, SettingOutlined } from '@ant-design/icons-vue';
import {
  getChampionIconSrc,
  getItemIcon,
  loadChampionMap,
  loadItemMap,
  loadKiwiAugments,
  type ChampionMeta,
  type ItemInfo,
  type KiwiAugment
} from '@/utils/match-history/images';
import {
  onRecommendState,
  recGetState,
  recHideOverlay,
  recRefresh,
  recSetEnabled,
  recSetRenderer,
  recSetSource
} from '@/utils/recommend/ipc';
import type { ChampionRecommend, RecommendOverlayState, TierGrade } from '@/utils/recommend/types';

/** 评级排序（与主进程 electron/recommend/grades.ts 一致） */
const GRADE_ORDER: readonly TierGrade[] = ['S', 'A', 'B', 'C', 'D'];

const state = ref<RecommendOverlayState>({
  enabled: true,
  source: 'auto',
  renderer: 'auto',
  blitz: { status: 'idle', lastError: null, injected: false },
  inKiwiGame: false,
  queueId: null,
  championId: null,
  recommend: null,
  loading: false,
  error: null,
  visible: true
});

const tab = ref<'augments' | 'items'>('augments');
const searchText = ref('');
const championIcon = ref('');
const championMap = ref<Map<number, ChampionMeta>>(new Map());
const augmentMap = ref<Map<number, KiwiAugment>>(new Map());
const itemMap = ref<Map<number, ItemInfo>>(new Map());

const recommend = computed<ChampionRecommend | null>(() => state.value.recommend);

const sourceOptions = [
  { value: 'auto', label: '自动（官方优先）' },
  { value: 'official', label: '仅官方' },
  { value: 'blitz', label: '仅 Blitz' }
];

const rendererOptions = [
  { value: 'auto', label: '自动（优先 Blitz 游戏内）' },
  { value: 'blitz', label: 'Blitz 游戏内（DLL）' },
  { value: 'overlay', label: '自己的覆盖层窗口' }
];

/** Blitz DLL 就绪/失败时的提示（渲染器非 overlay 且状态不是 idle 时） */
const blitzHint = computed<string>(() => {
  const blitz = state.value.blitz;
  if (state.value.renderer === 'overlay' || !blitz) {
    return '';
  }
  if (blitz.status === 'ready') {
    return '· Blitz 游戏内覆盖层已生效（评级直接画在游戏里）';
  }
  if (blitz.status === 'waiting') {
    return '· 等待游戏启动（英雄锁定后游戏进程还没起来，起来后自动注入）…';
  }
  if (blitz.status === 'injecting') {
    return '· 正在注入 Blitz DLL…';
  }
  if (blitz.status === 'failed' || blitz.status === 'unavailable') {
    return `· Blitz 游戏内未生效（${blitz.lastError || '回退本窗口'}）`;
  }
  return '';
});

const sourceLabel = computed(() => {
  const resolved = recommend.value?.source;
  if (resolved === 'blitz') {
    return 'Blitz';
  }
  if (resolved === 'official') {
    return '官方';
  }
  return state.value.source;
});

const championName = computed(() => {
  const id = state.value.championId;
  if (!id) {
    return '等待英雄锁定';
  }
  return championMap.value.get(id)?.name || `英雄 #${id}`;
});

interface OverlayRow {
  id: number;
  name: string;
  icon: string;
  grade: TierGrade | null;
  tier: number;
  rarityClass: string;
}

const gradeSortValue = (grade: TierGrade | null): number => {
  const index = grade ? GRADE_ORDER.indexOf(grade) : -1;
  return index < 0 ? GRADE_ORDER.length : index;
};

/** 海克斯品质边框配色（与战绩页保持一致） */
const rarityClassOf = (level: string): string => {
  switch (level) {
    case 'kPrismatic':
      return 'augment-prismatic';
    case 'kGold':
      return 'augment-gold';
    case 'kSilver':
      return 'augment-silver';
    default:
      return 'augment-bronze';
  }
};

const rows = computed<OverlayRow[]>(() => {
  const data = recommend.value;
  if (!data) {
    return [];
  }
  const table = tab.value === 'augments' ? data.augments : data.items;
  const result: OverlayRow[] = [];
  for (const [key, entry] of Object.entries(table)) {
    const id = Number(key);
    if (!Number.isFinite(id)) {
      continue;
    }
    let name = '';
    let icon = '';
    let rarityClass = '';
    if (tab.value === 'augments') {
      const augment = augmentMap.value.get(id);
      name = augment?.nameCn || `海克斯 #${id}`;
      icon = augment?.icon || '';
      rarityClass = rarityClassOf(augment?.level || '');
    } else {
      name = itemMap.value.get(id)?.name || `装备 #${id}`;
      icon = getItemIcon(id);
    }
    result.push({ id, name, icon, grade: entry.grade, tier: entry.tier, rarityClass });
  }
  const query = searchText.value.trim().toLowerCase();
  const filtered = query
    ? result.filter(
        (row) => row.name.toLowerCase().includes(query) || String(row.id).includes(query)
      )
    : result;
  // 评级 S→D，同级按原始 tier、再按 ID
  return filtered.sort((a, b) => {
    const gradeDiff = gradeSortValue(a.grade) - gradeSortValue(b.grade);
    if (gradeDiff !== 0) {
      return gradeDiff;
    }
    if (a.tier !== b.tier) {
      return a.tier - b.tier;
    }
    return a.id - b.id;
  });
});

const augmentCount = computed(() => Object.keys(recommend.value?.augments ?? {}).length);
const itemCount = computed(() => Object.keys(recommend.value?.items ?? {}).length);

const weaponRows = computed(() => {
  const weapons = recommend.value?.weapons ?? [];
  return weapons.map((weapon) => ({
    itemId: weapon.itemId,
    rank: weapon.rank,
    name: itemMap.value.get(weapon.itemId)?.name || `装备 #${weapon.itemId}`,
    icon: getItemIcon(weapon.itemId)
  }));
});

const updateChampionIcon = async (): Promise<void> => {
  const id = state.value.championId;
  if (!id) {
    championIcon.value = '';
    return;
  }
  const alias = championMap.value.get(id)?.alias;
  championIcon.value = await getChampionIconSrc(id, alias);
};

const toggleEnabled = async (checked: any): Promise<void> => {
  state.value = await recSetEnabled(Boolean(checked));
};

const changeSource = async (value: any): Promise<void> => {
  state.value = await recSetSource(String(value));
};

const changeRenderer = async (value: any): Promise<void> => {
  state.value = await recSetRenderer(String(value));
};

const refresh = async (): Promise<void> => {
  state.value = await recRefresh();
};

const hide = (): void => {
  void recHideOverlay();
};

let unsubscribe: (() => void) | null = null;

watch(
  () => state.value.championId,
  () => {
    void updateChampionIcon();
  }
);

onMounted(async () => {
  unsubscribe = onRecommendState((next) => {
    state.value = next;
  });
  try {
    state.value = await recGetState();
  } catch {
    // 主进程还没就绪时保持默认状态，等推送
  }
  const [augments, items, champions] = await Promise.all([
    loadKiwiAugments().catch(() => new Map<number, KiwiAugment>()),
    loadItemMap().catch(() => new Map<number, ItemInfo>()),
    loadChampionMap().catch(() => new Map<number, ChampionMeta>())
  ]);
  augmentMap.value = augments;
  itemMap.value = items;
  championMap.value = champions;
  void updateChampionIcon();
});

onUnmounted(() => {
  unsubscribe?.();
});
</script>

<style lang="less" scoped>
.recommend-overlay {
  width: 100vw;
  height: 100vh;
  display: flex;
  flex-direction: column;
  background: rgba(16, 19, 28, 0.94);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 10px;
  overflow: hidden;
  color: #d7dce6;
  font-size: 12px;
  user-select: none;
}

.ro-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  background: rgba(255, 255, 255, 0.04);
  -webkit-app-region: drag;

  .ro-champion-icon {
    width: 34px;
    height: 34px;
    border-radius: 6px;
    object-fit: cover;
    background: #10131c;
  }

  .ro-champion-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;

    .ro-champion-name {
      font-size: 13px;
      font-weight: 600;
      color: #f2f4f8;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .ro-mode {
      font-size: 11px;
      color: #8b93a7;
    }
  }

  .ro-header-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    -webkit-app-region: no-drag;

    .ro-action-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      border-radius: 6px;
      color: #aab2c3;
      cursor: pointer;

      &:hover {
        background: rgba(255, 255, 255, 0.08);
        color: #f2f4f8;
      }
    }
  }
}

.ro-settings {
  width: 220px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #1c2130;
  border: 1px solid rgba(255, 255, 255, 0.1);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4);
  -webkit-app-region: no-drag;

  .ro-setting-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;

    &:last-child {
      margin-bottom: 0;
    }

    &.ro-setting-row-full {
      justify-content: stretch;
    }

    .ro-setting-label {
      color: #aab2c3;
    }
  }
}

.ro-meta {
  padding: 4px 10px 6px;
  color: #8b93a7;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;

  .ro-meta-error {
    color: #e06c75;
  }

  .ro-meta-blitz {
    color: #61afef;
  }
}

.ro-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px 8px;
  -webkit-app-region: no-drag;

  .ro-tab {
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    color: #aab2c3;
    border-radius: 6px;
    padding: 3px 10px;
    font-size: 12px;
    cursor: pointer;

    &.active {
      background: #2a3450;
      border-color: #3d4c74;
      color: #f2f4f8;
    }
  }

  .ro-search {
    flex: 1;
    min-width: 90px;
  }
}

.ro-body {
  flex: 1;
  overflow-y: auto;
  padding: 0 6px 8px;
  -webkit-app-region: no-drag;

  &::-webkit-scrollbar {
    width: 8px;
  }

  &::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.14);
    border-radius: 4px;
  }
}

.ro-empty {
  padding: 24px 12px;
  text-align: center;
  color: #8b93a7;
}

.ro-group {
  margin-bottom: 6px;

  .ro-group-title {
    padding: 6px 6px 2px;
    color: #8b93a7;
    font-size: 11px;
  }
}

.ro-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px;
  border-radius: 6px;

  &:hover {
    background: rgba(255, 255, 255, 0.05);
  }

  .ro-grade {
    width: 22px;
    height: 22px;
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 5px;
    font-weight: 700;
    font-size: 12px;
    color: #10131c;

    &.grade-s {
      background: #f0c060;
    }

    &.grade-a {
      background: #c084fc;
    }

    &.grade-b {
      background: #60a5fa;
    }

    &.grade-c {
      background: #4ade80;
    }

    &.grade-d {
      background: #94a3b8;
    }

    &.grade-none {
      background: #3a4152;
      color: #8b93a7;
    }

    &.ro-grade-rank {
      background: #e06c75;
      color: #fff;
    }
  }

  .ro-icon {
    width: 26px;
    height: 26px;
    flex-shrink: 0;
    border-radius: 4px;
    object-fit: cover;
    background: #10131c;
    box-sizing: border-box;

    &.augment-prismatic {
      border: 1px solid transparent;
      border-image: linear-gradient(135deg, #e78fff, #8b05b0) 1;
      background-color: rgb(45, 37, 66);
    }

    &.augment-gold {
      border: 1px solid rgb(255, 183, 0);
      background-color: rgb(50, 37, 5);
    }

    &.augment-silver {
      border: 1px solid rgb(180, 180, 180);
      background-color: rgb(35, 35, 34);
    }

    &.augment-bronze {
      border: 1px solid rgb(205, 127, 50);
      background-color: rgb(50, 30, 15);
    }
  }

  .ro-name {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: #d7dce6;
  }

  .ro-tier {
    flex-shrink: 0;
    color: #8b93a7;
    font-size: 11px;
  }
}
</style>

<style lang="less">
/* 覆盖层是透明窗口：让页面背景透明，只露出面板本体 */
html,
body {
  background: transparent !important;
}
</style>
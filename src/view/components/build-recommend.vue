<template>
  <!-- 入口按钮（用户 2026-12-30 拍板：「改成按钮弹窗，不需要平铺在下边」）：
       放在皮肤抽屉顶栏的操作区，点开 a-modal 看推荐内容 -->
  <a-button class="br-trigger" size="small" @click="openModal">出装 / 符文推荐</a-button>

  <a-modal v-model:open="modalOpen" title="出装 / 符文推荐" :width="820" :footer="null">
    <div class="br-body">
      <div v-if="view" class="br-meta">
        {{ view.mode === 'aram' ? '海克斯大乱斗' : '召唤峡谷' }}
        <template v-if="view.patch"> · {{ view.patch }}</template>
      </div>

      <div v-if="loading" class="br-state">正在加载推荐数据…</div>
      <div v-else-if="error" class="br-state">
        {{ error }}
        <button class="br-retry" @click="load()">重新加载</button>
      </div>
      <template v-else-if="view">
        <!-- 海克斯大乱斗：装备分级 + 命运武器 -->
        <template v-if="view.mode === 'aram'">
          <div class="br-row">
            <span class="br-label">装备分级</span>
            <div class="br-items">
              <div
                v-for="item in view.items"
                :key="item.itemId"
                class="br-item"
                :title="`装备 ${item.itemId} · ${gradeLabel(item)}`"
              >
                <img :src="itemIcon(item.itemId)" loading="lazy" @error="hideIcon" />
                <span class="br-grade" :data-grade="item.grade ?? '-'">{{ item.grade ?? '-' }}</span>
              </div>
              <span v-if="view.items.length === 0" class="br-empty">无装备数据</span>
            </div>
          </div>
          <div v-if="view.weapons.length > 0" class="br-row">
            <span class="br-label">命运武器</span>
            <div class="br-items">
              <div
                v-for="weapon in view.weapons"
                :key="weapon.itemId"
                class="br-item"
                :title="`命运武器 #${weapon.rank}`"
              >
                <img :src="itemIcon(weapon.itemId)" loading="lazy" @error="hideIcon" />
                <span class="br-rank">{{ weapon.rank }}</span>
              </div>
            </div>
          </div>
        </template>

        <!-- 召唤峡谷：核心/出门/情境/技能/符文/加点 -->
        <template v-else>
          <div v-if="view.core.length > 0" class="br-row">
            <span class="br-label">核心</span>
            <div class="br-groups">
              <div
                v-for="(group, index) in view.core"
                :key="`core-${index}`"
                class="br-group"
                :title="`选择率 ${(group.pickRate * 100).toFixed(1)}% · 胜率 ${(group.winRate * 100).toFixed(1)}%`"
              >
                <img
                  v-for="id in group.itemIds"
                  :key="`${index}-${id}`"
                  :src="itemIcon(id)"
                  loading="lazy"
                  @error="hideIcon"
                />
              </div>
            </div>
          </div>
          <div v-if="view.starting.length > 0" class="br-row">
            <span class="br-label">出门</span>
            <div class="br-groups">
              <div
                v-for="(group, index) in view.starting"
                :key="`start-${index}`"
                class="br-group"
              >
                <img
                  v-for="id in group.itemIds"
                  :key="`${index}-${id}`"
                  :src="itemIcon(id)"
                  loading="lazy"
                  @error="hideIcon"
                />
              </div>
            </div>
          </div>
          <div v-if="view.situational.length > 0" class="br-row">
            <span class="br-label">情境</span>
            <div class="br-items">
              <div
                v-for="item in view.situational"
                :key="`situ-${item.itemId}`"
                class="br-item"
                :title="`选择率 ${(item.pickRate * 100).toFixed(1)}% · 胜率 ${(item.winRate * 100).toFixed(1)}%`"
              >
                <img :src="itemIcon(item.itemId)" loading="lazy" @error="hideIcon" />
              </div>
            </div>
          </div>
          <div v-if="view.spells.length > 0" class="br-row">
            <span class="br-label">技能</span>
            <div class="br-groups">
              <div
                v-for="(group, index) in view.spells"
                :key="`spell-${index}`"
                class="br-group"
              >
                <img
                  v-for="id in group.spellIds"
                  :key="`${index}-${id}`"
                  :src="spellIcon(id)"
                  loading="lazy"
                  @error="hideIcon"
                />
              </div>
            </div>
          </div>
          <div class="br-row">
            <span class="br-label">符文</span>
            <div class="br-items">
              <div
                v-if="view.keystone"
                class="br-item br-keystone"
                :title="`基石 · 选择率 ${(view.keystone.pickRate * 100).toFixed(1)}%`"
              >
                <img :src="runeIcon(view.keystone.runeId)" loading="lazy" @error="hideIcon" />
              </div>
              <div
                v-for="(rune, runeIndex) in view.runes.slice(0, 8)"
                :key="`rune-${runeIndex}-${rune.runeId}`"
                class="br-item"
                :title="`符文 ${rune.runeId} · 选择率 ${(rune.pickRate * 100).toFixed(1)}%`"
              >
                <img :src="runeIcon(rune.runeId)" loading="lazy" @error="hideIcon" />
              </div>
              <div
                v-for="shard in view.shards"
                :key="`shard-${shard.slot}`"
                class="br-item br-shard"
                :title="`${shardSlotLabel(shard.slot)}碎片`"
              >
                <img :src="runeIcon(shard.shardId)" loading="lazy" @error="hideIcon" />
              </div>
            </div>
          </div>
          <div v-if="view.skillOrder" class="br-row">
            <span class="br-label">加点</span>
            <span class="br-skill-order">{{ skillOrderText }}</span>
          </div>
        </template>
      </template>
    </div>
  </a-modal>
</template>

<script setup lang="ts">
  import { computed, ref, watch } from 'vue';
  import { recGetBuilds } from '@/utils/recommend/ipc';
  import type { BuildsView } from '@/utils/recommend/types';

  const props = defineProps<{ heroId: string }>();

  /** Blitz 静态资源基址：装备/符文/召唤师技能图标（与覆盖层 Logo 同一 CDN） */
  const CDN = 'https://blitz-cdn.blitz.gg';
  const itemIcon = (id: number) => `${CDN}/blitz/lol/item/${id}.webp`;
  const runeIcon = (id: number) => `${CDN}/runes/all/${id}.webp`;
  const spellIcon = (id: number) => `${CDN}/blitz/lol/summoner-spells/${id}.webp`;

  const modalOpen = ref(false);
  const view = ref<BuildsView | null>(null);
  const loading = ref(false);
  const error = ref('');
  let reqToken = 0;
  /** 当前 view 是哪个英雄的数据：弹窗打开时只补拉没拉过的，避免每个英雄都预拉一遍 */
  let loadedHeroId = '';

  const load = async () => {
    const id = Number(props.heroId);
    if (!Number.isFinite(id) || id <= 0) {
      view.value = null;
      loadedHeroId = '';
      return;
    }
    const token = ++reqToken;
    loadedHeroId = props.heroId;
    loading.value = true;
    error.value = '';
    try {
      const result = await recGetBuilds(id);
      if (token !== reqToken) return;
      view.value = result;
    } catch (loadError) {
      if (token !== reqToken) return;
      view.value = null;
      error.value = (loadError as Error)?.message ?? '加载失败';
    } finally {
      if (token === reqToken) loading.value = false;
    }
  };

  const openModal = () => {
    modalOpen.value = true;
    // 打开时才拉数据：没拉过、或已经切到别的英雄
    if (loadedHeroId !== props.heroId) {
      load();
    }
  };

  // 弹窗开着切英雄：立刻刷新
  watch(
    () => props.heroId,
    () => {
      if (modalOpen.value) load();
    }
  );

  /** 图标拉不到（CDN 改了路径等）就隐藏，不留碎图 */
  const hideIcon = (event: Event) => {
    (event.target as HTMLImageElement).style.visibility = 'hidden';
  };

  const gradeLabel = (item: { tier: number; grade: string | null }) =>
    item.grade ? `${item.grade} 级（tier ${item.tier}）` : `tier ${item.tier}`;

  const shardSlotLabel = (slot: string) =>
    slot === 'offense' ? '攻击力/法强' : slot === 'defense' ? '生命值/护甲' : '技能急速';

  const skillOrderText = computed(() => {
    const order = view.value?.skillOrder;
    if (!order) return '';
    const map: Record<number, string> = { 1: 'Q', 2: 'W', 3: 'E', 4: 'R' };
    return order.map((step) => map[step] ?? String(step)).join(' → ');
  });
</script>

<style scoped lang="less">
  @border-color: #2b3743;

  /* 入口按钮：跟抽屉顶栏其它操作按钮同一套深色样式 */
  .br-trigger {
    border-color: #334655;
    background: #18222c;
    color: #e7d9ad;
    font-weight: 700;

    &:hover {
      border-color: #78a85a;
      background: #1d2a21;
      color: #ffffff;
    }
  }

  .br-body {
    max-height: 62vh;
    overflow-y: auto;
    scrollbar-gutter: stable;

    &::-webkit-scrollbar {
      width: 6px;
    }
    &::-webkit-scrollbar-thumb {
      background: #384755;
      border-radius: 3px;
    }
  }

  .br-meta {
    color: #7f8b97;
    font-size: 12px;
    margin-bottom: 8px;
  }

  .br-state {
    color: #8fa0ad;
    font-size: 12px;
    padding: 6px 0;

    .br-retry {
      margin-left: 8px;
      border: 1px solid #5e8d3a;
      background: #15221b;
      color: #f2e6bb;
      border-radius: 3px;
      padding: 1px 8px;
      cursor: pointer;
    }
  }

  .br-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    margin-bottom: 8px;

    &:last-child {
      margin-bottom: 0;
    }
  }

  .br-label {
    flex: 0 0 44px;
    color: #d8c99b;
    font-size: 12px;
    font-weight: 700;
    line-height: 34px;
  }

  .br-items {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .br-item {
    position: relative;
    width: 34px;
    height: 34px;

    img {
      width: 100%;
      height: 100%;
      object-fit: contain;
      border: 1px solid #273541;
      border-radius: 4px;
      background: #151d25;
    }

    &.br-keystone img {
      border-color: #77b24b;
    }
  }

  .br-grade {
    position: absolute;
    right: -3px;
    bottom: -3px;
    min-width: 14px;
    padding: 0 2px;
    border-radius: 3px;
    font-size: 10px;
    font-weight: 700;
    text-align: center;
    color: #10161d;
    background: #5a6a75;

    &[data-grade='S'] {
      background: #e64553;
    }
    &[data-grade='A'] {
      background: #f0a03c;
    }
    &[data-grade='B'] {
      background: #e8d44d;
    }
    &[data-grade='C'] {
      background: #7fb24a;
    }
  }

  .br-rank {
    position: absolute;
    right: -3px;
    bottom: -3px;
    min-width: 14px;
    padding: 0 2px;
    border-radius: 3px;
    font-size: 10px;
    font-weight: 700;
    text-align: center;
    color: #10161d;
    background: #d8c99b;
  }

  .br-groups {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .br-group {
    display: flex;
    gap: 4px;

    img {
      width: 30px;
      height: 30px;
      object-fit: contain;
      border: 1px solid #273541;
      border-radius: 4px;
      background: #151d25;
    }
  }

  .br-skill-order {
    color: #cfd8e3;
    font-size: 12px;
    line-height: 34px;
    letter-spacing: 0.5px;
  }

  .br-empty {
    color: #7f8b97;
    font-size: 12px;
    line-height: 34px;
  }
</style>
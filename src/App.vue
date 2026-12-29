<template>
  <a-config-provider :locale="zhCN">
    <MainLayout v-if="!isOverlayRoute">
      <router-view></router-view>
    </MainLayout>
    <router-view v-else></router-view>
    <LogView v-if="!isOverlayRoute" ref="logRef"></LogView>
    <ConfigPage v-if="!isOverlayRoute"></ConfigPage>
  </a-config-provider>
</template>
<script setup lang="ts">
  import { computed } from 'vue';
  import zhCN from 'ant-design-vue/es/locale/zh_CN';
  import router from '@/router/router';
  import useGlobalRef from '@/hooks/use-global-ref';
  import LogView from '@/view/components/log-view.vue';
  import MainLayout from '@/components/main-layout.vue';
  import ConfigPage from '@/view/components/config-page.vue';

  const { logRef } = useGlobalRef();
  /**
   * 推荐覆盖层是独立透明窗口（#/recommend-overlay，见 electron/recommend/service.ts）：
   * 只渲染页面本体，不套主布局背景（#191d24），也不挂日志/设置组件。
   * hash 兜底：首帧路由还没确认时也别闪出主布局背景。
   */
  const isOverlayRoute = computed(
    () =>
      router.currentRoute.value.path === '/recommend-overlay' ||
      window.location.hash.startsWith('#/recommend-overlay')
  );
</script>

<style lang="less">
  @import '@/styles/style';
</style>

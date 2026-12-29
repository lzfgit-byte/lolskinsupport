import { createRouter, createWebHashHistory } from 'vue-router';
import type { App } from 'vue';
import { ref } from 'vue';

export interface RouterType {
  path?: string;
  key?: string;
  icon?: string;
  aliasZH?: string;
  force?: boolean;

  [T: string]: any;
}

export const routes = ref<RouterType[]>([]);
export const staticRoutes: RouterType[] = [
  {
    path: '/',
    name: 'hHome',
    aliasZH: 'hHome',
    showInMenu: true,
    component: () => import('@/view/main-page.vue'),
  },
  {
    path: '/match-history',
    name: 'matchHistory',
    aliasZH: '战绩查询',
    showInMenu: true,
    component: () => import('@/view/match-history/match-history-page.vue'),
  },
  {
    path: '/skin-in-use',
    name: 'skinInUse',
    aliasZH: '已使用的皮肤',
    showInMenu: true,
    component: () => import('@/view/skin-in-use/skin-in-use-page.vue'),
  },
  {
    // 海克斯大乱斗推荐覆盖层：独立透明窗口加载这个路由（见 electron/recommend/service.ts）
    path: '/recommend-overlay',
    name: 'recommendOverlay',
    aliasZH: '推荐覆盖层',
    showInMenu: false,
    component: () => import('@/view/recommend-overlay/overlay-page.vue'),
  },
];

const router = createRouter({
  history: createWebHashHistory(),
  routes: staticRoutes.map(({ path, name, component }) => ({ path, name, component })),
});

export default router;
const initRoute = async () => {};
export const registerRouter = (app: App) => {
  app.use(router);
};

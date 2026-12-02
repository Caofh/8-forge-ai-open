import { createRouter, createWebHistory } from 'vue-router'
import { PUBLIC_PATH } from '@/config'
import { ensureSession, isSuperAdmin, session } from '@/stores/session'

/**
 * 路由表。
 *
 * 现在只有一个业务页面（插件市场的技能 / MCP 管理），所以结构做得很轻：
 *   /plugin-market → 唯一的管理页
 *   /403           → 已登录但不是超管
 *   /login         → 登录中的中转页（跳 SSO 前给用户一个「正在登录」的解释）
 *
 * 业务路由的 meta 里带 `requiresSuperAdmin`，由下面的守卫统一执行。
 * 后续要加页面（例如用户管理、文档管理）时照抄这个 meta 即可，守卫不用改。
 */

const router = createRouter({
  history: createWebHistory(PUBLIC_PATH || '/'),
  routes: [
    {
      path: '/',
      redirect: '/plugin-market',
    },
    {
      path: '/plugin-market',
      name: 'plugin-market',
      component: () => import('@/views/plugin-market/PluginMarketView.vue'),
      meta: { title: '插件市场管理', requiresSuperAdmin: true },
    },
    {
      path: '/403',
      name: 'forbidden',
      component: () => import('@/views/ForbiddenView.vue'),
      meta: { title: '无权限' },
    },
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/LoginRedirectView.vue'),
      meta: { title: '正在登录' },
    },
    {
      path: '/:pathMatch(.*)*',
      redirect: '/plugin-market',
    },
  ],
})

router.beforeEach(async (to) => {
  if (!to.meta.requiresSuperAdmin) return true

  await ensureSession()

  // 一种必须在这里拦的情况：**已登录但不是超管**。
  // 不拦的话页面会渲染出来再报无权限，用户能看到骨架却点不动任何东西。
  // 其余状态（checking / anonymous / error）交给页面自己表达：
  // anonymous 时页面已经在跳 SSO，error 时页面给出重试按钮。
  if (session.status === 'ready' && !isSuperAdmin.value) {
    return { name: 'forbidden', query: to.fullPath === '/' ? undefined : { from: to.fullPath } }
  }

  return true
})

router.afterEach((to) => {
  const title = typeof to.meta.title === 'string' ? to.meta.title : ''
  document.title = title ? `${title} · 8-forge-ai 管理后台` : '8-forge-ai 管理后台'
})

export default router

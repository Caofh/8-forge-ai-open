<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { WarningFilled } from '@element-plus/icons-vue'
import { retrySession, session } from '@/stores/session'
import { redirectToSso } from '@/service/sso'
import AppHeader from '@/components/layout/AppHeader.vue'

/**
 * 页面外壳。
 *
 * 三层：
 *   1. 登录态异常（error / checking）时拦在最外层显示状态页 —— 没有有效身份时，
 *      任何业务页面都渲染不出有意义的内容，硬渲染只会刷出一堆「请求失败」的报错。
 *   2. 业务路由（要求超管）配顶栏。
 *   3. 其余（403 / 登录中转）按各自页面自己的布局来。
 *
 * 权限判断本身在 router/index.ts 的守卫里，这里只负责表达「正在进行 / 出了什么问题」。
 */
const route = useRoute()

const showHeader = computed(() => {
  if (route.meta.requiresSuperAdmin) return true
  // 无权限页：用户其实已经登录了，给顶栏让他能退出换账号
  return route.name === 'forbidden' && session.status === 'ready'
})

/** 只有在业务路由上才拦登录态：403 / 登录中转页自己会处理 */
const blocking = computed(() => {
  if (!route.meta.requiresSuperAdmin) return false
  return session.status === 'error' || session.status === 'checking'
})

const isError = computed(() => session.status === 'error')
</script>

<template>
  <div class="app-shell">
    <AppHeader v-if="showHeader" />

    <main class="app-main" :class="{ 'app-main--with-header': showHeader }">
      <!-- 登录态异常 / 校验中：挡住业务页面，给明确的下一步 -->
      <div v-if="blocking" class="session-state">
        <div class="session-state__card">
          <template v-if="isError">
            <el-icon class="session-state__icon session-state__icon--error"><WarningFilled /></el-icon>
            <h1 class="session-state__title">获取登录信息失败</h1>
            <p class="session-state__desc">{{ session.error || '接口没有返回预期结果，可能是网络问题。' }}</p>
            <p class="session-state__hint">
              这一步失败<strong>不代表你被踢下线</strong>，本地登录态还在。重试通常就能恢复。
            </p>
            <div class="session-state__actions">
              <el-button type="primary" @click="retrySession">重试</el-button>
              <el-button @click="redirectToSso">重新登录</el-button>
            </div>
          </template>

          <template v-else>
            <div class="session-state__spinner" />
            <h1 class="session-state__title">正在校验登录状态</h1>
            <p class="session-state__desc">正在向服务端确认你的账号与权限，请稍候…</p>
          </template>
        </div>
      </div>

      <RouterView v-else />
    </main>
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background: var(--bg-base);
}

.app-main {
  flex: 1;
  min-width: 0;
}

.app-main--with-header {
  padding-top: 60px;
}

.session-state {
  min-height: calc(100vh - 60px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 20px;
}

.session-state__card {
  width: 100%;
  max-width: 480px;
  padding: 36px 32px 30px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
  text-align: center;
}

.session-state__icon {
  width: 46px;
  height: 46px;
  border-radius: 50%;
  font-size: 22px;
  margin-bottom: 14px;
}

.session-state__icon--error {
  background: rgba(230, 162, 60, 0.14);
  color: #d48806;
}

.session-state__title {
  margin: 0 0 10px;
  font-size: 18px;
  font-weight: 600;
  color: var(--text-heading);
}

.session-state__desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.75;
  color: var(--text-secondary);
  word-break: break-word;
}

.session-state__hint {
  margin: 12px 0 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-muted);
}

.session-state__actions {
  display: flex;
  justify-content: center;
  gap: 10px;
  margin-top: 22px;
}

.session-state__spinner {
  width: 30px;
  height: 30px;
  margin: 0 auto 16px;
  border-radius: 50%;
  border: 2.5px solid rgba(158, 142, 122, 0.22);
  border-top-color: var(--brand);
  animation: session-spin 0.8s linear infinite;
}

@keyframes session-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>

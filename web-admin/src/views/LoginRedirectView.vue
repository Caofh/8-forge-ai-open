<script setup lang="ts">
import { onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { SSO_SYSTEM_NAME } from '@/config'
import { buildSsoUrl } from '@/service/sso'

/**
 * 登录中转页。
 *
 * 出现在「本地没有 token、需要去统一登录页」的瞬间：给了用户一句解释，
 * 而不是让他看到一个空白页/闪一下的后台。
 *
 * 这里用 location.replace 同时把中转页从历史记录里换掉 —— 用户从 SSO 回来、
 * 点浏览器「后退」时，不应该再看到这个「正在跳转」的页面。
 */
const route = useRoute()

onMounted(() => {
  // 回跳目标：优先用 query 里带的 redirect，其次回到首页（守卫会再引导到具体页面）
  const redirect = typeof route.query.redirect === 'string' ? route.query.redirect : ''
  const target = redirect || window.location.origin + window.location.pathname
  window.location.replace(buildSsoUrl(target))
})
</script>

<template>
  <div class="login-redirect">
    <div class="login-redirect__card">
      <div class="login-redirect__spinner" />
      <h1 class="login-redirect__title">正在跳转统一登录</h1>
      <p class="login-redirect__desc">
        即将进入「{{ SSO_SYSTEM_NAME }}」的登录页，登录成功后会自动回到这里。
      </p>
      <p class="login-redirect__hint">如果 5 秒内没有自动跳转，请检查浏览器是否拦截了跳转。</p>
    </div>
  </div>
</template>

<style scoped>
.login-redirect {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 20px;
  background: var(--bg-base);
}

.login-redirect__card {
  width: 100%;
  max-width: 420px;
  padding: 36px 32px 30px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
  text-align: center;
}

.login-redirect__spinner {
  width: 30px;
  height: 30px;
  margin: 0 auto 16px;
  border-radius: 50%;
  border: 2.5px solid rgba(158, 142, 122, 0.22);
  border-top-color: var(--brand);
  animation: login-spin 0.8s linear infinite;
}

.login-redirect__title {
  margin: 0 0 10px;
  font-size: 17px;
  font-weight: 600;
  color: var(--text-heading);
}

.login-redirect__desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.75;
  color: var(--text-secondary);
}

.login-redirect__hint {
  margin: 14px 0 0;
  font-size: 12px;
  color: var(--text-muted);
}

@keyframes login-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>

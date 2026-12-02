<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Lock } from '@element-plus/icons-vue'
import { roleText, session } from '@/stores/session'
import { logout } from '@/service/sso'

/**
 * 无权限页。
 *
 * 需要单独一页的原因：非超管是**已经登录成功**的用户，
 * 直接把他踢回 SSO 会形成一个死循环（登录 → 回来 → 还是没有权限 → 再登录）。
 * 这里给明确解释 + 一个「换个账号」的出口。
 */
const route = useRoute()
const router = useRouter()

const user = computed(() => session.user)

const accountText = computed(() => {
  const current = user.value
  if (!current) return '未知账号'
  return current.nickname || current.email || `uid ${current.uid}`
})

const from = computed(() => (typeof route.query.from === 'string' ? route.query.from : ''))
</script>

<template>
  <div class="forbidden">
    <div class="forbidden__card">
      <el-icon class="forbidden__icon"><Lock /></el-icon>
      <h1 class="forbidden__title">没有访问权限</h1>
      <p class="forbidden__desc">
        管理后台只对<strong>超级管理员（role = 1）</strong>开放。
        当前账号 <span class="forbidden__account">{{ accountText }}</span> 的角色是
        <el-tag size="small" type="info" effect="plain">{{ roleText }}</el-tag>。
      </p>

      <p v-if="from" class="forbidden__from">
        你尝试访问的是：<code>{{ from }}</code>
      </p>

      <div class="forbidden__actions">
        <el-button type="primary" @click="logout">换个账号登录</el-button>
        <el-button @click="router.replace('/plugin-market')">重新检查权限</el-button>
      </div>

      <p class="forbidden__tip">
        如果你确认自己应该是超级管理员，请联系管理员在用户表里把
        <code>role</code> 改为 <code>1</code>。
      </p>
    </div>
  </div>
</template>

<style scoped>
.forbidden {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 20px;
  background: var(--bg-base);
}

.forbidden__card {
  width: 100%;
  max-width: 520px;
  padding: 40px 36px 32px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
  text-align: center;
}

.forbidden__icon {
  width: 48px;
  height: 48px;
  border-radius: 50%;
  background: var(--brand-soft);
  color: var(--brand-strong);
  font-size: 22px;
  margin-bottom: 16px;
}

.forbidden__title {
  margin: 0 0 12px;
  font-size: 20px;
  font-weight: 600;
  color: var(--text-heading);
}

.forbidden__desc {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.85;
  color: var(--text-secondary);
}

.forbidden__account {
  font-weight: 600;
  color: var(--text-heading);
}

.forbidden__from {
  margin: 14px 0 0;
  font-size: 12.5px;
  color: var(--text-muted);
}

.forbidden__from code,
.forbidden__tip code {
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(158, 142, 122, 0.14);
}

.forbidden__actions {
  display: flex;
  justify-content: center;
  gap: 10px;
  margin: 26px 0 20px;
}

.forbidden__tip {
  margin: 0;
  padding-top: 18px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  line-height: 1.8;
  color: var(--text-muted);
}
</style>

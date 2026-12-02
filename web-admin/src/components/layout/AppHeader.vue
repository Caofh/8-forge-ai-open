<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessageBox } from 'element-plus'
import { SwitchButton, User } from '@element-plus/icons-vue'
import { APP_TITLE, MOCK_ENABLED } from '@/config'
import { isSuperAdmin, roleText, session } from '@/stores/session'
import { logout } from '@/service/sso'
import { clearToken } from '@/service/token'

/**
 * 顶栏：系统名 + 当前登录人 + 角色 + 退出登录。
 *
 * 角色是这里唯一有「业务含义」的信息：非超管连页面都进不来（路由守卫拦掉了），
 * 但把角色显示出来仍然有价值 —— 运营报「我进不去」时，截图就能看出是不是权限问题。
 */
const route = useRoute()
const router = useRouter()

const user = computed(() => session.user)
const displayName = computed(() => {
  const current = user.value
  if (!current) return '未登录'
  return current.nickname || current.email || (current.uid ? `uid ${current.uid}` : '未知用户')
})

const avatarText = computed(() => displayName.value.slice(0, 1).toUpperCase())

async function handleLogout() {
  try {
    await ElMessageBox.confirm('退出后需要重新通过统一登录页登录，确定退出吗？', '退出登录', {
      confirmButtonText: '退出登录',
      cancelButtonText: '取消',
      type: 'warning',
    })
  } catch {
    // 点了取消
    return
  }

  clearToken()
  logout()
}
</script>

<template>
  <header class="app-header">
    <div class="app-header__inner">
      <div class="brand" @click="router.push('/plugin-market')">
        <span class="brand__mark">8</span>
        <span class="brand__name">{{ APP_TITLE }}</span>
        <span v-if="MOCK_ENABLED" class="brand__mock">Mock 模式</span>
      </div>

      <nav class="nav">
        <RouterLink to="/plugin-market" class="nav__link" active-class="nav__link--active">
          插件市场
        </RouterLink>
      </nav>

      <div class="account">
        <el-tooltip :content="`${roleText}${user?.email ? ` · ${user.email}` : ''}`" placement="bottom">
          <div class="account__identity">
            <span class="account__avatar">
              <el-icon><User /></el-icon>
            </span>
            <span class="account__name">{{ displayName }}</span>
            <el-tag v-if="isSuperAdmin" size="small" type="warning" effect="light">超管</el-tag>
          </div>
        </el-tooltip>

        <el-button link :icon="SwitchButton" class="account__logout" @click="handleLogout">
          退出
        </el-button>
      </div>
    </div>
  </header>
</template>

<style scoped>
.app-header {
  position: fixed;
  inset: 0 0 auto 0;
  height: 60px;
  z-index: 100;
  background: rgba(251, 249, 245, 0.86);
  backdrop-filter: saturate(160%) blur(12px);
  border-bottom: 1px solid var(--border);
}

.app-header__inner {
  max-width: 1360px;
  height: 100%;
  margin: 0 auto;
  padding: 0 24px;
  display: flex;
  align-items: center;
  gap: 28px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 9px;
  cursor: pointer;
  user-select: none;
}

.brand__mark {
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: linear-gradient(135deg, #c9a97f, #a9855c);
  color: #fff;
  font-weight: 700;
  font-size: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.brand__name {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--text-heading);
  letter-spacing: 0.2px;
}

.brand__mock {
  font-size: 11px;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 4px;
  color: #b06a2c;
  background: rgba(240, 173, 78, 0.16);
  border: 1px solid rgba(240, 173, 78, 0.35);
}

.nav {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
}

.nav__link {
  font-size: 13.5px;
  color: var(--text-secondary);
  padding: 6px 12px;
  border-radius: 8px;
  transition: background 0.15s ease, color 0.15s ease;
}

.nav__link:hover {
  background: rgba(158, 142, 122, 0.1);
  color: var(--text-heading);
}

.nav__link--active {
  color: var(--brand-strong);
  background: var(--brand-soft);
  font-weight: 600;
}

.account {
  display: flex;
  align-items: center;
  gap: 10px;
}

.account__identity {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px 4px 4px;
  border-radius: 999px;
  background: rgba(158, 142, 122, 0.08);
  cursor: default;
}

.account__avatar {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--surface);
  border: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--brand-strong);
  font-size: 12px;
}

.account__name {
  font-size: 13px;
  color: var(--text);
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.account__logout {
  font-size: 13px;
  color: var(--text-muted);
}

.account__logout:hover {
  color: #c45656;
}
</style>

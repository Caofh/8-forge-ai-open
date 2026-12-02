import { computed, reactive, readonly } from 'vue'
import { fetchCurrentUser } from '@/api/user'
import { ROLE_SUPER_ADMIN } from '@/config'
import { consumeTokenFromUrl, getToken } from '@/service/token'
import { redirectToSso } from '@/service/sso'
import type { AdminUser } from '@/types/market'

/**
 * 全局登录态（一个极简的响应式单例，不引入 pinia）。
 *
 * 状态机：
 *   idle      —— 还没开始校验（首屏、或刷新后）
 *   checking  —— 正在向服务端确认 token 是否有效
 *   ready     —— 已确认登录，user 里带 role
 *   anonymous —— 没 token / token 无效（此时会跳 SSO，页面通常看不到这个状态）
 *   error     —— 网络或服务端异常（**不能**当成未登录处理，否则会无限跳登录页）
 *
 * 「ready 但 role != 1」不算登录失败 —— 用户是登录着的，只是没有超管权限，
 * 页面要给出明确的「无权访问」而不是把他踢回登录页反复登录。
 */

export type SessionStatus = 'idle' | 'checking' | 'ready' | 'anonymous' | 'error'

interface SessionState {
  status: SessionStatus
  user: AdminUser | null
  error: string
}

const state = reactive<SessionState>({
  status: 'idle',
  user: null,
  error: '',
})

/** 同一个时刻只允许有一次校验（路由守卫 + 组件挂载可能同时触发） */
let pending: Promise<boolean> | null = null

/** 角色归一化：接口可能返回 '1' / 1，统一按字符串比较 */
function normalizeRole(role: unknown): string {
  return role === null || role === undefined ? '' : String(role).trim()
}

/** 是否超级管理员（只有超管能进后台） */
export const isSuperAdmin = computed(() => normalizeRole(state.user?.role) === ROLE_SUPER_ADMIN)

export const roleText = computed(() => {
  const role = normalizeRole(state.user?.role)
  if (role === ROLE_SUPER_ADMIN) return '超级管理员'
  if (role === '') return '未知角色'
  return `普通用户（role=${role}）`
})

/**
 * 确保登录态可用。返回 true 表示「已登录且是超管」。
 *
 * 返回 false 的三种情况互斥，调用方按 state.status 区分即可。
 */
export async function ensureSession(): Promise<boolean> {
  if (state.status === 'ready') return isSuperAdmin.value
  if (pending) return pending

  pending = (async () => {
    // SSO 回跳时 token 在地址栏上，先接住并抹掉
    consumeTokenFromUrl()

    if (!getToken()) {
      state.status = 'anonymous'
      redirectToSso()
      return false
    }

    state.status = 'checking'
    state.error = ''

    try {
      const user = await fetchCurrentUser()

      // token 能解密但查不到人：服务端返回 {}。当作未登录，重新走一次 SSO
      const hasIdentity = user && (user.uid !== undefined && user.uid !== null && String(user.uid) !== '')
      if (!hasIdentity) {
        state.status = 'anonymous'
        redirectToSso()
        return false
      }

      state.user = user
      state.status = 'ready'
      return isSuperAdmin.value
    } catch (error) {
      // 网络异常 / 服务端 5xx：保持当前页面并给出重试入口，不能跳登录页
      state.status = 'error'
      state.error = error instanceof Error ? error.message : '获取登录信息失败'
      return false
    } finally {
      pending = null
    }
  })()

  return pending
}

/** 重新校验（「重试」按钮用） */
export async function retrySession(): Promise<boolean> {
  state.status = 'idle'
  state.user = null
  state.error = ''
  return ensureSession()
}

/** 登录态被清空（退出登录后由路由跳转，这里只做本地清理） */
export function resetSession(): void {
  state.status = 'idle'
  state.user = null
  state.error = ''
}

export const session = readonly(state)

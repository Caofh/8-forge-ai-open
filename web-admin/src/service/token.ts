import { MOCK_ENABLED } from '@/config'

/**
 * 登录态（SSO token）的本地存取。
 *
 * 与服务端的约定保持一致：token 放在请求头 `token` 里（不是 Authorization），
 * 服务端用 AES 解出 uid 后再查 user 表 —— 见 服务端/服务端的 tokenParse 中间件。
 *
 * 为什么用 localStorage 而不是 cookie：SSO 回跳地址带的是 `?token=xxx`，
 * 后台是纯静态站点、没有同域后端，cookie 的 path/domain 不好统一；localStorage 更省事，
 * 并且退出登录时能一次清干净。
 */

const TOKEN_KEY = '8forge_admin_token'

export function getToken(): string {
  if (MOCK_ENABLED) return 'mock-token'
  try {
    return localStorage.getItem(TOKEN_KEY) || ''
  } catch {
    // 隐私模式 / 存储被禁用时不要让整个页面崩掉，退化成「未登录」
    return ''
  }
}

export function setToken(token: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token)
  } catch {
    // 同上：存不进去就当作未登录，SSO 会重新回跳一次
  }
}

export function clearToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY)
  } catch {
    // ignore
  }
}

/**
 * 消费 SSO 回跳带到地址栏上的 `?token=`。
 *
 * 取到之后立刻写进 localStorage 并把参数从地址栏抹掉（qingwu-management 的
 * App.vue 也是这么处理的）：token 留在地址栏里会被复制、被截图、被浏览器历史记录带走。
 */
export function consumeTokenFromUrl(): string {
  if (typeof window === 'undefined') return ''

  const url = new URL(window.location.href)
  const token = url.searchParams.get('token') || ''
  if (!token) return ''

  setToken(token)
  url.searchParams.delete('token')

  const search = url.searchParams.toString()
  window.history.replaceState(null, '', `${url.pathname}${search ? `?${search}` : ''}${url.hash}`)

  return token
}

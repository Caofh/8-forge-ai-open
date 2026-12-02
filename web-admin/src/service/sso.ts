import { SSO_LOGIN_URL, SSO_SYSTEM_NAME } from '@/config'
import { clearToken } from './token'

/**
 * 单点登录（SSO）。
 *
 * 与 SSO 统一登录页约定同一套协议：
 *   跳转到 `${SSO_LOGIN_URL}?redirectUrl=<回跳地址>&systemName=<系统名>`
 * 登录成功后 SSO 会把 token 拼回 redirectUrl：`<redirectUrl>?token=xxx`，
 * 由 token.ts 的 consumeTokenFromUrl 接住。
 *
 * 两个注意点：
 * 1. redirectUrl 必须是**当前页面的完整地址**，而不是写死的首页 —— 用户深链进某个
 *    页面被踢去登录后，应该回到那个页面，而不是回到首页再自己点一遍。
 * 2. 地址栏上已有的 query 参数要保留（例如部署在子路径时的定位参数），
 *    只追加 token，避免把 redirectUrl 本身弄坏。
 */
export function buildSsoUrl(redirectUrl?: string): string {
  const target = redirectUrl || window.location.href
  const url = new URL(SSO_LOGIN_URL)
  url.searchParams.set('redirectUrl', target)
  url.searchParams.set('systemName', SSO_SYSTEM_NAME)
  return url.toString()
}

/** 跳转到统一登录页 */
export function redirectToSso(): void {
  window.location.replace(buildSsoUrl())
}

/** 退出登录：清掉本地 token 后再走一次 SSO（SSO 侧会重新要求登录） */
export function logout(): void {
  clearToken()
  redirectToSso()
}

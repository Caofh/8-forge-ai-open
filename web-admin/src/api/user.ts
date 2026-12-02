import { request } from '@/service/http'
import { MOCK_ENABLED } from '@/config'
import { mockUser } from './mock'
import type { AdminUser } from '@/types/market'

/**
 * 当前登录用户信息。
 *
 * 对应服务端：GET /tpCli/user/getUserInfo（路由上挂了 tokenParse）
 * 服务端从 header.token 里解出 uid，再按 uid 查 user 表，返回的数据里带 role：
 *   role = '1' → 超级管理员（唯一有权限进管理后台的角色）
 *   role = '2' → 普通用户
 *
 * 注意：这个接口也是**判断登录态是否有效**的唯一手段 —— token 是 AES 密文，
 * 前端无法自行校验，只能靠服务端解出 uid 后能不能查到人；查不到时返回的 data 是 {}。
 */
export async function fetchCurrentUser(): Promise<AdminUser> {
  if (MOCK_ENABLED) return { ...mockUser }

  const data = await request<AdminUser>({
    url: '/tpCli/user/getUserInfo',
    method: 'get',
  })
  return data || {}
}

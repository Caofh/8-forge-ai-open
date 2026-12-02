/**
 * 管理后台的运行时配置。
 *
 * 全部来自 .env.* 文件（vite 会把 `VITE_` 前缀的变量注入 import.meta.env），
 * 这里只做「缺省值兜底 + 统一出口」，业务代码不要再直接读 import.meta.env。
 */

const env = import.meta.env

/** 后台名称（登录页、侧边栏、浏览器标题共用） */
export const APP_TITLE = '8-forge-ai 管理后台'

/** 子路径部署用：同时作为 vite base 与 vue-router 的 history base */
export const PUBLIC_PATH = (env.VITE_PUBLIC_PATH || '/').replace(/\/+$/, '') || ''

/** 服务端根地址（所有业务接口的 baseURL） */
export const API_BASE = (env.VITE_API_BASE || 'https://api.your-domain.example.com').replace(/\/+$/, '')

/** 统一登录页地址（SSO） */
export const SSO_LOGIN_URL = env.VITE_SSO_LOGIN_URL || 'https://your-domain.example.com/sso/login'

/** 登录页上展示的系统名，告诉用户「这次登录的是哪个系统」 */
export const SSO_SYSTEM_NAME = env.VITE_SSO_SYSTEM_NAME || APP_TITLE

/**
 * 本地 mock 开关。
 *
 * true 时完全不请求线上接口：登录态、列表、增删改都在内存里完成，
 * 只用于「想先看界面 / 没有可用的 token」的场景（例如 `VITE_ADMIN_MOCK=true pnpm dev`）。
 * 生产构建里不要打开 —— 后端校验缺失的情况下，任何人打开页面都能看到一个能点的后台。
 */
export const MOCK_ENABLED = String(env.VITE_ADMIN_MOCK || '').toLowerCase() === 'true'

/** mock 模式下模拟出来的角色（用来预览「非超管」的拦截页） */
export const MOCK_ROLE = String(env.VITE_ADMIN_MOCK_ROLE || '1')

/** 超级管理员角色值：服务端 user.role 是字符串，'1' 表示超管，'2' 为普通用户 */
export const ROLE_SUPER_ADMIN = '1'

import axios, { type AxiosRequestConfig } from 'axios'
import { API_BASE } from '@/config'
import { getToken } from './token'
import { redirectToSso } from './sso'

/**
 * 服务端的统一响应包（见 服务端统一响应包装 `outFormat`）：
 *   { code: 200, status: 'success', msg: '请求成功', data: ..., update_time: 1700000000000 }
 * 失败时 code=500 / status='fail'，msg 是给人看的中文原因。
 */
interface ApiEnvelope<T> {
  code?: number
  status?: string
  msg?: string
  data?: T
}

const http = axios.create({
  baseURL: API_BASE,
  timeout: 20000,
  headers: {
    'content-type': 'application/json',
  },
})

http.interceptors.request.use((config) => {
  const token = getToken()
  if (token) config.headers.token = token
  return config
})

/** 判断是不是「登录态失效」这一类错误：tokenParse 中间件固定返回这句 */
function isAuthError(message: string): boolean {
  return message.includes('token')
}

/** 登录态失效：清掉本地登录信息，重新走 SSO（不抛错，页面会被跳走） */
let redirecting = false
function handleAuthFailure(): void {
  if (redirecting) return
  redirecting = true
  setTimeout(() => {
    redirectToSso()
  }, 0)
}

/**
 * 发一次请求并拆包。
 *
 * 之所以自己拆包而不在拦截器里 return response.data：调用方要拿到的是**业务数据**
 * （data.list / data.total / 插入结果），而不是每一层都写一遍 `res.data.data`。
 * 失败统一抛 Error(msg)，让页面用 try/catch + ElMessage 呈现真实原因。
 */
export async function request<T>(config: AxiosRequestConfig): Promise<T> {
  let response
  try {
    response = await http.request<ApiEnvelope<T>>(config)
  } catch (error) {
    const err = error as { response?: { status?: number; data?: ApiEnvelope<T> }; message?: string }
    const status = err.response?.status
    const body = err.response?.data
    const msg = body?.msg || (status ? `请求失败（HTTP ${status}）` : err.message || '网络异常，请检查网络后重试')
    throw new Error(msg)
  }

  const body = response.data
  if (!body || typeof body !== 'object') {
    throw new Error('接口返回格式异常')
  }

  if (body.code !== 200 || body.status === 'fail') {
    const msg = body.msg || '请求失败'
    if (isAuthError(msg)) {
      handleAuthFailure()
      throw new Error('登录已过期，正在跳转登录页')
    }
    throw new Error(msg)
  }

  return (body.data ?? null) as T
}

export { http }

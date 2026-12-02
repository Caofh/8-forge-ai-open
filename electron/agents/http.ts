import { net } from 'electron'

/**
 * agent / 模型请求统一使用的 fetch。
 *
 * ── 为什么不能用全局 fetch ────────────────────────────────────────────────
 * 主进程里的全局 `fetch` 是 Node（undici）自带的实现，它只信任 Node 打包进来的
 * Mozilla 根证书列表，**完全不看 macOS 钥匙串**。而当网络在链路中间做了 TLS
 * 卸载（企业代理、网关审计等常见做法）时，目标域名实际解析到一台内网机器，
 * 返回的是由企业自建 CA 签发、而不是公网 CA 签发的证书：
 *
 *   depth=2 C=CN, O=Example Corp, CN=Example Root CA
 *   depth=0 C=CN, O=example, CN=egress_proxy
 *
 * 这个根证书只装在系统钥匙串里，所以同一条请求三种结果：
 *
 *   curl                        → 200（走系统证书）
 *   node -e "fetch(...)"        → fetch failed
 *                                 cause: UNABLE_TO_GET_ISSUER_CERT_LOCALLY
 *   Electron net.fetch(...)     → 200（Chromium 网络栈，读系统钥匙串）
 *
 * 界面上那句「模型返回错误：fetch failed」就是这里的 TLS 校验失败 —— 请求压根
 * 没发出去，所以模型调用日志里 httpStatus 是空的。与 API Key、Model ID、Base URL
 * 都无关（同一个 Key 手敲 curl 是成功的）。
 *
 * ── 为什么选 net.fetch 而不是给 undici 塞自定义 CA ────────────────────────
 * 后者要用 security 命令把钥匙串里的证书导出来、拼成 CA 列表再换全局 dispatcher，
 * 既多了进程调用，又会在系统证书轮换后失效。而 Chromium 网络栈本来就和系统证书
 * 库联动，Electron 内部模块（如 skill-market.ts 下载 skill 包）早就是这么做的。
 *
 * 已验证行为一致：流式 SSE 分块、AbortSignal 中止、非流式 json。
 */
export const agentFetch = ((
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  // net.fetch 只接受字符串或 Request，URL 对象要先转字符串，否则会被当成非法入参。
  const target = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : input
  return net
    .fetch(
      target as Parameters<typeof net.fetch>[0],
      init as Parameters<typeof net.fetch>[1],
    )
    .catch((error: unknown) => {
      // 用户主动停止不是错误：原样抛回，上层据此显示「已停止」。
      if (init?.signal?.aborted) throw error
      throw describeNetworkError(error)
    })
}) as typeof fetch

/**
 * Chromium 网络栈的失败码 → 原来的 undici 文案。
 *
 * 换栈之后错误原文变成了 `net::ERR_*`，而 service.ts 里的重试判定
 *（isRetryableVisionFailure / isTransientCodeReviewNetworkError / isModelTurnTimeoutError）
 * 都是按 undici 的措辞（`fetch failed`、`econnreset`、`socket hang up`…）写的。
 * 若不翻译，同一次断流原本会自动重试，现在会直接失败在用户面前。
 *
 * 因此这里把可重试的链路错误统一改写成 `fetch failed (...)`：
 * 既保住既有判定的关键词，又带上 Chromium 的真实错误码（便于排查）。
 * 证书类错误**不重试**（重试结果必然相同），原文措辞单独给出可操作提示。
 */
const CERT_ERROR_HINT: Record<string, string> = {
  'net::ERR_CERT_AUTHORITY_INVALID': '服务端证书不受系统信任，请检查公司代理证书是否已装入系统钥匙串',
  'net::ERR_CERT_COMMON_NAME_INVALID': '证书域名不匹配，请检查是否被代理拦截',
  'net::ERR_CERT_DATE_INVALID': '证书已过期或系统时间不正确',
  'net::ERR_SSL_PROTOCOL_ERROR': 'TLS 握手失败，可能是代理或防火墙拦截了该域名',
}

/** 判定为「瞬时、值得重试」的 Chromium 链路错误码。 */
const TRANSIENT_NET_ERRORS = [
  'net::ERR_CONNECTION_RESET',
  'net::ERR_CONNECTION_CLOSED',
  'net::ERR_CONNECTION_ABORTED',
  'net::ERR_CONNECTION_REFUSED',
  'net::ERR_EMPTY_RESPONSE',
  'net::ERR_NETWORK_CHANGED',
  'net::ERR_INTERNET_DISCONNECTED',
  'net::ERR_TIMED_OUT',
  'net::ERR_NAME_NOT_RESOLVED',
  'net::ERR_NAME_RESOLUTION_FAILED',
  'net::ERR_QUIC_PROTOCOL_ERROR',
  'net::ERR_HTTP2_PROTOCOL_ERROR',
  'net::ERR_CONTENT_LENGTH_MISMATCH',
  'net::ERR_INCOMPLETE_CHUNKED_ENCODING',
]

function describeNetworkError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return error

  // 证书类：不重试，直接给出可操作提示（重试只会让用户多等三倍时间）。
  const certCode = Object.keys(CERT_ERROR_HINT).find((key) => message.includes(key))
  if (certCode) {
    const wrapped = new Error(`${certCode}：${CERT_ERROR_HINT[certCode]}`)
    if (error instanceof Error) wrapped.stack = error.stack
    return wrapped
  }

  // 链路类：改写成 undici 的措辞，让上层的自动重试判定继续生效。
  const transientCode = TRANSIENT_NET_ERRORS.find((key) => message.includes(key))
  if (transientCode) {
    const wrapped = new Error(`fetch failed (${transientCode})`)
    if (error instanceof Error) wrapped.stack = error.stack
    return wrapped
  }

  return withNetworkCause(error)
}

/**
 * HTTP 状态的可读文案，用来替代 `res.statusText`。
 *
 * Chromium 网络栈走 HTTP/2 时**没有状态行**，`statusText` 恒为空串（已实测：
 * 同一个 401 响应，`res.statusText` 是 `""`）。而原有代码大量用
 * `throw new Error(res.statusText)` 拼文案，直接换 fetch 之后会变成
 * 「模型返回错误：」这种后面什么都没有的怪提示。
 */
export function httpStatusLabel(res: Response): string {
  const text = (res.statusText || '').trim()
  return text ? `HTTP ${res.status} ${text}` : `HTTP ${res.status}`
}

/**
 * 给网络错误补上底层原因。
 *
 * 只抛 `fetch failed` 对排查毫无帮助（用户看到的就是这四个词，实际原因是
 * UNABLE_TO_GET_ISSUER_CERT_LOCALLY）。这里把 Chromium / Node 给出的具体原因
 * 拼上去，同时保留原文案里的 `fetch failed`，让既有的可重试判定继续有效。
 */
function withNetworkCause(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined
  const causeText = typeof cause === 'string'
    ? cause
    : cause instanceof Error
      ? cause.message
      : ''
  if (!causeText || message.includes(causeText)) return error instanceof Error ? error : new Error(message)
  const wrapped = new Error(`${message} (${causeText})`)
  if (error instanceof Error) wrapped.stack = error.stack
  return wrapped
}

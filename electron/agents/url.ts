/** 规范化 baseUrl，去掉末尾斜杠 */
export function normalizeBaseUrl(url: string) {
  return url.replace(/\/+$/, '')
}

/** 路径最后一段是否是版本段：/v1、/v4、/v1beta 等 */
const VERSION_SEGMENT = /^v\d+[a-z0-9]*$/i

function endsWithVersionSegment(base: string) {
  return VERSION_SEGMENT.test(base.slice(base.lastIndexOf('/') + 1))
}

/**
 * OpenAI 兼容：baseUrl 可填根地址、已含版本段的地址或完整 endpoint。
 *
 * 版本段不能只认 /v1：智谱是 https://open.bigmodel.cn/api/paas/v4，
 * 以前硬拼成 /v4/v1/chat/completions 会 404。
 */
export function buildOpenAIChatUrl(baseUrl: string) {
  const base = normalizeBaseUrl(baseUrl)
  if (base.endsWith('/chat/completions')) return base
  if (endsWithVersionSegment(base)) return `${base}/chat/completions`
  return `${base}/v1/chat/completions`
}

/** Anthropic：baseUrl 可填根地址、已含版本段的地址或完整 endpoint */
export function buildAnthropicMessagesUrl(baseUrl: string) {
  const base = normalizeBaseUrl(baseUrl)
  if (base.endsWith('/messages')) return base
  if (endsWithVersionSegment(base)) return `${base}/messages`
  return `${base}/v1/messages`
}

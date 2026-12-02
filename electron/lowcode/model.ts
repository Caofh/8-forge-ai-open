import type { ModelProfile } from '../../shared/agents/types'
import {
  modelDisplayName,
  modelReasoningEffortParam,
  parseModelRequestParams,
} from '../../shared/agents/types'
import { agentFetch, httpStatusLabel } from '../agents/http'
import { buildAnthropicMessagesUrl, buildOpenAIChatUrl } from '../agents/url'
import { loadAgentConfig, loadActiveModel } from '../agents/storage'

/**
 * 一次性的「问模型要一段 JSON」调用。
 *
 * 低代码模块生成不需要流式（结果是一个几百行的 JSON，流式反而让用户不知何时结束），
 * 因此这里刻意只做非流式：一次请求、一段文本、由调用方解析。
 *
 * 两种协议都支持（openai 兼容 / anthropic），与文档助手保持同一套模型选择逻辑：
 * 优先用调用方指定的 modelId，否则取当前激活模型 —— 用户在哪里配过模型，这里就能用。
 */
/** 随文本一起下发的参考截图（base64，不含 data: 前缀）。 */
export interface JsonCompletionImage {
  mimeType: string
  data: string
  name?: string
}

export interface JsonCompletionOptions {
  system: string
  user: string
  /** 指定模型；留空取当前激活模型 */
  modelId?: string
  maxTokens?: number
  /**
   * 参考截图：用户在「模块描述」里直接粘贴的界面截图。
   *
   * 有图时请求体从「纯文本」升格为多模态（OpenAI 走 `image_url` dataURL、
   * Anthropic 走 base64 source），复刻截图浮层里截图翻译用的那套拼装方式。
   * 模型不支持视觉时由服务端返回 400，这里不预先猜模型能力 —— 猜错反而会让
   * 用户明明换了视觉模型却还发不出图。
   */
  images?: JsonCompletionImage[]
  /** 命中该错误时由调用方决定是否重试一次（目前仅用于「模型输出不是 JSON」） */
  signal?: AbortSignal
}

/** 只保留「能真正渲染」的图片：base64 形态合法、mime 是图片。 */
function usableImages(images?: JsonCompletionImage[]): JsonCompletionImage[] {
  return (images ?? []).filter((image) => {
    const data = image?.data?.trim()
    if (!data) return false
    if (!/^[A-Za-z0-9+/=]+$/.test(data)) return false
    return true
  })
}

const DEFAULT_MAX_TOKENS = 4096

function resolveModel(modelId?: string): ModelProfile {
  const config = loadAgentConfig()
  const picked = modelId
    ? config.models.find((item) => item.id === modelId)
    : (config.models.find((item) => item.id === config.activeModelId) ?? config.models[0])
  if (picked) return picked
  const active = loadActiveModel()
  if (active) return active
  throw new Error('尚未配置模型，请先在「Ai-agent → 设置」中配置模型后再使用 AI 生成模块。')
}

function requestParams(model: ModelProfile): Record<string, unknown> {
  const reasoningEffort = modelReasoningEffortParam(model)
  return {
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...parseModelRequestParams(model),
  }
}

/** 图片 mime 归一：非图片或缺失一律当 png，避免拼出 `data:undefined` 被服务端拒。 */
function imageMime(mimeType?: string): string {
  const value = (mimeType ?? '').trim().toLowerCase()
  return value.startsWith('image/') ? value : 'image/png'
}

/**
 * 兼容不同 OpenAI-compatible / Anthropic 网关的文本返回结构。
 *
 * 除了标准的字符串 content，部分网关会返回 content 数组、Responses
 * 风格的 output_text，或把文本放在数组项的 text 字段中。低代码生成只
 * 需要最终文本，因此在这里统一归一化，避免把一次成功的模型响应误判为空。
 */
function responseText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') return item
        if (!item || typeof item !== 'object') return ''
        const record = item as Record<string, unknown>
        return responseText(
          record.text
          ?? record.content
          ?? record.output_text
          ?? record.output
          ?? record.parts
          ?? record.value,
        )
      })
      .filter(Boolean)
      .join('')
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return responseText(
      record.text
      ?? record.content
      ?? record.output_text
      ?? record.output
      ?? record.message
      ?? record.parts
      ?? record.value,
    )
  }
  return ''
}

function firstResponseText(...values: unknown[]): string {
  for (const value of values) {
    const text = responseText(value)
    if (text.trim()) return text
  }
  return ''
}

/**
 * Anthropic 的正文在 `content: [{ type: 'text', text }]`，思考块则是
 * `type: 'thinking' / 'redacted_thinking'`。
 *
 * 直接走通用 `responseText` 会把思考块也拼进正文（它同样有 text 字段），
 * 于是「返回的 JSON」前面粘上一大段推理，解析必然失败 —— 报告为
 * 「模型返回的内容不是 JSON」，用户完全看不出是自己开了 thinking 导致的。
 */
function anthropicContentText(body: unknown): string {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const content = Array.isArray(record.content) ? record.content : null
  if (!content) return ''
  return content
    .filter((item) => {
      if (!item || typeof item !== 'object') return false
      const type = (item as Record<string, unknown>).type
      return type === undefined || type === 'text'
    })
    .map((item) => responseText((item as Record<string, unknown>).text))
    .join('')
}

function openAIResponseText(body: unknown): string {
  if (!body || typeof body !== 'object') return ''
  const record = body as Record<string, unknown>
  const choices = Array.isArray(record.choices) ? record.choices : []
  const choice = choices[0]
  if (choice && typeof choice === 'object') {
    const item = choice as Record<string, unknown>
    const message = item.message
    if (message && typeof message === 'object') {
      const messageRecord = message as Record<string, unknown>
      const content = firstResponseText(
        messageRecord.content,
        messageRecord.output_text,
        messageRecord.text,
        messageRecord.parts,
      )
      if (content) return content
    }
    const text = firstResponseText(item.text, item.content, item.output_text)
    if (text) return text
  }
  // 兼容部分代理网关：把标准响应包在 data/result/response 中，或直接返回
  // Responses API 的 output 数组，而不是 chat.completions 的 choices。
  // 包装层要**递归**再走一遍本函数：直接丢给 responseText 只能认出 text/content
  // 这类字段，里面那层 choices[0].message.content 会被整个漏掉。
  for (const wrapper of [record.data, record.result, record.response]) {
    if (wrapper && typeof wrapper === 'object' && !Array.isArray(wrapper)) {
      const nested = openAIResponseText(wrapper)
      if (nested) return nested
    }
  }
  return firstResponseText(
    record.output_text,
    record.output,
    record.data,
    record.result,
    record.response,
    record.content,
  )
}

/**
 * 带图请求失败时补一句可执行的提示。
 *
 * 主进程把网关的原始 body 透给界面时，用户看到的是 `400 {...invalid content type...}` /
 * `413 ... too large`，既不知道是自己这张图的问题，也不知道该换模型 ——
 * 于是会一直在同一个不支持视觉的模型上重试。这里在原有 message 后面追加一句人话，
 * 不改动原始信息（排查还要靠它）。
 */
function withImageHint(message: string, hasImages: boolean): string {
  if (!hasImages) return message
  const lowered = message.toLowerCase()
  const visualUnsupported = [
    'image',
    'vision',
    'multimodal',
    'content type',
    'invalid_type',
    'unsupported',
  ].some((pattern) => lowered.includes(pattern))
  const tooLarge = lowered.includes('too large') || lowered.includes('413') || lowered.includes('size')
  if (tooLarge) {
    return `${message}\n参考截图过大：请少贴几张，或先裁掉不需要的部分。`
  }
  if (visualUnsupported) {
    return `${message}\n当前模型可能不支持图片输入：请在上方「模型」里换一个支持视觉的模型（如 gpt-4o / claude 系列）再试。`
  }
  return message
}

/** 一次 JSON 补全的结果：除正文外带结束原因，调用方据此判断输出是否被截断。 */
export interface JsonCompletionResult {
  text: string
  /** `stop`=正常结束；`length` / `max_tokens`=被 token 预算截断 */
  finishReason: string
  completionTokens: number
  reasoningTokens: number
}

function numberAt(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 取出这次补全的 token 用量。
 *
 * 推理类模型（deepseek / o 系列 / claude thinking）的 `reasoning_content` 也计入
 * completion_tokens：预算不够时正文会被挤成空串，只看「返回为空」无法判断是模型
 * 拒答还是预算耗尽，所以这里把推理消耗一并带出来。
 */
function usageOf(body: unknown): { completionTokens: number; reasoningTokens: number } {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const usage = record.usage && typeof record.usage === 'object'
    ? (record.usage as Record<string, unknown>)
    : {}
  const details = usage.completion_tokens_details && typeof usage.completion_tokens_details === 'object'
    ? (usage.completion_tokens_details as Record<string, unknown>)
    : {}
  return {
    completionTokens: numberAt(usage.completion_tokens ?? usage.output_tokens),
    reasoningTokens: numberAt(details.reasoning_tokens),
  }
}

/** 结束原因归一：anthropic 的 max_tokens、Responses API 的 incomplete 都算截断。 */
function finishReasonOf(body: unknown, protocol: 'openai' | 'anthropic'): string {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  /** 各家把「预算用完」叫法不同，统一成 `length` 供上层判断。 */
  const normalize = (reason: string): string =>
    reason === 'max_tokens' || reason === 'max_output_tokens' ? 'length' : reason
  if (protocol === 'anthropic') {
    const reason = typeof record.stop_reason === 'string' ? record.stop_reason : ''
    return normalize(reason) || 'stop'
  }
  const choices = Array.isArray(record.choices) ? record.choices : []
  const choice = choices[0] as Record<string, unknown> | undefined
  const reason = choice && typeof choice.finish_reason === 'string' ? choice.finish_reason : ''
  if (reason) return normalize(reason)
  // 代理网关把标准响应包在 data/result/response 里时，结束原因也在里层。
  // 不跟着往下找就会把「被截断」判成「正常结束」，正文截断后会被当成格式错误，
  // 白白丢掉一次「加大预算就能成功」的机会。
  for (const wrapper of [record.data, record.result, record.response]) {
    if (wrapper && typeof wrapper === 'object' && !Array.isArray(wrapper)) {
      const nested = finishReasonOf(wrapper, protocol)
      if (nested !== 'stop') return nested
    }
  }
  // Responses API 风格：status=incomplete 表示输出被预算或内容策略截断。
  return record.status === 'incomplete' ? 'length' : 'stop'
}

export async function completeJsonDetailed(options: JsonCompletionOptions): Promise<JsonCompletionResult> {
  const model = resolveModel(options.modelId)
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS
  const images = usableImages(options.images)

  if (model.protocol === 'anthropic') {
    const res = await agentFetch(buildAnthropicMessagesUrl(model.baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: model.modelId,
        max_tokens: maxTokens,
        system: options.system,
        messages: [
          {
            role: 'user',
            content: images.length
              ? [
                  ...images.map((image) => ({
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: imageMime(image.mimeType),
                      data: image.data.trim(),
                    },
                  })),
                  { type: 'text', text: options.user },
                ]
              : options.user,
          },
        ],
        ...requestParams(model),
      }),
      signal: options.signal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(
        withImageHint(
          `${httpStatusLabel(res)}${body ? `：${body.slice(0, 400)}` : ''}`,
          images.length > 0,
        ),
      )
    }
    const body = await res.json()
    const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
    // 只认 content 里的 text 块。不要再回退到通用解析：思考块同样带 text 字段，
    // 一旦回退就会把推理当成正文拼上去（「有正文但不是 JSON」）。
    // 少数代理会把正文摊平在顶层 text 上，这里额外认一下这种形态。
    const text = anthropicContentText(body) || responseText(record.text)
    return {
      text,
      finishReason: finishReasonOf(body, 'anthropic'),
      ...usageOf(body),
    }
  }

  const res = await agentFetch(buildOpenAIChatUrl(model.baseUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.apiKey}`,
    },
    body: JSON.stringify({
      model: model.modelId,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: options.system },
        {
          role: 'user',
          content: images.length
            ? [
                { type: 'text', text: options.user },
                ...images.map((image) => ({
                  type: 'image_url',
                  image_url: { url: `data:${imageMime(image.mimeType)};base64,${image.data.trim()}` },
                })),
              ]
            : options.user,
        },
      ],
      ...requestParams(model),
    }),
    signal: options.signal,
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(
      withImageHint(
        `${httpStatusLabel(res)}${body ? `：${body.slice(0, 400)}` : ''}`,
        images.length > 0,
      ),
    )
  }
  const body = await res.json()
  return {
    text: openAIResponseText(body),
    finishReason: finishReasonOf(body, 'openai'),
    ...usageOf(body),
  }
}

/** 只关心正文的调用方（模块协议生成等）继续用这个签名。 */
export async function completeJson(options: JsonCompletionOptions): Promise<string> {
  return (await completeJsonDetailed(options)).text
}

/**
 * 建议的输出 token 预算（供「一次要生成几万 tokens」的调用方做初值）。
 *
 * 推理类模型的 `reasoning_content` 也计入输出的 token 上限：实测
 * deepseek-v4-flash 生成一个中等低代码页面时，推理就吃掉两万多 tokens，
 * 用固定 20000 的预算第一次请求必然截断、正文是空串，白等一整轮。
 * 所以对开了推理的模型按等级放大初值；同时用模型声明的上下文长度兜底，
 * 避免把预算开到网关不认的数字。
 */
export function suggestedOutputBudget(base = 24000): number {
  try {
    const model = resolveModel()
    const effort = modelReasoningEffortParam(model)
    const factor = effort === 'high' ? 3 : effort ? 2 : 1
    const wanted = base * factor
    const contextLength = model.contextLength ?? 0
    const cap = contextLength > 0 ? Math.min(contextLength, 200000) : wanted
    return Math.max(base, Math.min(wanted, cap))
  } catch {
    // 尚未配置模型时不要在这里抛错：真正的错误交给实际请求去报。
    return base
  }
}

/** 当前可用模型列表（低代码面板的模型下拉用） */
export function listLowCodeModels() {
  const config = loadAgentConfig()
  return config.models.map((model) => ({
    id: model.id,
    name: modelDisplayName(model),
    modelId: model.modelId,
    active: model.id === config.activeModelId,
  }))
}

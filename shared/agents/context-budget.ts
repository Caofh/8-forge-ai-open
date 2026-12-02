/**
 * 上下文预算裁剪：只控制「单次请求的体积」，不改动工具循环轮数。
 *
 * 背景（来自 model-logs.sqlite 的实测数据）：请求轮次越靠后，同样的历史被重发的
 * 次数越多，单轮成本线性上升 —— iteration 1-20 平均 3.9 万 tokens，121-180 平均
 * 24.7 万 tokens。一个 200 轮的回合里，前 100 轮读过的大文件会跟着重发 100 次以上。
 *
 * 这里做两件事，都是幂等且只作用于「旧内容」：
 *  1. 折叠旧的工具输出（保留头尾，中间省略），让已经用过的长输出不再全额重发；
 *  2. 若仍超预算，从最早的位置丢弃历史前缀 —— **只允许在真实用户提问处下刀**，
 *     保证不会切出孤立的 tool / tool_result 消息（上游会直接 400）。
 *
 * 与轮数上限的分工：轮数上限负责「防无限循环」，本模块负责「单轮成本」。
 * 两者互不影响，本模块在任何轮数下都生效。
 */
import type { OpenAIContentPart } from './attachments'
import { DEFAULT_MODEL_CONTEXT_LENGTH } from './types'

/** 单次请求的 token 上限（system + tools + messages 合计）。 */
export const PROMPT_BUDGET_MAX_TOKENS = 160000

/**
 * 预算占模型窗口的比例。
 *
 * 必须留足余量：0.55 之外要装下输出预算、本轮新增的工具输出，以及下面这个估算
 * 方法的误差。注意不能直接用 contextLength 本身 —— 默认值是 1,000,000，
 * 按 0.55 算就是 55 万，等于永不裁剪，所以还要和 PROMPT_BUDGET_MAX_TOKENS 取小。
 */
export const PROMPT_BUDGET_RATIO = 0.55

/** 预算下限：窗口再小也要给模型留出可用的对话空间。 */
const MIN_PROMPT_BUDGET_TOKENS = 4000

/** 折叠工具输出时保留的头部字符数。 */
const TOOL_OUTPUT_HEAD_CHARS = 800

/** 折叠工具输出时保留的尾部字符数（命令结论、报错基本都在尾部）。 */
const TOOL_OUTPUT_TAIL_CHARS = 400

/** 短于该长度的工具输出不折叠，避免把本来就不大的内容切碎。 */
const TOOL_OUTPUT_FOLD_THRESHOLD = 2400

/** 最近这么多条消息里的工具输出不折叠：模型可能正在用它们。 */
export const KEEP_RECENT_MESSAGES_UNFOLDED = 6

/**
 * 图片按固定 token 计。
 *
 * base64 字符数与实际计费无关（一张 1MB 图约 1.9M 字符，但只按 ~1500 tokens 计），
 * 若按字符估算会高估两个数量级，导致永远超预算、把历史全裁掉。
 */
const IMAGE_TOKENS = 1500

/** 折叠标记，用于保证折叠幂等（已折叠的内容不再二次折叠）。 */
export const FOLD_MARKER = '[[tool output folded:'

/** 前缀被丢弃时插入到保留段首条用户消息的提示标记。 */
export const TRUNCATION_NOTICE_PREFIX = '[earlier-context-omitted]'

/** 超过该长度的文本改用采样估算，避免对几十 MB 的字符串做全量扫描。 */
const LONG_TEXT_SAMPLE_CHARS = 200000

/**
 * 估算一段文本的 token 数。
 *
 * 按字符类别分档：CJK / 假名 / 谚文 / 全角符号约 1 字符 1 token，
 * 其余（英文、代码、JSON）约 3.6 字符 1 token。这是经验值，
 * 略偏保守（宁可高估早裁剪，也不要低估后被上游拒）。
 */
export function estimateTextTokens(text: string): number {
  const length = text.length
  if (!length) return 0
  if (length > LONG_TEXT_SAMPLE_CHARS) {
    const sample = text.slice(0, LONG_TEXT_SAMPLE_CHARS)
    return Math.ceil(estimateTextTokens(sample) * (length / LONG_TEXT_SAMPLE_CHARS))
  }

  let wide = 0
  for (let index = 0; index < length; index += 1) {
    const code = text.charCodeAt(index)
    if (
      (code >= 0x2e80 && code <= 0x9fff)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      wide += 1
    }
  }
  return Math.ceil(wide + (length - wide) / 3.6)
}

/**
 * 折叠过长的工具输出：保留头部与尾部，中间以标记替代。
 *
 * 幂等：已含折叠标记的内容原样返回，因此可以每轮无条件调用。
 */
export function foldToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_FOLD_THRESHOLD) return text
  if (text.includes(FOLD_MARKER)) return text
  const head = text.slice(0, TOOL_OUTPUT_HEAD_CHARS)
  const tail = text.slice(-TOOL_OUTPUT_TAIL_CHARS)
  const omitted = text.length - head.length - tail.length
  return `${head}\n\n${FOLD_MARKER} ${omitted} characters omitted] ]\n\n${tail}`
}

/** OpenAI 消息的最小结构约束（只描述估算需要读到的字段）。 */
export interface OpenAIMessageLike {
  role: string
  content?: string | OpenAIContentPart[] | null
  tool_calls?: { function: { name: string; arguments: string } }[]
}

/** Anthropic 内容块的最小结构约束。 */
export interface AnthropicBlockLike {
  type?: string
  text?: string
  thinking?: string
  input?: unknown
  content?: string | AnthropicBlockLike[]
}

/** Anthropic 消息的最小结构约束。 */
export interface AnthropicMessageLike {
  role: string
  content: string | AnthropicBlockLike[]
}

/** 估算一条 OpenAI 消息的 token 数。 */
export function estimateOpenAIMessageTokens(message: OpenAIMessageLike): number {
  let tokens = 4
  const content = message.content
  if (typeof content === 'string') {
    tokens += estimateTextTokens(content)
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (part.type === 'text') tokens += estimateTextTokens(part.text)
      else tokens += IMAGE_TOKENS
    }
  }
  for (const call of message.tool_calls ?? []) {
    tokens += estimateTextTokens(call.function.name)
    tokens += estimateTextTokens(call.function.arguments)
  }
  return tokens
}

/** 估算一条 Anthropic 消息的 token 数。 */
export function estimateAnthropicMessageTokens(message: AnthropicMessageLike): number {
  let tokens = 4
  const content = message.content
  if (typeof content === 'string') return tokens + estimateTextTokens(content)

  for (const block of content) {
    if (block.type === 'image') {
      tokens += IMAGE_TOKENS
      continue
    }
    if (block.type === 'tool_result') {
      if (typeof block.content === 'string') {
        tokens += estimateTextTokens(block.content)
      } else if (Array.isArray(block.content)) {
        for (const inner of block.content) {
          if (inner.type === 'text') tokens += estimateTextTokens(inner.text ?? '')
        }
      }
      continue
    }
    if (block.type === 'tool_use') {
      tokens += estimateTextTokens(JSON.stringify(block.input ?? {}))
      continue
    }
    if (typeof block.text === 'string') tokens += estimateTextTokens(block.text)
    if (typeof block.thinking === 'string') tokens += estimateTextTokens(block.thinking)
  }
  return tokens
}

const toolSchemaTokenCache = new WeakMap<readonly object[], number>()

/** 估算工具 schema 的固定开销；工具数组是模块级常量，因此结果按数组引用缓存。 */
export function estimateToolSchemaTokens(tools: readonly object[]): number {
  const hit = toolSchemaTokenCache.get(tools)
  if (hit !== undefined) return hit
  const value = estimateTextTokens(JSON.stringify(tools))
  toolSchemaTokenCache.set(tools, value)
  return value
}

type MessageTokenInfo = { tokens: number; foldedTokens?: number }

const messageTokenCache = new WeakMap<object, MessageTokenInfo>()

/**
 * 按消息对象引用缓存估算结果。
 *
 * 每轮都要重新判断是否超预算，而绝大多数消息的内容不会变；没有这层缓存，
 * 一个 500 轮的长回合会对同一批几十 MB 文本反复做字符扫描。
 * 键是消息对象本身，条目随对象一起被 GC 回收，不需要手工清理。
 */
export function cachedMessageTokens<T extends object>(
  message: T,
  compute: (message: T) => MessageTokenInfo,
): MessageTokenInfo {
  const hit = messageTokenCache.get(message)
  if (hit) return hit
  const value = compute(message)
  messageTokenCache.set(message, value)
  return value
}

function readEnv(name: string): string | undefined {
  // 用 globalThis 取值而不是直接引用 process：本文件也被渲染层（无 node 类型）引用。
  const scope = globalThis as { process?: { env?: Record<string, string | undefined> } }
  return scope.process?.env?.[name]
}

/**
 * 解析单次请求的总 token 预算。
 *
 * 优先级：AGENT_PROMPT_BUDGET_TOKENS 环境变量 > min(窗口 × 0.55, 16 万)。
 * 上限的存在是必要的：模型配置里的 contextLength 默认是 1,000,000，
 * 单看比例永远不会触发裁剪。
 */
export function resolvePromptBudgetTokens(contextLength?: number): number {
  const override = Number.parseInt(readEnv('AGENT_PROMPT_BUDGET_TOKENS') ?? '', 10)
  if (Number.isFinite(override) && override > 0) return override

  const window = contextLength && contextLength > 0 ? contextLength : DEFAULT_MODEL_CONTEXT_LENGTH
  const byRatio = Math.round(window * PROMPT_BUDGET_RATIO)
  return Math.max(MIN_PROMPT_BUDGET_TOKENS, Math.min(byRatio, PROMPT_BUDGET_MAX_TOKENS))
}

/**
 * 解析 messages 可用的预算：总预算扣掉 system prompt 与 tools schema 的固定开销。
 *
 * system 与 tools 每轮都要随请求发送，但不是 messages 的一部分，
 * 不扣掉就会「以为还有空间、实际已经超窗」。
 */
export function resolveMessageBudgetTokens(options: {
  contextLength?: number
  systemText: string
  tools: readonly object[]
}): number {
  const total = resolvePromptBudgetTokens(options.contextLength)
  const overhead = estimateTextTokens(options.systemText) + estimateToolSchemaTokens(options.tools)
  return Math.max(MIN_PROMPT_BUDGET_TOKENS, total - overhead)
}

/** 裁剪规划用的单条消息信息。 */
export interface ContextUnit {
  /** 当前的 token 估算 */
  tokens: number
  /** 折叠工具输出后的估算；不可折叠时省略 */
  foldedTokens?: number
  /** 是否为一条真实用户提问（裁剪只能在这个位置下刀） */
  isTurnStart: boolean
}

/** 裁剪计划。 */
export interface PrunePlan {
  /** 保留段在 units 中的起始下标；0 表示不丢弃任何消息 */
  keepFrom: number
  /** 折叠范围：none 不折叠 / old 只折叠旧消息 / all 连最近消息一起折叠 */
  fold: 'none' | 'old' | 'all'
  /** 执行后的估算 token（仍可能超预算，详见 planContextPrune 的说明） */
  estimatedTokens: number
}

/** 按「折叠 index < foldFrom 的可折叠消息」口径累加体积。 */
function sumTokens(units: readonly ContextUnit[], foldFrom: number): number {
  let total = 0
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index]
    const canFold = index < foldFrom
      && unit.foldedTokens !== undefined
      && unit.foldedTokens < unit.tokens
    total += canFold ? unit.foldedTokens as number : unit.tokens
  }
  return total
}

/**
 * 计算裁剪计划。
 *
 * 三档递进，每档只在上一档仍超预算时启用：
 *  1. 折叠旧工具输出（最近 KEEP_RECENT_MESSAGES_UNFOLDED 条不动，模型可能正在用）；
 *  2. 连最近消息一起折叠；
 *  3. 从最早的真实用户提问处丢弃历史前缀。
 *
 * 第 3 档只会切在 isTurnStart 的位置，因此**永远不会把用户本轮的提问裁掉**，
 * 也不会切出孤立的 tool / tool_result 消息（上游会直接 400）。
 * 若「只剩最后一轮提问」仍超预算，返回的 estimatedTokens 会大于 budget ——
 * 这是刻意的：宁可超一点让上游报清楚，也不静默删掉用户正在问的问题。
 */
export function planContextPrune(units: readonly ContextUnit[], budget: number): PrunePlan {
  const total = sumTokens(units, 0)
  if (total <= budget) return { keepFrom: 0, fold: 'none', estimatedTokens: total }

  const unfoldKeepFrom = Math.max(0, units.length - KEEP_RECENT_MESSAGES_UNFOLDED)
  const afterOldFold = sumTokens(units, unfoldKeepFrom)
  if (afterOldFold <= budget) {
    return { keepFrom: 0, fold: 'old', estimatedTokens: afterOldFold }
  }

  const afterFullFold = sumTokens(units, units.length)
  if (afterFullFold <= budget) {
    return { keepFrom: 0, fold: 'all', estimatedTokens: afterFullFold }
  }

  // 前缀和：O(1) 得到「丢弃前 cut 条之后还剩多少」
  const prefix = new Array<number>(units.length + 1)
  prefix[0] = 0
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index]
    const canFold = unit.foldedTokens !== undefined && unit.foldedTokens < unit.tokens
    prefix[index + 1] = prefix[index] + (canFold ? unit.foldedTokens as number : unit.tokens)
  }

  let keepFrom = 0
  let estimatedTokens = afterFullFold
  for (let cut = 1; cut < units.length; cut += 1) {
    if (!units[cut].isTurnStart) continue
    keepFrom = cut
    estimatedTokens = afterFullFold - prefix[cut]
    if (estimatedTokens <= budget) break
  }

  return { keepFrom, fold: 'all', estimatedTokens }
}

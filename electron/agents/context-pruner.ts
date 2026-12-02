/**
 * 把 shared/agents/context-budget 的裁剪规划应用到具体的消息数组上。
 *
 * 两个协议的消息结构不同（OpenAI 用 role:'tool' 承载工具输出，Anthropic 用
 * user 消息里的 tool_result 块），因此执行层各写一份，规划逻辑共用。
 *
 * 三条硬约束（违反会导致请求非法或语义丢失）：
 *  1. 下刀点只能是真实用户提问，绝不能切出孤立的 tool / tool_result（上游会 400）；
 *  2. 永远保留「最后一轮真实提问及其之后的全部消息」——那是模型当前正在处理的内容；
 *  3. OpenAI 的 system 消息在 messages[0]，丢弃前缀时必须整段跳过它。
 *
 * 另外刻意保证**幂等且不破坏对象引用**：request-body.ts 的请求体缓存按消息对象
 * 引用复用上次的 JSON 编码结果，如果每轮都重建未变化的消息对象，那份缓存会全部失效
 * （注释里实测单轮多花约 100ms）。所以只有内容真的变了才换对象。
 */
import {
  cachedMessageTokens,
  estimateAnthropicMessageTokens,
  estimateOpenAIMessageTokens,
  foldToolOutput,
  KEEP_RECENT_MESSAGES_UNFOLDED,
  planContextPrune,
  TRUNCATION_NOTICE_PREFIX,
  type AnthropicBlockLike,
  type AnthropicMessageLike,
  type ContextUnit,
  type OpenAIMessageLike,
} from '../../shared/agents/context-budget'

export interface PruneStats {
  /** 被丢弃的历史消息条数 */
  droppedMessages: number
  /** 被折叠（改写）的消息条数 */
  foldedMessages: number
  /** 裁剪后的估算 token */
  estimatedTokens: number
  /** 本次可用的 messages 预算 */
  budget: number
}

type MessageLike = { role: string; content?: unknown }

function emptyStats(budget: number): PruneStats {
  return { droppedMessages: 0, foldedMessages: 0, estimatedTokens: 0, budget }
}

/** OpenAI：每条 role === 'tool' 的消息就是一次工具输出。 */
function isOpenAITurnStart(message: MessageLike): boolean {
  return message.role === 'user'
}

/** Anthropic：user 消息里可能装的是 tool_result，那种不是用户提问。 */
function isAnthropicTurnStart(message: MessageLike): boolean {
  if (message.role !== 'user') return false
  const content = message.content
  if (!Array.isArray(content)) return true
  return !(content as AnthropicBlockLike[]).some((block) => block.type === 'tool_result')
}

/**
 * 最后一个允许下刀的位置（不含）。
 *
 * 裁剪只发生在最后一个真实用户提问**之前**：若允许切在它身上，历史会被裁到只剩
 * 那一句问题 —— 收口请求尤其危险，因为 TOOL_LIMIT_SUMMARY_USER_MESSAGE 本身就是
 * 一条 user 消息，裁掉全部工具结果后模型的回答会完全悬空。
 */
function lastCuttableIndex(units: readonly ContextUnit[]): number {
  for (let index = units.length - 1; index > 0; index -= 1) {
    if (units[index].isTurnStart) return index
  }
  return 0
}

/** 裁剪选项。 */
export interface PruneOptions {
  /**
   * 允许丢弃的最大前缀长度（不含）。
   *
   * 收口请求会在末尾追加一条 user 消息，若直接按「最后一个 user 消息」推导，
   * 下刀点会落到那条追加消息上，从而把真实提问和全部工具结果一起裁掉。
   * 因此调用方应在追加前算出「真实提问」的下标并显式传入。
   * 省略时按「最后一个真实用户提问之前」推导。
   */
  cutLimit?: number
}

/** 归一化下刀上界：调用方传入时夹到 [0, unitCount-1]，且不允许越过默认上界之外太多。 */
function clampCutLimit(override: number | undefined, unitCount: number, fallback: number): number {
  if (override === undefined || !Number.isFinite(override)) return fallback
  return Math.max(0, Math.min(Math.trunc(override), Math.max(0, unitCount - 1)))
}

/** 给保留下来的首条用户消息加上「前文已省略」提示，幂等。 */
function prependTruncationNotice<T extends MessageLike>(message: T): T {
  const content = message.content
  if (typeof content === 'string') {
    if (content.startsWith(TRUNCATION_NOTICE_PREFIX)) return message
    return { ...message, content: `${TRUNCATION_NOTICE_PREFIX}\n${content}` } as T
  }
  if (Array.isArray(content)) {
    const blocks = content as { type?: string; text?: string }[]
    const hasNotice = blocks.some(
      (block) => typeof block.text === 'string' && block.text.startsWith(TRUNCATION_NOTICE_PREFIX),
    )
    if (hasNotice) return message
    return {
      ...message,
      content: [
        {
          type: 'text',
          text: `${TRUNCATION_NOTICE_PREFIX} Earlier conversation turns were omitted to fit the context window.`,
        },
        ...blocks,
      ],
    } as T
  }
  return message
}

/** 折叠区间：plan.fold 决定上界，指数组内绝对下标。 */
function foldRange(plan: { fold: 'none' | 'old' | 'all' }, unitCount: number): number {
  if (plan.fold === 'none') return 0
  if (plan.fold === 'all') return unitCount
  return Math.max(0, unitCount - KEEP_RECENT_MESSAGES_UNFOLDED)
}

/**
 * 按预算原地裁剪 OpenAI 消息数组。
 *
 * 数组会被原地修改（splice / 下标赋值），因为调用方持有的就是这个数组，
 * 且 request-body 的缓存依赖「未变化的消息对象仍是同一个引用」。
 */
export function pruneOpenAIMessages<T extends MessageLike>(
  apiMessages: T[],
  budget: number,
  options?: PruneOptions,
): PruneStats {
  // system 消息在 messages[0]，不属于可裁剪范围。
  const protectedPrefix = apiMessages[0]?.role === 'system' ? 1 : 0
  const body = apiMessages.slice(protectedPrefix)
  if (body.length <= 1) return emptyStats(budget)

  const units: ContextUnit[] = body.map((message) => {
    const info = cachedMessageTokens(message, (target) => {
      const tokens = estimateOpenAIMessageTokens(target as unknown as OpenAIMessageLike)
      const content = target.content
      if (target.role !== 'tool' || typeof content !== 'string') return { tokens }
      const folded = foldToolOutput(content)
      if (folded === content) return { tokens }
      return { tokens, foldedTokens: estimateOpenAIMessageTokens({ role: 'tool', content: folded }) }
    })
    return {
      tokens: info.tokens,
      foldedTokens: info.foldedTokens,
      isTurnStart: isOpenAITurnStart(message),
    }
  })

  const cutLimit = clampCutLimit(options?.cutLimit, units.length, lastCuttableIndex(units))
  const plan = planContextPrune(
    units.map((unit, index) => (index >= cutLimit && unit.isTurnStart ? { ...unit, isTurnStart: false } : unit)),
    budget,
  )

  let foldedMessages = 0
  const foldTo = foldRange(plan, units.length)
  for (let offset = 0; offset < foldTo; offset += 1) {
    const index = protectedPrefix + offset
    const message = apiMessages[index]
    if (message.role !== 'tool' || typeof message.content !== 'string') continue
    const folded = foldToolOutput(message.content)
    if (folded === message.content) continue
    apiMessages[index] = { ...message, content: folded } as T
    foldedMessages += 1
  }

  let droppedMessages = 0
  if (plan.keepFrom > 0) {
    droppedMessages = plan.keepFrom
    apiMessages.splice(protectedPrefix, plan.keepFrom)
    const first = apiMessages[protectedPrefix]
    if (first && isOpenAITurnStart(first)) {
      apiMessages[protectedPrefix] = prependTruncationNotice(first)
    }
  }

  return {
    droppedMessages,
    foldedMessages,
    estimatedTokens: plan.estimatedTokens,
    budget,
  }
}

/**
 * 折叠一条消息里所有 tool_result 块的文本内容。
 *
 * 返回 null 表示「没有任何块需要改」，调用方据此避免重建消息对象 ——
 * 未变化的消息保持原对象引用，请求体缓存才能继续命中。
 */
function foldAnthropicToolResults(content: unknown): AnthropicBlockLike[] | null {
  if (!Array.isArray(content)) return null
  let changed = false
  const next = (content as AnthropicBlockLike[]).map((block) => {
    if (block.type !== 'tool_result' || typeof block.content !== 'string') return block
    const folded = foldToolOutput(block.content)
    if (folded === block.content) return block
    changed = true
    return { ...block, content: folded }
  })
  return changed ? next : null
}

/** Anthropic：工具输出在 user 消息的 tool_result 块里，需要逐块折叠。 */
export function pruneAnthropicMessages<T extends MessageLike>(
  apiMessages: T[],
  budget: number,
  options?: PruneOptions,
): PruneStats {
  if (apiMessages.length <= 1) return emptyStats(budget)

  const units: ContextUnit[] = apiMessages.map((message) => {
    const info = cachedMessageTokens(message, (target) => {
      const tokens = estimateAnthropicMessageTokens(target as unknown as AnthropicMessageLike)
      const folded = foldAnthropicToolResults(target.content)
      if (folded === null) return { tokens }
      return {
        tokens,
        foldedTokens: estimateAnthropicMessageTokens({ role: target.role, content: folded }),
      }
    })
    return {
      tokens: info.tokens,
      foldedTokens: info.foldedTokens,
      isTurnStart: isAnthropicTurnStart(message),
    }
  })

  const cutLimit = clampCutLimit(options?.cutLimit, units.length, lastCuttableIndex(units))
  const plan = planContextPrune(
    units.map((unit, index) => (index >= cutLimit && unit.isTurnStart ? { ...unit, isTurnStart: false } : unit)),
    budget,
  )

  let foldedMessages = 0
  const foldTo = foldRange(plan, units.length)
  for (let index = 0; index < foldTo; index += 1) {
    const message = apiMessages[index]
    const folded = foldAnthropicToolResults(message.content)
    if (folded === null) continue
    apiMessages[index] = { ...message, content: folded } as T
    foldedMessages += 1
  }

  let droppedMessages = 0
  if (plan.keepFrom > 0) {
    droppedMessages = plan.keepFrom
    apiMessages.splice(0, plan.keepFrom)
    const first = apiMessages[0]
    // Anthropic 要求首条为 user 消息；工具结果消息（tool_result）不能作为开头。
    if (first && isAnthropicTurnStart(first)) {
      apiMessages[0] = prependTruncationNotice(first)
    }
  }

  return {
    droppedMessages,
    foldedMessages,
    estimatedTokens: plan.estimatedTokens,
    budget,
  }
}

/** 裁剪统计的可读描述，用于调试与日志。 */
export function describePrune(stats: PruneStats): string {
  if (!stats.droppedMessages && !stats.foldedMessages) {
    return `context ${stats.estimatedTokens}/${stats.budget} tokens (no change)`
  }
  return `context ${stats.estimatedTokens}/${stats.budget} tokens `
    + `(dropped ${stats.droppedMessages}, folded ${stats.foldedMessages})`
}

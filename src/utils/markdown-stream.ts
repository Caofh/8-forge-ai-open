/**
 * 流式 Markdown 的增量渲染。
 *
 * ## 为什么需要
 *
 * 对话进行中 `liveContent` 按模型分片不断变长，而 `MessageContent` 每次都对
 * **整篇**已生成内容重新 `renderMarkdown`。实测 128KB 文档单次约 10ms，其中
 * lexer 占 9.24ms、parser 只占 0.93ms；按 20Hz 刷新即 20% 主线程占用，
 * 与过程块重渲染叠加足以打满一个核。且总代价是 O(n²)（每次分片都重扫全文）。
 *
 * ## 策略：冻结前缀 + 只重算尾部
 *
 * 把内容切成「已冻结前缀」与「尾部」：前缀的 HTML 一次算好后缓存，
 * 每帧只对尾部做 lex + parse + sanitize。前缀只会单调增长。
 *
 * ## 边界安全性（本文件的核心约束）
 *
 * 前缀与尾部各自 `Parser.parse` 后拼接，必须与整篇 `marked.parse` **逐字节等价**。
 * 块级 token 之间本无渲染状态，但以下几种块的 token 会**跨越空行向前回并**，
 * 一旦把边界切在它们前面，拼接结果就会与整篇不同：
 *
 *  - 松散列表：`- a\n\n- b` 整篇是一个 list，切开则变成两个 list；
 *  - 缩进代码：`    a\n\n    b` 整篇是一个 code，切开则变成两段；
 *  - 未闭合块（代码围栏、表格续行等）：还在接收分片，不能固化。
 *
 * 因此边界必须同时满足（`isSafeBoundaryAfter`）：
 *  1. 边界落在 lexer 的 `space` token 之后（该 token 恰好消费掉空行）；
 *  2. 空行之后**确有内容**——否则后续分片可能回填并回并；
 *  3. 空行之后的第一行不是列表项、也不是缩进代码——这两类会跨空行回并。
 *
 * 条件 3 是保守判断：拿不准就不冻结（退化成整篇渲染，即当前行为，不会更差）。
 * 边界一旦确立便是**文本的静态属性**（内容只追加，边界后的文本不会改写），
 * 因此可以逐帧复用，不必反复校验历史前缀。
 */
import { Lexer, Parser, type Token } from 'marked'
import {
  markdownRenderOptions,
  normalizeLocalMarkdownImageUrls,
  sanitizeMarkdownHtml,
} from '@/utils/markdown'

export interface StreamRenderState {
  /** 已冻结前缀的长度（源文本字符数）。 */
  frozenLength: number
  /** 已冻结前缀净化后的 HTML（增量累积，不重复解析历史）。 */
  frozenHtml: string
  /** 用于校验内容仍为「追加」而非改写：冻结区末端的少量字符。 */
  frozenSuffix: string
  /** 上一帧的完整源文本、尾部 HTML 与拼接结果，内容未变时直接复用。 */
  lastContent: string
  lastTailHtml: string
  lastHtml: string
}

const SUFFIX_LENGTH = 64

export function createStreamRenderState(): StreamRenderState {
  return {
    frozenLength: 0,
    frozenHtml: '',
    frozenSuffix: '',
    lastContent: '',
    lastTailHtml: '',
    lastHtml: '',
  }
}

function resetState(state: StreamRenderState) {
  state.frozenLength = 0
  state.frozenHtml = ''
  state.frozenSuffix = ''
  state.lastTailHtml = ''
  state.lastHtml = ''
}

/** 列表项（含缩进 / 无序 / 有序）——可跨空行与前面的列表合并为「松散列表」。 */
const LIST_ITEM_PATTERN = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/
/** 缩进代码块（4 空格或制表符）——可跨空行合并为同一个 code token。 */
const INDENTED_CODE_PATTERN = /^(?: {4}|\t)/

/**
 * 边界之后的内容是否可以安全地划给「尾部」。
 *
 * 返回 false 时该候选边界作废（改用更早的候选边界，或本帧不冻结）。
 */
function isSafeFollowingContent(after: string): boolean {
  // 条件 2：边界后必须已经有实际内容，否则后续分片可能回填并回并。
  if (!after.trim()) return false

  const firstLine = after.slice(0, after.indexOf('\n') === -1 ? undefined : after.indexOf('\n'))

  // 条件 3：这两类块会跨空行向前回并，必须留在尾部一起渲染。
  if (LIST_ITEM_PATTERN.test(firstLine)) return false
  if (INDENTED_CODE_PATTERN.test(firstLine)) return false

  return true
}

/**
 * 找出可冻结的边界。
 *
 * 只在 `space` token（空行序列）之后取边界：该 token 恰好消费掉空行，
 * 因此边界之后的文本就是从块首开始的干净内容，可用上面的行首规则判断。
 * 从后往前找，命中即用（冻结得越多越好）。
 */
function findFreezeBoundary(
  tokens: Token[],
  tailSource: string,
): { tokenCount: number; charLength: number } | null {
  if (!tokens.length) return null

  const offsets: number[] = []
  let offset = 0
  for (const token of tokens) {
    offsets.push(offset)
    offset += (token.raw ?? '').length
  }

  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    if (tokens[index].type !== 'space') continue
    const charLength = offsets[index] + (tokens[index].raw ?? '').length
    if (charLength <= 0 || index === tokens.length - 1) continue
    if (!isSafeFollowingContent(tailSource.slice(charLength))) continue
    return { tokenCount: index + 1, charLength }
  }

  return null
}

function parseTokens(tokens: Token[]): string {
  if (!tokens.length) return ''
  return Parser.parse(tokens, markdownRenderOptions()) as string
}

export interface StreamRenderSegments {
  /** 已冻结前缀的 HTML（变化很少，调用方应把它渲染成独立节点，避免重复重建 DOM）。 */
  frozen: string
  /** 尾部的 HTML（每帧都可能变化）。 */
  tail: string
}

/**
 * 增量渲染入口：语义上等价于 `sanitizeMarkdownHtml(marked.parse(content))`，
 * 但只对尾部做 lex / parse / sanitize，已冻结前缀直接复用缓存的 HTML。
 *
 * 返回**分段结果**而不是拼接后的整串，是为了让调用方把两段渲染成相邻的独立节点：
 * 若把拼好的整串交给 `v-html`，每个分片都会重建整条消息的 DOM 节点
 * （大正文下这一步本身就值数毫秒），增量渲染的收益会被抵消掉大半。
 *
 * `state` 由调用方持有（同一条消息对应同一个 state），跨帧复用。
 */
export function renderMarkdownSegments(
  content: string,
  state: StreamRenderState,
): StreamRenderSegments {
  const raw = content ?? ''
  if (!raw.trim()) {
    resetState(state)
    state.lastContent = ''
    state.lastHtml = ''
    return { frozen: '', tail: '' }
  }

  // 内容未变（同一帧内多次读取、流式结束后的重复渲染）：直接复用上一帧结果。
  if (raw === state.lastContent) {
    return { frozen: state.frozenHtml, tail: state.lastTailHtml }
  }

  // 内容被改写（编辑重试、会话切换、回滚）而非追加：丢弃缓存重新累积。
  if (
    state.frozenLength > raw.length
    || (state.frozenSuffix
      && raw.slice(state.frozenLength - state.frozenSuffix.length, state.frozenLength)
        !== state.frozenSuffix)
  ) {
    resetState(state)
  }

  const tailSource = raw.slice(state.frozenLength)
  const tokens = Lexer.lex(tailSource, markdownRenderOptions())
  const boundary = findFreezeBoundary(tokens, tailSource)

  let restTokens: Token[]
  if (boundary) {
    // 新冻结的一段单独 parse，与历史 frozenHtml 拼接（frozenHtml 不重复解析）。
    state.frozenHtml += sanitizeMarkdownHtml(parseTokens(tokens.slice(0, boundary.tokenCount)))
    state.frozenLength += boundary.charLength
    state.frozenSuffix = raw.slice(
      Math.max(0, state.frozenLength - SUFFIX_LENGTH),
      state.frozenLength,
    )
    restTokens = tokens.slice(boundary.tokenCount)
  } else {
    restTokens = tokens
  }

  const tailHtml = restTokens.length ? sanitizeMarkdownHtml(parseTokens(restTokens)) : ''
  state.lastContent = raw
  state.lastTailHtml = tailHtml
  state.lastHtml = state.frozenHtml + tailHtml
  return { frozen: state.frozenHtml, tail: tailHtml }
}

/** 拼接版的便捷入口（等价于把 `renderMarkdownSegments` 的两段连起来）。 */
export function renderMarkdownIncremental(
  content: string,
  state: StreamRenderState,
): string {
  const segments = renderMarkdownSegments(content, state)
  return segments.frozen + segments.tail
}

/**
 * `ask-me` 提问卡片的「从数据还原成卡片」这一层。
 *
 * ── 为什么卡片是**推导**出来的，而不是另存一份状态 ────────────────────────
 * 卡片出现在三种消息列表（主会话 / 并行子会话 / 侧栏子会话）里，分别对应
 * 「进行中的过程块」和「已落库的历史消息」两种数据源。若为卡片单独维护一份
 * 响应式状态，就要在三个宿主里各订阅一次 `agent:ask-requested`，还要处理
 * 会话切换、页面刷新后状态丢失的问题。
 *
 * 而一张卡片所需的全部信息其实都已经在数据里：
 *  - 提问内容 = 工具调用的 input（模型给的那份 JSON）；
 *  - 是否还在等 = 过程块状态（running → 等，已结束 → 有结果）；
 *  - 用户选了什么 = 工具输出（`formatAgentAskAnswer` 产生的 JSON）。
 *
 * 于是这里只做一次纯函数转换：同一份数据在「进行中」和「历史回放」下
 * 渲染出同一张卡，刷新页面也不会丢。
 */
import {
  AGENT_ASK_TOOL_NAME,
  normalizeAgentAskRequest,
  type AgentAskAnswer,
  type AgentAskRequest,
} from '@shared/agents/ask-user'
import type { ToolRun } from '@shared/agents/types'
import type { ProcessBlock } from '@/bridge/runtime/process-types'

export type AskCardState = 'awaiting' | 'answered' | 'cancelled' | 'expired'

export interface AskCardItem {
  /** 与工具调用 id 一致：卡片回包时用它配对主进程里正在等待的那次调用。 */
  id: string
  request: AgentAskRequest
  state: AskCardState
  answer?: AgentAskAnswer
}

export function isAskToolName(name: string) {
  return name === AGENT_ASK_TOOL_NAME
}

/**
 * 解析工具输出里的答案。
 *
 * 输出由 `formatAgentAskAnswer` 生成，字段固定；但这段文本也会被上下文裁剪
 * （旧工具输出会被折叠成摘要），所以任何一步失败都只当作「没有答案」，
 * 不让一张历史卡片因为解析失败而整块消失。
 */
function parseAnswer(output?: string): AgentAskAnswer | undefined {
  const raw = output?.trim()
  if (!raw || !raw.startsWith('{')) return undefined
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return undefined
  }
  if (parsed.answered === true) {
    const text = typeof parsed.answer === 'string' ? parsed.answer : ''
    if (!text) return undefined
    if (parsed.custom === true) return { kind: 'custom', text }
    const optionId = typeof parsed.optionId === 'string' ? parsed.optionId : ''
    return {
      kind: 'option',
      optionId,
      label: text,
      ...(typeof parsed.optionDescription === 'string'
        ? { description: parsed.optionDescription }
        : {}),
    }
  }
  if (parsed.cancelled === true || parsed.answered === false) {
    const reason = typeof parsed.reason === 'string' ? parsed.reason : ''
    return {
      kind: 'cancelled',
      reason: reason === 'timeout' || reason === 'aborted' || reason === 'dismissed'
        ? reason
        : 'unavailable',
    }
  }
  return undefined
}

function stateFromAnswer(answer?: AgentAskAnswer): AskCardState {
  if (!answer) return 'cancelled'
  if (answer.kind === 'cancelled') {
    /*
     * 超时不再等同于「作废」：本回合虽然结束了，但问题仍然成立，选项也仍然可点
     *（点下去会作为一条新消息继续）。因此单独给一个 `expired` 状态，卡片据此
     * 保留可交互性，并在底部说明「已结束本回合，仍可点选继续」。
     */
    return answer.reason === 'timeout' ? 'expired' : 'cancelled'
  }
  return 'answered'
}

/**
 * 由一次工具调用还原一张卡片。
 *
 * `running` 表示这次调用还没返回 —— 也就是「正在等用户作答」。
 * 参数解析不出问题时返回 null（比如模型把 question 写成了别的字段且没有兜底值），
 * 此时卡片不渲染，过程块里仍会显示原始工具调用，信息不会丢。
 */
export function askCardFromToolCall(
  id: string,
  name: string,
  input: string,
  output: string | undefined,
  running: boolean,
): AskCardItem | null {
  if (!isAskToolName(name)) return null
  let args: unknown
  try {
    args = JSON.parse(input)
  } catch {
    return null
  }
  const request = normalizeAgentAskRequest(args, id)
  if (!request) return null
  const answer = parseAnswer(output)
  /*
   * 工具本身报错（参数不合法等）时不画卡片：那种情况下问题根本没成立，
   * 画一张「未作答」的卡反而会让用户以为是自己没答。过程块里已经显示了错误原文。
   */
  if (!running && !answer && output?.trimStart().startsWith('Error')) return null
  return {
    id,
    request,
    state: running ? 'awaiting' : stateFromAnswer(answer),
    ...(answer ? { answer } : {}),
  }
}

/** 进行中这一轮：从过程块里挑出 `ask-me` 的块。 */
export function askCardsFromProcessBlocks(blocks: ProcessBlock[]): AskCardItem[] {
  const cards: AskCardItem[] = []
  for (const block of blocks) {
    if (block.kind !== 'tool') continue
    const card = askCardFromToolCall(
      block.id,
      block.name,
      block.input,
      block.output,
      block.status === 'running',
    )
    if (card) cards.push(card)
  }
  return cards
}

/** 已结束的回合：从消息里的 toolRuns 还原（历史回放 / 刷新后仍然看得到选了什么）。 */
export function askCardsFromToolRuns(toolRuns: ToolRun[] | undefined, prefix: string): AskCardItem[] {
  const cards: AskCardItem[] = []
  for (const [index, run] of (toolRuns ?? []).entries()) {
    const card = askCardFromToolCall(
      `${prefix}-tool-${index}`,
      run.name,
      run.input,
      run.output,
      false,
    )
    if (card) cards.push(card)
  }
  return cards
}

/**
 * 一张卡片是否仍处于「会话末尾」—— 超时后能不能补选，只由这一个条件决定。
 *
 * ── 为什么需要它 ─────────────────────────────────────────────────────────
 * 超时后卡片仍然可点（点下去作为一条新消息继续）是**只在它还是最后一屏内容时**
 * 才成立的语义。用户没点卡片、而是自己接着发了消息之后：
 *  - 那张卡已经翻到上面去了，用户当下的意图跟几十条消息前那句提问无关；
 *  - 再点一下等于把旧问题翻出来接上，模型在错误上下文里继续做，
 *    比「点了没反应」危险得多。
 * 所以判定要严格：会话里没有回合在跑、且该卡是最后一条消息里的最后一张卡。
 *
 * 抽成纯函数是为了让这三个条件能单独断言 —— 它们此前分散在模板里，
 * 一旦某个渲染入口漏判，就会出现「历史卡片又能点了」这类难察觉的回归。
 */
export function isAskCardAtConversationTail(params: {
  /** 当前会话是否有回合正在生成（含用户刚发出、还没落库的那一轮）。 */
  sessionPending: boolean
  /** 这张卡是否位于会话的最后一条消息里。 */
  inLastMessage: boolean
  /** 这张卡是否是所在消息里的最后一张卡。 */
  isLastCardInMessage: boolean
}): boolean {
  if (params.sessionPending) return false
  if (!params.inLastMessage) return false
  return params.isLastCardInMessage
}

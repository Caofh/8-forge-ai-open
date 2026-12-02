/**
 * 「ask-me」工具的出入参：模型主动向用户提问时用的那张卡片。
 *
 * ── 它解决什么问题 ────────────────────────────────────────────────────────
 * 有些决定模型自己无法替用户做（删不删这个目录、A 方案还是 B 方案），
 * 以前只能在正文里写一段「请问你要选哪个？」然后结束本回合 —— 用户回一句，
 * 模型再从零读一遍上下文。ask-me 把这一步留在**同一次工具循环**里：
 * 卡片上的按钮被点下就立刻作为工具结果回到模型，模型拿着答案继续做，
 * 用户不需要重新组织一句话，模型也不用重新理解一遍需求。
 *
 * ── 为什么类型放在 shared ────────────────────────────────────────────────
 * 主进程负责把模型给的参数**归一化**成 `AgentAskRequest`（模型写的字段名五花八门），
 * 渲染层负责照着它画卡片；两边必须看到同一个结构，否则卡片会缺项或按钮点不动。
 * 归一化只做一次（在主进程），渲染层拿到的就是已经规整过的对象。
 */

/** 工具名。带连字符是需求指定的名字，Anthropic / OpenAI 的函数名都允许 `-`。 */
export const AGENT_ASK_TOOL_NAME = 'ask-me'

/** 选项上限：卡片是一列按钮，再多就不适合「扫一眼就能选」了。 */
export const AGENT_ASK_MAX_OPTIONS = 6

/**
 * 等用户作答的上限（10 分钟）。
 *
 * 提问是「等用户」而不是「等机器」：用户可能正在读代码、想方案、甚至去翻日志，
 * 给得比审批（5 分钟）更长。放在 shared 而不是主进程内部，是因为渲染层也要说
 * 同一个数字（卡片提示「10 分钟内未作答」），两处写死两个值迟早会对不上。
 *
 * ── 超时之后做什么（2026-11-12 改）────────────────────────────────────────
 * 以前超时按「未作答」把结果回给模型，模型据此自己挑一个方案继续做 —— 那等于
 * 在用户不在场时**替用户做了决定**。现在改为：超时即**结束本回合**，不替用户选，
 * 卡片留在会话里（显示「等待超时，已结束」），选项仍可点；用户回来点某一条，
 * 就作为一条新消息让模型接着做完。
 */
export const AGENT_ASK_TIMEOUT_MS = 10 * 60 * 1000

export interface AgentAskOption {
  /** 由下标推导的稳定 id（"1"、"2"…），模型据此知道用户点了哪一个。 */
  id: string
  label: string
  description?: string
  recommended?: boolean
}

export interface AgentAskRequest {
  /** 请求 id（= 发起这次提问的工具调用 id）：渲染层回传答案时用它配对。 */
  id: string
  question: string
  /** 问句下面的补充说明（背景、影响范围等），可选。 */
  detail?: string
  options: AgentAskOption[]
  /** 是否允许自由输入。关掉时只有按钮，适合「必须二选一」的确认。 */
  allowCustomInput: boolean
  customPlaceholder?: string
}

export type AgentAskCancelReason = 'timeout' | 'aborted' | 'dismissed' | 'unavailable'

export type AgentAskAnswer =
  | { kind: 'option'; optionId: string; label: string; description?: string }
  | { kind: 'custom'; text: string }
  | { kind: 'cancelled'; reason: AgentAskCancelReason }

/**
 * 这次工具输出是不是「等待用户作答超时」。
 *
 * provider 的工具循环靠它决定**收口**而不是继续：超时意味着用户不在场，
 * 让模型接着往下跑就等于替用户做决定（正是要避免的那件事）。因此这一批工具
 * 执行完之后立刻结束本回合，把「问过什么、还没答」留给用户回来处理。
 *
 * 判定要宽一点（`cancelled` + `reason: 'timeout'` 即可），不依赖 hint 文案：
 * 文案会随版本变，而这个结构是 `formatAgentAskAnswer` 定死的协议。
 */
export function isAgentAskTimeoutOutput(output: string | undefined): boolean {
  const raw = output?.trim()
  if (!raw || !raw.startsWith('{')) return false
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return parsed.cancelled === true && parsed.reason === 'timeout'
  } catch {
    return false
  }
}

/**
 * 超时收口时那条助手消息的正文。
 *
 * 刻意**不返回空串**：空正文的 assistant 消息会一直留在会话里，而下一轮请求
 * 要把它一起发出去 —— 不少 OpenAI 兼容服务遇到 `content: ""` 且没有 tool_calls
 * 的 assistant 消息会直接拒收，等于让「超时」这一件事把后面的对话也弄坏。
 * 写一句声明既躲开这个问题，也顺手告诉用户「刚才为什么停了、现在可以点选项」。
 */
export function agentAskTimeoutTurnNote(locale?: 'zh-CN' | 'en'): string {
  if (locale === 'en') {
    return 'Question timed out — this turn ended without picking an option for you. '
      + 'Click an option above (or tell me what to do) and I will continue from there.'
  }
  return '等待你的回答超时，本回合已结束，没有替你选择。\n'
    + '可以点上面那张卡片里的选项（会作为一条新消息继续），或直接告诉我怎么做。'
}

function pickText(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function pickFlag(source: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'boolean') return value
    if (typeof value === 'number') return value !== 0
    if (typeof value === 'string') {
      const text = value.trim().toLowerCase()
      if (['true', '1', 'yes', 'on'].includes(text)) return true
      if (['false', '0', 'no', 'off'].includes(text)) return false
    }
  }
  return undefined
}

/**
 * 把模型的原始参数归一化成卡片能直接渲染的结构。
 *
 * 模型写字段名并不稳定（`question` / `prompt` / `message`，`options` 里塞字符串或对象），
 * 这里做一次兜底，失败时返回 null 让上层回一条「参数不合法」给模型自己改。
 * `id` 刻意由**下标**生成而不是随机：模型看到的答案里带 `optionId`，
 * 顺序比随机串更好对照，也不会因为一次重试换掉用户刚点的那个按钮。
 */
export function normalizeAgentAskRequest(
  raw: unknown,
  requestId: string,
): AgentAskRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const source = raw as Record<string, unknown>

  const question = pickText(source, ['question', 'prompt', 'message', 'title', 'ask'])
  if (!question) return null
  const detail = pickText(source, ['detail', 'details', 'description', 'context', 'explain'])

  const rawOptions = Array.isArray(source.options)
    ? source.options
    : Array.isArray(source.choices)
      ? source.choices
      : Array.isArray(source.buttons)
        ? source.buttons
        : []

  const options: AgentAskOption[] = []
  const seen = new Set<string>()
  for (const item of rawOptions) {
    if (options.length >= AGENT_ASK_MAX_OPTIONS) break
    let label = ''
    let description = ''
    let recommended = false
    if (typeof item === 'string') {
      label = item.trim()
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const option = item as Record<string, unknown>
      label = pickText(option, ['label', 'title', 'text', 'value', 'name'])
      description = pickText(option, ['description', 'desc', 'hint', 'detail'])
      recommended = pickFlag(option, ['recommended', 'recommend', 'isRecommended', 'default']) === true
    }
    if (!label || seen.has(label)) continue
    seen.add(label)
    options.push({
      id: String(options.length + 1),
      label,
      ...(description ? { description } : {}),
      ...(recommended ? { recommended: true } : {}),
    })
  }

  const allowCustomInput = pickFlag(source, ['allowCustomInput', 'allowCustom', 'custom', 'allowInput']) !== false
  const customPlaceholder = pickText(source, ['customPlaceholder', 'placeholder', 'inputPlaceholder'])

  return {
    id: requestId,
    question,
    ...(detail ? { detail } : {}),
    options,
    /*
     * 没有任何选项时必须保留自由输入，否则这张卡是**死卡**：既没有按钮可点，
     * 也没有输入框可填，用户只能干等到 10 分钟超时。
     */
    allowCustomInput: options.length ? allowCustomInput : true,
    ...(customPlaceholder ? { customPlaceholder } : {}),
  }
}

/**
 * 工具结果文本（回给模型）。
 *
 * 用 JSON 而不是一句话：模型要据此决定下一步（点了哪个按钮 / 自己写了什么），
 * 字段名固定比自然语言好读，也方便它在后续回答里引用用户原话。
 *
 * ── 超时分支（2026-11-12 改）──────────────────────────────────────────────
 * 超时不再给模型任何「继续做」的指引：这条输出只用于**留痕**（历史里那张卡片
 * 靠它显示「等待超时，已结束」），provider 看到 `reason: 'timeout'` 会立刻结束
 * 本回合，模型根本没有机会读到它、更不会替用户挑一个方案往下做。
 */
export function formatAgentAskAnswer(answer: AgentAskAnswer): string {
  if (answer.kind === 'option') {
    return JSON.stringify({
      ok: true,
      answered: true,
      answer: answer.label,
      optionId: answer.optionId,
      ...(answer.description ? { optionDescription: answer.description } : {}),
    })
  }
  if (answer.kind === 'custom') {
    return JSON.stringify({ ok: true, answered: true, answer: answer.text, custom: true })
  }
  if (answer.reason === 'unavailable') {
    return JSON.stringify({
      ok: false,
      answered: false,
      cancelled: true,
      reason: 'unavailable',
      hint: 'There is no interactive chat here to show a question card. Do not call ask-me again in this context; write the question in your answer instead (or pick the safest non-destructive option and say what you assumed).',
    })
  }
  if (answer.reason === 'timeout') {
    return JSON.stringify({
      ok: false,
      answered: false,
      cancelled: true,
      reason: 'timeout',
      hint: 'The user did not answer in time, so this turn ended without choosing for them. Do not pick an option on the user\'s behalf.',
    })
  }
  return JSON.stringify({
    ok: false,
    answered: false,
    cancelled: true,
    reason: answer.reason,
    hint: 'The user did not answer the question. Do not call ask-me again for the same question; stop and explain what you were about to do, or continue with the safest option if it is non-destructive.',
  })
}

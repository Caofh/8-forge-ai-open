import { BrowserWindow } from 'electron'
import type { ChatMessage, MessageAttachment, ModelProfile } from '../../shared/agents/types'
import { modelReasoningEffortParam, parseModelRequestParams, modelDisplayName } from '../../shared/agents/types'
import { formatBytes, isPersistedImageAttachment } from '../../shared/agents/attachments'
import { buildAnthropicMessagesUrl, buildOpenAIChatUrl } from '../agents/url'
import { agentFetch, httpStatusLabel } from '../agents/http'
import { readAnthropicSseEvents, readSseJsonPayloads } from '../agents/stream/sse-reader'
import { createModelLogRequestId, logModelRequest, logModelResponse } from '../agents/model-logger'
import { loadAgentConfig, loadActiveModel } from '../agents/storage'
import { loadSession } from '../agents/sql-DB/session-db'
import {
  SESSION_REFERENCE_CONTENT_VERSION,
  buildSessionReferenceContent,
  isStaleSessionReference,
} from '../../shared/documents/session-reference'
import type {
  DocumentChatModelOption,
  DocumentChatProgressEvent,
  DocumentChatRequest,
  DocumentChatResult,
  DocumentEditMode,
  DocumentSessionReference,
} from '../../shared/documents/types'

/**
 * 文档 AI 助手：单轮（可带历史）流式对话。
 *
 * 与主 Agent 不同，这里刻意不带工具循环：
 * 目标是「协助润色 / 续写 / 改写当前文档」，只需要模型产出文本，
 * 由渲染层决定是否把它写回文档，避免文档窗口里出现文件系统写操作。
 */

const runningRuns = new Map<string, AbortController>()

/**
 * 先于运行抵达的「停止」请求。
 *
 * `document:abort-chat` 与 `document:run-chat` 是两条独立 IPC：用户点「停止」
 * 时目标 runId 可能还没进 runningRuns（例如请求还在 resolveModel / 建消息阶段），
 * 这时旧实现 `runningRuns.get(runId)?.abort()` 取到 undefined 就静默丢弃，
 * 模型会照常跑完整轮 —— 表现正是「点了停止没有立即停下」。
 * 与 electron/agents/service.ts 的 abortRequestedBeforeActive 同一套账本：
 * 先记账，runDocumentChat 注册 controller 时立刻消费并中止。
 */
const abortRequestedRuns = new Set<string>()

function broadcast(event: DocumentChatProgressEvent) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('document:chat-progress', event)
  }
}

function emitProgress(
  request: DocumentChatRequest,
  kind: DocumentChatProgressEvent['kind'],
  payload: { message?: string; delta?: string } = {},
) {
  broadcast({
    runId: request.runId,
    documentId: request.documentId,
    kind,
    timestamp: new Date().toISOString(),
    ...payload,
  })
}

const MODE_HINT: Record<DocumentEditMode, string> = {
  rich: '用户正在富文本模式下编辑这篇文档。',
  source: '用户正在源码（Markdown）模式下编辑这篇文档。',
  preview: '用户正在仅预览模式下阅读这篇文档。',
}

function buildSystemPrompt(request: DocumentChatRequest, model: ModelProfile) {
  const content = request.documentContent.trim()
  return [
    '你是 8-forge-ai 内置的文档写作助手，服务于一篇 Markdown 文档。',
    '要求：',
    '1. 只输出与这篇文档相关的内容，不要寒暄、不要解释自己的身份。',
    '2. 当你的回答需要改动文档正文时，把「改好后的完整文档」放在唯一的 ```markdown 代码块里返回，代码块之前用一句话说明改动点。',
    '3. 当用户只是提问或讨论时，正常用 Markdown 回答，不要输出整篇文档。',
    '4. 保持原文的语言、语气与 Markdown 结构（标题层级、列表、表格等）。',
    '5. 不要编造文档里没有的事实；需要补充信息时先向用户确认。',
    '6. 用户可能随消息附带图片或文件附件，请把它们当作这篇文档的补充材料（例如参照图、数据文件）来理解。',
    '7. 用户可能引用某个 Ai-agent 会话的记录作为参考材料，请把那段记录当作已确认的背景信息：其中的结论、术语、约定可以直接沿用，但不要把会话里的问答形式照搬进文档。',
    '8. 引用的会话记录是完整的纯文本转录（`## 序号. 角色` 分块），不是摘要。用户常说的「上面那个问题」「这条回答」就是指记录里对应的那一块——请直接在记录里找到它并逐条复述其中的字段、表格与结论，不要说记录被截断、也不要说看不到内容；除非记录里确实带着「已省略第 x–y 条消息」的说明，才说明那部分不在本次材料里。',
    MODE_HINT[request.mode ?? 'rich'] ?? '',
    '',
    `《${request.documentTitle || '未命名文档'}》当前正文：`,
    '```markdown',
    content || '（当前文档为空）',
    '```',
    `（模型：${modelDisplayName(model)}）`,
  ].filter(Boolean).join('\n')
}

function buildUserPrompt(request: DocumentChatRequest) {
  const prompt = request.prompt.trim()
  if (prompt) return prompt
  // 只发了附件、没写文字：不能沿用「给出改进建议」的兜底 —— 那句话会让模型
  // 完全无视附件，用户明明是想让助手看图/看文件。
  if (request.attachments?.length) {
    return '请先说明你从我附上的内容里读到了什么，再给出与当前文档相关的建议。'
  }
  // 只引用了会话、没写文字：同理，用户想让模型基于那轮讨论给意见，
  // 而不是泛泛地「改进这篇文档」。
  if (request.references?.length) {
    return '请结合我引用的这段会话记录，看看当前文档有没有需要补充或修正的地方。'
  }
  return '请根据当前文档内容给出改进建议。'
}

/**
 * 单个文本附件内联进提示词的上限。
 *
 * 文档助手刻意不带工具循环（见文件头注释），模型没法自己去读文件路径，
 * 所以文本类附件必须把内容直接带进上下文；这里给一个上限，
 * 避免一份大日志把文档正文挤出上下文窗口。
 */
const ATTACHMENT_TEXT_MAX = 32_000

function truncateAttachmentText(text: string) {
  if (text.length <= ATTACHMENT_TEXT_MAX) return text
  return `${text.slice(0, ATTACHMENT_TEXT_MAX)}\n…[内容过长已截断，原文共 ${text.length} 字符]`
}

/**
 * 附件在提示词里的文字描述。
 *
 * 不复用 shared 的 buildTextWithFiles：那套是给带 read_file 工具的 Agent 用的，
 * 只给模型一个本地绝对路径；文档助手没有工具，路径毫无意义，必须内联内容。
 * 图片不在这里描述，而是作为多模态内容块单独下发（见 toOpenAIMessages / toAnthropicMessages）。
 */
function describeAttachments(attachments?: MessageAttachment[]) {
  const items = (attachments ?? []).filter((item) => item.kind !== 'image')
  if (!items.length) return ''
  const blocks = items.map((item) => {
    const meta = `${item.name}（${item.mimeType || 'unknown'}，${formatBytes(item.size)}）`
    const text = item.textContent?.trim()
    if (!text) return `- 文件附件：${meta} —— 该类型无法直接读取内容，仅作参考。`
    return `- 文件附件：${meta}\n\`\`\`\n${truncateAttachmentText(text)}\n\`\`\``
  })
  return ['附件内容：', ...blocks].join('\n')
}

/**
 * 引用会话内容在提示词里的兜底上限。
 *
 * 快照本身已经由渲染层按预算压好（见 `@/utils/document-session-reference`，
 * 超预算时保留头部 + 最新几条并插入省略说明），所以这里正常情况下**不应触发**。
 * 保留这个上限只为兜住升级前写进库里的老数据与异常写入。
 *
 * 关键：绝不能「从头累加、超了砍尾巴」。实测事故正是这样发生的 ——
 * 用户在 30 条消息的会话里要的是第 29 条回答，而按前缀截断后，
 * 模型收到的记录在第 24 条就断了，于是它回复「会话记录被截断，无法还原」。
 * 因此超限时同样按「保头 + 保尾」丢弃中间，尾部（最新结论）必须留住。
 */
const SESSION_REFERENCE_TEXT_MAX = 200_000

/** 超上限时头部最多占用的比例，其余留给尾部 */
const SESSION_REFERENCE_HEAD_RATIO = 0.55

/**
 * 超长记录按字符截断，但保留尾部。
 *
 * 粒度只能是字符（拿到的是已压好的纯文本，没有消息边界可用），
 * 因此只在兜底场景触发：正常路径上渲染层已经按整条消息丢弃过一遍。
 */
function truncateSessionReferenceText(text: string) {
  if (text.length <= SESSION_REFERENCE_TEXT_MAX) return text
  const budget = SESSION_REFERENCE_TEXT_MAX - 200
  const headLen = Math.floor(budget * SESSION_REFERENCE_HEAD_RATIO)
  const tailLen = budget - headLen
  const omitted = text.length - headLen - tailLen
  return [
    text.slice(0, headLen),
    `…[为控制长度，中间 ${omitted} 字符已省略；以下为记录的尾部（最新内容）]…`,
    text.slice(text.length - tailLen),
  ].join('\n')
}

/**
 * 「引用 agent 会话」在提示词里的呈现。
 *
 * `contentIds`：哪些会话在这一条消息里下发记录正文。
 *
 * 只有「每个会话最近一次出现的那一轮」带全文，更早的轮次只留标题行 ——
 * 与附件、图片的省略策略同理：同一份记录每轮重发只会把上下文吃满。
 *
 * 关键点：判断粒度是**会话**而不是「消息是不是最后一条」。
 *  - 用户引用会话之后往往会连着追问几轮（「这条不对，重写」「你自己从附件里找啊」），
 *    那些追问轮本身不带引用。若按「当前轮是否带引用」判断，模型从第二轮起
 *    就再也看不到记录，只能反复回复「会话记录没有随消息下发」—— 线上即如此。
 *  - 反过来，如果只认「最后一条带引用的消息」，那么文档里先后引用过两个会话时，
 *    较早那个会永远只剩标题行。
 * 所以按 sessionId 各自定位到它最近的一次引用轮，由那一轮携带正文。
 */
function describeSessionReferences(
  references: DocumentSessionReference[] | undefined,
  contentIds?: Set<string>,
) {
  if (!references?.length) return ''
  const blocks = references.map((item) => {
    // 单行摘要用「· 」拼接：项目名 / 工作区路径 / 消息数，不要互相套括号
    // （会话名后面那一层括号只包摘要本身，里面再嵌括号读起来会打结）。
    const scope = [
      item.projectName ? `项目：${item.projectName}` : '',
      item.projectRootPath ?? '',
      item.messageCount ? `${item.messageCount} 条消息` : '',
    ].filter(Boolean).join(' · ')
    const head = `- 引用 agent 会话：${item.title || item.sessionId}${scope ? `（${scope}）` : ''}`
    if (contentIds && !contentIds.has(item.sessionId)) {
      return `${head}\n  （记录正文已在引用当轮完整下发，此处不重复）`
    }
    const text = item.content?.trim() ?? ''
    if (!text) return `${head}\n  （该会话暂无内容）`
    return `${head}\n\`\`\`\n${truncateSessionReferenceText(text)}\n\`\`\``
  })
  return ['引用的 agent 会话记录（作为本次写作的参考材料）：', ...blocks].join('\n')
}

/** 本轮用户消息里可下发给模型的图片（含历史轮次）。 */
function inlineImages(attachments?: MessageAttachment[]) {
  return (attachments ?? []).filter((item) => item.kind === 'image' && isPersistedImageAttachment(item))
}

type ConversationMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string
  /** 用户消息可携带附件；助手消息恒为空 */
  attachments?: MessageAttachment[]
  /** 用户消息引用的 agent 会话；助手消息恒为空 */
  references?: DocumentSessionReference[]
  /**
   * 本条消息里需要下发记录正文的 sessionId 集合。
   *
   * 按「会话」而不是「消息」判断：同一个会话可能被引用过多次，
   * 只有最近一次需要带正文；而文档里先后引用过不同会话时，各自的最近一次都要带。
   * （见 describeSessionReferences 的说明）
   */
  referenceContentIds?: Set<string>
}

/**
 * 历史最多回带的轮数（引用轮除外，见下）
 */
const HISTORY_MESSAGE_LIMIT = 20

/**
 * 重建旧版本快照。
 *
 * v1 的快照是**前缀截断**的：总量 60k / 单条 6k，超了就砍尾巴 —— 恰好砍掉用户
 * 要引用的最新那条回答。这类快照已经跟着消息落进 documents.db，光改生成逻辑
 * 救不回老文档（重开文档、继续追问时依然是残缺记录）。
 *
 * 这里在发送前按当前的 sessionId 重新读一次会话、按新算法重建，
 * 只替换内存里的这一轮请求，**不写回库**：落库的旧记录保持原样，
 * 等这条消息重新落库时自然带上新快照，避免在主进程里做文档表的写操作。
 * 会话已被删除 / 读取失败时退回原快照 —— 有残缺记录也好过整轮报错。
 */
function refreshStaleReferences(
  references: DocumentSessionReference[] | undefined,
): DocumentSessionReference[] | undefined {
  if (!references?.length) return references
  if (!references.some(isStaleSessionReference)) return references
  return references.map((reference) => {
    if (!isStaleSessionReference(reference)) return reference
    try {
      const session = loadSession(reference.sessionId)
      if (!session?.messages?.length) return reference
      return {
        ...reference,
        contentVersion: SESSION_REFERENCE_CONTENT_VERSION,
        messageCount: session.messages.length,
        content: buildSessionReferenceContent(
          session,
          reference.projectName
            ? { id: reference.projectId, name: reference.projectName, rootPath: reference.projectRootPath ?? '' }
            : null,
        ),
      }
    } catch {
      return reference
    }
  })
}

function buildMessages(request: DocumentChatRequest, model: ModelProfile): ConversationMessage[] {
  const history = (request.history ?? [])
    // 只有图片、没有文字的消息也要保留，否则历史里的截图会凭空消失。
    .filter((item) => item.content.trim() || item.attachments?.length || item.references?.length)
    // 升级前落库的快照是前缀截断的，先按当前格式重建（见 refreshStaleReferences）。
    .map((item) => (item.references?.length
      ? { ...item, references: refreshStaleReferences(item.references) }
      : item))

  /** 每个会话在历史里最后一次出现的消息下标 */
  const latestReferenceAt = new Map<string, number>()
  history.forEach((item, index) => {
    if (item.role !== 'user') return
    for (const reference of item.references ?? []) latestReferenceAt.set(reference.sessionId, index)
  })

  /**
   * 截断历史时必须把「各会话最近一次引用轮」钉住。
   *
   * 用户引用会话后常一路追问下去，引用轮很快就会滑出 `slice(-20)` 的窗口；
   * 一旦它被截掉，记录全文就再也进不了上下文，而用户看到的引用标签还在。
   * 被钉住的引用轮全部早于窗口内的消息，因此按原顺序放到最前面即可 ——
   * 带上原始下标（`originIndex`）供下面判断「这是不是该会话的最近一次引用」。
   */
  const recentFrom = Math.max(0, history.length - HISTORY_MESSAGE_LIMIT)
  const pinned = [...new Set(latestReferenceAt.values())]
    .filter((index) => index < recentFrom)
    .sort((a, b) => a - b)
    .map((index) => ({ item: history[index], originIndex: index }))
  const tail = [
    ...pinned,
    ...history.slice(recentFrom).map((item, offset) => ({ item, originIndex: recentFrom + offset })),
  ]

  const messages: ConversationMessage[] = [
    { role: 'system', content: buildSystemPrompt(request, model) },
    ...tail.map(({ item }) => ({
      role: item.role,
      content: item.content,
      ...(item.role === 'user' && item.attachments?.length ? { attachments: item.attachments } : {}),
      ...(item.role === 'user' && item.references?.length ? { references: item.references } : {}),
    })),
    {
      role: 'user',
      content: buildUserPrompt(request),
      ...(request.attachments?.length ? { attachments: request.attachments } : {}),
      ...(request.references?.length
        ? { references: refreshStaleReferences(request.references) }
        : {}),
    },
  ]

  /**
   * 为每条消息算出「它需要下发哪些会话的正文」。
   *
   * 规则：一个会话只在它**最近一次出现的那条消息**里下发全文，更早的轮次只留标题行。
   * 详见 describeSessionReferences —— 按会话而非按消息判断，既保证追问轮仍看得到记录，
   * 也保证文档里先后引用过多个会话时，各自都还有一次全文。
   */
  const lastMessageIndex = messages.length - 1
  /** 本轮引用过的会话：它们已经由当前轮带全文，历史轮里同名的引用不能再重复一份 */
  const currentTurnIds = new Set(
    (messages[lastMessageIndex].references ?? []).map((reference) => reference.sessionId),
  )
  const contentIdsByMessage = new Map<number, Set<string>>()
  messages.forEach((message, index) => {
    if (message.role !== 'user' || !message.references?.length) return
    const ids = new Set<string>()
    const isCurrentTurn = index === lastMessageIndex
    // messages[0] 是 system，历史消息整体后移一位
    const originIndex = isCurrentTurn ? -1 : tail[index - 1]?.originIndex
    for (const reference of message.references) {
      // 当前轮的引用不在 history 里，它天然就是该会话的「最近一次」；
      // 历史轮则比对原始下标，等于它才是最后一次。
      if (isCurrentTurn) {
        ids.add(reference.sessionId)
        continue
      }
      if (currentTurnIds.has(reference.sessionId)) continue
      if (latestReferenceAt.get(reference.sessionId) === originIndex) {
        ids.add(reference.sessionId)
      }
    }
    // 即使集合为空也要登记：空集合 = 这条消息里的引用全部只留标题行。
    // 若省略不登记，describeSessionReferences 会把 undefined 当成「全部带正文」。
    contentIdsByMessage.set(index, ids)
  })

  return messages.map((message, index) => (
    contentIdsByMessage.has(index)
      ? { ...message, referenceContentIds: contentIdsByMessage.get(index) }
      : message
  ))
}

/** 用户消息文本：正文 + 引用会话 + 附件文字描述（图片走多模态，不重复描述）。 */
function userMessageText(message: ConversationMessage) {
  return [
    message.content.trim(),
    describeSessionReferences(message.references, message.referenceContentIds),
    describeAttachments(message.attachments),
  ]
    .filter(Boolean)
    .join('\n\n')
}

type OpenAIChatMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string | Array<Record<string, unknown>>
}

function toOpenAIMessages(messages: ConversationMessage[]): OpenAIChatMessage[] {
  return messages.map((message) => {
    if (message.role !== 'user') return { role: message.role, content: message.content }
    const images = inlineImages(message.attachments)
    const text = userMessageText(message)
    if (!images.length) return { role: 'user', content: text }
    const parts: Array<Record<string, unknown>> = []
    if (text) parts.push({ type: 'text', text })
    for (const image of images) {
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${image.mimeType};base64,${image.data}` },
      })
    }
    return { role: 'user', content: parts }
  })
}

function toAnthropicMessages(messages: ConversationMessage[]) {
  return messages
    .filter((message) => message.role !== 'system')
    .map((message) => {
      if (message.role !== 'user') return { role: 'assistant' as const, content: message.content }
      const images = inlineImages(message.attachments)
      const text = userMessageText(message)
      if (!images.length) return { role: 'user' as const, content: text }
      const blocks: Array<Record<string, unknown>> = []
      for (const image of images) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: image.mimeType, data: image.data },
        })
      }
      if (text) blocks.push({ type: 'text', text })
      return { role: 'user' as const, content: blocks }
    })
}

function requestParams(model: ModelProfile): Record<string, unknown> {
  const reasoningEffort = modelReasoningEffortParam(model)
  return {
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...parseModelRequestParams(model),
  }
}

function resolveModel(modelId?: string): ModelProfile {
  const config = loadAgentConfig()
  const picked = modelId
    ? config.models.find((item) => item.id === modelId)
    : (config.models.find((item) => item.id === config.activeModelId) ?? config.models[0])
  if (picked) return picked
  const active = loadActiveModel()
  if (active) return active
  throw new Error('尚未配置模型，请先在「Ai-agent → 设置」中配置模型后再使用文档助手。')
}

export function listDocumentChatModels(): DocumentChatModelOption[] {
  const config = loadAgentConfig()
  return config.models.map((model) => ({
    id: model.id,
    name: modelDisplayName(model),
    modelId: model.modelId,
    reasoningEffort: model.reasoningEffort,
    active: model.id === config.activeModelId,
  }))
}

export function abortDocumentChat(runId: string): void {
  const controller = runningRuns.get(runId)
  if (controller) {
    // abort 后不再从 runningRuns 里删：runDocumentChat 的 finally 会负责清理。
    // 这里提前删会让「运行中」的 controller 变成孤儿，脱离 abortAllDocumentChats 的覆盖范围。
    controller.abort()
    return
  }
  // 还没注册 controller（请求仍在准备阶段）：记账，注册时立刻中止。
  abortRequestedRuns.add(runId)
}

export function abortAllDocumentChats(): void {
  for (const controller of runningRuns.values()) controller.abort()
  runningRuns.clear()
}

async function runOpenAIChat(
  model: ModelProfile,
  request: DocumentChatRequest,
  messages: ConversationMessage[],
  signal: AbortSignal,
): Promise<DocumentChatResult> {
  const url = buildOpenAIChatUrl(model.baseUrl)
  const requestId = createModelLogRequestId()
  const requestBody = {
    model: model.modelId,
    messages: toOpenAIMessages(messages),
    ...requestParams(model),
    stream: true,
    stream_options: { include_usage: true },
  }
  logModelRequest('openai', {
    url,
    protocol: model.protocol,
    modelId: model.modelId,
    iteration: 1,
    requestId,
    callType: 'document_chat',
    userQuestion: request.prompt,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.apiKey}` },
    body: requestBody,
  })

  const res = await agentFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.apiKey}` },
    body: JSON.stringify(requestBody),
    signal,
  })
  if (!res.ok) {
    const errorBody = await res.text().catch(() => '')
    logModelResponse('openai', {
      iteration: 1,
      requestId,
      callType: 'document_chat',
      status: res.status,
      body: { finishReason: 'error', error: errorBody || httpStatusLabel(res) },
    })
    throw new Error(errorBody || httpStatusLabel(res))
  }
  if (!res.body) throw new Error('模型未返回流式内容')

  let content = ''
  let reasoning = ''
  let tokenUsage: DocumentChatResult['tokenUsage']
  for await (const payload of readSseJsonPayloads(res.body, signal)) {
    const usage = payload.usage as {
      prompt_tokens?: number
      completion_tokens?: number
      input_tokens?: number
      output_tokens?: number
    } | null | undefined
    if (usage) {
      tokenUsage = {
        inputTokens: usage.prompt_tokens ?? usage.input_tokens,
        outputTokens: usage.completion_tokens ?? usage.output_tokens,
      }
    }
    const delta = (payload.choices as Array<{ delta?: {
      content?: string | null
      reasoning_content?: string | null
      reasoning?: string | null
    } }> | undefined)?.[0]?.delta
    if (!delta) continue
    const reasoningDelta = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : typeof delta.reasoning === 'string' ? delta.reasoning : ''
    if (reasoningDelta) {
      reasoning += reasoningDelta
      emitProgress(request, 'reasoning_delta', { delta: reasoningDelta })
    }
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content
      emitProgress(request, 'text_delta', { delta: delta.content })
    }
  }

  logModelResponse('openai', {
    iteration: 1,
    requestId,
    callType: 'document_chat',
    status: res.status,
    body: {
      finishReason: content.trim() ? 'stop' : 'empty',
      content: content || null,
      reasoning: reasoning || null,
      responseMode: 'stream',
    },
  })

  return { content: content.trim(), reasoning: reasoning.trim() || undefined, tokenUsage }
}

async function runAnthropicChat(
  model: ModelProfile,
  request: DocumentChatRequest,
  messages: ConversationMessage[],
  signal: AbortSignal,
): Promise<DocumentChatResult> {
  const url = buildAnthropicMessagesUrl(model.baseUrl)
  const requestId = createModelLogRequestId()
  const system = messages.filter((item) => item.role === 'system').map((item) => item.content).join('\n\n')
  const requestBody = {
    model: model.modelId,
    max_tokens: 8000,
    ...requestParams(model),
    system,
    messages: toAnthropicMessages(messages),
    stream: true,
  }
  logModelRequest('anthropic', {
    url,
    protocol: model.protocol,
    modelId: model.modelId,
    iteration: 1,
    requestId,
    callType: 'document_chat',
    userQuestion: request.prompt,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': model.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: requestBody,
  })

  const res = await agentFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': model.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(requestBody),
    signal,
  })
  if (!res.ok) {
    const errorBody = await res.text().catch(() => '')
    logModelResponse('anthropic', {
      iteration: 1,
      requestId,
      callType: 'document_chat',
      status: res.status,
      body: { finishReason: 'error', error: errorBody || httpStatusLabel(res) },
    })
    throw new Error(errorBody || httpStatusLabel(res))
  }
  if (!res.body) throw new Error('模型未返回流式内容')

  let content = ''
  let reasoning = ''
  let tokenUsage: DocumentChatResult['tokenUsage'] | undefined
  for await (const { event, data } of readAnthropicSseEvents(res.body, signal)) {
    if (event === 'message_start') {
      const message = data.message as { usage?: { input_tokens?: number; output_tokens?: number } } | undefined
      const usage = message?.usage
      if (usage) tokenUsage = { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens }
      continue
    }
    if (event === 'message_delta') {
      const usage = (data as { usage?: { output_tokens?: number } }).usage
      if (usage) tokenUsage = { ...tokenUsage, outputTokens: usage.output_tokens }
      continue
    }
    if (event !== 'content_block_delta') continue
    const delta = data.delta as { type?: string; thinking?: string; text?: string } | undefined
    if (delta?.type === 'thinking_delta' && delta.thinking) {
      reasoning += delta.thinking
      emitProgress(request, 'reasoning_delta', { delta: delta.thinking })
    } else if (delta?.type === 'text_delta' && delta.text) {
      content += delta.text
      emitProgress(request, 'text_delta', { delta: delta.text })
    }
  }

  logModelResponse('anthropic', {
    iteration: 1,
    requestId,
    callType: 'document_chat',
    status: res.status,
    body: {
      finishReason: content.trim() ? 'stop' : 'empty',
      content: content || null,
      reasoning: reasoning || null,
      responseMode: 'stream',
    },
  })

  return { content: content.trim(), reasoning: reasoning.trim() || undefined, tokenUsage }
}

function isAbortError(error: unknown) {
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'This operation was aborted')
}

export async function runDocumentChat(request: DocumentChatRequest): Promise<DocumentChatResult> {
  // resolveModel / buildMessages 同样包在 try 内：未配置模型属于可预期的用户态错误，
  // 必须作为 error 返回给渲染层展示，而不是让 IPC 直接 reject（那样界面只会静默无响应）。
  let controller: AbortController | null = null
  try {
    const model = resolveModel(request.modelId)
    const messages = buildMessages(request, model)
    controller = new AbortController()
    runningRuns.set(request.runId, controller)

    emitProgress(request, 'status', { message: '正在思考…' })
    const result = model.protocol === 'anthropic'
      ? await runAnthropicChat(model, request, messages, controller.signal)
      : await runOpenAIChat(model, request, messages, controller.signal)
    return result
  } catch (error) {
    if (isAbortError(error) || controller?.signal.aborted) {
      return { content: '', aborted: true }
    }
    return {
      content: '',
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    runningRuns.delete(request.runId)
  }
}

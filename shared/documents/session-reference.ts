import type { AgentSession, AgentSessionMeta, ChatMessage } from '../agents/types'
import type { DocumentSessionReference } from './types'

/**
 * 「办公助手 → 引用 agent 会话」的内容快照 —— 渲染层与主进程共用同一份实现。
 *
 * 办公助手跟文档助手是同一条链路（`document:run-chat`），刻意**不带工具循环**：
 * 模型没有 `read_file`，也没有读 agent 会话库的工具。所以引用某个会话时，
 * 必须先把会话记录压成纯文本带上，否则模型手上只剩一个标题。
 *
 * 为什么必须共用：
 *  - 渲染层在用户点选会话时生成快照（用于输入框标签与落库）；
 *  - 主进程在发现历史里的快照是旧版本时，需要就地重建一份
 *    （升级前落库的快照是被截断的，见 `SESSION_REFERENCE_CONTENT_VERSION`）。
 * 两处各写一份压缩逻辑，迟早会出现「新引用的完整、老引用的残缺」这种
 * 无法解释的差异，而且只有跨版本升级的用户才会遇到。
 */

/**
 * 快照格式版本。
 *
 * v1：总量 60k、单条 6k，**前缀截断** —— 丢掉的恰好是尾部（用户要的最新那条回答）。
 * v2：总量 200k、单条 40k，超预算时保头 + 保尾、按整条消息丢弃并插入省略说明。
 *
 * 落库的 `contentVersion` 低于此值的快照会在发送前被重建一次。
 */
export const SESSION_REFERENCE_CONTENT_VERSION = 2

/**
 * 单条引用记录的字符上限。
 *
 * 这个值要能容纳一整个真实会话的正文，而不是「一节摘录」：
 * 用户引用会话的意图是把那轮讨论**原样**交给模型（例如「把第 29 条回答落成正文」），
 * 一旦预算不够，被砍掉的恰好就是用户要的那条（实测事故即如此）。
 *
 * 上限只用来兜底异常长的会话（几十万字符）。正常 30 条消息的编程会话正文
 * 在 5 万～7 万字符量级，全文下发即可。
 */
export const SESSION_REFERENCE_CONTENT_MAX = 200_000

/**
 * 会话里单条消息正文的上限。
 *
 * 与附件文本（32k）同一量级：单条超长回答（整篇文档 / 大段代码）保留完整，
 * 但不允许一条消息把整份快照的预算吃光。
 */
const SESSION_REFERENCE_MESSAGE_MAX = 40_000

/** 一条消息的工具调用摘要里最多列几种工具名（其余并入「等」） */
const SESSION_REFERENCE_TOOL_KINDS = 6

/** 超出总预算时，头部最多占用的比例（其余留给尾部的最新结论） */
const SESSION_REFERENCE_HEAD_RATIO = 0.55

function truncate(text: string, max: number) {
  const value = text ?? ''
  if (value.length <= max) return value
  return `${value.slice(0, max)}\n…[内容过长已截断，原文共 ${value.length} 字符]`
}

function messageRoleLabel(role: string) {
  if (role === 'user') return '用户'
  if (role === 'assistant') return '助手'
  return role
}

/**
 * 一条消息的「工具调用摘要」。
 *
 * 只写工具名与次数、以及改动的文件路径：这是「那轮讨论到底做了什么」的最小信息量。
 * 不写工具输入与输出 —— 一个编程会话光工具输出就有几十万字符（实测 30 条消息
 * 398 次调用 ≈ 86 万字符），完整带上会直接挤掉会话正文本身，而正文才是用户要引用的东西。
 */
function describeToolRuns(message: ChatMessage): string {
  const parts: string[] = []
  const runs = message.toolRuns ?? []
  if (runs.length) {
    const counts = new Map<string, number>()
    for (const run of runs) {
      const name = run.name || 'tool'
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1])
    const listed = ordered
      .slice(0, SESSION_REFERENCE_TOOL_KINDS)
      .map(([name, count]) => (count > 1 ? `${name}×${count}` : name))
    const rest = ordered.length > SESSION_REFERENCE_TOOL_KINDS ? ' 等' : ''
    parts.push(`本轮工具调用 ${runs.length} 次：${listed.join('、')}${rest}`)
  }
  // 改动文件单独列：它比「调了几个工具」更能说明这一轮动了什么，
  // 而且数量少、长度短，不占预算。
  const changed = (message.fileChanges ?? []).map((item) => item.filePath).filter(Boolean)
  if (changed.length) {
    const listed = changed.slice(0, 8).join('、')
    parts.push(`改动文件：${listed}${changed.length > 8 ? ` 等 ${changed.length} 个` : ''}`)
  }
  return parts.length ? `（${parts.join(' · ')}）` : ''
}

/** 一条消息渲染成一个块（标题行 + 可选的工具摘要 + 正文） */
function renderMessageBlock(message: ChatMessage, index: number): string {
  const attachmentNames = message.attachments?.length
    ? `（附件：${message.attachments.map((item) => item.name).join('、')}）`
    : ''
  const lines = [`## ${index + 1}. ${messageRoleLabel(message.role)}${attachmentNames}`]
  const tools = describeToolRuns(message)
  if (tools) lines.push(tools)
  const text = message.content?.trim()
  lines.push(text ? truncate(text, SESSION_REFERENCE_MESSAGE_MAX) : '（无文本内容）')
  return lines.join('\n')
}

/**
 * 超预算时按「保头 + 保尾」丢弃中间的整条消息。
 *
 * 绝不能像 v1 那样从头累加、超了就砍尾巴：被砍掉的正好是最新那条回答，
 * 而那往往就是用户要引用的对象（实测事故：30 条消息取到的第 29 条回答只剩几百字，
 * 模型于是回复「会话记录被截断，无法还原」）。
 *
 * 丢弃粒度是「整条消息」而不是字符位置，避免把一句话劈成两半；
 * 中间插入一行说明省略了第几条到第几条，模型据此知道材料不完整。
 */
function joinBlocksWithinBudget(header: string, blocks: string[]): string {
  const joined = blocks.join('\n\n')
  if (header.length + joined.length <= SESSION_REFERENCE_CONTENT_MAX) {
    return [header, joined].filter(Boolean).join('\n\n').trimEnd()
  }

  const budget = SESSION_REFERENCE_CONTENT_MAX - header.length - 200
  const headBudget = Math.max(0, Math.floor(budget * SESSION_REFERENCE_HEAD_RATIO))

  let headCount = 0
  let headLen = 0
  while (headCount < blocks.length) {
    const len = blocks[headCount].length + 2
    if (headLen + len > headBudget) break
    headLen += len
    headCount += 1
  }

  // 尾部倒着取：最近的消息优先保住；只要单条不超总预算就至少保 1 条。
  let tailCount = 0
  let tailLen = 0
  while (tailCount < blocks.length - headCount) {
    const len = blocks[blocks.length - 1 - tailCount].length + 2
    if (tailCount > 0 && tailLen + len > budget - headLen) break
    if (tailCount === 0 && len > budget) break
    tailLen += len
    tailCount += 1
  }

  const omittedCount = Math.max(0, blocks.length - headCount - tailCount)
  const omittedChars = blocks
    .slice(headCount, blocks.length - tailCount)
    .reduce((sum, block) => sum + block.length + 2, 0)

  const marker = omittedCount > 0
    ? `…[为控制长度，已省略第 ${headCount + 1}–${blocks.length - tailCount} 条消息，共 ${omittedChars} 字符；` +
      `如需这部分内容，请让用户在输入框里再次引用该会话，或直接把需要的段落贴到对话里]…`
    : ''

  const parts = blocks.slice(0, headCount)
  if (marker) parts.push(marker)
  if (tailCount > 0) parts.push(...blocks.slice(blocks.length - tailCount))
  return [header, parts.join('\n\n')].filter(Boolean).join('\n\n').trimEnd()
}

/**
 * 快照里需要从项目上取的字段。
 *
 * 刻意不用完整的 `WorkspaceProject`：渲染层手里有整份项目对象，
 * 而主进程重建旧快照时只有落库的 projectName / projectRootPath，
 * 硬凑一个带 createdAt / updatedAt 的假项目只会让重建路径看起来更可信而已。
 */
export type SessionReferenceProject = {
  id?: string
  name?: string
  rootPath?: string
}

/** 把会话详情压成一段纯文本记录（结构对齐 AgentPanel 的「导出会话为文档」） */
export function buildSessionReferenceContent(
  session: AgentSession,
  project?: SessionReferenceProject | null,
): string {
  const headerLines: string[] = []
  if (project?.name) headerLines.push(`项目：${project.name}`)
  if (project?.rootPath) headerLines.push(`项目路径：${project.rootPath}`)
  if (session.description) headerLines.push(`会话描述：${session.description}`)

  const messages = session.messages ?? []
  headerLines.push(`消息数：${messages.length}`)

  if (!messages.length) {
    headerLines.push('', '（该会话暂无内容）')
    return headerLines.join('\n')
  }

  const blocks = messages.map((message, index) => renderMessageBlock(message, index))
  return joinBlocksWithinBudget(headerLines.join('\n'), blocks)
}

/**
 * 会话元信息 + 详情 → 可落库 / 可下发的引用对象。
 *
 * `title` 由调用方传入已翻译的展示值（会话默认标题存的是 i18n key，
 * 而快照会跟着消息一起落库 —— 存 key 的话重开文档后标题会变成一个裸 key）。
 */
export function buildSessionReference(options: {
  session: AgentSession
  meta?: AgentSessionMeta | null
  /**
   * 项目信息。取 `SessionReferenceProject`（id / 名字 / 路径）而不是完整的
   * `WorkspaceProject`：Ai-agent 的「引入会话」手里只有会话列表带来的这三项，
   * 快照也只用到它们，没必要为凑类型造一份带 createdAt 的假项目。
   */
  project?: SessionReferenceProject | null
  title: string
}): DocumentSessionReference {
  const { session, meta, project, title } = options
  return {
    sessionId: session.id,
    projectId: session.projectId || project?.id || '',
    projectName: project?.name ?? '',
    ...(project?.rootPath ? { projectRootPath: project.rootPath } : {}),
    title: title || session.title || session.id,
    contentVersion: SESSION_REFERENCE_CONTENT_VERSION,
    messageCount: session.messages?.length ?? meta?.messageCount ?? 0,
    content: buildSessionReferenceContent(session, project),
  }
}

/** 该引用对象的快照是否需要用当前格式重建 */
export function isStaleSessionReference(reference: DocumentSessionReference) {
  return (reference.contentVersion ?? 1) < SESSION_REFERENCE_CONTENT_VERSION
}

import type { AgentTrustDepth, ChatMessage, MessageAttachment, SlashChipMeta } from './types'

export const MAX_ATTACHMENTS_PER_MESSAGE = 25

const IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
])

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.csv', '.json', '.js', '.html',
])

const SUPPORTED_FILE_EXTENSIONS = new Set([
  '.csv', '.docx', '.html', '.js', '.json', '.md', '.pdf', '.png', '.txt', '.xlsx',
])

/**
 * 引入内容（文档正文 / 工作流摘要）的上限。
 *
 * 引入是为了让模型看到内容本身，而不是让一份长文档把上下文吃满：
 * 超出部分截断并注明原长度，用户仍可以用 read_file 之类的方式自行补齐。
 */
const SLASH_CHIP_CONTENT_MAX = 60_000

/**
 * 「引入会话」的上限，比文档 / 工作流宽松得多。
 *
 * 会话快照本身已经按 200k 总预算做过「保头 + 保尾、按整条消息丢弃」的裁剪
 * （见 shared/documents/session-reference.ts），而用户引入会话的意图就是
 * 把那段讨论原样交给模型。这里若沿用 60k 的前缀截断，砍掉的恰好是最新那条回答——
 * 与快照内部曾经踩过的坑（v1 事故）一模一样。因此这里只做兜底，
 * 上限直接对齐快照预算，正常情况不触发。
 */
const SLASH_CHIP_SESSION_CONTENT_MAX = 200_000

function truncateSlashChipContent(content?: string, max = SLASH_CHIP_CONTENT_MAX) {
  const text = content?.trim()
  if (!text) return ''
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…[内容过长已截断，原文共 ${text.length} 字符]`
}

/** 引入内容在提示词里的呈现：本轮带正文，历史轮次只留标题行（避免每轮重发整篇） */
function contentOrOmitted(content: string | undefined, withContent: boolean, max?: number) {
  if (!withContent) return '\n[内容仅在引入当轮下发，此处已省略]'
  const text = truncateSlashChipContent(content, max)
  return text ? `\n${text}` : ''
}

/**
 * 「引入文档」的存储位置说明。
 *
 * 文档正文存在 SQLite 里、不在工作区：模型没有读文档库的工具（read_file 只认工作区路径），
 * 因此除了正文快照，还要把库文件的物理位置与可直接执行的查询命令交给它 ——
 * 正文在历史轮次被省略之后，模型可以自己 `run_command` 执行 sqlite3 回查。
 *
 * 路径由主进程按运行环境给出（线上 ~/8-forge-ai、本地开发 ~/8-forge-ai-dev），
 * 这里只做展示、不拼任何目录；缺 storage 时（老消息 / 取路径失败）不输出这一段。
 */
function documentStorageBlock(chip: SlashChipMeta) {
  const storage = chip.storage
  if (!storage?.displayDir || !storage.fileName) return ''
  const { displayDir, fileName } = storage
  const escapedId = chip.id.replace(/'/g, "''")
  return [
    '',
    `存储位置（SQLite）：${displayDir}/${fileName}`,
    '读库命令（在工作区外的路径上直接执行）：',
    '```sh',
    `cd ${displayDir} && sqlite3 ${fileName} "SELECT content FROM documents WHERE id = '${escapedId}';"`,
    '```',
  ].join('\n')
}

/**
 * 「引入会话」的提示词段。
 *
 * 与文档 / 工作流同一条思路：会话记录存在 sessions.sqlite 里、不在工作区，模型的
 * read_file 读不到，所以选中时就把整段历史快照进 chip。区别在于这里额外带上
 * 项目信息 —— 同一段讨论发生在哪个仓库，直接决定模型该怎么理解它。
 *
 * 快照正文本身已经含 `项目：` / `项目路径：` / `消息数：` 头部（见
 * shared/documents/session-reference.ts），这里不再重复，只有正文缺失
 * （老数据 / 快照为空）时才用 chip 上的字段补一段说明。
 */
function sessionReferenceHeader(chip: SlashChipMeta) {
  const lines = [`\n[引入会话: ${chip.label} (${chip.id})]`]
  if (!chip.content?.trim()) {
    if (chip.projectName) lines.push(`所属项目：${chip.projectName}`)
    if (chip.projectRootPath) lines.push(`项目路径：${chip.projectRootPath}`)
    lines.push('[会话记录为空]')
  }
  return lines.join('\n')
}

export interface SendMessagePayload {
  content: string
  attachments?: MessageAttachment[]
  locale?: 'zh-CN' | 'en'
  trustDepth?: AgentTrustDepth
  /** slash 命令选中的 Skill / MCP 标签，随消息持久化用于历史 tag 渲染 */
  slashChips?: SlashChipMeta[]
}

export function fileExtension(name: string) {
  return name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : ''
}

export function isSupportedAttachmentFile(name: string) {
  // return SUPPORTED_FILE_EXTENSIONS.has(fileExtension(name))
  return true
}

export function isImageMime(mimeType: string) {
  return IMAGE_MIME_TYPES.has(mimeType)
}

export function isTextLikeFile(name: string) {
  return TEXT_EXTENSIONS.has(fileExtension(name))
}

export function attachmentFileType(name: string) {
  return fileExtension(name).slice(1) || 'file'
}

export function formatBytes(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

/** 判断图片附件是否仍含可渲染的 base64 数据（非压缩占位符） */
export function isPersistedImageAttachment(att: MessageAttachment): boolean {
  if (att.kind !== 'image') return false
  const data = att.data?.trim() ?? ''
  if (!data || data.startsWith('[base64')) return false
  return /^[A-Za-z0-9+/=]+$/.test(data)
}

export function buildTextWithFiles(
  content: string,
  attachments?: MessageAttachment[],
  slashChips?: SlashChipMeta[],
  /**
   * 引入内容（文档正文 / 工作流摘要）是否随本轮下发。
   *
   * 默认 'full'（本轮用户消息、以及截图翻译这类一次性调用）；agent 侧对更早的历史轮次传
   * 'omit'：内容已被模型读过，再每轮重发只会把上下文吃满 —— 与图片的省略策略同理。
   * 省略时仍保留 `[引入文档: 标题 (id)]` 这一行，模型至少知道当时引用了什么。
   */
  options?: { chipContent?: 'full' | 'omit' },
) {
  const files = attachments?.filter((a) => a.kind === 'file' || a.kind === 'code-review') ?? []
  const parts = [content.trim()]
  const withContent = options?.chipContent !== 'omit'

  // 将 slash 命令选中的 Skill / MCP / 工作流 / 文档 / 会话注入 prompt，供模型理解当前要使用的技能、服务与引入内容。
  // 注意：界面历史里以 tag 形式展示，这里仅影响发给模型的原始内容，不会污染 content。
  if (slashChips?.length) {
    for (const chip of slashChips) {
      if (chip.kind === 'skill') {
        parts.push(`\n[使用 Skill: ${chip.label} (${chip.id})${chip.scope ? `, ${chip.scope}` : ''}]`)
      } else if (chip.kind === 'mcp') {
        parts.push(`\n[使用 MCP 服务: ${chip.label} (${chip.id})]`)
      } else if (chip.kind === 'workflow') {
        parts.push(`\n[引入工作流: ${chip.label} (${chip.id})]${contentOrOmitted(chip.content, withContent)}`)
      } else if (chip.kind === 'document') {
        // 存储位置与内容分开：内容可以按轮次省略，但「正文存在哪个库」必须一直可见，
        // 否则模型在历史轮次里既看不到正文、也不知道去哪查。
        parts.push(
          `\n[引入文档: ${chip.label} (${chip.id})]${contentOrOmitted(chip.content, withContent)}${documentStorageBlock(chip)}`,
        )
      } else if (chip.kind === 'session') {
        // 会话记录同样可以按轮次省略正文；项目信息本就在快照正文里，省略正文后
        // 仍能从「引入会话: 标题」这一行知道当时引了哪段讨论。
        // 上限用会话专用的那张（200k）：快照内部已经按「保头 + 保尾」裁过，
        // 这里再按 60k 前缀截断会把最新那条回答砍掉。
        parts.push(
          `${sessionReferenceHeader(chip)}${contentOrOmitted(chip.content, withContent, SLASH_CHIP_SESSION_CONTENT_MAX)}`,
        )
      }
    }
  }

  for (const file of files) {
    const label = file.kind === 'code-review' ? '代码审查结果' : '文件'
    if (file.filePath) {
      // 本地工作区文件：只传绝对路径，大模型通过 read_file 工具按需读取
      parts.push(`\n---\n[${label}: ${file.name}]\n附件路径: ${file.filePath}\n---`)
    } else {
      // 普通上传/粘贴附件：只传元信息，不嵌入完整内容
      parts.push(`\n[附件: ${file.name} (${file.mimeType || 'unknown'}, ${formatBytes(file.size)})]`)
    }
  }
  return parts.filter(Boolean).join('\n')
}

/** 最近多少个 user 轮次保留图片附件；更早的图片替换为占位文本。 */
export const KEEP_RECENT_IMAGE_TURNS = 2

/**
 * 最近多少个 user 轮次保留「引入内容」正文（文档正文 / 工作流摘要）；更早的只留标签行。
 *
 * 与图片同档：用户引入一篇文档后通常要连着追问几句，这两轮必须能看见正文；
 * 再往后每轮重发一篇长文档只会把上下文挤满，收益远小于成本。
 */
export const KEEP_RECENT_SLASH_CONTENT_TURNS = 2

/**
 * 末尾 count 条 user 消息在 messages 里的下标。
 *
 * `filter` 用于「只统计带某种内容的轮次」：图片的省略策略是「最近 2 个**含图片**的轮次」，
 * 而不是「最近 2 个轮次」——中间夹着纯文字轮次时，图片不能因此提前被丢掉。
 */
export function recentUserMessageIndices(
  messages: ChatMessage[],
  count: number,
  filter?: (message: ChatMessage) => boolean,
): Set<number> {
  const indices = new Set<number>()
  if (count <= 0) return indices
  let remaining = count
  for (let index = messages.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    if (filter && !filter(message)) continue
    indices.add(index)
    remaining -= 1
  }
  return indices
}

export type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export function buildOpenAIUserContent(
  message: ChatMessage,
  /**
   * 历史消息里的图片默认不下发。
   *
   * 非最新轮的图片以 base64 形态留在 messages 里会被每一轮重发：实测出现过单请求
   * 1.0MB / 38 万 tokens 的样本，而模型在上一轮已经看过同一张图，重复下发没有增益。
   * 默认 'full' 以保持既有调用方（截图翻译等）行为不变，agent 侧对历史消息传 'omit'。
   *
   * `chipContent` 同理：引入的文档正文 / 工作流摘要只在引入当轮下发。
   */
  options?: { images?: 'full' | 'omit'; chipContent?: 'full' | 'omit' },
): string | OpenAIContentPart[] {
  const images = options?.images === 'omit'
    ? []
    : message.attachments?.filter((a) => a.kind === 'image' && isPersistedImageAttachment(a)) ?? []
  const omittedImages = options?.images === 'omit'
    ? message.attachments?.filter((a) => a.kind === 'image' && isPersistedImageAttachment(a)) ?? []
    : []
  const baseText = buildTextWithFiles(message.content, message.attachments, message.slashChips, {
    chipContent: options?.chipContent,
  })
  const text = omittedImages.length
    ? `${baseText}\n[${omittedImages.length} image attachment(s) omitted from history: ${omittedImages.map((a) => a.name).join(', ')}]`
    : baseText

  if (!images.length) return text

  const parts: OpenAIContentPart[] = []
  if (text) parts.push({ type: 'text', text })
  for (const image of images) {
    parts.push({
      type: 'image_url',
      image_url: { url: `data:${image.mimeType};base64,${image.data}` },
    })
  }
  return parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts
}

export type AnthropicContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }

export function buildAnthropicUserContent(
  message: ChatMessage,
  options?: { images?: 'full' | 'omit'; chipContent?: 'full' | 'omit' },
): string | AnthropicContentPart[] {
  const images = options?.images === 'omit'
    ? []
    : message.attachments?.filter((a) => a.kind === 'image' && isPersistedImageAttachment(a)) ?? []
  const omittedImages = options?.images === 'omit'
    ? message.attachments?.filter((a) => a.kind === 'image' && isPersistedImageAttachment(a)) ?? []
    : []
  const baseText = buildTextWithFiles(message.content, message.attachments, message.slashChips, {
    chipContent: options?.chipContent,
  })
  const text = omittedImages.length
    ? `${baseText}\n[${omittedImages.length} image attachment(s) omitted from history: ${omittedImages.map((a) => a.name).join(', ')}]`
    : baseText

  if (!images.length) return text

  const parts: AnthropicContentPart[] = []
  for (const image of images) {
    parts.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: image.mimeType,
        data: image.data,
      },
    })
  }
  if (text) parts.push({ type: 'text', text })
  return parts
}

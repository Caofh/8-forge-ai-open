import { BrowserWindow } from 'electron'
import {
  DEFAULT_DOCUMENT_SPACE_NAME,
  DEFAULT_DOCUMENT_TITLE,
  createDocument,
  createDocumentSpace,
  deleteDocument,
  getDocument,
  listDocumentSpaces,
  listDocumentSpaceNodes,
  renameDocument,
  saveDocumentContent,
} from '../../documents/db'
import type {
  DocumentLibraryChangePayload,
  DocumentMeta,
  DocumentOrigin,
  DocumentSpace,
} from '../../../shared/documents/types'

/**
 * 「文档-写作」模块的「增 / 删 / 改 / 读」—— Ai-agent 的四个内置工具。
 *
 * ── 为什么直接落到 documents/db ────────────────────────────────────────────
 * 文档正文存在 `agents/sql-DB/documents.sqlite`，不在工作区里，模型的
 * `read_file` / `write_file` 根本碰不到它（那两个工具只认工作区路径）。
 * 用户说「创建一篇文档」时，正确的落点就是文档模块的库，因此这四个工具
 * 直接调用文档模块的存储层 —— 与手工在「文档-写作」里新建 / 编辑完全同一条写库路径，
 * 不存在第二份文档数据。
 *
 * 为什么不走 IPC（`document:create` 那套）：那些 handler 是给**渲染层**用的，
 * 工具执行在主进程，绕过一层 IPC 只是少一次序列化；而且主进程拿得到会话 id，
 * 可以把「来源会话」一起记进文档（详情弹窗显示「项目名 - 会话名」），
 * IPC 那条路反而要多加参数。
 *
 * ── 定位方式与 `read_data_record` 一致 ────────────────────────────────────
 * 模型记不住 uuid，因此都接受「id / 完整标题 / 标题片段」；
 * 片段命中多条时不替它赌一条，而是把候选清单交回去让它自己挑。
 */

/** 单次返回的正文上限：与 read_file 的窗口预算同量级，避免一份长文档吃满上下文。 */
const MAX_READ_CHARS = 60_000

/** 从正文推导标题时取的前若干字符（标题栏放不下更长的） */
const DERIVED_TITLE_MAX = 40

function readArgs(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>
  }
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      return {}
    }
  }
  return {}
}

function text(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function fail(error: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ok: false, error, ...extra })
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface DocumentEntry {
  space: DocumentSpace
  document: DocumentMeta
}

/** 整个文档库摊平：工具都按「标题」定位，用不着先关心它在哪个空间。 */
function allDocuments(): DocumentEntry[] {
  return listDocumentSpaceNodes().flatMap((node) =>
    node.documents.map((document) => ({ space: node.space, document })),
  )
}

function catalog() {
  return listDocumentSpaceNodes().map((node) => ({
    spaceId: node.space.id,
    spaceName: node.space.name,
    documents: node.documents.map((document) => ({
      id: document.id,
      title: document.title,
      charCount: document.charCount,
      updatedAt: document.updatedAt,
    })),
  }))
}

/**
 * 按 id / 标题定位一篇文档。
 *
 * 匹配顺序（越靠前越确定）：id → 标题全等（忽略大小写） → 标题包含（唯一命中才算）。
 * 片段命中多条时返回候选，由模型照着真实标题再调一次 —— 猜错一次就改错文档，
 * 而改错文档是**不可撤销**的。
 */
function resolveDocument(
  query: string,
): { entry: DocumentEntry } | { error: string; extra?: Record<string, unknown> } {
  const keyword = query.trim()
  if (!keyword) {
    return {
      error: 'document is required（文档 id 或标题）',
      extra: { hint: '不带参数调用 read_document 可以先看整个文档库的目录。', catalog: catalog() },
    }
  }

  const entries = allDocuments()

  const byId = entries.find((item) => item.document.id === keyword)
  if (byId) return { entry: byId }

  const lower = keyword.toLowerCase()
  const byExactTitle = entries.find((item) => item.document.title.trim().toLowerCase() === lower)
  if (byExactTitle) return { entry: byExactTitle }

  const byPartialTitle = entries.filter((item) => item.document.title.toLowerCase().includes(lower))
  if (byPartialTitle.length === 1) return { entry: byPartialTitle[0] }
  if (byPartialTitle.length > 1) {
    return {
      error: `标题里含「${keyword}」的文档有 ${byPartialTitle.length} 篇，请用完整标题或 id 再调用一次：`,
      extra: {
        candidates: byPartialTitle.map((item) => ({
          id: item.document.id,
          title: item.document.title,
          spaceName: item.space.name,
        })),
      },
    }
  }

  return {
    error: `文档库里没有匹配「${keyword}」的文档。`,
    extra: { catalog: catalog() },
  }
}

/**
 * 选定「创建到哪个空间」。
 *
 * - 没传 `space`：用第一个空间；库还是空的就建一个默认空间（与文档模块首次打开时同名）；
 * - 传了名字 / id：先按 id、再按全等名、再按片段名匹配；一个都没命中就**按这个名字新建**。
 *   不报错是有意的：模型说「写到技术文档空间」时，用户想要的是「这篇文档在技术文档里」，
 *   而不是一句「空间不存在，请先手动创建」。
 */
function resolveSpaceForCreate(rawSpace: unknown): { space: DocumentSpace; created: boolean } {
  const keyword = text(rawSpace)
  const spaces = listDocumentSpaces()

  if (!keyword) {
    if (spaces.length) return { space: spaces[0], created: false }
    return { space: createDocumentSpace(DEFAULT_DOCUMENT_SPACE_NAME), created: true }
  }

  const lower = keyword.toLowerCase()
  const byId = spaces.find((space) => space.id === keyword)
  if (byId) return { space: byId, created: false }
  const byExactName = spaces.find((space) => space.name.trim().toLowerCase() === lower)
  if (byExactName) return { space: byExactName, created: false }
  const byPartialName = spaces.filter((space) => space.name.toLowerCase().includes(lower))
  if (byPartialName.length === 1) return { space: byPartialName[0], created: false }

  return { space: createDocumentSpace(keyword), created: true }
}

/**
 * 标题留空时从正文里推一个。
 *
 * 取第一条有用的行：优先 Markdown 标题（`# 如何做好一个IT程序员`），
 * 否则取第一行正文并去掉行首的 `#`、`>`、列表符号 —— 用户说「创建一篇文档，
 * 内容：如何做好一个IT程序员」时，模型很可能只传 content 不传 title，
 * 至少不该让文档停在「未命名文档」。
 */
function deriveTitle(content: string): string {
  const lines = content.split('\n').map((line) => line.trim()).filter(Boolean)
  if (!lines.length) return ''
  const heading = lines.find((line) => /^#{1,6}\s+\S/.test(line))
  const raw = (heading ?? lines[0]).replace(/^#{1,6}\s+/, '').replace(/^[>*-]\s+/, '').trim()
  return raw.length > DERIVED_TITLE_MAX ? raw.slice(0, DERIVED_TITLE_MAX) : raw
}

function summarize(entry: DocumentEntry, extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    id: entry.document.id,
    title: entry.document.title,
    spaceId: entry.space.id,
    spaceName: entry.space.name,
    charCount: entry.document.charCount,
    updatedAt: entry.document.updatedAt,
    ...extra,
  }
}

/** 新建后按 id 重新读一次，返回值里的字数 / 时间才是落库后的真实值。 */
function entryOf(documentId: string): DocumentEntry | null {
  const document = getDocument(documentId)
  if (!document) return null
  const space = listDocumentSpaces().find((item) => item.id === document.spaceId)
  if (!space) return null
  return { space, document }
}

/**
 * 通知所有窗口「文档库变了」。
 *
 * 写库发生在主进程，渲染层的文档面板看不见本地状态变化：不推这条事件，
 * 用户会看到「AI 说建好了，但左侧目录里没有这篇文档」，得手动重进模块才出现。
 * 失败不影响写库结果（写已经提交了），因此这里只吞掉异常。
 */
function broadcastLibraryChange(
  action: DocumentLibraryChangePayload['action'],
  entry: DocumentEntry,
) {
  const payload: DocumentLibraryChangePayload = {
    action,
    documentId: entry.document.id,
    title: entry.document.title,
    spaceId: entry.space.id,
    source: 'agent',
  }
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('document:library-changed', payload)
  }
}

/* -------------------------------------------------------------- create */

/**
 * 创建一篇文档。
 *
 * `origin` 由执行层按当前会话注入：这样「来自 agent 会话」在详情弹窗里能显示成
 * 「项目名 - 会话名」，与「沉淀技术文档」建出来的文档同款。
 */
export function createDocumentForAgent(rawArgs: unknown, origin?: DocumentOrigin): string {
  const args = readArgs(rawArgs)
  const content = typeof args.content === 'string' ? args.content : text(args.content)
  const rawTitle = text(args.title ?? args.name ?? args.documentTitle)
  const title = rawTitle || deriveTitle(content) || DEFAULT_DOCUMENT_TITLE

  try {
    const { space, created } = resolveSpaceForCreate(args.space ?? args.spaceId ?? args.spaceName)
    const document = createDocument(space.id, title, origin)
    if (content) saveDocumentContent(document.id, content)
    const entry = entryOf(document.id)
    if (!entry) return fail('文档创建后读取失败')
    broadcastLibraryChange('create', entry)
    return JSON.stringify(
      summarize(entry, {
        ...(created ? { spaceCreated: true } : {}),
        hint: '已保存到「文档-写作」。需要继续写就用 update_document 传 document + append。',
      }),
    )
  } catch (e) {
    return fail(message(e))
  }
}

/* -------------------------------------------------------------- update */

/**
 * 修改一篇文档：改标题 / 整篇替换正文 / 在末尾追加。
 *
 * 「整篇替换」与「追加」分成两个参数而不是让模型自己拼接：拼错一次就是整篇正文
 * 被截断，而正文没有版本历史可以回滚。只传 `append` 时原有正文一定保留。
 */
export function updateDocumentForAgent(rawArgs: unknown): string {
  const args = readArgs(rawArgs)
  const query = text(args.document ?? args.documentId ?? args.title ?? args.id)
  const resolved = resolveDocument(query)
  if ('error' in resolved) return fail(resolved.error, resolved.extra ?? {})

  const entry = resolved.entry
  const documentId = entry.document.id
  const nextTitle = text(args.newTitle ?? args.rename)
  const hasContent = args.content !== undefined
  const append = typeof args.append === 'string' ? args.append : text(args.append)

  if (!nextTitle && !hasContent && !append) {
    return fail('没有要修改的内容：请传 newTitle / content / append 中的至少一个')
  }

  try {
    if (hasContent) {
      const content = typeof args.content === 'string' ? args.content : String(args.content ?? '')
      saveDocumentContent(documentId, content)
    }
    if (append) {
      const current = getDocument(documentId)?.content ?? ''
      const merged = current.trim() ? `${current.replace(/\s+$/, '')}\n\n${append}` : append
      saveDocumentContent(documentId, merged)
    }
    if (nextTitle) renameDocument(documentId, nextTitle)

    const updated = entryOf(documentId)
    if (!updated) return fail('文档已不存在')
    broadcastLibraryChange('update', updated)
    return JSON.stringify(
      summarize(updated, {
        changes: [
          ...(hasContent ? ['content replaced'] : []),
          ...(append ? ['content appended'] : []),
          ...(nextTitle ? ['title renamed'] : []),
        ],
      }),
    )
  } catch (e) {
    return fail(message(e))
  }
}

/* ---------------------------------------------------------------- read */

/**
 * 读取一篇文档（Markdown 正文）。
 *
 * 不带 `document` 时返回目录 —— 模型常常「知道要读哪篇，但不知道准确标题」，
 * 先给目录比让用户重报一遍省事（与 `read_data_record` 同一套取舍）。
 */
export function readDocumentForAgent(rawArgs: unknown): string {
  const args = readArgs(rawArgs)
  const query = text(
    args.document ?? args.documentId ?? args.title ?? args.name ?? args.id,
  )

  if (!query) {
    return JSON.stringify({
      ok: false,
      error: 'document is required（文档 id 或标题）',
      hint: '从 catalog 里挑一篇，用它的 title 或 id 再调用一次 read_document。',
      catalog: catalog(),
    })
  }

  const resolved = resolveDocument(query)
  if ('error' in resolved) return fail(resolved.error, resolved.extra ?? {})

  const { entry } = resolved
  const detail = getDocument(entry.document.id)
  if (!detail) return fail('文档已不存在')

  const content = detail.content ?? ''
  const truncated = content.length > MAX_READ_CHARS
  return JSON.stringify({
    ...summarize(entry),
    content: truncated
      ? `${content.slice(0, MAX_READ_CHARS)}\n…[正文过长已截断，全文共 ${content.length} 字符]`
      : content,
    ...(truncated ? { truncated: true, totalChars: content.length } : {}),
  })
}

/* -------------------------------------------------------------- delete */

/** 删除一篇文档（连同它的助手对话记录）。只在用户明确要求删除时调用。 */
export function deleteDocumentForAgent(rawArgs: unknown): string {
  const args = readArgs(rawArgs)
  const query = text(args.document ?? args.documentId ?? args.title ?? args.name ?? args.id)
  const resolved = resolveDocument(query)
  if ('error' in resolved) return fail(resolved.error, resolved.extra ?? {})

  const { entry } = resolved
  try {
    deleteDocument(entry.document.id)
  } catch (e) {
    return fail(message(e))
  }
  broadcastLibraryChange('delete', entry)

  return JSON.stringify({
    ok: true,
    id: entry.document.id,
    title: entry.document.title,
    spaceName: entry.space.name,
    message: `已删除文档「${entry.document.title}」`,
  })
}

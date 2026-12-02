import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { migrateLegacyDocumentsDatabase } from '../agents/sql-DB/db-path'
import { mergeDocumentApplyState } from '../../shared/documents/apply-state'
import type { MessageAttachment } from '../../shared/agents/types'
import type {
  DocumentChangeHunk,
  DocumentChangeSummary,
  DocumentChatAppliedBlock,
  DocumentChatApplyState,
  DocumentChatApplyUpdate,
  DocumentChatMessageRecord,
  DocumentDetail,
  DocumentInfo,
  DocumentMeta,
  DocumentOrigin,
  DocumentSessionReference,
  DocumentSpace,
  DocumentSpaceNode,
  DocumentStorageInfo,
} from '../../shared/documents/types'
import { getProject } from '../agents/project-storage'
import { loadChildSession, loadSession } from '../agents/sql-DB/session-db'

/**
 * 「文档」模块 SQLite 存储。
 *
 * 库文件与其它 SQLite 库放在一起（~/8-forge-ai/agents/sql-DB/documents.sqlite，见
 * `agents/sql-DB/db-path.ts` 的 getDocumentsDbPath）：
 * 文档库是整个应用共享的资源库（不属于某个 workspace 项目），
 * 因此独立文档窗口（临时实例）也通过 8_FORGE_DOCUMENTS_DIR 指回主实例的 sql-DB 目录，
 * 保证两个进程看到同一份数据（SQLite WAL 支持多进程读写）。
 *
 * 旧版本库文件曾落在应用数据根目录，迁移统一收在 `agents/sql-DB/db-path.ts` 的
 * migrateLegacyDocumentsDatabase()：启动时会先迁一次，这里再兜一次，
 * 保证「没走启动流程 / 上次迁移失败」的实例也不会另开一份空库。
 *
 * 连接按需建立：文档模块不参与启动流程，避免无关实例（如 git-tree 独享窗口）
 * 也被动创建 / 打开一份文档库。
 */

/**
 * 文档库路径：优先使用 sql-DB 目录；旧位置的库还在而新位置没有（或只剩不可用残留）时，
 * 先迁移过去再打开。
 *
 * 老版本把库放在应用数据根目录（~/8-forge-ai/documents.sqlite）。启动时的自动迁移
 * （见 main/index.ts）通常已经搬完，这里保留一次同样的兜底调用：迁移可重复执行，
 * 已迁过时只是一次文件存在性判断，用来覆盖「启动迁移失败 / 库被删回旧位置」等情况，
 * 避免在那边另开一份空库。
 */
function resolveDocumentsDbPath(): string {
  return migrateLegacyDocumentsDatabase().resolvedPath
}

type SqliteDatabase = InstanceType<typeof DatabaseSync>

let db: SqliteDatabase | null = null

/**
 * 「文档」库的物理位置（不含打开数据库的副作用）。
 *
 * 渲染层要把它写进引入文档的提示词：文档正文存在 SQLite 里、不在工作区，
 * 模型的 read_file 读不到；给出目录与文件名，模型才能在需要时用 `run_command`
 * 自己 `sqlite3` 回查（例如正文在历史轮次里被省略之后）。
 *
 * 目录不在这里拼：线上 ~/8-forge-ai、本地开发 ~/8-forge-ai-dev 由
 * `getDocumentsDbDir()` 按运行环境决定，独立文档窗口还会指回主实例的 sql-DB。
 * 这里**不调用 getDb()**，避免仅仅为了拿个路径就建一份空库。
 */
export function getDocumentStorageInfo(): DocumentStorageInfo {
  const filePath = migrateLegacyDocumentsDatabase().resolvedPath
  const dir = path.dirname(filePath)
  const fileName = path.basename(filePath)
  const home = os.homedir()
  // 只把「家目录开头」换成 ~：其它位置（自定义 DOCUMENTS_DIR 等）保持绝对路径原样。
  const toDisplay = (value: string) =>
    home && value.startsWith(`${home}${path.sep}`) ? `~${value.slice(home.length)}` : value
  return {
    dir,
    fileName,
    filePath,
    displayDir: toDisplay(dir),
    displayFilePath: toDisplay(filePath),
  }
}

function getDb(): SqliteDatabase {
  if (db) return db
  const instance = new DatabaseSync(resolveDocumentsDbPath())
  instance.exec('PRAGMA journal_mode = WAL')
  instance.exec('PRAGMA foreign_keys = ON')
  instance.exec(`
    CREATE TABLE IF NOT EXISTS document_spaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_documents_space_position
      ON documents (space_id, position);

    CREATE TABLE IF NOT EXISTS document_chat_messages (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      attachments TEXT NOT NULL DEFAULT '[]',
      changes TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_document_chat_document
      ON document_chat_messages (document_id, created_at);
  `)
  // 旧库升级：附件列在引入「粘贴截图 / 选择文件」后才有，缺失时补上（默认空数组）。
  ensureColumn(instance, 'document_chat_messages', 'attachments', "ALTER TABLE document_chat_messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'")
  // 旧库升级：「应用状态」列在「列出 AI 每次改了什么」之后才有。
  // 可空：NULL 表示「这条消息与写回正文无关（或升级前的老数据）」，
  // 与「已应用但无实际差异」是两种状态，必须能区分。
  ensureColumn(instance, 'document_chat_messages', 'changes', 'ALTER TABLE document_chat_messages ADD COLUMN changes TEXT')
  // 旧库升级：「引用会话」列在「办公助手支持 / 引用 agent 会话」之后才有。
  // 可空：NULL 表示这一轮没有引用任何会话（含升级前的老消息），读回时按空数组处理。
  // 列名不用 `references`：那是 SQLite 的保留字，`ADD COLUMN references` 会直接报
  // near "references": syntax error（建表时也一样）。
  ensureColumn(instance, 'document_chat_messages', 'session_refs', 'ALTER TABLE document_chat_messages ADD COLUMN session_refs TEXT')
  // 旧库升级：「来源会话」两列在「从 agent 会话沉淀技术文档」之后才有。
  // 落库时先于这两列存在，故可空：NULL 表示「不是沉淀来的」（手工新建 / 导入 / 升级前的老文档）。
  ensureColumn(instance, 'documents', 'origin_project_id', 'ALTER TABLE documents ADD COLUMN origin_project_id TEXT')
  ensureColumn(instance, 'documents', 'origin_session_id', 'ALTER TABLE documents ADD COLUMN origin_session_id TEXT')
  db = instance
  return instance
}

/** 表结构升级：列不存在时才执行 DDL，避免重复启动报错。 */
function ensureColumn(instance: SqliteDatabase, table: string, column: string, ddl: string) {
  const rows = instance.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (!rows.some((row) => row.name === column)) instance.exec(ddl)
}

/**
 * 默认空间名 / 默认文档标题。
 *
 * 抽成常量是因为有两个写入方：文档模块自己的首次初始化（`ensureDefaultDocumentLibrary`），
 * 以及 Ai-agent 的 `create_document` 工具（库还空着、模型又没说落到哪个空间时）。
 * 两处各写一份字面量，迟早会出现「AI 建的空间和手工建的不叫同一个名字」。
 */
export const DEFAULT_DOCUMENT_SPACE_NAME = '我的文档'
export const DEFAULT_DOCUMENT_TITLE = '未命名文档'

function now(): string {
  return new Date().toISOString()
}

/** 字数统计：与渲染层保持一致，忽略空白字符。 */
function charCount(content: string): number {
  return content.replace(/\s/g, '').length
}

/* ---------------------------------------------------------------- spaces */

function rowToSpace(row: Record<string, unknown>): DocumentSpace {
  return {
    id: String(row.id),
    name: String(row.name),
    position: Number(row.position ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

export function listDocumentSpaces(): DocumentSpace[] {
  return getDb()
    .prepare('SELECT id, name, position, created_at, updated_at FROM document_spaces ORDER BY position, rowid')
    .all()
    .map(rowToSpace)
}

export function getDocumentSpace(spaceId: string): DocumentSpace | null {
  const row = getDb()
    .prepare('SELECT id, name, position, created_at, updated_at FROM document_spaces WHERE id = ?')
    .get(spaceId)
  return row ? rowToSpace(row) : null
}

export function createDocumentSpace(name: string): DocumentSpace {
  const trimmed = (name || '').trim() || '新办公空间'
  const space: DocumentSpace = {
    id: randomUUID(),
    name: trimmed,
    position: listDocumentSpaces().length,
    createdAt: now(),
    updatedAt: now(),
  }
  getDb()
    .prepare(`
      INSERT INTO document_spaces (id, name, position, created_at, updated_at)
      VALUES (@id, @name, @position, @createdAt, @updatedAt)
    `)
    .run({
      id: space.id,
      name: space.name,
      position: space.position,
      createdAt: space.createdAt,
      updatedAt: space.updatedAt,
    })
  return space
}

export function renameDocumentSpace(spaceId: string, name: string): DocumentSpace {
  const existing = getDocumentSpace(spaceId)
  if (!existing) throw new Error('文档空间不存在')
  const trimmed = (name || '').trim() || existing.name
  const updatedAt = now()
  getDb()
    .prepare('UPDATE document_spaces SET name = @name, updated_at = @updatedAt WHERE id = @id')
    .run({ id: spaceId, name: trimmed, updatedAt })
  return { ...existing, name: trimmed, updatedAt }
}

/** 删除空间：连同空间内的文档与其对话记录一起删除（不做回收站，删除即不可恢复）。 */
export function deleteDocumentSpace(spaceId: string): void {
  const database = getDb()
  database.exec('BEGIN')
  try {
    database
      .prepare(`
        DELETE FROM document_chat_messages
        WHERE document_id IN (SELECT id FROM documents WHERE space_id = ?)
      `)
      .run(spaceId)
    database.prepare('DELETE FROM documents WHERE space_id = ?').run(spaceId)
    database.prepare('DELETE FROM document_spaces WHERE id = ?').run(spaceId)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

/* ------------------------------------------------------------- documents */

function rowToDocumentMeta(row: Record<string, unknown>): DocumentMeta {
  return {
    id: String(row.id),
    spaceId: String(row.space_id),
    title: String(row.title),
    position: Number(row.position ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    charCount: charCount(String(row.content ?? '')),
  }
}

/**
 * 从行里还原「来源会话」。
 *
 * 两列必须**同时**有值才算来源：只写了一列说明是异常写入（历史脏数据 / 中途失败），
 * 这种情况下回查也拼不出「项目名 - 会话名」，不如直接当作「没有来源」。
 */
function rowToDocumentOrigin(row: Record<string, unknown>): DocumentOrigin | undefined {
  const projectId = typeof row.origin_project_id === 'string' ? row.origin_project_id.trim() : ''
  const sessionId = typeof row.origin_session_id === 'string' ? row.origin_session_id.trim() : ''
  if (!projectId || !sessionId) return undefined
  return { projectId, sessionId }
}

function documentRow(documentId: string) {
  return getDb()
    .prepare(`
      SELECT id, space_id, title, content, position, created_at, updated_at,
             origin_project_id, origin_session_id
      FROM documents WHERE id = ?
    `)
    .get(documentId)
}

export function listDocumentsInSpace(spaceId: string): DocumentMeta[] {
  return getDb()
    .prepare(`
      SELECT id, space_id, title, content, position, created_at, updated_at
      FROM documents WHERE space_id = ?
      ORDER BY position, rowid
    `)
    .all(spaceId)
    .map(rowToDocumentMeta)
}

export function getDocument(documentId: string): DocumentDetail | null {
  const row = documentRow(documentId)
  if (!row) return null
  const detail: DocumentDetail = { ...rowToDocumentMeta(row), content: String(row.content ?? '') }
  const origin = rowToDocumentOrigin(row)
  if (origin) detail.origin = origin
  return detail
}

/**
 * 「文档详情」弹窗的数据：时间 + 来源会话的可读名称。
 *
 * 为什么名字在主进程拼：会话与项目都只存在于主进程存储
 * （`sessions.sqlite` 的 `agent_sessions` 与工作区的 `projects.json`），
 * 渲染层没有直接读它们的接口；在这里一次查完，渲染层只管展示。
 *
 * 来源会话被归档删除、项目被移除时查不到 → 返回 null，界面按「-」显示。
 * 这比显示一个已经对不上的旧名字好：用户至少知道「这条来源已经不可追溯」。
 */
export function getDocumentInfo(documentId: string): DocumentInfo | null {
  const row = documentRow(documentId)
  if (!row) return null
  const meta = rowToDocumentMeta(row)
  const origin = rowToDocumentOrigin(row)
  let originLabel: string | null = null
  if (origin) {
    // 来源可能是主会话，也可能是子会话（右侧子会话标签的沉淀入口）。
    // 子会话在 sessions 库里是独立一行，loadSession 找不到，需要单独按子会话表回查；
    // 两种情况都取不到（会话/项目已删）时保持 null，界面按「-」显示。
    const session = loadSession(origin.sessionId)
    const child = session ? null : loadChildSession(origin.sessionId)
    const project = getProject(origin.projectId)
    const sessionTitle = (session?.title ?? child?.childSession.title ?? '').trim()
    if (sessionTitle) {
      const projectName = project?.name?.trim() ?? ''
      originLabel = projectName ? `${projectName} - ${sessionTitle}` : sessionTitle
    }
  }
  return {
    id: meta.id,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    originLabel,
  }
}

/**
 * 新建文档。
 *
 * `origin` 只在「从 agent 会话沉淀」时传入；手工新建 / 导入一律不传，
 * 于是两列为 NULL，详情弹窗的「来自 agent 会话」显示「-」。
 */
export function createDocument(
  spaceId: string,
  title?: string,
  origin?: DocumentOrigin,
): DocumentDetail {
  if (!getDocumentSpace(spaceId)) throw new Error('文档空间不存在')
  const maxRow = getDb()
    .prepare('SELECT COALESCE(MAX(position), -1) AS max_position FROM documents WHERE space_id = ?')
    .get(spaceId)
  const document: DocumentDetail = {
    id: randomUUID(),
    spaceId,
    title: (title || '').trim() || DEFAULT_DOCUMENT_TITLE,
    content: '',
    position: Number(maxRow?.max_position ?? -1) + 1,
    createdAt: now(),
    updatedAt: now(),
    charCount: 0,
  }
  const originProjectId = origin?.projectId?.trim() || null
  const originSessionId = origin?.sessionId?.trim() || null
  if (originProjectId && originSessionId) {
    document.origin = { projectId: originProjectId, sessionId: originSessionId }
  }
  getDb()
    .prepare(`
      INSERT INTO documents (
        id, space_id, title, content, position, created_at, updated_at,
        origin_project_id, origin_session_id
      )
      VALUES (
        @id, @spaceId, @title, @content, @position, @createdAt, @updatedAt,
        @originProjectId, @originSessionId
      )
    `)
    .run({
      id: document.id,
      spaceId: document.spaceId,
      title: document.title,
      content: document.content,
      position: document.position,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
      originProjectId,
      originSessionId,
    })
  return document
}

/**
 * 重命名文档。
 *
 * **允许空标题**：用户把标题整段删掉是一个合法意图（先写正文、标题稍后再定），
 * 这一刻落库的就该是空串；界面用灰色占位「未命名文档」提示「这里还没有标题」，
 * 占位是**提示**，不是替用户把标题写成那四个字。
 *
 * 改动前这里写着 `(title || '').trim() || '未命名文档'`：用户删空标题后，
 * 防抖窗口（`TITLE_DEBOUNCE_MS`）一到这次 rename 就把它归一成「未命名文档」，
 * 再作为 `meta.title` 回填进渲染层，表现就是「标题刚删完、自己又变回来了」。
 *
 * 「新建时给默认名」是另一件事，留在 `createDocument` 里 —— 那是**初始值**，
 * 由用户在新建那一刻默认接受；重命名路径不该替用户决定标题。
 */
export function renameDocument(documentId: string, title: string): DocumentMeta {
  const row = documentRow(documentId)
  if (!row) throw new Error('文档不存在')
  const trimmed = (title || '').trim()
  const updatedAt = now()
  getDb()
    .prepare('UPDATE documents SET title = @title, updated_at = @updatedAt WHERE id = @id')
    .run({ id: documentId, title: trimmed, updatedAt })
  return { ...rowToDocumentMeta(row), title: trimmed, updatedAt }
}

export function saveDocumentContent(documentId: string, content: string): DocumentMeta {
  const row = documentRow(documentId)
  if (!row) throw new Error('文档不存在')
  const next = String(content ?? '')
  const updatedAt = now()
  getDb()
    .prepare('UPDATE documents SET content = @content, updated_at = @updatedAt WHERE id = @id')
    .run({ id: documentId, content: next, updatedAt })
  return rowToDocumentMeta({ ...row, content: next, updated_at: updatedAt })
}

/** 移动文档到指定空间；position 为空时追加到目标空间末尾。 */
export function moveDocument(documentId: string, spaceId: string, position?: number): DocumentMeta {
  const row = documentRow(documentId)
  if (!row) throw new Error('文档不存在')
  if (!getDocumentSpace(spaceId)) throw new Error('文档空间不存在')

  const siblings = listDocumentsInSpace(spaceId).filter((item) => item.id !== documentId)
  const maxPosition = siblings.length ? Math.max(...siblings.map((item) => item.position)) : -1
  const targetPosition = typeof position === 'number' && Number.isFinite(position)
    ? Math.max(0, Math.min(Math.round(position), siblings.length))
    : maxPosition + 1

  const database = getDb()
  database.exec('BEGIN')
  try {
    // 目标位置之后的文档统一后移，保持顺序稳定。
    database
      .prepare(`
        UPDATE documents SET position = position + 1
        WHERE space_id = ? AND id != ? AND position >= ?
      `)
      .run(spaceId, documentId, targetPosition)
    database
      .prepare('UPDATE documents SET space_id = @spaceId, position = @position, updated_at = @updatedAt WHERE id = @id')
      .run({ id: documentId, spaceId, position: targetPosition, updatedAt: now() })
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
  return { ...rowToDocumentMeta(row), spaceId, position: targetPosition }
}

export function deleteDocument(documentId: string): void {
  const database = getDb()
  database.exec('BEGIN')
  try {
    database.prepare('DELETE FROM document_chat_messages WHERE document_id = ?').run(documentId)
    database.prepare('DELETE FROM documents WHERE id = ?').run(documentId)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

/* -------------------------------------------------------- chat messages */

function rowToChatMessage(row: Record<string, unknown>): DocumentChatMessageRecord {
  const record: DocumentChatMessageRecord = {
    id: String(row.id),
    documentId: String(row.document_id),
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: String(row.content ?? ''),
    createdAt: String(row.created_at),
  }
  const attachments = parseAttachments(row.attachments)
  if (attachments.length) record.attachments = attachments
  const references = parseSessionReferences(row.session_refs)
  if (references.length) record.references = references
  const apply = parseApplyState(row.changes)
  // 注意判空方式：应用状态对象**恒为真值**，因此「已应用」不会被误判成未应用。
  if (apply) record.apply = apply
  return record
}

/**
 * 反序列化「引用会话」列。
 *
 * 与附件列同款容错：老数据是 NULL、异常写入可能是空串或非法 JSON，
 * 一律降级成空数组 —— 一条坏记录不该把整篇文档的会话列表读崩。
 */
function parseSessionReferences(raw: unknown): DocumentSessionReference[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is DocumentSessionReference => (
      Boolean(item)
      && typeof item === 'object'
      && typeof (item as DocumentSessionReference).sessionId === 'string'
    ))
  } catch {
    return []
  }
}

/**
 * 反序列化附件列。
 *
 * 历史数据 / 异常写入可能是空串或非法 JSON，一律降级为「无附件」，
 * 不让一条坏记录把整篇文档的对话列表读崩。
 */
function parseAttachments(raw: unknown): MessageAttachment[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is MessageAttachment => (
      Boolean(item) && typeof item === 'object' && typeof (item as MessageAttachment).id === 'string'
    ))
  } catch {
    return []
  }
}

/**
 * 反序列化「应用状态」列。
 *
 * 非应用消息与升级前的老数据都是 `NULL` → 返回 `undefined`（界面照旧显示「确定」）；
 * 已应用的记录无论明细多少都会序列化成对象 → 返回对应状态，
 * 两者语义不同，不能在这里合并。
 */
function parseApplyState(raw: unknown): DocumentChatApplyState | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    if (parsed.kind === 'result') return parseApplyResult(parsed)
    if (!Array.isArray(parsed.blocks)) return undefined
    const blocks = parsed.blocks
      .map(parseAppliedBlock)
      .filter((item): item is DocumentChatAppliedBlock => item !== null)
    return { kind: 'source', blocks }
  } catch {
    return undefined
  }
}

/**
 * 容错解析 `result` 分支。
 *
 * 三样东西各自独立降级：明细缺失（老记录）只是不显示改动列表；正文快照缺失
 * （老记录、或模型白跑一轮）只是不提供「撤销」—— 都不该让整条记录作废
 * （作废的后果是按钮重新长出来，用户能对同一段改写反复点「确定」）。
 *
 * 快照只认字符串：类型不对一律当没有，宁可没有「撤销」，也不能把一段
 * 序列化坏掉的内容写回用户正文。
 */
function parseApplyResult(parsed: Record<string, unknown>): DocumentChatApplyState {
  const summary = parseChangeSummary(parsed.summary)
  const before = typeof parsed.before === 'string' ? parsed.before : undefined
  const after = typeof parsed.after === 'string' ? parsed.after : undefined
  return {
    kind: 'result',
    ...(summary ? { summary } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(parsed.reverted === true ? { reverted: true } : {}),
  }
}

/**
 * 单个已应用块的容错解析：字段缺失 / 类型不对时降级，不让一条坏记录读崩整个会话。
 *
 * `blockIndex` 必须是数字：新版只写这一个字段（明细移到产出消息上，见
 * `DocumentChatApplyState`），没有它就无法判断「是哪个块已应用」——
 * 与其猜成 0（可能把另一个块的按钮也收掉），不如当成坏记录丢掉。
 *
 * 老记录里的 `summary` 照旧解析出来，读回后仍能展示改动列表。
 */
function parseAppliedBlock(raw: unknown): DocumentChatAppliedBlock | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.blockIndex !== 'number' || !Number.isFinite(record.blockIndex)) return null
  const blockIndex = Math.max(0, Math.trunc(record.blockIndex))
  const summary = parseChangeSummary(record.summary)
  return summary ? { blockIndex, summary } : { blockIndex }
}

/**
 * 容错解析「改动明细」。
 *
 * 缺失 / 形状不对一律返回 undefined（界面就不显示改动列表），
 * 而不是抛错：一条坏记录不该把整篇文档的会话读崩。
 */
function parseChangeSummary(raw: unknown): DocumentChangeSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rawSummary = raw as Record<string, unknown>
  const hunks = Array.isArray(rawSummary.hunks) ? rawSummary.hunks : []
  return {
    added: Number(rawSummary.added ?? 0) || 0,
    removed: Number(rawSummary.removed ?? 0) || 0,
    hunks: hunks
      .filter((item): item is DocumentChangeHunk => Boolean(item) && typeof item === 'object')
      .map((item) => ({
        line: Number(item.line ?? 1) || 1,
        removed: Array.isArray(item.removed) ? item.removed.map(String) : [],
        added: Array.isArray(item.added) ? item.added.map(String) : [],
      })),
    omitted: Number(rawSummary.omitted ?? 0) || 0,
  }
}

export function listDocumentChatMessages(documentId: string): DocumentChatMessageRecord[] {
  return getDb()
    .prepare(`
      SELECT id, document_id, role, content, attachments, changes, created_at, session_refs
      FROM document_chat_messages WHERE document_id = ?
      ORDER BY created_at, rowid
    `)
    .all(documentId)
    .map(rowToChatMessage)
}

export function appendDocumentChatMessage(
  documentId: string,
  role: 'user' | 'assistant',
  content: string,
  attachments: MessageAttachment[] = [],
  references: DocumentSessionReference[] = [],
): DocumentChatMessageRecord {
  const message: DocumentChatMessageRecord = {
    id: randomUUID(),
    documentId,
    role,
    content: String(content ?? ''),
    createdAt: now(),
  }
  // 助手消息不带附件；仅在确实有附件时写列，保持旧数据形状不变。
  const stored = role === 'user' ? attachments : []
  if (stored.length) message.attachments = stored
  // 引用会话同样只属于用户消息：助手回复里不可能再引用别人的会话。
  const storedReferences = role === 'user' ? references : []
  if (storedReferences.length) message.references = storedReferences
  getDb()
    .prepare(`
      INSERT INTO document_chat_messages
        (id, document_id, role, content, attachments, created_at, session_refs)
      VALUES (@id, @documentId, @role, @content, @attachments, @createdAt, @sessionRefs)
    `)
    .run({
      id: message.id,
      documentId: message.documentId,
      role: message.role,
      content: message.content,
      attachments: JSON.stringify(stored),
      createdAt: message.createdAt,
      sessionRefs: storedReferences.length ? JSON.stringify(storedReferences) : null,
    })
  return message
}

/**
 * 标记「这条助手消息的文档块已写回正文」。
 *
 * 两种角色（见 `DocumentChatApplyState` 的说明）都走这一条 UPDATE，
 * 因为消息本身是**逐块**确认的，必须能合并而不是覆盖：
 *
 *  - `{ kind: 'source', block }`：用户点了这条消息里第 `blockIndex` 个文档块的
 *    「确定」。已有同序号记录就替换，否则追加 —— 模型偶尔会给多个文档块，
 *    用户可能先后应用两个（甚至先把块 1 应用了再回头应用块 0），
 *    整段覆盖会让先前那个块的「已应用」丢失、按钮重新长出来。
 *  - `{ kind: 'result' }`：本条消息是应用轮的产出，整条都不该再有「确定」。
 *    这一条同时携带本轮的**改动明细**（`summary`）—— 明细要展示在刚刚改了正文的
 *    那条回复后面，也就是这里，而不是用户点「确定」的那条改写结果消息上。
 *
 * 为什么要落库而不是只记在内存：重开文档后按钮会重新长出来，
 * 用户能对同一段改写反复点「确定」，每次都白跑一轮模型调用；
 * 改动明细同理 —— 重开文档就看不到「上次到底改了什么」了。
 */
export function markDocumentChatMessageApplied(
  documentId: string,
  messageId: string,
  update: DocumentChatApplyUpdate,
): void {
  const database = getDb()
  const row = database
    .prepare('SELECT changes FROM document_chat_messages WHERE document_id = ? AND id = ?')
    .get(documentId, messageId) as Record<string, unknown> | undefined
  if (!row) return
  // 合并规则只在 `@shared/documents/apply-state` 里实现一份：
  // 渲染层用它做乐观更新，这里用它落库，两边必须给出同样的结果。
  const next = mergeDocumentApplyState(parseApplyState(row.changes), update)

  database
    .prepare('UPDATE document_chat_messages SET changes = ? WHERE document_id = ? AND id = ?')
    .run(JSON.stringify(next), documentId, messageId)
}

/**
 * 删除单条对话消息。
 *
 * 与 Ai-agent 的消息删除同语义：只允许删「已经落库」的整条消息，
 * 流式生成中的那条不在库里，因此不会有「删了半条」的情况。
 */
export function deleteDocumentChatMessage(documentId: string, messageId: string): void {
  getDb()
    .prepare('DELETE FROM document_chat_messages WHERE document_id = ? AND id = ?')
    .run(documentId, messageId)
}

export function clearDocumentChatMessages(documentId: string): void {
  getDb().prepare('DELETE FROM document_chat_messages WHERE document_id = ?').run(documentId)
}

/* --------------------------------------------------------------- trees */

export function listDocumentSpaceNodes(): DocumentSpaceNode[] {
  return listDocumentSpaces().map((space) => ({
    space,
    documents: listDocumentsInSpace(space.id),
  }))
}

/**
 * 首次使用（或数据被清空）时准备一个可直接写的空间与文档，
 * 避免用户打开文档窗口只看到一片空白。
 */
export function ensureDefaultDocumentLibrary(): void {
  const spaces = listDocumentSpaces()
  if (!spaces.length) {
    const space = createDocumentSpace(DEFAULT_DOCUMENT_SPACE_NAME)
    createDocument(space.id, DEFAULT_DOCUMENT_TITLE)
    return
  }
  const hasAnyDocument = spaces.some((space) => listDocumentsInSpace(space.id).length > 0)
  if (!hasAnyDocument) createDocument(spaces[0].id, DEFAULT_DOCUMENT_TITLE)
}

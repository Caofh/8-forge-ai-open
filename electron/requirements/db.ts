import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getSqlDbPath } from '../agents/sql-DB/db-path'
import { getRequirementAttachmentsDir, getRequirementAttachmentsRootDir, sanitizeRequirementAttachmentId } from '../app/paths'
import {
  getSessionBindingMetas,
  listAllSessionBindingMetas,
  type SessionBindingMeta,
} from '../agents/sql-DB/session-db'
import { listProjects } from '../agents/project-storage'
import { listDocumentSpaceNodes } from '../documents/db'
import type { WorkspaceProject } from '../../shared/agents/types'
import {
  normalizeRequirementPriority,
  normalizeRequirementStatus,
  requirementStatusMissingDate,
  type RequirementCandidateDocumentGroup,
  type RequirementCandidateSession,
  type RequirementCandidateSessionPage,
  type RequirementCandidateSessionQuery,
  type RequirementDocumentLink,
  type RequirementAttachment,
  type RequirementAttachmentInput,
  type RequirementDraft,
  type RequirementRecord,
  type RequirementSessionLink,
  type RequirementStatus,
  type RequirementPriority,
} from '../../shared/requirements/types'

/**
 * 「需求管理」SQLite 存储。
 *
 * 库文件放在公共 sql-DB 目录：`~/8-forge-ai/agents/sql-DB/requirements.sqlite`，
 * 与 documents / projects 等库同处一地，因此
 *  - 「备份 / 导入全部数据」不需要为它单开路径（见 data-backup-worker.mjs 的快照名单）；
 *  - 独立文档窗口的临时实例也能按同一套规则找到它。
 *
 * 两张表：
 *  - `requirements`：需求本体（标题 / 正文 / 状态 / 优先级）；
 *  - `requirement_sessions`：需求 ↔ 会话 的多对多绑定，**只存 id**。
 *
 * 为什么绑定表只存 id、不存标题和项目名：
 * 会话会被改名（模型自动改标题）、会被归档、会被删除，项目也会被改名 / 删除。
 * 把当时看到的标题复制一份进需求库，第二天就会变成一份对不上的旧快照。
 * 读取时用会话库的标量列实时补齐，绑定关系本身永不失效 ——
 * 即使会话已被删除，用户也能在需求里看到「这条绑定指向的会话已不存在」并自己解绑。
 */

const DB_FILENAME = 'requirements.sqlite'
const REQUIREMENT_TABLE = 'requirements'
const LINK_TABLE = 'requirement_sessions'
const DOCUMENT_LINK_TABLE = 'requirement_documents'
const ATTACHMENT_TABLE = 'requirement_attachments'

let db: DatabaseSync | null = null

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS ${REQUIREMENT_TABLE} (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo',
    priority TEXT NOT NULL DEFAULT 'normal',
    started_at TEXT NOT NULL DEFAULT '',
    ended_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ${LINK_TABLE} (
    requirement_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (requirement_id, session_id)
  );

  CREATE INDEX IF NOT EXISTS idx_requirement_sessions_requirement
    ON ${LINK_TABLE}(requirement_id, position);

  CREATE TABLE IF NOT EXISTS ${DOCUMENT_LINK_TABLE} (
    requirement_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    space_id TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (requirement_id, document_id)
  );

  CREATE INDEX IF NOT EXISTS idx_requirement_documents_requirement
    ON ${DOCUMENT_LINK_TABLE}(requirement_id, position);

  CREATE TABLE IF NOT EXISTS ${ATTACHMENT_TABLE} (
    id TEXT PRIMARY KEY,
    requirement_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    file_name TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'file',
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_requirement_attachments_requirement
    ON ${ATTACHMENT_TABLE}(requirement_id, position);

  CREATE INDEX IF NOT EXISTS idx_requirements_updated
    ON ${REQUIREMENT_TABLE}(updated_at DESC);
`

/** 懒初始化：模块被 import 时不打开库，首次读写才建库建表。 */
function getDb(): DatabaseSync {
  if (db) return db
  const database = new DatabaseSync(getSqlDbPath(DB_FILENAME))
  database.exec('PRAGMA journal_mode = WAL')
  database.exec(SCHEMA_SQL)
  migrate(database)
  db = database
  return database
}

/**
 * 老库补列。
 *
 * `CREATE TABLE IF NOT EXISTS` 对已经存在的表不会补新列，而需求库是要长期留着的数据
 * （用户不能接受升级一次版本就丢需求）。这里按「列不存在就 ALTER TABLE 加」的方式做
 * 增量迁移，不会重写已有数据行；新增列都带 `DEFAULT ''`，因此老需求的
 * 开始 / 结束时间就是空串 —— 与「默认为空」的预期一致。
 */
function migrate(database: DatabaseSync) {
  const columns = database
    .prepare(`PRAGMA table_info(${REQUIREMENT_TABLE})`)
    .all() as Array<{ name?: string }>
  const existing = new Set(columns.map((column) => String(column.name ?? '')))
  const additions: Array<[string, string]> = [
    ['started_at', `ALTER TABLE ${REQUIREMENT_TABLE} ADD COLUMN started_at TEXT NOT NULL DEFAULT ''`],
    ['ended_at', `ALTER TABLE ${REQUIREMENT_TABLE} ADD COLUMN ended_at TEXT NOT NULL DEFAULT ''`],
  ]
  for (const [name, sql] of additions) {
    if (existing.has(name)) continue
    database.exec(sql)
  }
}

/** 需求标题为空时的兜底文案（与界面上的「未命名需求」保持一致）。 */
export const DEFAULT_REQUIREMENT_TITLE = '未命名需求'

interface RequirementRow {
  id: string
  title: string
  description: string
  status: string
  priority: string
  started_at: string
  ended_at: string
  created_at: string
  updated_at: string
}

interface LinkRow {
  requirement_id: string
  session_id: string
  project_id: string
  position: number
}

interface DocumentLinkRow {
  requirement_id: string
  document_id: string
  space_id: string
  position: number
}

interface AttachmentRow {
  id: string
  requirement_id: string
  name: string
  mime_type: string
  size: number
  file_name: string
  source: string
  position: number
  created_at: string
}

/** 项目查找表：会话绑定里的「项目名」都从这里取，避免每条会话都去读一次 workspace。 */
function projectIndex(): Map<string, WorkspaceProject> {
  const map = new Map<string, WorkspaceProject>()
  for (const project of listProjects()) map.set(project.id, project)
  return map
}

/**
 * 绑定行 → 展示用会话链接。
 *
 * 三档状态用同一条路径产出，界面据此决定能否点击：
 *  1. `exists && !archived`  → 正常会话，可点击跳转；
 *  2. `exists && archived`   → 已归档，只展示不可点击；
 *  3. `!exists`              → 会话已被删除，展示为「会话已不存在」并提供解绑。
 */
function toSessionLink(
  row: LinkRow,
  metas: Map<string, SessionBindingMeta>,
  projects: Map<string, WorkspaceProject>,
): RequirementSessionLink {
  const meta = metas.get(row.session_id)
  const projectId = meta?.projectId || row.project_id
  const project = projects.get(projectId)
  return {
    sessionId: row.session_id,
    projectId,
    projectName: project?.name ?? '',
    title: meta?.title ?? '',
    updatedAt: meta?.updatedAt ?? '',
    messageCount: meta?.messageCount ?? 0,
    archived: meta?.archived ?? false,
    exists: meta?.exists ?? false,
  }
}

/**
 * 文档索引：文档关联里的「标题 / 空间名」都从这里取。
 *
 * 文档库与会话库一样属于主进程侧存储，渲染层没有直接读它的接口，
 * 因此一次把整棵树拉出来做查找表，避免每条绑定都去查一次库。
 */
function documentIndex(): Map<string, { spaceId: string; spaceName: string; title: string; updatedAt: string; charCount: number }> {
  const map = new Map<string, { spaceId: string; spaceName: string; title: string; updatedAt: string; charCount: number }>()
  for (const node of listDocumentSpaceNodes()) {
    for (const document of node.documents) {
      map.set(document.id, {
        spaceId: node.space.id,
        spaceName: node.space.name,
        title: document.title,
        updatedAt: document.updatedAt,
        charCount: document.charCount,
      })
    }
  }
  return map
}

/**
 * 文档绑定行 → 展示用文档链接。
 *
 * 与 `toSessionLink` 同一套三档语义，只是文档没有「归档」这一维：
 *  1. `exists`     → 正常文档，可点击跳到「文档-写作」打开；
 *  2. `!exists`    → 文档已被删除，展示为「文档已不存在」并提供解绑。
 */
function toDocumentLink(
  row: DocumentLinkRow,
  documents: ReturnType<typeof documentIndex>,
): RequirementDocumentLink {
  const meta = documents.get(row.document_id)
  return {
    documentId: row.document_id,
    spaceId: meta?.spaceId || row.space_id,
    spaceName: meta?.spaceName ?? '',
    title: meta?.title ?? '',
    updatedAt: meta?.updatedAt ?? '',
    charCount: meta?.charCount ?? 0,
    exists: Boolean(meta),
  }
}

/**
 * 附件行 → 展示用附件。
 *
 * `url` 只给图片：主进程注册了 `forge-requirement-attachment://` 协议，
 * 渲染层直接用这个 URL 做 `<img src>`，不必把整个文件的 base64 传一遍 ——
 * 附件动辄几 MB，走 base64 会让每次列表刷新都变成一次大对象克隆。
 *
 * 非图片的 url 给空串，界面按扩展名展示文件卡片、点击交给系统默认程序打开。
 */
function toAttachment(row: AttachmentRow): RequirementAttachment {
  const filePath = path.join(
    getRequirementAttachmentsRootDir(),
    sanitizeRequirementAttachmentId(row.requirement_id),
    row.file_name,
  )
  const isImage = String(row.mime_type || '').toLowerCase().startsWith('image/')
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mime_type,
    size: Number(row.size) || 0,
    filePath,
    url: isImage
      ? `forge-requirement-attachment://local/${encodeURIComponent(sanitizeRequirementAttachmentId(row.requirement_id))}/${encodeURIComponent(row.file_name)}`
      : '',
    source: row.source === 'paste' ? 'paste' : 'file',
    createdAt: row.created_at,
  }
}

function rowToRequirement(
  row: RequirementRow,
  links: LinkRow[],
  documentLinks: DocumentLinkRow[],
  attachmentRows: AttachmentRow[],
  metas: Map<string, SessionBindingMeta>,
  projects: Map<string, WorkspaceProject>,
  documents: ReturnType<typeof documentIndex>,
): RequirementRecord {
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? '',
    status: normalizeRequirementStatus(row.status),
    priority: normalizeRequirementPriority(row.priority),
    startedAt: row.started_at ?? '',
    endedAt: row.ended_at ?? '',
    sessions: links
      .filter((link) => link.requirement_id === row.id)
      .sort((a, b) => a.position - b.position)
      .map((link) => toSessionLink(link, metas, projects)),
    documents: documentLinks
      .filter((link) => link.requirement_id === row.id)
      .sort((a, b) => a.position - b.position)
      .map((link) => toDocumentLink(link, documents)),
    attachments: attachmentRows
      .filter((attachment) => attachment.requirement_id === row.id)
      .sort((a, b) => a.position - b.position)
      .map((attachment) => toAttachment(attachment)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * 批量装配需求：把绑定行、文档绑定行、附件行各取一次，再配上会话元信息与项目列表。
 *
 * 列表页要展示「这个需求绑了哪几个项目的哪几个会话」，按需求逐条查会变成 N+1 次
 * 跨库查询（需求数 × 绑定数）。这里统一拍平成按批查询。
 *
 * 绑定行按 rows 过滤而不是整表扫：保存单个需求（详情面板每次防抖都调 getRequirement）
 * 时只带一行 rows，整表扫会随绑定总量线性变慢，而这条路径是打字级别的调用频率。
 */
function hydrate(rows: RequirementRow[]): RequirementRecord[] {
  if (!rows.length) return []
  const database = getDb()
  const ids = rows.map((row) => row.id)
  const linkRows: LinkRow[] = []
  /*
   * 分批查询：SQLite 的变量上限是 999，需求列表整体装配时 id 数量会撞上限。
   * 按 500 一批既能覆盖列表场景，也不会让单需求保存退化成整表扫描。
   */
  const statement = (batch: string[]) =>
    database.prepare(`
      SELECT requirement_id, session_id, project_id, position
      FROM ${LINK_TABLE}
      WHERE requirement_id IN (${batch.map(() => '?').join(', ')})
      ORDER BY position ASC, created_at ASC
    `)
  for (let index = 0; index < ids.length; index += 500) {
    const batch = ids.slice(index, index + 500)
    linkRows.push(...(statement(batch).all(...batch) as unknown as LinkRow[]))
  }
  const documentStatement = (batch: string[]) =>
    database.prepare(`
      SELECT requirement_id, document_id, space_id, position
      FROM ${DOCUMENT_LINK_TABLE}
      WHERE requirement_id IN (${batch.map(() => '?').join(', ')})
      ORDER BY position ASC, created_at ASC
    `)
  const documentLinkRows: DocumentLinkRow[] = []
  for (let index = 0; index < ids.length; index += 500) {
    const batch = ids.slice(index, index + 500)
    documentLinkRows.push(...(documentStatement(batch).all(...batch) as unknown as DocumentLinkRow[]))
  }
  const metas = getSessionBindingMetas(linkRows.map((link) => link.session_id))
  const projects = projectIndex()
  // 没有附件时同样不查附件表：列表里绝大多数需求都是空的，白查一次就多一轮 IO。
  const attachmentRows: AttachmentRow[] = []
  if (ids.length) {
    const attachmentStatement = (batch: string[]) =>
      database.prepare(`
        SELECT id, requirement_id, name, mime_type, size, file_name, source, position, created_at
        FROM ${ATTACHMENT_TABLE}
        WHERE requirement_id IN (${batch.map(() => '?').join(', ')})
        ORDER BY position ASC, created_at ASC
      `)
    for (let index = 0; index < ids.length; index += 500) {
      const batch = ids.slice(index, index + 500)
      attachmentRows.push(...(attachmentStatement(batch).all(...batch) as unknown as AttachmentRow[]))
    }
  }
  // 没有任何文档绑定时不必去打开文档库（文档模块不参与需求模块的启动路径）。
  const documents = documentLinkRows.length ? documentIndex() : new Map<string, { spaceId: string; spaceName: string; title: string; updatedAt: string; charCount: number }>()
  return rows.map((row) =>
    rowToRequirement(row, linkRows, documentLinkRows, attachmentRows, metas, projects, documents),
  )
}

/** 需求列表（按更新时间倒序）。 */
export function listRequirements(): RequirementRecord[] {
  const rows = getDb().prepare(`
    SELECT id, title, description, status, priority, started_at, ended_at, created_at, updated_at
    FROM ${REQUIREMENT_TABLE}
    ORDER BY updated_at DESC
  `).all() as unknown as RequirementRow[]
  return hydrate(rows)
}

export function getRequirement(id: string): RequirementRecord | null {
  if (!id) return null
  const row = getDb().prepare(`
    SELECT id, title, description, status, priority, started_at, ended_at, created_at, updated_at
    FROM ${REQUIREMENT_TABLE}
    WHERE id = ?
    LIMIT 1
  `).get(id) as unknown as RequirementRow | undefined
  if (!row) return null
  return hydrate([row])[0] ?? null
}

/** 只更新需求自身的 `updated_at`（绑定变化也算需求有更新，列表排序据此上浮）。 */
function touchRequirement(id: string, timestamp: string) {
  getDb().prepare(`UPDATE ${REQUIREMENT_TABLE} SET updated_at = ? WHERE id = ?`).run(timestamp, id)
}

export function createRequirement(draft: RequirementDraft = {}): RequirementRecord {
  const now = new Date().toISOString()
  const id = randomUUID()
  const title = (draft.title ?? '').trim() || DEFAULT_REQUIREMENT_TITLE
  getDb().prepare(`
    INSERT INTO ${REQUIREMENT_TABLE} (id, title, description, status, priority, started_at, ended_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    title,
    draft.description ?? '',
    normalizeRequirementStatus(draft.status),
    normalizeRequirementPriority(draft.priority),
    normalizeDateValue(draft.startedAt),
    normalizeDateValue(draft.endedAt),
    now,
    now,
  )
  return getRequirement(id) as RequirementRecord
}

/**
 * 时间字段归一化。
 *
 * 只接受「能解析成合法时间的字符串」，统一转成 ISO 落库；空串 / 非法值一律视为「未填写」。
 * 不做这一步的话，界面传进来的 `datetime-local` 原值（`2026-11-30T15:04`，无时区）
 * 会被原样存下，读取端 `new Date()` 在部分环境下会按 UTC 解释，跨时区就差出 8 小时。
 */
function normalizeDateValue(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return ''
  const date = new Date(text)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

/**
 * 更新需求。只写传进来的字段 —— 详情面板是「就地编辑」，多个字段各自防抖保存，
 * 用整对象覆盖会把另一处正在编辑的内容冲掉。
 *
 * `status` 与时间字段可能分两次到达（绑时间 → 再改状态、或反过来），校验必须基于
 * 「本次写入之后的样子」而不是本次 payload：否则先存 startedAt 再切状态会被误判成缺时间。
 */
export function updateRequirement(id: string, draft: RequirementDraft): RequirementRecord | null {
  const existing = getRequirement(id)
  if (!existing) return null
  const now = new Date().toISOString()
  const sets: string[] = []
  const values: (string | number)[] = []
  if (draft.title !== undefined) {
    sets.push('title = ?')
    values.push((draft.title ?? '').trim() || DEFAULT_REQUIREMENT_TITLE)
  }
  if (draft.description !== undefined) {
    sets.push('description = ?')
    values.push(draft.description ?? '')
  }
  if (draft.status !== undefined) {
    sets.push('status = ?')
    values.push(normalizeRequirementStatus(draft.status) satisfies RequirementStatus)
  }
  if (draft.priority !== undefined) {
    sets.push('priority = ?')
    values.push(normalizeRequirementPriority(draft.priority) satisfies RequirementPriority)
  }
  if (draft.startedAt !== undefined) {
    sets.push('started_at = ?')
    values.push(normalizeDateValue(draft.startedAt))
  }
  if (draft.endedAt !== undefined) {
    sets.push('ended_at = ?')
    values.push(normalizeDateValue(draft.endedAt))
  }
  if (!sets.length) return existing

  /*
   * 状态 → 时间的必填校验（主进程兜底）。
   *
   * 界面上点状态按钮时已经先判断过一次，这里是第二道闸：多窗口 / 并发调用
   * 可以绕过界面校验，而「已完成但没有结束时间」一旦落库，需求列表的排序与
   * 统计就再也没法修回来了。错误用固定前缀，渲染层据此换成本地化文案。
   */
  const nextStatus = normalizeRequirementStatus(draft.status ?? existing.status)
  const nextStartedAt = draft.startedAt !== undefined ? normalizeDateValue(draft.startedAt) : existing.startedAt
  const nextEndedAt = draft.endedAt !== undefined ? normalizeDateValue(draft.endedAt) : existing.endedAt
  if (draft.status !== undefined) {
    const missing = requirementStatusMissingDate(nextStatus, {
      startedAt: nextStartedAt,
      endedAt: nextEndedAt,
    })
    if (missing) throw new Error(`REQUIREMENT_STATUS_DATE_REQUIRED:${missing}`)
  }

  sets.push('updated_at = ?')
  values.push(now)
  getDb().prepare(`UPDATE ${REQUIREMENT_TABLE} SET ${sets.join(', ')} WHERE id = ?`).run(...values, id)
  return getRequirement(id)
}

/** 删除需求（会话 / 文档绑定行一并删除；不触碰任何会话与文档本身）。 */
export function deleteRequirement(id: string): boolean {
  if (!id) return false
  const database = getDb()
  database.exec('BEGIN')
  try {
    database.prepare(`DELETE FROM ${LINK_TABLE} WHERE requirement_id = ?`).run(id)
    database.prepare(`DELETE FROM ${DOCUMENT_LINK_TABLE} WHERE requirement_id = ?`).run(id)
    database.prepare(`DELETE FROM ${ATTACHMENT_TABLE} WHERE requirement_id = ?`).run(id)
    database.prepare(`DELETE FROM ${REQUIREMENT_TABLE} WHERE id = ?`).run(id)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
  /*
   * 附件文件本体随需求一起清掉：需求被删之后这些文件没有任何入口能再访问到，
   * 留着只会让 requirement-attachments 目录无限增长。
   * 失败只记日志不抛：删除需求本身已经成功，不该因为一个删不掉的文件而报错。
   */
  try {
    fs.rmSync(
      path.join(getRequirementAttachmentsRootDir(), sanitizeRequirementAttachmentId(id)),
      { recursive: true, force: true },
    )
  } catch (error) {
    console.warn('[requirements] failed to remove attachment dir:', id, error)
  }
  return true
}

/**
 * 绑定会话（可批量）。已绑定过的静默跳过，不报错 ——
 * 候选列表里会置灰已绑定项，这里再兜一次「重复点击 / 多窗口同时绑定」。
 */
export function bindRequirementSessions(requirementId: string, sessionIds: string[]): RequirementRecord | null {
  if (!requirementId || !Array.isArray(sessionIds) || !sessionIds.length) {
    return getRequirement(requirementId)
  }
  const metas = getSessionBindingMetas(sessionIds)
  const database = getDb()
  const now = new Date().toISOString()
  const maxRow = database.prepare(`
    SELECT COALESCE(MAX(position), -1) AS maxPosition
    FROM ${LINK_TABLE}
    WHERE requirement_id = ?
  `).get(requirementId) as { maxPosition?: number } | undefined
  let position = Number(maxRow?.maxPosition ?? -1) + 1

  database.exec('BEGIN')
  try {
    const statement = database.prepare(`
      INSERT INTO ${LINK_TABLE} (requirement_id, session_id, project_id, position, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(requirement_id, session_id) DO NOTHING
    `)
    for (const sessionId of sessionIds) {
      if (typeof sessionId !== 'string' || !sessionId) continue
      const meta = metas.get(sessionId)
      // 会话已不存在时仍然写入绑定行：projectId 留空，详情里显示「会话已不存在」。
      // 这样「绑定 → 会话被删 → 再新建同 id 会话」这种极端情况也不会悄悄换绑。
      statement.run(requirementId, sessionId, meta?.projectId ?? '', position, now)
      position += 1
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
  touchRequirement(requirementId, now)
  return getRequirement(requirementId)
}

/** 解绑单个会话（只删绑定行，不动会话本身）。 */
export function unbindRequirementSession(requirementId: string, sessionId: string): RequirementRecord | null {
  if (!requirementId || !sessionId) return getRequirement(requirementId)
  getDb().prepare(`
    DELETE FROM ${LINK_TABLE} WHERE requirement_id = ? AND session_id = ?
  `).run(requirementId, sessionId)
  touchRequirement(requirementId, new Date().toISOString())
  return getRequirement(requirementId)
}

/**
 * 「绑定会话」候选列表：全项目、含已归档，**按页签 + 关键字在服务端分页**。
 *
 * 为什么跨项目：一个需求本来就可能横跨多个项目（前端仓 + 后端仓 + 文档仓），
 * 候选只给当前项目的话，用户得先切项目才能挂上另一边的会话。
 *
 * 为什么分页放到主进程：会话总量在真实使用里已经到几百上千条（单次全量下发慢，
 * 弹窗里也只能靠滚动找）。这里一次把两个页签的总数一起算出来给页签角标用，
 * 再切出当前页 —— 关键字过滤对两个页签都生效，切换页签不会让总数跳变。
 *
 * 已归档的会话同样可以被勾选：用户可能想把历史会话挂回需求留个出处，
 * 挂上后在需求详情里同样是只读的 —— 与「已归档会话不可点击」是同一套规则。
 */
export function listRequirementCandidateSessions(
  query: RequirementCandidateSessionQuery = {},
): RequirementCandidateSessionPage {
  const requirementId = (query.requirementId ?? '').trim()
  const keyword = (query.keyword ?? '').trim().toLowerCase()
  const tab = query.tab === 'archived' ? 'archived' : 'active'
  const pageSize = Math.min(200, Math.max(5, Math.round(Number(query.pageSize) || 20)))

  const boundIds = new Set<string>()
  if (requirementId) {
    const rows = getDb().prepare(`
      SELECT session_id FROM ${LINK_TABLE} WHERE requirement_id = ?
    `).all(requirementId) as Array<{ session_id?: string }>
    for (const row of rows) if (row.session_id) boundIds.add(row.session_id)
  }

  const projects = projectIndex()
  const metas = listAllSessionBindingMetas()

  /*
   * 一次遍历同时产出：两个页签的计数 + 当前页签的完整命中列表。
   * `listAllSessionBindingMetas` 已按 updated_at DESC 返回，所以命中列表天然有序，
   * 切页只需按 page 取切片，不必再排一次。
   */
  const activeHits: RequirementCandidateSession[] = []
  const archivedHits: RequirementCandidateSession[] = []
  for (const meta of metas) {
    const project = projects.get(meta.projectId)
    /*
     * 项目名不在这里兜底成中文文案：项目被删是一个本地化过的提示
     * （`requirement.projectUnknown`），主进程硬编码会在英文界面里漏出中文。
     * 这里给空串，渲染层按 i18n 补；关键字匹配也就不再误命中「项目已删除」字样。
     */
    const projectName = project?.name ?? ''
    /*
     * 不再按「标题为空」过滤：标题为空是一个可以绑定的真实会话
     * （会话被删或窗口没跑完标题生成时会出现），渲染层会显示成「未命名会话」。
     * 早先在这里 continue 会让用户在候选列表里找不到自己的会话，以为绑定功能坏了。
     */
    if (keyword) {
      const title = meta.title.toLowerCase()
      if (!title.includes(keyword) && !projectName.toLowerCase().includes(keyword)) continue
    }
    const session: RequirementCandidateSession = {
      sessionId: meta.id,
      projectId: meta.projectId,
      projectName,
      title: meta.title,
      updatedAt: meta.updatedAt,
      messageCount: meta.messageCount,
      archived: meta.archived,
      bound: boundIds.has(meta.id),
    }
    if (meta.archived) archivedHits.push(session)
    else activeHits.push(session)
  }

  const hits = tab === 'archived' ? archivedHits : activeHits
  const totalPages = Math.max(1, Math.ceil(hits.length / pageSize))
  const page = Math.min(totalPages, Math.max(1, Math.round(Number(query.page) || 1)))
  const start = (page - 1) * pageSize
  return {
    sessions: hits.slice(start, start + pageSize),
    total: hits.length,
    page,
    pageSize,
    activeTotal: activeHits.length,
    archivedTotal: archivedHits.length,
  }
}

/* ------------------------------------------------------- 关联文档 */

/**
 * 关联文档（可批量）。`documents` 由渲染层传入 `{ documentId, spaceId }`，
 * spaceId 只作为「绑定当时的位置」留档 —— 文档被移动空间后以文档库为准。
 */
export function bindRequirementDocuments(
  requirementId: string,
  documents: Array<{ documentId: string; spaceId?: string }>,
): RequirementRecord | null {
  if (!requirementId || !Array.isArray(documents) || !documents.length) {
    return getRequirement(requirementId)
  }
  const database = getDb()
  const now = new Date().toISOString()
  const maxRow = database.prepare(`
    SELECT COALESCE(MAX(position), -1) AS maxPosition
    FROM ${DOCUMENT_LINK_TABLE}
    WHERE requirement_id = ?
  `).get(requirementId) as { maxPosition?: number } | undefined
  let position = Number(maxRow?.maxPosition ?? -1) + 1

  database.exec('BEGIN')
  try {
    const statement = database.prepare(`
      INSERT INTO ${DOCUMENT_LINK_TABLE} (requirement_id, document_id, space_id, position, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(requirement_id, document_id) DO NOTHING
    `)
    for (const item of documents) {
      const documentId = typeof item?.documentId === 'string' ? item.documentId.trim() : ''
      if (!documentId) continue
      statement.run(requirementId, documentId, String(item?.spaceId ?? ''), position, now)
      position += 1
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
  touchRequirement(requirementId, now)
  return getRequirement(requirementId)
}

/** 解绑单篇文档（只删绑定行，不动文档本身）。 */
export function unbindRequirementDocument(requirementId: string, documentId: string): RequirementRecord | null {
  if (!requirementId || !documentId) return getRequirement(requirementId)
  getDb().prepare(`
    DELETE FROM ${DOCUMENT_LINK_TABLE} WHERE requirement_id = ? AND document_id = ?
  `).run(requirementId, documentId)
  touchRequirement(requirementId, new Date().toISOString())
  return getRequirement(requirementId)
}

/**
 * 「关联文档」候选列表：文档库的全部文档，按空间分组。
 *
 * 不回填已关联项到最前面，也不隐藏 —— 已关联的置灰（`bound: true`）就行，
 * 用户切换需求时看到的位置保持一致，不会因为「已关联的被抽走」而误点。
 */
export function listRequirementCandidateDocuments(requirementId?: string): RequirementCandidateDocumentGroup[] {
  const boundIds = new Set<string>()
  if (requirementId) {
    const rows = getDb().prepare(`
      SELECT document_id FROM ${DOCUMENT_LINK_TABLE} WHERE requirement_id = ?
    `).all(requirementId) as Array<{ document_id?: string }>
    for (const row of rows) if (row.document_id) boundIds.add(row.document_id)
  }

  return listDocumentSpaceNodes()
    .map((node) => ({
      spaceId: node.space.id,
      spaceName: node.space.name,
      documents: node.documents.map((document) => ({
        documentId: document.id,
        spaceId: node.space.id,
        spaceName: node.space.name,
        title: document.title,
        updatedAt: document.updatedAt,
        charCount: document.charCount,
        bound: boundIds.has(document.id),
      })),
    }))
    .filter((group) => group.documents.length > 0)
}

/* ------------------------------------------------------- 附件 */

/**
 * 落盘文件名清洗。
 *
 * 保留扩展名（用户靠它判断类型，系统默认程序也靠它决定用谁打开），
 * 主体部分把除字母数字与 `._-` 之外的字符统一换成 `-`：
 * 中文文件名在 macOS 上本身没问题，但 `:` `?` `/` 之类会被各平台文件系统拒绝，
 * 这里统一收口，避免某一次保存就以 `EINVAL` 失败。
 */
function safeAttachmentFileName(name: string): { base: string; ext: string } {
  const trimmed = String(name ?? '').trim()
  const dot = trimmed.lastIndexOf('.')
  const rawExt = dot > 0 ? trimmed.slice(dot + 1) : ''
  const rawBase = dot > 0 ? trimmed.slice(0, dot) : trimmed
  const ext = rawExt.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 12)
  const base =
    rawBase
      .replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'attachment'
  return { base, ext }
}

/**
 * 新增一条附件：文件本体落盘 + 元信息入库。
 *
 * 顺序是「先写文件、后写库」：写文件失败时库里不会留下一条指向空文件的记录，
 * 界面也就不会出现一张永远打不开的破图。
 */
export function addRequirementAttachment(
  requirementId: string,
  input: RequirementAttachmentInput,
): RequirementRecord | null {
  if (!requirementId) return null
  const existing = getRequirement(requirementId)
  if (!existing) return null

  const data = String(input?.data ?? '')
  if (!data) throw new Error('REQUIREMENT_ATTACHMENT_EMPTY')
  const name = String(input?.name ?? '').trim() || 'attachment'
  const mimeType = String(input?.mimeType ?? '').trim() || 'application/octet-stream'
  const source = input?.source === 'paste' ? 'paste' : 'file'
  const buffer = Buffer.from(data, 'base64')

  const id = randomUUID()
  const { base, ext } = safeAttachmentFileName(name)
  // 文件名带上附件 id：同名文件重复添加时不会互相覆盖，一个附件永远对应一份文件。
  const fileName = `${id}-${base}${ext ? `.${ext}` : ''}`
  const dir = getRequirementAttachmentsDir(requirementId)
  fs.writeFileSync(path.join(dir, fileName), buffer)

  const database = getDb()
  const now = new Date().toISOString()
  /*
   * 排序：**正文里粘贴的截图排在最前**，其余按添加顺序追加在后面。
   *
   * 用户粘贴截图的意图是「刚截的这张就是我要说的重点」，沉到列表末尾等于看不见；
   * 取「当前最小 position - 1」而不是整体重排，是为了让多次粘贴之间也是
   * 「后贴的在最上」，同时不打乱已有文件的相对顺序。
   */
  const rangeRow = database.prepare(`
    SELECT COALESCE(MIN(position), 0) AS minPosition, COALESCE(MAX(position), -1) AS maxPosition
    FROM ${ATTACHMENT_TABLE}
    WHERE requirement_id = ?
  `).get(requirementId) as { minPosition?: number; maxPosition?: number } | undefined
  const position =
    source === 'paste'
      ? Number(rangeRow?.minPosition ?? 0) - 1
      : Number(rangeRow?.maxPosition ?? -1) + 1

  database.prepare(`
    INSERT INTO ${ATTACHMENT_TABLE}
      (id, requirement_id, name, mime_type, size, file_name, source, position, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, requirementId, name, mimeType, buffer.byteLength, fileName, source, position, now)
  touchRequirement(requirementId, now)
  return getRequirement(requirementId)
}

/** 删除一条附件（库里的元信息 + 磁盘上的文件本体）。 */
export function removeRequirementAttachment(
  requirementId: string,
  attachmentId: string,
): RequirementRecord | null {
  if (!requirementId || !attachmentId) return getRequirement(requirementId)
  const row = getDb().prepare(`
    SELECT id, requirement_id, name, mime_type, size, file_name, source, position, created_at
    FROM ${ATTACHMENT_TABLE}
    WHERE requirement_id = ? AND id = ?
    LIMIT 1
  `).get(requirementId, attachmentId) as unknown as AttachmentRow | undefined
  if (!row) return getRequirement(requirementId)

  getDb().prepare(`DELETE FROM ${ATTACHMENT_TABLE} WHERE id = ?`).run(attachmentId)
  try {
    fs.rmSync(path.join(getRequirementAttachmentsDir(requirementId), row.file_name), { force: true })
  } catch (error) {
    // 文件删不掉不影响「附件已移除」这个事实，库里已经没有了，界面也不会再展示它。
    console.warn('[requirements] failed to remove attachment file:', row.file_name, error)
  }
  touchRequirement(requirementId, new Date().toISOString())
  return getRequirement(requirementId)
}

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AgentErrors } from '../../../shared/agents/errors'
import type {
  AgentArchivedSessionDetail,
  AgentArchivedSessionMeta,
  AgentArchivedSessionPage,
  AgentChildSession,
  AgentSession,
  AgentSessionMeta,
  ChatMessage,
} from '../../../shared/agents/types'
import { getActiveProject, getProject, migrateSessionProjectId } from '../project-storage'
import { compactSessionMessages } from '../storage-compact'
import type { RuntimeEvent } from '../../../shared/runtime/events'
import { coalesceRuntimeEvents, renumberEventsSequential } from '../runtime/event-compact'
import { getAgentsDir, getSharedSessionsDbPath } from '../../app/paths'
import { getSqlDbPath, readSqliteFileFamilyBytes, removeDirIfEmpty, compactSqliteFileInPlace, discardSqliteRebuildArtifacts, nextSqliteRebuildPath, nextSqliteRemovalPath, SQLITE_REBUILD_PAGE_SIZE, stashSqliteDatabaseFamily, promoteSqliteDatabaseFamily, restoreSqliteDatabaseFamily, copySqliteDatabaseFamily, releaseSqliteDatabaseFamily, stashSqliteWalForRollback, findStashedSqliteFamily, cleanupStaleRebuildArtifacts, SESSIONS_DB_FILE_NAME } from './db-path'
import { RuntimeEventWriter } from '../runtime/event-writer'

const DB_FILENAME = SESSIONS_DB_FILE_NAME
const LEGACY_SESSIONS_DIR = path.join(getAgentsDir(), 'sessions')
const SESSION_TABLE = 'agent_sessions'
const CHILD_TABLE = 'agent_child_sessions'
const EVENT_TABLE = 'agent_session_events'
/** 已废弃的 CLI 命令历史表：仅用于升级时清理，不再创建与读写。 */
const LEGACY_CLI_HISTORY_TABLE = 'agent_cli_history'

/**
 * 建表语句：打开库（含「清除缓存」后重建）时统一执行，保证 schema 一致。
 */
const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS ${SESSION_TABLE} (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    model_id TEXT,
    title TEXT NOT NULL,
    description TEXT,
    title_locked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    messages_json TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS ${CHILD_TABLE} (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES ${SESSION_TABLE}(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    model_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    messages_json TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS ${EVENT_TABLE} (
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    timestamp TEXT NOT NULL,
    kind TEXT NOT NULL,
    raw_json TEXT NOT NULL,
    PRIMARY KEY (thread_id, seq)
  );

  CREATE INDEX IF NOT EXISTS idx_agent_sessions_project_updated
    ON ${SESSION_TABLE}(project_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_agent_sessions_archived
    ON ${SESSION_TABLE}(project_id, archived_at, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_agent_child_sessions_session_updated
    ON ${CHILD_TABLE}(session_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_agent_child_sessions_archived
    ON ${CHILD_TABLE}(session_id, archived_at, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_agent_child_sessions_archived_session
    ON ${CHILD_TABLE}(archived_at, session_id);
  CREATE INDEX IF NOT EXISTS idx_agent_session_events_thread_seq
    ON ${EVENT_TABLE}(thread_id, seq DESC);
`

function openSessionDb(): DatabaseSync {
  const database = new DatabaseSync(getSqlDbPath(DB_FILENAME))
  database.exec('PRAGMA journal_mode = WAL')
  database.exec('PRAGMA foreign_keys = ON')
  database.exec(SCHEMA_SQL)
  return database
}

/**
 * 「清除缓存」重建期间使用的写入 PRAGMA，以及用完即恢复的保护。
 *
 *  - `synchronous = OFF`：重建产物是全新的库文件，写入期间不存在部分落盘风险
 *    （中途失败会整体丢弃、退化为原地清理），因此可以安全跳过 fsync 等待；
 *  - `cache_size = -262144`：给 256MB 页缓存，避免默认 2MB 缓存下频繁换出；
 *  - `temp_store = MEMORY`：排序 / 临时表放内存。
 *
 * 实测这三项是「重建 1.78GB 保留数据」从 8s 级降到 4~5s 的关键。
 *
 * 注意：这些参数会削弱 fsync 保证，**只能**覆盖在临时连接上、或临时覆盖后立刻恢复。
 * 主连接是应用长期使用的生产连接，绝不能把 synchronous=OFF 留在上面。
 */
function applyRebuildWritePragmas(client: DatabaseSync): void {
  client.exec('PRAGMA synchronous = OFF')
  client.exec('PRAGMA cache_size = -262144')
  client.exec('PRAGMA temp_store = MEMORY')
}

/** 读取连接当前的 durability 相关设置，用于临时覆盖后原样恢复。 */
function readDurabilityPragmas(client: DatabaseSync): {
  synchronous: number
  cacheSize: number
  tempStore: number
} {
  const read = (name: string): number => {
    const row = client.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined
    const value = row ? Object.values(row)[0] : undefined
    return Number(value ?? 0)
  }
  return {
    synchronous: read('synchronous'),
    cacheSize: read('cache_size'),
    tempStore: read('temp_store'),
  }
}

/** 把连接恢复成临时覆盖前的设置。 */
function restoreDurabilityPragmas(
  client: DatabaseSync,
  previous: { synchronous: number; cacheSize: number; tempStore: number },
): void {
  try {
    client.exec(`PRAGMA synchronous = ${previous.synchronous}`)
    client.exec(`PRAGMA cache_size = ${previous.cacheSize}`)
    client.exec(`PRAGMA temp_store = ${previous.tempStore}`)
  } catch (error) {
    console.warn('[session-db] failed to restore pragmas after rebuild:', error)
  }
}

// 「清除缓存」会整体替换库文件，因此打开库之前必须先修复上次中断留下的现场：
// 主库不存在（换库中途退出）就从备份搬回，避免这里新建空库把会话记录一起丢掉。
recoverInterruptedDatabaseSwap()

let db = openSessionDb()

let migrationState: 'idle' | 'running' | 'done' = 'idle'
const seqByThread = new Map<string, number>()

// 运行时事件批量落盘器：流式 delta 高频写库改为内存缓冲 + 定时批量 flush，
// 避免主线程被无数小同步写库拖成持续转圈。
const runtimeEventWriter = new RuntimeEventWriter({
  sink: (events) => appendRuntimeEventsToDb(db, events),
})

function now() {
  return new Date().toISOString()
}

function parseJsonArray<T>(value: string): T[] {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed as T[] : []
  } catch {
    return []
  }
}

function compactMessages(messages: ChatMessage[]): ChatMessage[] {
  return compactSessionMessages(messages ?? [])
}

/**
 * messages_json 的「压缩 + 序列化」增量缓存。
 *
 * 背景（实测，49MB 会话）：saveSession 每次都要把整个 messages 数组
 * 先 compactSessionMessages 压一遍、再 JSON.stringify 写进一行。
 * 单次 stringify 约 55ms、整列 UPDATE 约 40~110ms，全程同步阻塞主进程；
 * 而一轮对话内 saveSession 会被调用多次（用户消息落盘、回合结束、超时/失败回填、
 * 删除消息等），这些调用之间绝大多数消息对象是**同一个引用、内容完全没变**，
 * 通常只有最后一条是新的。
 *
 * 注意一个关键事实：compactSessionMessages 每次都返回**全新对象**
 * （见 storage-compact.ts 的 compactMessage），因此缓存必须挂在「原始消息对象」上，
 * 否则按压缩结果做键会 100% miss。这里用两张表：
 *
 *  - `compactedCache`：原始消息 → { 压缩结果, json, 原始字段快照 }，避免重复压缩与重复序列化；
 *  - `serializedCache`：压缩结果对象 → json，供 upsertSessionRow / upsertChildSessionRows
 *    那一步按数组整体取 JSON 时 O(1) 命中（压缩结果由本模块创建，因此必然已登记）。
 *
 * 因此**不改 schema、不改读写语义、不改落盘结果**，只是不再重复做同样的压缩与序列化。
 *
 * 正确性依据：命中前会把原始消息的标量字段与各子集合重新比对，
 * 任一处变化就重新压缩 + 重新序列化，所以不会读到过期内容。
 * 拼接结果与 `JSON.stringify(compactSessionMessages(messages))` 逐字节一致。
 */
type CompactedMessageEntry = {
  compacted: ChatMessage
  json: string
  id: string
  role: ChatMessage['role']
  content: string
  reasoning: string | undefined
  createdAt: string
  tokenUsage: unknown
  durationMs: unknown
  modelRounds: unknown
  turnIntervention: unknown
  attachments: unknown
  toolRuns: unknown
  fileChanges: unknown
  slashChips: unknown
  followUps: unknown
}

const compactedMessageCache = new WeakMap<ChatMessage, CompactedMessageEntry>()
const serializedCompactedCache = new WeakMap<ChatMessage, string>()

/**
 * 子集合是否与缓存时一致。
 *
 * 只需「同一引用」或「同长度且逐元素同引用」两种判定，成本 O(元素数)：
 *  - 真实写入路径（compactSessionMessages / replaceLastUserMessage）都是**整体替换**
 *    数组与元素，因此这两层判定足以拦住所有会改变压缩/序列化结果的变更；
 *  - 逐元素比较额外覆盖「在同一个数组里换掉某个附件 / 工具记录」的情况。
 *
 * 已知边界：直接修改附件对象**内部字段**（如 att.data = '...'）且不替换数组或元素时，
 * 本缓存不会失效。代码库中不存在这种写法（已全量检索确认），且这类改动无法在
 * 不引入全量深比较（对大 base64 字符串即 O(字节数)，会吃掉全部收益）的前提下可靠捕获。
 */
function sameSubset(cached: unknown, current: unknown): boolean {
  if (cached === current) return true
  if (Array.isArray(cached) && Array.isArray(current)) {
    if (cached.length !== current.length) return false
    for (let index = 0; index < cached.length; index += 1) {
      if (cached[index] !== current[index]) return false
    }
    return true
  }
  return false
}

function isCompactedEntryReusable(entry: CompactedMessageEntry, message: ChatMessage): boolean {
  return entry.id === message.id
    && entry.role === message.role
    && entry.content === message.content
    && entry.reasoning === message.reasoning
    && entry.createdAt === message.createdAt
    && entry.tokenUsage === message.tokenUsage
    && entry.durationMs === message.durationMs
    && entry.modelRounds === message.modelRounds
    && entry.turnIntervention === message.turnIntervention
    && sameSubset(entry.attachments, message.attachments)
    && sameSubset(entry.toolRuns, message.toolRuns)
    && sameSubset(entry.fileChanges, message.fileChanges)
    && sameSubset(entry.slashChips, message.slashChips)
    /*
     * 追问建议必须参与复用判定：它是**回合结束之后**才补到消息上的字段，
     * 而那条消息的压缩结果早在回合落盘时就已缓存（各标量字段全都未变）。
     * 若这里不比较，补上 followUps 后再保存会命中旧缓存，写回磁盘的仍是
     * 「没有建议」的那一版 —— 界面有按钮、刷新后消失。
     */
    && sameSubset(entry.followUps, message.followUps)
}

/** 压缩单条消息并按原始对象缓存结果（含其 JSON）。 */
function compactMessageCached(message: ChatMessage): CompactedMessageEntry {
  const cached = compactedMessageCache.get(message)
  if (cached && isCompactedEntryReusable(cached, message)) return cached

  const compacted = compactSessionMessages([message])[0]
  const entry: CompactedMessageEntry = {
    compacted,
    json: JSON.stringify(compacted),
    id: message.id,
    role: message.role,
    content: message.content,
    reasoning: message.reasoning,
    createdAt: message.createdAt,
    tokenUsage: message.tokenUsage,
    durationMs: message.durationMs,
    modelRounds: message.modelRounds,
    turnIntervention: message.turnIntervention,
    attachments: message.attachments,
    toolRuns: message.toolRuns,
    fileChanges: message.fileChanges,
    slashChips: message.slashChips,
    followUps: message.followUps,
  }
  compactedMessageCache.set(message, entry)
  serializedCompactedCache.set(compacted, entry.json)
  return entry
}

/** 压缩消息数组（结果与 compactMessages 一致），并顺带完成序列化缓存登记。 */
function buildCompactedMessages(messages: ChatMessage[]): ChatMessage[] {
  const source = messages ?? []
  const compacted = new Array<ChatMessage>(source.length)
  for (let index = 0; index < source.length; index += 1) {
    compacted[index] = compactMessageCached(source[index]).compacted
  }
  return compacted
}

/**
 * 与 `JSON.stringify(messages)` 等价的增量拼接版本。
 *
 * 入参必须是本模块压缩产出的消息数组（saveSession / upsertChildSessionRows 路径），
 * 此时每条消息都能在 serializedCompactedCache 命中；未命中（如一次性迁移路径）
 * 则退化为普通 JSON.stringify，结果相同、只是不走缓存。
 */
function serializeMessages(messages: ChatMessage[]): string {
  if (!messages.length) return '[]'
  const parts = new Array<string>(messages.length)
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    parts[index] = serializedCompactedCache.get(message) ?? JSON.stringify(message)
  }
  return `[${parts.join(',')}]`
}

function deriveSessionTitle(messages: ChatMessage[], fallbackTitle: string): string {
  const firstUser = messages.find((message) => message.role === 'user')
  if (!firstUser) return fallbackTitle
  const base = firstUser.content.trim() || firstUser.attachments?.[0]?.name || ''
  if (!base) return fallbackTitle
  return base.slice(0, 40) + (base.length > 40 ? '…' : '')
}

function normalizeChildSessions(children: AgentChildSession[] | undefined): AgentChildSession[] {
  return (children ?? []).map((childSession) => ({
    ...childSession,
    messages: buildCompactedMessages(childSession.messages),
  }))
}

function rowToSessionMeta(row: Record<string, unknown>): AgentSessionMeta {
  return {
    id: String(row.id || ''),
    projectId: String(row.project_id || ''),
    modelId: typeof row.model_id === 'string' && row.model_id ? row.model_id : undefined,
    title: String(row.title || ''),
    description: typeof row.description === 'string' && row.description ? row.description : undefined,
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
    messageCount: Number(row.message_count || 0),
  }
}

function rowToArchivedSessionMeta(row: Record<string, unknown>, type: 'main' | 'child'): AgentArchivedSessionMeta {
  const archivedAt = String(row.archived_at || '')
  const base = type === 'main'
    ? {
        id: String(row.id || ''),
        projectId: String(row.project_id || ''),
        type,
        modelId: typeof row.model_id === 'string' && row.model_id ? row.model_id : undefined,
        title: String(row.title || ''),
        description: typeof row.description === 'string' && row.description ? row.description : undefined,
        createdAt: String(row.created_at || ''),
        updatedAt: String(row.updated_at || ''),
        archivedAt,
        messageCount: Number(row.message_count || 0),
      }
    : {
        id: String(row.id || ''),
        projectId: String(row.project_id || ''),
        type,
        parentSessionId: String(row.parent_session_id || ''),
        parentTitle: String(row.parent_title || ''),
        parentUpdatedAt: typeof row.parent_updated_at === 'string' && row.parent_updated_at
          ? row.parent_updated_at
          : undefined,
        modelId: typeof row.model_id === 'string' && row.model_id ? row.model_id : undefined,
        title: String(row.title || ''),
        description: undefined,
        createdAt: String(row.created_at || ''),
        updatedAt: String(row.updated_at || ''),
        archivedAt,
        messageCount: Number(row.message_count || 0),
      }
  return base
}

function toInt(value: boolean) {
  return value ? 1 : 0
}

function parseMessagesFromRow(raw: string): ChatMessage[] {
  return parseJsonArray<ChatMessage>(raw)
}

function childSessionsFromRows(childRows: Record<string, unknown>[]): AgentChildSession[] {
  return childRows.map((row) => ({
    id: String(row.id || ''),
    title: String(row.title || ''),
    modelId: typeof row.model_id === 'string' && row.model_id ? row.model_id : undefined,
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
    archivedAt: typeof row.archived_at === 'string' && row.archived_at ? row.archived_at : undefined,
    messages: parseMessagesFromRow(String(row.messages_json || '[]')),
  }))
}

function sessionFromRows(sessionRow: Record<string, unknown>, childRows: Record<string, unknown>[]): AgentSession {
  const messages = parseMessagesFromRow(String(sessionRow.messages_json || '[]'))
  const childSessions = childSessionsFromRows(childRows)

  return {
    id: String(sessionRow.id || ''),
    projectId: String(sessionRow.project_id || ''),
    modelId: typeof sessionRow.model_id === 'string' && sessionRow.model_id ? sessionRow.model_id : undefined,
    title: String(sessionRow.title || ''),
    description: typeof sessionRow.description === 'string' && sessionRow.description ? sessionRow.description : undefined,
    titleLocked: !!sessionRow.title_locked,
    createdAt: String(sessionRow.created_at || ''),
    updatedAt: String(sessionRow.updated_at || ''),
    archivedAt: typeof sessionRow.archived_at === 'string' && sessionRow.archived_at ? sessionRow.archived_at : undefined,
    messages,
    childSessions: childSessions.length ? childSessions : undefined,
  }
}

function upsertSessionRow(session: AgentSession) {
  const messages = session.messages ?? []
  // 增量序列化：未变化的消息复用上次结果，避免每次都重算整个 49MB 会话。
  const messagesJson = serializeMessages(messages)
  db.prepare(`
    INSERT INTO ${SESSION_TABLE} (
      id, project_id, model_id, title, description, title_locked,
      created_at, updated_at, archived_at, messages_json, message_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project_id = excluded.project_id,
      model_id = excluded.model_id,
      title = excluded.title,
      description = excluded.description,
      title_locked = excluded.title_locked,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      archived_at = excluded.archived_at,
      messages_json = excluded.messages_json,
      message_count = excluded.message_count
  `).run(
    session.id,
    session.projectId,
    session.modelId || null,
    session.title,
    session.description ?? null,
    toInt(!!session.titleLocked),
    session.createdAt,
    session.updatedAt,
    session.archivedAt ?? null,
    messagesJson,
    messages.length,
  )
}

function upsertChildSessionRows(sessionId: string, children: AgentChildSession[] | undefined) {
  db.prepare(`DELETE FROM ${CHILD_TABLE} WHERE session_id = ?`).run(sessionId)
  const normalized = children ?? []
  const insert = db.prepare(`
    INSERT INTO ${CHILD_TABLE} (
      id, session_id, title, model_id, created_at, updated_at,
      archived_at, messages_json, message_count, position
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      session_id = excluded.session_id,
      title = excluded.title,
      model_id = excluded.model_id,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      archived_at = excluded.archived_at,
      messages_json = excluded.messages_json,
      message_count = excluded.message_count,
      position = excluded.position
  `)
  for (const [position, childSession] of normalized.entries()) {
    insert.run(
      childSession.id,
      sessionId,
      childSession.title,
      childSession.modelId || null,
      childSession.createdAt,
      childSession.updatedAt,
      childSession.archivedAt ?? null,
      serializeMessages(childSession.messages),
      childSession.messages.length,
      position,
    )
  }
}

function deleteEventsByThreadIds(database: DatabaseSync, threadIds: string[]) {
  if (!threadIds.length) return
  const stmt = database.prepare(`DELETE FROM ${EVENT_TABLE} WHERE thread_id = ?`)
  for (const threadId of threadIds) {
    stmt.run(threadId)
  }
  for (const threadId of threadIds) {
    seqByThread.delete(threadId)
  }
}

function ensureSeqLoaded(threadId: string): number {
  if (seqByThread.has(threadId)) return seqByThread.get(threadId) ?? 0
  const row = db.prepare(`SELECT MAX(seq) AS max_seq FROM ${EVENT_TABLE} WHERE thread_id = ?`).get(threadId) as Record<string, unknown> | undefined
  const maxSeq = Number(row?.max_seq || 0)
  seqByThread.set(threadId, maxSeq)
  return maxSeq
}

function getNextEventSeq(threadId: string): number {
  const next = ensureSeqLoaded(threadId) + 1
  seqByThread.set(threadId, next)
  return next
}

function appendRuntimeEventsToDb(database: DatabaseSync, events: RuntimeEvent[]) {
  const stmt = database.prepare(`
    INSERT INTO ${EVENT_TABLE} (thread_id, seq, timestamp, kind, raw_json)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(thread_id, seq) DO UPDATE SET
      timestamp = excluded.timestamp,
      kind = excluded.kind,
      raw_json = excluded.raw_json
  `)
  const appendOne = (event: RuntimeEvent) => {
    stmt.run(
      event.threadId,
      event.seq,
      event.timestamp,
      event.kind,
      JSON.stringify(event),
    )
    const current = seqByThread.get(event.threadId) ?? 0
    if (event.seq > current) seqByThread.set(event.threadId, event.seq)
  }
  for (const event of events) appendOne(event)
}

function appendRuntimeEventToDb(database: DatabaseSync, event: RuntimeEvent) {
  appendRuntimeEventsToDb(database, [event])
}

function loadLegacySessionFiles(database: DatabaseSync): number {
  if (!fs.existsSync(LEGACY_SESSIONS_DIR)) return 0
  let migrated = 0
  for (const entry of fs.readdirSync(LEGACY_SESSIONS_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const file = path.join(LEGACY_SESSIONS_DIR, entry.name)
    try {
      const session = JSON.parse(fs.readFileSync(file, 'utf-8')) as AgentSession
      if (!session?.id) continue
      const resolvedProjectId = migrateSessionProjectId(session.projectId)
      const normalized: AgentSession = {
        ...session,
        projectId: resolvedProjectId,
        messages: compactMessages(session.messages ?? []),
        childSessions: normalizeChildSessions(session.childSessions),
      }
      db.exec('BEGIN')
      try {
        upsertSessionRow(normalized)
        upsertChildSessionRows(normalized.id, normalized.childSessions)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      fs.unlinkSync(file)
      migrated += 1
    } catch (error) {
      console.warn('[session-db] failed to migrate legacy session file:', file, error)
    }
  }
  removeDirIfEmpty(LEGACY_SESSIONS_DIR)
  return migrated
}

function readLegacyRuntimeEvents(file: string): RuntimeEvent[] {
  if (!fs.existsSync(file)) return []
  const events: RuntimeEvent[] = []
  for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line) as RuntimeEvent)
    } catch {
      // skip
    }
  }
  return events
}

function migrateLegacyRuntimeEvents(database: DatabaseSync): number {
  if (!fs.existsSync(LEGACY_SESSIONS_DIR)) return 0
  let migrated = 0
  for (const entry of fs.readdirSync(LEGACY_SESSIONS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const sessionDir = path.join(LEGACY_SESSIONS_DIR, entry.name)
    const legacyEventsFile = path.join(sessionDir, 'events.jsonl')
    if (!fs.existsSync(legacyEventsFile)) {
      removeDirIfEmpty(sessionDir)
      continue
    }
    try {
      const events = renumberEventsSequential(coalesceRuntimeEvents(readLegacyRuntimeEvents(legacyEventsFile)))
      database.exec('BEGIN')
      try {
        for (const event of events) {
          appendRuntimeEventToDb(database, event)
        }
        database.exec('COMMIT')
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
      fs.unlinkSync(legacyEventsFile)
      removeDirIfEmpty(sessionDir)
      migrated += events.length
    } catch (error) {
      console.warn('[session-db] failed to migrate legacy runtime events:', legacyEventsFile, error)
    }
  }
  removeDirIfEmpty(LEGACY_SESSIONS_DIR)
  return migrated
}

function cleanupLegacySessionEntry(entryPath: string): void {
  try {
    if (!fs.existsSync(entryPath)) return
    const stat = fs.statSync(entryPath)
    if (stat.isFile()) {
      const name = path.basename(entryPath)
      if (name === '.DS_Store' || name.startsWith('._')) {
        fs.rmSync(entryPath, { force: true })
      }
      return
    }

    for (const child of fs.readdirSync(entryPath)) {
      cleanupLegacySessionEntry(path.join(entryPath, child))
    }
    if (fs.readdirSync(entryPath).length === 0) {
      fs.rmdirSync(entryPath)
    }
  } catch (error) {
    console.warn('[session-db] failed to cleanup legacy session entry:', entryPath, error)
  }
}

function cleanupLegacySessionsRoot(): void {
  if (!fs.existsSync(LEGACY_SESSIONS_DIR)) return
  for (const entry of fs.readdirSync(LEGACY_SESSIONS_DIR)) {
    cleanupLegacySessionEntry(path.join(LEGACY_SESSIONS_DIR, entry))
  }
  removeDirIfEmpty(LEGACY_SESSIONS_DIR)
}


/**
 * 清理已废弃的 CLI 命令历史表（agent_cli_history）。
 * 该功能已整体下线，这里只做一次性的 DROP TABLE，把历史遗留的表与索引从库里移除。
 */
function dropLegacyCliHistoryTable(database: DatabaseSync): boolean {
  const exists = database.prepare(
    `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
  ).get(LEGACY_CLI_HISTORY_TABLE) as Record<string, unknown> | undefined
  if (!exists) return false
  database.exec(`DROP TABLE IF EXISTS ${LEGACY_CLI_HISTORY_TABLE}`)
  return true
}


function migrateLegacyData(database: DatabaseSync): { sessions: number; events: number } {
  const sessions = loadLegacySessionFiles(database)
  const events = migrateLegacyRuntimeEvents(database)
  cleanupLegacySessionsRoot()
  if (dropLegacyCliHistoryTable(database)) {
    console.log('[session-db] dropped legacy table:', LEGACY_CLI_HISTORY_TABLE)
  }
  return { sessions, events }
}


function initLegacyMigration() {
  if (migrationState !== 'idle') return
  migrationState = 'running'
  try {
    migrateLegacyData(db)
    migrationState = 'done'
  } catch (error) {
    migrationState = 'idle'
    console.warn('[session-db] legacy migration failed:', error)
  }
}

function getDb() {
  initLegacyMigration()
  return db
}

/**
 * 共享（只读）会话库连接：只有独立文档窗口会配置（见 SHARED_SESSIONS_DB_ENV）。
 *
 * 独立文档窗口是临时实例，数据根目录在系统临时目录：它自己的 sessions.sqlite
 * 是一份**空库**，项目列表却来自创建临时目录时复制过去的 workspace.json。
 * 于是「项目能列出来、会话一条也没有」——办公助手的会话选择器就永远显示
 * 「这个项目里还没有带内容的会话」。
 *
 * 这里把读取改指向主实例的会话库。文档窗口没有任何写会话的入口
 * （引用会话只读一段历史），所以只开只读连接，不给第二个写入方。
 */
let sharedSessionsDb: DatabaseSync | null = null
let sharedSessionsDbPath = ''
/** 打开时的文件 inode：主实例「清除缓存」会重建库文件（换 inode），据此判断是否要重开 */
let sharedSessionsDbIno = -1

function closeSharedSessionsDb() {
  const database = sharedSessionsDb
  sharedSessionsDb = null
  sharedSessionsDbPath = ''
  sharedSessionsDbIno = -1
  if (!database) return
  try {
    database.close()
  } catch (error) {
    console.warn('[session-db] failed to close shared sessions db:', error)
  }
}

/**
 * 读文件 inode；拿不到返回 -1。
 *
 * 只比 inode 不比 mtime：主实例每一轮对话都会写库、刷新 mtime，
 * 拿 mtime 做判据会导致几乎每次都重开连接；而「清除缓存」是**换文件**，
 * inode 必然改变 —— 恰好是唯一需要重开的时机。
 */
function fileIno(target: string): number {
  try {
    return fs.statSync(target).ino
  } catch {
    return -1
  }
}

function openSharedSessionsDb(target: string): DatabaseSync | null {
  try {
    const database = new DatabaseSync(target, { readOnly: true })
    database.exec('PRAGMA busy_timeout = 3000')
    return database
  } catch (readOnlyError) {
    /*
     * WAL 库的 -shm 不在时，只读连接建不起来（SQLite 需要先补这份共享内存索引）。
     * 主实例退出后独立文档窗口仍会活着，就是这种情况。
     * 退化为「可写连接 + query_only」：让 SQLite 把 -shm 建出来，同时保证这条连接
     * 上的任何写入都会被拒，不会悄悄改到主实例的会话。
     */
    try {
      const database = new DatabaseSync(target)
      database.exec('PRAGMA busy_timeout = 3000')
      database.exec('PRAGMA query_only = 1')
      console.warn('[session-db] shared sessions db opened read-only fallback:', readOnlyError)
      return database
    } catch (error) {
      console.warn('[session-db] failed to open shared sessions db:', error)
      return null
    }
  }
}

/** 取共享只读连接；未配置或打开失败时返回 null，调用方退回自己的库 */
function getSharedSessionsDb(): DatabaseSync | null {
  const target = getSharedSessionsDbPath()
  if (!target) {
    closeSharedSessionsDb()
    return null
  }
  const ino = fileIno(target)
  if (sharedSessionsDb && sharedSessionsDbPath === target && sharedSessionsDbIno === ino) {
    return sharedSessionsDb
  }
  closeSharedSessionsDb()
  sharedSessionsDb = openSharedSessionsDb(target)
  sharedSessionsDbPath = target
  sharedSessionsDbIno = sharedSessionsDb ? ino : -1
  return sharedSessionsDb
}

export function migrateLegacySessionData() {
  const database = db
  return migrateLegacyData(database)
}

export function listSessions(projectId?: string): AgentSessionMeta[] {
  const targetProjectId = projectId ?? getActiveProject().id
  // 独立文档窗口：把「项目 → 会话」的读取指向主实例的库（见 getSharedSessionsDb）
  const database = getSharedSessionsDb() ?? getDb()
  return database.prepare(`
    SELECT id, project_id, model_id, title, description, created_at, updated_at, message_count
    FROM ${SESSION_TABLE}
    WHERE project_id = ? AND archived_at IS NULL
    ORDER BY updated_at DESC
  `).all(targetProjectId).map((row) => rowToSessionMeta(row as Record<string, unknown>))
}

/**
 * 按子会话 id 读出一条子会话（含消息）及其所属主会话 id。
 *
 * 用途：渲染层有些入口只拿得到子会话 id（子会话「沉淀技术文档」、文档来源回查），
 * 子会话在磁盘上是 `agent_child_sessions` 表的独立行，主会话行里没有它的正文。
 * 走 `id` 主键索引，只读这一条子会话的 messages_json；
 * 相比「列出所有主会话再逐个 loadSession」不会把整个库的消息都读一遍。
 */
export function loadChildSession(childSessionId: string): {
  sessionId: string
  childSession: AgentChildSession
} | null {
  const row = getDb().prepare(`
    SELECT *
    FROM ${CHILD_TABLE}
    WHERE id = ?
    LIMIT 1
  `).get(childSessionId) as Record<string, unknown> | undefined
  if (!row) return null
  const [childSession] = childSessionsFromRows([row])
  if (!childSession) return null
  return { sessionId: String(row.session_id || ''), childSession }
}

/**
 * 只读取「回合保存时需要与磁盘对齐」的元信息，不读取 GB 级消息正文。
 *
 * 背景（实测，49MB 会话）：`saveMainSessionPreservingLatestChildren` /
 * `saveChildSessionPreservingLatestSession` 每次保存前都会调用一次 loadSession，
 * 而 loadSession 是 `SELECT *`，会把 messages_json 整列读出来再 JSON.parse：
 * 实测单次约 42ms 读 + 25ms 解析 ≈ 67ms，纯粹为了拿 title/titleLocked/description。
 *
 * 这两处调用都在「模型回合进行中」触发（发送前落盘、回合结束落盘、超时/失败回填），
 * 正是界面最容易卡顿的时刻，因此这里改为只 SELECT 标量列 + 子会话表。
 * 其中子会话表仍是 `SELECT *`（语义需要子会话的 messages），
 * 但主会话的 GB 级正文不再被读取。
 *
 * 返回值语义与 loadSession 的对应字段完全一致，调用方无需改变判断逻辑。
 */
export type SessionSaveOverlay = {
  exists: boolean
  title: string
  description?: string
  titleLocked: boolean
  updatedAt: string
  modelId?: string
  projectId: string
  createdAt: string
  childSessions: AgentChildSession[]
}

export function loadSessionSaveOverlay(id: string): SessionSaveOverlay {
  const database = getDb()
  const sessionRow = database.prepare(`
    SELECT id, project_id, model_id, title, description, title_locked, created_at, updated_at
    FROM ${SESSION_TABLE}
    WHERE id = ?
    LIMIT 1
  `).get(id) as Record<string, unknown> | undefined
  if (!sessionRow) {
    return {
      exists: false,
      title: '',
      titleLocked: false,
      updatedAt: '',
      projectId: '',
      createdAt: '',
      childSessions: [],
    }
  }

  const childRows = database.prepare(`
    SELECT *
    FROM ${CHILD_TABLE}
    WHERE session_id = ?
    ORDER BY position ASC, created_at ASC
  `).all(id) as Record<string, unknown>[]

  return {
    exists: true,
    title: String(sessionRow.title || ''),
    description: typeof sessionRow.description === 'string' && sessionRow.description
      ? sessionRow.description
      : undefined,
    titleLocked: !!sessionRow.title_locked,
    updatedAt: String(sessionRow.updated_at || ''),
    modelId: typeof sessionRow.model_id === 'string' && sessionRow.model_id ? sessionRow.model_id : undefined,
    projectId: String(sessionRow.project_id || ''),
    createdAt: String(sessionRow.created_at || ''),
    childSessions: childSessionsFromRows(childRows),
  }
}

/**
 * 「需求管理」绑定会话时需要的会话元信息（只读标量列，绝不读 messages_json）。
 *
 * 与 `AgentSessionMeta` 的差别只有两点，都是为了「绑定关系要比会话活得久」：
 *  - 带 `archived`：会话归档后仍能判断出「这条绑定现在只读」；
 *  - 带 `exists`：会话被删掉后绑定记录仍在，界面才不会整行消失。
 */
export interface SessionBindingMeta {
  exists: boolean
  projectId: string
  title: string
  updatedAt: string
  messageCount: number
  archived: boolean
}

/** 批量读取绑定用的会话元信息（按 id 全量批量查，调用方一次拿全部）。 */
export function getSessionBindingMetas(ids: string[]): Map<string, SessionBindingMeta> {
  const result = new Map<string, SessionBindingMeta>()
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id))]
  if (!unique.length) return result
  const database = getSharedSessionsDb() ?? getDb()
  /*
   * 按 id 分批查询：SQLite 默认的变量上限是 999，需求绑定的会话数量远小于这个值，
   * 但这里仍按 500 一批，避免将来「批量导入需求」时踩到上限后整条查询报错。
   */
  for (let index = 0; index < unique.length; index += 500) {
    const batch = unique.slice(index, index + 500)
    const placeholders = batch.map(() => '?').join(', ')
    const rows = database.prepare(`
      SELECT id, project_id, title, updated_at, message_count, archived_at
      FROM ${SESSION_TABLE}
      WHERE id IN (${placeholders})
    `).all(...batch) as Record<string, unknown>[]
    for (const row of rows) {
      result.set(String(row.id || ''), {
        exists: true,
        projectId: String(row.project_id || ''),
        title: String(row.title || ''),
        updatedAt: String(row.updated_at || ''),
        messageCount: Number(row.message_count || 0),
        archived: !!row.archived_at,
      })
    }
  }
  return result
}

/**
 * 列出全部主会话的绑定用元信息（含已归档）。
 *
 * 供「绑定会话」候选列表使用：候选要跨项目、并且要把已归档的会话一并列出
 * （用户可能想把某个历史会话挂回需求上，只是挂上去后只读）。
 * 只 SELECT 标量列，不碰 messages_json —— 会话库里单条正文可达几十 MB。
 */
export function listAllSessionBindingMetas(): Array<SessionBindingMeta & { id: string }> {
  const database = getSharedSessionsDb() ?? getDb()
  const rows = database.prepare(`
    SELECT id, project_id, title, updated_at, message_count, archived_at
    FROM ${SESSION_TABLE}
    ORDER BY updated_at DESC
  `).all() as Record<string, unknown>[]
  return rows.map((row) => ({
    id: String(row.id || ''),
    exists: true,
    projectId: String(row.project_id || ''),
    title: String(row.title || ''),
    updatedAt: String(row.updated_at || ''),
    messageCount: Number(row.message_count || 0),
    archived: !!row.archived_at,
  }))
}

export function loadSession(id: string): AgentSession | null {
  /*
   * 优先读共享（只读）库：独立文档窗口引用 agent 会话时拿的就是主实例的记录。
   * `shared` 标记决定下面那句「修正 projectId」能不能写回 —— 共享连接是只读的，
   * 而且那份会话不归文档窗口所有，不该由它去改。
   */
  const shared = getSharedSessionsDb()
  const database = shared ?? getDb()
  const sessionRow = database.prepare(`
    SELECT *
    FROM ${SESSION_TABLE}
    WHERE id = ?
    LIMIT 1
  `).get(id) as Record<string, unknown> | undefined
  if (!sessionRow) return null

  const childRows = database.prepare(`
    SELECT *
    FROM ${CHILD_TABLE}
    WHERE session_id = ?
    ORDER BY position ASC, created_at ASC
  `).all(id) as Record<string, unknown>[]

  const session = sessionFromRows(sessionRow, childRows)
  /*
   * 共享库里的记录属于主实例：这个函数原本会顺手把「空 projectId」补成默认项目
   * 再写回库，那是 Ai-agent 侧的修复逻辑。文档窗口没有这个职责，而且：
   *  - 只读连接上写会直接抛错；
   *  - 主实例还没有项目时 ensureDefaultProjectForSessions 自己会抛，
   *    引用一段历史不该因为这种无关状态失败。
   * 因此共享路径原样返回。
   */
  if (shared) return session
  const resolvedProjectId = migrateSessionProjectId(session.projectId)
  if (resolvedProjectId !== session.projectId) {
    session.projectId = resolvedProjectId
    saveSession(session)
  }
  return session
}

export function saveSession(session: AgentSession) {
  const database = getDb()
  // 压缩走增量缓存：未变化的消息不再重复「截断 + 脱敏 + 序列化」。
  const compactedMessages = buildCompactedMessages(session.messages)
  const normalized: AgentSession = {
    ...session,
    messages: compactedMessages,
    childSessions: normalizeChildSessions(session.childSessions),
  }
  database.exec('BEGIN')
  try {
    upsertSessionRow(normalized)
    upsertChildSessionRows(normalized.id, normalized.childSessions)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

function archivedSessionMeta(sessionRow: Record<string, unknown>, childRow?: Record<string, unknown>): AgentArchivedSessionMeta | null {
  if (!childRow) {
    if (!sessionRow.archived_at) return null
    return rowToArchivedSessionMeta(sessionRow, 'main')
  }
  if (!childRow.archived_at) return null
  return rowToArchivedSessionMeta({
    ...childRow,
    project_id: sessionRow.project_id,
    parent_session_id: sessionRow.id,
    parent_title: sessionRow.title,
  }, 'child')
}

function normalizeArchivedSessionPage(value: unknown) {
  const page = Number(value)
  return Number.isFinite(page) && page > 0 ? Math.floor(page) : 1
}

function normalizeArchivedSessionPageSize(value: unknown) {
  const pageSize = Number(value)
  if (!Number.isFinite(pageSize) || pageSize <= 0) return 10
  return Math.min(Math.floor(pageSize), 100)
}

/** 归档会话搜索关键字：去空白，过长关键字直接截断，避免拼出病态 LIKE。 */
function normalizeArchivedSearchKeyword(value: unknown) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, 120)
}

/** LIKE 参数：转义 % / _ / \，配合 ESCAPE '\' 使用。 */
function toLikePattern(keyword: string) {
  return `%${keyword.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
}

export function listArchivedSessions(
  projectId: string,
  page = 1,
  pageSize = 10,
  keyword = '',
): AgentArchivedSessionPage {
  const database = getDb()
  const normalizedPageSize = normalizeArchivedSessionPageSize(pageSize)
  const searchKeyword = normalizeArchivedSearchKeyword(keyword)
  if (searchKeyword) {
    return searchArchivedSessions(projectId, page, normalizedPageSize, searchKeyword)
  }
  const countRow = database.prepare(`
    SELECT COUNT(*) AS total
    FROM ${SESSION_TABLE} s
    WHERE s.project_id = ?
      AND (
        s.archived_at IS NOT NULL
        OR EXISTS (
          SELECT 1
          FROM ${CHILD_TABLE} c
          WHERE c.session_id = s.id AND c.archived_at IS NOT NULL
        )
      )
  `).get(projectId) as Record<string, unknown> | undefined
  const total = Number(countRow?.total || 0)
  const pageCount = Math.max(1, Math.ceil(total / normalizedPageSize))
  const normalizedPage = Math.min(normalizeArchivedSessionPage(page), pageCount)
  const offset = (normalizedPage - 1) * normalizedPageSize

  const totalItemsRow = database.prepare(`
    SELECT
      (SELECT COUNT(*) FROM ${SESSION_TABLE} WHERE project_id = ? AND archived_at IS NOT NULL)
      +
      (SELECT COUNT(*)
       FROM ${CHILD_TABLE} c
       INNER JOIN ${SESSION_TABLE} s ON s.id = c.session_id
       WHERE s.project_id = ? AND c.archived_at IS NOT NULL) AS total_items
  `).get(projectId, projectId) as Record<string, unknown> | undefined
  const totalItems = Number(totalItemsRow?.total_items || 0)

  const groupRows = database.prepare(`
    WITH archived_entries AS (
      SELECT id AS session_id, archived_at
      FROM ${SESSION_TABLE}
      WHERE project_id = ? AND archived_at IS NOT NULL
      UNION ALL
      SELECT c.session_id, c.archived_at
      FROM ${CHILD_TABLE} c
      INNER JOIN ${SESSION_TABLE} s ON s.id = c.session_id
      WHERE s.project_id = ? AND c.archived_at IS NOT NULL
    )
    SELECT session_id, MIN(archived_at) AS group_archived_at
    FROM archived_entries
    GROUP BY session_id
    ORDER BY group_archived_at DESC, session_id ASC
    LIMIT ? OFFSET ?
  `).all(projectId, projectId, normalizedPageSize, offset) as Record<string, unknown>[]
  const sessionIds = groupRows.map((row) => String(row.session_id || '')).filter(Boolean)
  if (!sessionIds.length) {
    return { items: [], total, totalItems, page: normalizedPage, pageSize: normalizedPageSize }
  }

  return {
    items: loadArchivedSessionItems(database, sessionIds),
    total,
    totalItems,
    page: normalizedPage,
    pageSize: normalizedPageSize,
  }
}

/** 按主会话 id 批量取归档条目（主会话 + 其归档子会话），供列表与搜索共用。 */
function loadArchivedSessionItems(
  database: ReturnType<typeof getDb>,
  sessionIds: string[],
): AgentArchivedSessionMeta[] {
  if (!sessionIds.length) return []
  const placeholders = sessionIds.map(() => '?').join(', ')
  const sessions = database.prepare(`
    SELECT id, project_id, model_id, title, description, created_at, updated_at, archived_at, message_count
    FROM ${SESSION_TABLE}
    WHERE id IN (${placeholders}) AND archived_at IS NOT NULL
  `).all(...sessionIds) as Record<string, unknown>[]

  const childRows = database.prepare(`
    SELECT c.*, s.project_id, s.title AS parent_title, s.id AS parent_session_id,
           s.updated_at AS parent_updated_at
    FROM ${CHILD_TABLE} c
    INNER JOIN ${SESSION_TABLE} s ON s.id = c.session_id
    WHERE s.id IN (${placeholders}) AND c.archived_at IS NOT NULL
  `).all(...sessionIds) as Record<string, unknown>[]

  return [
    ...sessions.map((row) => archivedSessionMeta(row)),
    ...childRows.map((row) => archivedSessionMeta({
      id: row.parent_session_id,
      project_id: row.project_id,
      title: row.parent_title,
    }, row)),
  ].filter((item): item is AgentArchivedSessionMeta => item !== null)
    .sort((a, b) => b.archivedAt.localeCompare(a.archivedAt))
}

/**
 * 归档会话搜索：标题 / 描述 / 消息正文（主会话与子会话都参与），
 * 命中粒度是「主会话分组」——只要分组里有任意一条命中就整组返回，
 * 与列表页的分组渲染保持一致，避免搜索结果里出现只剩子会话的孤立分组。
 *
 * 关键字扫描只做一次（结果在内存里分页），避免 count + page 两次全表 LIKE 扫描。
 */
function searchArchivedSessions(
  projectId: string,
  page: number,
  pageSize: number,
  keyword: string,
): AgentArchivedSessionPage {
  const database = getDb()
  const pattern = toLikePattern(keyword)
  const groupRows = database.prepare(`
    WITH hits AS (
      SELECT s.id AS session_id, s.archived_at AS hit_archived_at
      FROM ${SESSION_TABLE} s
      WHERE s.project_id = ?
        AND s.archived_at IS NOT NULL
        AND (
          s.title LIKE ? ESCAPE '\\'
          OR s.description LIKE ? ESCAPE '\\'
          OR s.messages_json LIKE ? ESCAPE '\\'
        )
      UNION ALL
      SELECT c.session_id, c.archived_at
      FROM ${CHILD_TABLE} c
      INNER JOIN ${SESSION_TABLE} s ON s.id = c.session_id
      WHERE s.project_id = ?
        AND c.archived_at IS NOT NULL
        AND (
          c.title LIKE ? ESCAPE '\\'
          OR c.messages_json LIKE ? ESCAPE '\\'
        )
    )
    SELECT session_id, MAX(hit_archived_at) AS group_archived_at, COUNT(*) AS hit_count
    FROM hits
    GROUP BY session_id
    ORDER BY group_archived_at DESC, session_id ASC
  `).all(
    projectId, pattern, pattern, pattern,
    projectId, pattern, pattern,
  ) as Record<string, unknown>[]

  const total = groupRows.length
  const totalItems = groupRows.reduce((sum, row) => sum + Number(row.hit_count || 0), 0)
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const normalizedPage = Math.min(normalizeArchivedSessionPage(page), pageCount)
  const offset = (normalizedPage - 1) * pageSize
  const sessionIds = groupRows
    .slice(offset, offset + pageSize)
    .map((row) => String(row.session_id || ''))
    .filter(Boolean)

  return {
    items: loadArchivedSessionItems(database, sessionIds),
    total,
    totalItems,
    page: normalizedPage,
    pageSize,
  }
}

export function getArchivedSessionDetail(id: string): AgentArchivedSessionDetail | null {
  const database = getDb()
  const sessionRow = database.prepare(`
    SELECT id, project_id, model_id, title, description, created_at, updated_at, archived_at, messages_json, message_count
    FROM ${SESSION_TABLE}
    WHERE id = ?
    LIMIT 1
  `).get(id) as Record<string, unknown> | undefined
  if (sessionRow?.archived_at) {
    const meta = archivedSessionMeta(sessionRow)
    return meta ? { meta, messages: parseMessagesFromRow(String(sessionRow.messages_json || '[]')) } : null
  }

  const childRow = database.prepare(`
    SELECT c.*, s.project_id, s.title AS parent_title, s.id AS parent_session_id,
           s.updated_at AS parent_updated_at
    FROM ${CHILD_TABLE} c
    INNER JOIN ${SESSION_TABLE} s ON s.id = c.session_id
    WHERE c.id = ?
    LIMIT 1
  `).get(id) as Record<string, unknown> | undefined
  if (!childRow?.archived_at) return null
  const meta = archivedSessionMeta({
    id: childRow.parent_session_id,
    project_id: childRow.project_id,
    title: childRow.parent_title,
  }, childRow)
  return meta ? { meta, messages: parseMessagesFromRow(String(childRow.messages_json || '[]')) } : null
}

export function archiveSession(id: string): AgentArchivedSessionMeta | null {
  const database = getDb()
  const sessionRow = database.prepare(`
    SELECT id, project_id, model_id, title, description, created_at, updated_at, archived_at, message_count
    FROM ${SESSION_TABLE}
    WHERE id = ?
    LIMIT 1
  `).get(id) as Record<string, unknown> | undefined
  if (!sessionRow) return null

  const archivedAt = now()
  database.exec('BEGIN')
  try {
    database.prepare(`
      UPDATE ${SESSION_TABLE}
      SET archived_at = ?
      WHERE id = ?
    `).run(archivedAt, id)
    // 保留已经单独归档的子会话时间；未归档子会话随主会话一起归档。
    database.prepare(`
      UPDATE ${CHILD_TABLE}
      SET archived_at = ?
      WHERE session_id = ? AND archived_at IS NULL
    `).run(archivedAt, id)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }

  return rowToArchivedSessionMeta({ ...sessionRow, archived_at: archivedAt }, 'main')
}

export function restoreArchivedSession(id: string): AgentArchivedSessionMeta | null {
  const database = getDb()
  const sessionRow = database.prepare(`
    SELECT id, project_id, model_id, title, description, created_at, updated_at, archived_at, message_count
    FROM ${SESSION_TABLE}
    WHERE id = ? AND archived_at IS NOT NULL
    LIMIT 1
  `).get(id) as Record<string, unknown> | undefined
  if (sessionRow) {
    database.prepare(`
      UPDATE ${SESSION_TABLE}
      SET archived_at = NULL
      WHERE id = ?
    `).run(id)
    return rowToArchivedSessionMeta({ ...sessionRow, archived_at: null }, 'main')
  }

  const childRow = database.prepare(`
    SELECT c.*, s.project_id, s.title AS parent_title, s.id AS parent_session_id,
           s.updated_at AS parent_updated_at
    FROM ${CHILD_TABLE} c
    INNER JOIN ${SESSION_TABLE} s ON s.id = c.session_id
    WHERE c.id = ? AND c.archived_at IS NOT NULL
    LIMIT 1
  `).get(id) as Record<string, unknown> | undefined
  if (!childRow) return null

  const updatedAt = now()
  database.exec('BEGIN')
  try {
    database.prepare(`
      UPDATE ${CHILD_TABLE}
      SET archived_at = NULL
      WHERE id = ? AND archived_at IS NOT NULL
    `).run(id)
    database.prepare(`
      UPDATE ${SESSION_TABLE}
      SET updated_at = ?
      WHERE id = ?
    `).run(updatedAt, childRow.parent_session_id)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }

  return rowToArchivedSessionMeta({
    ...childRow,
    archived_at: null,
    parent_updated_at: updatedAt,
  }, 'child')
}

export function archiveChildSession(sessionId: string, childSessionId: string): AgentArchivedSessionMeta | null {
  const database = getDb()
  const childRow = database.prepare(`
    SELECT c.*, s.project_id, s.title AS parent_title, s.id AS parent_session_id
    FROM ${CHILD_TABLE} c
    INNER JOIN ${SESSION_TABLE} s ON s.id = c.session_id
    WHERE c.id = ? AND c.session_id = ?
    LIMIT 1
  `).get(childSessionId, sessionId) as Record<string, unknown> | undefined
  if (!childRow) return null

  const archivedAt = now()
  database.exec('BEGIN')
  try {
    database.prepare(`
      UPDATE ${CHILD_TABLE}
      SET archived_at = ?
      WHERE id = ? AND session_id = ?
    `).run(archivedAt, childSessionId, sessionId)
    database.prepare(`
      UPDATE ${SESSION_TABLE}
      SET updated_at = ?
      WHERE id = ?
    `).run(archivedAt, sessionId)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }

  return rowToArchivedSessionMeta({
    ...childRow,
    archived_at: archivedAt,
    parent_updated_at: archivedAt,
  }, 'child')
}

export function deleteSession(id: string) {
  const session = loadSession(id)
  const threadIds = [id, ...(session?.childSessions?.map((childSession) => childSession.id) ?? [])]
  // 先清空事件写入缓冲，确保 DELETE 之后不会再有缓冲事件写回。
  runtimeEventWriter.flushSync()
  const database = getDb()
  database.exec('BEGIN')
  try {
    deleteEventsByThreadIds(database, threadIds)
    database.prepare(`DELETE FROM ${SESSION_TABLE} WHERE id = ?`).run(id)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

export function renameSession(id: string, title: string, description?: string): AgentSession | null {
  const session = loadSession(id)
  if (!session) return null
  session.title = title.trim()
  if (description !== undefined) {
    session.description = description.trim() || undefined
  }
  session.titleLocked = true
  session.updatedAt = now()
  saveSession(session)
  return session
}

export function moveSessionToProject(id: string, targetProjectId: string): AgentSession | null {
  const session = loadSession(id)
  if (!session) return null
  if (!getProject(targetProjectId)) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
  session.projectId = targetProjectId
  session.updatedAt = now()
  saveSession(session)
  return session
}

export function setSessionModel(id: string, modelId: string): AgentSession | null {
  const session = loadSession(id)
  if (!session) return null
  session.modelId = modelId
  saveSession(session)
  return session
}

export function createChildSession(sessionId: string, title: string): AgentChildSession {
  const session = loadSession(sessionId)
  if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
  const timestamp = now()
  const childSession: AgentChildSession = {
    id: crypto.randomUUID(),
    title: title.trim() || deriveSessionTitle(session.messages, title),
    modelId: session.modelId,
    createdAt: timestamp,
    updatedAt: timestamp,
    messages: [],
  }
  session.childSessions = [...(session.childSessions ?? []), childSession]
  session.updatedAt = timestamp
  saveSession(session)
  return childSession
}

export function renameChildSession(sessionId: string, childSessionId: string, title: string): AgentChildSession {
  const trimmed = title.trim()
  if (!trimmed) throw new Error(AgentErrors.SESSION_TITLE_EMPTY)
  const session = loadSession(sessionId)
  if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
  const childSession = session.childSessions?.find((item) => item.id === childSessionId)
  if (!childSession) throw new Error(AgentErrors.SESSION_NOT_FOUND)
  childSession.title = trimmed
  childSession.updatedAt = now()
  session.updatedAt = childSession.updatedAt
  saveSession(session)
  return childSession
}

export function deleteChildSession(sessionId: string, childSessionId: string) {
  const session = loadSession(sessionId)
  if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
  const childSessions = session.childSessions ?? []
  if (!childSessions.some((item) => item.id === childSessionId)) {
    throw new Error(AgentErrors.SESSION_NOT_FOUND)
  }
  session.childSessions = childSessions.filter((item) => item.id !== childSessionId)
  session.updatedAt = now()
  // 先清空事件写入缓冲，确保 DELETE 之后不会再有缓冲事件写回。
  runtimeEventWriter.flushSync()
  const database = getDb()
  database.exec('BEGIN')
  try {
    deleteEventsByThreadIds(database, [childSessionId])
    database.prepare(`DELETE FROM ${CHILD_TABLE} WHERE id = ?`).run(childSessionId)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
  saveSession(session)
}

export function appendRuntimeEvent(
  threadId: string,
  draft: Omit<RuntimeEvent, 'seq' | 'timestamp'> & { timestamp?: string },
): RuntimeEvent {
  const event: RuntimeEvent = {
    ...draft,
    seq: getNextEventSeq(threadId),
    timestamp: draft.timestamp ?? now(),
  }
  // 落盘进批量写入器（内存缓冲 + 定时/定量 flush），不再同步阻塞主线程。
  runtimeEventWriter.push(event)
  return event
}

export function loadRuntimeEventsSince(threadId: string, sinceSeq: number): RuntimeEvent[] {
  runtimeEventWriter.flushSync()
  const database = getDb()
  return (database.prepare(`
    SELECT raw_json
    FROM ${EVENT_TABLE}
    WHERE thread_id = ? AND seq > ?
    ORDER BY seq ASC
  `).all(threadId, sinceSeq) as Array<Record<string, unknown>>)
    .map((row) => {
      try {
        return JSON.parse(String(row.raw_json || '{}')) as RuntimeEvent
      } catch {
        return null
      }
    })
    .filter((event): event is RuntimeEvent => event !== null)
}

export function highestRuntimeSeq(threadId: string): number {
  runtimeEventWriter.flushSync()
  return ensureSeqLoaded(threadId)
}

export function resetRuntimeSeqCache(threadId: string, highestSeq: number) {
  seqByThread.set(threadId, highestSeq)
}

/** 强制把缓冲中的运行时事件全部落盘（进程退出前、或需要完全持久化时调用）。 */
export function flushRuntimeEventWriter() {
  runtimeEventWriter.flushSync()
}

/** 会话日志库（sessions.sqlite，含 WAL / SHM）当前占用的磁盘字节数。 */
export function readSessionLogStorageBytes(): number {
  return readSqliteFileFamilyBytes(getSqlDbPath(DB_FILENAME))
}

/**
 * 快速统计日志规模与「会被保留的会话数据」规模，用于「清除缓存」的规模提示。
 *
 * 注意：绝不能用 `COUNT(*)` 统计运行时日志表——该表可达 20G / 2000 万行级，
 * 全表扫描需要分钟级（实测 21G 库跑 25s 仍未返回、3 分钟才出结果），
 * 会让「清除缓存」看起来像卡死。这里改为：
 *  - 小表（会话 / 子会话 / 归档计数）行数很少，直接 COUNT，结果是精确值；
 *  - 运行时日志表用 `MAX(rowid)`：B-Tree 最右页查找，O(log n)，实测 3ms 返回。
 *    日志只追加不修改，但删除会话会按线程删除日志，所以该值是**上界**（可能偏大），
 *    界面上以「约 N 条」展示。
 */
export function readSessionStorageSummary(): {
  events: number
  sessions: number
  childSessions: number
  archivedSessions: number
  archivedChildSessions: number
} {
  const row = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM ${SESSION_TABLE}) AS sessions,
      (SELECT COUNT(*) FROM ${CHILD_TABLE}) AS childSessions,
      (SELECT COUNT(*) FROM ${SESSION_TABLE} WHERE archived_at IS NOT NULL) AS archivedSessions,
      (SELECT COUNT(*) FROM ${CHILD_TABLE} WHERE archived_at IS NOT NULL) AS archivedChildSessions,
      (SELECT MAX(rowid) FROM ${EVENT_TABLE}) AS eventUpperBound
  `).get() as Record<string, unknown> | undefined

  return {
    events: Number(row?.eventUpperBound || 0),
    sessions: Number(row?.sessions || 0),
    childSessions: Number(row?.childSessions || 0),
    archivedSessions: Number(row?.archivedSessions || 0),
    archivedChildSessions: Number(row?.archivedChildSessions || 0),
  }
}

/**
 * 「清除缓存」保留在库里的数据表：会话记录与子会话记录。
 *
 * 这两张表承载会话内容本身（含 archived_at 非空的归档记录），属于用户数据，
 * 清理日志时必须原样保留。
 */
const KEPT_TABLES = [SESSION_TABLE, CHILD_TABLE] as const

/** 读出保留表及其索引的建表语句（清理时用它在新库里重建同等结构）。 */
function readKeptTableSchema(): Array<{ type: string; name: string; sql: string }> {
  return db.prepare(`
    SELECT type, name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND tbl_name IN (?, ?)
  `).all(...KEPT_TABLES) as Array<{ type: string; name: string; sql: string }>
}

/** 统计保留表行数，用于校验「重建后数据没少」。 */
function readKeptTableCounts(database: DatabaseSync): { sessions: number; childSessions: number } {
  const row = database.prepare(`
    SELECT
      (SELECT COUNT(*) FROM ${SESSION_TABLE}) AS sessions,
      (SELECT COUNT(*) FROM ${CHILD_TABLE}) AS childSessions
  `).get() as Record<string, unknown> | undefined
  return {
    sessions: Number(row?.sessions || 0),
    childSessions: Number(row?.childSessions || 0),
  }
}

/**
 * 保留数据的结构指纹（行数以外的第二重校验）。
 *
 * 行数只能证明「条数没变」，证明不了「哪一条变了」，所以再对每一行的关键字段做聚合。
 * 只取长度与计数类字段（id / 时间戳 / 标题 / 描述 / 归档时间 / 消息条数 / 子会话位置），
 * 因此**不读取** GB 级的 messages_json 正文：实测这段查询 249 会话 + 244 子会话仅 0.2 秒，
 * 而一旦把 LENGTH(messages_json) 也算进去，就要把 1.85GB 正文全读一遍，单次约 1.5 秒
 * （前后各一次即 +3 秒），与本模块「快」的目标冲突。
 *
 * 它证明什么：任何一行被增、删、改名、改归档状态、改消息条数，都会让聚合值变化。
 * 它不证明什么：messages_json 正文的逐字节相等——那一层由「整表 INSERT..SELECT 的原子性」
 * 与 quick_check 保证（复制过程要么整行成功、要么报错回滚，不会静默写半行）。
 */
function readKeptTableDigest(database: DatabaseSync): { sessions: string; childSessions: string } {
  const row = database.prepare(`
    SELECT
      (SELECT COALESCE(SUM(LENGTH(id) + LENGTH(created_at) + LENGTH(updated_at) + LENGTH(title)
                           + COALESCE(LENGTH(archived_at), 0) + COALESCE(LENGTH(description), 0)
                           + message_count + title_locked), 0)
       FROM ${SESSION_TABLE}) AS sessions,
      (SELECT COALESCE(SUM(LENGTH(id) + LENGTH(session_id) + LENGTH(created_at) + LENGTH(updated_at)
                           + LENGTH(title) + COALESCE(LENGTH(archived_at), 0)
                           + message_count + position), 0)
       FROM ${CHILD_TABLE}) AS childSessions
  `).get() as Record<string, unknown> | undefined
  return {
    sessions: String(row?.sessions ?? '0'),
    childSessions: String(row?.childSessions ?? '0'),
  }
}

/**
 * 校验重建出来的新库：行数、内容摘要、库完整性三者都要通过。
 *
 * 任一不通过都返回 false，调用方会回滚到旧库——宁可「清理没成功」，
 * 也不能让会话记录与归档记录出现静默损坏。
 */
function verifyRebuiltDatabase(freshPath: string, expected: KeptTableSnapshot): boolean {
  const check = new DatabaseSync(freshPath)
  try {
    if (
      expected.counts.sessions !== readKeptTableCounts(check).sessions
      || expected.counts.childSessions !== readKeptTableCounts(check).childSessions
    ) {
      console.warn('[session-db] rebuilt database row count mismatch:', expected.counts, readKeptTableCounts(check))
      return false
    }

    const actualDigest = readKeptTableDigest(check)
    if (
      expected.digest.sessions !== actualDigest.sessions
      || expected.digest.childSessions !== actualDigest.childSessions
    ) {
      console.warn('[session-db] rebuilt database content digest mismatch:', expected.digest, actualDigest)
      return false
    }

    const integrity = check.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined
    if (String(integrity?.quick_check ?? '') !== 'ok') {
      console.warn('[session-db] rebuilt database integrity check failed:', integrity)
      return false
    }
    return true
  } finally {
    check.close()
  }
}

/** 保留数据的完整性快照：换库前后各取一份，用于比对「会话与归档有没有被动过」。 */
type KeptTableSnapshot = {
  counts: { sessions: number; childSessions: number }
  digest: { sessions: string; childSessions: string }
}

function readKeptTableSnapshot(database: DatabaseSync): KeptTableSnapshot {
  return {
    counts: readKeptTableCounts(database),
    digest: readKeptTableDigest(database),
  }
}

function quoteSqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/**
 * 把「保留表」复制到一个全新的库文件里，供清理时替换旧库使用。
 *
 * 实测（库:保留数据 ≈ 1:0.13）搬运成本约 3.5ms/MB（801MB 保留数据约 2.8s），
 * 且只需一次 SQL——整表 `INSERT INTO fresh.x SELECT * FROM main.x`，
 * 不在 JS 层逐行搬运，避免主进程被长时间占满。
 *
 * 只负责「搬」，「校验」与「换库」由调用方在关闭连接后统一处理，
 * 这样校验基准（旧库内容）与替换后的最终状态之间没有可写窗口。
 *
 * 失败（磁盘空间不足等）时返回 false，由调用方退化为原地清理。
 */
function buildCompactedDatabase(
  freshPath: string,
  schema: Array<{ type: string; name: string; sql: string }>,
): boolean {
  try {
    const fresh = new DatabaseSync(freshPath)
    try {
      // page_size 必须在建表前设置：8192B 页让 1.78GB 保留数据的重建从 6~9s 降到 4~5s。
      fresh.exec(`PRAGMA page_size = ${SQLITE_REBUILD_PAGE_SIZE}`)
      fresh.exec('PRAGMA journal_mode = DELETE')
      applyRebuildWritePragmas(fresh)
      fresh.exec('PRAGMA foreign_keys = OFF')
      for (const row of schema) fresh.exec(row.sql)
    } finally {
      fresh.close()
    }

    // 主连接只临时降级 durability：写入的是 ATTACH 进来的新库文件，
    // 而新库即便写坏也会被整体丢弃、退化为原地清理，所以跳过 fsync 是安全的。
    // 重建结束（成功或失败）都必须恢复原设置，绝不能把 synchronous=OFF 留给后续正常会话写入。
    const previousPragmas = readDurabilityPragmas(db)
    try {
      applyRebuildWritePragmas(db)
      db.exec(`ATTACH DATABASE ${quoteSqlLiteral(freshPath)} AS fresh`)
      try {
        db.exec('BEGIN')
        for (const table of KEPT_TABLES) {
          db.exec(`INSERT INTO fresh.${table} SELECT * FROM main.${table}`)
        }
        db.exec('COMMIT')
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // 事务可能已自动回滚：忽略。
        }
        throw error
      } finally {
        db.exec('DETACH DATABASE fresh')
      }
    } finally {
      restoreDurabilityPragmas(db, previousPragmas)
    }
    return true
  } catch (error) {
    console.warn('[session-db] failed to build compacted database:', error)
    return false
  }
}

/** 删除失败时留下的半成品新库（只删我们自己的临时名，绝不碰原库）。 */
function discardRebuildArtifacts(freshPath: string): void {
  discardSqliteRebuildArtifacts(freshPath)
}

/**
 * 清空运行时日志（agent_session_events），保留会话记录与归档记录。
 *
 * 语义边界（重要）：只删「运行日志」这一张表的内容。
 * 会话记录（agent_sessions）与子会话记录（agent_child_sessions，其中 archived_at 非空
 * 即归档记录）自始至终不参与清理——换库时被整表搬运，并且换库前后各取一次
 * 「行数 + 内容摘要 + quick_check」快照比对，任何不一致都会回滚到旧库。
 *
 * 为什么不是简单的 `DELETE FROM agent_session_events`：
 *  - 该表可达 20G / 2000 万行，`DELETE` 实测需要 4 分钟以上，界面会一直转圈；
 *  - 即便删完，库文件也不会变小（freelist 只复用、不归还磁盘），20G 占用依旧。
 *
 * 因此采用「保留表搬新库 + 换文件」，全程可回滚：
 *  1. 关掉事件写入缓冲并暂停后台落盘，保证清空后不会被旧数据写回；
 *  2. 新建一个只含会话 / 子会话表的空库（8192B 页），用一次 `INSERT..SELECT` 把保留数据
 *     整表搬过去；此时旧库仍是权威副本，随时可以放弃这次清理；
 *  3. 关闭旧库连接（关闭前用硬链接把 WAL 内容保留到备份侧，避免 490MB WAL 回写白等 50 秒，
 *     同时保证回滚时最近的写入不丢）；
 *  4. 校验新库（行数 / 内容摘要 / quick_check）→ 新库就位 → 再校验一次落位结果；
 *  5. 全部通过后才把旧库文件交给后台删除，20G 占用立即从原路径消失；
 *     任何一步失败都原地回滚，磁盘上仍是原来那个库，会话与归档一条不少。
 *
 * 重建路径不可用时（跨卷 rename 失败、校验不通过、磁盘空间不足等）退化为
 * 「原地清空 + VACUUM 收缩」：只 DELETE 日志表的内容，保留表完全不碰。
 */
export function clearSessionRuntimeLogs(): {
  events: number
  sessions: number
  childSessions: number
  archivedSessions: number
  archivedChildSessions: number
  reclaimedBytes: number
  compacted: boolean
} {
  // 先清空事件写入缓冲，并暂停后台 flush：确保 DELETE / 换库之后不会再有缓冲事件写回。
  runtimeEventWriter.flushSync()
  runtimeEventWriter.pauseForClear()
  const dbPath = getSqlDbPath(DB_FILENAME)
  const bytesBefore = readSqliteFileFamilyBytes(dbPath)

  let keptBefore: KeptTableSnapshot | null = null
  let removedEvents = 0
  try {
    removedEvents = readSessionStorageSummary().events
    // 换库前的完整性基准：换库后要证明这两张表一个字节都没变。
    keptBefore = readKeptTableSnapshot(db)
  } catch (error) {
    console.warn('[session-db] failed to snapshot kept tables before clearing:', error)
  }

  const keptSchema = readKeptTableSchema()
  const freshPath = nextSqliteRebuildPath(dbPath)
  let compacted = false
  try {
    if (
      keptBefore
      && keptSchema.length
      && buildCompactedDatabase(freshPath, keptSchema)
    ) {
      compacted = swapInCompactedDatabase(dbPath, freshPath, keptBefore)
    }
  } finally {
    if (!compacted) discardRebuildArtifacts(freshPath)
  }

  // 无论走哪条路径，都要以「日志表为空、schema 完整」的状态重新打开库。
  db = openSessionDb()
  seqByThread.clear()
  if (!compacted) {
    // 退化路径：只清日志表内容，保留表一条不动。
    // DELETE 在 WAL 下是顺序写（实测 1.19GB / 60 万行 447ms），随后 DROP + 重建日志表
    // 并把文件收缩回真实大小（实测 842ms、1189MB → 4.2MB）。
    try {
      db.exec(`DELETE FROM ${EVENT_TABLE}`)
    } catch (error) {
      console.warn('[session-db] failed to clear runtime log rows:', error)
    }
    try {
      db.exec(`DROP TABLE IF EXISTS ${EVENT_TABLE}`)
      db.exec(SCHEMA_SQL)
    } catch (error) {
      console.warn('[session-db] failed to drop runtime log table:', error)
    }
    compactSqliteFileInPlace(db)
  }

  runtimeEventWriter.resumeAfterClear()

  // 清理之后回读一遍保留表：这里返回的是「清理完成后磁盘上真实的会话 / 子会话 / 归档数量」，
  // 直接给界面展示。它们同时也是这次操作的凭证——若与清理前基准不符，说明会话数据被动过，
  // 属于必须立刻暴露的严重问题（正常路径下重建校验已拦下，这里是最后一道自检）。
  const keptAfter = readKeptTableSnapshotSafely()
  if (keptBefore && keptAfter && !isSameKeptTables(keptBefore, keptAfter)) {
    console.error(
      '[session-db] kept tables changed while clearing runtime logs:',
      keptBefore,
      keptAfter,
    )
  }

  const archived = readArchivedKeptCounts()
  const bytesAfter = readSqliteFileFamilyBytes(dbPath)
  return {
    events: removedEvents,
    sessions: keptAfter?.counts.sessions ?? 0,
    childSessions: keptAfter?.counts.childSessions ?? 0,
    archivedSessions: archived.archivedSessions,
    archivedChildSessions: archived.archivedChildSessions,
    reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
    compacted,
  }
}

/** 读取保留表快照；库不可用时不抛错（清理结果已生效，不能因此让接口失败）。 */
function readKeptTableSnapshotSafely(): KeptTableSnapshot | null {
  try {
    return readKeptTableSnapshot(db)
  } catch (error) {
    console.warn('[session-db] failed to snapshot kept tables after clearing:', error)
    return null
  }
}

function isSameKeptTables(a: KeptTableSnapshot, b: KeptTableSnapshot): boolean {
  return a.counts.sessions === b.counts.sessions
    && a.counts.childSessions === b.counts.childSessions
    && a.digest.sessions === b.digest.sessions
    && a.digest.childSessions === b.digest.childSessions
}

/** 统计归档记录（archived_at 非空）数量：清理不会改动它们，这里只用于展示。 */
function readArchivedKeptCounts(): { archivedSessions: number; archivedChildSessions: number } {
  try {
    const row = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM ${SESSION_TABLE} WHERE archived_at IS NOT NULL) AS archivedSessions,
        (SELECT COUNT(*) FROM ${CHILD_TABLE} WHERE archived_at IS NOT NULL) AS archivedChildSessions
    `).get() as Record<string, unknown> | undefined
    return {
      archivedSessions: Number(row?.archivedSessions || 0),
      archivedChildSessions: Number(row?.archivedChildSessions || 0),
    }
  } catch (error) {
    console.warn('[session-db] failed to count archived sessions:', error)
    return { archivedSessions: 0, archivedChildSessions: 0 }
  }
}

/**
 * 用新库替换旧库文件，并在「旧库还完整存在」的前提下校验落位结果。
 *
 * 顺序刻意如此：先把旧库整体改名备份（不删除）→ 新库就位 → 再校验正式路径上的库 →
 * 校验通过才把备份交给后台删除。这样最后一步校验针对的就是「应用接下来真正要用的那份文件」，
 * 而不是先校验临时文件、再在无保护的情况下搬运（后者一旦搬运出错就两头落空）。
 *
 * 关闭旧库连接之前，先用硬链接把 WAL 内容保留到备份侧再删除原 WAL/SHM：
 *  - 不这么做，db.close() 会把 490MB 的 WAL 回写进 22G 主库，实测白耗 50 秒；
 *  - 硬链接成本近乎为零，却让「回滚」也带上最近写入，不会退回到旧的 checkpoint 状态。
 */
function swapInCompactedDatabase(
  dbPath: string,
  freshPath: string,
  keptBefore: KeptTableSnapshot,
): boolean {
  const stashPath = nextSqliteRemovalPath(dbPath)

  // 新库必须真实存在才谈得上替换：否则下面 rename 会「零文件成功」，
  // 把正式路径留空（SQLite 随后会建出空库），等于丢掉全部会话记录。
  // 这一步放在关闭连接之前，失败时旧库连动都没动过。
  if (!fs.existsSync(freshPath)) {
    console.warn('[session-db] rebuilt database file missing, keeping original:', freshPath)
    return false
  }

  try {
    // 关闭连接前先让原路径的 WAL 消失（内容以硬链接保留在备份侧），否则 db.close()
    // 会把 WAL 回写进 22G 主库——实测白耗 50 秒，而这份 WAL 马上要随旧库一起被替换。
    stashSqliteWalForRollback(dbPath, stashPath)
    db.close()
  } catch (error) {
    console.warn('[session-db] failed to close database before swapping:', error)
  }

  // 备份旧库（只改名）→ 新库就位。任一步失败都立即回滚，返回 false 走原地清理。
  if (!stashSqliteDatabaseFamily(dbPath, stashPath)) {
    console.warn('[session-db] failed to stash original database, rolling back')
    restoreSqliteDatabaseFamily(stashPath, dbPath)
    return false
  }
  if (!promoteSqliteDatabaseFamily(freshPath, dbPath) && !copySqliteDatabaseFamily(freshPath, dbPath)) {
    console.warn('[session-db] failed to move rebuilt database into place, rolling back')
    restoreSqliteDatabaseFamily(stashPath, dbPath)
    return false
  }

  // 校验正式路径上的新库：行数 / 内容摘要 / quick_check 任一不符即回滚。
  if (!verifyRebuiltDatabase(dbPath, keptBefore)) {
    console.warn('[session-db] rebuilt database failed verification, rolling back to original')
    restoreSqliteDatabaseFamily(stashPath, dbPath)
    return false
  }

  // 旧库到此才真正无用：交给后台删除，20G 占用从磁盘释放。
  releaseSqliteDatabaseFamily(stashPath)
  return true
}

/**
 * 打开库之前兜底修复异常现场（上次换库中途退出）。
 *
 * 两种残留：
 *  - 主库不存在、但有备份：说明上次在「旧库让位之后、新库就位之前」中断。此时必须把备份
 *    搬回来，否则新建空库就等于丢掉全部会话记录与归档记录；
 *  - 新库半成品：上次重建留下的临时文件，可直接清理。
 *
 * 正常启动时两条都不成立，函数只做两次目录扫描，开销可忽略。
 */
export function recoverInterruptedDatabaseSwap(): void {
  try {
    cleanupStaleRebuildArtifacts()
  } catch (error) {
    console.warn('[session-db] failed to clean stale rebuild artifacts:', error)
  }

  const dbPath = getSqlDbPath(DB_FILENAME)
  try {
    if (fs.existsSync(dbPath)) return
    const stashPath = findStashedSqliteFamily(dbPath)
    if (!stashPath) return
    console.warn('[session-db] main database missing, restoring stashed copy:', stashPath)
    if (restoreSqliteDatabaseFamily(stashPath, dbPath)) {
      console.log('[session-db] restored sessions database from backup after interrupted swap')
    } else {
      console.warn('[session-db] failed to restore stashed sessions database:', stashPath)
    }
  } catch (error) {
    console.warn('[session-db] failed to recover interrupted database swap:', error)
  }
}


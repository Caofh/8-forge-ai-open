import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { getAgentsDir } from '../app/paths'
import { getSqlDbPath } from './sql-DB/db-path'
import {
  DEFAULT_DATA_RECORD_LANGUAGE,
  validateDataRecordJson,
  type DataRecord,
  type DataRecordDraft,
  type DataRecordKind,
} from '../../shared/agents/data-records'
import type { AgentDataRecordCatalogItem } from '../../shared/agents/tools'

/**
 * 「重要数据」本地存储（SQLite）。
 *
 * 库文件与其它库放在一起：`~/8-forge-ai/agents/sql-DB/data-records.sqlite`，
 * 这样「备份 / 导入全部数据」不需要为它单独开一条路径，也能像 documents / projects
 * 那样在备份工作进程里用 `VACUUM INTO` 拿到一致快照（见 data-backup-worker.mjs）。
 *
 * 一条记录一行：正文（可能是几千字代码）单独存 content 列，
 * 列表查询只取 name / kind / language / description，不必把正文一起读出来。
 */
const DB_FILENAME = 'data-records.sqlite'
const TABLE_NAME = 'agent_data_records'

/** 旧版本的单文件存储：首次打开库时自动迁移，迁移后改名保留为 .bak。 */
const LEGACY_RECORDS_FILE = 'data-records.json'

let db: DatabaseSync | null = null

/**
 * 「重要数据」的版本号：每次增删改 +1。
 *
 * 回合进行中用户可以在设置里补一条数据（设置弹窗对 data-records 特意不加忙时禁用），
 * 而 system prompt 里的目录是缓存复用的。Agent 每轮请求前比一下这个版本号，
 * 只有真的变过才重算 prompt —— 既能让「刚存进去的那条」立刻对模型可见，
 * 又不会因为每轮都重读目录而破坏 prompt cache 前缀。
 */
let dataRecordsRevision = 0

export function getDataRecordsRevision(): number {
  return dataRecordsRevision
}

interface RecordRow {
  id: string
  name: string
  kind: string
  language: string
  description: string
  content: string
  created_at: string
  updated_at: string
}

/** 懒初始化：模块被 import 时不打开数据库，首次读写才建库建表。 */
function getDb(): DatabaseSync {
  if (db) return db
  const database = new DatabaseSync(getSqlDbPath(DB_FILENAME))
  database.exec('PRAGMA journal_mode = WAL')
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'json',
      language TEXT NOT NULL DEFAULT 'json',
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS ${TABLE_NAME}_name_unique
      ON ${TABLE_NAME} (lower(name));
  `)
  db = database
  migrateLegacyRecordsFile(database)
  return db
}

function normalizeKind(value: unknown): DataRecordKind {
  return value === 'code' ? 'code' : 'json'
}

function rowToRecord(row: RecordRow): DataRecord {
  const kind = normalizeKind(row.kind)
  return {
    id: row.id,
    name: row.name,
    kind,
    language:
      row.language ||
      (kind === 'json' ? 'json' : DEFAULT_DATA_RECORD_LANGUAGE),
    description: row.description ?? '',
    content: row.content ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * 把旧的 `agents/data-records.json` 一次性搬进 SQLite。
 *
 * 只在库里还没有任何记录时迁移：用户手动删空后再启动，不会把旧文件又倒回来。
 * 迁移完把原文件改名成 `.bak`，既不丢数据，也不会在下次启动时重复导入。
 */
function migrateLegacyRecordsFile(database: DatabaseSync) {
  const legacyPath = path.join(getAgentsDir(), LEGACY_RECORDS_FILE)
  if (!fs.existsSync(legacyPath)) return
  const existing = database
    .prepare(`SELECT COUNT(*) AS total FROM ${TABLE_NAME}`)
    .get() as { total?: number } | undefined
  if ((existing?.total ?? 0) > 0) return

  let parsed: unknown = null
  try {
    parsed = JSON.parse(fs.readFileSync(legacyPath, 'utf8'))
  } catch {
    parsed = null
  }
  const values = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { records?: unknown }).records)
      ? (parsed as { records: unknown[] }).records
      : []

  // 用 OR IGNORE：旧文件里若有重名 / 重复 id（老版本没有唯一约束），
  // 只跳过冲突那一条，不让整次迁移回滚。
  const insert = database.prepare(`
    INSERT OR IGNORE INTO ${TABLE_NAME} (id, name, kind, language, description, content, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  database.exec('BEGIN')
  try {
    for (const value of values) {
      if (!value || typeof value !== 'object') continue
      const raw = value as Partial<DataRecord>
      const name = typeof raw.name === 'string' ? raw.name.trim() : ''
      if (!name) continue
      const kind = normalizeKind(raw.kind)
      const timestamp = new Date().toISOString()
      insert.run(
        typeof raw.id === 'string' && raw.id.trim() ? raw.id : randomUUID(),
        name,
        kind,
        typeof raw.language === 'string' && raw.language.trim()
          ? raw.language
          : kind === 'json'
            ? 'json'
            : DEFAULT_DATA_RECORD_LANGUAGE,
        typeof raw.description === 'string' ? raw.description : '',
        typeof raw.content === 'string' ? raw.content : '',
        typeof raw.createdAt === 'string' ? raw.createdAt : timestamp,
        typeof raw.updatedAt === 'string' ? raw.updatedAt : timestamp,
      )
    }
    database.exec('COMMIT')
  } catch (error) {
    try {
      database.exec('ROLLBACK')
    } catch {
      // 事务可能已自动回滚：忽略
    }
    console.warn('[data-records] 迁移旧 data-records.json 失败：', error)
    return
  }

  try {
    fs.renameSync(legacyPath, `${legacyPath}.bak`)
  } catch (error) {
    console.warn('[data-records] 旧 data-records.json 改名失败：', error)
  }
}

/** 全部记录（按更新时间倒序）；不读正文以外的多余字段，正文照常返回给面板。 */
export function listDataRecords(): DataRecord[] {
  const rows = getDb()
    .prepare(`
      SELECT id, name, kind, language, description, content, created_at, updated_at
      FROM ${TABLE_NAME}
      ORDER BY updated_at DESC
    `)
    .all() as unknown as RecordRow[]
  return rows.map(rowToRecord)
}

/**
 * 名称校验：允许同名吗？不允许。
 * 模型是按名字取用的（见 `read_data_record`），同名会让「取哪一条」变成随机。
 * 唯一性由库里的 `lower(name)` 唯一索引兜底，这里先查一次是为了给出可读的错误。
 */
function assertNameAvailable(name: string, selfId?: string) {
  const conflict = getDb()
    .prepare(`
      SELECT name FROM ${TABLE_NAME}
      WHERE lower(name) = lower(?) AND id <> ?
      LIMIT 1
    `)
    .get(name, selfId ?? '') as { name?: string } | undefined
  if (conflict?.name) throw new Error(`已存在同名数据「${conflict.name}」`)
}

function normalizeDraft(draft: DataRecordDraft): DataRecordDraft {
  const name = (draft.name ?? '').trim()
  if (!name) throw new Error('数据名称不能为空')
  const kind = normalizeKind(draft.kind)
  const content = draft.content ?? ''
  if (!content.trim()) throw new Error('数据内容不能为空')
  // JSON 类型必须能解析：存进去的坏 JSON 只会在模型取用时才暴露，早拦一步更好排查。
  if (kind === 'json') {
    const invalid = validateDataRecordJson(content)
    if (invalid) throw new Error(`JSON 格式错误：${invalid}`)
  }
  return {
    name,
    kind,
    language:
      kind === 'json'
        ? 'json'
        : (draft.language ?? '').trim() || DEFAULT_DATA_RECORD_LANGUAGE,
    description: draft.description ?? '',
    content,
  }
}

/**
 * 把 SQLite 的唯一索引冲突翻译成用户能看懂的提示。
 *
 * `assertNameAvailable` 已经先查过一遍，正常情况下到不了这里；
 * 但唯一索引是最后一道闸（例如并发写入、旧数据迁移进来的），
 * 兜住它才能保证用户永远看不到「UNIQUE constraint failed」这种原文。
 */
function rethrowFriendly(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('UNIQUE constraint failed')) {
    throw new Error('已存在同名数据，请换一个名称')
  }
  throw error instanceof Error ? error : new Error(message)
}

export function createDataRecord(draft: DataRecordDraft): DataRecord {
  const value = normalizeDraft(draft)
  assertNameAvailable(value.name)
  const timestamp = new Date().toISOString()
  const record: DataRecord = {
    id: randomUUID(),
    ...value,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  try {
    getDb()
      .prepare(`
        INSERT INTO ${TABLE_NAME} (id, name, kind, language, description, content, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.id,
        record.name,
        record.kind,
        record.language,
        record.description,
        record.content,
        record.createdAt,
        record.updatedAt,
      )
  } catch (error) {
    rethrowFriendly(error)
  }
  dataRecordsRevision += 1
  return record
}

export function updateDataRecord(id: string, draft: DataRecordDraft): DataRecord {
  const value = normalizeDraft(draft)
  const database = getDb()
  const existing = database
    .prepare(`SELECT id, created_at FROM ${TABLE_NAME} WHERE id = ? LIMIT 1`)
    .get(id) as { id: string; created_at: string } | undefined
  if (!existing) throw new Error('数据不存在')
  assertNameAvailable(value.name, id)
  const updatedAt = new Date().toISOString()
  try {
    database
      .prepare(`
        UPDATE ${TABLE_NAME}
        SET name = ?, kind = ?, language = ?, description = ?, content = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        value.name,
        value.kind,
        value.language,
        value.description,
        value.content,
        updatedAt,
        id,
      )
  } catch (error) {
    rethrowFriendly(error)
  }
  dataRecordsRevision += 1
  return {
    id,
    ...value,
    createdAt: existing.created_at,
    updatedAt,
  }
}

export function deleteDataRecord(id: string) {
  const result = getDb().prepare(`DELETE FROM ${TABLE_NAME} WHERE id = ?`).run(id)
  // node:sqlite 的 changes 可能是 bigint，与仓库其它库一样统一转成 number 再判断。
  if (Number(result.changes) <= 0) throw new Error('数据不存在')
  dataRecordsRevision += 1
}

/**
 * 给 system prompt 的「重要数据」目录。
 *
 * 只输出「挑哪一条」所需字段，正文留给 `read_data_record` 按需取：
 * 密码、长代码片段可能有几千字，塞进每轮请求既贵又挤占对话上下文。
 * 因此**故意不查 content 列**。
 */
export function listAgentDataRecordCatalog(): AgentDataRecordCatalogItem[] {
  const rows = getDb()
    .prepare(`
      SELECT id, name, kind, language, description
      FROM ${TABLE_NAME}
      ORDER BY updated_at DESC
    `)
    .all() as unknown as Array<
    Pick<RecordRow, 'id' | 'name' | 'kind' | 'language' | 'description'>
  >
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: normalizeKind(row.kind),
    language: row.language,
    description: row.description ?? '',
  }))
}

/**
 * 按关键词挑候选（**不含正文**）。
 *
 * 用途是给模型「没猜中名字」时的一次纠错机会：`read_data_record` 按名字取不到时，
 * 返回这份候选清单，模型可以照着目录里的真实名称再调一次，
 * 而不是直接告诉用户「没有这条数据」。因此这里只查 name / description，
 * 不查也不返回 content —— 候选清单不该顺手带出密码或长代码。
 */
export function searchDataRecordCandidates(
  query: string,
  limit = 5,
): AgentDataRecordCatalogItem[] {
  const keyword = query.trim()
  if (!keyword) return []
  const escaped = keyword.replace(/[\\%_]/g, (char) => `\\${char}`)
  const pattern = `%${escaped}%`
  const rows = getDb()
    .prepare(`
      SELECT id, name, kind, language, description
      FROM ${TABLE_NAME}
      WHERE lower(name) LIKE lower(?) ESCAPE '\\'
         OR lower(description) LIKE lower(?) ESCAPE '\\'
      ORDER BY updated_at DESC
      LIMIT ?
    `)
    .all(pattern, pattern, Math.max(1, Math.min(limit, 10))) as unknown as Array<
    Pick<RecordRow, 'id' | 'name' | 'kind' | 'language' | 'description'>
  >
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: normalizeKind(row.kind),
    language: row.language,
    description: row.description ?? '',
  }))
}

/**
 * 按名字或 id 取一条记录。
 *
 * 匹配顺序（越靠前越确定）：
 *  1. id
 *  2. 名称全等
 *  3. 名称包含（忽略大小写）
 *  4. 说明包含 —— 用户/模型说的是**用途**而不是名字时（「部署脚本」→ 名称叫 deploy.sh、
 *     说明写「一键部署脚本」的那条），只接受**唯一命中**：多条命中就返回 null，
 *     由调用方把候选清单交回模型自己挑，不替它赌一条。
 */
export function findDataRecord(query: string): DataRecord | null {
  const keyword = query.trim()
  if (!keyword) return null
  const database = getDb()
  const select = `
    SELECT id, name, kind, language, description, content, created_at, updated_at
    FROM ${TABLE_NAME}
  `
  const byId = database.prepare(`${select} WHERE id = ? LIMIT 1`).get(keyword) as
    | RecordRow
    | undefined
  if (byId) return rowToRecord(byId)
  const byExactName = database
    .prepare(`${select} WHERE lower(name) = lower(?) LIMIT 1`)
    .get(keyword) as RecordRow | undefined
  if (byExactName) return rowToRecord(byExactName)
  // LIKE 的 % / _ / \ 需要转义，否则「v1_2」这种名字会把 _ 当通配符。
  const escaped = keyword.replace(/[\\%_]/g, (char) => `\\${char}`)
  const pattern = `%${escaped}%`
  const byPartialName = database
    .prepare(
      `${select} WHERE lower(name) LIKE lower(?) ESCAPE '\\' ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(pattern) as RecordRow | undefined
  if (byPartialName) return rowToRecord(byPartialName)
  const byDescription = database
    .prepare(`${select} WHERE lower(description) LIKE lower(?) ESCAPE '\\' LIMIT 2`)
    .all(pattern) as unknown as RecordRow[]
  return byDescription.length === 1 ? rowToRecord(byDescription[0]) : null
}

import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { formatModelLogCalendarDate, type ModelLogDaySummary, type ModelLogRecord, type ModelLogRound, type ModelLogRoundPage } from '../../shared/agents/model-log'
import type { ModelUsageBucket, ModelUsageCallTypeSummary, ModelUsageModelSummary, ModelUsagePeriod, ModelUsageStats } from '../../shared/agents/model-usage'
import { getLogRetentionCutoff, LOG_RETENTION_DAYS } from '../app/log-retention'
import { getAgentsDir } from '../app/paths'
import { getSqlDbPath, hasPendingSqliteRemovals, migrateSqliteDatabaseFiles, readSqliteFileFamilyBytes, removeSqliteDatabaseFiles, nextSqliteRemovalPath, stashSqliteWalForRollback } from './sql-DB/db-path'

/** SQLite 嵌入式数据库版模型调用日志。每一行 modelLogs 记录一次模型调用的 request/response。 */

const DB_FILENAME = 'model-logs.sqlite'
const TABLE_NAME = 'modelLogs'
const LEGACY_DB_PATH = path.join(getAgentsDir(), DB_FILENAME)

type SqliteRunResult = {
  changes?: number
}

type DatabaseSyncCtor = new (path: string) => {
  exec(sql: string): void
  close(): void
  prepare(sql: string): {
    run(...params: unknown[]): SqliteRunResult
    get(...params: unknown[]): Record<string, unknown> | undefined
    all(...params: unknown[]): Record<string, unknown>[]
  }
}

type SqliteModule = {
  DatabaseSync: DatabaseSyncCtor
}

let db: InstanceType<DatabaseSyncCtor> | null = null
let dbUnavailableReason = ''

async function loadSqliteModule(): Promise<SqliteModule> {
  return await import('node:sqlite') as SqliteModule
}

function getDbPath() {
  return migrateSqliteDatabaseFiles(
    LEGACY_DB_PATH,
    getSqlDbPath(DB_FILENAME),
  )
}

async function getDb() {
  if (db) return db
  try {
    const { DatabaseSync } = await loadSqliteModule()
    db = new DatabaseSync(getDbPath())
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
        id TEXT PRIMARY KEY,
        requestId TEXT UNIQUE,
        label TEXT NOT NULL,
        iteration INTEGER NOT NULL,
        modelId TEXT NOT NULL,
        sessionId TEXT,
        userQuestion TEXT,
        callType TEXT,
        requestTimestamp TEXT NOT NULL,
        responseTimestamp TEXT,
        requestPayload TEXT NOT NULL,
        responsePayload TEXT,
        httpStatus INTEGER,
        finishReason TEXT,
        inputTokens INTEGER,
        outputTokens INTEGER,
        latencyMs INTEGER,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_modelLogs_requestTimestamp ON ${TABLE_NAME}(requestTimestamp);
      CREATE INDEX IF NOT EXISTS idx_modelLogs_sessionId ON ${TABLE_NAME}(sessionId);
      CREATE INDEX IF NOT EXISTS idx_modelLogs_modelId ON ${TABLE_NAME}(modelId);
    `)
    return db
  } catch (error) {
    dbUnavailableReason = error instanceof Error ? error.message : String(error)
    console.warn('[model-log-db] SQLite unavailable:', error)
    return null
  }
}

function stringifyPayload(payload: unknown) {
  try {
    return JSON.stringify(payload)
  } catch {
    return JSON.stringify(String(payload))
  }
}

/** 日志 payload 落库上限，防止超大 diff/base64 一次 stringify+写库卡主线程。 */
const MAX_LOG_PAYLOAD_CHARS = 1024 * 1024

/** 正在清空日志：期间到期或被调度的写入一律丢弃，避免清除后又写回旧数据。 */
let clearingLogs = false

/**
 * 把同步的 SQLite 写入延后到 setImmediate，让主线程先渲染（不阻塞当前帧）。
 * 单次模型调用日志写入是低频且 fire-and-forget 的，这里只做调度让出，不改变数据。
 * 清空日志期间已排队的任务会直接丢弃，避免清除后又被旧数据写回。
 */
function deferDbWrite(task: () => void) {
  setImmediate(() => {
    if (clearingLogs) return
    try {
      task()
    } catch (error) {
      console.warn('[model-log-db] deferred write failed:', error)
    }
  })
}

function parsePayload(raw: unknown) {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

function trimmedString(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function extractFinishReason(payload: unknown) {
  if (!payload || typeof payload !== 'object') return undefined
  const record = payload as Record<string, unknown>
  if (typeof record.finishReason === 'string' && record.finishReason.trim()) return record.finishReason
  const choices = record.choices
  if (Array.isArray(choices) && choices[0] && typeof choices[0] === 'object') {
    const finishReason = (choices[0] as Record<string, unknown>).finish_reason
    if (typeof finishReason === 'string' && finishReason.trim()) return finishReason
  }
  if (typeof record.toolCallCount === 'number' && record.toolCallCount > 0) return 'tool_calls'
  if (typeof record.contentLength === 'number' && record.contentLength > 0) return 'stop'
  if (typeof record.reasoningLength === 'number' && record.reasoningLength > 0) return 'reasoning'
  return undefined
}

function extractTokenUsage(payload: unknown): ModelLogRound['tokenUsage'] | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const record = payload as Record<string, unknown>
  const usageSource = record.tokenUsage ?? record.usage
  if (!usageSource || typeof usageSource !== 'object') return undefined
  const usage = usageSource as Record<string, unknown>
  const inputTokens = numberValue(usage.inputTokens) ?? numberValue(usage.prompt_tokens) ?? numberValue(usage.input_tokens)
  const outputTokens = numberValue(usage.outputTokens) ?? numberValue(usage.completion_tokens) ?? numberValue(usage.output_tokens)
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  return { inputTokens, outputTokens }
}

function rawToRound(row: Record<string, unknown>, index = 0): ModelLogRound {
  const requestTimestamp = String(row.requestTimestamp || '')
  const responseTimestamp = trimmedString(row.responseTimestamp)
  const requestPayload = parsePayload(row.requestPayload)
  const responsePayload = row.responsePayload ? parsePayload(row.responsePayload) : undefined
  const id = String(row.id || '')
  const label = String(row.label || '')
  const iteration = Number(row.iteration || 0)
  const request: ModelLogRecord = {
    id: `${id}-req`,
    direction: 'request',
    timestamp: requestTimestamp,
    label,
    iteration,
    requestId: trimmedString(row.requestId),
    payload: requestPayload,
    rawPayload: typeof row.requestPayload === 'string' ? row.requestPayload : stringifyPayload(requestPayload),
  }
  const response = responsePayload === undefined ? undefined : {
    id: `${id}-res`,
    direction: 'response' as const,
    timestamp: responseTimestamp || requestTimestamp,
    label,
    iteration,
    requestId: trimmedString(row.requestId),
    httpStatus: numberValue(row.httpStatus),
    payload: responsePayload,
    rawPayload: typeof row.responsePayload === 'string' ? row.responsePayload : stringifyPayload(responsePayload),
  }
  const inputTokens = numberValue(row.inputTokens)
  const outputTokens = numberValue(row.outputTokens)
  return {
    id,
    index,
    label,
    iteration,
    requestId: trimmedString(row.requestId),
    modelId: String(row.modelId || '—'),
    sessionId: trimmedString(row.sessionId),
    userQuestion: trimmedString(row.userQuestion),
    callType: trimmedString(row.callType),
    timestamp: requestTimestamp,
    latencyMs: numberValue(row.latencyMs),
    httpStatus: numberValue(row.httpStatus),
    finishReason: trimmedString(row.finishReason),
    tokenUsage: inputTokens === undefined && outputTokens === undefined ? undefined : { inputTokens, outputTokens },
    request,
    response,
  }
}

function rawToRoundSummary(row: Record<string, unknown>, index = 0): ModelLogRound {
  const requestTimestamp = String(row.requestTimestamp || '')
  const responseTimestamp = trimmedString(row.responseTimestamp)
  const id = String(row.id || '')
  const label = String(row.label || '')
  const iteration = Number(row.iteration || 0)
  const inputTokens = numberValue(row.inputTokens)
  const outputTokens = numberValue(row.outputTokens)
  const hasResponse = Number(row.hasResponse || 0) > 0
  return {
    id,
    index,
    label,
    iteration,
    requestId: trimmedString(row.requestId),
    modelId: String(row.modelId || '—'),
    sessionId: trimmedString(row.sessionId),
    userQuestion: trimmedString(row.userQuestion),
    callType: trimmedString(row.callType),
    timestamp: requestTimestamp,
    latencyMs: numberValue(row.latencyMs),
    httpStatus: numberValue(row.httpStatus),
    finishReason: trimmedString(row.finishReason),
    tokenUsage: inputTokens === undefined && outputTokens === undefined ? undefined : { inputTokens, outputTokens },
    request: {
      id: `${id}-req`,
      direction: 'request',
      timestamp: requestTimestamp,
      label,
      iteration,
      requestId: trimmedString(row.requestId),
      payload: undefined,
      rawPayload: '',
    },
    response: hasResponse
      ? {
          id: `${id}-res`,
          direction: 'response',
          timestamp: responseTimestamp || requestTimestamp,
          label,
          iteration,
          requestId: trimmedString(row.requestId),
          httpStatus: numberValue(row.httpStatus),
          payload: undefined,
          rawPayload: '',
        }
      : undefined,
  }
}

export async function insertModelLogRequest(label: string, meta: {
  url: string
  protocol: string
  modelId: string
  iteration: number
  requestId?: string
  sessionId?: string
  userQuestion?: string
  callType?: string
  headers?: Record<string, string>
  body: unknown
}) {
  const database = await getDb()
  if (!database) return
  const now = new Date().toISOString()
  const requestPayload = {
    requestId: meta.requestId,
    url: meta.url,
    protocol: meta.protocol,
    model: meta.modelId,
    sessionId: meta.sessionId,
    userQuestion: meta.userQuestion,
    callType: meta.callType,
    headers: meta.headers,
    body: meta.body,
  }
  const payloadText = stringifyPayload(requestPayload).slice(0, MAX_LOG_PAYLOAD_CHARS)
  if (payloadText.length >= MAX_LOG_PAYLOAD_CHARS) {
    console.warn('[model-log-db] truncated oversized request payload for label:', label)
  }
  deferDbWrite(() => {
    database.prepare(`
      INSERT OR REPLACE INTO ${TABLE_NAME} (
        id, requestId, label, iteration, modelId, sessionId, userQuestion, callType,
        requestTimestamp, requestPayload, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      meta.requestId || randomUUID(),
      meta.requestId || null,
      label,
      meta.iteration,
      meta.modelId || '—',
      meta.sessionId || null,
      meta.userQuestion || null,
      meta.callType || null,
      now,
      payloadText,
      now,
      now,
    )
  })
}

export async function updateModelLogResponse(label: string, meta: {
  iteration: number
  status: number
  requestId?: string
  sessionId?: string
  userQuestion?: string
  callType?: string
  body: unknown
}) {
  const database = await getDb()
  if (!database) return
  const now = new Date().toISOString()
  const finishReason = extractFinishReason(meta.body)
  const tokenUsage = extractTokenUsage(meta.body)
  const responsePayload = meta.body && typeof meta.body === 'object' && !Array.isArray(meta.body)
    ? {
        ...(meta.body as Record<string, unknown>),
        requestId: meta.requestId,
        sessionId: meta.sessionId,
        userQuestion: meta.userQuestion,
        callType: meta.callType,
      }
    : {
        requestId: meta.requestId,
        sessionId: meta.sessionId,
        userQuestion: meta.userQuestion,
        callType: meta.callType,
        body: meta.body,
      }

  // setImmediate FIFO：同一调用栈内 logModelRequest 先入队，logModelResponse 后入队，
  // 因此这里 SELECT 一定能看到 request 已经写入。
  deferDbWrite(() => {
    const contentPayload = JSON.stringify(responsePayload)
    // 截断超大 response（如完整 diff/base64），避免一次 stringify+写库卡主线程。
    const responsePayloadText = contentPayload.length > MAX_LOG_PAYLOAD_CHARS
      ? contentPayload.slice(0, MAX_LOG_PAYLOAD_CHARS)
      : contentPayload
    if (contentPayload.length > MAX_LOG_PAYLOAD_CHARS) {
      console.warn('[model-log-db] truncated oversized response payload for label:', label)
    }

    const row = meta.requestId
      ? database.prepare(`SELECT id, requestTimestamp FROM ${TABLE_NAME} WHERE requestId = ?`).get(meta.requestId)
      : database.prepare(`
          SELECT id, requestTimestamp FROM ${TABLE_NAME}
          WHERE label = ? AND iteration = ? AND responsePayload IS NULL
          ORDER BY requestTimestamp DESC LIMIT 1
        `).get(label, meta.iteration)

    if (!row) {
      const id = meta.requestId || randomUUID()
      database.prepare(`
        INSERT OR REPLACE INTO ${TABLE_NAME} (
          id, requestId, label, iteration, modelId, sessionId, userQuestion, callType,
          requestTimestamp, responseTimestamp, requestPayload, responsePayload, httpStatus,
          finishReason, inputTokens, outputTokens, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        meta.requestId || null,
        label,
        meta.iteration,
        '—',
        meta.sessionId || null,
        meta.userQuestion || null,
        meta.callType || null,
        now,
        now,
        '{}',
        responsePayloadText,
        meta.status,
        finishReason || null,
        tokenUsage?.inputTokens ?? null,
        tokenUsage?.outputTokens ?? null,
        now,
        now,
      )
      return
    }

    const requestTime = String(row.requestTimestamp || '')
    const start = Date.parse(requestTime)
    const end = Date.parse(now)
    const latencyMs = Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null
    database.prepare(`
      UPDATE ${TABLE_NAME}
      SET responseTimestamp = ?, responsePayload = ?, httpStatus = ?, finishReason = ?,
          inputTokens = ?, outputTokens = ?, latencyMs = ?, updatedAt = ?
      WHERE id = ?
    `).run(
      now,
      responsePayloadText,
      meta.status,
      finishReason || null,
      tokenUsage?.inputTokens ?? null,
      tokenUsage?.outputTokens ?? null,
      latencyMs,
      now,
      row.id,
    )
  })
}

export async function pruneSqliteModelLogs(retentionDays = LOG_RETENTION_DAYS): Promise<number> {
  const database = await getDb()
  if (!database) return 0

  const cutoff = getLogRetentionCutoff(retentionDays).toISOString()
  try {
    const result = database.prepare(`
      DELETE FROM ${TABLE_NAME}
      WHERE requestTimestamp < ?
    `).run(cutoff)
    return result.changes ?? 0
  } catch (error) {
    console.warn('[model-log-db] failed to prune expired model logs:', error)
    return 0
  }
}

/**
 * 统计模型调用日志条数。
 *
 * 调用日志表通常只有几千行，直接 COUNT 即可（实测 3.3G / 6095 行仍是毫秒级）；
 * 计数与删库分开成两个入口，便于清理流程各自独立。
 */
function countModelLogRows(database: { prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined } }): number {
  try {
    const row = database.prepare(`SELECT COUNT(*) AS total FROM ${TABLE_NAME}`).get()
    return Number(row?.total || 0)
  } catch (error) {
    console.warn('[model-log-db] failed to count model logs:', error)
    return 0
  }
}

/**
 * 同步统计「当前连接里」的模型调用日志条数，供清理流程使用。
 *
 * 与 countSqliteModelLogs 的区别：不触发 getDb()（不会因清理后连接已关闭而重建库），
 * 清理结束需要确认「是否已清空」时用这个。
 */
export function countLoadedSqliteModelLogs(): number {
  if (!db) return 0
  return countModelLogRows(db)
}

/**
 * 快速统计模型调用日志条数，用于「清除缓存」的规模提示。
 *
 * 单独暴露成异步入口，给「清理前的速览」用；计数语义与清理时一致。
 */
export async function countSqliteModelLogs(): Promise<number> {
  const database = await getDb()
  if (!database) return 0
  return countModelLogRows(database)
}

/** 模型调用日志库（含 WAL / SHM）当前占用的磁盘字节数。 */
export function readSqliteModelLogStorageBytes(): number {
  return readSqliteFileFamilyBytes(getDbPath())
}

/** 是否仍有「清除缓存」触发的后台删库在进行（用于判断磁盘释放是否完成）。 */
export function hasPendingModelLogDiskRelease(): boolean {
  return hasPendingSqliteRemovals()
}

/**
 * 清空全部模型调用日志（模型调用日志与 Token 用量统计同源，均落在 modelLogs 表）。
 *
 * 该库里只有日志、没有任何用户数据，因此只需删除日志文件、下次访问时按同一 schema 重建。
 * 但「无用户数据」不等于可以随意删：文件删除仍走「改名 + 后台删除」，并且先把旧文件
 * 改名备份，确认新库能正常建立后才交给后台删除——删失败或新建失败都会原地还原，
 * 最坏情况只是日志没清掉，不会留下一个无法打开的库。
 */
export async function clearAllSqliteModelLogs(): Promise<{ rows: number; removed: boolean; reclaimedBytes: number; pendingDiskRelease: boolean }> {
  const database = await getDb()
  if (!database) {
    if (dbUnavailableReason) throw new Error(`SQLite 不可用：${dbUnavailableReason}`)
    return { rows: 0, removed: false, reclaimedBytes: 0, pendingDiskRelease: false }
  }

  // 先关掉延迟写入入口，再统计 / 关连接 / 删库，避免清理过程中又被写回。
  clearingLogs = true
  const rows = countModelLogRows(database)
  const bytesBefore = readSqliteModelLogStorageBytes()

  let removed = false
  try {
    removed = await closeAndRemoveDatabase()
  } finally {
    clearingLogs = false
  }
  if (!removed) {
    // 删库失败时退回逻辑清空（该表只有几千行，代价可接受），保证「清除缓存」仍然可用。
    const reopened = await getDb()
    if (reopened) {
      reopened.prepare(`DELETE FROM ${TABLE_NAME}`).run()
      try {
        reopened.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch (error) {
        console.warn('[model-log-db] failed to checkpoint after clearing model logs:', error)
      }
      removed = true
    }
  }

  return {
    rows,
    removed,
    reclaimedBytes: Math.max(0, bytesBefore - readSqliteModelLogStorageBytes()),
    pendingDiskRelease: removed && !db,
  }
}

/**
 * 关闭当前连接并清理库文件。
 *
 * 顺序：先让原路径的 WAL 消失（内容以硬链接留在备份侧，同样避免关闭时回写白等），
 * 再关连接，然后「旧库改名备份 → 建一个新空库确认可用 → 旧库交给后台删除」。
 * 新建失败时把备份还原回去，保证磁盘上始终有一个能打开的库。
 */
async function closeAndRemoveDatabase(): Promise<boolean> {
  const database = db
  const dbPath = getDbPath()
  // 备份前缀只生成一次：WAL 的硬链接与随后旧库的改名、删除必须共用同一个前缀，
  // 否则删除会漏掉硬链接出来的 WAL，在磁盘上留下孤儿文件。
  const removalPath = nextSqliteRemovalPath(dbPath)
  if (database) {
    stashSqliteWalForRollback(dbPath, removalPath)
    try {
      database.close()
    } catch (error) {
      console.warn('[model-log-db] failed to close database before clearing:', error)
    }
  }
  db = null
  return removeSqliteDatabaseFiles(dbPath, removalPath)
}

export async function listSqliteModelLogDates(): Promise<ModelLogDaySummary[]> {
  const database = await getDb()
  if (!database) {
    if (dbUnavailableReason) throw new Error(`SQLite 不可用：${dbUnavailableReason}`)
    return []
  }
  const rows = database.prepare(`
    SELECT substr(datetime(requestTimestamp, '+8 hours'), 1, 10) AS date, COUNT(*) AS entryCount
    FROM ${TABLE_NAME}
    WHERE requestTimestamp IS NOT NULL AND requestTimestamp != ''
    GROUP BY date
    ORDER BY date DESC
  `).all()
  return rows
    .map((row) => ({
      date: String(row.date || ''),
      entryCount: Number(row.entryCount || 0),
    }))
    .filter((item) => item.date && item.entryCount > 0)
}

function getDateRange(date: string) {
  const startDate = new Date(`${date}T00:00:00+08:00`)
  const endDate = new Date(startDate.getTime() + 24 * 60 * 60 * 1000)
  return {
    start: startDate.toISOString(),
    end: endDate.toISOString(),
  }
}

function normalizePage(value: unknown) {
  const page = Number(value)
  return Number.isFinite(page) && page > 0 ? Math.floor(page) : 1
}

function normalizePageSize(value: unknown) {
  const pageSize = Number(value)
  if (!Number.isFinite(pageSize) || pageSize <= 0) return 10
  return Math.min(Math.floor(pageSize), 100)
}

export async function readSqliteModelLogRoundPage(date: string, page = 1, pageSize = 10): Promise<ModelLogRoundPage> {
  const database = await getDb()
  const normalizedPage = normalizePage(page)
  const normalizedPageSize = normalizePageSize(pageSize)
  if (!database) {
    if (dbUnavailableReason) throw new Error(`SQLite 不可用：${dbUnavailableReason}`)
    return { date, page: normalizedPage, pageSize: normalizedPageSize, total: 0, rounds: [] }
  }
  const { start, end } = getDateRange(date)
  const totalRow = database.prepare(`
    SELECT COUNT(*) AS total FROM ${TABLE_NAME}
    WHERE requestTimestamp >= ? AND requestTimestamp < ?
  `).get(start, end)
  const total = Number(totalRow?.total || 0)
  const totalPages = Math.max(1, Math.ceil(total / normalizedPageSize))
  const safePage = Math.min(normalizedPage, totalPages)
  const offset = (safePage - 1) * normalizedPageSize
  const rows = total
    ? database.prepare(`
        SELECT
          id,
          requestId,
          label,
          iteration,
          modelId,
          sessionId,
          userQuestion,
          callType,
          requestTimestamp,
          responseTimestamp,
          responsePayload IS NOT NULL AS hasResponse,
          httpStatus,
          finishReason,
          inputTokens,
          outputTokens,
          latencyMs
        FROM ${TABLE_NAME}
        WHERE requestTimestamp >= ? AND requestTimestamp < ?
        ORDER BY requestTimestamp DESC
        LIMIT ? OFFSET ?
      `).all(start, end, normalizedPageSize, offset)
    : []
  return {
    date,
    page: safePage,
    pageSize: normalizedPageSize,
    total,
    rounds: rows.map((row, index) => rawToRoundSummary(row, total - offset - index)),
  }
}

export async function readSqliteModelLogRoundDetail(id: string): Promise<ModelLogRound | null> {
  const database = await getDb()
  if (!database) {
    if (dbUnavailableReason) throw new Error(`SQLite 不可用：${dbUnavailableReason}`)
    return null
  }
  const row = database.prepare(`
    SELECT * FROM ${TABLE_NAME}
    WHERE id = ?
    LIMIT 1
  `).get(id)
  return row ? rawToRound(row) : null
}

export async function readSqliteModelLogRounds(date: string): Promise<ModelLogRound[]> {
  const database = await getDb()
  if (!database) {
    if (dbUnavailableReason) throw new Error(`SQLite 不可用：${dbUnavailableReason}`)
    return []
  }
  const { start, end } = getDateRange(date)
  const rows = database.prepare(`
    SELECT * FROM ${TABLE_NAME}
    WHERE requestTimestamp >= ? AND requestTimestamp < ?
    ORDER BY requestTimestamp DESC
  `).all(start, end)
  return rows.map((row, index, list) => rawToRound(row, list.length - index))
}

const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS
const MONTH_MS = 30 * DAY_MS

function periodMs(period: ModelUsagePeriod) {
  if (period === 'week') return WEEK_MS
  if (period === 'month') return MONTH_MS
  return DAY_MS
}

function resolveBucketCount(period: ModelUsagePeriod, requestedCount = 7) {
  if (period !== 'day') return 7
  const count = Math.floor(Number(requestedCount))
  if (!Number.isFinite(count) || count <= 0) return 7
  return Math.min(count, 7)
}

function beijingDayStartMs(timeMs: number) {
  const beijingTime = new Date(timeMs + 8 * 60 * 60 * 1000)
  return Date.UTC(beijingTime.getUTCFullYear(), beijingTime.getUTCMonth(), beijingTime.getUTCDate()) - 8 * 60 * 60 * 1000
}

function formatDay(date: Date) {
  return formatModelLogCalendarDate(date)
}

function addMetrics<T extends { calls: number; success: number; failed: number; inputTokens: number; outputTokens: number; totalTokens: number; totalLatencyMs: number; avgLatencyMs: number }>(
  target: T,
  metrics: { ok: boolean; inputTokens: number; outputTokens: number; latencyMs: number },
) {
  target.calls += 1
  if (metrics.ok) target.success += 1
  else target.failed += 1
  target.inputTokens += metrics.inputTokens
  target.outputTokens += metrics.outputTokens
  target.totalTokens += metrics.inputTokens + metrics.outputTokens
  target.totalLatencyMs += metrics.latencyMs
  target.avgLatencyMs = target.calls ? Math.round(target.totalLatencyMs / target.calls) : 0
}

function bucketMeta(period: ModelUsagePeriod, startMs: number, endMs: number) {
  const start = new Date(startMs)
  const end = new Date(endMs - 1)
  if (period === 'day') {
    return { key: formatDay(start), label: `${start.getMonth() + 1}/${start.getDate()}` }
  }
  return { key: `${formatDay(start)}~${formatDay(end)}`, label: `${start.getMonth() + 1}/${start.getDate()}-${end.getMonth() + 1}/${end.getDate()}` }
}

function emptyBucket(period: ModelUsagePeriod, startMs: number, endMs: number): ModelUsageBucket {
  const meta = bucketMeta(period, startMs, endMs)
  return {
    key: meta.key,
    label: meta.label,
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
    calls: 0,
    success: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    totalLatencyMs: 0,
    avgLatencyMs: 0,
  }
}

function roundSuccess(httpStatus?: number) {
  return typeof httpStatus === 'number' ? httpStatus >= 200 && httpStatus < 400 : false
}

export async function readSqliteModelUsageStats(period: ModelUsagePeriod = 'day', requestedCount = 7): Promise<ModelUsageStats> {
  const database = await getDb()
  if (!database) {
    if (dbUnavailableReason) throw new Error(`SQLite 不可用：${dbUnavailableReason}`)
    return {
      generatedAt: new Date().toISOString(),
      period,
      range: {
        start: new Date().toISOString(),
        end: new Date().toISOString(),
      },
      totals: {
        calls: 0,
        success: 0,
        failed: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        totalLatencyMs: 0,
        avgLatencyMs: 0,
        successRate: 0,
        callTypes: 0,
        models: 0,
      },
      buckets: [],
      byModel: [],
      byCallType: [],
    }
  }

  const step = periodMs(period)
  const count = resolveBucketCount(period, requestedCount)
  const nowMs = Date.now()
  const currentStartMs = period === 'day' ? beijingDayStartMs(nowMs) : Math.floor(nowMs / step) * step
  const rangeStartMs = currentStartMs - (count - 1) * step
  const rangeEndMs = currentStartMs + step

  const rows = database.prepare(`
    SELECT
      requestTimestamp,
      label,
      modelId,
      callType,
      httpStatus,
      inputTokens,
      outputTokens,
      latencyMs
    FROM ${TABLE_NAME}
    WHERE requestTimestamp >= ? AND requestTimestamp < ?
    ORDER BY requestTimestamp DESC
  `).all(new Date(rangeStartMs).toISOString(), new Date(rangeEndMs).toISOString())

  const buckets = Array.from({ length: count }, (_, index) => {
    const startMs = rangeStartMs + index * step
    return emptyBucket(period, startMs, startMs + step)
  })
  const modelMap = new Map<string, ModelUsageModelSummary>()
  const typeMap = new Map<string, ModelUsageCallTypeSummary>()
  const totals = {
    calls: 0,
    success: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    totalLatencyMs: 0,
    avgLatencyMs: 0,
  }

  for (const row of rows) {
    const timestamp = String(row.requestTimestamp || '')
    const time = Date.parse(timestamp)
    if (!Number.isFinite(time) || time < rangeStartMs || time >= rangeEndMs) continue
    const inputTokens = numberValue(row.inputTokens) ?? 0
    const outputTokens = numberValue(row.outputTokens) ?? 0
    const latencyMs = numberValue(row.latencyMs) ?? 0
    const metrics = {
      ok: roundSuccess(numberValue(row.httpStatus)),
      inputTokens,
      outputTokens,
      latencyMs,
    }

    const bucketIndex = Math.floor((time - rangeStartMs) / step)
    const bucket = buckets[bucketIndex]
    if (bucket) addMetrics(bucket, metrics)

    const modelId = trimmedString(row.modelId) || '—'
    let model = modelMap.get(modelId)
    if (!model) {
      model = {
        modelId,
        protocol: trimmedString(row.label),
        calls: 0,
        success: 0,
        failed: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        totalLatencyMs: 0,
        avgLatencyMs: 0,
      }
      modelMap.set(modelId, model)
    }
    addMetrics(model, metrics)

    const callType = trimmedString(row.callType) || 'unknown'
    let callTypeSummary = typeMap.get(callType)
    if (!callTypeSummary) {
      callTypeSummary = {
        callType,
        calls: 0,
        success: 0,
        failed: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        totalLatencyMs: 0,
        avgLatencyMs: 0,
      }
      typeMap.set(callType, callTypeSummary)
    }
    addMetrics(callTypeSummary, metrics)
    addMetrics(totals, metrics)
  }

  const byModel = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls)
  const byCallType = [...typeMap.values()].sort((a, b) => b.calls - a.calls || b.totalTokens - a.totalTokens)
  const successRate = totals.calls ? Math.round((totals.success / totals.calls) * 1000) / 10 : 0

  return {
    generatedAt: new Date().toISOString(),
    period,
    range: {
      start: new Date(rangeStartMs).toISOString(),
      end: new Date(rangeEndMs).toISOString(),
    },
    totals: {
      ...totals,
      successRate,
      callTypes: byCallType.length,
      models: byModel.length,
    },
    buckets,
    byModel,
    byCallType,
  }
}

export type ModelLogDirection = 'request' | 'response'

export type ModelLogRecord = {
  id: string
  direction: ModelLogDirection
  timestamp: string
  label: string
  iteration: number
  requestId?: string
  httpStatus?: number
  payload: unknown
  rawPayload: string
}

export type ModelLogRound = {
  id: string
  index: number
  label: string
  iteration: number
  requestId?: string
  modelId: string
  sessionId?: string
  userQuestion?: string
  callType?: string
  timestamp: string
  latencyMs?: number
  httpStatus?: number
  finishReason?: string
  tokenUsage?: {
    inputTokens?: number
    outputTokens?: number
  }
  request: ModelLogRecord
  response?: ModelLogRecord
}

export type ModelLogDaySummary = {
  date: string
  entryCount: number
}

export type ModelLogRoundPage = {
  date: string
  page: number
  pageSize: number
  total: number
  rounds: ModelLogRound[]
}

/** 模型日志统一按北京时间归档与展示 */
export const MODEL_LOG_TIMEZONE = 'Asia/Shanghai' as const

const modelLogCalendarDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: MODEL_LOG_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

export function formatModelLogCalendarDate(date: Date): string {
  return modelLogCalendarDateFormatter.format(date)
}

export function getModelLogCalendarDate(timestamp: string): string {
  if (!timestamp) return ''

  const beijingDateMatch = timestamp.match(/北京\s+(\d{4})\/(\d{2})\/(\d{2})/)
  if (beijingDateMatch) {
    return `${beijingDateMatch[1]}-${beijingDateMatch[2]}-${beijingDateMatch[3]}`
  }

  const parsed = Date.parse(timestamp)
  if (!Number.isFinite(parsed)) return ''
  return modelLogCalendarDateFormatter.format(new Date(parsed))
}

export function formatModelLogDisplayTime(timestamp: string): string {
  if (!timestamp) return '—'

  const beijingTimeMatch = timestamp.match(/北京\s+(\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2})/)
  if (beijingTimeMatch) return beijingTimeMatch[1]

  const parsed = Date.parse(timestamp)
  if (!Number.isFinite(parsed)) return timestamp

  return new Date(parsed).toLocaleString('zh-CN', {
    timeZone: MODEL_LOG_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

import { randomUUID } from 'node:crypto'
import { insertModelLogRequest, updateModelLogResponse } from './model-log-db'

/** 写入 SQLite 模型调用日志（脱敏密钥与 base64 图片） */

const SENSITIVE_KEYS = new Set([
  'authorization',
  'x-api-key',
  'apikey',
  'api_key',
  'apiKey',
])

const BASE64_DATA_URL = /^data:[^;]+;base64,/

function redactString(value: string): string {
  if (BASE64_DATA_URL.test(value)) return '***'
  return value
}

/** 脱敏密钥与 base64 图片，其余 payload 原样保留 */
function redactSecrets(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactString(value)
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item))
  }
  const obj = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(obj)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      out[key] = '***'
      continue
    }
    if (key === 'data' && typeof val === 'string' && obj.type === 'base64') {
      out[key] = '***'
      continue
    }
    out[key] = redactSecrets(val)
  }
  return out
}

export function isModelDebugEnabled() {
  return process.env.AGENT_DEBUG_MODEL !== '0'
}

export function createModelLogRequestId() {
  return randomUUID()
}

type PendingModelLogRound = {
  label: string
  iteration: number
  requestId?: string
  userQuestion?: string
  callType?: string
}

const pendingModelLogRoundsBySession = new Map<string, PendingModelLogRound>()

export function logModelRequest(label: string, meta: {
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
  if (!isModelDebugEnabled()) return
  const headers = meta.headers
    ? Object.fromEntries(
      Object.entries(meta.headers).map(([k, v]) => [
        k,
        SENSITIVE_KEYS.has(k.toLowerCase()) ? '***' : redactString(v),
      ]),
    )
    : undefined

  void insertModelLogRequest(label, {
    ...meta,
    headers,
    body: redactSecrets(meta.body),
  })

  if (meta.sessionId) {
    pendingModelLogRoundsBySession.set(meta.sessionId, {
      label,
      iteration: meta.iteration,
      requestId: meta.requestId,
      userQuestion: meta.userQuestion,
      callType: meta.callType,
    })
  }
}

export function logModelResponse(label: string, meta: {
  iteration: number
  status: number
  requestId?: string
  sessionId?: string
  userQuestion?: string
  callType?: string
  body: unknown
}) {
  if (!isModelDebugEnabled()) return
  const redactedBody = redactSecrets(meta.body)
  void updateModelLogResponse(label, {
    ...meta,
    body: redactedBody,
  })

  if (meta.sessionId) {
    const pending = pendingModelLogRoundsBySession.get(meta.sessionId)
    if (!pending || !meta.requestId || pending.requestId === meta.requestId) {
      pendingModelLogRoundsBySession.delete(meta.sessionId)
    }
  }
}

export function logModelManualAbort(sessionId: string) {
  if (!isModelDebugEnabled()) return
  const pending = pendingModelLogRoundsBySession.get(sessionId)
  if (!pending) return
  pendingModelLogRoundsBySession.delete(sessionId)
  const abortPayload = {
    finishReason: '用户手动中断',
    manualAbort: true,
    message: '用户手动中断',
    requestId: pending.requestId,
    sessionId,
    userQuestion: pending.userQuestion,
    callType: pending.callType,
  }
  void updateModelLogResponse(pending.label, {
    iteration: pending.iteration,
    status: 499,
    requestId: pending.requestId,
    sessionId,
    userQuestion: pending.userQuestion,
    callType: pending.callType,
    body: abortPayload,
  })
}

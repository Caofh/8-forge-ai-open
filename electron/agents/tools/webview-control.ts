import { BrowserWindow, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import type {
  AgentWebviewControlRequestPayload,
  AgentWebviewControlResponsePayload,
} from '../../../shared/bridge/ipc'
import { isScreenshotOverlayWindow } from '../../screenshot/window'

const DEFAULT_TIMEOUT_MS = 8_000
const MAX_TIMEOUT_MS = 30_000
const MAX_RESULT_LENGTH = 40_000
const MAX_QUEUE_LENGTH = 64

type PendingRequest = {
  resolve: (value: string) => void
  timer: ReturnType<typeof setTimeout>
  abortHandler?: () => void
  signal?: AbortSignal
}

type QueueItem = {
  action: string
  args: Record<string, unknown>
  signal?: AbortSignal
  resolve: (value: string) => void
  started: boolean
  abortHandler?: () => void
}

const pendingRequests = new Map<string, PendingRequest>()
const requestQueue: QueueItem[] = []
let queueDraining = false
let responseHandlerRegistered = false
let disposed = false

function boundedValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return value.length <= 8_000 ? value : `${value.slice(0, 8_000)}...(value truncated)`
  }
  if (value === null || typeof value !== 'object') return value
  if (depth >= 5) return '[object truncated]'
  if (seen.has(value)) return '[circular]'
  seen.add(value)

  if (Array.isArray(value)) {
    const items = value.slice(0, 120).map((item) => boundedValue(item, depth + 1, seen))
    if (value.length > items.length) items.push(`...(array truncated, total=${value.length})`)
    return items
  }

  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value).slice(0, 100)) {
    result[key] = boundedValue(item, depth + 1, seen)
  }
  const keyCount = Object.keys(value).length
  if (keyCount > Object.keys(result).length) {
    result.__truncated__ = `...(object truncated, totalKeys=${keyCount})`
  }
  return result
}

function formatResult(payload: AgentWebviewControlResponsePayload) {
  if (!payload.ok) return `Error: ${payload.error || 'webview control failed'}`

  if (typeof payload.result === 'string') {
    return payload.result.length <= MAX_RESULT_LENGTH
      ? payload.result
      : `${payload.result.slice(0, MAX_RESULT_LENGTH)}\n...(result truncated)`
  }

  try {
    const bounded = boundedValue(payload.result ?? null)
    const text = JSON.stringify(bounded, null, 2) || 'null'
    if (text.length <= MAX_RESULT_LENGTH) return text
    return `${text.slice(0, MAX_RESULT_LENGTH)}\n...(result truncated)`
  } catch (error) {
    return `Error: failed to serialize webview result: ${error instanceof Error ? error.message : String(error)}`
  }
}

function registerResponseHandler() {
  if (responseHandlerRegistered) return
  responseHandlerRegistered = true
  ipcMain.on('agent:webview-control-response', (_event, payload: AgentWebviewControlResponsePayload) => {
    const requestId = typeof payload?.id === 'string' ? payload.id : ''
    const pending = pendingRequests.get(requestId)
    if (!pending) return

    clearTimeout(pending.timer)
    if (pending.abortHandler) pending.signal?.removeEventListener('abort', pending.abortHandler)
    pendingRequests.delete(requestId)
    pending.resolve(formatResult(payload))
  })
}

function resolveTargetWindow() {
  // 排除截图 / 划词浮层：那张卡片没有渲染侧的 webview 控制逻辑，
  // 请求投进去只会等到超时（详见 isScreenshotOverlayWindow 的说明）。
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && !focused.isDestroyed() && !isScreenshotOverlayWindow(focused)) return focused
  return BrowserWindow.getAllWindows()
    .find((window) => !window.isDestroyed() && !isScreenshotOverlayWindow(window)) ?? null
}

function resolveTimeoutMs(value: unknown) {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_TIMEOUT_MS
  return Math.min(Math.max(Math.round(numeric), 1_000), MAX_TIMEOUT_MS)
}

function cleanupQueuedItem(item: QueueItem) {
  if (item.abortHandler && item.signal) {
    item.signal.removeEventListener('abort', item.abortHandler)
  }
  item.abortHandler = undefined
}

async function dispatchWebviewControlRequest(
  action: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  registerResponseHandler()

  if (disposed) return 'Error: webview control is shutting down'
  if (signal?.aborted) return 'Error: webview control aborted'

  const window = resolveTargetWindow()
  if (!window) return 'Error: no active app window'

  return await new Promise((resolve) => {
    const id = randomUUID()
    const timeoutMs = resolveTimeoutMs(args.timeoutMs)
    const payload: AgentWebviewControlRequestPayload = { id, action, args }

    const finish = (message: string) => {
      const pending = pendingRequests.get(id)
      if (!pending) return
      clearTimeout(pending.timer)
      if (pending.abortHandler) pending.signal?.removeEventListener('abort', pending.abortHandler)
      pendingRequests.delete(id)
      resolve(message)
    }

    const timer = setTimeout(() => {
      finish('Error: webview control timeout')
    }, timeoutMs)

    const abortHandler = signal
      ? () => finish('Error: webview control aborted')
      : undefined

    pendingRequests.set(id, {
      resolve,
      timer,
      abortHandler,
      signal,
    })

    if (abortHandler) signal?.addEventListener('abort', abortHandler, { once: true })

    try {
      if (window.isDestroyed() || window.webContents.isDestroyed()) {
        finish('Error: app window is destroyed')
        return
      }
      window.webContents.send('agent:webview-control-request', payload)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      finish(`Error: failed to send webview control request: ${message}`)
    }
  })
}

async function drainWebviewControlQueue() {
  if (queueDraining || disposed) return
  queueDraining = true

  try {
    while (requestQueue.length && !disposed) {
      const item = requestQueue.shift()
      if (!item) continue

      if (item.signal?.aborted) {
        cleanupQueuedItem(item)
        item.resolve('Error: webview control aborted')
        continue
      }

      item.started = true
      try {
        const result = await dispatchWebviewControlRequest(item.action, item.args, item.signal)
        item.resolve(result)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        item.resolve(`Error: failed to execute webview control request: ${message}`)
      } finally {
        cleanupQueuedItem(item)
      }
    }
  } finally {
    queueDraining = false
  }
}

export async function callWebviewControlTool(
  action: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  registerResponseHandler()

  if (disposed) return 'Error: webview control is shutting down'
  if (signal?.aborted) return 'Error: webview control aborted'
  if (requestQueue.length >= MAX_QUEUE_LENGTH) return 'Error: webview control queue is full'

  return await new Promise((resolve) => {
    const item: QueueItem = {
      action,
      args,
      signal,
      resolve,
      started: false,
    }

    if (signal) {
      item.abortHandler = () => {
        if (item.started) return
        const index = requestQueue.indexOf(item)
        if (index >= 0) requestQueue.splice(index, 1)
        cleanupQueuedItem(item)
        resolve('Error: webview control aborted')
      }
      signal.addEventListener('abort', item.abortHandler, { once: true })
    }

    requestQueue.push(item)
    void drainWebviewControlQueue()
  })
}

export function disposeWebviewControl() {
  if (disposed) return
  disposed = true

  for (const pending of pendingRequests.values()) {
    clearTimeout(pending.timer)
    if (pending.abortHandler) pending.signal?.removeEventListener('abort', pending.abortHandler)
    pending.resolve('Error: webview control is shutting down')
  }
  pendingRequests.clear()

  while (requestQueue.length) {
    const item = requestQueue.shift()
    if (!item) continue
    cleanupQueuedItem(item)
    item.resolve('Error: webview control is shutting down')
  }
  queueDraining = false
}

export function getWebviewControlDiagnostics() {
  return {
    queueLength: requestQueue.length,
    pendingRequestCount: pendingRequests.size,
    disposed,
  }
}

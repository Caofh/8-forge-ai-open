import { BrowserWindow, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import type {
  AgentTerminalControlRequestPayload,
  AgentTerminalControlResponsePayload,
} from '../../../shared/bridge/ipc'
import { isScreenshotOverlayWindow } from '../../screenshot/window'

const DEFAULT_TIMEOUT_MS = 8_000
const MAX_TIMEOUT_MS = 30_000
const MAX_RESULT_LENGTH = 60_000

type PendingRequest = {
  resolve: (value: string) => void
  timer: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  abortHandler?: () => void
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

function formatResult(payload: AgentTerminalControlResponsePayload) {
  if (!payload.ok) return `Error: ${payload.error || 'terminal control failed'}`

  const text = typeof payload.result === 'string'
    ? payload.result
    : JSON.stringify(payload.result ?? null, null, 2)

  if (text.length <= MAX_RESULT_LENGTH) return text
  return `${text.slice(0, MAX_RESULT_LENGTH)}\n...(result truncated)`
}

function registerResponseHandler() {
  if (responseHandlerRegistered) return
  responseHandlerRegistered = true
  ipcMain.on('agent:terminal-control-response', (_event, payload: AgentTerminalControlResponsePayload) => {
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
  // 排除截图 / 划词浮层：那张卡片没有渲染侧的终端控制逻辑，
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
  if (item.abortHandler && item.signal) item.signal.removeEventListener('abort', item.abortHandler)
  item.abortHandler = undefined
}

async function dispatchTerminalControlRequest(
  action: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  registerResponseHandler()
  if (signal?.aborted) return 'Error: terminal control aborted'

  const window = resolveTargetWindow()
  if (!window) return 'Error: no active app window'

  return await new Promise((resolve) => {
    const id = randomUUID()
    const timeoutMs = resolveTimeoutMs(args.timeoutMs)
    const payload: AgentTerminalControlRequestPayload = { id, action, args }

    const finish = (message: string) => {
      const pending = pendingRequests.get(id)
      if (!pending) return
      clearTimeout(pending.timer)
      if (pending.abortHandler) pending.signal?.removeEventListener('abort', pending.abortHandler)
      pendingRequests.delete(id)
      resolve(message)
    }

    const timer = setTimeout(() => finish('Error: terminal control timeout'), timeoutMs)
    const abortHandler = signal ? () => finish('Error: terminal control aborted') : undefined

    pendingRequests.set(id, { resolve, timer, signal, abortHandler })
    if (abortHandler) signal?.addEventListener('abort', abortHandler, { once: true })

    try {
      if (window.isDestroyed() || window.webContents.isDestroyed()) {
        finish('Error: app window is destroyed')
        return
      }
      window.webContents.send('agent:terminal-control-request', payload)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      finish(`Error: failed to send terminal control request: ${message}`)
    }
  })
}

async function drainTerminalControlQueue() {
  if (queueDraining) return
  queueDraining = true

  try {
    while (requestQueue.length) {
      const item = requestQueue.shift()
      if (!item) continue

      if (item.signal?.aborted) {
        cleanupQueuedItem(item)
        item.resolve('Error: terminal control aborted')
        continue
      }

      item.started = true
      try {
        item.resolve(await dispatchTerminalControlRequest(item.action, item.args, item.signal))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        item.resolve(`Error: failed to execute terminal control request: ${message}`)
      } finally {
        cleanupQueuedItem(item)
      }
    }
  } finally {
    queueDraining = false
  }
}

export function registerTerminalControlTool() {
  registerResponseHandler()
}

export async function callTerminalControlTool(
  action: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  registerResponseHandler()
  if (signal?.aborted) return 'Error: terminal control aborted'

  return await new Promise((resolve) => {
    const item: QueueItem = { action, args, signal, resolve, started: false }

    if (signal) {
      item.abortHandler = () => {
        if (item.started) return
        const index = requestQueue.indexOf(item)
        if (index >= 0) requestQueue.splice(index, 1)
        cleanupQueuedItem(item)
        resolve('Error: terminal control aborted')
      }
      signal.addEventListener('abort', item.abortHandler, { once: true })
    }

    requestQueue.push(item)
    void drainTerminalControlQueue()
  })
}

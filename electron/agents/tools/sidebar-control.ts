import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import type {
  AgentSidebarControlRequestPayload,
  AgentSidebarControlResponsePayload,
} from '../../../shared/bridge/ipc'
import { isScreenshotOverlayWindow } from '../../screenshot/window'

const DEFAULT_TIMEOUT_MS = 30_000
const SUBCONVERSATION_TIMEOUT_MS = 20 * 60 * 1_000
const MAX_TIMEOUT_MS = 120_000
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
const threadWebContents = new Map<string, WebContents>()
let queueDraining = false
let responseHandlerRegistered = false

function formatResult(payload: AgentSidebarControlResponsePayload) {
  if (!payload.ok) return `Error: ${payload.error || 'sidebar control failed'}`
  const text = typeof payload.result === 'string'
    ? payload.result
    : JSON.stringify(payload.result ?? null, null, 2)
  return text.length <= MAX_RESULT_LENGTH
    ? text
    : `${text.slice(0, MAX_RESULT_LENGTH)}\n...(result truncated)`
}

function registerResponseHandler() {
  if (responseHandlerRegistered) return
  responseHandlerRegistered = true
  ipcMain.on('agent:sidebar-control-response', (_event, payload: AgentSidebarControlResponsePayload) => {
    const requestId = typeof payload?.id === 'string' ? payload.id : ''
    const pending = pendingRequests.get(requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    if (pending.abortHandler) pending.signal?.removeEventListener('abort', pending.abortHandler)
    pendingRequests.delete(requestId)
    pending.resolve(formatResult(payload))
  })
}

function stringArg(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function liveWebContents(contents?: WebContents) {
  return contents && !contents.isDestroyed() ? contents : null
}

function resolveTargetWebContents(args: Record<string, unknown>) {
  const targetThreadId = stringArg(args.targetThreadId)
  if (targetThreadId) {
    const registered = liveWebContents(threadWebContents.get(targetThreadId))
    if (registered) return registered
    threadWebContents.delete(targetThreadId)
  }

  /*
   * 跳过截图 / 划词浮层：那张小卡片没有渲染侧的 sidebar control 处理逻辑，
   * 请求投进去只会一直等到超时（详见 isScreenshotOverlayWindow 的说明）。
   * 用户从「问AI」里说「打开侧边栏终端」时，焦点就在卡片上 —— 必须落到主窗口。
   */
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && !focused.isDestroyed() && !focused.webContents.isDestroyed()
    && !isScreenshotOverlayWindow(focused)) {
    return focused.webContents
  }
  return BrowserWindow.getAllWindows()
    .find((window) => !window.isDestroyed() && !window.webContents.isDestroyed()
      && !isScreenshotOverlayWindow(window))
    ?.webContents ?? null
}

function resolveTimeoutMs(value: unknown, action: string) {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return action === 'open_subconversation' ? SUBCONVERSATION_TIMEOUT_MS : DEFAULT_TIMEOUT_MS
  }
  const maxTimeout = action === 'open_subconversation' ? SUBCONVERSATION_TIMEOUT_MS : MAX_TIMEOUT_MS
  return Math.min(Math.max(Math.round(numeric), 1_000), maxTimeout)
}

function cleanupQueuedItem(item: QueueItem) {
  if (item.abortHandler && item.signal) item.signal.removeEventListener('abort', item.abortHandler)
  item.abortHandler = undefined
}

async function dispatchSidebarControlRequest(
  action: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  registerResponseHandler()
  if (signal?.aborted) return 'Error: sidebar control aborted'
  const targetWebContents = resolveTargetWebContents(args)
  if (!targetWebContents) return 'Error: no active app window'

  return await new Promise((resolve) => {
    const id = randomUUID()
    const payload: AgentSidebarControlRequestPayload = { id, action, args }
    const finish = (message: string) => {
      const pending = pendingRequests.get(id)
      if (!pending) return
      clearTimeout(pending.timer)
      if (pending.abortHandler) pending.signal?.removeEventListener('abort', pending.abortHandler)
      pendingRequests.delete(id)
      resolve(message)
    }
    const timer = setTimeout(() => finish('Error: sidebar control timeout'), resolveTimeoutMs(args.timeoutMs, action))
    const abortHandler = signal ? () => finish('Error: sidebar control aborted') : undefined
    pendingRequests.set(id, { resolve, timer, signal, abortHandler })
    if (abortHandler) signal?.addEventListener('abort', abortHandler, { once: true })

    try {
      if (targetWebContents.isDestroyed()) {
        finish('Error: app window is destroyed')
        return
      }
      targetWebContents.send('agent:sidebar-control-request', payload)
    } catch (error) {
      finish(`Error: failed to send sidebar control request: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}

async function drainSidebarControlQueue() {
  if (queueDraining) return
  queueDraining = true
  try {
    while (requestQueue.length) {
      const item = requestQueue.shift()
      if (!item) continue
      if (item.signal?.aborted) {
        cleanupQueuedItem(item)
        item.resolve('Error: sidebar control aborted')
        continue
      }
      item.started = true
      try {
        item.resolve(await dispatchSidebarControlRequest(item.action, item.args, item.signal))
      } catch (error) {
        item.resolve(`Error: failed to execute sidebar control request: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        cleanupQueuedItem(item)
      }
    }
  } finally {
    queueDraining = false
  }
}

export function registerSidebarControlTool() {
  registerResponseHandler()
}

export function registerSidebarControlThread(threadId: string, sender: WebContents) {
  const id = threadId.trim()
  if (!id || sender.isDestroyed() || threadWebContents.get(id) === sender) return
  threadWebContents.set(id, sender)
  sender.once('destroyed', () => {
    if (threadWebContents.get(id) === sender) threadWebContents.delete(id)
  })
}

export async function callSidebarControlTool(
  action: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  registerResponseHandler()
  if (signal?.aborted) return 'Error: sidebar control aborted'
  return await new Promise((resolve) => {
    const item: QueueItem = { action, args, signal, resolve, started: false }
    if (signal) {
      item.abortHandler = () => {
        if (item.started) return
        const index = requestQueue.indexOf(item)
        if (index >= 0) requestQueue.splice(index, 1)
        cleanupQueuedItem(item)
        resolve('Error: sidebar control aborted')
      }
      signal.addEventListener('abort', item.abortHandler, { once: true })
    }
    requestQueue.push(item)
    void drainSidebarControlQueue()
  })
}

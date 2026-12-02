import { BrowserWindow } from 'electron'
import type { RuntimeEvent, RuntimeEventKind } from '../../../shared/runtime/events'
import type { TurnItem } from '../../../shared/runtime/items'
import { appendRuntimeEvent } from './event-store'
import { runtimeEventBus } from './event-bus'

export type RuntimeEventDraft = Omit<RuntimeEvent, 'seq' | 'timestamp'> & {
  timestamp?: string
}

/** 先落盘 events.jsonl，再 fan-out（SSE / IPC 订阅方均可重放）。 */
export function recordRuntimeEvent(draft: RuntimeEventDraft): RuntimeEvent {
  const event = appendRuntimeEvent(draft.threadId, draft)
  runtimeEventBus.publish(event)
  return event
}

/**
 * 渲染进程事件下发器：把「每个 chunk 一次 IPC」合并为「定时/定量批量一次 IPC」。
 *
 * 背景：流式输出时每个 token 都会走一次 recordRuntimeEvent → publishToRenderer。
 * 模型分片密集时可达 80+ 次/秒，每次都单独 webContents.send 一遍，
 * 主进程要为每个事件做一次结构化克隆 + IPC 消息排队，渲染进程也被迫高频进入
 * Vue 响应式更新与重渲染，最终两边事件循环都被打满 → 界面看起来「什么都点不了」。
 *
 * 这里与 event-writer.ts 的落盘策略保持一致（内存缓冲 + 定时/定量 flush），
 * 只对「IPC 下发」这一可延迟的部分做合并：
 *  - 不改变事件内容与顺序（同一批次内仍按 seq 顺序推送）；
 *  - 渲染层 stream.ts 已有 `event.seq <= lastSeq` 去重与 `agent:load-runtime-events`
 *    的补齐(catchUp)逻辑，因此批量下发不会丢事件、也不会乱序；
 *  - `turn_*` / `error` 这类决定 UI 状态切换的边界事件仍立即下发，避免延迟破坏交互时序。
 */

const IPC_FLUSH_INTERVAL_MS = 50
const IPC_MAX_BUFFER = 64

/** 立即下发、不参与合并的事件类型：它们代表回合边界，延迟会让「停止/开始」反馈发飘。 */
const IMMEDIATE_KINDS = new Set<RuntimeEventKind>([
  'turn_started',
  'turn_completed',
  'turn_failed',
  'turn_aborted',
  'error',
  'tool_call_started',
  'tool_call_finished',
  'item_completed',
])

function sendEventsToRenderers(events: RuntimeEvent[]) {
  if (!events.length) return
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    for (const event of events) {
      win.webContents.send('agent:runtime-event', event)
    }
  }
}

class RendererEventPublisher {
  private buffer: RuntimeEvent[] = []
  private timer: ReturnType<typeof setTimeout> | null = null

  publish(event: RuntimeEvent): void {
    if (IMMEDIATE_KINDS.has(event.kind)) {
      // 先把已缓冲的 delta 冲出去，保证边界事件之前的增量不会滞后到它之后。
      this.flush()
      sendEventsToRenderers([event])
      return
    }

    this.buffer.push(event)
    if (this.buffer.length >= IPC_MAX_BUFFER) {
      this.flush()
      return
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null
        this.flush()
      }, IPC_FLUSH_INTERVAL_MS)
    }
  }

  /** 立即把缓冲的增量事件下发（幂等）。 */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const batch = this.buffer
    this.buffer = []
    sendEventsToRenderers(batch)
  }
}

let rendererEventPublisher: RendererEventPublisher | null = null

export function publishToRenderer(event: RuntimeEvent) {
  if (!rendererEventPublisher) rendererEventPublisher = new RendererEventPublisher()
  rendererEventPublisher.publish(event)
}

/** 把缓冲中的增量事件立即下发（进程退出前、或需要完全同步时调用）。 */
export function flushRendererEvents() {
  rendererEventPublisher?.flush()
}

export function wireRuntimeIpcPublisher() {
  return runtimeEventBus.subscribe(publishToRenderer)
}

export function recordTurnStarted(threadId: string, turnId: string) {
  return recordRuntimeEvent({ kind: 'turn_started', threadId, turnId })
}

export function recordTurnCompleted(threadId: string, turnId: string) {
  return recordRuntimeEvent({ kind: 'turn_completed', threadId, turnId })
}

export function recordTurnFailed(threadId: string, turnId: string, message: string) {
  return recordRuntimeEvent({
    kind: 'turn_failed',
    threadId,
    turnId,
    detail: { message },
  })
}

export function recordTurnAborted(threadId: string, turnId: string) {
  return recordRuntimeEvent({ kind: 'turn_aborted', threadId, turnId })
}

export function recordTextDelta(
  kind: 'assistant_text_delta' | 'assistant_reasoning_delta',
  threadId: string,
  turnId: string,
  itemId: string,
  fragment: string,
  item: TurnItem,
) {
  return recordRuntimeEvent({
    kind,
    threadId,
    turnId,
    itemId,
    item,
  })
}

export function recordItemCompleted(
  threadId: string,
  turnId: string,
  itemId: string,
  item: TurnItem,
) {
  return recordRuntimeEvent({
    kind: 'item_completed',
    threadId,
    turnId,
    itemId,
    item,
  })
}

export function recordToolStarted(
  threadId: string,
  turnId: string,
  itemId: string,
  toolName: string,
  toolInput: string,
) {
  return recordRuntimeEvent({
    kind: 'tool_call_started',
    threadId,
    turnId,
    itemId,
    detail: { toolName, toolInput },
  })
}

export function recordToolFinished(
  threadId: string,
  turnId: string,
  itemId: string,
  toolName: string,
  toolOutput: string,
) {
  return recordRuntimeEvent({
    kind: 'tool_call_finished',
    threadId,
    turnId,
    itemId,
    detail: { toolName, toolOutput },
  })
}

export function recordPipelineStage(
  threadId: string,
  turnId: string,
  stage: string,
  detail?: Record<string, unknown>,
) {
  return recordRuntimeEvent({
    kind: 'pipeline_stage',
    threadId,
    turnId,
    detail: { ...detail, stage },
  })
}

export function recordUsage(
  threadId: string,
  turnId: string,
  usage: { inputTokens?: number; outputTokens?: number },
) {
  return recordRuntimeEvent({
    kind: 'usage',
    threadId,
    turnId,
    detail: usage,
  })
}

export function recordError(threadId: string, turnId: string | undefined, message: string) {
  return recordRuntimeEvent({
    kind: 'error',
    threadId,
    turnId,
    detail: { message },
  })
}

export function recordHeartbeat(threadId: string, seq?: number) {
  return recordRuntimeEvent({
    kind: 'heartbeat',
    threadId,
    detail: seq !== undefined ? { lastSeq: seq } : undefined,
  })
}

export function isDeltaKind(kind: RuntimeEventKind): boolean {
  return kind === 'assistant_text_delta' || kind === 'assistant_reasoning_delta'
}

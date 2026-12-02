import type { RuntimeEvent } from '@shared/runtime/events'
import type { ThreadDeltaEvent } from '@shared/runtime/delta'

/**
 * 将 RuntimeEvent（SSE 协议层）映射为 Renderer 内部 ThreadDeltaEvent。
 * 流式 delta 走 onDeltas；完成态 item 由会话 reload 承担，避免重复渲染。
 */
export function mapRuntimeEventToDelta(event: RuntimeEvent): ThreadDeltaEvent | null {
  if (!event.turnId) return null

  switch (event.kind) {
    case 'assistant_text_delta':
      return {
        kind: 'agent_message',
        text: extractItemText(event),
        seq: event.seq,
        threadId: event.threadId,
        turnId: event.turnId,
      }
    case 'assistant_reasoning_delta':
      return {
        kind: 'agent_reasoning',
        text: extractItemText(event),
        seq: event.seq,
        threadId: event.threadId,
        turnId: event.turnId,
      }
    default:
      return null
  }
}

export function mapRuntimeEventsToDeltas(events: RuntimeEvent[]): ThreadDeltaEvent[] {
  const deltas: ThreadDeltaEvent[] = []
  for (const event of events) {
    const delta = mapRuntimeEventToDelta(event)
    if (delta) deltas.push(delta)
  }
  return coalesceDeltas(deltas)
}

function extractItemText(event: RuntimeEvent): string {
  const item = event.item
  if (item && 'text' in item && typeof item.text === 'string') {
    return item.text
  }
  return ''
}

/** 合并同 kind 的连续 delta，减少 UI 刷新次数 */
function coalesceDeltas(deltas: ThreadDeltaEvent[]): ThreadDeltaEvent[] {
  if (!deltas.length) return []
  const out: ThreadDeltaEvent[] = []
  let current = { ...deltas[0], text: deltas[0].text }

  for (let i = 1; i < deltas.length; i++) {
    const next = deltas[i]
    if (next.kind === current.kind && next.turnId === current.turnId) {
      current.text += next.text
      current.seq = next.seq
    } else {
      out.push(current)
      current = { ...next, text: next.text }
    }
  }
  out.push(current)
  return out
}

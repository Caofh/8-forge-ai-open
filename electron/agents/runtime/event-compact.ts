import type { RuntimeEvent } from '../../../shared/runtime/events'
import type { TurnItem, TextTurnItem } from '../../../shared/runtime/items'

const STREAM_DELTA_KINDS = new Set<RuntimeEvent['kind']>([
  'assistant_reasoning_delta',
  'assistant_text_delta',
])

function deltaText(event: RuntimeEvent): string {
  const item = event.item
  if (item && 'text' in item && typeof item.text === 'string') {
    return item.text
  }
  return ''
}

function mergeDeltaTarget(event: RuntimeEvent, fragment: string): RuntimeEvent {
  const item = event.item
  if (item && 'text' in item) {
    const textItem = item as TextTurnItem
    return {
      ...event,
      item: { ...textItem, text: textItem.text + fragment },
    }
  }
  return event
}

function slimDeltaItem(event: RuntimeEvent): RuntimeEvent {
  if (!event.item || !('text' in event.item)) return event
  const item = event.item as TextTurnItem
  return {
    ...event,
    item: {
      id: item.id,
      threadId: item.threadId,
      turnId: item.turnId,
      kind: item.kind,
      status: item.status,
      createdAt: item.createdAt,
      text: item.text,
    } satisfies TurnItem,
  }
}

function canMergeDelta(prev: RuntimeEvent, next: RuntimeEvent): boolean {
  return (
    STREAM_DELTA_KINDS.has(prev.kind)
    && prev.kind === next.kind
    && prev.turnId === next.turnId
    && prev.itemId === next.itemId
    && prev.threadId === next.threadId
  )
}

/** 合并连续同 item 的 streaming delta，减少 events.jsonl 行数 */
export function coalesceRuntimeEvents(events: RuntimeEvent[]): RuntimeEvent[] {
  const out: RuntimeEvent[] = []

  for (const raw of events) {
    const event = slimDeltaItem(raw)
    const prev = out[out.length - 1]

    if (prev && canMergeDelta(prev, event)) {
      const fragment = deltaText(event)
      out[out.length - 1] = {
        ...mergeDeltaTarget(prev, fragment),
        timestamp: event.timestamp,
      }
      continue
    }

    out.push(event)
  }

  return out
}

export function renumberEventsSequential(events: RuntimeEvent[]): RuntimeEvent[] {
  return events.map((event, index) => ({ ...event, seq: index + 1 }))
}

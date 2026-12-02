import type { TurnItem } from './items'

/**
 * 运行时对外标准事件 vocabulary（SSE / events.jsonl）。
 * 当前实现使用子集；其余 kind 预留扩展位。
 */
export type RuntimeEventKind =
  // thread
  | 'thread_created'
  | 'thread_updated'
  // turn lifecycle
  | 'turn_started'
  | 'turn_completed'
  | 'turn_failed'
  | 'turn_aborted'
  | 'turn_steered'
  // item / streaming
  | 'item_created'
  | 'item_updated'
  | 'item_completed'
  | 'assistant_text_delta'
  | 'assistant_reasoning_delta'
  // tools
  | 'tool_call_ready'
  | 'tool_call_started'
  | 'tool_call_finished'
  | 'tool_result_upload_wait'
  | 'tool_storm_suppressed'
  | 'tool_catalog_changed'
  // approval
  | 'approval_requested'
  | 'approval_resolved'
  // user input
  | 'user_input_requested'
  | 'user_input_resolved'
  // compaction
  | 'compaction_started'
  | 'compaction_completed'
  // goals / todos
  | 'goal_updated'
  | 'goal_cleared'
  | 'todos_updated'
  | 'todos_cleared'
  // observability
  | 'pipeline_stage'
  | 'usage'
  | 'error'
  | 'heartbeat'

export type PipelineStage =
  | 'setup'
  | 'pre_start'
  | 'post_start'
  | 'input_received'
  | 'input_cached'
  | 'input_routed'
  | 'input_compressed'
  | 'input_remembered'
  | 'pre_send'
  | 'post_send'
  | 'response_received'

export interface RuntimeEventBase {
  seq: number
  timestamp: string
  threadId: string
  turnId?: string
  itemId?: string
}

export interface RuntimeEvent extends RuntimeEventBase {
  kind: RuntimeEventKind
  /** item 快照（delta 事件携带增量片段） */
  item?: TurnItem
  /** 结构化附加字段，如 pipeline_stage / usage / error */
  detail?: Record<string, unknown>
}

/** SSE 线格式：id / event / data，便于后续 HTTP 端点复用 */
export function formatSseFrame(event: RuntimeEvent): string {
  const lines = [
    `id: ${event.seq}`,
    `event: ${event.kind}`,
    `data: ${JSON.stringify(event)}`,
    '',
    '',
  ]
  return lines.join('\n')
}

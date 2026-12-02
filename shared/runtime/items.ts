/** 持久化对话内容单元（落盘粒度），与 RuntimeEvent 的变化通知分离。 */

export type TurnItemKind =
  | 'user_message'
  | 'assistant_text'
  | 'assistant_reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'approval'
  | 'user_input'
  | 'compaction'
  | 'review'
  | 'error'

export type TurnItemStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface TurnItemBase {
  id: string
  threadId: string
  turnId: string
  kind: TurnItemKind
  status: TurnItemStatus
  createdAt: string
  finishedAt?: string
}

export interface TextTurnItem extends TurnItemBase {
  kind: 'assistant_text' | 'assistant_reasoning' | 'user_message'
  text: string
}

export interface ToolCallTurnItem extends TurnItemBase {
  kind: 'tool_call'
  toolName: string
  toolInput: string
}

export interface ToolResultTurnItem extends TurnItemBase {
  kind: 'tool_result'
  toolName: string
  toolInput: string
  toolOutput: string
}

export interface ErrorTurnItem extends TurnItemBase {
  kind: 'error'
  message: string
}

export type TurnItem =
  | TextTurnItem
  | ToolCallTurnItem
  | ToolResultTurnItem
  | ErrorTurnItem
  | TurnItemBase

export function makeTextItem(
  params: Pick<TurnItemBase, 'id' | 'threadId' | 'turnId' | 'kind' | 'status'> & {
    text: string
    createdAt?: string
    finishedAt?: string
  },
): TextTurnItem {
  return {
    id: params.id,
    threadId: params.threadId,
    turnId: params.turnId,
    kind: params.kind as TextTurnItem['kind'],
    status: params.status,
    createdAt: params.createdAt ?? new Date().toISOString(),
    finishedAt: params.finishedAt,
    text: params.text,
  }
}

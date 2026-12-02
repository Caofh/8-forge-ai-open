/** Renderer 内部简化流式事件，由 RuntimeEvent 映射而来。 */

export type ThreadDeltaKind = 'agent_message' | 'agent_reasoning'

export interface ThreadDeltaEvent {
  kind: ThreadDeltaKind
  text: string
  seq: number
  threadId: string
  turnId: string
}

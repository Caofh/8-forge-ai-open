/** 模型 adapter 产出的流式片段，agent loop 内部消费，不直接推前端。 */

export type ModelStreamChunk =
  | { kind: 'assistant_text_delta'; text: string }
  | { kind: 'assistant_reasoning_delta'; text: string }
  | { kind: 'tool_call_delta'; callId: string; name?: string; argsFragment: string }
  | { kind: 'tool_call_complete'; callId: string; name: string; args: string }
  | { kind: 'usage'; inputTokens?: number; outputTokens?: number }
  | { kind: 'completed' }
  | { kind: 'error'; message: string }

export type ModelStreamHandler = (chunk: ModelStreamChunk) => void

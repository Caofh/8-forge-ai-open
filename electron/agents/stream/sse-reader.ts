/**
 * 解析 HTTP 响应体中的 SSE 行（OpenAI / Anthropic 等兼容格式）。
 *
 * diagnostics 是故障排查的一部分：不能把坏包静默吞掉，否则无法区分
 * 上游返回空内容和客户端解析器丢弃了响应。
 */
export interface SseReaderDiagnostics {
  rawChunkCount: number
  parsedChunkCount: number
  sseParseErrors: number
  rawChunks: string[]
  rawChunksTruncated: boolean
}

const MAX_RECORDED_RAW_CHUNK_BYTES = 64 * 1024

function recordRawChunk(diagnostics: SseReaderDiagnostics | undefined, payload: string) {
  if (!diagnostics) return
  diagnostics.rawChunkCount += 1
  const currentBytes = diagnostics.rawChunks.reduce((sum, chunk) => sum + chunk.length, 0)
  if (currentBytes + payload.length <= MAX_RECORDED_RAW_CHUNK_BYTES) {
    diagnostics.rawChunks.push(payload)
  } else {
    diagnostics.rawChunksTruncated = true
  }
}

function recordParsedChunk(diagnostics: SseReaderDiagnostics | undefined) {
  if (diagnostics) diagnostics.parsedChunkCount += 1
}

function recordParseError(diagnostics: SseReaderDiagnostics | undefined, payload: string, error: unknown) {
  if (diagnostics) diagnostics.sseParseErrors += 1
  console.warn('[sse-reader] malformed payload:', payload, error)
}

export async function* readSseJsonPayloads(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  diagnostics?: SseReaderDiagnostics,
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      if (signal?.aborted) return
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split('\n')
      buffer = parts.pop() ?? ''

      for (const raw of parts) {
        const line = raw.trimEnd()
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        recordRawChunk(diagnostics, payload)
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>
          recordParsedChunk(diagnostics)
          yield parsed
        } catch (error) {
          recordParseError(diagnostics, payload, error)
        }
      }
    }

    const tail = buffer.trim()
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim()
      if (payload && payload !== '[DONE]') {
        recordRawChunk(diagnostics, payload)
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>
          recordParsedChunk(diagnostics)
          yield parsed
        } catch (error) {
          recordParseError(diagnostics, payload, error)
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * Anthropic Messages API 使用 event: / data: 双行格式。
 */
export async function* readAnthropicSseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  diagnostics?: SseReaderDiagnostics,
): AsyncGenerator<{ event: string; data: Record<string, unknown> }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let pendingEvent = 'message'

  try {
    while (true) {
      if (signal?.aborted) return
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split('\n')
      buffer = parts.pop() ?? ''

      for (const raw of parts) {
        const line = raw.trimEnd()
        if (line.startsWith('event:')) {
          pendingEvent = line.slice(6).trim()
          continue
        }
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload) continue
        recordRawChunk(diagnostics, payload)
        try {
          const data = JSON.parse(payload) as Record<string, unknown>
          recordParsedChunk(diagnostics)
          yield { event: pendingEvent, data }
        } catch (error) {
          recordParseError(diagnostics, payload, error)
        }
        pendingEvent = 'message'
      }
    }
  } finally {
    reader.releaseLock()
  }
}

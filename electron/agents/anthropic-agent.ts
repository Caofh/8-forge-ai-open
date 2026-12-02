import { AgentErrors } from '../../shared/agents/errors'
import {
  buildAnthropicUserContent,
  KEEP_RECENT_IMAGE_TURNS,
  KEEP_RECENT_SLASH_CONTENT_TURNS,
  recentUserMessageIndices,
} from '../../shared/agents/attachments'
import type { AgentTrustDepth, ChatMessage, ChatResult, ModelProfile } from '../../shared/agents/types'
import { modelReasoningEffortParam, parseModelRequestParams } from '../../shared/agents/types'
import type { AgentModelLogContext, AgentRuntimeHooks } from '../../shared/agents/runtime-hooks'
import type { ModelStreamHandler } from '../../shared/runtime/chunks'
import { ANTHROPIC_AGENT_TOOLS, buildAgentSystemPrompt, buildAgentVolatileContext, type AgentPromptLocale } from '../../shared/agents/tools'
import { parseTextToolCalls, stripTextToolCalls } from '../../shared/agents/text-tool-call'
import { getAgentProjectContext } from './project-context'
import { buildAnthropicMessagesUrl } from './url'
import { agentFetch, httpStatusLabel } from './http'
import { serializeRequestJson } from './request-body'
import { createModelLogRequestId, logModelRequest, logModelResponse } from './model-logger'
import { toToolRun } from './tools/executor'
import { loadEnabledSkillCatalog, loadRelevantSkillSlices } from './skill-loader'
import { listAgentWorkflowCatalog } from '../workflow/catalog'
import { listAgentDataRecordCatalog, getDataRecordsRevision } from './data-record-storage'
import { loadAgentConfig } from './storage'
import { mcpService } from './mcp-service'
import { readAnthropicSseEvents, type SseReaderDiagnostics } from './stream/sse-reader'
import { MAX_TOOL_ITERATIONS, TOOL_LIMIT_SUMMARY_USER_MESSAGE } from '../../shared/agents/tool-loop'
import { buildUserSupplementContent, USER_FINISH_NOW_MESSAGE } from '../../shared/agents/user-injection'
import { agentAskTimeoutTurnNote, isAgentAskTimeoutOutput } from '../../shared/agents/ask-user'
import { runToolCallsInOrder } from './tools/batch-runner'
import { resolveMessageBudgetTokens } from '../../shared/agents/context-budget'
import { describePrune, pruneAnthropicMessages } from './context-pruner'

const FINAL_ANSWER_RETRY_USER_MESSAGE =
  'Please provide the final answer now in clear natural language. Do not call tools. '
  + 'Use the completed tool results above and answer the user directly.'

function createSseReaderDiagnostics(): SseReaderDiagnostics {
  return {
    rawChunkCount: 0,
    parsedChunkCount: 0,
    sseParseErrors: 0,
    rawChunks: [],
    rawChunksTruncated: false,
  }
}

const APPROVAL_REQUIRED_TOOLS = new Set([
  'run_command',
  'open_terminal',
  // 一次工作流执行会连带跑它里面的 tool 节点（命令、终端、推送…），
  // 因此在「每次询问」信任级别下先确认一次，而不是逐节点弹窗。
  'run_workflow',
  // 工作流库的写操作：改了就是改用户的资产（删除更是不可恢复），
  // 因此在「每次询问」级别下与写文件同等对待；读取不需要确认。
  'create_workflow',
  'update_workflow',
  'delete_workflow',
  // 定时任务同理：创建 / 修改 / 删除都会在后台留下会「自己跑起来」的东西，
  // 属于对用户资产的写操作；读取不需要确认。
  'create_scheduled_task',
  'update_scheduled_task',
  'delete_scheduled_task',
  // 文档的写操作同理：改的是用户存在「文档-写作」里的正文，删除不可恢复；
  // 读取（read_document）是只读，不需要确认。
  'create_document',
  'update_document',
  'delete_document',
  'terminal_write',
  'sidebar_control',
  'sidebar_open_terminal',
  'sidebar_open_subconversation',
  'sidebar_open_browser',
  'sidebar_open_file_parser',
  'web_search',
  'baidu_search',
  'write_file',
  'write',
  'create_file',
  'overwrite_file',
  'search_replace',
  'replace_in_file',
  'edit_file',
  'edit',
  'modify_file',
  'patch_file',
])

function toolRequiresApproval(name: string) {
  return APPROVAL_REQUIRED_TOOLS.has(name)
}

const ANTHROPIC_REASONING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 32000,
}

function anthropicModelParams(model: ModelProfile): Record<string, unknown> {
  const requestParams = parseModelRequestParams(model)
  const reasoningEffort = modelReasoningEffortParam(model)
  const budget = reasoningEffort ? ANTHROPIC_REASONING_BUDGETS[reasoningEffort] : undefined
  const reasoningParams = budget
    ? {
        thinking: { type: 'enabled', budget_tokens: budget },
        max_tokens: Math.max(4096, budget + 1024),
      }
    : { max_tokens: 4096 }

  return { ...reasoningParams, ...requestParams }
}

async function ensureToolApproved(
  trustDepth: AgentTrustDepth,
  runtime: AgentRuntimeHooks | undefined,
  id: string,
  name: string,
  input: string,
  signal?: AbortSignal,
) {
  if (trustDepth !== 'ask' || !toolRequiresApproval(name)) return true
  return await runtime?.onApprovalRequested?.({ id, toolName: name, toolInput: input }, signal) === true
}

type AnthropicTextBlock = { type: 'text'; text: string }
type AnthropicThinkingBlock = { type: 'thinking'; thinking: string }
type AnthropicImageBlock = {
  type: 'image'
  source: { type: 'base64'; media_type: string; data: string }
}
type AnthropicToolUseBlock = {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}
type AnthropicToolResultBlock = {
  type: 'tool_result'
  tool_use_id: string
  content: string
}

type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicThinkingBlock
  | AnthropicImageBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock

type AnthropicMessage =
  | { role: 'user'; content: string | AnthropicContentBlock[] }
  | { role: 'assistant'; content: string | AnthropicContentBlock[] }

function toAnthropicMessages(messages: ChatMessage[]): AnthropicMessage[] {
  const imageTurnIndices = recentUserMessageIndices(
    messages,
    KEEP_RECENT_IMAGE_TURNS,
    (message) => Boolean(message.attachments?.some((a) => a.kind === 'image')),
  )
  const chipContentIndices = recentUserMessageIndices(
    messages,
    KEEP_RECENT_SLASH_CONTENT_TURNS,
    (message) => Boolean(message.slashChips?.some((chip) => Boolean(chip.content))),
  )

  return messages
    .map((m, index) => ({ message: m, index }))
    .filter(({ message }) => message.role !== 'system')
    .map(({ message, index }) => {
      if (message.role === 'user') {
        return {
          role: 'user' as const,
          content: buildAnthropicUserContent(message, {
            ...(imageTurnIndices.has(index) ? {} : { images: 'omit' as const }),
            // 引入内容只在最近两轮带正文（同 OpenAI 侧）。
            ...(chipContentIndices.has(index) ? {} : { chipContent: 'omit' as const }),
          }),
        }
      }
      return { role: 'assistant' as const, content: message.content }
    })
}

function latestUserText(messages: ChatMessage[]): string {
  return [...messages].reverse().find((message) => message.role === 'user')?.content ?? ''
}

function isToolUseBlock(block: AnthropicContentBlock): block is AnthropicToolUseBlock {
  return block.type === 'tool_use'
}

type BlockState =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool_use'; id: string; name: string; inputJson: string }

type AnthropicStreamResult = {
  content: string
  reasoning: string
  toolUses: AnthropicToolUseBlock[]
  rawBlocks: AnthropicContentBlock[]
  tokenUsage?: ChatResult['tokenUsage']
  upstreamStopReason?: string
  diagnostics: SseReaderDiagnostics
}

function hasFinalContent(result: Pick<AnthropicStreamResult, 'content' | 'upstreamStopReason'>) {
  return result.upstreamStopReason === 'end_turn' && Boolean(result.content.trim())
}

function emptyResponseReason(streamed: Pick<AnthropicStreamResult, 'content' | 'toolUses' | 'upstreamStopReason' | 'diagnostics'>) {
  if (streamed.toolUses.length) return undefined
  if (streamed.content.trim() && streamed.upstreamStopReason !== 'end_turn') return 'upstream_finish_not_end_turn'
  if (streamed.content.trim()) return undefined
  if (streamed.diagnostics.sseParseErrors > 0) {
    return streamed.diagnostics.parsedChunkCount === 0
      ? 'parser_dropped_response'
      : 'sse_parse_error'
  }
  if (streamed.upstreamStopReason === 'end_turn') return 'upstream_end_turn_empty'
  return 'empty_stream'
}

function streamLogBody(streamed: AnthropicStreamResult, toolUses = streamed.toolUses) {
  const emptyReason = emptyResponseReason(streamed)
  return {
    finishReason: toolUses.length
      ? 'tool_use'
      : hasFinalContent(streamed)
        ? 'stop'
        : emptyReason ?? 'empty',
    upstreamStopReason: streamed.upstreamStopReason ?? null,
    content: streamed.content || null,
    reasoning: streamed.reasoning || null,
    toolUses: toolUses.map((toolUse) => ({
      id: toolUse.id,
      name: toolUse.name,
      input: toolUse.input,
    })),
    tokenUsage: streamed.tokenUsage ?? null,
    rawChunkCount: streamed.diagnostics.rawChunkCount,
    parsedChunkCount: streamed.diagnostics.parsedChunkCount,
    sseParseErrors: streamed.diagnostics.sseParseErrors,
    rawChunks: streamed.diagnostics.rawChunks,
    rawChunksTruncated: streamed.diagnostics.rawChunksTruncated,
  }
}

async function consumeAnthropicStream(
  res: Response,
  onChunk: ModelStreamHandler | undefined,
  signal?: AbortSignal,
): Promise<AnthropicStreamResult> {
  const diagnostics = createSseReaderDiagnostics()
  if (!res.body) {
    return {
      content: '',
      reasoning: '',
      toolUses: [],
      rawBlocks: [],
      diagnostics,
    }
  }

  const blocks = new Map<number, BlockState>()
  let upstreamStopReason: string | undefined
  let tokenUsage: ChatResult['tokenUsage'] | undefined

  for await (const { event, data } of readAnthropicSseEvents(res.body, signal, diagnostics)) {
    if (event === 'message_start') {
      const usage = data.message?.usage as { input_tokens?: number; output_tokens?: number } | undefined
      if (usage) {
        tokenUsage = {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
        }
      }
      continue
    }

    if (event === 'message_delta') {
      const sr = data.delta as { stop_reason?: string } | undefined
      if (sr?.stop_reason) upstreamStopReason = sr.stop_reason
      const usage = data.usage as { output_tokens?: number } | undefined
      if (usage) {
        tokenUsage = {
          ...tokenUsage,
          outputTokens: usage.output_tokens,
        }
      }
      continue
    }

    if (event === 'content_block_start') {
      const index = data.index as number
      const block = data.content_block as { type?: string; id?: string; name?: string }
      if (block.type === 'thinking') {
        blocks.set(index, { kind: 'thinking', text: '' })
      } else if (block.type === 'tool_use') {
        blocks.set(index, {
          kind: 'tool_use',
          id: block.id ?? crypto.randomUUID(),
          name: block.name ?? '',
          inputJson: '',
        })
      } else {
        blocks.set(index, { kind: 'text', text: '' })
      }
      continue
    }

    if (event === 'content_block_delta') {
      const index = data.index as number
      const delta = data.delta as { type?: string; text?: string; thinking?: string; partial_json?: string }
      const state = blocks.get(index)
      if (!state) continue

      if (delta.type === 'thinking_delta' && state.kind === 'thinking' && delta.thinking) {
        state.text += delta.thinking
        onChunk?.({ kind: 'assistant_reasoning_delta', text: delta.thinking })
      } else if (delta.type === 'text_delta' && state.kind === 'text' && delta.text) {
        state.text += delta.text
        onChunk?.({ kind: 'assistant_text_delta', text: delta.text })
      } else if (delta.type === 'input_json_delta' && state.kind === 'tool_use' && delta.partial_json) {
        state.inputJson += delta.partial_json
        onChunk?.({
          kind: 'tool_call_delta',
          callId: state.id,
          name: state.name,
          argsFragment: delta.partial_json,
        })
      }
      continue
    }

    if (event === 'message_stop') {
      break
    }
  }

  let content = ''
  let reasoning = ''
  const toolUses: AnthropicToolUseBlock[] = []
  const rawBlocks: AnthropicContentBlock[] = []

  for (const [, state] of [...blocks.entries()].sort(([a], [b]) => a - b)) {
    if (state.kind === 'text') {
      content += state.text
      rawBlocks.push({ type: 'text', text: state.text })
    } else if (state.kind === 'thinking') {
      reasoning += state.text
    } else if (state.kind === 'tool_use') {
      let input: Record<string, unknown> = {}
      try {
        input = JSON.parse(state.inputJson || '{}') as Record<string, unknown>
      } catch (error) {
        console.warn('[anthropic-stream] malformed tool input:', {
          toolName: state.name,
          inputJson: state.inputJson,
          error,
        })
        input = {}
      }
      const toolUse: AnthropicToolUseBlock = {
        type: 'tool_use',
        id: state.id,
        name: state.name,
        input,
      }
      toolUses.push(toolUse)
      rawBlocks.push(toolUse)
      onChunk?.({
        kind: 'tool_call_complete',
        callId: state.id,
        name: state.name,
        args: state.inputJson || '{}',
      })
    }
  }

  if (tokenUsage) onChunk?.({ kind: 'usage', ...tokenUsage })
  onChunk?.({ kind: 'completed' })
  return { content, reasoning, toolUses, rawBlocks, tokenUsage, upstreamStopReason, diagnostics }
}

function resolveToolUsesFromStream(
  streamed: AnthropicStreamResult,
  onChunk: ModelStreamHandler | undefined,
): AnthropicStreamResult {
  if (streamed.toolUses.length) return streamed

  const parsed = parseTextToolCalls(`${streamed.reasoning}\n${streamed.content}`)
  if (!parsed.length) return streamed

  const toolUses: AnthropicToolUseBlock[] = parsed.map((call) => {
    let input: Record<string, unknown> = {}
    try {
      input = JSON.parse(call.args) as Record<string, unknown>
    } catch {
      input = {}
    }
    return {
      type: 'tool_use' as const,
      id: crypto.randomUUID(),
      name: call.name,
      input,
    }
  })

  for (const toolUse of toolUses) {
    onChunk?.({
      kind: 'tool_call_complete',
      callId: toolUse.id,
      name: toolUse.name,
      args: JSON.stringify(toolUse.input),
    })
  }

  const reasoning = stripTextToolCalls(streamed.reasoning)
  const content = stripTextToolCalls(streamed.content)
  const rawBlocks: AnthropicContentBlock[] = [
    ...(content ? [{ type: 'text' as const, text: content }] : []),
    ...toolUses,
  ]

  return {
    content,
    reasoning,
    toolUses,
    rawBlocks,
    tokenUsage: streamed.tokenUsage,
    upstreamStopReason: streamed.upstreamStopReason,
    diagnostics: streamed.diagnostics,
  }
}

async function requestAnthropicFinalSummary(
  model: ModelProfile,
  url: string,
  apiMessages: AnthropicMessage[],
  systemPrompt: string,
  signal: AbortSignal | undefined,
  runtime: AgentRuntimeHooks | undefined,
  toolRuns: ChatResult['toolRuns'],
  totalReasoning: string,
  logContext?: AgentModelLogContext,
  summaryMessage = TOOL_LIMIT_SUMMARY_USER_MESSAGE,
  iteration = MAX_TOOL_ITERATIONS + 1,
): Promise<ChatResult> {
  // 先裁剪再追加收口提示：追加后「最后一个 user 消息」会变成收口提示本身
  // （且它不含 tool_result，会被误判为真实提问），从而裁掉真实提问与全部工具结果。
  pruneAnthropicForSummaryRequest(apiMessages, model, systemPrompt)
  apiMessages.push({ role: 'user', content: summaryMessage })

  const requestBody = {
    model: model.modelId,
    ...anthropicModelParams(model),
    system: systemPrompt,
    tools: [],
    messages: apiMessages,
    stream: false,
  }
  const logRequestId = createModelLogRequestId()

  logModelRequest('anthropic', {
    url,
    protocol: 'anthropic',
    modelId: model.modelId,
    iteration,
    requestId: logRequestId,
    ...logContext,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': model.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: requestBody,
  })

  const res = await agentFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': model.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: serializeRequestJson(requestBody),
    signal,
  })

  if (!res.ok) {
    let errBody: { error?: { message?: string }; message?: string; msg?: string } = {}
    try {
      errBody = await res.json() as typeof errBody
    } catch {
      // ignore
    }
    logModelResponse('anthropic', { iteration, requestId: logRequestId, ...logContext, status: res.status, body: errBody })
    throw new Error(errBody.error?.message ?? errBody.message ?? errBody.msg ?? httpStatusLabel(res))
  }

  const payload = await res.json() as {
    stop_reason?: string | null
    content?: Array<{
      type?: string
      text?: string
      thinking?: string
    }>
    usage?: {
      input_tokens?: number
      output_tokens?: number
    } | null
  }
  const upstreamStopReason = typeof payload.stop_reason === 'string'
    ? payload.stop_reason
    : undefined
  const content = (payload.content ?? [])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text ?? '')
    .join('')
    .trim()
  const reasoning = (payload.content ?? [])
    .filter((block) => block.type === 'thinking' && typeof block.thinking === 'string')
    .map((block) => block.thinking ?? '')
    .join('')
  const tokenUsage = payload.usage
    ? {
        inputTokens: payload.usage.input_tokens,
        outputTokens: payload.usage.output_tokens,
      }
    : undefined
  const finishReason = content && upstreamStopReason === 'end_turn'
    ? 'stop'
    : content
      ? 'upstream_finish_not_end_turn'
      : upstreamStopReason === 'end_turn'
        ? 'upstream_end_turn_empty'
        : 'empty_stream'

  logModelResponse('anthropic', {
    iteration,
    requestId: logRequestId,
    ...logContext,
    status: res.status,
    body: {
      finishReason,
      upstreamStopReason: upstreamStopReason ?? null,
      content: content || null,
      reasoning: reasoning || null,
      toolUses: [],
      tokenUsage: tokenUsage ?? null,
      responseMode: 'non_stream',
      rawChunkCount: 0,
      parsedChunkCount: 0,
      sseParseErrors: 0,
    },
  })

  if (!content || upstreamStopReason !== 'end_turn') throw new Error(AgentErrors.EMPTY_RESPONSE)
  if (reasoning) runtime?.onChunk?.({ kind: 'assistant_reasoning_delta', text: reasoning })
  runtime?.onChunk?.({ kind: 'assistant_text_delta', text: content })
  if (tokenUsage) runtime?.onChunk?.({ kind: 'usage', ...tokenUsage })
  runtime?.onChunk?.({ kind: 'completed' })

  return {
    content,
    reasoning: reasoning || totalReasoning || undefined,
    toolRuns: toolRuns?.length ? toolRuns : undefined,
    tokenUsage,
  }
}

/**
 * 把「当前时间」贴到最新一条 user 消息的末尾（原因见 openai-agent 同名逻辑：
 * system prompt 里的秒级时间戳会让 prompt cache 前缀每一轮都失效）。
 */
function appendVolatileToAnthropicContent(
  content: string | AnthropicContentBlock[],
  volatileText: string,
): string | AnthropicContentBlock[] {
  const block = `---\n${volatileText}`
  if (typeof content === 'string') return content ? `${content}\n\n${block}` : block
  return [...content, { type: 'text', text: block }]
}

function findLastAnthropicUserIndex(apiMessages: AnthropicMessage[]): number {
  for (let index = apiMessages.length - 1; index >= 0; index -= 1) {
    if (apiMessages[index].role === 'user') return index
  }
  return -1
}

/**
 * 收口请求前的裁剪。
 *
 * 收口请求不带 tools（tools: []），因此预算里不扣工具 schema 开销。
 * 必须在追加收口提示**之前**调用。
 */
function pruneAnthropicForSummaryRequest(
  apiMessages: AnthropicMessage[],
  model: ModelProfile,
  systemPrompt: string,
) {
  const budget = resolveMessageBudgetTokens({
    contextLength: model.contextLength,
    systemText: systemPrompt,
    tools: [],
  })
  const stats = pruneAnthropicMessages(apiMessages, budget)
  if (stats.droppedMessages || stats.foldedMessages) {
    console.warn('[anthropic-agent] summary request', describePrune(stats))
  }
  return stats
}

export async function chatAnthropicWithTools(
  model: ModelProfile,
  messages: ChatMessage[],
  signal?: AbortSignal,
  workspaceRoot?: string,
  runtime?: AgentRuntimeHooks,
  locale?: AgentPromptLocale,
  resolveTrustDepth?: () => AgentTrustDepth,
  logContext?: AgentModelLogContext,
): Promise<ChatResult> {
  const url = buildAnthropicMessagesUrl(model.baseUrl)
  const apiMessages: AnthropicMessage[] = toAnthropicMessages(messages)
  const toolRuns: ChatResult['toolRuns'] = []
  const mcpTools = await mcpService.listEnabledTools(workspaceRoot)
  // system prompt 在整轮内稳定；只在 update_project_memory 改过项目记忆、
  // 或用户中途增删改了「重要数据」时刷新。
  let systemPromptText: string | null = null
  let systemPromptDirty = true
  let dataRecordsRevision = getDataRecordsRevision()
  const systemPrompt = () => {
    const nextRevision = getDataRecordsRevision()
    if (nextRevision !== dataRecordsRevision) {
      dataRecordsRevision = nextRevision
      systemPromptDirty = true
    }
    if (!systemPromptDirty && systemPromptText !== null) return systemPromptText
    const projectContext = getAgentProjectContext(workspaceRoot)
    systemPromptText = buildAgentSystemPrompt({
      locale,
      platform: process.platform,
      project: projectContext,
      skillCatalog: loadEnabledSkillCatalog(workspaceRoot),
      skills: loadRelevantSkillSlices(workspaceRoot, latestUserText(messages)),
      globalPrompt: loadAgentConfig().globalPrompt,
      customPrompt: projectContext.customPrompt,
      mcpTools,
      workflows: listAgentWorkflowCatalog(),
      dataRecords: listAgentDataRecordCatalog(),
    })
    systemPromptDirty = false
    return systemPromptText
  }
  // 易变上下文（当前时间）落在最新一条 user 消息尾部；稳定前缀保持不变。
  // 只在回合开始时取一次时间（每轮刷新会让其后所有消息无法进入缓存前缀）。
  const initialUserIndex = findLastAnthropicUserIndex(apiMessages)
  if (initialUserIndex >= 0) {
    const node = apiMessages[initialUserIndex]
    if (node.role === 'user') {
      apiMessages[initialUserIndex] = {
        role: 'user',
        content: appendVolatileToAnthropicContent(node.content, buildAgentVolatileContext()),
      }
    }
  }

  let totalReasoning = ''

  for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
    if (signal?.aborted) throw new Error(AgentErrors.ABORTED)

    const currentSystemPrompt = systemPrompt()

    /*
     * 用户在本轮进行中追加的内容（补充提示词 / 立即结束）。
     *
     * 与 OpenAI 侧同一个暂停点：上一轮请求已收尾、这一轮还没发出去。
     * Anthropic 的 messages 是「user / assistant 交替」，工具结果装在 user 消息里，
     * 所以这里追加的 user 文本消息天然紧跟在上一条 tool_result 的 user 消息后面 ——
     * 两条连续 user 消息 Anthropic 是接受的（服务端按块顺序拼接），不会 400。
     */
    const injection = runtime?.takeUserInjection?.()
    /*
     * 「立即结束」：这一次请求不给工具（不带 tools 字段），模型只能直接写结论。
     * 同时补一条明确的收口指令 —— 去掉工具只是「没法调」，不说明「该收尾了」。
     */
    const finishNow = injection?.finishNow === true

    // 每轮请求前按预算裁剪：折叠旧的 tool_result，必要时丢弃历史前缀。
    // 只在真实用户提问处下刀，不会切出孤立的 tool_result。
    //
    // 顺序很关键：**先裁剪、再追加注入消息**（同 OpenAI 侧）。裁剪按「最后一个真实
    // 用户提问」定位下刀点，而注入的补充 / 收尾指令本身也是 user 消息 ——
    // 先追加再裁剪，真正的问题与全部工具结果会被当成历史裁掉。
    const messageBudget = resolveMessageBudgetTokens({
      contextLength: model.contextLength,
      systemText: currentSystemPrompt,
      tools: finishNow ? [] : ANTHROPIC_AGENT_TOOLS,
    })
    const pruneStats = pruneAnthropicMessages(apiMessages, messageBudget)
    if (pruneStats.droppedMessages || pruneStats.foldedMessages) {
      console.warn('[anthropic-agent] iteration', i + 1, describePrune(pruneStats))
    }

    if (injection?.supplements.length) {
      /*
       * 同 OpenAI 侧：无截图时 `buildUserSupplementContent` 返回字符串，
       * 有截图才拼成 `text` + `image` 分块（Anthropic 的图片块用 base64 source）。
       */
      apiMessages.push({
        role: 'user',
        content: buildUserSupplementContent(injection.supplements, (image) => ({
          type: 'image' as const,
          source: {
            type: 'base64' as const,
            media_type: image.mimeType,
            data: image.data,
          },
        })),
      })
    }
    if (finishNow) {
      apiMessages.push({ role: 'user', content: USER_FINISH_NOW_MESSAGE })
    }

    runtime?.onModelRoundStarted?.(i + 1, MAX_TOOL_ITERATIONS)

    const requestBody = {
      model: model.modelId,
      ...anthropicModelParams(model),
      system: currentSystemPrompt,
      ...(finishNow ? {} : { tools: ANTHROPIC_AGENT_TOOLS }),
      messages: apiMessages,
      stream: true,
    }
    const logRequestId = createModelLogRequestId()

    logModelRequest('anthropic', {
      url,
      protocol: 'anthropic',
      modelId: model.modelId,
      iteration: i + 1,
      requestId: logRequestId,
      ...logContext,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: requestBody,
    })

    const res = await agentFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: serializeRequestJson(requestBody),
      signal,
    })

    if (!res.ok) {
      let errBody: { error?: { message?: string }; message?: string; msg?: string } = {}
      try {
        errBody = await res.json() as typeof errBody
      } catch {
        // ignore
      }
      logModelResponse('anthropic', { iteration: i + 1, requestId: logRequestId, ...logContext, status: res.status, body: errBody })
      throw new Error(errBody.error?.message ?? errBody.message ?? errBody.msg ?? httpStatusLabel(res))
    }

    /*
     * 「立即结束」这一次请求不带 tools，因此也不做「正文里像工具调用就当真调用」的
     * 兜底解析；万一流里还是带回了 tool_use 块（部分中转服务会忽略「无工具」），
     * 也一并丢掉 —— 只要 toolUses 为空，下面就不会进工具循环，直接当正文收尾。
     */
    const streamed = finishNow
      ? { ...await consumeAnthropicStream(res, runtime?.onChunk, signal), toolUses: [] as AnthropicToolUseBlock[] }
      : resolveToolUsesFromStream(
          await consumeAnthropicStream(res, runtime?.onChunk, signal),
          runtime?.onChunk,
        )
    logModelResponse('anthropic', {
      iteration: i + 1,
      requestId: logRequestId,
      ...logContext,
      status: res.status,
      body: streamLogBody(streamed),
    })

    if (streamed.reasoning) totalReasoning += streamed.reasoning

    if (streamed.toolUses.length) {
      apiMessages.push({
        role: 'assistant',
        content: streamed.rawBlocks,
      })

      /*
       * 用户在这一次请求还没回来时就点了「立即结束」：这批工具不再执行。
       *
       * 与 OpenAI 侧同理：assistant 的 tool_use 块已经写进历史，必须补齐对应的
       * tool_result（Anthropic 要求每个 tool_use 都有回包），这里填一条「未执行」
       * 的说明，然后直接走收口请求。
       */
      if (runtime?.shouldFinishNow?.()) {
        const note = 'Tool not executed: the user asked to finish this turn right now.'
        const toolResults: AnthropicToolResultBlock[] = streamed.toolUses.map((toolUse) => {
          toolRuns.push(toToolRun(toolUse.name, JSON.stringify(toolUse.input), note))
          return {
            type: 'tool_result' as const,
            tool_use_id: toolUse.id,
            content: JSON.stringify({ skipped: true, reason: 'user_finish_now', message: note }),
          }
        })
        apiMessages.push({ role: 'user', content: toolResults })
        return requestAnthropicFinalSummary(
          model,
          url,
          apiMessages,
          currentSystemPrompt,
          signal,
          runtime,
          toolRuns,
          totalReasoning,
          logContext,
          USER_FINISH_NOW_MESSAGE,
          i + 2,
        )
      }

      const outputs = await runToolCallsInOrder(
        streamed.toolUses.map((toolUse) => ({
          id: toolUse.id,
          name: toolUse.name,
          args: JSON.stringify(toolUse.input),
        })),
        {
          workspaceRoot,
          signal,
          runtime,
          trustDepth: resolveTrustDepth?.() ?? 'full',
          threadId: logContext?.sessionId,
          turnId: runtime?.turnId,
          askApproval: async (call) => ensureToolApproved(
            resolveTrustDepth?.() ?? 'full',
            runtime,
            call.id,
            call.name,
            call.args,
            signal,
          ),
          requiresApproval: (name) => (resolveTrustDepth?.() ?? 'full') === 'ask' && toolRequiresApproval(name),
        },
      )

      const toolResults: AnthropicToolResultBlock[] = []
      for (let index = 0; index < streamed.toolUses.length; index += 1) {
        const toolUse = streamed.toolUses[index]
        const inputStr = JSON.stringify(toolUse.input)
        const output = outputs[index] ?? 'Error: tool produced no output'
        toolRuns.push(toToolRun(toolUse.name, inputStr, output))
        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolUse.id,
          content: output,
        })
        if (toolUse.name === 'update_project_memory' && !output.startsWith('Error')) {
          systemPromptDirty = true
        }
      }

      apiMessages.push({
        role: 'user',
        content: toolResults,
      })

      /*
       * ask-me 等待超时：立刻结束本回合，不把结果交回模型（同 OpenAI 侧）。
       * toolRuns 仍带着这次调用，历史里那张卡片据此显示「等待超时，已结束」；
       * 用户回来点选项时作为新消息发过来，下一回合接着做完。
       */
      if (outputs.some((output) => isAgentAskTimeoutOutput(output))) {
        return {
          content: agentAskTimeoutTurnNote(locale),
          reasoning: totalReasoning || undefined,
          toolRuns: toolRuns.length ? toolRuns : undefined,
          tokenUsage: streamed.tokenUsage,
        }
      }

      continue
    }

    const text = streamed.content.trim()
    if (!hasFinalContent(streamed)) {
      return requestAnthropicFinalSummary(
        model,
        url,
        apiMessages,
        currentSystemPrompt,
        signal,
        runtime,
        toolRuns,
        totalReasoning,
        logContext,
        // 同 OpenAI 侧：「立即结束」这一次本来就没给工具，收口指令保持一致语境。
        finishNow ? USER_FINISH_NOW_MESSAGE : FINAL_ANSWER_RETRY_USER_MESSAGE,
        i + 2,
      )
    }
    return {
      content: text,
      reasoning: totalReasoning || undefined,
      toolRuns: toolRuns.length ? toolRuns : undefined,
      tokenUsage: streamed.tokenUsage,
    }
  }

  return requestAnthropicFinalSummary(
    model,
    url,
    apiMessages,
    systemPrompt(),
    signal,
    runtime,
    toolRuns,
    totalReasoning,
    logContext,
  )
}

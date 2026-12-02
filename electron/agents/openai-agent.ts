import { AgentErrors } from '../../shared/agents/errors'
import {
  buildOpenAIUserContent,
  KEEP_RECENT_IMAGE_TURNS,
  KEEP_RECENT_SLASH_CONTENT_TURNS,
  recentUserMessageIndices,
  type OpenAIContentPart,
} from '../../shared/agents/attachments'
import type { AgentTrustDepth, ChatMessage, ChatResult, ModelProfile } from '../../shared/agents/types'
import { modelReasoningEffortParam, parseModelRequestParams } from '../../shared/agents/types'
import type { AgentModelLogContext, AgentRuntimeHooks } from '../../shared/agents/runtime-hooks'
import type { ModelStreamHandler } from '../../shared/runtime/chunks'
import {
  buildAgentSystemPrompt,
  buildAgentVolatileContext,
  OPENAI_AGENT_TOOLS,
  type AgentPromptLocale,
} from '../../shared/agents/tools'
import { MAX_TOOL_ITERATIONS, TOOL_LIMIT_SUMMARY_USER_MESSAGE } from '../../shared/agents/tool-loop'
import { buildUserSupplementContent, USER_FINISH_NOW_MESSAGE } from '../../shared/agents/user-injection'
import { agentAskTimeoutTurnNote, isAgentAskTimeoutOutput } from '../../shared/agents/ask-user'
import { parseTextToolCalls, stripTextToolCalls } from '../../shared/agents/text-tool-call'
import { getAgentProjectContext } from './project-context'
import { buildOpenAIChatUrl } from './url'
import { agentFetch, httpStatusLabel } from './http'
import { serializeRequestJson } from './request-body'
import { loadAgentConfig } from './storage'
import { createModelLogRequestId, logModelRequest, logModelResponse } from './model-logger'
import { toToolRun } from './tools/executor'
import { loadEnabledSkillCatalog, loadRelevantSkillSlices } from './skill-loader'
import { listAgentWorkflowCatalog } from '../workflow/catalog'
import { listAgentDataRecordCatalog, getDataRecordsRevision } from './data-record-storage'
import { mcpService } from './mcp-service'
import { readSseJsonPayloads, type SseReaderDiagnostics } from './stream/sse-reader'
import { runToolCallsInOrder } from './tools/batch-runner'
import { resolveMessageBudgetTokens } from '../../shared/agents/context-budget'
import { describePrune, pruneOpenAIMessages, type PruneStats } from './context-pruner'

const FINAL_ANSWER_RETRY_USER_MESSAGE =
  'Generate the final answer now based on the conversation and completed tool results. '
  + 'Do not call tools and do not return planning or reasoning as the answer. '
  + 'Return a clear, self-contained answer to the user.'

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

type OpenAIToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

type ApiMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | OpenAIContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAIToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

/**
 * 转成 API 消息。
 *
 * 只有最近 KEEP_RECENT_IMAGE_TURNS 个「含图片」的 user 轮次保留图片：更早的图片以 base64 形态
 * 留在历史里会被每一轮重发（实测出现过单请求 1.0MB / 38 万 tokens 的样本），
 * 而模型在那一轮已经看过同一张图，重复下发没有增益。
 *
 * 引入的文档正文 / 工作流摘要同理，见 KEEP_RECENT_SLASH_CONTENT_TURNS。
 */
function toApiMessages(messages: ChatMessage[]): ApiMessage[] {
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
    .filter(({ message }) => message.role === 'user' || message.role === 'assistant')
    .map(({ message, index }) => {
      if (message.role === 'user') {
        return {
          role: 'user' as const,
          content: buildOpenAIUserContent(message, {
            ...(imageTurnIndices.has(index) ? {} : { images: 'omit' as const }),
            // 引入内容只在最近两轮带正文；更早的轮次只留标签行，
            // 否则一篇长文档会被每一轮重发，直接把上下文吃满。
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

function openAIModelParams(model: ModelProfile): Record<string, unknown> {
  const reasoningEffort = modelReasoningEffortParam(model)
  return {
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...parseModelRequestParams(model),
  }
}

type ToolCallAccumulator = {
  id: string
  name: string
  arguments: string
}

type OpenAIStreamResult = {
  content: string
  reasoning: string
  toolCalls: OpenAIToolCall[]
  tokenUsage?: ChatResult['tokenUsage']
  upstreamFinishReason?: string
  diagnostics: SseReaderDiagnostics
}

function createSseReaderDiagnostics(): SseReaderDiagnostics {
  return {
    rawChunkCount: 0,
    parsedChunkCount: 0,
    sseParseErrors: 0,
    rawChunks: [],
    rawChunksTruncated: false,
  }
}

function hasFinalContent(result: Pick<OpenAIStreamResult, 'content' | 'upstreamFinishReason'>) {
  return result.upstreamFinishReason === 'stop' && Boolean(result.content.trim())
}

function emptyResponseReason(streamed: Pick<OpenAIStreamResult, 'content' | 'reasoning' | 'toolCalls' | 'upstreamFinishReason' | 'diagnostics'>) {
  if (streamed.toolCalls.length) return undefined
  if (streamed.content.trim() && streamed.upstreamFinishReason !== 'stop') return 'upstream_finish_not_stop'
  if (streamed.content.trim()) return undefined
  if (streamed.diagnostics.sseParseErrors > 0) {
    return streamed.diagnostics.parsedChunkCount === 0
      ? 'parser_dropped_response'
      : 'sse_parse_error'
  }
  if (streamed.upstreamFinishReason === 'stop') return 'upstream_stop_empty'
  return 'empty_stream'
}

function streamLogBody(streamed: OpenAIStreamResult, toolCalls = streamed.toolCalls) {
  const emptyReason = emptyResponseReason(streamed)
  return {
    finishReason: toolCalls.length
      ? 'tool_calls'
      : streamed.content.trim() && streamed.upstreamFinishReason === 'stop'
        ? 'stop'
        : emptyReason ?? 'empty',
    upstreamFinishReason: streamed.upstreamFinishReason ?? null,
    content: streamed.content || null,
    reasoning: streamed.reasoning || null,
    toolCalls: toolCalls.map((call) => ({
      id: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
    })),
    tokenUsage: streamed.tokenUsage ?? null,
    rawChunkCount: streamed.diagnostics.rawChunkCount,
    parsedChunkCount: streamed.diagnostics.parsedChunkCount,
    sseParseErrors: streamed.diagnostics.sseParseErrors,
    rawChunks: streamed.diagnostics.rawChunks,
    rawChunksTruncated: streamed.diagnostics.rawChunksTruncated,
  }
}

async function consumeOpenAIStream(
  res: Response,
  onChunk: ModelStreamHandler | undefined,
  signal?: AbortSignal,
): Promise<OpenAIStreamResult> {
  const diagnostics = createSseReaderDiagnostics()
  if (!res.body) {
    return {
      content: '',
      reasoning: '',
      toolCalls: [],
      diagnostics,
    }
  }

  let content = ''
  let reasoning = ''
  let tokenUsage: ChatResult['tokenUsage'] | undefined
  let upstreamFinishReason: string | undefined
  const toolAcc = new Map<number, ToolCallAccumulator>()

  for await (const payload of readSseJsonPayloads(res.body, signal, diagnostics)) {
    const usage = payload.usage as {
      prompt_tokens?: number
      completion_tokens?: number
      input_tokens?: number
      output_tokens?: number
    } | null | undefined
    if (usage) {
      tokenUsage = {
        inputTokens: usage.prompt_tokens ?? usage.input_tokens,
        outputTokens: usage.completion_tokens ?? usage.output_tokens,
      }
    }

    const choice = (payload.choices as Array<{
      delta?: {
        content?: string | null
        reasoning_content?: string | null
        reasoning?: string | null
        tool_calls?: Array<{
          index?: number
          id?: string
          function?: { name?: string; arguments?: string }
        }>
      }
      finish_reason?: string | null
    }> | undefined)?.[0]

    if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
      upstreamFinishReason = choice.finish_reason
    }

    const delta = choice?.delta
    if (!delta) continue

    const reasoningFragment =
      (typeof delta.reasoning_content === 'string' ? delta.reasoning_content : null)
      ?? (typeof delta.reasoning === 'string' ? delta.reasoning : null)

    if (reasoningFragment) {
      reasoning += reasoningFragment
      onChunk?.({ kind: 'assistant_reasoning_delta', text: reasoningFragment })
    }

    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content
      onChunk?.({ kind: 'assistant_text_delta', text: delta.content })
    }

    if (delta.tool_calls?.length) {
      for (const tc of delta.tool_calls) {
        const index = tc.index ?? 0
        let acc = toolAcc.get(index)
        if (!acc) {
          acc = { id: tc.id ?? '', name: '', arguments: '' }
          toolAcc.set(index, acc)
        }
        if (tc.id) acc.id = tc.id
        if (tc.function?.name) acc.name = tc.function.name
        if (tc.function?.arguments) acc.arguments += tc.function.arguments
        onChunk?.({
          kind: 'tool_call_delta',
          callId: acc.id || `idx-${index}`,
          name: tc.function?.name,
          argsFragment: tc.function?.arguments ?? '',
        })
      }
    }
  }

  const toolCalls: OpenAIToolCall[] = [...toolAcc.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, acc]) => ({
      id: acc.id || crypto.randomUUID(),
      type: 'function' as const,
      function: { name: acc.name, arguments: acc.arguments },
    }))
    .filter((tc) => tc.function.name)

  for (const tc of toolCalls) {
    onChunk?.({
      kind: 'tool_call_complete',
      callId: tc.id,
      name: tc.function.name,
      args: tc.function.arguments,
    })
  }

  if (tokenUsage) onChunk?.({ kind: 'usage', ...tokenUsage })
  onChunk?.({ kind: 'completed' })
  return { content, reasoning, toolCalls, tokenUsage, upstreamFinishReason, diagnostics }
}

function resolveToolCallsFromStream(
  streamed: {
    content: string
    reasoning: string
    toolCalls: OpenAIToolCall[]
    tokenUsage?: ChatResult['tokenUsage']
    upstreamFinishReason?: string
    diagnostics: SseReaderDiagnostics
  },
  onChunk: ModelStreamHandler | undefined,
): typeof streamed {
  if (streamed.toolCalls.length) return streamed

  const parsed = parseTextToolCalls(`${streamed.reasoning}\n${streamed.content}`)
  if (!parsed.length) return streamed

  const toolCalls: OpenAIToolCall[] = parsed.map((call) => ({
    id: crypto.randomUUID(),
    type: 'function' as const,
    function: { name: call.name, arguments: call.args },
  }))

  for (const call of toolCalls) {
    onChunk?.({
      kind: 'tool_call_complete',
      callId: call.id,
      name: call.function.name,
      args: call.function.arguments,
    })
  }

  return {
    content: stripTextToolCalls(streamed.content),
    reasoning: stripTextToolCalls(streamed.reasoning),
    toolCalls,
    tokenUsage: streamed.tokenUsage,
    upstreamFinishReason: streamed.upstreamFinishReason,
    diagnostics: streamed.diagnostics,
  }
}

async function requestOpenAINonStreamingSummary(
  model: ModelProfile,
  url: string,
  apiMessages: ApiMessage[],
  signal: AbortSignal | undefined,
  toolRuns: ChatResult['toolRuns'],
  totalReasoning: string,
  iteration: number,
  logContext?: AgentModelLogContext,
  summaryMessage = FINAL_ANSWER_RETRY_USER_MESSAGE,
): Promise<ChatResult> {
  // 先裁剪再追加收口提示：追加后「最后一条 user 消息」会变成收口提示本身，
  // 裁剪会把真实提问连同全部工具结果一起丢掉。
  pruneForSummaryRequest(apiMessages, model)
  apiMessages.push({ role: 'user', content: summaryMessage })
  const requestBody = {
    model: model.modelId,
    messages: apiMessages,
    ...openAIModelParams(model),
    tools: [],
    tool_choice: 'none' as const,
    stream: false,
  }
  const logRequestId = createModelLogRequestId()
  logModelRequest('openai', {
    url,
    protocol: 'openai',
    modelId: model.modelId,
    iteration,
    requestId: logRequestId,
    ...logContext,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.apiKey}`,
    },
    body: requestBody,
  })

  const res = await agentFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.apiKey}`,
    },
    body: serializeRequestJson(requestBody),
    signal,
  })
  if (!res.ok) {
    let errBody: { error?: { message?: string }; message?: string; msg?: string } = {}
    try {
      errBody = await res.json() as typeof errBody
    } catch (error) {
      console.warn('[openai-final-summary] failed to parse error response:', error)
    }
    logModelResponse('openai', { iteration, requestId: logRequestId, ...logContext, status: res.status, body: errBody })
    throw new Error(errBody.error?.message ?? errBody.message ?? errBody.msg ?? httpStatusLabel(res))
  }

  const payload = await res.json() as {
    choices?: Array<{
      finish_reason?: string | null
      message?: {
        content?: string | null
        reasoning_content?: string | null
        reasoning?: string | null
      }
    }>
    usage?: {
      prompt_tokens?: number
      completion_tokens?: number
      input_tokens?: number
      output_tokens?: number
    } | null
  }
  const choice = payload.choices?.[0]
  const upstreamFinishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined
  const content = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : ''
  const reasoning = (typeof choice?.message?.reasoning_content === 'string'
    ? choice.message.reasoning_content
    : typeof choice?.message?.reasoning === 'string'
      ? choice.message.reasoning
      : '')
  const tokenUsage = payload.usage
    ? {
        inputTokens: payload.usage.prompt_tokens ?? payload.usage.input_tokens,
        outputTokens: payload.usage.completion_tokens ?? payload.usage.output_tokens,
      }
    : undefined
  const finishReason = content && upstreamFinishReason === 'stop'
    ? 'stop'
    : content
      ? 'upstream_finish_not_stop'
      : upstreamFinishReason === 'stop'
        ? 'upstream_stop_empty'
        : 'empty_stream'
  logModelResponse('openai', {
    iteration,
    requestId: logRequestId,
    ...logContext,
    status: res.status,
    body: {
      finishReason,
      upstreamFinishReason: upstreamFinishReason ?? null,
      content: content || null,
      reasoning: reasoning || null,
      toolCalls: [],
      tokenUsage: tokenUsage ?? null,
      responseMode: 'non_stream',
      rawChunkCount: 0,
      parsedChunkCount: 0,
      sseParseErrors: 0,
    },
  })
  if (!content || upstreamFinishReason !== 'stop') throw new Error(AgentErrors.EMPTY_RESPONSE)
  return {
    content,
    reasoning: reasoning || totalReasoning || undefined,
    toolRuns: toolRuns?.length ? toolRuns : undefined,
    tokenUsage,
  }
}

async function requestOpenAIFinalSummary(
  model: ModelProfile,
  url: string,
  apiMessages: ApiMessage[],
  signal: AbortSignal | undefined,
  runtime: AgentRuntimeHooks | undefined,
  toolRuns: ChatResult['toolRuns'],
  totalReasoning: string,
  logContext?: AgentModelLogContext,
): Promise<ChatResult> {
  // 同 requestOpenAINonStreamingSummary：先裁剪，再追加收口提示。
  pruneForSummaryRequest(apiMessages, model)
  apiMessages.push({ role: 'user', content: TOOL_LIMIT_SUMMARY_USER_MESSAGE })

  const requestBody = {
    model: model.modelId,
    messages: apiMessages,
    ...openAIModelParams(model),
    stream_options: { include_usage: true },
    stream: true,
  }
  const logRequestId = createModelLogRequestId()

  logModelRequest('openai', {
    url,
    protocol: 'openai',
    modelId: model.modelId,
    iteration: MAX_TOOL_ITERATIONS + 1,
    requestId: logRequestId,
    ...logContext,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.apiKey}`,
    },
    body: requestBody,
  })

  const res = await agentFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.apiKey}`,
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
    logModelResponse('openai', { iteration: MAX_TOOL_ITERATIONS + 1, requestId: logRequestId, ...logContext, status: res.status, body: errBody })
    throw new Error(errBody.error?.message ?? errBody.message ?? errBody.msg ?? httpStatusLabel(res))
  }

  const streamed = await consumeOpenAIStream(res, runtime?.onChunk, signal)
  logModelResponse('openai', {
    iteration: MAX_TOOL_ITERATIONS + 1,
    requestId: logRequestId,
    ...logContext,
    status: res.status,
    body: streamLogBody(streamed, []),
  })

  const content = streamed.content.trim()
  if (!hasFinalContent(streamed)) {
    return requestOpenAINonStreamingSummary(
      model,
      url,
      apiMessages,
      signal,
      toolRuns,
      totalReasoning,
      MAX_TOOL_ITERATIONS + 2,
      logContext,
    )
  }

  return {
    content,
    reasoning: streamed.reasoning || totalReasoning || undefined,
    toolRuns: toolRuns?.length ? toolRuns : undefined,
    tokenUsage: streamed.tokenUsage,
  }
}

/**
 * 把「当前时间」贴到最新一条 user 消息的末尾。
 *
 * 为什么不放进 system prompt：供应商的 prompt cache 是前缀命中，system 里一旦有
 * 秒级时间戳，tools + system + 全部历史每一轮都会 miss（实测命中率 1.6%）。
 * 放在消息尾部则只影响最后一条消息，稳定前缀完全不动。
 */
function appendVolatileToContent(
  content: string | OpenAIContentPart[],
  volatileText: string,
): string | OpenAIContentPart[] {
  const block = `---\n${volatileText}`
  if (typeof content === 'string') return content ? `${content}\n\n${block}` : block
  return [...content, { type: 'text', text: block }]
}

/** 找到最后一条 user 消息的下标；没有时返回 -1。 */
function findLastUserIndex(apiMessages: ApiMessage[]): number {
  for (let index = apiMessages.length - 1; index >= 0; index -= 1) {
    if (apiMessages[index].role === 'user') return index
  }
  return -1
}

/**
 * 收口请求前的裁剪。
 *
 * 收口请求不带 tools，因此预算里不需要扣工具 schema 的开销。
 * 必须在追加收口提示**之前**调用 —— 否则「最后一条 user 消息」变成那条提示，
 * 裁剪会把真实提问和全部工具结果一起丢掉。
 */
function pruneForSummaryRequest(apiMessages: ApiMessage[], model: ModelProfile): PruneStats {
  const systemText = apiMessages[0]?.role === 'system' ? apiMessages[0].content : ''
  const budget = resolveMessageBudgetTokens({
    contextLength: model.contextLength,
    systemText,
    tools: [],
  })
  const stats = pruneOpenAIMessages(apiMessages, budget)
  if (stats.droppedMessages || stats.foldedMessages) {
    console.warn('[openai-agent] summary request', describePrune(stats))
  }
  return stats
}

export async function chatOpenAIWithTools(
  model: ModelProfile,
  messages: ChatMessage[],
  signal?: AbortSignal,
  workspaceRoot?: string,
  runtime?: AgentRuntimeHooks,
  locale?: AgentPromptLocale,
  resolveTrustDepth?: () => AgentTrustDepth,
  logContext?: AgentModelLogContext,
): Promise<ChatResult> {
  const url = buildOpenAIChatUrl(model.baseUrl)
  const mcpTools = await mcpService.listEnabledTools(workspaceRoot)

  /**
   * system prompt 在整轮对话内是稳定的，只在必要时重算。
   *
   * 原先每轮都重建一遍：等于每轮 N 次同步读盘（config.json / workspace.json /
   * 所有 SKILL.md）并把同一段 30KB 字符串重新拼一遍。现在只在
   * 「项目记忆被本轮的 update_project_memory 改过」或「重要数据被增删改过」时刷新。
   */
  let systemPromptText: string | null = null
  let systemPromptDirty = true
  // 「重要数据」可以在回合进行中被用户补录：记下拼 prompt 时的版本号，
  // 只在版本真的变了才重算，避免每轮无谓重读目录、破坏 prompt cache 前缀。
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

  const apiMessages: ApiMessage[] = [
    {
      role: 'system',
      content: systemPrompt(),
    },
    ...toApiMessages(messages),
  ]

  // 易变上下文（当前时间）落在最新一条 user 消息的尾部，稳定前缀保持不变。
  // 只在回合开始时取一次时间：若每轮刷新，末尾消息每轮都变，它之后的
  // assistant/tool 消息就永远无法进入缓存前缀（缓存是逐前缀累积的）。
  const initialUserIndex = findLastUserIndex(apiMessages)
  if (initialUserIndex > 0) {
    const node = apiMessages[initialUserIndex]
    if (node.role === 'user') {
      apiMessages[initialUserIndex] = {
        role: 'user',
        content: appendVolatileToContent(node.content, buildAgentVolatileContext()),
      }
    }
  }

  const toolRuns: ChatResult['toolRuns'] = []
  let totalReasoning = ''

  for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
    if (signal?.aborted) throw new Error(AgentErrors.ABORTED)

    // 内容没变时不要替换对象：request-body 的逐消息缓存依赖对象引用稳定。
    const nextSystem = systemPrompt()
    const currentSystem = apiMessages[0]
    if (currentSystem.role !== 'system' || currentSystem.content !== nextSystem) {
      apiMessages[0] = { role: 'system', content: nextSystem }
    }

    /*
     * 用户在本轮进行中追加的内容（补充提示词 / 立即结束）。
     *
     * 只在「上一轮请求已收尾、这一轮还没有发出去」这个稳定点取：此时 messages
     * 末尾要么是完整的一问，要么是 assistant + 全部 tool 结果，往后面追加 user
     * 消息一定是合法序列（OpenAI 的 tool 结果必须紧跟它对应的 assistant）。
     * 取走后信箱即清空，所以一次补充只会被一个模型调用消费一次。
     */
    const injection = runtime?.takeUserInjection?.()
    /*
     * 「立即结束」：把收口指令作为一条 user 消息交给模型，并**这一次请求不带任何工具**
     * （见下面 requestBody 的分支）。只发指令不禁工具的话，模型完全可能先谢一句
     * 再继续调工具，用户点了「结束」却还在等它跑；禁掉工具才是真正的「别继续循环」。
     */
    const finishNow = injection?.finishNow === true

    // 每轮请求前按预算裁剪：工具的旧输出会被折叠，必要时丢弃历史前缀。
    // 只在真实用户提问处下刀，因此不会切出孤立的 tool 消息。
    //
    // 顺序很关键：**先裁剪、再追加注入消息**。裁剪是按「最后一个真实用户提问」
    // 决定下刀点的，而注入的 supplement / finish 指令本身就是一条 user 消息 ——
    // 先追加再裁剪的话，它们会被当成本轮的提问，真正的问题连同全部工具结果
    // 都会被裁掉，模型看到的只剩「用户让你收尾」这一句。
    const messageBudget = resolveMessageBudgetTokens({
      contextLength: model.contextLength,
      systemText: nextSystem,
      tools: finishNow ? [] : OPENAI_AGENT_TOOLS,
    })
    const pruneStats = pruneOpenAIMessages(apiMessages, messageBudget)
    if (pruneStats.droppedMessages || pruneStats.foldedMessages) {
      console.warn('[openai-agent] iteration', i + 1, describePrune(pruneStats))
    }

    if (injection?.supplements.length) {
      /*
       * 补充里可能带用户粘贴的截图：走 `buildUserSupplementContent` 统一拼装，
       * 无图时它返回字符串（请求体形状与改造前完全一致），有图才升格成多模态分块。
       */
      apiMessages.push({
        role: 'user',
        content: buildUserSupplementContent(injection.supplements, (image) => ({
          type: 'image_url' as const,
          image_url: { url: `data:${image.mimeType};base64,${image.data}` },
        })),
      })
    }
    if (finishNow) {
      apiMessages.push({ role: 'user', content: USER_FINISH_NOW_MESSAGE })
    }

    runtime?.onModelRoundStarted?.(i + 1, MAX_TOOL_ITERATIONS)

    /*
     * 「立即结束」这一轮请求**完全不带 tools 字段**（而不是 tools: [] + tool_choice: none）：
     * 部分中转服务对「空工具表 + 强制 none」的组合会直接 400，而「不带 tools」
     * 是所有 OpenAI 兼容实现都认的写法，效果一样 —— 模型这次没有任何工具可调。
     */
    const requestBody = finishNow
      ? {
          model: model.modelId,
          messages: apiMessages,
          ...openAIModelParams(model),
          stream_options: { include_usage: true },
          stream: true,
        }
      : {
          model: model.modelId,
          messages: apiMessages,
          ...openAIModelParams(model),
          tools: OPENAI_AGENT_TOOLS,
          tool_choice: 'auto' as const,
          stream_options: { include_usage: true },
          stream: true,
        }
    const logRequestId = createModelLogRequestId()

    logModelRequest('openai', {
      url,
      protocol: 'openai',
      modelId: model.modelId,
      iteration: i + 1,
      requestId: logRequestId,
      ...logContext,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${model.apiKey}`,
      },
      body: { ...requestBody, stream: true },
    })

    const res = await agentFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${model.apiKey}`,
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
      logModelResponse('openai', { iteration: i + 1, requestId: logRequestId, ...logContext, status: res.status, body: errBody })
      throw new Error(errBody.error?.message ?? errBody.message ?? errBody.msg ?? httpStatusLabel(res))
    }

    /*
     * 「立即结束」这一次请求不给工具，因此也不做「正文里像工具调用就当真调用」的
     * 兜底解析：否则模型把收口写成 `run_command(...)` 这样的文本，就会被解析成
     * 真实工具调用再跑一轮 —— 与用户点「立即结束」的意图正好相反。
     * 万一流里还是带回了 tool_calls（部分中转服务会忽略 tool_choice），同样当作
     * 正文处理，不进工具循环。
     */
    const streamed = finishNow
      ? { ...await consumeOpenAIStream(res, runtime?.onChunk, signal), toolCalls: [] as OpenAIToolCall[] }
      : resolveToolCallsFromStream(
          await consumeOpenAIStream(res, runtime?.onChunk, signal),
          runtime?.onChunk,
        )
    logModelResponse('openai', {
      iteration: i + 1,
      requestId: logRequestId,
      ...logContext,
      status: res.status,
      body: streamLogBody(streamed),
    })

    if (streamed.reasoning) totalReasoning += streamed.reasoning

    if (streamed.toolCalls.length) {
      apiMessages.push({
        role: 'assistant',
        content: streamed.content || null,
        tool_calls: streamed.toolCalls,
      })

      /*
       * 用户在这一次请求还没回来时就点了「立即结束」：这批工具不再执行。
       *
       * 只判断、不消费信箱（回合随结束清空），并且照常把 assistant(tool_calls)
       * 写进历史 —— 否则下一条消息会接在缺少 tool_call_id 的位置上，请求非法。
       * 这里用「占位工具结果」补齐这一批调用，然后直接走收口请求。
       */
      if (runtime?.shouldFinishNow?.()) {
        for (const call of streamed.toolCalls) {
          const note = 'Tool not executed: the user asked to finish this turn right now.'
          toolRuns.push(toToolRun(call.function.name, call.function.arguments, note))
          apiMessages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify({ skipped: true, reason: 'user_finish_now', message: note }),
          })
        }
        return requestOpenAINonStreamingSummary(
          model,
          url,
          apiMessages,
          signal,
          toolRuns,
          totalReasoning,
          i + 2,
          logContext,
          USER_FINISH_NOW_MESSAGE,
        )
      }

      const outputs = await runToolCallsInOrder(
        streamed.toolCalls.map((call) => ({
          id: call.id,
          name: call.function.name,
          args: call.function.arguments,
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

      for (let index = 0; index < streamed.toolCalls.length; index += 1) {
        const call = streamed.toolCalls[index]
        const output = outputs[index] ?? 'Error: tool produced no output'
        toolRuns.push(toToolRun(call.function.name, call.function.arguments, output))
        apiMessages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: output,
        })
        // update_project_memory 会改动 workspace.json，system prompt 需要随之刷新。
        if (call.function.name === 'update_project_memory' && !output.startsWith('Error')) {
          systemPromptDirty = true
        }
      }

      /*
       * ask-me 等待超时：立刻结束本回合，**不把这条工具结果交回模型**。
       *
       * 交回去等于让模型在没有用户的情况下自己挑一个方案继续做 —— 那正是「替用户
       * 做了决定」。这里改成 `return`：本轮的 toolRuns 照样带着这次调用（历史里那张
       * 卡片靠它还原成「等待超时，已结束」），模型则根本没有机会读它、也就不会
       * 往下动手；用户回来点某个选项时，渲染层会把选择作为**一条新消息**发过来，
       * 下一回合接着把功能做完。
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

    const content = streamed.content.trim()
    if (!hasFinalContent(streamed)) {
      return requestOpenAINonStreamingSummary(
        model,
        url,
        apiMessages,
        signal,
        toolRuns,
        totalReasoning,
        i + 2,
        logContext,
        // 「立即结束」这一次请求本来就没给工具：用收口指令再要一次结论，
        // 而不是那条「别调工具、直接回答」的常规兜底（调性更硬，也保持同一语境）。
        finishNow ? USER_FINISH_NOW_MESSAGE : FINAL_ANSWER_RETRY_USER_MESSAGE,
      )
    }
    return {
      content,
      reasoning: totalReasoning || undefined,
      toolRuns: toolRuns.length ? toolRuns : undefined,
      tokenUsage: streamed.tokenUsage,
    }
  }

  return requestOpenAIFinalSummary(
    model,
    url,
    apiMessages,
    signal,
    runtime,
    toolRuns,
    totalReasoning,
    logContext,
  )
}

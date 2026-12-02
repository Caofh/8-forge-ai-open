import type { ModelStreamChunk } from '../../shared/runtime/chunks'
import type { AgentRuntimeHooks } from '../../shared/agents/runtime-hooks'
import type { AgentPromptLocale } from '../../shared/agents/tools'
import { makeTextItem } from '../../shared/runtime/items'
import type { AgentTrustDepth, ChatMessage, ChatResult, ModelProfile } from '../../shared/agents/types'
import { chatWithModel } from './providers'
import { requestAgentApproval } from './approval'
import { clearTurnInjection, clearTurnIntervention, peekFinishNow, restoreTurnInjection, takeTurnInjection, takeTurnIntervention } from './turn-injection'
import type { AgentTurnInjection } from '../../shared/agents/user-injection'
import { touchedFilePathsFromToolRuns } from './tools/file-change-parse'
import {
  recordItemCompleted,
  recordPipelineStage,
  recordTextDelta,
  recordToolFinished,
  recordToolStarted,
  recordTurnAborted,
  recordTurnCompleted,
  recordTurnFailed,
  recordTurnStarted,
  recordUsage,
} from './runtime/recorder'

export interface TurnContext {
  threadId: string
  turnId: string
}

/**
 * 一次「用户提问 → 助手回答」期间跨超时重试累计的模型调用轮数。
 *
 * 计数必须放在 `runAgentTurnWithTimeoutRetry`（重试循环外层）持有的对象上：
 * 每次重试都会新建 `TurnContext` 与一套 runtime hooks，若把计数关在单次尝试里，
 * 前几次失败尝试发起的模型调用就会被丢掉，最终展示的轮数会小于真实值。
 */
export interface TurnMetrics {
  modelRounds: number
}

export type AgentTrustDepthResolver = (sessionId: string, fallback?: AgentTrustDepth) => AgentTrustDepth

type TurnStreamState = {
  reasoningItemId: string
  textItemId: string
  reasoningText: string
  contentText: string
  inputTokens: number
  outputTokens: number
}

function bridgeModelChunk(ctx: TurnContext, chunk: ModelStreamChunk, state: TurnStreamState) {
  const { threadId, turnId } = ctx

  switch (chunk.kind) {
    case 'assistant_reasoning_delta': {
      state.reasoningText += chunk.text
      recordTextDelta(
        'assistant_reasoning_delta',
        threadId,
        turnId,
        state.reasoningItemId,
        chunk.text,
        makeTextItem({
          id: state.reasoningItemId,
          threadId,
          turnId,
          kind: 'assistant_reasoning',
          status: 'running',
          text: chunk.text,
        }),
      )
      break
    }
    case 'assistant_text_delta': {
      state.contentText += chunk.text
      recordTextDelta(
        'assistant_text_delta',
        threadId,
        turnId,
        state.textItemId,
        chunk.text,
        makeTextItem({
          id: state.textItemId,
          threadId,
          turnId,
          kind: 'assistant_text',
          status: 'running',
          text: chunk.text,
        }),
      )
      break
    }
    case 'usage': {
      if (typeof chunk.inputTokens === 'number') state.inputTokens += chunk.inputTokens
      if (typeof chunk.outputTokens === 'number') state.outputTokens += chunk.outputTokens
      recordUsage(threadId, turnId, {
        inputTokens: state.inputTokens || undefined,
        outputTokens: state.outputTokens || undefined,
      })
      break
    }
    default:
      break
  }
}

function buildRuntimeHooks(
  ctx: TurnContext,
  state: TurnStreamState,
  metrics: TurnMetrics,
  consumed: AgentTurnInjection[],
): AgentRuntimeHooks {
  return {
    turnId: ctx.turnId,
    onChunk: (chunk) => bridgeModelChunk(ctx, chunk, state),
    onModelRoundStarted(round, maxRounds) {
      // 工具循环每发起一次模型请求就会回调一次，因此这里等价于「模型调用轮数」。
      //
      // 口径刻意与进行中徽标（`agent.modelRoundWithMax`）保持一致：两者都来自这个回调。
      // 于是「跑的时候看到第 N 轮，结束后看到 N 轮」自洽。
      // 兜底性质的补充请求（requestOpenAIFinalSummary 等）同样不回调，两边都不计入。
      metrics.modelRounds += 1
      recordPipelineStage(ctx.threadId, ctx.turnId, 'model_round_started', {
        round,
        maxRounds,
      })
    },
    onToolStarted(toolId, name, input) {
      recordToolStarted(ctx.threadId, ctx.turnId, toolId, name, input)
    },
    onToolFinished(toolId, name, _input, output) {
      recordToolFinished(ctx.threadId, ctx.turnId, toolId, name, output)
    },
    onApprovalRequested(request, signal) {
      return requestAgentApproval({
        id: request.id,
        threadId: ctx.threadId,
        turnId: ctx.turnId,
        toolName: request.toolName,
        toolInput: request.toolInput,
      }, signal)
    },
    /*
     * 用户在本轮进行中追加的内容（补充提示词 / 立即结束）。
     *
     * 信箱按会话 id 存（见 turn-injection.ts），模型循环每发起一次请求前取一次，
     * 取走即清空 —— 于是一次追加只会落在「下一次模型调用」上，正是需求要的语义：
     * 不中断循环，只在下一轮提示词里注入。
     */
    takeUserInjection() {
      const injection = takeTurnInjection(ctx.threadId)
      /*
       * 记下「这一次取走的还没真正送达」。
       *
       * 模型循环取走之后若这次请求失败（网络 / 非 2xx / 流中断），整轮会被外层
       * 重试，而重试从原始 messages 重新开始 —— 取走的内容就丢了。这里先把它们
       * 攒在本轮上下文里，`chatWithModel` 抛错时统一放回信箱（见 runAgentTurn 的
       * catch），下一次尝试会重新注入。
       */
      if (injection) consumed.push(injection)
      return injection
    },
    shouldFinishNow() {
      return peekFinishNow(ctx.threadId)
    },
  }
}

function latestUserQuestion(messages: ChatMessage[]) {
  let latestUserMessage: ChatMessage | undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') {
      latestUserMessage = messages[index]
      break
    }
  }
  if (!latestUserMessage) return undefined
  const content = latestUserMessage.content.trim()
  if (content) return content
  if (latestUserMessage.attachments?.length) {
    return latestUserMessage.attachments.map((attachment) => attachment.name).join(', ')
  }
  return undefined
}

export async function runAgentTurn(
  model: ModelProfile,
  messages: ChatMessage[],
  ctx: TurnContext,
  signal: AbortSignal | undefined,
  workspaceRoot: string | undefined,
  locale?: AgentPromptLocale,
  resolveTrustDepth?: AgentTrustDepthResolver,
  callType = 'agent_chat',
  metrics?: TurnMetrics,
): Promise<ChatResult> {
  const state: TurnStreamState = {
    reasoningItemId: crypto.randomUUID(),
    textItemId: crypto.randomUUID(),
    reasoningText: '',
    contentText: '',
    inputTokens: 0,
    outputTokens: 0,
  }

  recordTurnStarted(ctx.threadId, ctx.turnId)
  recordPipelineStage(ctx.threadId, ctx.turnId, 'pre_send')

  /** 本轮成功送达过（或正在尝试送达）的追加内容；失败时全部放回信箱。 */
  const consumedInjections: AgentTurnInjection[] = []

  try {
    const result = await chatWithModel(
      model,
      messages,
      signal,
      workspaceRoot,
      buildRuntimeHooks(ctx, state, metrics ?? { modelRounds: 0 }, consumedInjections),
      locale,
      () => resolveTrustDepth?.(ctx.threadId, 'full') ?? 'full',
      {
        sessionId: ctx.threadId,
        userQuestion: latestUserQuestion(messages),
        callType,
      },
    )

    recordPipelineStage(ctx.threadId, ctx.turnId, 'response_received')

    const now = new Date().toISOString()
    if (state.reasoningText || result.reasoning) {
      const text = result.reasoning ?? state.reasoningText
      recordItemCompleted(ctx.threadId, ctx.turnId, state.reasoningItemId, makeTextItem({
        id: state.reasoningItemId,
        threadId: ctx.threadId,
        turnId: ctx.turnId,
        kind: 'assistant_reasoning',
        status: 'completed',
        text,
        createdAt: now,
        finishedAt: now,
      }))
    }

    if (state.contentText || result.content) {
      const text = result.content || state.contentText
      recordItemCompleted(ctx.threadId, ctx.turnId, state.textItemId, makeTextItem({
        id: state.textItemId,
        threadId: ctx.threadId,
        turnId: ctx.turnId,
        kind: 'assistant_text',
        status: 'completed',
        text,
        createdAt: now,
        finishedAt: now,
      }))
    }

    recordTurnCompleted(ctx.threadId, ctx.turnId)
    // 本回合已收尾：信箱里若还留着内容（例如最后才投递的补充），不能带到下一轮。
    clearTurnInjection(ctx.threadId)
    /*
     * 取走这一轮的干预留痕，挂到即将生成的助手消息上。
     *
     * 位置放在「回合成功」这一侧：只有真的产出了回答，才谈得上「这条结论是被干预过的」。
     * 失败 / 中止的回合没有助手消息可挂（另见 catch 里的清理）。
     */
    const intervention = takeTurnIntervention(ctx.threadId)
    const touchedFilePaths = touchedFilePathsFromToolRuns(result.toolRuns)
    return {
      ...result,
      modelRounds: metrics?.modelRounds || result.modelRounds,
      touchedFilePaths: touchedFilePaths.length ? touchedFilePaths : result.touchedFilePaths,
      ...(intervention ? { turnIntervention: intervention } : {}),
      tokenUsage: result.tokenUsage ?? (state.inputTokens || state.outputTokens
        ? {
            inputTokens: state.inputTokens || undefined,
            outputTokens: state.outputTokens || undefined,
          }
        : undefined),
    }
  } catch (e) {
    if (signal?.aborted) {
      // 中止：这一轮已经作废，留着的补充属于「用户没说的话」，直接清掉。
      clearTurnInjection(ctx.threadId)
      // 留痕同理：没有回答可挂，留到下一轮会变成「下一轮被干预过」的错误结论。
      clearTurnIntervention(ctx.threadId)
      recordTurnAborted(ctx.threadId, ctx.turnId)
    } else {
      /*
       * 失败：把这次取走的内容放回信箱。
       *
       * 外层 `runAgentTurnWithTimeoutRetry` 会对瞬时错误重试，而重试是从原始
       * messages 重新构建请求 —— 刚追加的那条 user 消息已经不在了。不还回去，
       * 用户会看到「补充已加入本轮」却一点效果都没有。整轮最终失败时由外层统一清空。
       */
      for (const injection of consumedInjections) {
        restoreTurnInjection(ctx.threadId, injection)
      }
      const message = e instanceof Error ? e.message : String(e)
      recordTurnFailed(ctx.threadId, ctx.turnId, message)
    }
    throw e
  }
}

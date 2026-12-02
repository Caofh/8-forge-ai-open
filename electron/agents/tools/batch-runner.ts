import type { AgentTrustDepth } from '../../../shared/agents/types'
import type { AgentRuntimeHooks } from '../../../shared/agents/runtime-hooks'
import { AgentErrors } from '../../../shared/agents/errors'
import { isAbortError, throwIfAborted } from '../abort'
import { executeAgentTool } from './executor'

/**
 * 一轮 tool_call 的执行调度。
 *
 * 背景（本地 7 天实测）：41% 的模型响应会一次返回 2 个 tool_call，而旧实现是
 * `for (const call of toolCalls) { await execute(...) }` —— 全部串行。这里面大量是
 * 彼此无依赖的只读调用（两个 read_file、read_file + grep、两个 web_search），
 * 串行执行把本可以重叠的等待时间叠加成了墙钟时间。
 *
 * 现在按「连续且只读」切成批次并发执行；任何带副作用的工具（写文件、跑命令、开终端、
 * 控制 UI、MCP 调用）仍然串行，并且保持原有顺序与审批语义。
 */

/**
 * 只读、无副作用、彼此无依赖，可以安全并发执行的工具。
 *
 * 刻意收得很紧：只放「纯粹读取外部状态」的工具。像 webview_eval / mcp_call_tool
 * 虽然多数时候也只是读，但它们能触发页面交互与服务端副作用，两个并发调用在同一
 * 目标上交错执行时行为不可预测，因此一律串行。
 */
const PARALLEL_SAFE_TOOLS = new Set([
  'read_file',
  'web_search',
  'baidu_search',
  'webview_snapshot',
  'webview_console',
  'terminal_snapshot',
])

/** 单批并发上限：再高不会更快（上游多为 IO 等待），但会让事件流更难读。 */
const PARALLEL_BATCH_LIMIT = 4

export function isParallelSafeTool(name: string) {
  return PARALLEL_SAFE_TOOLS.has(name)
}

export interface BatchToolCall {
  id: string
  name: string
  args: string
}

export interface BatchToolContext {
  workspaceRoot?: string
  signal?: AbortSignal
  runtime?: AgentRuntimeHooks
  trustDepth: AgentTrustDepth
  threadId?: string
  /** 本回合 id，透传给 `ask-me` 等需要在 UI 上挂到「这一轮」的工具。 */
  turnId?: string
  /** 审批回调；返回 false 表示用户拒绝执行 */
  askApproval: (call: BatchToolCall) => Promise<boolean>
  /**
   * 该工具是否需要用户审批。
   *
   * 需要审批的调用绝不并发：否则一次返回 2 个 web_search 时会同时弹出两个审批框，
   * 用户看到的顺序与模型给出的顺序还可能相反。这类调用退化为串行，语义与改造前一致。
   */
  requiresApproval?: (name: string) => boolean
}

async function runSingleCall(call: BatchToolCall, ctx: BatchToolContext): Promise<string> {
  throwIfAborted(ctx.signal)
  const approved = await ctx.askApproval(call)
  if (!approved) {
    const denied = 'Error: Tool execution denied by user approval settings.'
    ctx.runtime?.onToolFinished?.(call.id, call.name, call.args, denied)
    return denied
  }
  ctx.runtime?.onToolStarted?.(call.id, call.name, call.args)
  try {
    const output = await executeAgentTool(
      call.name,
      call.args,
      ctx.workspaceRoot,
      ctx.signal,
      { threadId: ctx.threadId, turnId: ctx.turnId, toolCallId: call.id },
    )
    ctx.runtime?.onToolFinished?.(call.id, call.name, call.args, output)
    return output
  } catch (error) {
    if (isAbortError(error) || ctx.signal?.aborted) throw new Error(AgentErrors.ABORTED)
    const message = error instanceof Error ? error.message : String(error)
    const output = `Error: ${message}`
    ctx.runtime?.onToolFinished?.(call.id, call.name, call.args, output)
    return output
  }
}

async function runBatch(
  calls: BatchToolCall[],
  ctx: BatchToolContext,
  outputs: string[],
  startIndex: number,
) {
  let cursor = 0
  const workers = Array.from({ length: Math.min(PARALLEL_BATCH_LIMIT, calls.length) }, async () => {
    while (cursor < calls.length) {
      const offset = cursor
      cursor += 1
      const call = calls[offset]
      outputs[startIndex + offset] = await runSingleCall(call, ctx)
    }
  })
  await Promise.all(workers)
}

/**
 * 执行一轮工具调用，返回与入参**顺序一致**的输出数组。
 *
 * 顺序一致性很重要：tool 结果消息必须与 assistant 声明的 tool_call_id 一一对应，
 * 而 UI 上的执行顺序也应与模型给出的顺序一致。因此并发只影响「何时开始」，
 * 不影响「结果落位」。
 */
export async function runToolCallsInOrder(
  calls: BatchToolCall[],
  ctx: BatchToolContext,
): Promise<string[]> {
  const outputs = new Array<string>(calls.length)
  const isBatchable = (call: BatchToolCall) => (
    isParallelSafeTool(call.name)
    // 需要审批的调用必须串行：多个审批框同时弹出会打乱顺序、也让用户困惑。
    && !ctx.requiresApproval?.(call.name)
  )

  let index = 0
  while (index < calls.length) {
    if (isBatchable(calls[index])) {
      let end = index
      while (end < calls.length && isBatchable(calls[end])) end += 1
      const batch = calls.slice(index, end)
      // 单条也走同一路径，避免两套分支的行为差异。
      if (batch.length === 1) {
        outputs[index] = await runSingleCall(batch[0], ctx)
      } else {
        await runBatch(batch, ctx, outputs, index)
      }
      index = end
      continue
    }
    outputs[index] = await runSingleCall(calls[index], ctx)
    index += 1
  }
  return outputs
}

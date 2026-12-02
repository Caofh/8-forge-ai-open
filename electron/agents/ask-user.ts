import { ipcMain } from 'electron'
import type { AgentAskAnswer, AgentAskRequest } from '../../shared/agents/ask-user'
import { AGENT_ASK_TIMEOUT_MS } from '../../shared/agents/ask-user'
import { recordRuntimeEvent } from './runtime/recorder'

/**
 * 「ask-me」的等待实现：把这次工具调用**挂起**，直到用户点按钮 / 自己输入后确定 / 放弃。
 *
 * ── 为什么不额外推一条 IPC 事件 ───────────────────────────────────────────
 * 卡片所需的全部信息在 `tool_call_started` 里就有了（工具名 + 参数），而渲染层本来
 * 就在订阅运行时事件。再推一条 `agent:ask-requested` 只会让同一张卡片有两个数据源：
 * 一个来自事件、一个来自过程块，谁的 `seq` 先到谁先画，最后必然要靠去重逻辑兜。
 * 因此这里只留一条通道 —— 运行时事件负责「画」，`agent:ask-response` 负责「答」。
 *
 * ── 超时 ──────────────────────────────────────────────────────────────────
 * 提问是「等用户」而不是「等机器」，给得比审批（5 分钟）更长：用户在读代码、
 * 想方案、甚至去翻日志，10 分钟比较贴近真实使用。**超时即结束本回合**，不替用户
 * 选择（细节见 `AGENT_ASK_TIMEOUT_MS` 的注释）。
 */
type PendingAsk = {
  resolve: (answer: AgentAskAnswer) => void
  timeout: ReturnType<typeof setTimeout>
  /** 哪个会话在等这张卡：用户点「立即结束」时要按会话把待答项收掉。 */
  threadId: string
}

/**
 * 按 request.id（= 工具调用 id）登记的待答项。
 *
 * 用 Map 而不是「一个全局当前提问」：同一会话里可以同时有多张卡片（模型一次返回
 * 两个 tool_call 时），用户在第二张上作答也必须有明确归属，否则会答到别人那张卡。
 */
const pendingAsks = new Map<string, PendingAsk>()

export interface RequestAgentAskOptions {
  threadId?: string
  turnId?: string
  toolCallId?: string
  request: AgentAskRequest
  signal?: AbortSignal
}

export async function requestAgentAsk(options: RequestAgentAskOptions): Promise<AgentAskAnswer> {
  const { request, signal } = options
  const threadId = options.threadId?.trim() ?? ''
  /*
   * 没有会话就没有承载卡片的地方（工作流后台节点、「问AI」小卡片都是这种情形）。
   * 这里不抛错而是回一条「不可用」，让模型知道换个方式问：抛错会中断整轮工具循环，
   * 而它其实还能把问题写进正文里等用户下一轮回答。
   */
  if (!threadId) {
    return { kind: 'cancelled', reason: 'unavailable' }
  }

  recordRuntimeEvent({
    kind: 'user_input_requested',
    threadId,
    ...(options.turnId ? { turnId: options.turnId } : {}),
    itemId: options.toolCallId ?? request.id,
    detail: {
      askId: request.id,
      request,
      ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
    },
  })

  return await new Promise<AgentAskAnswer>((resolve) => {
    const finish = (answer: AgentAskAnswer) => {
      const pending = pendingAsks.get(request.id)
      if (!pending) return
      clearTimeout(pending.timeout)
      pendingAsks.delete(request.id)
      signal?.removeEventListener('abort', abortHandler)
      /*
       * 结果事件里带上「最终答案」：事件流里能看出这次提问等到了什么，
       * 排查「模型为什么这么答」时不必再回头解析工具输出的 JSON。
       */
      recordRuntimeEvent({
        kind: 'user_input_resolved',
        threadId,
        ...(options.turnId ? { turnId: options.turnId } : {}),
        itemId: options.toolCallId ?? request.id,
        detail: {
          askId: request.id,
          answer,
          answered: answer.kind !== 'cancelled',
          ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
        },
      })
      resolve(answer)
    }

    const abortHandler = () => finish({ kind: 'cancelled', reason: 'aborted' })
    const timeout = setTimeout(
      () => finish({ kind: 'cancelled', reason: 'timeout' }),
      AGENT_ASK_TIMEOUT_MS,
    )
    pendingAsks.set(request.id, { resolve: finish, timeout, threadId })

    if (signal) {
      if (signal.aborted) {
        abortHandler()
        return
      }
      signal.addEventListener('abort', abortHandler, { once: true })
    }
  })
}

/**
 * 取消某个会话里所有还在等作答的卡片。
 *
 * 用户点「立即结束」时模型可能正卡在 ask-me 上：这时它根本不会去读下一条请求
 * （工具还没返回，循环停在原地等），「收尾」指令要等到 10 分钟超时才可能生效。
 * 因此先把这些待答项以 `dismissed` 收掉 —— 工具立刻返回、循环继续，
 * 下一次调用就能拿到收尾指令。用 `dismissed` 而不是 `abort`：
 * abort 会把整轮作废，而这里要的是「这一轮照常收尾」。
 *
 * 返回被取消的条数，便于调用方判断到底有没有卡在提问上。
 */
export function dismissPendingAsks(threadId: string): number {
  const target = threadId.trim()
  if (!target) return 0
  let count = 0
  for (const [id, pending] of [...pendingAsks.entries()]) {
    if (pending.threadId !== target) continue
    pending.resolve({ kind: 'cancelled', reason: 'dismissed' })
    count += 1
    // finish 内部已从 map 里删除；这里只是防御性兜底（resolve 同步执行）。
    pendingAsks.delete(id)
  }
  return count
}

/** 渲染层回包：把答案交给正在等待的那次工具调用。重复回包直接忽略。 */
export function registerAgentAskHandlers() {
  ipcMain.on('agent:ask-response', (_event, payload: { id?: string; answer?: AgentAskAnswer }) => {
    const id = payload?.id
    const answer = payload?.answer
    if (!id || !answer || typeof answer !== 'object') return
    pendingAsks.get(id)?.resolve(answer)
  })
}

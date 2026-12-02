import type { ModelStreamHandler } from '../runtime/chunks'
import type { AgentTurnInjection } from './user-injection'

export interface AgentApprovalRequest {
  id: string
  toolName: string
  toolInput: string
}

/** Agent loop 运行时钩子：模型 chunk + 工具生命周期 */
export interface AgentRuntimeHooks {
  onChunk?: ModelStreamHandler
  /**
   * 本回合 id。
   *
   * 钩子本身每次重试都会重新创建，回合 id 由 `runAgentTurn` 持有并透传，
   * 于是工具侧（`ask-me` 等需要把 UI 挂到具体回合的工具）能拿到与运行时事件
   * 同一个 turnId，卡片才会跟着「这一轮」而不是整条会话走。
   */
  turnId?: string
  onModelRoundStarted?: (round: number, maxRounds?: number) => void
  onToolStarted?: (toolId: string, name: string, input: string) => void
  onToolFinished?: (toolId: string, name: string, input: string, output: string) => void
  onApprovalRequested?: (request: AgentApprovalRequest, signal?: AbortSignal) => Promise<boolean>

  /**
   * 暂停点回调：每发起一次模型请求**之前**调用，用来把用户这期间追加进来的内容
   * 塞进本轮的 messages。
   *
   * 为什么是「拉」而不是「推」：补充提示词不能直接写进 agent 的消息数组 ——
   * 那个数组正在被工具循环读写，从别的链路推进去会插到 assistant/tool 之间，
   * 造出非法消息序列（OpenAI 的 tool 消息必须紧跟带 tool_calls 的 assistant）。
   * 因此只在循环的稳定暂停点（一次请求结束、下一次请求尚未发起）取走信箱，
   * 追加到末尾就一定是合法位置，而且天然「在下一次调用里生效」。
   *
   * 返回 `takeUserInjection` 就必然有内容（主进程那边取走即清空），没有时返回
   * undefined，不产生任何行为。
   */
  takeUserInjection?: () => AgentTurnInjection | undefined

  /**
   * 只看一眼「本轮是否已被要求立即结束」，不消费信箱。
   *
   * 用在**一批工具结果刚回来、还没执行这批工具**的间隙：用户此刻点了「立即结束」，
   * 再把这批工具跑下去就等于「继续循环」。有了这个信号，provider 可以跳过一次
   * 工具执行直接收口 —— 代价是这批工具没跑（它们的调用已写进 assistant 消息，
   * 历史里仍能看到），收益是用户的「结束」立刻生效而不是再等一整轮。
   */
  shouldFinishNow?: () => boolean
}

export type AgentModelCallType =
  | 'agent_chat'
  | 'side_chat'
  | 'parallel_requirement'
  | 'preset_ai_task'
  | 'git_commit_message'
  | 'branch_name'
  | 'ai_translation'
  | 'unknown'

export interface AgentModelLogContext {
  sessionId?: string
  userQuestion?: string
  callType?: AgentModelCallType | string
}

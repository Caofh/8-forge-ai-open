export type ScheduledTaskActionType = 'shell' | 'openUrl' | 'push' | 'workflow' | 'agentPrompt'

/**
 * Agent Prompt 动作的会话落点：
 * - `new`：到点后在目标项目中新建一个会话再发送（默认，保持历史行为）；
 * - `existing`：到点后把这段 Prompt 追加到用户指定的既有会话中执行。
 */
export type ScheduledTaskAgentPromptSessionMode = 'new' | 'existing'

export type ScheduledTaskRunStatus = 'success' | 'failed' | 'running' | 'skipped'

export interface ScheduledTaskDraft {
  name: string
  schedule: string
  description: string
  enabled: boolean
  /** 定时任务执行后是否推送系统通知，默认开启 */
  notifyOnRun: boolean
  actionType: ScheduledTaskActionType
  actionPayload: string
  targetProjectId?: string
  /**
   * Agent Prompt 动作：会话落点（新建会话 / 追加到既有会话），缺省按 `new` 处理。
   */
  agentPromptSessionMode?: ScheduledTaskAgentPromptSessionMode
  /**
   * Agent Prompt 动作：`agentPromptSessionMode === 'existing'` 时追加的目标会话 id。
   */
  agentPromptSessionId?: string
  workflowId?: string
  /**
   * 工作流动作：到点执行时追加传入的参数 JSON 文本（选填）。
   *
   * 与项目预设任务同构：字段会与开始节点「运行参数」合并，同名以这里为准。
   */
  workflowInput?: string
  workingDirectory?: string
}

export interface ScheduledTask extends ScheduledTaskDraft {
  id: string
  createdAt: string
  updatedAt: string
  lastRunAt?: string
  nextRunAt?: string
  lastRunStatus?: ScheduledTaskRunStatus
  lastRunMessage?: string
}

export interface ScheduledTaskRunLog {
  id: string
  taskId: string
  taskName: string
  actionType: ScheduledTaskActionType
  startedAt: string
  finishedAt?: string
  status: ScheduledTaskRunStatus
  message: string
}

export interface ScheduledTaskAgentPromptCompletedPayload {
  taskId: string
  projectId: string
  sessionId: string
  /**
   * 本次运行对应的会话模式：
   * - `new`：定时任务在目标项目里新建了一条会话，需要在左侧列表中露出来；
   * - `existing`：把提示词追加到了既有会话，列表顺序/标题已变化但不新增条目。
   * 缺省按 `new` 处理（兼容旧版主进程）。
   */
  sessionMode?: 'new' | 'existing'
}

export interface ScheduledTasksChangedPayload {
  tasks: ScheduledTask[]
}

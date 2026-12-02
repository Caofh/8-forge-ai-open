import { AgentErrors } from '../agents/errors'

export const WorkflowErrors = {
  NOT_FOUND: 'workflow.errors.notFound',
  NAME_EMPTY: 'workflow.errors.nameEmpty',
  INVALID_GRAPH: 'workflow.errors.invalidGraph',
  RUN_NOT_FOUND: 'workflow.errors.runNotFound',
  TEMPLATE_NOT_FOUND: 'workflow.errors.templateNotFound',
  AGENT_NO_MODEL: 'workflow.errors.agentNoModel',
  AGENT_EMPTY_PROMPT: 'workflow.errors.agentEmptyPrompt',
  ABORTED: 'workflow.errors.aborted',
  INVALID_RUN_INPUT: 'workflow.errors.invalidRunInput',
  INVALID_CALLER_INPUT: 'workflow.errors.invalidCallerInput',
  SAMPLE_NOT_FOUND: 'workflow.errors.sampleNotFound',
} as const

/**
 * 错误码 → 一句话人话说明。
 *
 * 渲染层会走 i18n 翻译这些 key；但**交给模型的工具结果**没有 i18n 上下文 ——
 * Ai-agent 的 `run_workflow` 把这个字符串直接作为工具输出返回，若原样吐出
 * `workflow.errors.agentNoModel`，模型只能猜这是「配置问题」还是「代码 bug」。
 * 因此附带一句说明（含原始 key，便于用户对照界面的提示）。
 *
 * 键里同时收进了 `agent.errors.*` 中确实会从工作流节点冒出来的几个：
 * 工作流的 tool 节点执行内置工具，节点 error 里存的正是这些 key。
 */
const WORKFLOW_ERROR_HINTS: Record<string, string> = {
  [WorkflowErrors.NOT_FOUND]: '工作流不存在，可能已被删除',
  [WorkflowErrors.NAME_EMPTY]: '工作流名称为空',
  [WorkflowErrors.INVALID_GRAPH]: '工作流结构不合法（缺少开始节点或结束节点）',
  [WorkflowErrors.RUN_NOT_FOUND]: '运行记录不存在',
  [WorkflowErrors.TEMPLATE_NOT_FOUND]: '节点模板不存在',
  [WorkflowErrors.AGENT_NO_MODEL]: '还没有配置并选中模型，请先在 AI-agent 设置里选模型',
  [WorkflowErrors.AGENT_EMPTY_PROMPT]: 'Agent 节点提示词为空',
  [WorkflowErrors.ABORTED]: '运行已中止',
  [WorkflowErrors.INVALID_RUN_INPUT]: '开始节点的运行参数不是合法的 JSON 对象',
  [WorkflowErrors.INVALID_CALLER_INPUT]: '引用方传入的参数不是合法的 JSON 对象',
  [WorkflowErrors.SAMPLE_NOT_FOUND]: '示例工作流不存在',
  [AgentErrors.ABORTED]: '运行已中止',
  [AgentErrors.TERMINAL_MAC_ONLY]: '终端工具只能在 macOS 上使用',
  [AgentErrors.SEARCH_BLOCKED]: '搜索被拦截，请稍后再试或换个关键词',
}

export function formatWorkflowError(raw: string): string {
  const hint = WORKFLOW_ERROR_HINTS[raw]
  if (!hint) return raw
  return `${hint}（${raw}）`
}

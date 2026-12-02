import type { WorkflowDefinition, WorkflowRun } from './types'
import { formatWorkflowError } from './errors'

/**
 * 把一次工作流运行压成一段模型能直接读的结果文本。
 *
 * 用途：`run_workflow` 内置工具的返回值。模型不打开「运行面板」，它只拿到这段文本 ——
 * 因此要包含三件事：
 *   1. 结果状态 + 结束节点的 `finalValue`（用户真正要的那个值）；
 *   2. 每个节点做了什么（哪一步失败了一眼能看到）；
 *   3. 运行 id（用户要回看细节时能对上）。
 *
 * 节点输出普遍很长（`run_command` 会带上 stdout/stderr 全文），逐节点截断，
 * 避免一次工具结果把上下文占满；结束节点的 `finalValue` 优先完整保留。
 */

const NODE_OUTPUT_MAX = 1200
const FINAL_OUTPUT_MAX = 8000

function clipText(text: string, max: number) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…[已截断，原文共 ${text.length} 字符]`
}

function stringify(value: unknown, max: number) {
  if (value === undefined) return ''
  if (typeof value === 'string') return clipText(value.trim(), max)
  try {
    return clipText(JSON.stringify(value, null, 2), max)
  } catch {
    return clipText(String(value), max)
  }
}

function nodeResultText(output: Record<string, unknown> | undefined) {
  if (!output || !Object.keys(output).length) return ''
  /**
   * 结束节点输出 `{ ok, final, finalValue }`，其中 `final` 是原始回显、`finalValue` 是结果值。
   * 报告里要的是后者，所以带 `finalValue` 的输出把它排在前面；工具节点的 `result`
   * （带 exit code 的回显）对排查更有用，维持原顺序。
   */
  const preferred = 'finalValue' in output
    ? ['finalValue', 'final', 'result', 'content']
    : ['final', 'result', 'resultValue', 'content']
  for (const key of preferred) {
    if (key in output) {
      const text = stringify(output[key], NODE_OUTPUT_MAX)
      if (text) return text
    }
  }
  const outputKey = output.outputKey
  if (typeof outputKey === 'string' && outputKey in output) {
    const text = stringify(output[outputKey], NODE_OUTPUT_MAX)
    if (text) return text
  }
  return stringify(output, NODE_OUTPUT_MAX)
}

/**
 * 结束节点产出的最终值（`finalValue`）。
 *
 * 结束节点的输出有两个字段（见 `shared/workflow/end-output.ts` 的 `resolveEndNodeFinalValue`）：
 *   - `final`：上游节点的 `result`（`run_command` 是完整回显、`run_workflow` 是子流程运行报表）；
 *   - `finalValue`：上游节点的 `resultValue`，调用方要的干净结果值。
 *
 * 两个消费方要的东西一样 —— 都是「这条工作流算出了什么」：
 *   - Ai-agent 读整段结果文本（`formatWorkflowRunForAgent`）；
 *   - 工作流的工具节点只关心子工作流的结果，那必须是 `finalValue`，
 *     而不是带命令回显的 `final`，否则下游拿到的是一段原始输出不是答案。
 *
 * 老版本存下的运行记录只有 `final`，因此这里回落。
 */
export function getWorkflowRunResultValue(run: WorkflowRun): { found: boolean; value?: unknown } {
  const entry = findEndNodeOutput(run)
  if (!entry) return { found: false }
  return { found: true, value: entry.finalValue !== undefined ? entry.finalValue : entry.final }
}

/**
 * 结束节点输出的两个字段（`final` = 上游 `result`、`finalValue` = 上游 `resultValue`）。
 *
 * 定位靠 `'final' in output`：只有结束节点会输出 `final`。不能用 `finalValue` 定位 ——
 * 老版本运行记录没有这个字段，会一条都认不出来。
 */
function findEndNodeOutput(run: WorkflowRun): { final?: unknown; finalValue?: unknown } | null {
  const entry = Object.entries(run.nodeStates).find(
    ([, state]) => state.output && 'final' in (state.output as Record<string, unknown>),
  )
  if (!entry) return null
  const output = entry[1].output as Record<string, unknown>
  return { final: output.final, finalValue: output.finalValue }
}

/** 循环体节点的状态 key 形如 `<nodeId>@loop-1`，还原成带轮次的标签 */
function nodeLabel(nodeId: string, workflow?: WorkflowDefinition | null) {
  const [baseId, loopSuffix] = nodeId.split('@')
  const node = workflow?.nodes.find((item) => item.id === baseId)
  const name = node ? `${node.label || node.type} [${node.type}]` : baseId.slice(0, 8)
  return loopSuffix ? `${name} @${loopSuffix}` : name
}

export function formatWorkflowRunForAgent(
  run: WorkflowRun,
  workflow?: WorkflowDefinition | null,
): string {
  const lines: string[] = [
    `工作流运行结果：status = ${run.status}`,
    `工作流：${workflow?.name ?? run.workflowId}（id ${run.workflowId}, v${run.workflowVersion}）`,
    `运行 id：${run.id}`,
  ]

  const endOutput = findEndNodeOutput(run)
  if (endOutput) {
    // 老版本运行记录只有 final，此时它就是唯一的「结果值」
    const hasFinalValue = endOutput.finalValue !== undefined
    const valueText = stringify(hasFinalValue ? endOutput.finalValue : endOutput.final, FINAL_OUTPUT_MAX)
    lines.push('', `结束节点输出（${hasFinalValue ? 'finalValue' : 'final'}）：`, valueText || '（空）')
    /**
     * `final` 是「给人看」的那份：`run_command` 上游时会带上 command / exit code 回显。
     * 当它是 finalValue 的超集（回显里就含结果）时不再重复一遍，避免白占上下文。
     */
    const finalText = stringify(endOutput.final, FINAL_OUTPUT_MAX)
    if (hasFinalValue && finalText && finalText !== valueText && !finalText.includes(valueText)) {
      lines.push('', '结束节点原始输出（final）：', finalText)
    }
  }

  lines.push('', '各节点：')
  for (const [nodeId, state] of Object.entries(run.nodeStates)) {
    // error 可能是 i18n key（`workflow.errors.aborted`）或下游工具抛出的
    // `agent.errors.*`：模型没有 i18n 上下文，原样吐出去它只能猜。
    const error = state.error ? `：${formatWorkflowError(state.error)}` : ''
    const result = nodeResultText(state.output)
    lines.push(`- ${nodeLabel(nodeId, workflow)} [${state.status}]${error}${result ? ` → ${result}` : ''}`)
  }

  if (run.status === 'failed') {
    lines.push('', '运行失败：请把失败节点的 error 转述给用户，不要假装已经完成。')
  }

  return lines.join('\n')
}

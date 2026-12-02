import type { WorkflowDefinition, WorkflowEdge, WorkflowNode } from './types'
import { resolveVariableBindings } from './set-variable'

/**
 * 把工作流定义压成一段人能读、模型也能读的纯文本。
 *
 * 用途：Ai-agent 的 slash 命令「/工作流」里，用户选中一个工作流即「引入」它的内容。
 * 模型没有读工作流库的工具（read_file 只认工作区路径），所以必须在选中时把结构
 * 快照成文本随消息一起下发 —— 这里只保留「这个工作流做什么、怎么串起来的」，
 * 节点里与语义无关的排版数据（position 等）一律不写，避免白占上下文。
 */

const DATA_VALUE_MAX = 600

function clip(value: string, max = DATA_VALUE_MAX) {
  const text = value.trim()
  if (text.length <= max) return text
  return `${text.slice(0, max)}…[已截断，原文共 ${text.length} 字符]`
}

function stringifyValue(value: unknown) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** 节点里值得写进摘要的字段：按节点类型挑，避免把整份 data 倒出来 */
function nodeDetail(node: WorkflowNode): string {
  const data = node.data ?? {}
  switch (node.type) {
    case 'start':
      return `输入: ${clip(stringifyValue(data.input) || '{}')}`
    case 'agent':
      return [
        stringifyValue(data.prompt) ? `提示词: ${clip(stringifyValue(data.prompt))}` : '',
        stringifyValue(data.outputKey) ? `输出变量: ${stringifyValue(data.outputKey)}` : '',
        stringifyValue(data.toolName) ? `工具: ${stringifyValue(data.toolName)}` : '',
      ].filter(Boolean).join('；')
    case 'condition':
      return stringifyValue(data.expression) ? `条件: ${clip(stringifyValue(data.expression))}` : ''
    case 'parallel':
      return `并行分支数: ${stringifyValue(data.branchCount ?? 2)}`
    case 'loop':
      return [
        stringifyValue(data.itemsExpr) ? `遍历: ${clip(stringifyValue(data.itemsExpr))}` : '',
        stringifyValue(data.itemKey) ? `元素变量: ${stringifyValue(data.itemKey)}` : '',
        stringifyValue(data.maxIterations) ? `最大轮次: ${stringifyValue(data.maxIterations)}` : '',
      ].filter(Boolean).join('；')
    case 'tool':
      return [
        stringifyValue(data.toolName) ? `工具: ${stringifyValue(data.toolName)}` : '',
        stringifyValue(data.arguments) ? `参数: ${clip(stringifyValue(data.arguments))}` : '',
      ].filter(Boolean).join('；')
    case 'set_variable': {
      const rows = resolveVariableBindings(data)
      if (!rows.length) return ''
      const list = rows
        .map((row) => (row.valueExpr ? `${row.key}=${clip(row.valueExpr, 160)}` : row.key))
        .join('，')
      return `变量: ${list}`
    }
    case 'push':
      return stringifyValue(data.content) ? `推送内容: ${clip(stringifyValue(data.content))}` : ''
    case 'end':
      return Array.isArray(data.outputParams) && data.outputParams.length
        ? `输出参数: ${clip(stringifyValue(data.outputParams))}`
        : ''
    default:
      return ''
  }
}

function edgeLabel(edge: WorkflowEdge) {
  return edge.sourceHandle ? `（${edge.sourceHandle}）` : ''
}

export function describeWorkflow(workflow: WorkflowDefinition): string {
  const nodeLabel = (id: string) => {
    const node = workflow.nodes.find((item) => item.id === id)
    return node ? `${node.label || node.type} [${node.type}]` : id
  }

  const lines: string[] = [
    `工作流：${workflow.name}`,
    workflow.description?.trim() ? `描述：${workflow.description.trim()}` : '',
    `版本：v${workflow.version}`,
  ].filter(Boolean)

  const variables = Object.entries(workflow.variables ?? {})
  if (variables.length) {
    lines.push(`默认变量：${variables.map(([key, value]) => `${key}=${clip(stringifyValue(value), 120)}`).join('，')}`)
  }

  lines.push('', `节点（${workflow.nodes.length}）：`)
  for (const node of workflow.nodes) {
    const detail = nodeDetail(node)
    lines.push(`- ${node.label || node.type} [${node.type}]${detail ? ` — ${detail}` : ''}`)
  }

  lines.push('', `连线（${workflow.edges.length}）：`)
  if (!workflow.edges.length) {
    lines.push('- 无')
  } else {
    for (const edge of workflow.edges) {
      lines.push(`- ${nodeLabel(edge.source)} → ${nodeLabel(edge.target)}${edgeLabel(edge)}`)
    }
  }

  return lines.join('\n')
}

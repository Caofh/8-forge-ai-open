import type { WorkflowEdge, WorkflowNode, WorkflowNodeRunState } from '@shared/workflow/types'
import { normalizeEndOutputParams } from '@shared/workflow/end-output'
import { listSpreadOutputKeys } from '@shared/workflow/tool-output'

export type WorkflowRunDisplayMode = 'markdown' | 'json' | 'plain' | 'empty' | 'fields'

export interface WorkflowRunFieldEntry {
  key: string
  value: unknown
}

export interface WorkflowRunDisplay {
  mode: WorkflowRunDisplayMode
  content: string
  fields?: WorkflowRunFieldEntry[]
}

function pickResultString(output: Record<string, unknown>): string | null {
  const preferredKeys = ['result', 'content']
  for (const key of preferredKeys) {
    const value = output[key]
    if (typeof value === 'string' && value.trim()) return value
  }

  const outputKey = output.outputKey
  if (typeof outputKey === 'string') {
    const value = output[outputKey]
    if (typeof value === 'string' && value.trim()) return value
  }

  return null
}

/** 将工具输出里的「链接: url」转为 markdown 链接，便于点击 */
export function enrichRunOutputMarkdown(text: string) {
  return text
    .replace(/^(\s*)链接:\s*(https?:\/\/\S+)/gm, '$1链接: [$2]($2)')
    .replace(/^(\s*)url:\s*(https?:\/\/\S+)/gim, '$1url: [$2]($2)')
}

export function getWorkflowRunDisplay(
  node: WorkflowNode,
  state: WorkflowNodeRunState,
  options: {
    runningHint?: string
    emptyHint?: string
  } = {},
): WorkflowRunDisplay {
  if (state.error) {
    return { mode: 'plain', content: state.error }
  }

  if (!state.output) {
    if (state.status === 'running') {
      return { mode: 'plain', content: options.runningHint ?? '…' }
    }
    return { mode: 'empty', content: options.emptyHint ?? '' }
  }

  const output = state.output

  if (node.type === 'start') {
    const summary: Record<string, unknown> = {}
    if ('ok' in output) summary.ok = output.ok
    if (Object.keys(summary).length > 0) {
      return { mode: 'json', content: JSON.stringify(summary, null, 2) }
    }
    return { mode: 'plain', content: options.emptyHint ?? '' }
  }

  if (node.type === 'set_variable') {
    const fields: WorkflowRunFieldEntry[] = []
    /**
     * 多变量节点：逐行展示「变量名 → 值」，与面板上的变量行一一对应。
     * 单变量（老节点 / 只有一行）仍用原来的两条字段，保持旧运行记录的观感。
     */
    const rows = Array.isArray(output.vars) ? output.vars : null
    if (rows && rows.length > 1) {
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue
        const record = row as Record<string, unknown>
        const key = String(record.key ?? '').trim()
        if (!key) continue
        fields.push({ key, value: record.value })
      }
      return { mode: 'fields', content: '', fields }
    }

    if (output.key !== undefined && 'value' in output) {
      fields.push({ key: String(output.key), value: output.value })
    }
    if (output.valueExpr !== undefined) {
      fields.push({ key: 'valueExpr', value: output.valueExpr })
    }
    if (fields.length) {
      return { mode: 'fields', content: '', fields }
    }
  }

  if (node.type === 'push') {
    const fields: WorkflowRunFieldEntry[] = []
    if (output.content !== undefined) {
      fields.push({ key: 'content', value: output.content })
    }
    if (output.pushed !== undefined) {
      fields.push({ key: 'pushed', value: output.pushed })
    }
    if (fields.length) {
      return { mode: 'fields', content: '', fields }
    }
  }

  if (node.type === 'end') {
    const final = output.final
    const hasOutputParams = normalizeEndOutputParams(node.data.outputParams).length > 0

    if (hasOutputParams && final && typeof final === 'object' && !Array.isArray(final)) {
      const record = final as Record<string, unknown>
      const entries = Object.entries(record)
      if (entries.length > 0) {
        return {
          mode: 'fields',
          content: '',
          fields: entries.map(([key, value]) => ({ key, value })),
        }
      }
    }

    const upstreams = output.upstreams
    if (!hasOutputParams && Array.isArray(upstreams) && upstreams.length > 1) {
      return {
        mode: 'fields',
        content: '',
        fields: upstreams.map((entry) => {
          const record = entry as Record<string, unknown>
          const key = String(record.label ?? record.key ?? record.nodeId ?? 'result')
          return { key, value: record.value }
        }),
      }
    }

    if (!hasOutputParams && final && typeof final === 'object' && !Array.isArray(final)) {
      const record = final as Record<string, unknown>
      const entries = Object.entries(record)
      if (entries.length > 1) {
        return {
          mode: 'fields',
          content: '',
          fields: entries.map(([key, value]) => ({ key, value })),
        }
      }
    }

    if (typeof final === 'string' && final.trim()) {
      return { mode: 'markdown', content: enrichRunOutputMarkdown(final) }
    }
    if (final && typeof final === 'object' && !Array.isArray(final)) {
      const record = final as Record<string, unknown>
      const text = pickResultString(record)
      if (text) {
        return { mode: 'markdown', content: enrichRunOutputMarkdown(text) }
      }
      if (Object.keys(record).length > 0) {
        return { mode: 'json', content: JSON.stringify(final, null, 2) }
      }
    }
    if (final !== null && final !== undefined) {
      return { mode: 'plain', content: String(final) }
    }
    return { mode: 'empty', content: options.emptyHint ?? '' }
  }

  /**
   * 工具节点调用另一条工作流：主内容给子工作流的产出（resultValue = 子流程结束节点 final）。
   *
   * `result` 是「status = completed / 各节点做了…」的说明文本，是给模型和排查用的；
   * 用户在这个节点上想看的显然是「子流程算出来什么」。说明文本仍留在「原始输出」里。
   */
  if (node.type === 'tool' && output.toolName === 'run_workflow' && output.resultValue !== undefined) {
    const value = output.resultValue
    if (typeof value === 'string' && value.trim()) {
      return { mode: 'markdown', content: enrichRunOutputMarkdown(value) }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>
      const text = pickResultString(record)
      if (text) {
        return { mode: 'markdown', content: enrichRunOutputMarkdown(text) }
      }
      return { mode: 'json', content: JSON.stringify(value, null, 2) }
    }
    if (value !== null) {
      return { mode: 'plain', content: String(value) }
    }
  }

  /**
   * run_javascript 输出的是对象 / 数组时，执行器会把字段打散进节点输出（`a`、`b`…），
   * 节点上「运行输出」要显示**这份打散结果** —— 这才对得上「下游节点输入里能看到 a、b」。
   * 原始 JSON 文本仍留在「输出原始数据」里。
   */
  if (node.type === 'tool' && output.toolName === 'run_javascript') {
    const spreadKeys = listSpreadOutputKeys(output)
    if (spreadKeys.length) {
      const spread: Record<string, unknown> = {}
      for (const key of spreadKeys) spread[key] = output[key]
      return { mode: 'json', content: JSON.stringify(spread, null, 2) }
    }
  }

  if (node.type === 'agent' || node.type === 'tool') {
    const text = pickResultString(output)
    if (text) {
      return { mode: 'markdown', content: enrichRunOutputMarkdown(text) }
    }
  }

  const text = pickResultString(output)
  if (text) {
    return { mode: 'markdown', content: enrichRunOutputMarkdown(text) }
  }

  return { mode: 'json', content: JSON.stringify(output, null, 2) }
}

/** 将字段值格式化为可读文本（非 Markdown） */
export function formatWorkflowRunFieldValue(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** 字段值是否按 Markdown 渲染 */
export function shouldRenderFieldAsMarkdown(value: unknown): value is string {
  return typeof value === 'string'
}

/** 完整原始输出（错误文本或 output 对象 JSON） */
export function formatWorkflowRunRaw(state: WorkflowNodeRunState): string | null {
  if (state.error) return state.error
  if (!state.output) return null
  return JSON.stringify(state.output, null, 2)
}

export interface WorkflowRunInputContext {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  nodeRunStates?: Record<string, WorkflowNodeRunState> | null
}

function findNodeRunState(
  nodeRunStates: Record<string, WorkflowNodeRunState>,
  nodeId: string,
): WorkflowNodeRunState | null {
  if (nodeRunStates[nodeId]) return nodeRunStates[nodeId]

  const loopPrefix = `${nodeId}@loop-`
  const loopStates = Object.entries(nodeRunStates)
    .filter(([key]) => key.startsWith(loopPrefix))
    .map(([, value]) => value)
  return loopStates[loopStates.length - 1] ?? null
}

function getUpstreamRunInputDisplay(
  node: WorkflowNode,
  context: WorkflowRunInputContext | undefined,
  options: {
    runningHint?: string
    emptyHint?: string
  },
): WorkflowRunDisplay | null {
  if (!context?.nodeRunStates || !context.edges.length) return null

  const upstreamIds = [...new Set(
    context.edges
      .filter((edge) => edge.target === node.id)
      .map((edge) => edge.source),
  )]
  if (!upstreamIds.length) return null

  const entries = upstreamIds.map((sourceId) => {
    const upstreamNode = context.nodes.find((item) => item.id === sourceId)
    const runState = findNodeRunState(context.nodeRunStates!, sourceId)
    return {
      nodeId: sourceId,
      label: upstreamNode?.label ?? sourceId.slice(0, 8),
      output: runState?.output ?? null,
      status: runState?.status,
    }
  })

  const readyEntries = entries.filter((entry) => entry.output && Object.keys(entry.output).length > 0)
  if (readyEntries.length) {
    if (readyEntries.length === 1) {
      return {
        mode: 'json',
        content: JSON.stringify(readyEntries[0].output, null, 2),
      }
    }
    return {
      mode: 'fields',
      content: '',
      fields: readyEntries.map((entry) => ({
        key: entry.label,
        value: entry.output,
      })),
    }
  }

  if (entries.some((entry) => entry.status === 'running')) {
    return { mode: 'plain', content: options.runningHint ?? '…' }
  }

  return null
}

function resolveRunInputPayload(
  node: WorkflowNode,
  state: WorkflowNodeRunState,
): Record<string, unknown> | null {
  if (state.input && Object.keys(state.input).length > 0) {
    return state.input
  }

  const output = state.output
  if (!output) return null

  if (node.type === 'tool') {
    const payload: Record<string, unknown> = {}
    if (output.toolName) payload.toolName = output.toolName
    if (output.arguments !== undefined) {
      payload.arguments = typeof output.arguments === 'string'
        ? tryParseRunJson(output.arguments)
        : output.arguments
    }
    return Object.keys(payload).length ? payload : null
  }

  if (node.type === 'agent' && output.prompt) {
    return { prompt: output.prompt }
  }

  return null
}

function tryParseRunJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export function getWorkflowRunInputDisplay(
  node: WorkflowNode,
  state: WorkflowNodeRunState,
  options: {
    runningHint?: string
    emptyHint?: string
  } = {},
  context?: WorkflowRunInputContext,
): WorkflowRunDisplay {
  if (node.type === 'start') {
    return { mode: 'empty', content: options.emptyHint ?? '' }
  }

  const upstreamDisplay = getUpstreamRunInputDisplay(node, context, options)
  if (upstreamDisplay) return upstreamDisplay

  const input = resolveRunInputPayload(node, state)

  if (!input || !Object.keys(input).length) {
    if (state.status === 'running') {
      return { mode: 'plain', content: options.runningHint ?? '…' }
    }
    return { mode: 'empty', content: options.emptyHint ?? '' }
  }

  if (node.type === 'agent' && typeof input.prompt === 'string') {
    return { mode: 'plain', content: input.prompt }
  }

  if (node.type === 'tool') {
    const payload: Record<string, unknown> = {}
    if (input.toolName) payload.toolName = input.toolName
    if (input.arguments !== undefined) payload.arguments = input.arguments
    return { mode: 'json', content: JSON.stringify(payload, null, 2) }
  }

  return { mode: 'json', content: JSON.stringify(input, null, 2) }
}

export function getStartWorkflowInputDisplay(
  state: WorkflowNodeRunState,
  options: {
    runningHint?: string
    emptyHint?: string
  } = {},
): WorkflowRunDisplay {
  if (state.error) {
    return { mode: 'plain', content: state.error }
  }

  if (!state.output) {
    if (state.status === 'running') {
      return { mode: 'plain', content: options.runningHint ?? '…' }
    }
    return { mode: 'empty', content: options.emptyHint ?? '' }
  }

  const input = state.output.input
  if (input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length > 0) {
    return { mode: 'json', content: JSON.stringify(input, null, 2) }
  }

  return { mode: 'empty', content: options.emptyHint ?? '' }
}

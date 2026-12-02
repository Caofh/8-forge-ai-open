import type { WorkflowEdge, WorkflowNode, WorkflowNodeRunState, WorkflowNodeType } from './types'
import { listVariableKeys, resolveVariableBindings } from './set-variable'

export interface EndUpstreamSource {
  nodeId: string
  label: string
  type: WorkflowNodeType
  output: Record<string, unknown>
}

export interface EndUpstreamMetaEntry {
  nodeId: string
  label: string
  type: WorkflowNodeType
  key: string
  value: unknown
}

export interface WorkflowEndOutputParam {
  /** 输出参数名 */
  key: string
  /** 上下文路径，如 last.result、variables.profile */
  sourcePath: string
}

/** 结束节点输出字段分组：工作流全局变量（set_variable 写入） */
export const END_OUTPUT_VARIABLES_GROUP = '__workflow_variables__'

function formatFieldPreview(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') {
    const trimmed = value.replace(/\s+/g, ' ').trim()
    if (!trimmed) return '""'
    return trimmed.length > 48 ? `${trimmed.slice(0, 48)}…` : trimmed
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.length}]`
  if (typeof value === 'object') return `{${Object.keys(value).length}}`
  return String(value)
}

export function flattenOutputFieldPaths(
  value: unknown,
  prefix = '',
  maxDepth = 4,
): Array<{ path: string; preview: string }> {
  const results: Array<{ path: string; preview: string }> = []

  if (value === null || value === undefined) {
    if (prefix) results.push({ path: prefix, preview: formatFieldPreview(value) })
    return results
  }

  if (Array.isArray(value)) {
    if (prefix) results.push({ path: prefix, preview: formatFieldPreview(value) })
    if (maxDepth > 1) {
      value.slice(0, 5).forEach((item, index) => {
        results.push(...flattenOutputFieldPaths(item, `${prefix}.${index}`, maxDepth - 1))
      })
    }
    return results
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (!entries.length) {
      if (prefix) results.push({ path: prefix, preview: '{}' })
      return results
    }
    for (const [key, child] of entries) {
      const childPath = prefix ? `${prefix}.${key}` : key
      if (child !== null && typeof child === 'object' && maxDepth > 1) {
        results.push(...flattenOutputFieldPaths(child, childPath, maxDepth - 1))
      } else {
        results.push({ path: childPath, preview: formatFieldPreview(child) })
      }
    }
    return results
  }

  if (prefix) results.push({ path: prefix, preview: formatFieldPreview(value) })
  return results
}

const DEFAULT_SOURCE_PATHS: Partial<Record<WorkflowNodeType, string[]>> = {
  tool: ['last.ok', 'last.toolName', 'last.arguments', 'last.resultValue', 'last.result'],
  agent: ['last.ok', 'last.result', 'last.prompt', 'last.outputKey', 'last.reasoning'],
  condition: ['last.ok', 'last.result'],
  loop: ['last.ok', 'last.mode', 'last.items', 'last.results', 'last.itemKey'],
  parallel: ['last.ok', 'last.mode', 'last.branches'],
  set_variable: ['last.ok', 'last.keys', 'last.variables', 'last.key', 'last.valueExpr', 'last.value', 'last.updated'],
  start: ['last.ok', 'last.input'],
}

export function getUpstreamNodeIds(
  endNodeId: string,
  edges: WorkflowEdge[],
): string[] {
  return edges
    .filter((edge) => edge.target === endNodeId)
    .map((edge) => edge.source)
}

/** 结束节点的所有上游祖先（含非直接相连的设置变量等节点） */
export function getAncestorNodeIds(targetId: string, edges: WorkflowEdge[]): string[] {
  const ancestors = new Set<string>()
  const queue = [...getUpstreamNodeIds(targetId, edges)]

  while (queue.length) {
    const id = queue.shift()!
    if (ancestors.has(id)) continue
    ancestors.add(id)
    for (const edge of edges) {
      if (edge.target === id && !ancestors.has(edge.source)) {
        queue.push(edge.source)
      }
    }
  }

  return [...ancestors]
}

function tryInferValueExprShape(valueExpr: string): unknown {
  if (!valueExpr) return undefined
  const trimmed = valueExpr.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  const replaced = trimmed.replace(/\{\{[^}]*\}\}/g, (match, offset) => {
    const before = trimmed.slice(Math.max(0, offset - 1), offset)
    if (before === '"' || before === "'") return '__ph__'
    return 'null'
  })
  try {
    const parsed = JSON.parse(replaced)
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined
  } catch {
    return undefined
  }
}

function collectWorkflowVariableFieldOptions(
  endNodeId: string,
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  nodeRunStates?: Record<string, WorkflowNodeRunState> | null,
): Array<{ path: string; preview: string; sourceLabel?: string }> {
  const ancestorIds = getAncestorNodeIds(endNodeId, edges)
  const seen = new Set<string>()
  const options: Array<{ path: string; preview: string; sourceLabel?: string }> = []

  for (const nodeId of ancestorIds) {
    const node = nodes.find((item) => item.id === nodeId)
    if (node?.type !== 'set_variable') continue

    const output = nodeRunStates?.[nodeId]?.output
    const runVariables = output && typeof output.variables === 'object' && output.variables !== null
      ? (output.variables as Record<string, unknown>)
      : null
    const runRows = Array.isArray(output?.vars)
      ? (output.vars as Array<Record<string, unknown>>)
      : null

    for (const varKey of listVariableKeys(node.data ?? {})) {
      if (!varKey) continue

      const basePath = `variables.${varKey}`

      /**
       * 运行后的取值优先级：
       *   1. `output.variables[变量名]` —— 多变量节点的本次写入；
       *   2. `output.vars[].value` —— 同上，按行取（兜底）；
       *   3. `output.value` —— 老节点的单变量输出（它的 `variables` / `vars` 都不存在）。
       */
      const legacyRunValue = runVariables || runRows ? undefined : output?.value
      const runValue = runVariables && varKey in runVariables
        ? runVariables[varKey]
        : runRows
          ? runRows.find((row) => String(row.key ?? '') === varKey)?.value
          : legacyRunValue

      if (runValue !== undefined) {
        if (!seen.has(basePath) && typeof runValue === 'object' && runValue !== null && !Array.isArray(runValue)) {
          seen.add(basePath)
          options.push({
            path: basePath,
            preview: formatFieldPreview(runValue),
            sourceLabel: END_OUTPUT_VARIABLES_GROUP,
          })
        }
        for (const field of flattenOutputFieldPaths(runValue, basePath)) {
          if (seen.has(field.path)) continue
          seen.add(field.path)
          options.push({
            path: field.path,
            preview: field.preview,
            sourceLabel: END_OUTPUT_VARIABLES_GROUP,
          })
        }
        continue
      }

      const matchedRow = resolveVariableBindings(node.data ?? {}).find((row) => row.key === varKey)
      const inferred = tryInferValueExprShape(matchedRow?.valueExpr ?? '')
      if (inferred && typeof inferred === 'object' && !Array.isArray(inferred)) {
        if (!seen.has(basePath)) {
          seen.add(basePath)
          options.push({
            path: basePath,
            preview: '—',
            sourceLabel: END_OUTPUT_VARIABLES_GROUP,
          })
        }
        for (const field of flattenOutputFieldPaths(inferred, basePath)) {
          if (seen.has(field.path)) continue
          seen.add(field.path)
          options.push({
            path: field.path,
            preview: '—',
            sourceLabel: END_OUTPUT_VARIABLES_GROUP,
          })
        }
      } else if (!seen.has(basePath)) {
        seen.add(basePath)
        options.push({
          path: basePath,
          preview: '—',
          sourceLabel: END_OUTPUT_VARIABLES_GROUP,
        })
      }
    }
  }

  return options
}

export function uniqueUpstreamLabelKey(label: string, used: Map<string, number>): string {
  const base = label.trim() || 'result'
  const count = used.get(base) ?? 0
  used.set(base, count + 1)
  return count === 0 ? base : `${base}_${count + 1}`
}

export function assignUpstreamKeys(
  sources: EndUpstreamSource[],
): Array<EndUpstreamSource & { key: string }> {
  const used = new Map<string, number>()
  return sources.map((source) => ({
    ...source,
    key: uniqueUpstreamLabelKey(source.label, used),
  }))
}

export function getEndUpstreamSources(
  endNodeId: string,
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  context: Record<string, unknown>,
  isSourceReady: (sourceId: string) => boolean,
): EndUpstreamSource[] {
  return edges
    .filter((edge) => edge.target === endNodeId && isSourceReady(edge.source))
    .map((edge) => {
      const node = nodes.find((item) => item.id === edge.source)
      if (!node) {
        return {
          nodeId: edge.source,
          label: edge.source.slice(0, 8),
          type: 'tool' as WorkflowNodeType,
          output: (context[edge.source] ?? {}) as Record<string, unknown>,
        }
      }
      return {
        nodeId: node.id,
        label: node.label,
        type: node.type,
        output: (context[node.id] ?? {}) as Record<string, unknown>,
      }
    })
}

export function buildUpstreamContextMap(
  sources: Array<EndUpstreamSource & { key: string }>,
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(sources.map((source) => [source.key, source.output]))
}

export function buildNodesContextMap(
  sources: EndUpstreamSource[],
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(sources.map((source) => [source.nodeId, source.output]))
}

export function injectEndMergeContext(
  context: Record<string, unknown>,
  sources: EndUpstreamSource[],
): void {
  if (sources.length <= 1) return
  const keyed = assignUpstreamKeys(sources)
  context.upstream = buildUpstreamContextMap(keyed)
  context.nodes = buildNodesContextMap(sources)
}

export function pickNodeResultValue(output: Record<string, unknown>): unknown {
  return pickDefaultEndOutput(output)
}

/**
 * 取一个上游节点「干净的结果值」—— 即该节点输出的 `resultValue`。
 *
 * 与 `pickDefaultEndOutput` 的区别在于它对**所有**工具节点都优先 `resultValue`：
 *   - `run_command` → stdout 正文（不是「command: pwd / exit code / stdout:」那段回显）；
 *   - `run_workflow` → 子工作流结束节点的 finalValue（不是运行报表）；
 *   - 其它工具 / Agent / 循环等节点没有 `resultValue` 时，回落到原来的取值规则。
 *
 * 这个值用于结束节点的 `finalValue`：调用方（下游工作流、`run_workflow` 工具、循环体）
 * 要的是「这条工作流算出来的答案」，而不是给人看的原始回显。
 */
export function pickUpstreamResultValue(output: unknown): unknown {
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>
    if (record.resultValue !== undefined) return record.resultValue
  }
  return pickDefaultEndOutput(output)
}

export function buildDefaultEndFinal(sources: EndUpstreamSource[]): unknown {
  if (!sources.length) return null
  if (sources.length === 1) return pickNodeResultValue(sources[0].output)

  const keyed = assignUpstreamKeys(sources)
  const aggregated: Record<string, unknown> = {}
  for (const source of keyed) {
    aggregated[source.key] = pickNodeResultValue(source.output)
  }
  return aggregated
}

/** 多上游汇入时与 `buildDefaultEndFinal` 同构，只是取值走 `resultValue` */
export function buildDefaultEndFinalValue(sources: EndUpstreamSource[]): unknown {
  if (!sources.length) return null
  if (sources.length === 1) return pickUpstreamResultValue(sources[0].output)

  const keyed = assignUpstreamKeys(sources)
  const aggregated: Record<string, unknown> = {}
  for (const source of keyed) {
    aggregated[source.key] = pickUpstreamResultValue(source.output)
  }
  return aggregated
}

export function buildEndUpstreamMeta(sources: EndUpstreamSource[]): {
  upstreamCount: number
  upstreams: EndUpstreamMetaEntry[]
} {
  const keyed = assignUpstreamKeys(sources)
  return {
    upstreamCount: sources.length,
    upstreams: keyed.map((source) => ({
      nodeId: source.nodeId,
      label: source.label,
      type: source.type,
      key: source.key,
      value: pickNodeResultValue(source.output),
    })),
  }
}

export function buildEndUpstreamInputs(sources: EndUpstreamSource[]): Record<string, unknown> {
  if (!sources.length) return {}
  if (sources.length === 1) {
    const output = sources[0].output
    if (output && typeof output === 'object' && !Array.isArray(output)) {
      return { ...(output as Record<string, unknown>) }
    }
    return { value: pickNodeResultValue(output) }
  }

  const meta = buildEndUpstreamMeta(sources)
  return {
    upstreamCount: meta.upstreamCount,
    upstreams: meta.upstreams.map((entry) => ({
      ...entry,
      output: sources.find((source) => source.nodeId === entry.nodeId)?.output,
    })),
  }
}

export function collectUpstreamOutputFieldOptions(
  endNodeId: string,
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  nodeRunStates?: Record<string, WorkflowNodeRunState> | null,
): Array<{ path: string; preview: string; sourceLabel?: string }> {
  const upstreamIds = getUpstreamNodeIds(endNodeId, edges)
  const multiUpstream = upstreamIds.length > 1
  const seen = new Set<string>()
  const options: Array<{ path: string; preview: string; sourceLabel?: string }> = []
  const keyedSources = assignUpstreamKeys(
    upstreamIds.map((upstreamId) => {
      const upstreamNode = nodes.find((node) => node.id === upstreamId)
      return {
        nodeId: upstreamId,
        label: upstreamNode?.label ?? upstreamId.slice(0, 8),
        type: upstreamNode?.type ?? 'tool',
        output: (nodeRunStates?.[upstreamId]?.output ?? {}) as Record<string, unknown>,
      }
    }),
  )
  const keyByNodeId = new Map(keyedSources.map((source) => [source.nodeId, source.key]))

  function pushOption(path: string, preview: string, sourceLabel?: string) {
    if (seen.has(path)) return
    seen.add(path)
    options.push({ path, preview, sourceLabel })
  }

  for (const option of collectWorkflowVariableFieldOptions(
    endNodeId,
    nodes,
    edges,
    nodeRunStates,
  )) {
    pushOption(option.path, option.preview, option.sourceLabel)
  }

  function pathPrefixFor(upstreamId: string): string {
    if (!multiUpstream) return 'last'
    const key = keyByNodeId.get(upstreamId) ?? upstreamId.slice(0, 8)
    return `upstream.${key}`
  }

  for (const upstreamId of upstreamIds) {
    const upstreamNode = nodes.find((node) => node.id === upstreamId)
    const sourceLabel = upstreamNode?.label ?? upstreamId.slice(0, 8)
    const runOutput = nodeRunStates?.[upstreamId]?.output
    const pathPrefix = pathPrefixFor(upstreamId)

    if (runOutput && typeof runOutput === 'object') {
      const fields = flattenOutputFieldPaths(runOutput)
      if (fields.length) {
        for (const field of fields) {
          pushOption(`${pathPrefix}.${field.path}`, field.preview, sourceLabel)
        }
        continue
      }
    }

    const defaults = upstreamNode
      ? DEFAULT_SOURCE_PATHS[upstreamNode.type] ?? ['last.result']
      : ['last.result']
    for (const path of defaults) {
      const suffix = path.replace(/^last\./, '')
      pushOption(`${pathPrefix}.${suffix}`, '—', sourceLabel)
    }
  }

  if (!options.length) {
    pushOption('last.result', '—')
  }

  return options
}

/** 编辑态解析：保留 key 为空但仍在编辑中的行 */
export function parseEndOutputParams(value: unknown): WorkflowEndOutputParam[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const record = item as Record<string, unknown>
      const key = String(record.key ?? '')
      const sourcePath = String(record.sourcePath ?? '')
      if (!key && !sourcePath) return null
      return { key, sourcePath }
    })
    .filter((item): item is WorkflowEndOutputParam => Boolean(item))
}

/** 运行态解析：仅保留 key 与 sourcePath 均有效的参数 */
export function normalizeEndOutputParams(value: unknown): WorkflowEndOutputParam[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const record = item as Record<string, unknown>
      const key = String(record.key ?? '').trim()
      const sourcePath = String(record.sourcePath ?? '').trim()
      if (!key || !sourcePath) return null
      return { key, sourcePath }
    })
    .filter((item): item is WorkflowEndOutputParam => Boolean(item))
}

export function pickDefaultEndOutput(last: unknown): unknown {
  if (last === null || last === undefined) return null
  if (typeof last !== 'object' || Array.isArray(last)) return last

  const record = last as Record<string, unknown>

  /**
   * `final` 一律取上游的 `result`（没有 `result` 时才看 `results` / `content` 等）。
   *
   * 与节点自己的输出字段一一对应，不做工具类型的特例：
   *   - `run_command` → `result` 是「command / exit code / stdout:」整段回显；
   *   - `run_workflow`（工具节点调用另一条工作流）→ `result` 是子工作流的运行报表
   *     （status + 各节点），子流程真正的产出在它的 `resultValue` 里。
   *
   * 想要「干净结果值」的调用方（下游工作流 / `run_workflow` 工具 / 循环体）读的是
   * `finalValue`（见 `resolveEndNodeFinalValue` / `pickUpstreamResultValue`），
   * 而不是 `final`。
   */
  for (const key of ['results', 'result', 'content']) {
    if (key in record) return record[key]
  }

  const outputKey = record.outputKey
  if (typeof outputKey === 'string' && outputKey in record) {
    return record[outputKey]
  }

  return last
}

export function resolveEndNodeFinal(
  params: WorkflowEndOutputParam[],
  context: Record<string, unknown>,
  resolveTemplate: (expr: string, ctx: Record<string, unknown>) => unknown,
  sources?: EndUpstreamSource[],
): Record<string, unknown> | unknown {
  if (!params.length) {
    if (sources && sources.length > 1) return buildDefaultEndFinal(sources)
    return pickDefaultEndOutput(context.last)
  }

  const final: Record<string, unknown> = {}
  for (const param of params) {
    const path = param.sourcePath.startsWith('{{')
      ? param.sourcePath
      : `{{${param.sourcePath}}}`
    final[param.key] = resolveTemplate(path, context)
  }
  return final
}

/**
 * 结束节点的 `finalValue`：与 `final` 同一次运行、同一份上游，但取的是「干净的结果值」。
 *
 * 为什么要两个字段：
 *   - `final` 取上游节点的 `result` —— 工具节点是它自己的完整回显（`run_command` 的
 *     「command / exit code / stdout:」、`run_workflow` 的子工作流运行报表），结束节点面板
 *     与运行日志直接展示它；
 *   - `finalValue` 取上游节点的 `resultValue` —— 给**调用方**用的（下游工作流 / `run_workflow`
 *     工具 / 循环体），它要的是这条工作流算出来的答案：命令的 stdout 正文、子工作流的最终值。
 *
 * 配置了输出参数时两者相同：参数是用户显式选定的字段，那就是他要的结果；
 * 此时再按 resultValue 重算反而会与面板上看到的不一致。
 */
export function resolveEndNodeFinalValue(
  params: WorkflowEndOutputParam[],
  final: unknown,
  context: Record<string, unknown>,
  sources?: EndUpstreamSource[],
): unknown {
  if (params.length) return final
  if (sources && sources.length > 1) return buildDefaultEndFinalValue(sources)
  return pickUpstreamResultValue(context.last)
}

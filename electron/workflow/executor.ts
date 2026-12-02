import os from 'node:os'
import { WorkflowErrors } from '../../shared/workflow/errors'
import { showSystemNotification } from '../app/system-notification'
import {
  buildEndUpstreamInputs,
  buildEndUpstreamMeta,
  getEndUpstreamSources,
  injectEndMergeContext,
  normalizeEndOutputParams,
  resolveEndNodeFinal,
  resolveEndNodeFinalValue,
  type EndUpstreamSource,
} from '../../shared/workflow/end-output'
import { mergeWorkflowRunInput } from '../../shared/workflow/run-input'
import { resolveVariableBindings } from '../../shared/workflow/set-variable'
import { parseJsJsonOutput, spreadJsOutputFields } from '../../shared/workflow/tool-output'
import { getActiveModel } from '../../shared/agents/types'
import { loadAgentConfig } from '../agents/storage'
import { chatWithModel } from '../agents/providers'
import { executeAgentTool } from '../agents/tools/executor'
import { repairWindowsBackslashJson } from '../app/platform/windows-json-args'
import { invokeWorkflowByQuery, runWithWorkflowScope } from '../agents/tools/workflow-invoke'
import { isAbortError } from '../agents/abort'
import type {
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeRunState,
  WorkflowRun,
} from '../../shared/workflow/types'
import { getWorkflowRun, saveWorkflowRun, snapshotRun } from './storage'
import { publishWorkflowRunProgress } from './progress'

/** Workflow model/tool calls always use the user home directory as workspace root. */
function workflowWorkspaceRoot(): string {
  return os.homedir()
}

/**
 * 开始节点的内置运行参数：`input.homeDir` = 当前电脑的用户主目录（~）。
 *
 * 每台电脑的～根目录不同，写死绝对路径会让工作流换机即失效；
 * 因此在「运行」时由主进程实时注入，下游节点用 `{{input.homeDir}}` 引用即可。
 * 机器值优先于用户在开始节点「运行参数」里手填的同名键，避免从别的电脑拷来的
 * JSON 把 homeDir 带偏。
 */
function buildRunInput(input: Record<string, unknown>): Record<string, unknown> {
  return { ...input, homeDir: os.homedir() }
}

function resolveTemplate(expr: string, context: Record<string, unknown>): unknown {
  const trimmed = expr.trim()
  const match = trimmed.match(/^\{\{(.+)\}\}$/)
  if (!match) return trimmed

  const pathParts = match[1].trim().split('.')
  let current: unknown = context
  for (const part of pathParts) {
    if (current == null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function resolveSetVariableValue(
  valueExpr: string,
  context: Record<string, unknown>,
): unknown {
  const trimmed = valueExpr.trim()
  if (!trimmed) return undefined

  const whole = trimmed.match(/^\{\{(.+)\}\}$/)
  if (whole) return resolveTemplate(`{{${whole[1]}}}`, context)

  return interpolateJsonArgs(trimmed, context)
}

/**
 * 「设置变量」节点的一行变量求值：变量名照抄，取值走 `resolveSetVariableValue`。
 *
 * 变量名允许是模板（`{{item}}` 之类），在循环体里可以一轮写一个不同的键。
 * 求值按行**顺序推进**：同一节点里第 2 行可以用 `{{variables.第1行的键}}` 读到第 1 行
 * 刚算出的值 —— 否则「先算出 base，再算 base 的衍生物」就得拆成两个节点。
 */
function resolveSetVariableRows(
  node: WorkflowNode,
  context: Record<string, unknown>,
): Array<{ key: string; valueExpr: string; value: unknown }> {
  const rows: Array<{ key: string; valueExpr: string; value: unknown }> = []
  let scope = context

  for (const row of resolveVariableBindings(node.data ?? {})) {
    const key = interpolatePrompt(row.key, scope).trim() || row.key
    const value = resolveSetVariableValue(row.valueExpr, scope)
    rows.push({ key, valueExpr: row.valueExpr, value })
    scope = {
      ...scope,
      variables: { ...(scope.variables as Record<string, unknown> | undefined), [key]: value },
    }
  }

  return rows
}

function evaluateCondition(expression: string, context: Record<string, unknown>): boolean {
  const resolved = expression.replace(/\{\{([^}]+)\}\}/g, (_, raw: string) => {
    const value = resolveTemplate(`{{${raw}}}`, context)
    if (typeof value === 'string') return JSON.stringify(value)
    if (value === undefined) return 'undefined'
    return String(value)
  })

  try {
    // eslint-disable-next-line no-new-func
    return Boolean(new Function(`return (${resolved})`)())
  } catch {
    return false
  }
}

function findStartNode(workflow: WorkflowDefinition): WorkflowNode | null {
  return workflow.nodes.find((node) => node.type === 'start') ?? null
}

function outgoingEdges(workflow: WorkflowDefinition, nodeId: string, handle?: string): WorkflowEdge[] {
  return workflow.edges.filter((edge) => {
    if (edge.source !== nodeId) return false
    if (handle && edge.sourceHandle && edge.sourceHandle !== handle) return false
    return true
  })
}

function incomingReady(
  workflow: WorkflowDefinition,
  nodeId: string,
  completed: Set<string>,
  scheduled: Set<string>,
): boolean {
  const incoming = workflow.edges.filter((edge) => edge.target === nodeId)
  if (!incoming.length) return true

  // 只等待「本次运行已调度」的前驱；条件分支未走到的分支不应阻塞汇合点
  const required = incoming.filter((edge) => scheduled.has(edge.source))
  if (!required.length) return false

  return required.every((edge) => completed.has(edge.source))
}

function mergeNodeOutput(
  context: Record<string, unknown>,
  node: WorkflowNode,
  output: Record<string, unknown>,
) {
  if (node.type === 'end') return

  if (node.type === 'set_variable') {
    /**
     * 一个节点可写多个变量：`output.variables` 是本次写入的 { 变量名: 值 }。
     * 老节点（单变量）没有这个字段，回落到原来的 `data.key` / `output.value`。
     */
    const written = isPlainRecord(output.variables) ? output.variables : null
    if (written) {
      context.variables = {
        ...(context.variables as Record<string, unknown> | undefined),
        ...written,
      }
    } else {
      const key = String(node.data.key ?? 'var')
      context.variables = {
        ...(context.variables as Record<string, unknown> | undefined),
        [key]: output.value,
      }
    }
  }

  context[node.id] = output
  context.last = output
}

function interpolatePrompt(template: string, context: Record<string, unknown>): string {
  return template.replace(/\{\{([^}]+)\}\}/g, (_, raw: string) => {
    const value = resolveTemplate(`{{${raw}}}`, context)
    if (value === undefined || value === null) return ''
    if (typeof value === 'string') return value
    return JSON.stringify(value)
  })
}

/** 在 JSON 对象内插值，避免 {{item}} 含引号时破坏 JSON 结构 */
function interpolateJsonValue(value: unknown, context: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const whole = trimmed.match(/^\{\{(.+)\}\}$/)
    if (whole) return resolveTemplate(`{{${whole[1]}}}`, context)

    return value.replace(/\{\{([^}]+)\}\}/g, (_, raw: string) => {
      const resolved = resolveTemplate(`{{${raw}}}`, context)
      if (resolved === undefined || resolved === null) return ''
      if (typeof resolved === 'string') return resolved
      return JSON.stringify(resolved)
    })
  }

  if (Array.isArray(value)) {
    return value.map((item) => interpolateJsonValue(item, context))
  }

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, child]) => [
        key,
        interpolateJsonValue(child, context),
      ]),
    )
  }

  return value
}

function interpolateJsonArgs(template: string, context: Record<string, unknown>): unknown {
  try {
    return interpolateJsonValue(JSON.parse(template), context)
  } catch {
    /**
     * Windows：路径里写反斜杠会导致模板本身就不是合法 JSON
     * （`{"command": "cd C:\Users"}` 的 `\U`）。先修一次再插值，
     * 否则这一步会整体退化成字符串，下游拿到的参数是空的。
     * macOS 上该函数恒返回 null，与改动前完全一致。
     */
    const repaired = repairWindowsBackslashJson(template)
    if (repaired) {
      try {
        return interpolateJsonValue(JSON.parse(repaired), context)
      } catch {
        // 修完仍不可用：走原有回退路径
      }
    }
    return tryParseJson(interpolatePrompt(template, context))
  }
}

function stringifyToolArgs(args: unknown): string {
  if (typeof args === 'string') return args
  return JSON.stringify(args ?? {})
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function resolveMcpToolArgs(node: WorkflowNode, context: Record<string, unknown>) {
  const rawArgs = interpolateJsonArgs(String(node.data.arguments ?? '{}'), context)
  const configuredServer = interpolatePrompt(String(node.data.mcpServer ?? ''), context)
  const configuredTool = interpolatePrompt(String(node.data.mcpTool ?? ''), context)
  const isFullJsonConfig = isPlainRecord(rawArgs) && (rawArgs.server !== undefined || rawArgs.tool !== undefined)
  if (node.data.mcpConfigMode === 'json' && isFullJsonConfig) {
    return rawArgs
  }
  if (!configuredServer && !configuredTool && isFullJsonConfig) {
    return rawArgs
  }
  return {
    server: configuredServer,
    tool: configuredTool,
    arguments: isPlainRecord(rawArgs) ? rawArgs : {},
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function normalizeLoopItems(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (value === null || value === undefined) return []
  return [value]
}

function collectLoopBodyNodeIds(workflow: WorkflowDefinition, loopNodeId: string): Set<string> {
  const bodyStarts = outgoingEdges(workflow, loopNodeId, 'body').map((edge) => edge.target)
  if (!bodyStarts.length) return new Set()

  const doneTargets = new Set(outgoingEdges(workflow, loopNodeId, 'done').map((edge) => edge.target))
  const inBody = new Set<string>()
  const queue = [...bodyStarts]

  while (queue.length) {
    const id = queue.shift()!
    if (inBody.has(id) || doneTargets.has(id)) continue
    const node = workflow.nodes.find((item) => item.id === id)
    if (!node || node.type === 'end') continue
    inBody.add(id)
    for (const edge of workflow.edges) {
      if (edge.source !== id || edge.target === loopNodeId) continue
      queue.push(edge.target)
    }
  }

  return inBody
}

function subgraphIncomingReady(
  workflow: WorkflowDefinition,
  nodeId: string,
  subgraphIds: Set<string>,
  completed: Set<string>,
  externalCompleted: Set<string>,
): boolean {
  const incoming = workflow.edges.filter((edge) => edge.target === nodeId)
  if (!incoming.length) return true
  return incoming.every((edge) => {
    if (subgraphIds.has(edge.source)) return completed.has(edge.source)
    return externalCompleted.has(edge.source)
  })
}

function extractStdoutFromToolResult(raw: string): string | null {
  const stdout = extractCommandResultValue(raw)
  if (stdout !== null) {
    const line = stdout.trim().split('\n')[0]?.trim()
    return line || null
  }
  return null
}

function extractCommandResultValue(raw: string): string | null {
  const stdoutMatch = raw.match(/stdout:\n([\s\S]*?)(?:\n\nstderr:|\n\ncommand:|$)/)
  if (!stdoutMatch) return null
  return stdoutMatch[1].trim()
}

function extractBodyIterationValue(output: Record<string, unknown>): unknown {
  /**
   * 循环体的一轮结果。
   *
   * `run_workflow` 取 `resultValue`（子工作流的 finalValue）而不是 `result`：后者是
   * 「status = completed / 各节点…」的说明文本，把它当成一轮的结果往下传没有意义。
   * 其他工具维持原有取值（`result`），避免影响已经跑通的工作流。
   */
  const isSubWorkflow = output.toolName === 'run_workflow'
  const raw = isSubWorkflow
    ? (output.resultValue ?? output.result ?? output.value)
    : (output.result ?? output.value)
  if (typeof raw === 'string') {
    /**
     * 只有 `run_command` 这类工具的字符串才是「command / exit code / stdout:」的原始回显，
     * 需要从中抠出真正的一行结果。子工作流的 finalValue 已经是**它自己算完的答案**，
     * 再按命令回显去解析，等于把别人的结果当成待解析的原始输出 —— 一旦它里恰好
     * 带着 `stdout:` 字样就会被截成半截。
     */
    const candidate = isSubWorkflow ? raw.trim() : (extractStdoutFromToolResult(raw) ?? raw.trim())
    if (!candidate) return candidate
    const num = Number(candidate)
    if (!Number.isNaN(num)) return num
    try {
      return JSON.parse(candidate)
    } catch {
      return candidate
    }
  }
  return raw
}

async function runLoopBodySubgraph(
  workflow: WorkflowDefinition,
  subgraphIds: Set<string>,
  context: Record<string, unknown>,
  run: WorkflowRun,
  signal: AbortSignal,
  externalCompleted: Set<string>,
  iterationIndex: number,
): Promise<Record<string, unknown> | null> {
  if (!subgraphIds.size) return null

  const completed = new Set<string>()
  const queue = Array.from(subgraphIds)
  let lastOutput: Record<string, unknown> | null = null

  while (queue.length) {
    if (signal.aborted) throw new Error(WorkflowErrors.ABORTED)

    const nodeId = queue.shift()!
    if (completed.has(nodeId)) continue
    if (!subgraphIncomingReady(workflow, nodeId, subgraphIds, completed, externalCompleted)) {
      queue.push(nodeId)
      continue
    }

    const node = workflow.nodes.find((item) => item.id === nodeId)
    if (!node) continue

    const stateKey = `${nodeId}@loop-${iterationIndex}`
    const state: WorkflowNodeRunState = {
      status: 'running',
      input: resolveNodeInput(node, context),
      startedAt: new Date().toISOString(),
    }
    run.nodeStates[stateKey] = state
    run.currentNodeIds = [nodeId]
    saveWorkflowRun(run)
    notifyRunProgress(run, node)

    let output: Record<string, unknown>
    if (node.type === 'end') {
      const sources = getEndUpstreamSources(
        node.id,
        workflow.nodes,
        workflow.edges,
        context,
        (sourceId) => (
          subgraphIds.has(sourceId) ? completed.has(sourceId) : externalCompleted.has(sourceId)
        ),
      )
      state.input = buildEndUpstreamInputs(sources)
      output = executeEndNode(node, context, sources)
    } else {
      output = await executeNode(node, context, signal)
    }
    state.status = 'completed'
    state.output = output
    state.finishedAt = new Date().toISOString()
    mergeNodeOutput(context, node, output)
    completed.add(nodeId)
    lastOutput = output

    for (const edge of workflow.edges) {
      if (edge.source !== nodeId || !subgraphIds.has(edge.target)) continue
      if (!queue.includes(edge.target)) queue.push(edge.target)
    }
  }

  return lastOutput
}

async function executeLoopNode(
  workflow: WorkflowDefinition,
  node: WorkflowNode,
  run: WorkflowRun,
  signal: AbortSignal,
  completed: Set<string>,
): Promise<Record<string, unknown>> {
  const itemsRaw = resolveTemplate(String(node.data.itemsExpr ?? '{{input.items}}'), run.context)
  const items = normalizeLoopItems(itemsRaw)
  const maxIterations = Math.max(1, Number(node.data.maxIterations ?? 100))
  const itemKey = String(node.data.itemKey ?? 'item')
  const bodyIds = collectLoopBodyNodeIds(workflow, node.id)
  const externalCompleted = new Set(completed)
  externalCompleted.add(node.id)
  const results: unknown[] = []

  for (let index = 0; index < Math.min(items.length, maxIterations); index += 1) {
    if (signal.aborted) throw new Error(WorkflowErrors.ABORTED)
    const item = items[index]
    run.context[itemKey] = item
    run.context.loop = { index, item, total: items.length }

    if (bodyIds.size) {
      const lastOutput = await runLoopBodySubgraph(
        workflow,
        bodyIds,
        run.context,
        run,
        signal,
        externalCompleted,
        index,
      )
      if (lastOutput) results.push(extractBodyIterationValue(lastOutput))
    } else {
      results.push(item)
    }
  }

  return {
    ok: true,
    mode: 'loop',
    items,
    itemKey,
    results,
    count: results.length,
  }
}

function executeEndNode(
  node: WorkflowNode,
  context: Record<string, unknown>,
  sources: EndUpstreamSource[],
): Record<string, unknown> {
  injectEndMergeContext(context, sources)
  const params = normalizeEndOutputParams(node.data.outputParams)
  const final = resolveEndNodeFinal(params, context, resolveTemplate, sources)
  /**
   * `final` = 上游节点的 `result`（工具节点的完整回显 / 子工作流的运行报表），
   * `finalValue` = 上游节点的 `resultValue`（干净结果值）。
   * 后者是 `run_workflow` / 循环体 / 下游工作流真正消费的那个字段。
   */
  const finalValue = resolveEndNodeFinalValue(params, final, context, sources)
  const result: Record<string, unknown> = { ok: true, final, finalValue }
  if (sources.length > 1) {
    Object.assign(result, buildEndUpstreamMeta(sources))
  }
  return result
}

function resolveNodeInput(node: WorkflowNode, context: Record<string, unknown>): Record<string, unknown> {
  switch (node.type) {
    case 'start':
      return { input: context.input ?? {} }
    case 'agent':
      return { prompt: interpolatePrompt(String(node.data.prompt ?? ''), context) }
    case 'tool': {
      const toolName = String(node.data.toolName ?? 'run_command')
      const args = toolName === 'mcp_call_tool'
        ? resolveMcpToolArgs(node, context)
        : interpolateJsonArgs(String(node.data.arguments ?? '{}'), context)
      return {
        toolName,
        arguments: args,
      }
    }
    case 'condition':
      return { expression: String(node.data.expression ?? '') }
    case 'loop':
      return {
        itemsExpr: String(node.data.itemsExpr ?? ''),
        items: resolveTemplate(String(node.data.itemsExpr ?? '{{input.items}}'), context),
        itemKey: node.data.itemKey ?? 'item',
      }
    case 'set_variable': {
      const rows = resolveSetVariableRows(node, context)
      return {
        vars: rows.map((row) => ({ key: row.key, valueExpr: row.valueExpr })),
        key: rows[0]?.key ?? String(node.data.key ?? 'var'),
        valueExpr: rows[0]?.valueExpr ?? String(node.data.valueExpr ?? ''),
        value: rows[0]?.value,
      }
    }
    case 'push':
      return {
        content: interpolatePrompt(String(node.data.content ?? ''), context),
      }
    case 'parallel':
      return { branchCount: node.data.branchCount ?? 2 }
    case 'end': {
      const last = context.last
      if (last !== null && last !== undefined && typeof last === 'object' && !Array.isArray(last)) {
        return { ...(last as Record<string, unknown>) }
      }
      return last !== undefined && last !== null ? { value: last } : {}
    }
    default:
      return context.last && typeof context.last === 'object' && !Array.isArray(context.last)
        ? { ...(context.last as Record<string, unknown>) }
        : {}
  }
}

async function executeNode(
  node: WorkflowNode,
  context: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (signal?.aborted) throw new Error(WorkflowErrors.ABORTED)

  switch (node.type) {
    case 'start':
      return { ok: true, input: context.input ?? {} }
    case 'end': {
      const params = normalizeEndOutputParams(node.data.outputParams)
      const final = resolveEndNodeFinal(params, context, resolveTemplate)
      /**
       * 与 `executeEndNode` 保持同一对字段：`final` = 上游 `result`，
       * `finalValue` = 上游 `resultValue`。这里没有上游 sources（不经过汇合信息），
       * 单上游的取值已足够。
       */
      const finalValue = resolveEndNodeFinalValue(params, final, context)
      return { ok: true, final, finalValue }
    }
    case 'agent': {
      const config = loadAgentConfig()
      const model = getActiveModel(config)
      if (!model) throw new Error(WorkflowErrors.AGENT_NO_MODEL)

      const prompt = interpolatePrompt(String(node.data.prompt ?? ''), context)
      if (!prompt.trim()) throw new Error(WorkflowErrors.AGENT_EMPTY_PROMPT)

      const result = await chatWithModel(
        model,
        [{
          id: crypto.randomUUID(),
          role: 'user',
          content: prompt,
          createdAt: new Date().toISOString(),
        }],
        signal,
        workflowWorkspaceRoot(),
      )

      const outputKey = String(node.data.outputKey ?? 'result')
      return {
        ok: true,
        outputKey,
        prompt,
        result: result.content,
        [outputKey]: result.content,
        reasoning: result.reasoning,
        toolRuns: result.toolRuns,
      }
    }
    case 'condition': {
      const pass = evaluateCondition(String(node.data.expression ?? ''), context)
      return { ok: true, result: pass }
    }
    case 'parallel':
      return { ok: true, mode: 'parallel', branches: node.data.branchCount ?? 2 }
    case 'loop':
      return {
        ok: true,
        mode: 'loop',
        items: resolveTemplate(String(node.data.itemsExpr ?? '{{input.items}}'), context),
        itemKey: node.data.itemKey ?? 'item',
      }
    case 'tool': {
      const toolName = String(node.data.toolName ?? 'run_command')
      const rawArgsStr = String(node.data.arguments ?? '{}')

      // run_javascript: 不对 code 做模板插值，直接传入上下文变量
      if (toolName === 'run_javascript') {
        let code = ''
        let parsedArgs: Record<string, unknown> = {}
        
        // 尝试解析 JSON
        try {
          parsedArgs = JSON.parse(rawArgsStr) as Record<string, unknown>
          // 如果解析成功，从 code 字段获取代码
          code = String(parsedArgs.code ?? '')
        } catch {
          // 如果解析失败，则将整个 rawArgsStr 作为代码
          code = rawArgsStr
        }
        
        const jsContext = {
          item: context.item,
          input: context.input as Record<string, unknown> | undefined,
          last: context.last as Record<string, unknown> | undefined,
          variables: context.variables as Record<string, unknown> | undefined,
        }
        const enrichedArgs = JSON.stringify({ ...parsedArgs, code, ...jsContext }, null, 2)
        const output = await executeAgentTool(toolName, enrichedArgs, workflowWorkspaceRoot(), signal)

        /**
         * run_javascript 的输出是**字符串**。若它是一段 JSON（对象 / 数组），
         * 就解析成真实结构，并把对象的字段打散进节点输出（图中需求）：
         *
         *   console.log({ a: 1, b: 2 })
         *   → 节点输出 { ok, toolName, arguments, result, resultValue, a: 1, b: 2 }
         *   → 下游节点运行输入里直接出现 a / b，`{{last.a}}` 可用；
         *     循环节点用 `{{last.items}}` 直接吃数组。
         *
         * `result` / `resultValue` 保留原始文本（既有工作流用 `{{last.result}}` /
         * `{{last.resultValue}}` 拿字符串，不能因为这次展开就换个类型），
         * 展开字段只做**额外注入**，不覆盖运行信息字段。
         */
        const jsOutput = parseJsJsonOutput(output)
        if (jsOutput.parsed) {
          const spreadFields = spreadJsOutputFields(jsOutput.value)
          return {
            ok: true,
            toolName,
            arguments: enrichedArgs,
            result: output,
            resultValue: output,
            ...(spreadFields ?? {}),
          }
        }
        return { ok: true, toolName, arguments: enrichedArgs, result: output, resultValue: output }
      }

      const args = toolName === 'mcp_call_tool'
        ? resolveMcpToolArgs(node, context)
        : interpolateJsonArgs(rawArgsStr, context)
      const rawArgs = stringifyToolArgs(args)

      /**
       * 工具节点调用另一条工作流（2026-10-27 放开）。
       *
       * 不走 `executeAgentTool` 拿文本：下游要的是**子工作流的产出**，不是
       * 「status = completed / 各节点…」这段报表。这里直接拿结构化 final 作为
       * `resultValue`，下游用 `{{last.resultValue}}` 引用；`result` 保留完整说明，
       * 节点面板展开时能看到子工作流每一步做了什么。
       *
       * 子工作流失败（含被环保护挡下、找不到工作流）不算本节点抛错 —— 与
       * `run_command` 返回非零退出码的处理一致：节点照常完成，`ok` 置 false，
       * 下游可以用 `{{last.ok}}` 判路。
       */
      if (toolName === 'run_workflow') {
        const invoked = await invokeWorkflowByQuery(rawArgs, { signal })
        const resultValue = invoked.resultValue !== undefined
          ? invoked.resultValue
          : invoked.text
        return {
          ok: invoked.ok,
          toolName,
          arguments: rawArgs,
          result: invoked.text,
          resultValue,
          workflowId: invoked.workflow?.id,
          workflowName: invoked.workflow?.name,
          runId: invoked.run?.id,
        }
      }

      const output = await executeAgentTool(
        toolName,
        rawArgs,
        workflowWorkspaceRoot(),
        signal,
      )
      const resultValue = toolName === 'run_command' ? (extractCommandResultValue(output) ?? '') : output
      return {
        ok: true,
        toolName,
        arguments: rawArgs,
        result: output,
        resultValue,
      }
    }
    case 'set_variable': {
      const rows = resolveSetVariableRows(node, context)
      const variables: Record<string, unknown> = {}
      for (const row of rows) variables[row.key] = row.value
      const first = rows[0]
      return {
        ok: true,
        /** 逐行明细（面板按行展示，也能被 {{last.vars.0.value}} 取到） */
        vars: rows.map((row) => ({ key: row.key, valueExpr: row.valueExpr, value: row.value })),
        /** 本次写入的 { 变量名: 值 }，供 mergeNodeOutput 一次性并进 variables */
        variables,
        /** 本次写入的全部变量名 */
        keys: rows.map((row) => row.key),
        // 以下单值字段保留原语义（= 第一行），老工作流与自定义输出参数不受影响
        key: first?.key ?? String(node.data.key ?? 'var'),
        valueExpr: first?.valueExpr ?? String(node.data.valueExpr ?? ''),
        value: first?.value,
        updated: first?.key ?? String(node.data.key ?? 'var'),
      }
    }
    case 'push': {
      const content = interpolatePrompt(String(node.data.content ?? ''), context)
      const title = '8-forge-ai 工作流推送'

      // 统一走系统通知收敛入口（electron/app/system-notification）：
      // 通知权限校验、权限引导弹窗、macOS osascript 回退都由它内部处理，
      // 这里不再直接调用 Electron Notification，避免权限未开时静默失败。
      const shown = await showSystemNotification({ title, body: content, target: 'agent' })
      console.log('[workflow-push] notification shown:', shown)

      return {
        ok: true,
        content,
        pushed: true,
      }
    }
    default:
      return { ok: true }
  }
}

function pickNextHandles(node: WorkflowNode, output: Record<string, unknown>): string[] {
  switch (node.type) {
    case 'condition':
      return output.result ? ['true'] : ['false']
    case 'parallel': {
      const count = Number(node.data.branchCount ?? 2)
      return Array.from({ length: count }, (_, i) => `branch-${i}`)
    }
    case 'loop':
      return []
    default:
      return ['default']
  }
}

export function validateWorkflowGraph(workflow: WorkflowDefinition): string | null {
  if (!workflow.nodes.some((node) => node.type === 'start')) {
    return 'missing_start'
  }
  if (!workflow.nodes.some((node) => node.type === 'end')) {
    return 'missing_end'
  }
  return null
}

function notifyRunProgress(run: WorkflowRun, node: WorkflowNode | null) {
  publishWorkflowRunProgress(run, node?.id ?? null, node?.label ?? '')
}

const activeRuns = new Map<string, AbortController>()

function isRunAborted(error: unknown, signal?: AbortSignal) {
  if (signal?.aborted) return true
  if (error instanceof Error && error.message === WorkflowErrors.ABORTED) return true
  return isAbortError(error)
}

function finishCancelledRun(run: WorkflowRun, activeNodeId: string | null): WorkflowRun {
  if (activeNodeId) {
    const state = run.nodeStates[activeNodeId]
    if (state?.status === 'running') {
      state.status = 'cancelled'
      state.error = WorkflowErrors.ABORTED
      state.finishedAt = new Date().toISOString()
    }
  }
  run.status = 'cancelled'
  run.currentNodeIds = []
  run.finishedAt = new Date().toISOString()
  saveWorkflowRun(run)
  notifyRunProgress(run, null)
  return snapshotRun(run)
}

export function abortWorkflowRun(runId: string) {
  activeRuns.get(runId)?.abort()
}

export async function runWorkflow(
  workflow: WorkflowDefinition,
  externalInput: Record<string, unknown> = {},
  /**
   * 调用方的中止信号。
   *
   * 目前唯一的来源是 Ai-agent 的 `run_workflow` 内置工具：用户点「停止」时，
   * 这一轮的工具调用被 abort，工作流里正在跑的 `run_command` 也必须跟着断开 ——
   * 否则界面上显示已停止，后台的命令还在跑（`run_command` 的超时是 20 分钟）。
   * 外部的 abort 转嫁给内部的 controller，于是取消逻辑只有一条路径。
   */
  externalSignal?: AbortSignal,
): Promise<WorkflowRun> {
  /**
   * 把这条工作流压进 `run_workflow` 的调用栈，再真正开始跑。
   *
   * 工具节点也能选 `run_workflow`（调用另一条工作流），A→B→A 就是死循环。压栈放在
   * 执行器入口而不是「发起调用时」，是为了让**节点调用自己**在第一次就被挡住：
   * 若在发起时才压栈，自调用会先把整条流程跑一遍、副作用真实发生，然后在第二层才被拦下。
   * 调用方（workflow-invoke）只读栈判断环，压栈一律由这里做。
   */
  return runWithWorkflowScope(workflow.id, () =>
    executeWorkflowRun(workflow, externalInput, externalSignal),
  )
}

async function executeWorkflowRun(
  workflow: WorkflowDefinition,
  externalInput: Record<string, unknown> = {},
  externalSignal?: AbortSignal,
): Promise<WorkflowRun> {
  const graphError = validateWorkflowGraph(workflow)
  if (graphError) throw new Error(WorkflowErrors.INVALID_GRAPH)

  const start = findStartNode(workflow)
  if (!start) throw new Error(WorkflowErrors.INVALID_GRAPH)

  /**
   * externalInput 来自「引用方」（项目预设任务 / 定时任务 / 其它模块），
   * 会与开始节点「运行参数」合成：先对运行参数里的 {{last.xxx}} 求值，再合并引用方传入的参数（同名覆盖）。
   */
  const mergedInput = mergeWorkflowRunInput(workflow, externalInput, { homeDir: os.homedir() })

  const run: WorkflowRun = {
    id: crypto.randomUUID(),
    workflowId: workflow.id,
    workflowVersion: workflow.version,
    status: 'running',
    context: { input: buildRunInput(mergedInput), variables: { ...workflow.variables } },
    nodeStates: {},
    currentNodeIds: [start.id],
    startedAt: new Date().toISOString(),
  }

  saveWorkflowRun(run)

  const controller = new AbortController()
  activeRuns.set(run.id, controller)
  const signal = controller.signal
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort()
    else {
      const forwardAbort = () => controller.abort()
      externalSignal.addEventListener('abort', forwardAbort, { once: true })
      signal.addEventListener('abort', () => externalSignal.removeEventListener('abort', forwardAbort), { once: true })
    }
  }

  const completed = new Set<string>()
  const scheduled = new Set<string>()
  const queue = [start.id]
  scheduled.add(start.id)
  notifyRunProgress(run, start)

  try {
    while (queue.length) {
      if (signal.aborted) {
        return finishCancelledRun(run, run.currentNodeIds[0] ?? null)
      }

      const nodeId = queue.shift()!
      if (completed.has(nodeId)) continue
      if (!incomingReady(workflow, nodeId, completed, scheduled)) {
        queue.push(nodeId)
        continue
      }

      const node = workflow.nodes.find((item) => item.id === nodeId)
      if (!node) continue

      const state: WorkflowNodeRunState = {
        status: 'running',
        input: resolveNodeInput(node, run.context),
        startedAt: new Date().toISOString(),
      }
      run.nodeStates[nodeId] = state
      run.currentNodeIds = [nodeId]
      saveWorkflowRun(run)
      notifyRunProgress(run, node)

      try {
        let output: Record<string, unknown>
        if (node.type === 'loop') {
          output = await executeLoopNode(workflow, node, run, signal, completed)
        } else if (node.type === 'end') {
          const sources = getEndUpstreamSources(
            node.id,
            workflow.nodes,
            workflow.edges,
            run.context,
            (sourceId) => scheduled.has(sourceId) && completed.has(sourceId),
          )
          state.input = buildEndUpstreamInputs(sources)
          output = executeEndNode(node, run.context, sources)
        } else {
          output = await executeNode(node, run.context, signal)
        }
        if (signal.aborted) {
          return finishCancelledRun(run, nodeId)
        }

        state.status = 'completed'
        state.output = output
        state.finishedAt = new Date().toISOString()
        mergeNodeOutput(run.context, node, output)
        completed.add(nodeId)

        if (node.type === 'end') {
          run.status = 'completed'
          run.currentNodeIds = []
          run.finishedAt = new Date().toISOString()
          saveWorkflowRun(run)
          notifyRunProgress(run, null)
          return snapshotRun(run)
        }

        const handles = node.type === 'loop'
          ? ['done']
          : pickNextHandles(node, output)
        const nextEdges = handles.flatMap((handle) => outgoingEdges(workflow, nodeId, handle))
        for (const edge of nextEdges) {
          scheduled.add(edge.target)
          if (!queue.includes(edge.target)) queue.push(edge.target)
        }
      } catch (e) {
        if (isRunAborted(e, signal)) {
          return finishCancelledRun(run, nodeId)
        }

        state.status = 'failed'
        state.error = e instanceof Error ? e.message : String(e)
        state.finishedAt = new Date().toISOString()
        run.status = 'failed'
        run.finishedAt = new Date().toISOString()
        saveWorkflowRun(run)
        notifyRunProgress(run, null)
        return snapshotRun(run)
      }
    }

    run.status = completed.size ? 'completed' : 'failed'
    run.finishedAt = new Date().toISOString()
    saveWorkflowRun(run)
    notifyRunProgress(run, null)
    return snapshotRun(run)
  } finally {
    activeRuns.delete(run.id)
  }
}

export function getRun(workflowId: string, runId: string) {
  return getWorkflowRun(workflowId, runId)
}

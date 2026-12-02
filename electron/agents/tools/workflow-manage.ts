import { WorkflowErrors } from '../../../shared/workflow/errors'
import { WORKFLOW_NODE_TYPES, defaultNodeData } from '../../../shared/workflow/node-meta'
import { createDefaultWorkflow } from '../../../shared/workflow/types'
import type {
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeType,
} from '../../../shared/workflow/types'
import {
  parseAgentVariableRows,
  writeVariableBindings,
} from '../../../shared/workflow/set-variable'
import { findWorkflowForAgent, listAgentWorkflowCatalog } from '../../workflow/catalog'
import { publishWorkflowLibraryChanged } from '../../workflow/notify'
import {
  getWorkflowVersion,
  listWorkflowVersions,
  listWorkflows,
  saveWorkflow,
  deleteWorkflow,
} from '../../workflow/storage'

/**
 * 工作流库的「增 / 删 / 改 / 读」—— Ai-agent 的四个内置工具。
 *
 * ── 为什么不复用 workflowService ────────────────────────────────────────────
 * `workflow/service` 反过来静态引入了 `workflow/executor`，而执行器要执行工作流里的
 * 工具节点时会回到 `agents/tools/executor`。从工具这一层再静态 import service 就成环了
 * （与 `workflow-invoke.ts` 选择动态 import 是同一个原因）。这里只用 `workflow/storage`
 * 与 `workflow/catalog`：它们只依赖 shared，不参与那条环。
 *
 * ── 为什么自己校验图 ──────────────────────────────────────────────────────
 * 执行器里的 `validateWorkflowGraph` 同样在环的对面（executor）。真正的约束只有两条：
 * 必须有开始节点、必须有结束节点 —— 图校验规则本来就这么简单，重复 6 行比引出一个
 * 初始化顺序不确定的循环依赖划算。
 *
 * ── 节点写法（模型友好的收窄版）────────────────────────────────────────────
 * 画布上的 `WorkflowNode.data` 是「类型相关的自由对象」，模型很难一次写对
 * （比如 tool 节点的 `arguments` 必须是**字符串化的 JSON**）。这里额外接受
 * 节点根部的常用字段（toolName / arguments / prompt / expression …），
 * 由本层折叠进 `data`：模型写 `{ "type": "tool", "toolName": "run_command",
 * "arguments": { "command": "pwd" } }` 即可，与画布落盘的结构完全等价。
 */

const NODE_TYPE_SET = new Set<string>(WORKFLOW_NODE_TYPES.map((item) => item.type))

const DEFAULT_NODE_LABELS: Record<string, string> = {
  start: '开始',
  end: '结束',
  agent: 'Agent',
  condition: '条件分支',
  parallel: '并行',
  loop: '循环',
  tool: '工具',
  set_variable: '设置变量',
  push: '推送',
}

/** 自动排版：从左到右一列排开，与画布默认位置（y ≈ 200）保持同一视觉基线 */
const LAYOUT_LEFT = 80
const LAYOUT_TOP = 200
const LAYOUT_GAP = 240

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** 工具入参既可能是对象，也可能是模型拼出来的 JSON 字符串 */
function readArgs(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>
  }
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs)
      return asRecord(parsed)
    } catch {
      return {}
    }
  }
  return {}
}

function text(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function jsonArgs(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value ?? {}, null, 2)
  } catch {
    return ''
  }
}

function fail(error: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ok: false, error, ...extra })
}

/** 按 id 或名字找一条工作流，找不到时把候选/目录交回去 */
function resolveWorkflow(
  query: string,
): { workflow: WorkflowDefinition } | { error: string } {
  const { workflow, candidates } = findWorkflowForAgent(query)
  if (workflow) return { workflow }

  if (candidates?.length) {
    return {
      error: [
        `找到 ${candidates.length} 条名字相近的工作流，请用精确的名字或 id 再调用一次：`,
        ...candidates.map((item) => `- ${item.name}（id ${item.id}）`),
      ].join('\n'),
    }
  }

  const catalog = listAgentWorkflowCatalog()
  return {
    error: [
      `没有找到匹配「${query}」的工作流。`,
      catalog.length ? '当前可用的工作流：' : '当前还没有任何保存的工作流。',
      ...catalog.map((item) => `- ${item.name}（id ${item.id}）`),
    ].join('\n'),
  }
}

/**
 * 把模型给的节点收窄成落盘结构。
 *
 * `position` 缺省时按序号自动排布 —— 画布打开就能看到一条直线，
 * 不会出现所有节点叠在 (0,0) 上必须手动拖开的情况。
 */
function parseNodes(rawNodes: unknown): WorkflowNode[] {
  if (!Array.isArray(rawNodes)) {
    throw new Error('nodes 必须是数组')
  }

  return rawNodes.map((raw, index) => {
    const record = asRecord(raw)
    const type = text(record.type) as WorkflowNodeType
    if (!NODE_TYPE_SET.has(type)) {
      throw new Error(
        `第 ${index + 1} 个节点的 type「${text(record.type) || '空'}」不合法，可选：${[...NODE_TYPE_SET].join(' / ')}`,
      )
    }

    const data = { ...defaultNodeData(type), ...asRecord(record.data) }
    applyNodeShortcuts(type, record, data)

    const position = asRecord(record.position)
    const id = text(record.id) || crypto.randomUUID()

    return {
      id,
      type,
      label: text(record.label) || DEFAULT_NODE_LABELS[type] || type,
      position: {
        x: Number.isFinite(Number(position.x)) ? Number(position.x) : LAYOUT_LEFT + index * LAYOUT_GAP,
        y: Number.isFinite(Number(position.y)) ? Number(position.y) : LAYOUT_TOP,
      },
      data,
    }
  })
}

/**
 * 节点根部的常用字段折叠进 `data`（与画布字段同名，只是允许写在根上更好写）。
 * `record.data` 里已经写了的键优先 —— 那才是画布的原生写法。
 */
function applyNodeShortcuts(
  type: WorkflowNodeType,
  record: Record<string, unknown>,
  data: Record<string, unknown>,
) {
  const explicitData = asRecord(record.data)

  switch (type) {
    case 'start':
      if (record.input !== undefined && explicitData.input === undefined) {
        data.input = jsonArgs(record.input) || '{}'
      }
      break
    case 'agent':
      if (record.prompt !== undefined && explicitData.prompt === undefined) data.prompt = text(record.prompt)
      if (record.outputKey !== undefined && explicitData.outputKey === undefined) {
        data.outputKey = text(record.outputKey) || 'result'
      }
      break
    case 'condition':
      if (record.expression !== undefined && explicitData.expression === undefined) {
        data.expression = text(record.expression)
      }
      break
    case 'parallel':
      if (record.branchCount !== undefined && explicitData.branchCount === undefined) {
        data.branchCount = Number(record.branchCount) || 2
      }
      break
    case 'loop':
      if (record.itemsExpr !== undefined && explicitData.itemsExpr === undefined) {
        data.itemsExpr = text(record.itemsExpr)
      }
      if (record.itemKey !== undefined && explicitData.itemKey === undefined) {
        data.itemKey = text(record.itemKey) || 'item'
      }
      if (record.maxIterations !== undefined && explicitData.maxIterations === undefined) {
        data.maxIterations = Number(record.maxIterations) || 100
      }
      break
    case 'tool':
      if (record.toolName !== undefined && explicitData.toolName === undefined) {
        data.toolName = text(record.toolName)
      }
      // 画布上 arguments 是**字符串化的 JSON**；模型更习惯直接给对象，这里统一转换。
      if (record.arguments !== undefined && explicitData.arguments === undefined) {
        data.arguments = jsonArgs(record.arguments)
      }
      if (record.mcpServer !== undefined && explicitData.mcpServer === undefined) {
        data.mcpServer = text(record.mcpServer)
      }
      if (record.mcpTool !== undefined && explicitData.mcpTool === undefined) {
        data.mcpTool = text(record.mcpTool)
      }
      break
    case 'set_variable': {
      // 一个节点可写多个变量：`vars: [{ key, valueExpr }]`；
      // 也接受 `variables: { 变量名: 值表达式 }` 映射写法与旧版单变量 `key` + `valueExpr`。
      if (explicitData.vars === undefined) {
        const rows = parseAgentVariableRows(record)
        if (rows) writeVariableBindings(data, rows)
      }
      break
    }
    case 'push':
      if (record.content !== undefined && explicitData.content === undefined) data.content = text(record.content)
      break
    case 'end':
      if (record.outputParams !== undefined && explicitData.outputParams === undefined) {
        data.outputParams = Array.isArray(record.outputParams) ? record.outputParams : []
      }
      break
    default:
      break
  }
}

/**
 * 解析连线。`source` / `target` 支持三种写法（模型很难记住 uuid，因此都收）：
 *   - 节点 id（最稳）
 *   - 节点 label（如「开始」「结束」「查看目录」）
 *   - 节点下标（0 起，节点数组里的顺序）
 */
function parseEdges(rawEdges: unknown, nodes: WorkflowNode[]): WorkflowEdge[] {
  if (!Array.isArray(rawEdges)) {
    throw new Error('edges 必须是数组')
  }

  return rawEdges.map((raw, index) => {
    const record = asRecord(raw)
    const rawSource = record.source ?? record.from ?? record.sourceId
    const rawTarget = record.target ?? record.to ?? record.targetId
    const source = resolveNodeRef(rawSource, nodes)
    const target = resolveNodeRef(rawTarget, nodes)
    if (!source || !target) {
      throw new Error(
        `第 ${index + 1} 条连线找不到节点（source=${String(rawSource)}，target=${String(rawTarget)}）。` +
          '请用节点的 id、label 或数组下标（0 起）。',
      )
    }

    const sourceHandle = text(record.sourceHandle ?? record.handle) || undefined
    const targetHandle = text(record.targetHandle) || undefined
    return {
      id: text(record.id) || crypto.randomUUID(),
      source,
      target,
      ...(sourceHandle ? { sourceHandle } : {}),
      ...(targetHandle ? { targetHandle } : {}),
    }
  })
}

function resolveNodeRef(ref: unknown, nodes: WorkflowNode[]): string | null {
  if (ref === undefined || ref === null) return null
  if (typeof ref === 'number' && Number.isInteger(ref)) {
    return nodes[ref]?.id ?? null
  }
  const value = text(ref)
  if (!value) return null

  const byId = nodes.find((node) => node.id === value)
  if (byId) return byId.id
  const byLabel = nodes.find((node) => node.label.trim() === value)
  if (byLabel) return byLabel.id
  if (/^\d+$/.test(value)) {
    const index = Number(value)
    if (nodes[index]) return nodes[index].id
  }
  return null
}

/** 只给了 nodes 没给 edges 时，按数组顺序串成一条线（第一个当起点） */
function autoChainEdges(nodes: WorkflowNode[]): WorkflowEdge[] {
  const edges: WorkflowEdge[] = []
  for (let index = 0; index < nodes.length - 1; index += 1) {
    edges.push({
      id: crypto.randomUUID(),
      source: nodes[index].id,
      target: nodes[index + 1].id,
      sourceHandle: 'default',
    })
  }
  return edges
}

function graphError(workflow: WorkflowDefinition): string | null {
  if (!workflow.nodes.length) return '节点列表为空'
  if (!workflow.nodes.some((node) => node.type === 'start')) return '缺少开始节点'
  if (!workflow.nodes.some((node) => node.type === 'end')) return '缺少结束节点'
  return null
}

function summarize(workflow: WorkflowDefinition) {
  return {
    id: workflow.id,
    name: workflow.name,
    description: workflow.description,
    version: workflow.version,
    nodeCount: workflow.nodes.length,
    edgeCount: workflow.edges.length,
    updatedAt: workflow.updatedAt,
  }
}

/* ---------------------------------------------------------------- read */

/**
 * 读取一条工作流（默认读当前版本，`version` 可指定历史版本）。
 *
 * 不传名字时返回目录 —— 模型常常「知道要改哪个工作流，但不知道准确叫法」，
 * 先给目录比让用户重问一遍省事（与 `read_data_record` 同一套取舍）。
 */
export function readWorkflowForAgent(rawArgs: unknown): string {
  const args = readArgs(rawArgs)
  const query = text(args.workflow ?? args.workflowId ?? args.name ?? args.id)

  if (!query) {
    return fail('workflow is required（工作流名字或 id）', {
      hint: '从 catalog 里挑一条，用它的 name 或 id 再调用一次 read_workflow。',
      catalog: listAgentWorkflowCatalog(),
    })
  }

  const resolved = resolveWorkflow(query)
  if ('error' in resolved) {
    return fail(resolved.error, { catalog: listAgentWorkflowCatalog() })
  }

  let workflow = resolved.workflow
  const wantedVersion = Number(args.version ?? 0)
  if (Number.isFinite(wantedVersion) && wantedVersion > 0 && wantedVersion !== workflow.version) {
    const snapshot = getWorkflowVersion(workflow.id, wantedVersion)
    if (!snapshot) {
      return fail(`工作流「${workflow.name}」没有 v${wantedVersion} 这个版本`, {
        versions: listWorkflowVersions(workflow.id),
      })
    }
    workflow = snapshot
  }

  return JSON.stringify({
    ok: true,
    ...summarize(workflow),
    versions: listWorkflowVersions(workflow.id),
    variables: workflow.variables ?? {},
    nodes: workflow.nodes,
    edges: workflow.edges,
    hint: '要修改它：先按本结果改好，再把完整的 nodes / edges 传给 update_workflow。',
  })
}

/* -------------------------------------------------------------- create */

/**
 * 新建一条工作流。
 *
 * 什么都不给时就是画布上「新建工作流」的结果（开始 → 结束）；
 * 给了 `nodes` 而没给 `edges` 时按数组顺序自动串成一条链 —— 模型描述流程时
 * 天然是「先…然后…最后…」，让它再写一遍连线只是多一处出错机会。
 */
export function createWorkflowForAgent(rawArgs: unknown): string {
  const args = readArgs(rawArgs)
  const name = text(args.name ?? args.workflowName ?? args.title)
  if (!name) return fail('name is required（工作流名称）')

  const existing = listWorkflows().find((item) => item.name.trim() === name)
  if (existing) {
    return fail(`已经有一条名为「${name}」的工作流（id ${existing.id}）`, {
      hint: '要改它请用 update_workflow；要新建一条请换个名字。',
    })
  }

  let workflow = createDefaultWorkflow(name)
  workflow.description = text(args.description)

  try {
    if (args.nodes !== undefined) {
      workflow.nodes = parseNodes(args.nodes)
    }
    workflow.edges = args.edges === undefined
      ? autoChainEdges(workflow.nodes)
      : parseEdges(args.edges, workflow.nodes)
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }

  const variables = asRecord(args.variables)
  if (Object.keys(variables).length) workflow.variables = variables

  const error = graphError(workflow)
  if (error) return fail(`工作流结构不合法：${error}`)

  const saved = saveWorkflow(workflow, false)
  publishWorkflowLibraryChanged({ action: 'created', id: saved.id, name: saved.name })
  return JSON.stringify({
    ok: true,
    ...summarize(saved),
    hint: '已保存。需要验证就调用 run_workflow 跑一次；侧边栏列表会即时刷新。',
  })
}

/* -------------------------------------------------------------- update */

/**
 * 修改一条已保存的工作流。
 *
 * 语义刻意做成「读出来的那一份改哪里就传哪里」：
 *   - `name` / `description` / `variables` 只覆盖传了的字段（variables 按键合并）；
 *   - `nodes` 传了就整份替换（节点结构是图，没法按键合并）；
 *   - `edges` 不传时，保留原连线中两端节点仍然存在的那部分 —— 这样「只加一个节点、
 *     再补两条连线」不必把整张图的连线都重写一遍。
 */
export function updateWorkflowForAgent(rawArgs: unknown): string {
  const args = readArgs(rawArgs)
  const query = text(args.workflow ?? args.workflowId ?? args.name ?? args.id ?? args.target)
  if (!query) {
    return fail('workflow is required（要修改的工作流名字或 id）', {
      catalog: listAgentWorkflowCatalog(),
    })
  }

  const resolved = resolveWorkflow(query)
  if ('error' in resolved) {
    return fail(resolved.error, { catalog: listAgentWorkflowCatalog() })
  }

  const current = resolved.workflow
  const next: WorkflowDefinition = JSON.parse(JSON.stringify(current)) as WorkflowDefinition

  const nextName = text(args.newName ?? args.rename)
  if (nextName) {
    const taken = listWorkflows().find((item) => item.name.trim() === nextName && item.id !== current.id)
    if (taken) {
      return fail(`名字「${nextName}」已被另一条工作流占用（id ${taken.id}）`)
    }
    next.name = nextName
  }
  if (args.description !== undefined) next.description = String(args.description ?? '')

  const variables = asRecord(args.variables)
  if (Object.keys(variables).length) {
    next.variables = { ...(next.variables ?? {}), ...variables }
  }

  try {
    if (args.nodes !== undefined) {
      next.nodes = parseNodes(args.nodes)
      if (args.edges === undefined) {
        // 节点换了但没给连线：保留两端都还在的旧连线，避免一改就全断
        const alive = new Set(next.nodes.map((node) => node.id))
        next.edges = (current.edges ?? []).filter(
          (edge) => alive.has(edge.source) && alive.has(edge.target),
        )
      }
    }
    if (args.edges !== undefined) {
      next.edges = parseEdges(args.edges, next.nodes)
    }
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }

  const error = graphError(next)
  if (error) return fail(`工作流结构不合法：${error}`)

  const saved = saveWorkflow(next, args.bumpVersion === true)
  publishWorkflowLibraryChanged({ action: 'updated', id: saved.id, name: saved.name })
  return JSON.stringify({
    ok: true,
    ...summarize(saved),
    hint: '已保存。改动即刻生效，下次 run_workflow 用的就是这一份。',
  })
}

/* -------------------------------------------------------------- delete */

/** 删除一条工作流（连同它的版本快照与运行记录） */
export function deleteWorkflowForAgent(rawArgs: unknown): string {
  const args = readArgs(rawArgs)
  const query = text(args.workflow ?? args.workflowId ?? args.name ?? args.id)
  if (!query) {
    return fail('workflow is required（要删除的工作流名字或 id）', {
      catalog: listAgentWorkflowCatalog(),
    })
  }

  const resolved = resolveWorkflow(query)
  if ('error' in resolved) {
    return fail(resolved.error, { catalog: listAgentWorkflowCatalog() })
  }

  const workflow = resolved.workflow
  try {
    deleteWorkflow(workflow.id)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return fail(message === WorkflowErrors.NOT_FOUND ? `工作流「${workflow.name}」已不存在` : message)
  }

  publishWorkflowLibraryChanged({ action: 'deleted', id: workflow.id, name: workflow.name })
  return JSON.stringify({
    ok: true,
    id: workflow.id,
    name: workflow.name,
    message: `已删除工作流「${workflow.name}」`,
  })
}

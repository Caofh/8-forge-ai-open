/** 工作流节点类型 */
import { defaultNodeData } from './node-meta'

export type WorkflowNodeType =
  | 'start'
  | 'end'
  | 'agent'
  | 'condition'
  | 'parallel'
  | 'loop'
  | 'tool'
  | 'set_variable'
  | 'push'

export type WorkflowRunStatus = 'pending' | 'running' | 'completed' | 'failed' | 'paused' | 'cancelled'

export interface WorkflowPosition {
  x: number
  y: number
}

export interface WorkflowNode {
  id: string
  type: WorkflowNodeType
  label: string
  position: WorkflowPosition
  /** 节点配置（类型相关） */
  data: Record<string, unknown>
  /** 节点模板版本，用于复用与版本化 */
  templateVersion?: number
  /** 引用的可复用节点模板 id */
  templateId?: string
}

export interface WorkflowEdge {
  id: string
  source: string
  target: string
  /** 条件/并行等分支出口：true | false | default | branch-0 … */
  sourceHandle?: string
  targetHandle?: string
}

export interface WorkflowDefinition {
  id: string
  name: string
  description: string
  version: number
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  /** 工作流级变量默认值 */
  variables: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface WorkflowMeta {
  id: string
  name: string
  description: string
  version: number
  updatedAt: string
}

/** 可复用节点模板 */
export interface WorkflowNodeTemplate {
  id: string
  type: WorkflowNodeType
  name: string
  description: string
  version: number
  defaultData: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface WorkflowNodeRunState {
  status: WorkflowRunStatus
  input?: Record<string, unknown>
  output?: Record<string, unknown>
  error?: string
  startedAt?: string
  finishedAt?: string
}

export interface WorkflowRun {
  id: string
  workflowId: string
  workflowVersion: number
  status: WorkflowRunStatus
  /** 节点间传递的运行时上下文 */
  context: Record<string, unknown>
  nodeStates: Record<string, WorkflowNodeRunState>
  currentNodeIds: string[]
  startedAt: string
  finishedAt?: string
}

/** 运行过程 IPC 推送 */
export interface WorkflowRunProgress {
  run: WorkflowRun
  activeNodeId: string | null
  activeNodeLabel: string
}

/**
 * 「工作流库被改动」的通知载荷（新建 / 修改 / 删除）。
 *
 * 由 Ai-agent 的工作流工具在主进程侧推送：它们直接落盘，绕过了画布，
 * 渲染层据此重读侧边栏列表（不改当前打开的画布，避免冲掉未保存的改动）。
 */
export interface WorkflowLibraryChange {
  action: 'created' | 'updated' | 'deleted'
  id: string
  name: string
}

export function createDefaultWorkflow(name = '未命名工作流'): WorkflowDefinition {
  const now = new Date().toISOString()
  const startId = crypto.randomUUID()
  const endId = crypto.randomUUID()
  return {
    id: crypto.randomUUID(),
    name,
    description: '',
    version: 1,
    variables: {},
    createdAt: now,
    updatedAt: now,
    nodes: [
      {
        id: startId,
        type: 'start',
        label: '开始',
        position: { x: 120, y: 200 },
        data: defaultNodeData('start'),
      },
      {
        id: endId,
        type: 'end',
        label: '结束',
        position: { x: 480, y: 200 },
        data: defaultNodeData('end'),
      },
    ],
    edges: [],
  }
}

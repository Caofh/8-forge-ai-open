import type { WorkflowNodeType } from './types'

export interface WorkflowNodeOutputSource {
  type: WorkflowNodeType
  data: Record<string, unknown>
}

export const PARALLEL_BRANCH_MIN = 2
export const PARALLEL_BRANCH_MAX = 8

export function normalizeParallelBranchCount(value: unknown): number {
  const count = Number(value ?? 2)
  if (!Number.isFinite(count)) return PARALLEL_BRANCH_MIN
  return Math.min(PARALLEL_BRANCH_MAX, Math.max(PARALLEL_BRANCH_MIN, Math.floor(count)))
}

export function getParallelOutputHandles(branchCount: unknown): string[] {
  const count = normalizeParallelBranchCount(branchCount)
  return Array.from({ length: count }, (_, index) => `branch-${index}`)
}

export function getNodeOutputHandles(node: WorkflowNodeOutputSource): string[] {
  if (node.type === 'parallel') {
    return getParallelOutputHandles(node.data.branchCount)
  }
  return getNodeTypeMeta(node.type)?.outputs ?? ['default']
}

export interface WorkflowNodeTypeMeta {
  type: WorkflowNodeType
  labelKey: string
  descKey: string
  color: string
  inputs: number
  outputs: string[]
}

export const WORKFLOW_NODE_TYPES: WorkflowNodeTypeMeta[] = [
  {
    type: 'start',
    labelKey: 'workflow.nodes.start',
    descKey: 'workflow.nodes.startDesc',
    color: '#6b9e78',
    inputs: 0,
    outputs: ['default'],
  },
  {
    type: 'end',
    labelKey: 'workflow.nodes.end',
    descKey: 'workflow.nodes.endDesc',
    color: '#c75b5b',
    inputs: 1,
    outputs: [],
  },
  {
    type: 'agent',
    labelKey: 'workflow.nodes.agent',
    descKey: 'workflow.nodes.agentDesc',
    color: '#b8956a',
    inputs: 1,
    outputs: ['default'],
  },
  {
    type: 'condition',
    labelKey: 'workflow.nodes.condition',
    descKey: 'workflow.nodes.conditionDesc',
    color: '#7a8fd4',
    inputs: 1,
    outputs: ['true', 'false'],
  },
  {
    type: 'parallel',
    labelKey: 'workflow.nodes.parallel',
    descKey: 'workflow.nodes.parallelDesc',
    color: '#9b7bb8',
    inputs: 1,
    outputs: ['branch-0', 'branch-1'],
  },
  {
    type: 'loop',
    labelKey: 'workflow.nodes.loop',
    descKey: 'workflow.nodes.loopDesc',
    color: '#5a9ea8',
    inputs: 1,
    outputs: ['body', 'done'],
  },
  {
    type: 'tool',
    labelKey: 'workflow.nodes.tool',
    descKey: 'workflow.nodes.toolDesc',
    color: '#8a8f96',
    inputs: 1,
    outputs: ['default'],
  },
  {
    type: 'set_variable',
    labelKey: 'workflow.nodes.setVariable',
    descKey: 'workflow.nodes.setVariableDesc',
    color: '#a8845c',
    inputs: 1,
    outputs: ['default'],
  },
  {
    type: 'push',
    labelKey: 'workflow.nodes.push',
    descKey: 'workflow.nodes.pushDesc',
    color: '#e67e22',
    inputs: 1,
    outputs: ['default'],
  },
]

export function getNodeTypeMeta(type: WorkflowNodeType) {
  return WORKFLOW_NODE_TYPES.find((item) => item.type === type)
}

export function defaultNodeData(type: WorkflowNodeType): Record<string, unknown> {
  switch (type) {
    case 'start':
      return { input: '{}' }
    case 'agent':
      return { prompt: '', outputKey: 'result' }
    case 'condition':
      return { expression: '', trueLabel: '是', falseLabel: '否' }
    case 'parallel':
      return { branchCount: 2 }
    case 'loop':
      return { itemsExpr: '{{input.items}}', itemKey: 'item', maxIterations: 100 }
    case 'tool':
      return {
        toolName: 'run_command',
        arguments: '',
      }
    case 'set_variable':
      return { vars: [{ key: 'var', valueExpr: '{{input}}' }], key: 'var', valueExpr: '{{input}}' }
    case 'push':
      return { content: '' }
    case 'end':
      return { outputParams: [] }
    default:
      return {}
  }
}

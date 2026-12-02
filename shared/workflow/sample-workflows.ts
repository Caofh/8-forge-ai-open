import { defaultNodeData } from './node-meta'
import { WORKFLOW_EXAMPLE_ABSOLUTE_DIR } from './node-usage'
import type { WorkflowDefinition, WorkflowEdge, WorkflowNode } from './types'

export interface WorkflowSampleMeta {
  id: string
  nameKey: string
  descKey: string
}

interface WorkflowSampleBlueprint {
  id: string
  nameKey: string
  descKey: string
  nodes: WorkflowNode[]
  edges: Array<Omit<WorkflowEdge, 'id'>>
  /**
   * 只在 macOS 上展示。
   *
   * 这些示例的命令（`open -a ...`、`bash -lc 'nvm -v'`、`curl | sh`）在 Windows 的
   * cmd.exe 里没有任何等价物，导进去必然一步就失败。按「兼容不了就先隐藏」的约定，
   * Windows 直接不列出它们，而不是留一个点了就报错的示例。
   */
  macOnly?: boolean
}

const OPEN_CHROME_DEEPSEEK_COMMAND =
  'open -a "Google Chrome" "https://chat.deepseek.com"'

function linearToolSample(
  id: string,
  nameKey: string,
  descKey: string,
  toolLabel: string,
  toolName: string,
  toolArguments: Record<string, unknown>,
  startInput?: Record<string, unknown>,
  options?: { macOnly?: boolean },
): WorkflowSampleBlueprint {
  return {
    id,
    nameKey,
    descKey,
    macOnly: options?.macOnly,
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: startInput
          ? { input: JSON.stringify(startInput, null, 2) }
          : defaultNodeData('start'),
      },
      {
        id: 'sample-tool',
        type: 'tool',
        label: toolLabel,
        position: { x: 300, y: 200 },
        data: {
          toolName,
          arguments: JSON.stringify(toolArguments, null, 2),
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 540, y: 200 },
        data: defaultNodeData('end'),
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-tool' },
      { source: 'sample-tool', target: 'sample-end' },
    ],
  }
}

const SAMPLE_BLUEPRINTS: WorkflowSampleBlueprint[] = [
  {
    id: 'open-chrome-deepseek',
    nameKey: 'workflow.sampleWorkflows.openChromeDeepseek.name',
    descKey: 'workflow.sampleWorkflows.openChromeDeepseek.desc',
    // `open -a "Google Chrome"` 是 macOS 专有命令，Windows 上没有等价写法
    macOnly: true,
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: defaultNodeData('start'),
      },
      {
        id: 'sample-tool',
        type: 'tool',
        label: '打开 DeepSeek',
        position: { x: 300, y: 200 },
        data: {
          toolName: 'run_command',
          arguments: JSON.stringify({ command: OPEN_CHROME_DEEPSEEK_COMMAND }, null, 2),
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 540, y: 200 },
        data: defaultNodeData('end'),
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-tool' },
      { source: 'sample-tool', target: 'sample-end' },
    ],
  },
  {
    id: 'node-version',
    nameKey: 'workflow.sampleWorkflows.nodeVersion.name',
    descKey: 'workflow.sampleWorkflows.nodeVersion.desc',
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: defaultNodeData('start'),
      },
      {
        id: 'sample-tool',
        type: 'tool',
        label: '查看 Node 版本',
        position: { x: 300, y: 200 },
        data: {
          toolName: 'run_command',
          arguments: JSON.stringify({ command: 'node -v' }, null, 2),
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 540, y: 200 },
        data: defaultNodeData('end'),
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-tool' },
      { source: 'sample-tool', target: 'sample-end' },
    ],
  },
  {
    id: 'condition-branch',
    nameKey: 'workflow.sampleWorkflows.conditionBranch.name',
    descKey: 'workflow.sampleWorkflows.conditionBranch.desc',
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: { input: JSON.stringify({ value: true }, null, 2) },
      },
      {
        id: 'sample-condition',
        type: 'condition',
        label: '条件分支',
        position: { x: 320, y: 200 },
        data: {
          expression: '{{input.value}} == true',
          trueLabel: '是',
          falseLabel: '否',
        },
      },
      {
        id: 'sample-tool-true',
        type: 'tool',
        label: '是 · 输出 ok',
        position: { x: 540, y: 120 },
        data: {
          toolName: 'run_command',
          arguments: JSON.stringify({ command: 'echo ok' }, null, 2),
        },
      },
      {
        id: 'sample-tool-false',
        type: 'tool',
        label: '否 · 输出 no',
        position: { x: 540, y: 280 },
        data: {
          toolName: 'run_command',
          arguments: JSON.stringify({ command: 'echo no' }, null, 2),
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 760, y: 200 },
        data: defaultNodeData('end'),
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-condition' },
      { source: 'sample-condition', target: 'sample-tool-true', sourceHandle: 'true' },
      { source: 'sample-condition', target: 'sample-tool-false', sourceHandle: 'false' },
      { source: 'sample-tool-true', target: 'sample-end' },
      { source: 'sample-tool-false', target: 'sample-end' },
    ],
  },
  {
    id: 'web-search',
    nameKey: 'workflow.sampleWorkflows.webSearch.name',
    descKey: 'workflow.sampleWorkflows.webSearch.desc',
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: { input: JSON.stringify({ query: 'DeepSeek 官网' }, null, 2) },
      },
      {
        id: 'sample-tool',
        type: 'tool',
        label: '联网搜索',
        position: { x: 300, y: 200 },
        data: {
          toolName: 'web_search',
          arguments: JSON.stringify({ query: '{{input.query}}', limit: 3 }, null, 2),
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 540, y: 200 },
        data: defaultNodeData('end'),
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-tool' },
      { source: 'sample-tool', target: 'sample-end' },
    ],
  },
  linearToolSample(
    'open-terminal-dev',
    'workflow.sampleWorkflows.openTerminalDev.name',
    'workflow.sampleWorkflows.openTerminalDev.desc',
    '终端启动项目',
    'open_terminal',
    { command: 'cd {{input.path}} && {{input.command}}', title: '启动项目' },
    {
      path: WORKFLOW_EXAMPLE_ABSOLUTE_DIR,
      command: 'npm run dev',
    },
  ),
  {
    id: 'loop-open-projects',
    nameKey: 'workflow.sampleWorkflows.loopOpenProjects.name',
    descKey: 'workflow.sampleWorkflows.loopOpenProjects.desc',
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: {
          input: JSON.stringify(
            {
              projects: [
                { path: `${WORKFLOW_EXAMPLE_ABSOLUTE_DIR}`, command: 'npm run dev' },
                { path: '/Users/you/projects/another-app', command: 'npm run dev' },
              ],
            },
            null,
            2,
          ),
        },
      },
      {
        id: 'sample-loop',
        type: 'loop',
        label: '遍历项目',
        position: { x: 300, y: 200 },
        data: {
          itemsExpr: '{{input.projects}}',
          itemKey: 'item',
          maxIterations: 100,
        },
      },
      {
        id: 'sample-tool-body',
        type: 'tool',
        label: '打开终端',
        position: { x: 540, y: 80 },
        data: {
          toolName: 'open_terminal',
          arguments: JSON.stringify(
            { command: 'cd {{item.path}} && {{item.command}}', title: '项目{{loop.index}}' },
            null,
            2,
          ),
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 540, y: 280 },
        data: {
          outputParams: [{ key: 'results', sourcePath: 'last.results' }],
        },
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-loop' },
      { source: 'sample-loop', target: 'sample-tool-body', sourceHandle: 'body' },
      { source: 'sample-loop', target: 'sample-end', sourceHandle: 'done' },
    ],
  },
  linearToolSample(
    'nvm-version',
    'workflow.sampleWorkflows.nvmVersion.name',
    'workflow.sampleWorkflows.nvmVersion.desc',
    '查看 nvm 版本',
    'run_command',
    { command: "bash -lc 'nvm -v'" },
    undefined,
    // `bash -lc` + `~/.zshrc` 是 POSIX 用法；Windows 上 nvm 的安装方式与命令完全不同
    { macOnly: true },
  ),
  linearToolSample(
    'download-ollama',
    'workflow.sampleWorkflows.downloadOllama.name',
    'workflow.sampleWorkflows.downloadOllama.desc',
    '打开 Ollama 安装脚本',
    'run_command',
    { command: 'curl -fsSL https://ollama.com/install.sh | sh' },
    undefined,
    // 官方安装脚本是给 sh 用的；Windows 版 Ollama 是 exe 安装包
    { macOnly: true },
  ),
  {
    id: 'agent-init-vue3',
    nameKey: 'workflow.sampleWorkflows.agentInitVue3.name',
    descKey: 'workflow.sampleWorkflows.agentInitVue3.desc',
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: {
          input: JSON.stringify({ path: '/Users/you/projects' }, null, 2),
        },
      },
      {
        id: 'sample-agent',
        type: 'agent',
        label: '初始化 Vue3',
        position: { x: 300, y: 200 },
        data: {
          prompt:
            '请在目录 {{input.path}} 下初始化一个 Vue 3 项目（推荐 npm create vue@latest）。\n项目名称可叫 my-vue-app。\n请直接打开mac终端并执行命令。',
          outputKey: 'result',
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 540, y: 200 },
        data: defaultNodeData('end'),
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-agent' },
      { source: 'sample-agent', target: 'sample-end' },
    ],
  },
  {
    id: 'pipeline-array-age',
    nameKey: 'workflow.sampleWorkflows.pipelineArrayAge.name',
    descKey: 'workflow.sampleWorkflows.pipelineArrayAge.desc',
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: {
          input: JSON.stringify(
            {
              people: [
                { name: '张三', age: 22 },
                { name: '李四', age: 28 },
                { name: '王五', age: 35 },
              ],
            },
            null,
            2,
          ),
        },
      },
      {
        id: 'sample-tool',
        type: 'tool',
        label: '准备数据',
        position: { x: 300, y: 200 },
        data: {
          toolName: 'run_command',
          arguments: JSON.stringify({ command: 'echo 开始处理人员数组' }, null, 2),
        },
      },
      {
        id: 'sample-loop',
        type: 'loop',
        label: '逐人 +5 岁',
        position: { x: 520, y: 200 },
        data: {
          itemsExpr: '{{input.people}}',
          itemKey: 'item',
          maxIterations: 100,
        },
      },
      {
        id: 'sample-agent-body',
        type: 'agent',
        label: '年龄 +5',
        position: { x: 740, y: 60 },
        data: {
          prompt:
            '当前人员 JSON：{{item}}。将 age 字段加 5，只输出更新后的 JSON 对象（含 name、age），不要 markdown 或多余文字。',
          outputKey: 'result',
        },
      },
      {
        id: 'sample-agent-filter',
        type: 'agent',
        label: '筛选 >30 岁',
        position: { x: 960, y: 200 },
        data: {
          prompt:
            '以下是人员数组（JSON）：{{last.results}}。筛选 age 大于 30 的人，只输出 JSON 数组，不要其他文字。',
          outputKey: 'result',
        },
      },
      {
        id: 'sample-agent-sort',
        type: 'agent',
        label: '按年龄排序',
        position: { x: 1180, y: 200 },
        data: {
          prompt:
            '以下是人员数组：{{last.result}}。按 age 升序排序，只输出最终 JSON 数组，不要其他文字。',
          outputKey: 'result',
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 1400, y: 200 },
        data: {
          outputParams: [{ key: 'people', sourcePath: 'last.result' }],
        },
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-tool' },
      { source: 'sample-tool', target: 'sample-loop' },
      { source: 'sample-loop', target: 'sample-agent-body', sourceHandle: 'body' },
      { source: 'sample-loop', target: 'sample-agent-filter', sourceHandle: 'done' },
      { source: 'sample-agent-filter', target: 'sample-agent-sort' },
      { source: 'sample-agent-sort', target: 'sample-end' },
    ],
  },
  linearToolSample(
    'github-ai-search',
    'workflow.sampleWorkflows.githubAiSearch.name',
    'workflow.sampleWorkflows.githubAiSearch.desc',
    '搜索 GitHub AI 项目',
    'web_search',
    { query: 'GitHub 当前最火 AI 开源项目', limit: 5 },
  ),
  {
    id: 'condition-data-result',
    nameKey: 'workflow.sampleWorkflows.conditionDataResult.name',
    descKey: 'workflow.sampleWorkflows.conditionDataResult.desc',
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: { input: JSON.stringify({ score: 85 }, null, 2) },
      },
      {
        id: 'sample-condition',
        type: 'condition',
        label: '分数判断',
        position: { x: 320, y: 200 },
        data: {
          expression: '{{input.score}} >= 60',
          trueLabel: '及格',
          falseLabel: '不及格',
        },
      },
      {
        id: 'sample-tool-true',
        type: 'tool',
        label: '及格 · 输出 pass',
        position: { x: 540, y: 120 },
        data: {
          toolName: 'run_command',
          arguments: JSON.stringify({ command: 'echo pass' }, null, 2),
        },
      },
      {
        id: 'sample-tool-false',
        type: 'tool',
        label: '不及格 · 输出 fail',
        position: { x: 540, y: 280 },
        data: {
          toolName: 'run_command',
          arguments: JSON.stringify({ command: 'echo fail' }, null, 2),
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 760, y: 200 },
        data: defaultNodeData('end'),
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-condition' },
      { source: 'sample-condition', target: 'sample-tool-true', sourceHandle: 'true' },
      { source: 'sample-condition', target: 'sample-tool-false', sourceHandle: 'false' },
      { source: 'sample-tool-true', target: 'sample-end' },
      { source: 'sample-tool-false', target: 'sample-end' },
    ],
  },
  {
    id: 'parallel-tasks',
    nameKey: 'workflow.sampleWorkflows.parallelTasks.name',
    descKey: 'workflow.sampleWorkflows.parallelTasks.desc',
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: {
          input: JSON.stringify(
            { commandA: 'pwd', commandB: 'date +"%Y-%m-%d"' },
            null,
            2,
          ),
        },
      },
      {
        id: 'sample-parallel',
        type: 'parallel',
        label: '并行执行',
        position: { x: 300, y: 200 },
        data: { branchCount: 3 },
      },
      {
        id: 'sample-tool-a',
        type: 'tool',
        label: '分支 A · pwd',
        position: { x: 540, y: 80 },
        data: {
          toolName: 'run_command',
          arguments: JSON.stringify({ command: '{{input.commandA}}' }, null, 2),
        },
      },
      {
        id: 'sample-tool-b',
        type: 'tool',
        label: '分支 B · date',
        position: { x: 540, y: 200 },
        data: {
          toolName: 'run_command',
          arguments: JSON.stringify({ command: '{{input.commandB}}' }, null, 2),
        },
      },
      {
        id: 'sample-agent-c',
        type: 'agent',
        label: '分支 C · 北京天气',
        position: { x: 540, y: 320 },
        data: {
          prompt: '搜索今日北京天气，并简要说明。',
          outputKey: 'result',
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 760, y: 200 },
        data: defaultNodeData('end'),
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-parallel' },
      { source: 'sample-parallel', target: 'sample-tool-a', sourceHandle: 'branch-0' },
      { source: 'sample-parallel', target: 'sample-tool-b', sourceHandle: 'branch-1' },
      { source: 'sample-parallel', target: 'sample-agent-c', sourceHandle: 'branch-2' },
      { source: 'sample-tool-a', target: 'sample-end' },
      { source: 'sample-tool-b', target: 'sample-end' },
      { source: 'sample-agent-c', target: 'sample-end' },
    ],
  },
  {
    id: 'set-variable-transform',
    nameKey: 'workflow.sampleWorkflows.setVariableTransform.name',
    descKey: 'workflow.sampleWorkflows.setVariableTransform.desc',
    nodes: [
      {
        id: 'sample-start',
        type: 'start',
        label: '开始',
        position: { x: 80, y: 200 },
        data: {
          input: JSON.stringify(
            { firstName: '张', lastName: '三', age: 25 },
            null,
            2,
          ),
        },
      },
      {
        id: 'sample-set-var',
        type: 'set_variable',
        label: '写入 profile 与问候语',
        position: { x: 300, y: 200 },
        data: {
          // 一个节点写两个变量：profile（对象）与 greeting（字符串）
          vars: [
            {
              key: 'profile',
              valueExpr:
                '{"fullName": "{{input.firstName}}{{input.lastName}}", "age": {{input.age}}}',
            },
            {
              key: 'greeting',
              valueExpr: '你好，{{input.firstName}}{{input.lastName}}',
            },
          ],
          // 单变量字段镜像首行（兼容老客户端）
          key: 'profile',
          valueExpr:
            '{"fullName": "{{input.firstName}}{{input.lastName}}", "age": {{input.age}}}',
        },
      },
      {
        id: 'sample-tool',
        type: 'tool',
        label: '输出变量',
        position: { x: 520, y: 200 },
        data: {
          toolName: 'run_command',
          arguments: JSON.stringify(
            {
              command:
                'echo {{variables.greeting}}，{{variables.profile.fullName}}今年 {{variables.profile.age}} 岁',
            },
            null,
            2,
          ),
        },
      },
      {
        id: 'sample-end',
        type: 'end',
        label: '结束',
        position: { x: 740, y: 200 },
        data: {
          outputParams: [{ key: 'profile', sourcePath: 'variables.profile' }],
        },
      },
    ],
    edges: [
      { source: 'sample-start', target: 'sample-set-var' },
      { source: 'sample-set-var', target: 'sample-tool' },
      { source: 'sample-tool', target: 'sample-end' },
    ],
  },
]

const SAMPLE_MAP = new Map(SAMPLE_BLUEPRINTS.map((item) => [item.id, item]))

/**
 * 列出可用的示例工作流。
 *
 * `platform` 传 `'win32'` 时过滤掉 `macOnly` 的条目（它们的命令在 Windows 上
 * 没有等价写法）。不传时（macOS / 既有调用点）返回全量，行为与改动前一致。
 */
export function listWorkflowSamples(platform?: string): WorkflowSampleMeta[] {
  const items = platform === 'win32'
    ? SAMPLE_BLUEPRINTS.filter((item) => !item.macOnly)
    : SAMPLE_BLUEPRINTS
  return items.map(({ id, nameKey, descKey }) => ({ id, nameKey, descKey }))
}

export function instantiateWorkflowSample(sampleId: string, name: string): WorkflowDefinition | null {
  const blueprint = SAMPLE_MAP.get(sampleId)
  if (!blueprint) return null

  const trimmedName = name.trim()
  if (!trimmedName) return null

  const idMap = new Map<string, string>()
  for (const node of blueprint.nodes) {
    idMap.set(node.id, crypto.randomUUID())
  }

  const timestamp = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    name: trimmedName,
    description: '',
    version: 1,
    variables: {},
    createdAt: timestamp,
    updatedAt: timestamp,
    nodes: blueprint.nodes.map((node) => ({
      ...JSON.parse(JSON.stringify(node)) as WorkflowNode,
      id: idMap.get(node.id)!,
    })),
    edges: blueprint.edges.map((edge) => ({
      id: crypto.randomUUID(),
      source: idMap.get(edge.source)!,
      target: idMap.get(edge.target)!,
      sourceHandle: edge.sourceHandle,
      targetHandle: edge.targetHandle,
    })),
  }
}

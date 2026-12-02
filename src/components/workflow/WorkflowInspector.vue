<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowEdge, WorkflowMeta, WorkflowNode, WorkflowNodeRunState } from '@shared/workflow/types'
import { getNodeTypeMeta, normalizeParallelBranchCount } from '@shared/workflow/node-meta'
import type { McpServerSummary } from '@shared/agents/mcp-types'
import WorkflowNodeUsageGuide from './WorkflowNodeUsageGuide.vue'
import WorkflowToolPicker from './WorkflowToolPicker.vue'
import WorkflowEndOutputParams from './WorkflowEndOutputParams.vue'
import WorkflowParameterEditor from './WorkflowParameterEditor.vue'
import WorkflowRunOutputView from './WorkflowRunOutputView.vue'
import { getStartWorkflowInputDisplay, getWorkflowRunInputDisplay } from '@/utils/workflow-run-output'
import {
  mergeVariableBindings,
  parseVariableBindings,
  writeVariableBindings,
  type WorkflowVariableBinding,
} from '@shared/workflow/set-variable'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import { usePlatformCapabilities } from '@/composables/usePlatformCapabilities'
import { repairBackslashJson } from '@shared/agents/backslash-json'
import type { WorkflowEndOutputParam } from '@shared/workflow/end-output'

const props = defineProps<{
  node: WorkflowNode | null
  selectedEdge: WorkflowEdge | null
  connectedEdges: WorkflowEdge[]
  workflowEdges: WorkflowEdge[]
  nodes: WorkflowNode[]
  nodeRunState: WorkflowNodeRunState | null
  nodeRunStates?: Record<string, WorkflowNodeRunState> | null
  multiSelectCount?: number
  readonly?: boolean
  /** 当前画布上的工作流 id：工具节点选「目标工作流」时把自己排除掉，避免直接配成自调用 */
  currentWorkflowId?: string
}>()

const emit = defineEmits<{
  update: [patch: Partial<WorkflowNode>]
  delete: []
  deleteEdge: [edgeId: string]
  selectEdge: [edgeId: string]
  saveTemplate: []
}>()

const { t, te, tm } = useI18n({ useScope: 'global' })

const { isWindows } = usePlatformCapabilities()

const meta = computed(() => (props.node ? getNodeTypeMeta(props.node.type) : null))
const canDelete = computed(() => props.node && props.node.type !== 'start' && props.node.type !== 'end')
const canEditData = computed(() => props.node && !['start', 'end'].includes(props.node.type))

/**
 * 工具节点「参数」输入框的标题。
 * run_javascript 里这里填的是一段 JS 代码（编辑器语言也是 javascript），
 * 继续叫「工具参数 (JSON)」会让人以为要写 JSON 对象，所以改用「工具参数 (CODE)」。
 */
function toolArgumentsLabelKey(node: WorkflowNode) {
  return node.data.toolName === 'run_javascript'
    ? 'workflow.fields.code'
    : 'workflow.fields.toolArguments'
}

function textFor(key: string) {
  if (!te(key)) return key
  const rawMessage = tm(key)
  return typeof rawMessage === 'string' ? rawMessage : t(key)
}

function nodeLabel(nodeId: string) {
  const node = props.nodes.find((item) => item.id === nodeId)
  if (!node) return nodeId.slice(0, 8)
  return node.label
}

function edgeLabel(edge: WorkflowEdge) {
  const handle = edge.sourceHandle
    ? ` (${formatSourceHandle(edge.sourceHandle)})`
    : ''
  return `${nodeLabel(edge.source)} → ${nodeLabel(edge.target)}${handle}`
}

function formatSourceHandle(handle: string) {
  const branchMatch = /^branch-(\d+)$/.exec(handle)
  if (branchMatch) {
    const key = `workflow.portHandles.${handle}`
    if (te(key)) return t(key)
    return t('workflow.portHandles.branchN', { n: branchMatch[1] })
  }
  const key = `workflow.portHandles.${handle}`
  return te(key) ? t(key) : handle
}

function updateLabel(value: string) {
  if (!props.node) return
  emit('update', { label: value })
}

function updateData(key: string, value: string) {
  if (!props.node) return
  emit('update', { data: { ...props.node.data, [key]: value } })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parseToolArguments(value: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(value ?? '{}'))
    return isPlainRecord(parsed) ? parsed : {}
  } catch {
    return parseToolArgumentsWithBackslashRepair(value)
  }
}

/**
 * Windows：路径写反斜杠会让整段 JSON 非法（`"cd C:\Users"` 里的 `\U`），
 * 面板上会表现为「参数是空的」。先尝试修一次；macOS 上 `isWindows` 恒为 false，
 * 这里直接返回 `{}`，与改动前完全一致。
 */
function parseToolArgumentsWithBackslashRepair(value: unknown): Record<string, unknown> {
  if (!isWindows.value) return {}
  const repaired = repairBackslashJson(String(value ?? ''))
  if (!repaired) return {}
  try {
    const parsed = JSON.parse(repaired)
    return isPlainRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function readLegacyMcpToolConfig(node: WorkflowNode | null) {
  if (!node || node.type !== 'tool') return null
  const raw = String(node.data.arguments ?? '').trim()
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!isPlainRecord(parsed)) return null
    if (!('server' in parsed) && !('tool' in parsed)) return null
    const legacyArguments = isPlainRecord(parsed.arguments) ? parsed.arguments : {}
    return {
      server: String(parsed.server ?? '').trim(),
      tool: String(parsed.tool ?? '').trim(),
      argumentsJson: JSON.stringify(legacyArguments, null, 2),
    }
  } catch {
    return null
  }
}

function getNodeMcpServer(node: WorkflowNode | null) {
  if (!node || node.type !== 'tool') return ''
  const fromData = String(node.data.mcpServer ?? '').trim()
  if (fromData) return fromData
  return readLegacyMcpToolConfig(node)?.server ?? ''
}

function getNodeMcpTool(node: WorkflowNode | null) {
  if (!node || node.type !== 'tool') return ''
  const fromData = String(node.data.mcpTool ?? '').trim()
  if (fromData) return fromData
  return readLegacyMcpToolConfig(node)?.tool ?? ''
}

function getNodeMcpArgumentsJson(node: WorkflowNode | null) {
  if (!node || node.type !== 'tool') return '{}'
  const raw = String(node.data.arguments ?? '').trim()
  if (!raw) return '{}'
  if (getNodeMcpConfigMode(node) === 'json') return raw
  const legacy = readLegacyMcpToolConfig(node)
  return legacy?.argumentsJson ?? raw
}

function getNodeMcpConfigMode(node: WorkflowNode | null): 'select' | 'json' {
  if (!node || node.type !== 'tool') return 'select'
  return node.data.mcpConfigMode === 'json' ? 'json' : 'select'
}

function formatJsonObject(value: unknown) {
  return JSON.stringify(isPlainRecord(value) ? value : {}, null, 2)
}

/* ---------------------------------------------- 工具节点：调用另一条工作流 */

const subWorkflows = ref<WorkflowMeta[]>([])
const subWorkflowsLoading = ref(false)
const subWorkflowsError = ref('')

/** 目标工作流下拉的可选项：排除自己（直接配成自调用没有意义，环保护也会拦下） */
const subWorkflowOptions = computed(() =>
  subWorkflows.value.filter((item) => item.id !== props.currentWorkflowId),
)

function readSubWorkflowArguments(node: WorkflowNode | null): Record<string, unknown> {
  if (!node || node.type !== 'tool') return {}
  const raw = String(node.data.arguments ?? '').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return isPlainRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 当前节点配置的目标工作流（名字或 id，原样回填到下拉里） */
const subWorkflowQuery = computed(() => {
  const args = readSubWorkflowArguments(props.node)
  return String(args.workflow ?? args.workflowId ?? args.name ?? args.id ?? '').trim()
})

async function refreshSubWorkflows() {
  if (!isIpcAvailable()) return
  subWorkflowsLoading.value = true
  subWorkflowsError.value = ''
  try {
    subWorkflows.value = await bridge.workflow.list()
  } catch (e) {
    subWorkflowsError.value = e instanceof Error ? e.message : String(e)
  } finally {
    subWorkflowsLoading.value = false
  }
}

/**
 * 选目标工作流。
 *
 * 只替换 `workflow` 字段，`input` 等其他字段原样保留 —— 用户可能已经写好了入参映射，
 * 换个目标工作流不该把那些模板一起清掉。
 */
function onSubWorkflowSelect(value: string) {
  if (!props.node || props.node.type !== 'tool') return
  const current = String(props.node.data.arguments ?? '').trim()
  let args: Record<string, unknown> = {}
  try {
    const parsed = current ? JSON.parse(current) : {}
    args = isPlainRecord(parsed) ? { ...parsed } : {}
  } catch {
    args = {}
  }
  args.workflow = value
  if (!isPlainRecord(args.input)) args.input = {}
  emit('update', {
    data: {
      ...props.node.data,
      arguments: JSON.stringify(args, null, 2),
    },
  })
}

function buildFullMcpConfigJson(node: WorkflowNode | null, argumentsJson?: string) {
  if (!node || node.type !== 'tool') {
    return JSON.stringify({ server: '', tool: '', arguments: {} }, null, 2)
  }
  const sourceArgs = argumentsJson ?? getNodeMcpArgumentsJson(node)
  let parsedArgs: unknown = {}
  try {
    parsedArgs = JSON.parse(sourceArgs || '{}')
  } catch {
    parsedArgs = {}
  }
  if (isPlainRecord(parsedArgs) && ('server' in parsedArgs || 'tool' in parsedArgs)) {
    return JSON.stringify(parsedArgs, null, 2)
  }
  return JSON.stringify({
    server: getNodeMcpServer(node),
    tool: getNodeMcpTool(node),
    arguments: isPlainRecord(parsedArgs) ? parsedArgs : {},
  }, null, 2)
}

const mcpServers = ref<McpServerSummary[]>([])
const mcpLoading = ref(false)
const mcpError = ref('')

const enabledMcpServers = computed(() =>
  mcpServers.value.filter((server) => !server.disabled && server.status !== 'disabled'),
)

const selectedMcpServerName = computed(() => getNodeMcpServer(props.node))
const selectedMcpToolName = computed(() => getNodeMcpTool(props.node))
const selectedMcpServer = computed(() => {
  const serverName = selectedMcpServerName.value
  if (!serverName) return null
  return mcpServers.value.find((server) => server.id === serverName || server.name === serverName) ?? null
})
const selectedMcpServerTools = computed(() => selectedMcpServer.value?.tools ?? [])

function getDefaultMcpServer() {
  return enabledMcpServers.value.find((server) => server.tools.length) ?? enabledMcpServers.value[0] ?? mcpServers.value[0] ?? null
}

function getDefaultMcpTool(server: McpServerSummary | null) {
  return server?.tools[0]?.name ?? ''
}

async function refreshMcpServers() {
  if (!isIpcAvailable()) return
  mcpLoading.value = true
  mcpError.value = ''
  try {
    mcpServers.value = await bridge.agent.listMcpServers()
    syncMcpSelectionFromCatalog()
  } catch (e) {
    mcpError.value = e instanceof Error ? e.message : String(e)
  } finally {
    mcpLoading.value = false
  }
}

function normalizeMcpSelectionForNode(node: WorkflowNode) {
  const currentServerName = getNodeMcpServer(node)
  const currentServer = mcpServers.value.find((server) => server.id === currentServerName || server.name === currentServerName)
  const server = currentServer ?? getDefaultMcpServer()
  const serverName = server?.name ?? currentServerName
  const currentToolName = getNodeMcpTool(node)
  const hasCurrentTool = server?.tools.some((tool) => tool.name === currentToolName)
  const toolName = hasCurrentTool ? currentToolName : (getDefaultMcpTool(server) || currentToolName)
  return { serverName, toolName }
}

function updateMcpToolData(patch: { server?: string; tool?: string; argumentsJson?: string; mode?: 'select' | 'json' }) {
  if (!props.node || props.node.type !== 'tool') return
  const server = patch.server ?? getNodeMcpServer(props.node)
  const tool = patch.tool ?? getNodeMcpTool(props.node)
  const argumentsJson = patch.argumentsJson ?? getNodeMcpArgumentsJson(props.node)
  const mode = patch.mode ?? getNodeMcpConfigMode(props.node)
  emit('update', {
    data: {
      ...props.node.data,
      mcpConfigMode: mode,
      mcpServer: server,
      mcpTool: tool,
      arguments: argumentsJson,
    },
  })
}

function updateMcpConfigMode(mode: 'select' | 'json') {
  if (!props.node || props.node.type !== 'tool') return
  if (mode === getNodeMcpConfigMode(props.node)) return
  if (mode === 'json') {
    updateMcpToolData({
      mode,
      argumentsJson: buildFullMcpConfigJson(props.node),
    })
    return
  }

  const legacy = readLegacyMcpToolConfig(props.node)
  if (legacy) {
    updateMcpToolData({
      mode,
      server: legacy.server,
      tool: legacy.tool,
      argumentsJson: legacy.argumentsJson,
    })
    return
  }

  updateMcpToolData({
    mode,
    argumentsJson: formatJsonObject(parseToolArguments(props.node.data.arguments)),
  })
}

function onMcpFullConfigUpdate(argumentsJson: string) {
  updateMcpToolData({ argumentsJson })
}

function syncMcpSelectionFromCatalog() {
  if (!props.node || props.node.type !== 'tool' || props.node.data.toolName !== 'mcp_call_tool') return
  if (getNodeMcpConfigMode(props.node) === 'json') return
  const { serverName, toolName } = normalizeMcpSelectionForNode(props.node)
  const currentServer = getNodeMcpServer(props.node)
  const currentTool = getNodeMcpTool(props.node)
  const legacy = readLegacyMcpToolConfig(props.node)
  if (serverName !== currentServer || toolName !== currentTool || legacy) {
    updateMcpToolData({
      server: serverName,
      tool: toolName,
      argumentsJson: legacy?.argumentsJson,
    })
  }
}

function onMcpServerSelect(serverName: string) {
  const server = mcpServers.value.find((item) => item.name === serverName || item.id === serverName) ?? null
  updateMcpToolData({
    server: server?.name ?? serverName,
    tool: getDefaultMcpTool(server),
  })
}

function onMcpToolSelect(toolName: string) {
  updateMcpToolData({ tool: toolName })
}

function onMcpArgumentsUpdate(argumentsJson: string) {
  updateMcpToolData({ argumentsJson })
}

function onMcpUsageExampleApply(argumentsJson: string) {
  if (!props.node || props.node.type !== 'tool') return
  if (getNodeMcpConfigMode(props.node) === 'json') {
    updateMcpToolData({ argumentsJson: buildFullMcpConfigJson(props.node, argumentsJson) })
    return
  }
  onMcpArgumentsUpdate(argumentsJson)
}

const openTerminalAutoClose = computed(() => {
  if (!props.node || props.node.type !== 'tool') return false
  return parseToolArguments(props.node.data.arguments).autoClose === true
})

const openTerminalWaitForClose = computed(() => {
  if (!props.node || props.node.type !== 'tool') return true
  const args = parseToolArguments(props.node.data.arguments)
  return args.waitForClose !== false
})

function updateOpenTerminalAutoClose(value: boolean) {
  if (!props.node || props.node.type !== 'tool') return
  const args = parseToolArguments(props.node.data.arguments)
  if (value) {
    args.autoClose = true
    if (args.waitForClose === undefined) args.waitForClose = true
  } else {
    delete args.autoClose
    delete args.waitForClose
  }
  emit('update', {
    data: {
      ...props.node.data,
      arguments: JSON.stringify(args, null, 2),
    },
  })
}

function updateOpenTerminalWaitForClose(value: boolean) {
  if (!props.node || props.node.type !== 'tool') return
  const args = parseToolArguments(props.node.data.arguments)
  args.autoClose = true
  args.waitForClose = value
  emit('update', {
    data: {
      ...props.node.data,
      arguments: JSON.stringify(args, null, 2),
    },
  })
}

function updateEndOutputParams(params: WorkflowEndOutputParam[]) {
  if (!props.node) return
  emit('update', { data: { ...props.node.data, outputParams: params } })
}

function onToolSelect(name: string) {
  if (!props.node) return
  if (name === 'mcp_call_tool') {
    const server = getDefaultMcpServer()
    const serverName = server?.name ?? ''
    const toolName = getDefaultMcpTool(server)
    emit('update', {
      data: {
        ...props.node.data,
        toolName: name,
        mcpConfigMode: 'select',
        mcpServer: serverName,
        mcpTool: toolName,
        arguments: '{}',
      },
    })
    if (!mcpServers.value.length) void refreshMcpServers()
    return
  }

  const defaultArgs = name === 'run_javascript'
    ? 'console.log("Hello from JavaScript")'
    : name === 'open_terminal'
      ? JSON.stringify({ command: 'pwd' }, null, 2)
      : name === 'run_workflow'
        // 目标工作流由下面的「工作流」下拉选择，落到 arguments.workflow
        ? JSON.stringify({ workflow: '', input: {} }, null, 2)
        : ''
  emit('update', {
    data: {
      ...props.node.data,
      toolName: name,
      arguments: defaultArgs,
    },
  })
}

function applySetVariable(payload: { vars: WorkflowVariableBinding[] }) {
  if (!props.node) return
  const data = { ...props.node.data }
  writeVariableBindings(data, mergeVariableBindings(parseVariableBindings(data), payload.vars))
  emit('update', { data })
}

/** 当前节点的变量行（编辑态，保留空行） */
const variableBindings = computed(() =>
  props.node?.type === 'set_variable' ? parseVariableBindings(props.node.data ?? {}) : [],
)

function updateVariableBindings(rows: WorkflowVariableBinding[]) {
  if (!props.node) return
  const data = { ...props.node.data }
  writeVariableBindings(data, rows)
  emit('update', { data })
}

function updateVariableKey(index: number, key: string) {
  updateVariableBindings(
    variableBindings.value.map((row, i) => (i === index ? { ...row, key } : row)),
  )
}

function updateVariableValue(index: number, valueExpr: string) {
  updateVariableBindings(
    variableBindings.value.map((row, i) => (i === index ? { ...row, valueExpr } : row)),
  )
}

function addVariableBinding() {
  updateVariableBindings([...variableBindings.value, { key: '', valueExpr: '' }])
}

function removeVariableBinding(index: number) {
  const next = variableBindings.value.filter((_, i) => i !== index)
  // 至少留一行空壳，避免面板变成一个没有输入框的空区块
  updateVariableBindings(next.length ? next : [{ key: '', valueExpr: '' }])
}

function updateParallelBranchCount(value: number) {
  if (!props.node) return
  const branchCount = normalizeParallelBranchCount(value)
  emit('update', {
    data: {
      ...props.node.data,
      branchCount,
    },
  })
}

function getParallelBranchCount(value: unknown) {
  return normalizeParallelBranchCount(value)
}

function runStatusClass(status: string) {
  return {
    completed: status === 'completed',
    failed: status === 'failed',
    running: status === 'running',
  }
}

const startRunInputDisplay = computed(() => {
  if (!props.node || props.node.type !== 'start' || !props.nodeRunState) return null
  return getStartWorkflowInputDisplay(props.nodeRunState, {
    runningHint: t('workflow.nodeRunningHint'),
    emptyHint: t('workflow.startRunInputEmpty'),
  })
})

const showStartRunInputSection = computed(() =>
  props.node?.type === 'start' && Boolean(props.nodeRunState),
)

const runInputContext = computed(() => ({
  nodes: props.nodes,
  edges: props.connectedEdges,
  nodeRunStates: props.nodeRunStates,
}))

const runInputDisplay = computed(() => {
  if (!props.node || !props.nodeRunState) return null
  if (props.node.type === 'start') return null
  return getWorkflowRunInputDisplay(props.node, props.nodeRunState, {
    runningHint: t('workflow.nodeRunningHint'),
    emptyHint: t('workflow.runInputEmpty'),
  }, runInputContext.value)
})

const showRunInputSection = computed(() => {
  if (!props.node || props.node.type === 'start') return false
  return Boolean(props.nodeRunState)
})

const agentPromptTouched = ref(false)
const toolArgumentsTouched = ref(false)
const conditionExpressionTouched = ref(false)

function validatePrimaryField() {
  if (props.readonly || !props.node) return
  switch (props.node.type) {
    case 'agent':
      agentPromptTouched.value = true
      break
    case 'tool':
      toolArgumentsTouched.value = true
      break
    case 'condition':
      conditionExpressionTouched.value = true
      break
  }
}

defineExpose({ validatePrimaryField })

watch(
  () => props.node?.id,
  (id) => {
    agentPromptTouched.value = false
    toolArgumentsTouched.value = false
    conditionExpressionTouched.value = false
    if (!id || !props.node) return
    if (!['agent', 'tool', 'condition'].includes(props.node.type)) return
    void nextTick(() => validatePrimaryField())
    if (props.node.type === 'tool' && props.node.data.toolName === 'mcp_call_tool' && !mcpServers.value.length) {
      void refreshMcpServers()
    }
  },
)

watch(
  () => props.node?.type === 'tool' ? props.node.data.toolName : null,
  (toolName) => {
    if (toolName === 'mcp_call_tool') void refreshMcpServers()
  },
)

onMounted(() => {
  if (props.node?.type === 'tool' && props.node.data.toolName === 'mcp_call_tool') {
    void refreshMcpServers()
  }
  if (props.node?.type === 'tool' && props.node.data.toolName === 'run_workflow') {
    void refreshSubWorkflows()
  }
})

watch(
  () => (props.node?.type === 'tool' ? props.node.data.toolName : null),
  (toolName) => {
    // 目标工作流下拉每次切到 run_workflow 都重新读一遍：用户刚新建的工作流应该马上能选到。
    if (toolName === 'run_workflow' && !subWorkflows.value.length) void refreshSubWorkflows()
  },
)

function isFieldEmpty(value: unknown) {
  return !String(value ?? '').trim()
}

const agentPromptInvalid = computed(() => {
  if (!props.node || props.node.type !== 'agent' || props.readonly) return false
  return agentPromptTouched.value && isFieldEmpty(props.node.data.prompt)
})

const toolArgumentsInvalid = computed(() => {
  if (!props.node || props.node.type !== 'tool' || props.readonly) return false
  return toolArgumentsTouched.value && isFieldEmpty(props.node.data.arguments)
})

const conditionExpressionInvalid = computed(() => {
  if (!props.node || props.node.type !== 'condition' || props.readonly) return false
  return conditionExpressionTouched.value && isFieldEmpty(props.node.data.expression)
})

function onAgentPromptBlur() {
  if (props.readonly) return
  agentPromptTouched.value = true
}

function onToolArgumentsBlur() {
  if (props.readonly) return
  toolArgumentsTouched.value = true
}

function onConditionExpressionBlur() {
  if (props.readonly) return
  conditionExpressionTouched.value = true
}

</script>

<template>
  <aside class="workflow-inspector">
    <h3>{{ t('workflow.inspector') }}</h3>

    <div v-if="multiSelectCount && multiSelectCount > 1" class="workflow-inspector-empty">
      {{ t('workflow.multiSelectHint', { count: multiSelectCount }) }}
    </div>

    <div v-else-if="!node && !selectedEdge" class="workflow-inspector-empty">
      {{ t('workflow.inspectorEmpty') }}
    </div>

    <section v-if="selectedEdge" class="workflow-edge-section">
      <p class="workflow-inspector-type">{{ t('workflow.edgeSelected') }}</p>
      <p class="workflow-edge-label">{{ edgeLabel(selectedEdge) }}</p>
      <button v-if="!props.readonly" type="button" class="danger-btn" @click="emit('deleteEdge', selectedEdge.id)">
        {{ t('workflow.deleteEdge') }}
      </button>
    </section>

    <template v-if="node">
      <p class="workflow-inspector-type">{{ meta ? t(meta.labelKey) : node.type }}</p>

      <label class="field">
        <span>{{ t('workflow.nodeLabel') }}</span>
        <input
          :value="node.label"
          type="text"
          :disabled="props.readonly"
          @input="updateLabel(($event.target as HTMLInputElement).value)"
        />
      </label>

      <template v-if="node.type === 'start'">
        <div class="field">
          <span>{{ t('workflow.fields.runInput') }}</span>
          <WorkflowParameterEditor
            :value="String(node.data.input ?? '{}')"
            language="json"
            :readonly="props.readonly"
            :height="150"
            @update:value="updateData('input', $event)"
          />
        </div>
        <p class="workflow-field-hint">{{ textFor('workflow.fields.runInputHint') }}</p>
        <WorkflowNodeUsageGuide
          node-type="start"
          :readonly="props.readonly"
          @apply-input="updateData('input', $event)"
        />
      </template>

      <WorkflowEndOutputParams
        v-if="node.type === 'end'"
        :node="node"
        :nodes="nodes"
        :edges="workflowEdges"
        :node-run-states="nodeRunStates"
        :readonly="props.readonly"
        @update="updateEndOutputParams"
      />

      <template v-if="canEditData">
        <div v-if="node.type === 'agent'" class="field">
          <span class="field-label">
            <span class="field-required" aria-hidden="true">*</span>
            {{ t('workflow.fields.prompt') }}
          </span>
          <WorkflowParameterEditor
            :value="String(node.data.prompt ?? '')"
            language="plaintext"
            :readonly="props.readonly"
            :invalid="agentPromptInvalid"
            :placeholder="t('workflow.fields.usageGuidePlaceholder')"
            :height="142"
            @update:value="updateData('prompt', $event)"
            @blur="onAgentPromptBlur"
          />
        </div>

        <WorkflowNodeUsageGuide
          v-if="node.type === 'agent'"
          node-type="agent"
          :readonly="props.readonly"
          @apply-prompt="updateData('prompt', $event)"
        />

        <div v-if="node.type === 'condition'" class="field">
          <span class="field-label">
            <span class="field-required" aria-hidden="true">*</span>
            {{ t('workflow.fields.expression') }}
          </span>
          <WorkflowParameterEditor
            :value="String(node.data.expression ?? '')"
            language="plaintext"
            :readonly="props.readonly"
            :invalid="conditionExpressionInvalid"
            :placeholder="t('workflow.fields.usageGuidePlaceholder')"
            :height="54"
            @update:value="updateData('expression', $event)"
            @blur="onConditionExpressionBlur"
          />
        </div>

        <WorkflowNodeUsageGuide
          v-if="node.type === 'condition'"
          node-type="condition"
          :readonly="props.readonly"
          @apply-expression="updateData('expression', $event)"
        />

        <template v-if="node.type === 'tool'">
          <div class="field">
            <span>{{ t('workflow.fields.toolName') }}</span>
            <WorkflowToolPicker
              :value="String(node.data.toolName ?? 'run_command')"
              :readonly="props.readonly"
              :mcp-doc-url="getNodeMcpConfigMode(node) === 'select' ? selectedMcpServer?.docUrl : ''"
              @select="onToolSelect"
            />
          </div>
          <template v-if="node.data.toolName === 'mcp_call_tool'">
            <div class="field">
              <span>{{ t('workflow.fields.mcpConfigMode') }}</span>
              <div class="mcp-mode-toggle" role="group" :aria-label="t('workflow.fields.mcpConfigMode')">
                <button
                  type="button"
                  :class="{ active: getNodeMcpConfigMode(node) === 'select' }"
                  :disabled="props.readonly"
                  @click="updateMcpConfigMode('select')"
                >
                  {{ t('workflow.fields.mcpConfigModeSelect') }}
                </button>
                <button
                  type="button"
                  :class="{ active: getNodeMcpConfigMode(node) === 'json' }"
                  :disabled="props.readonly"
                  @click="updateMcpConfigMode('json')"
                >
                  {{ t('workflow.fields.mcpConfigModeJson') }}
                </button>
              </div>
            </div>

            <template v-if="getNodeMcpConfigMode(node) === 'select'">
              <div class="field">
                <span>{{ t('workflow.fields.mcpServer') }}</span>
                <div class="mcp-select-row">
                  <select
                    class="mcp-select mcp-select--server"
                    :value="selectedMcpServerName"
                    :disabled="props.readonly || mcpLoading || !mcpServers.length"
                    @change="onMcpServerSelect(($event.target as HTMLSelectElement).value)"
                  >
                    <option value="" disabled>{{ t('workflow.fields.mcpServerPlaceholder') }}</option>
                    <option v-for="server in mcpServers" :key="server.id" :value="server.name">
                      {{ server.name }} · {{ server.status }} · {{ server.toolCount }} tools
                    </option>
                  </select>
                  <button type="button" :disabled="props.readonly || mcpLoading" @click="refreshMcpServers">
                    {{ mcpLoading ? t('common.loading') : t('workflow.fields.mcpRefresh') }}
                  </button>
                </div>
                <small v-if="mcpError" class="field-error-text">{{ mcpError }}</small>
                <small v-else-if="!mcpLoading && !mcpServers.length">{{ t('workflow.fields.mcpNoServers') }}</small>
              </div>

              <div class="field">
                <span>{{ t('workflow.fields.mcpTool') }}</span>
                <select
                  class="mcp-select mcp-select--tool"
                  :value="selectedMcpToolName"
                  :disabled="props.readonly || !selectedMcpServerTools.length"
                  @change="onMcpToolSelect(($event.target as HTMLSelectElement).value)"
                >
                  <option value="" disabled>{{ t('workflow.fields.mcpToolPlaceholder') }}</option>
                  <option v-for="tool in selectedMcpServerTools" :key="tool.name" :value="tool.name">
                    {{ tool.name }}
                  </option>
                </select>
                <small v-if="selectedMcpServer && !selectedMcpServerTools.length">{{ t('workflow.fields.mcpNoTools') }}</small>
              </div>

              <div class="field">
                <span class="field-label">
                  <span class="field-required" aria-hidden="true">*</span>
                  {{ t('workflow.fields.toolArguments') }}
                </span>
                <WorkflowParameterEditor
                  :value="getNodeMcpArgumentsJson(node)"
                  language="json"
                  :readonly="props.readonly"
                  :invalid="toolArgumentsInvalid"
                  :placeholder="t('workflow.fields.usageGuidePlaceholder')"
                  :height="150"
                  @update:value="onMcpArgumentsUpdate"
                  @blur="onToolArgumentsBlur"
                />
              </div>
            </template>

            <div v-else class="field">
              <span class="field-label">
                <span class="field-required" aria-hidden="true">*</span>
                {{ t('workflow.fields.toolArguments') }}
              </span>
              <WorkflowParameterEditor
                :value="String(node.data.arguments ?? buildFullMcpConfigJson(node))"
                language="json"
                :readonly="props.readonly"
                :invalid="toolArgumentsInvalid"
                :placeholder="t('workflow.fields.usageGuidePlaceholder')"
                :height="190"
                @update:value="onMcpFullConfigUpdate"
                @blur="onToolArgumentsBlur"
              />
              <small>{{ t('workflow.fields.mcpJsonModeHint') }}</small>
            </div>
          </template>

          <div v-else class="field">
            <span class="field-label">
              <span class="field-required" aria-hidden="true">*</span>
              {{ t(toolArgumentsLabelKey(node)) }}
            </span>
            <WorkflowParameterEditor
              :value="String(node.data.arguments ?? '')"
              :language="node.data.toolName === 'run_javascript' ? 'javascript' : 'json'"
              :readonly="props.readonly"
              :invalid="toolArgumentsInvalid"
              :placeholder="t('workflow.fields.usageGuidePlaceholder')"
              :height="150"
              @update:value="updateData('arguments', $event)"
              @blur="onToolArgumentsBlur"
            />
          </div>

          <!--
            工具节点调用另一条工作流：下拉直接选目标（写成 arguments.workflow）。
            等同于手写 {"workflow": "xxx"}，只是少记名字；下面的 JSON 编辑器仍可继续
            加入参映射与其他字段。
          -->
          <div v-if="node.data.toolName === 'run_workflow'" class="field">
            <span>{{ t('workflow.fields.subWorkflow') }}</span>
            <div class="mcp-select-row">
              <select
                class="mcp-select mcp-select--server"
                :value="subWorkflowQuery"
                :disabled="props.readonly || subWorkflowsLoading || !subWorkflowOptions.length"
                @change="onSubWorkflowSelect(($event.target as HTMLSelectElement).value)"
              >
                <option value="" disabled>{{ t('workflow.fields.subWorkflowPlaceholder') }}</option>
                <option v-for="item in subWorkflowOptions" :key="item.id" :value="item.name">
                  {{ item.name }} · v{{ item.version }}
                </option>
                <!-- 目标工作流已被改名/删除时，保留原值，避免静默清空用户的配置 -->
                <option
                  v-if="subWorkflowQuery && !subWorkflowOptions.some((item) => item.name === subWorkflowQuery)"
                  :value="subWorkflowQuery"
                >
                  {{ subWorkflowQuery }}
                </option>
              </select>
              <button type="button" :disabled="props.readonly || subWorkflowsLoading" @click="refreshSubWorkflows">
                {{ subWorkflowsLoading ? t('common.loading') : t('workflow.fields.mcpRefresh') }}
              </button>
            </div>
            <small v-if="subWorkflowsError" class="field-error-text">{{ subWorkflowsError }}</small>
            <small v-else-if="!subWorkflowsLoading && !subWorkflowOptions.length">
              {{ t('workflow.fields.subWorkflowEmpty') }}
            </small>
            <small v-else>{{ t('workflow.fields.subWorkflowHint') }}</small>
          </div>
          <label v-if="node.data.toolName === 'open_terminal'" class="field checkbox-field">
            <input
              type="checkbox"
              :checked="openTerminalAutoClose"
              :disabled="props.readonly"
              @change="updateOpenTerminalAutoClose(($event.target as HTMLInputElement).checked)"
            />
            <span>{{ t('workflow.fields.openTerminalAutoClose') }}</span>
          </label>
          <label
            v-if="node.data.toolName === 'open_terminal' && openTerminalAutoClose"
            class="field checkbox-field nested-checkbox-field"
          >
            <input
              type="checkbox"
              :checked="openTerminalWaitForClose"
              :disabled="props.readonly"
              @change="updateOpenTerminalWaitForClose(($event.target as HTMLInputElement).checked)"
            />
            <span>{{ t('workflow.fields.openTerminalWaitForClose') }}</span>
          </label>
          <WorkflowNodeUsageGuide
            node-type="tool"
            :tool-name="String(node.data.toolName ?? 'run_command')"
            :readonly="props.readonly"
            @apply-arguments="node.data.toolName === 'mcp_call_tool' ? onMcpUsageExampleApply($event) : updateData('arguments', $event)"
          />
        </template>

        <div v-if="node.type === 'set_variable'" class="field variables-field">
          <div class="variables-head">
            <span>{{ t('workflow.fields.variables') }}</span>
            <button
              v-if="!props.readonly"
              type="button"
              class="variables-add-btn"
              :title="t('workflow.fields.variableAdd')"
              @click="addVariableBinding"
            >
              <span aria-hidden="true">+</span>
              {{ t('workflow.fields.variableAdd') }}
            </button>
          </div>

          <div
            v-for="(row, index) in variableBindings"
            :key="index"
            class="variable-row"
          >
            <div class="variable-row-head">
              <input
                class="variable-row-key"
                :value="row.key"
                type="text"
                :disabled="props.readonly"
                :placeholder="t('workflow.fields.variableKeyPlaceholder')"
                @input="updateVariableKey(index, ($event.target as HTMLInputElement).value)"
              />
              <button
                v-if="!props.readonly"
                type="button"
                class="variable-row-remove"
                :title="t('workflow.fields.variableRemove')"
                :disabled="variableBindings.length <= 1"
                @click="removeVariableBinding(index)"
              >
                ×
              </button>
            </div>
            <WorkflowParameterEditor
              :value="row.valueExpr"
              language="plaintext"
              :readonly="props.readonly"
              :placeholder="t('workflow.fields.usageGuidePlaceholder')"
              :height="96"
              @update:value="updateVariableValue(index, $event)"
            />
          </div>

          <small>{{ textFor('workflow.fields.variablesHint') }}</small>
          <small>{{ textFor('workflow.fields.valueExprHint') }}</small>
        </div>

        <WorkflowNodeUsageGuide
          v-if="node.type === 'set_variable'"
          node-type="set_variable"
          :readonly="props.readonly"
          @apply-set-variable="applySetVariable($event)"
        />

        <div v-if="node.type === 'push'" class="field">
          <span class="field-label">
            <span class="field-required" aria-hidden="true">*</span>
            {{ t('workflow.fields.pushContent') }}
          </span>
          <WorkflowParameterEditor
            :value="String(node.data.content ?? '')"
            language="plaintext"
            :readonly="props.readonly"
            :placeholder="textFor('workflow.fields.pushContentPlaceholder')"
            :height="100"
            @update:value="updateData('content', $event)"
          />
        </div>

        <WorkflowNodeUsageGuide
          v-if="node.type === 'push'"
          node-type="push"
          :readonly="props.readonly"
          @apply-content="updateData('content', $event)"
        />

        <div v-if="node.type === 'parallel'" class="field">
          <span>{{ t('workflow.fields.branchCount') }}</span>
          <div
            class="branch-count-stepper"
            :class="{ readonly: props.readonly }"
            role="group"
            :aria-label="t('workflow.fields.branchCount')"
          >
            <span class="branch-count-value">{{ getParallelBranchCount(node.data.branchCount) }}</span>
            <span class="branch-count-controls">
              <button
                type="button"
                class="branch-count-button"
                :disabled="props.readonly || getParallelBranchCount(node.data.branchCount) >= 8"
                aria-label="Increase branch count"
                @click="updateParallelBranchCount(getParallelBranchCount(node.data.branchCount) + 1)"
              >
                <svg class="branch-count-icon" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                  <path d="M3 7.25 6 4.25l3 3" />
                </svg>
              </button>
              <button
                type="button"
                class="branch-count-button"
                :disabled="props.readonly || getParallelBranchCount(node.data.branchCount) <= 2"
                aria-label="Decrease branch count"
                @click="updateParallelBranchCount(getParallelBranchCount(node.data.branchCount) - 1)"
              >
                <svg class="branch-count-icon" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                  <path d="M3 4.75 6 7.75l3-3" />
                </svg>
              </button>
            </span>
          </div>
          <small>{{ t('workflow.fields.branchCountHint') }}</small>
        </div>

        <WorkflowNodeUsageGuide
          v-if="node.type === 'parallel'"
          node-type="parallel"
          :readonly="props.readonly"
        />

        <div v-if="node.type === 'loop'" class="field">
          <span>{{ t('workflow.fields.itemsExpr') }}</span>
          <WorkflowParameterEditor
            :value="String(node.data.itemsExpr ?? '')"
            language="plaintext"
            :readonly="props.readonly"
            :placeholder="t('workflow.fields.usageGuidePlaceholder')"
            :height="54"
            @update:value="updateData('itemsExpr', $event)"
          />
        </div>

        <div v-if="node.type === 'loop'" class="field">
          <span>{{ t('workflow.fields.loopItemKey') }}</span>
          <WorkflowParameterEditor
            :value="String(node.data.itemKey ?? 'item')"
            language="plaintext"
            :readonly="props.readonly"
            placeholder="item"
            :height="54"
            @update:value="updateData('itemKey', $event)"
          />
          <small>{{ textFor('workflow.fields.loopItemKeyHint') }}</small>
        </div>

        <WorkflowNodeUsageGuide
          v-if="node.type === 'loop'"
          node-type="loop"
          :readonly="props.readonly"
          @apply-items-expr="updateData('itemsExpr', $event)"
        />
      </template>

      <section
        v-if="showStartRunInputSection"
        class="workflow-run-output workflow-run-input"
        :class="runStatusClass(nodeRunState!.status)"
      >
        <header class="run-output-head">
          <h4>{{ t('workflow.startRunInput') }}</h4>
          <span class="run-output-badge" :class="runStatusClass(nodeRunState!.status)">
            {{ nodeRunState!.status }}
          </span>
        </header>
        <WorkflowRunOutputView
          v-if="startRunInputDisplay && startRunInputDisplay.mode !== 'empty'"
          :node="node"
          :state="nodeRunState!"
          :display="startRunInputDisplay"
          compact
        />
        <p v-else class="run-output-empty">{{ t('workflow.startRunInputEmpty') }}</p>
      </section>

      <section
        v-if="nodeRunState && showRunInputSection"
        class="workflow-run-output workflow-run-input"
        :class="runStatusClass(nodeRunState.status)"
      >
        <header class="run-output-head">
          <h4>{{ t('workflow.runInputTitle') }}</h4>
          <span class="run-output-badge" :class="runStatusClass(nodeRunState.status)">
            {{ nodeRunState.status }}
          </span>
        </header>
        <WorkflowRunOutputView
          v-if="runInputDisplay && runInputDisplay.mode !== 'empty'"
          :node="node"
          :state="nodeRunState"
          :display="runInputDisplay"
          compact
        />
        <p v-else class="run-output-empty">{{ t('workflow.runInputEmpty') }}</p>
      </section>

      <section
        v-if="nodeRunState"
        class="workflow-run-output"
        :class="runStatusClass(nodeRunState.status)"
      >
        <header class="run-output-head">
          <h4>{{ t('workflow.runOutput') }}</h4>
          <span class="run-output-badge" :class="runStatusClass(nodeRunState.status)">
            {{ nodeRunState.status }}
          </span>
        </header>
        <WorkflowRunOutputView
          v-if="nodeRunState.output || nodeRunState.error || nodeRunState.status === 'running'"
          :node="node"
          :state="nodeRunState"
          :running-hint="t('workflow.nodeRunningHint')"
          :empty-hint="t('workflow.runNoOutput')"
          show-raw-data
          compact
        />
        <p v-else class="run-output-empty">{{ t('workflow.runNoOutput') }}</p>
      </section>

      <section v-if="connectedEdges.length" class="workflow-connections">
        <h4>{{ t('workflow.connections') }}</h4>
        <button
          v-for="edge in connectedEdges"
          :key="edge.id"
          type="button"
          class="connection-item"
          :class="{ active: selectedEdge?.id === edge.id }"
          @click="emit('selectEdge', edge.id)"
        >
          <span>{{ edgeLabel(edge) }}</span>
          <span
            v-if="!props.readonly"
            class="connection-delete"
            role="button"
            tabindex="0"
            :title="t('workflow.deleteEdge')"
            @click.stop="emit('deleteEdge', edge.id)"
          >×</span>
        </button>
      </section>

      <div v-if="!props.readonly" class="workflow-inspector-actions">
        <button v-if="canDelete" type="button" class="danger-btn" @click="emit('delete')">
          {{ t('workflow.deleteNode') }}
        </button>
        <button v-if="canEditData" type="button" @click="emit('saveTemplate')">
          {{ t('workflow.saveAsTemplate') }}
        </button>
      </div>
    </template>
  </aside>
</template>

<style scoped>
.workflow-inspector {
  width: 100%;
  flex: 1;
  min-width: 0;
  min-height: 0;
  border-left: none;
  background: var(--surface);
  padding: 0.85rem 0.75rem;
  overflow-y: auto;
  user-select: text;
  -webkit-user-select: text;
}

.workflow-inspector button {
  user-select: none;
}

.workflow-inspector h3 {
  margin: 0 0 0.75rem;
  font-size: var(--text-md);
}

.workflow-inspector-empty {
  font-size: var(--text-sm);
  color: var(--text-faint);
  line-height: 1.5;
}

.workflow-inspector-type {
  margin: 0 0 0.75rem;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.workflow-field-hint {
  margin: -0.35rem 0 0.75rem;
  font-size: var(--text-xs);
  color: var(--text-faint);
  line-height: 1.5;
}

.workflow-edge-section {
  margin-bottom: 1rem;
}

.workflow-edge-label {
  margin: 0 0 0.75rem;
  font-size: var(--text-sm);
  color: var(--text-secondary);
  line-height: 1.45;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-bottom: 0.75rem;
  font-size: var(--text-sm);
  font-weight: 600;
}

.field > span {
  /* font-weight: 600; */
  color: var(--text-secondary);
}

.checkbox-field {
  flex-direction: row;
  align-items: center;
  gap: 0.5rem;
  cursor: pointer;
}

.checkbox-field input {
  width: auto !important;
  margin: 0;
  cursor: pointer;
}

.checkbox-field input:disabled,
.checkbox-field input:disabled + span {
  cursor: not-allowed;
  opacity: 0.68;
}

.nested-checkbox-field {
  margin-top: -0.45rem;
  /* margin-left: 1.65rem; */
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.field-label {
  display: inline-flex;
  align-items: center;
  gap: 0.1rem;
}

.field-required {
  color: var(--danger);
  font-weight: 700;
  line-height: 1;
}

.field input,
.field textarea {
  width: 100%;
  padding: 0.45rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  font: inherit;
  background: var(--bg-deep);
  transition: border-color 0.15s var(--ease-out), box-shadow 0.15s var(--ease-out);
}

.field input.invalid,
.field textarea.invalid {
  border-color: var(--danger);
  box-shadow: 0 0 0 1px rgba(199, 91, 91, 0.28);
}

.field-error-text {
  color: var(--danger) !important;
}

/* ── 设置变量 · 多变量行 ─────────────────────────────────────────────── */
.variables-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.variables-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  padding: 0.16rem 0.45rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-weight: 600;
  line-height: 1.4;
  box-shadow: none;
  cursor: pointer;
  transition: border-color 0.15s var(--ease-out), color 0.15s var(--ease-out), background 0.15s var(--ease-out);
}

.variables-add-btn:hover {
  border-color: rgba(184, 149, 106, 0.55);
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
}

.variable-row {
  padding: 0.45rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
}

.variable-row + .variable-row {
  margin-top: 0.4rem;
}

.variable-row-head {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin-bottom: 0.35rem;
}

.variable-row-key {
  flex: 1;
  min-width: 0;
  padding: 0.35rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  font: inherit;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
  background: var(--bg-deep);
}

.variable-row-key:focus {
  border-color: rgba(184, 149, 106, 0.55);
  outline: none;
  box-shadow: 0 0 0 2px var(--primary-light);
}

.variable-row-remove {
  flex-shrink: 0;
  width: 1.4rem;
  height: 1.4rem;
  padding: 0;
  border-radius: 4px;
  font-size: 15px;
  line-height: 1;
  color: var(--text-faint);
  box-shadow: none;
  cursor: pointer;
}

.variable-row-remove:hover:not(:disabled) {
  color: var(--danger);
  background: var(--danger-light);
}

.variable-row-remove:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.mcp-mode-toggle {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.25rem;
  padding: 0.22rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 10px;
  background: rgba(184, 149, 106, 0.06);
  box-shadow: inset 0 1px 2px rgba(82, 68, 52, 0.04);
}

.mcp-mode-toggle button {
  min-width: 0;
  padding: 0.42rem 0.5rem;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 600;
  box-shadow: none;
  cursor: pointer;
  transition: border-color 0.15s var(--ease-out), background 0.15s var(--ease-out), color 0.15s var(--ease-out), box-shadow 0.15s var(--ease-out);
}

.mcp-mode-toggle button:hover:not(:disabled) {
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.58);
}

.mcp-mode-toggle button.active {
  border-color: rgba(184, 149, 106, 0.32);
  background: var(--surface-raised);
  color: var(--primary-dark);
  box-shadow: var(--shadow-raised-sm);
}

.mcp-mode-toggle button:disabled {
  cursor: not-allowed;
  opacity: 0.62;
}

.mcp-select-row {
  display: flex;
  align-items: stretch;
  gap: 0.45rem;
}

.mcp-select {
  flex: 1;
  min-width: 0;
  height: 2.5rem;
  padding: 0 2rem 0 0.8rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.2;
  box-shadow: var(--shadow-inset-sm);
  cursor: pointer;
  appearance: auto;
}

.mcp-select:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(255, 255, 255, 0.92);
}

.mcp-select:focus,
.mcp-select:focus-visible {
  outline: none;
  border-color: rgba(184, 149, 106, 0.6);
  box-shadow:
    var(--shadow-inset-sm),
    0 0 0 2px var(--primary-ring);
}

.mcp-select:disabled {
  cursor: not-allowed;
  opacity: 0.68;
}

.mcp-select option {
  color: var(--text);
  background: var(--surface);
  font-size: var(--text-sm);
  line-height: 1.35;
}

.mcp-select--server {
  min-width: 0;
}

.mcp-select--tool {
  min-width: 0;
}

.mcp-select-row button {
  flex-shrink: 0;
  padding: 0.45rem 0.6rem;
  font-size: var(--text-xs);
  box-shadow: none;
  white-space: nowrap;
}

.field input.invalid:focus-visible,
.field textarea.invalid:focus-visible {
  outline: 2px solid rgba(199, 91, 91, 0.45);
  outline-offset: 1px;
}

.branch-count-stepper {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 1.8rem;
  align-items: stretch;
  width: 100%;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-deep);
  box-shadow: inset 0 1px 2px rgba(82, 68, 52, 0.04);
  transition: border-color 0.15s var(--ease-out), box-shadow 0.15s var(--ease-out), background 0.15s var(--ease-out);
}

.branch-count-stepper:focus-within {
  border-color: rgba(184, 149, 106, 0.55);
  box-shadow: 0 0 0 2px var(--primary-light), inset 0 1px 2px rgba(82, 68, 52, 0.04);
}

.branch-count-stepper.readonly {
  opacity: 0.72;
}

.branch-count-value {
  display: flex;
  align-items: center;
  min-width: 0;
  padding: 0.62rem 0.72rem;
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.4;
  user-select: none;
}

.branch-count-controls {
  display: grid;
  grid-template-rows: 1fr 1fr;
  border-left: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.38);
}

.branch-count-button {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  color: var(--text-muted);
  line-height: 1;
  background: transparent;
  cursor: pointer;
  transition: color 0.15s var(--ease-out), background 0.15s var(--ease-out);
}

.branch-count-button + .branch-count-button {
  border-top: 1px solid var(--border);
}

.branch-count-button:hover:not(:disabled),
.branch-count-button:focus-visible:not(:disabled) {
  color: var(--primary-dark);
  background: var(--primary-light);
  outline: none;
}

.branch-count-button:disabled {
  color: var(--text-faint);
  cursor: not-allowed;
  opacity: 0.58;
}

.branch-count-icon {
  width: 12px;
  height: 12px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.field select {
  width: 100%;
  padding: 0.45rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  font: inherit;
  background: var(--bg-deep);
}

.workflow-run-input {
  margin-bottom: 0.75rem;
}

.workflow-run-output {
  margin: 1rem 0 1.15rem;
  padding: 0.7rem 0.75rem 0.75rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  border-left-width: 3px;
  border-left-color: var(--primary);
  background: linear-gradient(160deg, var(--surface-raised) 0%, rgba(184, 149, 106, 0.06) 100%);
  box-shadow: var(--shadow-raised-sm);
}

.workflow-run-output.completed {
  border-left-color: var(--success-text);
  background: linear-gradient(160deg, var(--surface-raised) 0%, var(--success-bg) 100%);
}

.workflow-run-output.failed {
  border-left-color: var(--danger);
  background: linear-gradient(160deg, var(--surface-raised) 0%, var(--danger-light) 100%);
}

.workflow-run-output.running {
  border-left-color: var(--primary);
  animation: run-output-glow 1.4s ease-in-out infinite;
}

.run-output-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.55rem;
}

.workflow-run-output h4 {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 0.4rem;
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text-heading);
  letter-spacing: 0.01em;
}

.workflow-run-output h4::before {
  content: '';
  flex-shrink: 0;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--primary);
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.22);
}

.workflow-run-output.completed h4::before {
  background: var(--success-text);
  box-shadow: 0 0 0 3px rgba(74, 122, 82, 0.18);
}

.workflow-run-output.failed h4::before {
  background: var(--danger);
  box-shadow: 0 0 0 3px rgba(199, 91, 91, 0.18);
}

.run-output-badge {
  flex-shrink: 0;
  padding: 0.12rem 0.5rem;
  border-radius: 999px;
  font-size: var(--text-2xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  background: var(--primary-light);
  color: var(--primary-hover);
}

.run-output-badge.completed {
  background: var(--success-bg);
  color: var(--success-text);
  border: 1px solid var(--success-border);
}

.run-output-badge.failed {
  background: var(--danger-light);
  color: var(--danger);
}

.run-output-badge.running {
  background: rgba(184, 149, 106, 0.18);
  color: var(--primary-hover);
}

.run-output-empty {
  margin: 0;
  padding: 0.55rem 0.65rem;
  border-radius: 8px;
  border: 1px dashed var(--border);
  background: rgba(255, 255, 255, 0.55);
  font-size: var(--text-xs);
  color: var(--text-faint);
  text-align: center;
}

@keyframes run-output-glow {
  0%, 100% { box-shadow: var(--shadow-raised-sm); }
  50% { box-shadow: var(--shadow-raised-sm), 0 0 0 3px rgba(184, 149, 106, 0.12); }
}

.workflow-connections {
  margin: 0.75rem 0 1rem;
}

.workflow-connections h4 {
  margin: 0 0 0.45rem;
  font-size: var(--text-xs);
  color: var(--text-muted);
  font-weight: 600;
}

.connection-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
  width: 100%;
  margin-bottom: 0.35rem;
  padding: 0.4rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-deep);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  text-align: left;
  cursor: pointer;
  box-shadow: none;
}

.connection-item:hover,
.connection-item.active {
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(184, 149, 106, 0.08);
}

.connection-delete {
  flex-shrink: 0;
  width: 1.25rem;
  height: 1.25rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  color: var(--text-faint);
  font-size: 16px;
  line-height: 1;
}

.connection-delete:hover {
  color: var(--danger);
  background: var(--danger-light);
}

.workflow-inspector-actions {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  margin-top: 1rem;
}

.danger-btn {
  color: var(--danger);
  background: var(--danger-light);
}
</style>

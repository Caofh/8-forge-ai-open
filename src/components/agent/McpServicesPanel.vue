<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { bridge } from '@/bridge'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import WorkflowParameterEditor from '@/components/workflow/WorkflowParameterEditor.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import { useToast } from '@/composables/useToast'
import type { McpServerSummary, McpServerUpdatePayload, McpTransportType } from '@shared/agents/mcp-types'

const props = withDefaults(defineProps<{
  projectId?: string
}>(), {
  projectId: '',
})

const toast = useToast()
const {
  tooltip: deleteTooltip,
  show: showDeleteTooltip,
  hide: hideDeleteTooltip,
} = useFloatingTooltip()

const isProjectScope = computed(() => Boolean(props.projectId))

const loading = ref(false)
const saving = ref(false)
const error = ref('')
const configPath = ref('')
const servers = ref<McpServerSummary[]>([])
const importText = ref('')

const editorOpen = ref(false)
const editorMode = ref<'create' | 'edit'>('create')
const editorTab = ref<'manual' | 'json'>('json')
const editorSubmitted = ref(false)
const editorDraft = ref({
  id: '',
  name: '',
  type: 'stdio' as McpTransportType,
  docUrl: '',
  command: '',
  argsText: '[]',
  url: '',
  headersText: '{}',
  envText: '{}',
  disabled: false,
})

const exampleJson = `{
  "mcpServers": {
    "puppeteer": {
      "type": "stdio",
      "enabled": true,
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-puppeteer"],
      "env": {
        "MCP_CONNECT_TIMEOUT_MS": "180000"
      }
    },
    "zai-mcp-server": {
      "type": "stdio",
      "enabled": true,
      "command": "npx",
      "args": ["-y", "@z_ai/mcp-server"],
      "env": {
        "Z_AI_API_KEY": "${'${Z_AI_API_KEY}'}",
        "Z_AI_MODE": "ZHIPU"
      }
    }
  }
}`

const connectedCount = computed(() => servers.value.filter((server) => server.status === 'connected').length)
const toolCount = computed(() => servers.value.reduce((sum, server) => sum + server.toolCount, 0))

const editorErrors = computed(() => {
  if (!editorSubmitted.value) return {}

  const errors: Partial<Record<'name' | 'type' | 'docUrl' | 'command' | 'url' | 'argsText' | 'headersText' | 'envText', string>> = {}
  const draft = editorDraft.value

  if (!draft.name.trim()) errors.name = '请填写名称'
  if (!draft.type) errors.type = '请选择传输类型'
  if (!draft.docUrl.trim()) {
    errors.docUrl = '请填写当前 MCP 使用文档 URL'
  } else if (!isHttpUrl(draft.docUrl)) {
    errors.docUrl = '请输入有效的 http/https URL'
  }

  if (draft.type === 'stdio') {
    if (!draft.command.trim()) errors.command = '请填写 command'
    try {
      parseArrayJson(draft.argsText)
    } catch (e) {
      errors.argsText = messageFromError(e)
    }
    try {
      parseObjectJson(draft.envText, 'env')
    } catch (e) {
      errors.envText = messageFromError(e)
    }
  } else {
    if (!draft.url.trim()) errors.url = '请填写 URL'
    try {
      parseObjectJson(draft.headersText, 'headers')
    } catch (e) {
      errors.headersText = messageFromError(e)
    }
  }

  return errors
})

function messageFromError(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

function isHttpUrl(value: string) {
  try {
    const url = new URL(value.trim())
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

async function refresh(options: { showLoading?: boolean } = {}) {
  // 首次加载时才显示整页 loading。后台连接、安装或 tools/list 完成后触发的
  // mcp-servers-changed 只更新摘要，不能把已经展示出来的服务再次遮住。
  const showLoading = options.showLoading ?? servers.value.length === 0
  if (showLoading) loading.value = true
  error.value = ''
  try {
    const [list, path] = await Promise.all([
      isProjectScope.value
        ? bridge.agent.listProjectMcpServers(props.projectId)
        : bridge.agent.listMcpServers(),
      isProjectScope.value
        ? bridge.agent.getProjectMcpConfigPath(props.projectId)
        : bridge.agent.getMcpConfigPath(),
    ])
    servers.value = list
    configPath.value = path
  } catch (e) {
    error.value = messageFromError(e)
  } finally {
    if (showLoading) loading.value = false
  }
}

async function importMcp(mode: 'merge' | 'replace', closeEditor = false) {
  if (!importText.value.trim()) {
    error.value = '请先粘贴 MCP JSON，或点击「使用示例」填入示例配置'
    return
  }
  syncManualDraftToJson()
  saving.value = true
  error.value = ''
  try {
    const result = isProjectScope.value
      ? await bridge.agent.importProjectMcpJson(props.projectId, importText.value, {
          mode,
          docUrl: editorDraft.value.docUrl.trim(),
        })
      : await bridge.agent.importMcpJson(importText.value, {
          mode,
          docUrl: editorDraft.value.docUrl.trim(),
        })
    servers.value = result.servers
    toast.show(`已导入 / 更新 ${result.importedCount} 个 MCP 服务`, 'success')
    if (closeEditor) editorOpen.value = false
  } catch (e) {
    error.value = messageFromError(e)
  } finally {
    saving.value = false
  }
}

async function toggleServer(server: McpServerSummary) {
  saving.value = true
  error.value = ''
  try {
    if (isProjectScope.value) {
      await bridge.agent.setProjectMcpServerDisabled(props.projectId, server.id, !server.disabled)
    } else {
      await bridge.agent.setMcpServerDisabled(server.id, !server.disabled)
    }
    await refresh()
  } catch (e) {
    error.value = messageFromError(e)
  } finally {
    saving.value = false
  }
}

async function deleteServer(server: McpServerSummary) {
  if (server.builtIn) return
  if (!window.confirm(`确定删除 MCP 服务「${server.name}」吗？`)) return
  saving.value = true
  error.value = ''
  try {
    if (isProjectScope.value) {
      await bridge.agent.deleteProjectMcpServer(props.projectId, server.id)
    } else {
      await bridge.agent.deleteMcpServer(server.id)
    }
    await refresh()
    toast.show('MCP 服务已删除', 'success')
  } catch (e) {
    error.value = messageFromError(e)
  } finally {
    saving.value = false
  }
}

function resetEditorDraft() {
  editorSubmitted.value = false
  editorDraft.value = {
    id: '',
    name: '',
    type: 'stdio',
    docUrl: '',
    command: '',
    argsText: '[]',
    url: '',
    headersText: '{}',
    envText: '{}',
    disabled: false,
  }
}

function openCreate() {
  editorMode.value = 'create'
  editorTab.value = 'json'
  syncedJsonServerKey.value = ''
  importText.value = ''
  resetEditorDraft()
  editorOpen.value = true
}

function openEdit(server: McpServerSummary) {
  editorMode.value = 'edit'
  editorTab.value = 'json'
  syncedJsonServerKey.value = server.name
  importText.value = ''
  editorSubmitted.value = false
  const isStdio = server.type === 'stdio'
  // 回填必须用配置里的真实字段。以前用 commandLabel 反推 command/args 并把
  // env/headers 写死成 {}，导致打开编辑框永远是 env: {}，保存后把已有 env 清空。
  const fallbackParts = server.commandLabel.split(' ').filter(Boolean)
  editorDraft.value = {
    id: server.id,
    name: server.name,
    type: server.type,
    docUrl: server.docUrl ?? '',
    command: isStdio ? (server.command ?? fallbackParts[0] ?? '') : '',
    argsText: isStdio
      ? JSON.stringify(server.args ?? fallbackParts.slice(1), null, 2)
      : '[]',
    url: isStdio ? '' : (server.url ?? server.commandLabel),
    headersText: isStdio ? '{}' : JSON.stringify(server.headers ?? {}, null, 2),
    envText: isStdio ? JSON.stringify(server.env ?? {}, null, 2) : '{}',
    disabled: server.disabled,
  }
  editorOpen.value = true
  syncManualDraftToJson()
}

function parseObjectJson(text: string, label: string) {
  const parsed = JSON.parse(text || '{}') as unknown
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error(`${label} 必须是 JSON 对象`)
  }
  return parsed as Record<string, string>
}

function parseArrayJson(text: string) {
  const parsed = JSON.parse(text || '[]') as unknown
  if (!Array.isArray(parsed)) throw new Error('args 必须是 JSON 数组')
  return parsed.map((item) => String(item))
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeMcpServerKey(name: string) {
  return name.trim() || 'new-mcp-server'
}

const syncingFromJson = ref(false)
const syncingFromManual = ref(false)
const syncedJsonServerKey = ref('')

function pickSyncedMcpServer(raw: unknown) {
  if (!isPlainRecord(raw)) return null
  const mcpServers = isPlainRecord(raw.mcpServers) ? raw.mcpServers : null
  if (!mcpServers) return null

  const keys = Object.keys(mcpServers)
  if (!keys.length) return null
  const key = syncedJsonServerKey.value && keys.includes(syncedJsonServerKey.value)
    ? syncedJsonServerKey.value
    : keys[0]
  const config = mcpServers[key]
  if (!isPlainRecord(config)) return null
  return { key, config, raw, mcpServers }
}

function normalizeTransportType(value: unknown): McpTransportType {
  return value === 'http' || value === 'sse' || value === 'stdio' ? value : 'stdio'
}

function syncJsonToManualDraft() {
  const text = importText.value.trim()
  if (!text) return

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return
  }

  const picked = pickSyncedMcpServer(parsed)
  if (!picked) return

  const { key, config } = picked
  const type = normalizeTransportType(config.type)
  syncedJsonServerKey.value = key
  syncingFromJson.value = true
  editorSubmitted.value = false
  editorDraft.value = {
    id: editorMode.value === 'edit' ? editorDraft.value.id : '',
    name: key,
    type,
    docUrl: editorDraft.value.docUrl,
    command: type === 'stdio' && typeof config.command === 'string' ? config.command : '',
    argsText: type === 'stdio' ? JSON.stringify(Array.isArray(config.args) ? config.args : [], null, 2) : '[]',
    url: type !== 'stdio' && typeof config.url === 'string' ? config.url : '',
    headersText: type !== 'stdio' ? JSON.stringify(isPlainRecord(config.headers) ? config.headers : {}, null, 2) : '{}',
    envText: type === 'stdio' ? JSON.stringify(isPlainRecord(config.env) ? config.env : {}, null, 2) : '{}',
    disabled: config.disabled === true || config.enabled === false,
  }
  syncingFromJson.value = false
}

function buildConfigFromManualDraft() {
  const draft = editorDraft.value
  const config: Record<string, unknown> = {
    type: draft.type,
    enabled: !draft.disabled,
  }

  if (draft.type === 'stdio') {
    config.command = draft.command.trim()
    config.args = parseArrayJson(draft.argsText)
    config.env = parseObjectJson(draft.envText, 'env')
  } else {
    config.url = draft.url.trim()
    config.headers = parseObjectJson(draft.headersText, 'headers')
  }

  return config
}

function syncManualDraftToJson() {
  let config: Record<string, unknown>
  try {
    config = buildConfigFromManualDraft()
  } catch {
    return
  }

  const nextKey = normalizeMcpServerKey(editorDraft.value.name)
  let root: Record<string, unknown> = { mcpServers: {} }
  let serversMap: Record<string, unknown> = {}

  try {
    const parsed = JSON.parse(importText.value || '{}') as unknown
    if (isPlainRecord(parsed)) {
      root = parsed
      if (!isPlainRecord(root.mcpServers)) root.mcpServers = {}
      serversMap = root.mcpServers as Record<string, unknown>
    }
  } catch {
    root = { mcpServers: {} }
    serversMap = root.mcpServers as Record<string, unknown>
  }

  if (!isPlainRecord(root.mcpServers)) {
    root.mcpServers = {}
  }
  serversMap = root.mcpServers as Record<string, unknown>

  const currentKeys = Object.keys(serversMap)
  const previousKey = syncedJsonServerKey.value && currentKeys.includes(syncedJsonServerKey.value)
    ? syncedJsonServerKey.value
    : currentKeys[0]
  if (previousKey && previousKey !== nextKey) {
    delete serversMap[previousKey]
  }
  serversMap[nextKey] = config
  syncedJsonServerKey.value = nextKey

  syncingFromManual.value = true
  importText.value = JSON.stringify(root, null, 2)
  syncingFromManual.value = false
}

watch(importText, () => {
  if (syncingFromManual.value || !editorOpen.value) return
  syncJsonToManualDraft()
})

watch(editorDraft, () => {
  if (syncingFromJson.value || !editorOpen.value) return
  syncManualDraftToJson()
}, { deep: true })

async function submitEditor() {
  editorSubmitted.value = true
  error.value = ''

  saving.value = true
  try {
    if (editorTab.value === 'json') {
      if (!importText.value.trim()) throw new Error('请先粘贴 MCP JSON，或点击「使用示例」填入示例配置')
      const parsed = JSON.parse(importText.value) as unknown
      if (!pickSyncedMcpServer(parsed)) throw new Error('MCP JSON 必须包含 mcpServers 对象，且至少配置 1 个服务')
      syncJsonToManualDraft()
      editorSubmitted.value = true
      if (Object.keys(editorErrors.value).length > 0) {
        error.value = '请补全必填项后再保存'
        return
      }
      if (editorMode.value === 'create') {
        await importMcp('merge', true)
        return
      }
    }

    if (Object.keys(editorErrors.value).length > 0) {
      error.value = '请补全必填项后再保存'
      return
    }

    const payload: McpServerUpdatePayload = {
      id: editorDraft.value.id || undefined,
      name: editorDraft.value.name.trim(),
      type: editorDraft.value.type,
      docUrl: editorDraft.value.docUrl.trim(),
      disabled: editorDraft.value.disabled,
    }
    if (payload.type === 'stdio') {
      payload.command = editorDraft.value.command.trim()
      payload.args = parseArrayJson(editorDraft.value.argsText)
      payload.env = parseObjectJson(editorDraft.value.envText, 'env')
    } else {
      payload.url = editorDraft.value.url.trim()
      payload.headers = parseObjectJson(editorDraft.value.headersText, 'headers')
    }
    if (isProjectScope.value) {
      await bridge.agent.upsertProjectMcpServer(props.projectId, payload)
    } else {
      await bridge.agent.upsertMcpServer(payload)
    }
    editorOpen.value = false
    toast.show('MCP 服务已保存', 'success')
    await refresh()
  } catch (e) {
    error.value = messageFromError(e)
  } finally {
    saving.value = false
  }
}

let stopMcpServersChanged: (() => void) | undefined

onMounted(() => {
  void refresh({ showLoading: true })
  if (!isProjectScope.value) {
    stopMcpServersChanged = bridge.agent.onMcpServersChanged(() => {
      void refresh({ showLoading: false })
    })
  }
})

onUnmounted(() => {
  stopMcpServersChanged?.()
})

watch(() => props.projectId, () => {
  void refresh()
})

defineExpose({ refresh })
</script>

<template>
  <div class="mcp-panel">
    <div class="mcp-summary">
      <div>
        <h3>MCP 服务</h3>
        <p>配置后 Agent 可通过 mcp_call_tool 调用任意 MCP 服务工具。</p>
        <small v-if="configPath">配置文件：{{ configPath }}</small>
      </div>
      <div class="mcp-summary-stats">
        <strong>{{ connectedCount }}</strong><span>已连接</span>
        <strong>{{ toolCount }}</strong><span>工具</span>
      </div>
    </div>

    <!-- <div v-if="error" class="mcp-inline-error">{{ error }}</div> -->

    <div class="mcp-list-head">
      <span>已配置服务</span>
      <div class="mcp-list-links">
        <a href="https://mcp.so/zh" target="_blank" rel="noreferrer">MCP市场（mcp.so）</a>
        <a href="https://github.com/punkpeye/awesome-mcp-servers/blob/main/README-zh.md" target="_blank" rel="noreferrer">mcp汇总（github）</a>
      </div>
      <div class="mcp-list-actions">
        <button type="button" :disabled="loading || saving" @click="refresh({ showLoading: false })">重新连接</button>
        <button type="button" class="btn-primary" @click="openCreate">添加 MCP</button>
      </div>
    </div>

    <div v-if="loading" class="mcp-state">加载中...</div>
    <div v-else-if="!servers.length" class="mcp-state">暂无 MCP 服务，请点击「添加 MCP」后手动添加或导入 JSON。</div>
    <div v-else class="mcp-list">
      <article
        v-for="server in servers"
        :key="server.id"
        class="mcp-server-card"
        :class="{ 'mcp-server-card--built-in': server.builtIn }"
      >
        <div class="mcp-server-main">
          <div class="mcp-server-title-row">
            <strong>{{ server.name }}</strong>
            <span v-if="server.builtIn" class="mcp-built-in-badge">系统内置</span>
            <span class="mcp-badge" :class="`mcp-badge--${server.status}`">{{ server.status }}</span>
            <span>{{ server.toolCount }} 个工具</span>
          </div>
          <p>{{ server.commandLabel }}</p>
          <div v-if="server.docUrl" class="mcp-server-doc">
            <span>文档：</span>
            <a :href="server.docUrl" target="_blank" rel="noreferrer">{{ server.docUrl }}</a>
          </div>
          <div v-if="server.tools.length" class="mcp-tools">
            <span v-for="tool in server.tools" :key="tool.name">{{ tool.name }}</span>
          </div>
          <small v-if="server.error" class="mcp-server-error">{{ server.error }}</small>
        </div>
        <div class="mcp-server-actions">
          <button
            type="button"
            class="mcp-switch"
            :class="{ active: !server.disabled }"
            :disabled="saving"
            :aria-label="server.disabled ? `启用 ${server.name}` : `禁用 ${server.name}`"
            :title="server.disabled ? '启用' : '禁用'"
            @click="toggleServer(server)"
          >
            <span />
          </button>
          <button type="button" @click="openEdit(server)">编辑</button>
          <template v-if="server.builtIn">
            <span
              class="mcp-delete-tooltip"
              aria-label="系统内置MCP不可删除"
              @mouseenter="showDeleteTooltip($event, '系统内置MCP不可删除')"
              @mouseleave="hideDeleteTooltip"
            >
              <button
                type="button"
                class="mcp-delete"
                disabled
                aria-disabled="true"
                @click="deleteServer(server)"
              >
                删除
              </button>
            </span>
          </template>
          <button v-else type="button" class="mcp-delete" @click="deleteServer(server)">删除</button>
        </div>
      </article>
    </div>

    <FloatingTooltip :tooltip="deleteTooltip" />

    <Transition name="modal-fade">
      <div v-if="editorOpen" class="mcp-editor-overlay">
        <div class="mcp-editor-modal">
          <header>
            <h3>{{ editorMode === 'create' ? '添加 MCP' : '编辑 MCP' }}</h3>
            <button type="button" @click="editorOpen = false">×</button>
          </header>

          <div class="mcp-editor-tabs">
            <button
              type="button"
              :class="{ active: editorTab === 'json' }"
              @click="editorTab = 'json'"
            >
              导入 MCP JSON
            </button>
            <button
              type="button"
              :class="{ active: editorTab === 'manual' }"
              @click="editorTab = 'manual'"
            >
              手动添加
            </button>
          </div>

          <div v-if="error" class="mcp-inline-error mcp-editor-message">{{ error }}</div>

          <template v-if="editorTab === 'manual'">
            <label class="mcp-field">
              <span>名称</span>
              <input
                v-model="editorDraft.name"
                type="text"
                placeholder="puppeteer"
                :class="{ invalid: !!editorErrors.name }"
              />
              <small v-if="editorErrors.name" class="mcp-field-error">{{ editorErrors.name }}</small>
            </label>
            <label class="mcp-field">
              <span>传输类型</span>
              <select v-model="editorDraft.type" :class="{ invalid: !!editorErrors.type }">
                <option value="stdio">stdio</option>
                <option value="http">HTTP</option>
                <option value="sse">SSE</option>
              </select>
              <small v-if="editorErrors.type" class="mcp-field-error">{{ editorErrors.type }}</small>
            </label>
            <label class="mcp-field">
              <span><em>*</em> 当前 MCP 使用文档</span>
              <input
                v-model="editorDraft.docUrl"
                type="url"
                placeholder="https://example.com/docs"
                :class="{ invalid: !!editorErrors.docUrl }"
              />
              <small v-if="editorErrors.docUrl" class="mcp-field-error">{{ editorErrors.docUrl }}</small>
            </label>
            <template v-if="editorDraft.type === 'stdio'">
              <label class="mcp-field">
                <span>command</span>
                <input
                  v-model="editorDraft.command"
                  type="text"
                  placeholder="npx"
                  :class="{ invalid: !!editorErrors.command }"
                />
                <small v-if="editorErrors.command" class="mcp-field-error">{{ editorErrors.command }}</small>
              </label>
              <label class="mcp-field">
                <span>args (JSON 数组)</span>
                <textarea
                  v-model="editorDraft.argsText"
                  rows="4"
                  spellcheck="false"
                  :class="{ invalid: !!editorErrors.argsText }"
                />
                <small v-if="editorErrors.argsText" class="mcp-field-error">{{ editorErrors.argsText }}</small>
              </label>
              <label class="mcp-field">
                <span>env (JSON 对象)</span>
                <textarea
                  v-model="editorDraft.envText"
                  rows="4"
                  spellcheck="false"
                  :class="{ invalid: !!editorErrors.envText }"
                />
                <small v-if="editorErrors.envText" class="mcp-field-error">{{ editorErrors.envText }}</small>
              </label>
            </template>
            <template v-else>
              <label class="mcp-field">
                <span>URL</span>
                <input
                  v-model="editorDraft.url"
                  type="text"
                  placeholder="https://example.com/mcp"
                  :class="{ invalid: !!editorErrors.url }"
                />
                <small v-if="editorErrors.url" class="mcp-field-error">{{ editorErrors.url }}</small>
              </label>
              <label class="mcp-field">
                <span>headers (JSON 对象)</span>
                <textarea
                  v-model="editorDraft.headersText"
                  rows="4"
                  spellcheck="false"
                  :class="{ invalid: !!editorErrors.headersText }"
                />
                <small v-if="editorErrors.headersText" class="mcp-field-error">{{ editorErrors.headersText }}</small>
              </label>
            </template>
            <label class="mcp-check">
              <input v-model="editorDraft.disabled" type="checkbox" />
              <span>保存为停用状态</span>
            </label>
            <div class="mcp-editor-actions">
              <button type="button" @click="editorOpen = false">取消</button>
              <button type="button" class="btn-primary" :disabled="saving" @click="submitEditor">保存</button>
            </div>
          </template>

          <section v-else class="mcp-import-panel">
            <div class="mcp-card-head">
              <div>
                <h4>导入 MCP JSON</h4>
                <p>直接粘贴 mcpServers 格式配置，支持 stdio、HTTP 和 SSE；env/header 值支持 ${'{...}'} 读取后端进程环境变量。</p>
              </div>
              <button type="button" class="look-example" @click="importText = exampleJson">使用示例</button>
            </div>
            <WorkflowParameterEditor
              v-model:value="importText"
              class="mcp-json-editor"
              :height="360"
              language="json"
              placeholder="请粘贴 mcpServers 格式的 JSON，或点击「使用示例」"
            />
            <label class="mcp-field mcp-doc-url-field">
              <span><em>*</em> 当前 MCP 使用文档</span>
              <input
                v-model="editorDraft.docUrl"
                type="url"
                placeholder="https://example.com/docs"
                :class="{ invalid: !!editorErrors.docUrl }"
              />
              <small v-if="editorErrors.docUrl" class="mcp-field-error">{{ editorErrors.docUrl }}</small>
            </label>
            <div class="mcp-import-actions">
              <a
                class="mcp-doc-link"
                href="https://modelcontextprotocol.io/docs"
                target="_blank"
                rel="noreferrer"
              >
                MCP官方文档
              </a>
              <div class="mcp-import-action-buttons">
                <button type="button" @click="editorOpen = false">取消</button>
                <button type="button" class="btn-primary" :disabled="saving" @click="submitEditor">
                  {{ editorMode === 'create' ? '+ 导入 / 更新' : '保存' }}
                </button>
                <!-- <button type="button" :disabled="saving" @click="importMcp('replace', true)">替换全部</button> -->
              </div>
            </div>
          </section>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.mcp-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  gap: 0.75rem;
}

.mcp-summary,
.mcp-card,
.mcp-server-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow-inset-sm);
}

.mcp-summary {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.85rem 1rem;
}

.mcp-summary h3,
.mcp-import-panel h4 {
  margin: 0;
  color: var(--text-heading);
}

.mcp-summary p,
.mcp-import-panel p {
  margin: 0.3rem 0 0;
  font-size: 13px;
  color: var(--text-muted);
  line-height: 1.5;
}

.mcp-summary small {
  display: block;
  margin-top: 0.35rem;
  font-size: 11.5px;
  color: var(--text-faint);
  word-break: break-all;
}

.mcp-summary-stats {
  display: grid;
  grid-template-columns: auto auto;
  gap: 0.15rem 0.45rem;
  align-content: center;
  color: var(--text-muted);
  font-size: 12px;
}

.mcp-summary-stats strong {
  color: var(--primary-hover);
  font-size: 17px;
}

.mcp-card-head,
.mcp-list-head,
.mcp-list-actions,
.mcp-import-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
}

.mcp-card-head .look-example {
  width: 110px;
}

.mcp-json-editor :deep(.workflow-parameter-editor) {
  border-radius: var(--radius-sm);
}

.mcp-json-editor {
  width: 100%;
  margin-top: 0.75rem;
}

.mcp-doc-url-field {
  margin-top: 0.75rem;
}

.mcp-import-actions {
  justify-content: space-between;
}

.mcp-import-action-buttons {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.6rem;
}

.mcp-doc-link {
  font-size: 13px;
  font-weight: 600;
  color: var(--primary-hover);
  text-decoration: none;
}

.mcp-doc-link:hover {
  text-decoration: underline;
}

.mcp-list-head {
  font-size: 13px;
  font-weight: 700;
  color: var(--text-secondary);
}

.mcp-list-links {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex: 1;
  min-width: 0;
  margin: 0 0.5rem;
  font-size: 12px;
  font-weight: 600;
}

.mcp-list-links a {
  color: var(--primary-hover);
  text-decoration: none;
  white-space: nowrap;
}

.mcp-list-links a:hover {
  text-decoration: underline;
}

.mcp-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 0.1rem;
}

.mcp-state {
  padding: 1.5rem 0;
  text-align: center;
  color: var(--text-muted);
}

.mcp-server-card {
  display: flex;
  justify-content: space-between;
  gap: 0.8rem;
  padding: 0.8rem;
}

.mcp-server-card--built-in {
  border-color: color-mix(in srgb, var(--primary) 50%, var(--border));
  background: color-mix(in srgb, var(--primary-light) 36%, var(--surface));
  box-shadow: inset 3px 0 0 var(--primary), var(--shadow-inset-sm);
}

.mcp-server-main {
  min-width: 0;
  flex: 1;
}

.mcp-server-title-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.mcp-server-title-row strong {
  font-size: 14.5px;
}

.mcp-server-title-row span:not(.mcp-badge):not(.mcp-built-in-badge) {
  font-size: 12px;
  color: var(--text-muted);
}

.mcp-built-in-badge {
  padding: 0.12rem 0.42rem;
  border: 1px solid color-mix(in srgb, var(--primary) 45%, transparent);
  border-radius: 4px;
  background: color-mix(in srgb, var(--primary) 14%, var(--surface));
  color: var(--primary-hover);
  font-size: 11px;
  font-weight: 700;
}

.mcp-server-card p {
  margin: 0.35rem 0 0;
  color: var(--text-secondary);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12.5px;
  word-break: break-all;
}

.mcp-server-doc {
  display: flex;
  gap: 0.35rem;
  align-items: flex-start;
  margin-top: 0.35rem;
  color: var(--text-muted);
  font-size: 12px;
  word-break: break-all;
}

.mcp-server-doc span {
  flex-shrink: 0;
}

.mcp-server-doc a {
  color: var(--primary-hover);
  text-decoration: none;
}

.mcp-server-doc a:hover {
  text-decoration: underline;
}

.mcp-badge {
  padding: 0.12rem 0.45rem;
  border-radius: 999px;
  font-size: 11.5px;
  background: var(--border);
  color: var(--text-muted);
}

.mcp-badge--connected {
  background: var(--success-bg);
  color: var(--success-text);
}

.mcp-badge--error {
  background: var(--danger-light);
  color: var(--danger);
}

.mcp-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.55rem;
}

.mcp-tools span {
  padding: 0.22rem 0.42rem;
  border-radius: 0.4rem;
  background: var(--bg-deep);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
  color: var(--text-secondary);
}

.mcp-server-error {
  display: block;
  margin-top: 0.5rem;
  color: var(--danger);
  word-break: break-word;
}

.mcp-server-actions {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  flex-shrink: 0;
}

.mcp-switch {
  position: relative;
  width: 2.8rem;
  height: 1.55rem;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: color-mix(in srgb, var(--text-faint) 35%, transparent);
  box-shadow: none;
}

.mcp-switch span {
  position: absolute;
  top: 0.18rem;
  left: 0.18rem;
  width: 1.18rem;
  height: 1.18rem;
  border-radius: 50%;
  background: #fff;
  transition: transform 0.16s ease;
}

.mcp-switch.active {
  background: var(--primary);
}

.mcp-switch.active span {
  transform: translateX(1.25rem);
}

.mcp-delete {
  color: var(--danger);
}

.mcp-delete:disabled {
  cursor: not-allowed;
  color: color-mix(in srgb, var(--danger) 45%, var(--text-faint));
  opacity: 0.65;
}

.mcp-inline-error {
  padding: 0.55rem 0.7rem;
  border-radius: var(--radius-sm);
  font-size: 13px;
}

.mcp-inline-error {
  color: var(--danger);
  background: var(--danger-light);
}

.mcp-editor-overlay {
  position: fixed;
  inset: 0;
  z-index: 125;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(58, 54, 50, 0.35);
  backdrop-filter: blur(4px);
}

.mcp-editor-modal {
  width: min(680px, 92vw);
  max-height: min(82vh, 760px);
  overflow-y: auto;
  padding: 0 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: var(--shadow-float);
}

.mcp-editor-modal header {
  position: sticky;
  top: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin: 0 -1rem 0.8rem;
  padding: 1rem;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}

.mcp-editor-modal h3 {
  margin: 0;
}

.mcp-editor-modal header button {
  border: none;
  background: transparent;
  font-size: 21px;
  box-shadow: none;
}

.mcp-editor-tabs {
  display: inline-flex;
  gap: 0.25rem;
  padding: 0.25rem;
  margin-bottom: 0.9rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
}

.mcp-editor-tabs button {
  border: none;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
}

.mcp-editor-tabs button.active {
  background: var(--surface);
  color: var(--text-heading);
  box-shadow: var(--shadow-inset-sm);
}

.mcp-editor-message {
  margin-bottom: 0.75rem;
}

.mcp-field {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-bottom: 0.75rem;
}

.mcp-field span,
.mcp-check {
  font-size: 13px;
  font-weight: 700;
  color: var(--text-secondary);
}

.mcp-field span em {
  margin-right: 0.2rem;
  color: var(--danger);
  font-style: normal;
}

.mcp-field input,
.mcp-field select,
.mcp-field textarea {
  padding: 0.55rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  color: var(--text);
}

.mcp-field input.invalid,
.mcp-field select.invalid,
.mcp-field textarea.invalid {
  border-color: var(--danger);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--danger) 18%, transparent);
  background: color-mix(in srgb, var(--danger-light) 50%, var(--bg-deep));
}

.mcp-field textarea {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12.5px;
}

.mcp-field-error {
  font-size: 12px;
  color: var(--danger);
  line-height: 1.3;
}

.mcp-check {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
}

.mcp-editor-actions,
.mcp-import-actions {
  position: sticky;
  bottom: 0;
  z-index: 2;
  display: flex;
  gap: 0.5rem;
  margin: 1rem -1rem 0;
  padding: 0.75rem 1rem 1rem;
  border-top: 1px solid var(--border);
  background: var(--surface);
}

.mcp-editor-actions {
  justify-content: flex-end;
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 0.2s ease;
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}
</style>

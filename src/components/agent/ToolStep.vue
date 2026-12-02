<script setup lang="ts">
/**
 * 单个工具调用步骤。
 *
 * 从 `WorkProcessPanel` 抽出为独立组件有两个目的：
 *  1. **渲染粒度**：工具块是随流式不断追加的，抽成子组件后，新增/更新一个块
 *     不会牵动其它块的 VNode 重算（每个块的详情只在自身 props 变化时重算）；
 *  2. **可缓存的计算**：`title` / `detail` / 搜索拦截判定都改成 `computed`，
 *     同一块在多次父级刷新中不再重复 `JSON.parse` + `JSON.stringify(..., null, 2)`。
 *
 * 之前这些格式化函数直接写在模板里（每次 patch 都调用），而 `JSON.stringify`
 * 带 2 空格缩进重排整个工具输出，是复杂任务下的主要 CPU 热点之一。
 * 详情展示还做了行数/字符截断：工具输出动辄数百 KB，完整铺到 DOM 既慢又无意义，
 * 这里只渲染前 N 行并提示「查看输出」。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ProcessBlock } from '@/bridge/runtime/process-types'
import {
  isSearchBlockedToolOutput,
  translateToolOutput,
} from '@/i18n/utils/translate'
import { AGENT_ASK_TOOL_NAME } from '@shared/agents/ask-user'

const props = defineProps<{
  block: Extract<ProcessBlock, { kind: 'tool' }>
}>()

const emit = defineEmits<{
  'open-search-settings': []
}>()

const { t, te } = useI18n({ useScope: 'global' })

/** 详情折叠：默认只展示前 200 行 / 12K 字符，避免超长工具输出拖慢渲染。 */
const DETAIL_PREVIEW_LINES = 200
const DETAIL_PREVIEW_CHARS = 12_000

const showFullDetail = ref(false)

const parsedInput = computed<Record<string, unknown>>(() => {
  try {
    return JSON.parse(props.block.input) as Record<string, unknown>
  } catch {
    return {}
  }
})

function toolLabel(name: string) {
  if (name === 'run_command') return t('agent.toolRunCommand')
  if (name === 'open_terminal') return t('agent.toolOpenTerminal')
  if (name === 'run_workflow') return t('agent.toolRunWorkflow')
  if (name === 'create_workflow') return t('agent.toolCreateWorkflow')
  if (name === 'update_workflow') return t('agent.toolUpdateWorkflow')
  if (name === 'read_workflow') return t('agent.toolReadWorkflow')
  if (name === 'delete_workflow') return t('agent.toolDeleteWorkflow')
  if (name === 'create_scheduled_task') return t('agent.toolCreateScheduledTask')
  if (name === 'update_scheduled_task') return t('agent.toolUpdateScheduledTask')
  if (name === 'read_scheduled_task') return t('agent.toolReadScheduledTask')
  if (name === 'delete_scheduled_task') return t('agent.toolDeleteScheduledTask')
  if (name === 'create_document') return t('agent.toolCreateDocument')
  if (name === 'update_document') return t('agent.toolUpdateDocument')
  if (name === 'read_document') return t('agent.toolReadDocument')
  if (name === 'delete_document') return t('agent.toolDeleteDocument')
  if (name === 'terminal_snapshot') return t('agent.toolTerminalSnapshot')
  if (name === 'terminal_write') return t('agent.toolTerminalWrite')
  if (name === 'web_search' || name === 'baidu_search') return t('agent.toolWebSearch')
  if (name === 'read_file') return t('agent.toolReadFile')
  if (name === 'read_project_info') return t('agent.toolReadProjectInfo')
  if (name === 'read_data_record') return t('agent.toolReadDataRecord')
  if (name === AGENT_ASK_TOOL_NAME) return t('agent.toolAskMe')
  if (name === 'search_replace' || name === 'edit_file' || name === 'edit') return t('agent.toolSearchReplace')
  if (name === 'write_file' || name === 'write') return t('agent.toolWriteFile')
  return name
}

const toolTitle = computed(() => {
  const block = props.block
  const parsed = parsedInput.value
  if (block.name === 'mcp_call_tool') {
    const server = typeof parsed.server === 'string' ? parsed.server.trim() : ''
    if (server) return `${toolLabel(block.name)}（${server}）`
  }
  if (block.name === 'run_command') {
    const command = String(parsed.command ?? block.input)
    return t('agent.toolRunCommandWithArg', { command })
  }
  if (block.name === 'terminal_write') {
    const text = String(parsed.text ?? '').trim()
    if (text) return `${t('agent.toolTerminalWrite')} · ${text.slice(0, 80)}`
  }
  if (block.name === 'terminal_snapshot') {
    return t('agent.toolTerminalSnapshot')
  }
  if (block.name === 'web_search' || block.name === 'baidu_search') {
    const query = String(parsed.query ?? '').trim()
    if (query) return t('agent.toolWebSearchWithArg', { query })
  }
  if (block.name === AGENT_ASK_TOOL_NAME) {
    // 卡片本身已经完整展示了问题，这里只给过程面板一行「问了什么」的摘要。
    const question = String(parsed.question ?? parsed.prompt ?? parsed.message ?? '').trim()
    if (question) return `${t('agent.toolAskMe')} · ${question.slice(0, 60)}`
  }
  if (block.name === 'run_workflow') {
    const workflow = String(parsed.workflow ?? parsed.workflowId ?? parsed.name ?? '').trim()
    if (workflow) return `${t('agent.toolRunWorkflow')} · ${workflow}`
  }
  if (block.name === 'create_workflow') {
    const name = String(parsed.name ?? parsed.workflowName ?? parsed.title ?? '').trim()
    if (name) return `${t('agent.toolCreateWorkflow')} · ${name}`
  }
  if (block.name === 'update_workflow') {
    const name = String(parsed.newName ?? parsed.workflow ?? parsed.workflowId ?? parsed.name ?? parsed.id ?? '').trim()
    if (name) return `${t('agent.toolUpdateWorkflow')} · ${name}`
  }
  if (block.name === 'read_workflow' || block.name === 'delete_workflow') {
    const name = String(parsed.workflow ?? parsed.workflowId ?? parsed.name ?? parsed.id ?? '').trim()
    if (name) return `${toolLabel(block.name)} · ${name}`
  }
  if (block.name === 'create_scheduled_task') {
    const name = String(parsed.name ?? parsed.title ?? '').trim()
    const schedule = String(parsed.schedule ?? parsed.cron ?? parsed.time ?? '').trim()
    if (name && schedule) return `${t('agent.toolCreateScheduledTask')} · ${name}（${schedule}）`
    if (name) return `${t('agent.toolCreateScheduledTask')} · ${name}`
  }
  if (block.name === 'update_scheduled_task' || block.name === 'read_scheduled_task' || block.name === 'delete_scheduled_task') {
    const name = String(parsed.task ?? parsed.taskId ?? parsed.name ?? parsed.id ?? '').trim()
    if (name) return `${toolLabel(block.name)} · ${name}`
  }
  if (block.name === 'read_data_record') {
    const record = String(parsed.name ?? parsed.id ?? '').trim()
    if (record) return `${t('agent.toolReadDataRecord')} · ${record}`
  }
  if (block.name === 'create_document') {
    const title = String(parsed.title ?? parsed.name ?? '').trim()
    if (title) return `${t('agent.toolCreateDocument')} · ${title}`
  }
  if (block.name === 'update_document') {
    const title = String(parsed.newTitle ?? parsed.document ?? parsed.documentId ?? parsed.title ?? parsed.id ?? '').trim()
    if (title) return `${t('agent.toolUpdateDocument')} · ${title}`
  }
  if (block.name === 'read_document' || block.name === 'delete_document') {
    const title = String(parsed.document ?? parsed.documentId ?? parsed.title ?? parsed.name ?? parsed.id ?? '').trim()
    if (title) return `${toolLabel(block.name)} · ${title}`
  }
  if (block.name === 'read_file' || block.name === 'search_replace' || block.name === 'write_file'
    || block.name === 'edit_file' || block.name === 'edit' || block.name === 'write') {
    const filePath = String(parsed.path ?? parsed.file_path ?? '').trim()
    if (filePath) return `${toolLabel(block.name)} · ${filePath}`
  }
  return toolLabel(block.name)
})

/**
 * 工具详情文本（memo）。
 *
 * 该结果只依赖 `block.output` / `block.input` / `block.status`，`computed` 会缓存，
 * 因此父级高频刷新（流式分片）不再重复做 JSON 解析与缩进重排。
 */
const detailText = computed(() => {
  const block = props.block
  if (block.output) {
    const raw = block.output.trim()
    if (/^Error:/i.test(raw)) {
      return translateToolOutput({ t, te }, raw)
    }
    try {
      const parsed = JSON.parse(block.output) as Record<string, unknown>
      if (parsed.ok === true && typeof parsed.relative_path === 'string') {
        const added = parsed.added_lines
        const removed = parsed.removed_lines
        const stats = typeof added === 'number' || typeof removed === 'number'
          ? ` (+${added ?? 0} -${removed ?? 0})`
          : ''
        return `${parsed.relative_path}${stats}`
      }
      return JSON.stringify(parsed, null, 2)
    } catch {
      return block.output
    }
  }
  try {
    return JSON.stringify(JSON.parse(block.input), null, 2)
  } catch {
    return block.input
  }
})

const isSearchBlocked = computed(() => (
  props.block.output ? isSearchBlockedToolOutput(props.block.output) : false
))

/**
 * ask-me 的块只留一行标题。
 *
 * 正常情况下这张卡已经完整表达了问题（问题 / 选项 / 用户的选择），下面再铺一遍
 * 原始 JSON 只会把卡片挤到一堆花括号里。但**调用出错时仍然要显示详情**：
 * 参数写错时根本没有卡片，这时原文是用户唯一能看到的线索。
 */
const isAskBlock = computed(() => (
  props.block.name === AGENT_ASK_TOOL_NAME
  && props.block.status !== 'error'
  && props.block.status !== 'denied'
))

const toolStatusLabel = computed(() => {
  const status = props.block.status
  if (status === 'running') return t('agent.processRunning')
  if (status === 'denied') return t('agent.processDenied')
  if (status === 'error') return t('agent.processFailed')
  return ''
})

/** 详情被截断时保留的尾部行数，用于提示省略了多少内容。 */
const omittedLineCount = computed(() => {
  if (showFullDetail.value || props.block.status === 'running') return 0
  const lines = detailText.value.split('\n')
  if (lines.length <= DETAIL_PREVIEW_LINES) return 0
  return lines.length - DETAIL_PREVIEW_LINES
})

const displayDetail = computed(() => {
  if (showFullDetail.value || props.block.status === 'running') return detailText.value
  const lines = detailText.value.split('\n')
  if (lines.length > DETAIL_PREVIEW_LINES) {
    return lines.slice(0, DETAIL_PREVIEW_LINES).join('\n')
  }
  if (detailText.value.length > DETAIL_PREVIEW_CHARS) {
    return detailText.value.slice(0, DETAIL_PREVIEW_CHARS)
  }
  return detailText.value
})

const canToggleDetail = computed(() => (
  omittedLineCount.value > 0 || detailText.value.length > DETAIL_PREVIEW_CHARS
))
</script>

<template>
  <div
    class="process-step"
    :class="[block.kind, block.status]"
  >
    <div class="process-step-label">
      <span class="process-step-icon" aria-hidden="true">⌘</span>
      <span class="process-step-title">{{ toolTitle }}</span>
      <span v-if="toolStatusLabel" class="process-step-badge">{{ toolStatusLabel }}</span>
    </div>
    <pre
      v-if="!isAskBlock"
      class="process-step-content tool"
      :class="{ 'tool-error': isSearchBlocked || block.status === 'error' || block.status === 'denied' }"
    >{{ displayDetail }}</pre>
    <button
      v-if="canToggleDetail && !isAskBlock"
      type="button"
      class="process-step-detail-toggle"
      @click.stop="showFullDetail = !showFullDetail"
    >
      <span>{{ showFullDetail ? t('agent.toolDetailCollapse') : t('agent.toolDetailExpand') }}</span>
      <span v-if="!showFullDetail && omittedLineCount" class="process-step-detail-omitted">
        {{ t('agent.toolDetailOmitted', { count: omittedLineCount }) }}
      </span>
    </button>
    <button
      v-if="isSearchBlocked"
      type="button"
      class="process-step-action"
      @click.stop="emit('open-search-settings')"
    >
      {{ t('agent.errors.searchBlockedAction') }}
    </button>
  </div>
</template>

<style scoped>
.process-step {
  padding: 0.55rem 0.75rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.1);
}

.process-step.tool.running .process-step-label {
  color: var(--primary);
}

.process-step.tool.denied .process-step-label,
.process-step.tool.error .process-step-label {
  color: var(--danger);
}

.process-step-label {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin-bottom: 0.35rem;
  min-width: 0;
  font-family: var(--font-ui);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
}

.process-step-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.process-step-icon {
  flex-shrink: 0;
  font-size: 13.5px;
  line-height: 1;
}

.process-step-badge {
  flex-shrink: 0;
  white-space: nowrap;
  padding: 0.1rem 0.4rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  font-size: 11px;
  font-weight: 500;
  color: var(--primary);
  animation: badge-pulse 1.5s ease-in-out infinite;
}

.process-step.tool.denied .process-step-badge,
.process-step.tool.error .process-step-badge {
  background: var(--danger-light);
  color: var(--danger);
  animation: none;
}

.process-step-content {
  margin: 0;
  padding: 0.5rem 0.6rem;
  border-radius: 0.35rem;
  background: rgba(255, 255, 255, 0.65);
  border: 1px solid rgba(184, 149, 106, 0.12);
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted);
  max-height: 14rem;
  overflow: auto;
}

.process-step-content.tool {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  height: 200px;
}

.process-step-content.tool-error {
  border-color: rgba(199, 91, 91, 0.35);
  background: var(--danger-light);
  color: var(--danger);
  font-family: var(--font-ui);
  font-size: 13px;
}

.process-step-detail-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  margin-top: 0.35rem;
  padding: 0.2rem 0.45rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.85);
  font-family: var(--font-ui);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-muted);
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.process-step-detail-omitted {
  color: var(--text-faint);
  font-weight: 500;
}

.process-step-detail-toggle:hover {
  background: rgba(248, 240, 230, 0.95);
  border-color: rgba(184, 149, 106, 0.4);
}

.process-step-action {
  margin-top: 0.45rem;
  padding: 0.35rem 0.65rem;
  border: 1px solid rgba(199, 91, 91, 0.35);
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.9);
  font-family: var(--font-ui);
  font-size: 12px;
  font-weight: 600;
  color: var(--danger);
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.process-step-action:hover {
  background: var(--danger-light);
  border-color: rgba(199, 91, 91, 0.5);
}

@keyframes badge-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}
</style>

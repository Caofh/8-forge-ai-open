<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { WORKFLOW_AGENT_TOOLS, getWorkflowAgentTool } from '@shared/workflow/agent-tools'
import { toolUsageKey } from '@shared/workflow/node-usage'
import { usePlatformCapabilities } from '@/composables/usePlatformCapabilities'
import WorkflowToolGlyph from './WorkflowToolGlyph.vue'

const props = defineProps<{
  value: string
  readonly?: boolean
  mcpDocUrl?: string
}>()

const emit = defineEmits<{
  select: [name: string]
}>()

const { t, te, tm } = useI18n({ useScope: 'global' })
const caps = usePlatformCapabilities()

function textFor(key: string) {
  if (!te(key)) return key
  const rawMessage = tm(key)
  return typeof rawMessage === 'string' ? rawMessage : t(key)
}

const showMenu = ref(false)
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)

function toolSubtitle(name: string) {
  const platform = caps.isWindows.value ? 'win32' : undefined
  const usageKey = toolUsageKey(name, platform)
  if (te(usageKey)) {
    const text = textFor(usageKey)
    return text.length > 56 ? `${text.slice(0, 56)}…` : text
  }
  // Windows 上没有 windowsUsage 的工具，回落到 macOS 文案（两个平台通用）。
  const fallbackKey = toolUsageKey(name)
  if (platform && te(fallbackKey)) {
    const text = textFor(fallbackKey)
    return text.length > 56 ? `${text.slice(0, 56)}…` : text
  }
  const tool = getWorkflowAgentTool(name)
  const fallback = tool?.description ?? ''
  return fallback.length > 56 ? `${fallback.slice(0, 56)}…` : fallback
}

function toolIconClass(name: string) {
  switch (name) {
    case 'run_command':
      return 'icon-run_command'
    case 'open_terminal':
      return 'icon-open_terminal'
    case 'web_search':
      return 'icon-web_search'
    case 'read_file':
    case 'write_file':
    case 'search_replace':
      return 'icon-file'
    case 'run_workflow':
      return 'icon-workflow'
    case 'create_workflow':
    case 'update_workflow':
    case 'read_workflow':
    case 'delete_workflow':
      return 'icon-workflow'
    case 'read_data_record':
      return 'icon-data-record'
    case 'create_scheduled_task':
    case 'update_scheduled_task':
    case 'read_scheduled_task':
    case 'delete_scheduled_task':
      return 'icon-schedule'
    case 'create_document':
    case 'update_document':
    case 'read_document':
    case 'delete_document':
      return 'icon-document'
    default:
      return 'icon-default'
  }
}

function toggleMenu() {
  if (props.readonly) return
  showMenu.value = !showMenu.value
  if (!showMenu.value) triggerRef.value?.blur()
}

function selectTool(name: string) {
  if (props.readonly || name === props.value) {
    showMenu.value = false
    triggerRef.value?.blur()
    return
  }
  emit('select', name)
  showMenu.value = false
  triggerRef.value?.blur()
}

function handleDocumentClick(event: MouseEvent) {
  if (!showMenu.value) return
  const target = event.target as Node | null
  if (rootRef.value && target && !rootRef.value.contains(target)) {
    showMenu.value = false
    triggerRef.value?.blur()
  }
}

onMounted(() => {
  document.addEventListener('click', handleDocumentClick)
})

onUnmounted(() => {
  document.removeEventListener('click', handleDocumentClick)
})
</script>

<template>
  <div ref="rootRef" class="workflow-tool-picker">
    <button
      ref="triggerRef"
      type="button"
      class="workflow-tool-trigger"
      :class="{ open: showMenu, readonly: props.readonly }"
      :disabled="props.readonly"
      :aria-expanded="showMenu"
      aria-haspopup="listbox"
      @click.stop="toggleMenu"
    >
      <span class="workflow-tool-icon" :class="toolIconClass(value)" aria-hidden="true">
        <WorkflowToolGlyph :name="value" />
      </span>
      <span class="workflow-tool-trigger-body">
        <strong class="workflow-tool-name">{{ value }}</strong>
        <span class="workflow-tool-desc">{{ toolSubtitle(value) }}</span>
      </span>
      <svg
        v-if="!props.readonly"
        class="workflow-tool-chevron"
        :class="{ open: showMenu }"
        viewBox="0 0 16 16"
        aria-hidden="true"
      >
        <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
      </svg>
    </button>

    <div v-if="props.mcpDocUrl" class="workflow-tool-doc-link">
      <span class="workflow-tool-doc-label">MCP文档：</span>
      <a :href="props.mcpDocUrl" target="_blank" rel="noreferrer">{{ props.mcpDocUrl }}</a>
    </div>

    <Transition name="workflow-tool-menu">
      <div v-if="showMenu && !props.readonly" class="workflow-tool-menu" role="listbox">
        <button
          v-for="tool in WORKFLOW_AGENT_TOOLS"
          :key="tool.name"
          type="button"
          class="workflow-tool-option"
          :class="{ active: value === tool.name }"
          role="option"
          :aria-selected="value === tool.name"
          @click="selectTool(tool.name)"
        >
          <span class="workflow-tool-icon" :class="toolIconClass(tool.name)" aria-hidden="true">
            <WorkflowToolGlyph :name="tool.name" />
          </span>
          <span class="workflow-tool-option-body">
            <strong>{{ tool.name }}</strong>
            <span>{{ toolSubtitle(tool.name) }}</span>
          </span>
          <svg
            v-if="value === tool.name"
            class="workflow-tool-check"
            viewBox="0 0 16 16"
            aria-hidden="true"
          >
            <path
              fill="currentColor"
              d="M6.2 11.1 3.4 8.3l1-1 1.8 1.8 4.4-4.4 1 1-5.4 5.4z"
            />
          </svg>
        </button>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.workflow-tool-picker {
  position: relative;
}

.workflow-tool-trigger {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  width: 100%;
  padding: 0.5rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: linear-gradient(145deg, var(--surface-raised) 0%, var(--bg-deep) 100%);
  color: var(--text);
  text-align: left;
  cursor: pointer;
  box-shadow: var(--shadow-raised-sm);
  transition:
    transform var(--transition-fast),
    box-shadow var(--transition-normal),
    border-color var(--transition-fast);
}

.workflow-tool-trigger:hover:not(:disabled) {
  transform: translateY(-1px);
  border-color: var(--primary-ring);
}

.workflow-tool-trigger.open,
.workflow-tool-trigger:focus-visible {
  border-color: var(--primary-ring);
  box-shadow: var(--shadow-inset-sm), 0 0 0 2px var(--primary-ring);
  outline: none;
}

.workflow-tool-trigger.readonly {
  cursor: default;
  box-shadow: none;
  transform: none;
}

.workflow-tool-trigger:disabled {
  opacity: 1;
}

.workflow-tool-icon {
  flex-shrink: 0;
  width: 1.65rem;
  height: 1.65rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  border: 1px solid transparent;
}

.workflow-tool-icon.icon-run_command {
  color: #6b5a45;
  background: rgba(184, 149, 106, 0.18);
  border-color: rgba(184, 149, 106, 0.28);
}

.workflow-tool-icon.icon-open_terminal {
  color: #3d6b5c;
  background: rgba(61, 107, 92, 0.14);
  border-color: rgba(61, 107, 92, 0.28);
}

.workflow-tool-icon.icon-web_search {
  color: #4a6288;
  background: rgba(74, 98, 136, 0.14);
  border-color: rgba(74, 98, 136, 0.28);
}

.workflow-tool-icon.icon-file {
  color: #4a6b52;
  background: rgba(74, 122, 82, 0.12);
  border-color: rgba(74, 122, 82, 0.22);
}

.workflow-tool-icon.icon-workflow {
  color: #6a5b8c;
  background: rgba(106, 91, 140, 0.14);
  border-color: rgba(106, 91, 140, 0.28);
}

.workflow-tool-icon.icon-data-record {
  color: #8a6a3f;
  background: rgba(184, 149, 106, 0.16);
  border-color: rgba(184, 149, 106, 0.32);
}

.workflow-tool-icon.icon-schedule {
  color: #7c6a3c;
  background: rgba(124, 106, 60, 0.14);
  border-color: rgba(124, 106, 60, 0.28);
}

.workflow-tool-icon.icon-document {
  color: #40607c;
  background: rgba(64, 96, 124, 0.14);
  border-color: rgba(64, 96, 124, 0.28);
}

.workflow-tool-icon.icon-default {
  color: var(--primary-hover);
  background: var(--primary-light);
  border-color: rgba(184, 149, 106, 0.28);
}

.workflow-tool-icon :deep(svg) {
  width: 0.9rem;
  height: 0.9rem;
}

.workflow-tool-trigger-body,
.workflow-tool-option-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.12rem;
}

.workflow-tool-name,
.workflow-tool-option-body strong {
  font-size: var(--text-sm);
  font-weight: 700;
  font-family: var(--font-mono, ui-monospace, monospace);
  color: var(--text-heading);
  line-height: 1.2;
}

.workflow-tool-desc,
.workflow-tool-option-body span {
  font-size: var(--text-xs);
  color: var(--text-muted);
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workflow-tool-doc-link {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin-top: 0.35rem;
  padding-left: 0.15rem;
  font-size: var(--text-xs);
  line-height: 1.35;
  color: var(--text-muted);
}

.workflow-tool-doc-label {
  flex-shrink: 0;
  color: var(--text-secondary);
  font-weight: 600;
}

.workflow-tool-doc-link a {
  color: var(--primary-dark);
  text-decoration: underline;
  text-underline-offset: 2px;
  word-break: break-all;
}

.workflow-tool-doc-link a:hover {
  color: var(--primary-hover);
}

.workflow-tool-chevron {
  flex-shrink: 0;
  width: 0.75rem;
  height: 0.75rem;
  color: var(--text-muted);
  transition: transform 0.2s var(--ease-out);
}

.workflow-tool-chevron.open {
  transform: rotate(180deg);
}

.workflow-tool-menu {
  position: absolute;
  top: calc(100% + 0.35rem);
  left: 0;
  right: 0;
  z-index: 70;
  max-height: 20rem;
  overflow-y: auto;
  padding: 0.35rem;
  border: none;
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.workflow-tool-option {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  width: 100%;
  padding: 0.45rem 0.5rem;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
  box-shadow: none;
  transition: background 0.15s var(--ease-out);
}

.workflow-tool-option:hover {
  background: var(--primary-light);
}

.workflow-tool-option.active {
  background: rgba(184, 149, 106, 0.16);
}

.workflow-tool-check {
  flex-shrink: 0;
  width: 0.85rem;
  height: 0.85rem;
  color: var(--primary);
}

.workflow-tool-menu-enter-active,
.workflow-tool-menu-leave-active {
  transition:
    opacity 0.18s var(--ease-out),
    transform 0.18s var(--ease-spring);
}

.workflow-tool-menu-enter-from,
.workflow-tool-menu-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(0.97);
}
</style>

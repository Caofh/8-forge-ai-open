<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import type { WorkflowNode, WorkflowNodeRunState } from '@shared/workflow/types'
import { renderMarkdown } from '@/utils/markdown'
import {
  enrichRunOutputMarkdown,
  formatWorkflowRunFieldValue,
  formatWorkflowRunRaw,
  getWorkflowRunDisplay,
  shouldRenderFieldAsMarkdown,
  type WorkflowRunDisplay,
} from '@/utils/workflow-run-output'

const { t } = useI18n()

const props = defineProps<{
  node: WorkflowNode
  state: WorkflowNodeRunState
  display?: WorkflowRunDisplay
  runningHint?: string
  emptyHint?: string
  compact?: boolean
  showRawData?: boolean
}>()

const root = ref<HTMLElement | null>(null)

const display = computed(() =>
  props.display ?? getWorkflowRunDisplay(props.node, props.state, {
    runningHint: props.runningHint,
    emptyHint: props.emptyHint,
  }),
)

const markdownHtml = computed(() =>
  display.value.mode === 'markdown' ? renderMarkdown(display.value.content) : '',
)

const rawContent = computed(() => formatWorkflowRunRaw(props.state))

const showRawSection = computed(() => {
  if (!props.showRawData || !rawContent.value) return false
  return true
})

function renderFieldMarkdown(value: string) {
  return renderMarkdown(enrichRunOutputMarkdown(value))
}

const statusClass = computed(() => ({
  completed: props.state.status === 'completed',
  failed: props.state.status === 'failed',
  running: props.state.status === 'running',
}))

function isSafeHttpUrl(url: string) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function onContentClick(event: MouseEvent) {
  const anchor = (event.target as HTMLElement).closest('a')
  if (!anchor || !root.value?.contains(anchor)) return

  const href = anchor.getAttribute('href')
  if (!href || !isSafeHttpUrl(href)) return

  event.preventDefault()
  void bridge.app.openExternal(href)
}
</script>

<template>
  <div
    class="run-output-view"
    :class="[statusClass, { compact }]"
  >
    <div
      v-if="display.mode === 'empty'"
      class="run-output-empty"
    >
      {{ display.content }}
    </div>

    <template v-else>
      <div class="run-output-body">
        <div
          v-if="display.mode === 'markdown'"
          ref="root"
          class="run-output-markdown markdown-body"
          v-html="markdownHtml"
          @click="onContentClick"
        />

        <div
          v-else-if="display.mode === 'fields' && display.fields?.length"
          ref="root"
          class="run-output-fields"
          @click="onContentClick"
        >
          <div
            v-for="entry in display.fields"
            :key="entry.key"
            class="run-output-field"
          >
            <div class="run-output-field-key">{{ entry.key }}</div>
            <div
              v-if="shouldRenderFieldAsMarkdown(entry.value)"
              class="run-output-markdown markdown-body field-value"
              v-html="renderFieldMarkdown(entry.value)"
            />
            <pre
              v-else
              class="run-output-pre field-value"
            >{{ formatWorkflowRunFieldValue(entry.value) }}</pre>
          </div>
        </div>

        <pre
          v-else
          class="run-output-pre"
        >{{ display.content }}</pre>
      </div>

      <details
        v-if="showRawSection"
        class="run-output-raw"
      >
        <summary class="run-output-raw-label">{{ t('workflow.runRawData') }}</summary>
        <pre class="run-output-pre raw">{{ rawContent }}</pre>
      </details>
    </template>
  </div>
</template>

<style scoped>
.run-output-view {
  display: flex;
  flex-direction: column;
  gap: 0;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--border);
  background: var(--surface-raised);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.85);
}

.run-output-view.completed {
  border-color: var(--success-border);
}

.run-output-view.failed {
  border-color: rgba(199, 91, 91, 0.35);
}

.run-output-view.running {
  border-color: rgba(184, 149, 106, 0.45);
}

.run-output-view.compact {
  border-color: rgba(158, 142, 122, 0.18);
  box-shadow: none;
}

.run-output-body {
  min-height: 2.5rem;
}

.run-output-fields {
  display: flex;
  flex-direction: column;
}

.run-output-field {
  border-bottom: 1px dashed var(--border);
}

.run-output-field:last-child {
  border-bottom: none;
}

.run-output-field-key {
  padding: 0.45rem 0.8rem 0.25rem;
  font-size: var(--text-2xs);
  font-weight: 700;
  color: var(--text-muted);
  letter-spacing: 0.02em;
  font-family: var(--font-mono);
}

.run-output-pre.field-value,
.run-output-markdown.field-value {
  max-height: none;
  padding-top: 0;
}

.run-output-pre.field-value {
  padding-bottom: 0.65rem;
}

.run-output-empty {
  margin: 0;
  padding: 0.65rem 0.75rem;
  font-size: var(--text-xs);
  color: var(--text-faint);
  text-align: center;
}

.run-output-pre {
  margin: 0;
  padding: 0.7rem 0.8rem;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-reading);
  max-height: 240px;
  overflow-y: auto;
  background: transparent;
}

.run-output-view.compact .run-output-pre {
  max-height: 200px;
}

.run-output-raw {
  margin: 0;
  border-top: 1px dashed var(--border);
  background: var(--bg-deep);
  padding: 0.35rem 0.65rem 0.55rem;
}

.run-output-raw-label {
  cursor: pointer;
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-muted);
  user-select: none;
  list-style: none;
  letter-spacing: 0.02em;
}

.run-output-raw-label::-webkit-details-marker {
  display: none;
}

.run-output-raw-label::before {
  content: '▸ ';
  display: inline-block;
  color: var(--text-faint);
  transition: transform 0.15s ease;
}

.run-output-raw[open] .run-output-raw-label::before {
  transform: rotate(90deg);
}

.run-output-pre.raw {
  margin-top: 0.4rem;
  padding: 0.55rem 0.65rem;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.55);
  border: 1px solid var(--border);
  max-height: 160px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}

.run-output-markdown {
  padding: 0.7rem 0.8rem;
  font-size: var(--text-sm);
  line-height: 1.55;
  color: var(--text-reading);
  max-height: 240px;
  overflow-x: auto;
  overflow-y: auto;
  background: transparent;
}

.run-output-view.compact .run-output-markdown {
  max-height: 200px;
  font-size: var(--text-xs);
}

.run-output-markdown.field-value {
  padding: 0 0.8rem 0.65rem;
}

.run-output-markdown :deep(p) {
  margin: 0 0 0.5rem;
}

.run-output-markdown :deep(p:last-child) {
  margin-bottom: 0;
}

.run-output-markdown :deep(ol),
.run-output-markdown :deep(ul) {
  margin: 0.3rem 0 0.5rem;
  padding-left: 1.2rem;
}

.run-output-markdown :deep(li) {
  margin: 0.25rem 0;
}

.run-output-markdown :deep(li > p) {
  margin: 0;
}

.run-output-markdown :deep(a) {
  color: var(--text-link);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 2px;
  word-break: break-all;
}

.run-output-markdown :deep(a:not([href])) {
  cursor: auto;
}

.run-output-markdown :deep(a:hover) {
  color: var(--text-link-hover);
}

.run-output-markdown :deep(code) {
  padding: 0.12rem 0.3rem;
  border-radius: 4px;
  background: var(--code-bg);
  color: var(--code-text);
  font-family: var(--font-mono);
  font-size: 0.9em;
}

.run-output-markdown :deep(pre) {
  margin: 0.4rem 0;
  padding: 0.55rem 0.65rem;
  border-radius: 6px;
  background: var(--code-panel-bg);
  border: 1px solid var(--code-panel-border);
  overflow-x: auto;
}

.run-output-markdown :deep(pre code) {
  padding: 0;
  background: transparent;
  color: var(--code-panel-text);
}

.run-output-markdown :deep(strong) {
  color: var(--text-heading);
  font-weight: 600;
}

.run-output-markdown :deep(h1),
.run-output-markdown :deep(h2),
.run-output-markdown :deep(h3) {
  margin: 0.35rem 0 0.45rem;
  font-size: var(--text-sm);
  color: var(--text-heading);
}

.run-output-markdown :deep(table) {
  width: max-content;
  min-width: 100%;
  margin: 0.4rem 0;
  border-collapse: collapse;
  font-size: 0.88em;
}

.run-output-markdown :deep(th),
.run-output-markdown :deep(td) {
  padding: 0.4em 0.65em;
  border: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
  word-break: normal;
  overflow-wrap: break-word;
  white-space: normal;
  min-width: 2.75rem;
}

.run-output-markdown :deep(th) {
  background: var(--bg-deep);
  font-weight: 600;
}

.run-output-markdown :deep(tr:nth-child(even) td) {
  background: rgba(184, 149, 106, 0.06);
}

.run-output-markdown :deep(blockquote) {
  margin: 0.35rem 0;
  padding: 0.35rem 0.65rem;
  border-left: 3px solid var(--border-strong);
  color: var(--text-secondary);
}
</style>

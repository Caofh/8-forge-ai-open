<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowEdge, WorkflowNode, WorkflowNodeRunState } from '@shared/workflow/types'
import {
  collectUpstreamOutputFieldOptions,
  END_OUTPUT_VARIABLES_GROUP,
  getUpstreamNodeIds,
  parseEndOutputParams,
  type WorkflowEndOutputParam,
} from '@shared/workflow/end-output'

interface FieldOption {
  path: string
  preview: string
  sourceLabel?: string
}

const props = defineProps<{
  node: WorkflowNode
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  nodeRunStates?: Record<string, WorkflowNodeRunState> | null
  readonly?: boolean
}>()

const emit = defineEmits<{
  update: [params: WorkflowEndOutputParam[]]
}>()

const { t } = useI18n({ useScope: 'global' })

const openPickerIndex = ref<number | null>(null)

const outputParams = computed(() => parseEndOutputParams(props.node.data.outputParams))

const upstreamNodeIds = computed(() => getUpstreamNodeIds(props.node.id, props.edges))

const upstreamNodes = computed(() =>
  upstreamNodeIds.value
    .map((id) => props.nodes.find((node) => node.id === id))
    .filter((node): node is WorkflowNode => Boolean(node)),
)

const fieldOptions = computed(() =>
  collectUpstreamOutputFieldOptions(
    props.node.id,
    props.nodes,
    props.edges,
    props.nodeRunStates,
  ),
)

const groupedFieldOptions = computed(() => {
  const groups = new Map<string, FieldOption[]>()
  for (const option of fieldOptions.value) {
    const label = formatGroupLabel(option.sourceLabel)
    const list = groups.get(label) ?? []
    list.push(option)
    groups.set(label, list)
  }
  return groups
})

function formatGroupLabel(sourceLabel?: string) {
  if (sourceLabel === END_OUTPUT_VARIABLES_GROUP) {
    return t('workflow.fields.endOutputVariablesGroup')
  }
  return sourceLabel ?? t('workflow.fields.endOutputSourceDefault')
}

const hasUpstream = computed(() => upstreamNodes.value.length > 0)

function updateParams(next: WorkflowEndOutputParam[]) {
  emit('update', next)
}

function addParam() {
  const defaultPath = fieldOptions.value[0]?.path ?? 'last.result'
  const defaultKey = defaultPath.split('.').pop() ?? 'result'
  updateParams([
    ...outputParams.value,
    { key: defaultKey, sourcePath: defaultPath },
  ])
}

function removeParam(index: number) {
  openPickerIndex.value = null
  updateParams(outputParams.value.filter((_, i) => i !== index))
}

function updateParamKey(index: number, key: string) {
  const next = outputParams.value.map((item, i) =>
    i === index ? { ...item, key } : item,
  )
  updateParams(next)
}

function updateParamPath(index: number, sourcePath: string) {
  openPickerIndex.value = null
  const next = outputParams.value.map((item, i) =>
    i === index ? { ...item, sourcePath } : item,
  )
  updateParams(next)
}

function findOption(path: string): FieldOption {
  const found = fieldOptions.value.find((item) => item.path === path)
  if (found) return found
  if (path.startsWith('variables.')) {
    return {
      path,
      preview: '—',
      sourceLabel: END_OUTPUT_VARIABLES_GROUP,
    }
  }
  return {
    path,
    preview: '—',
  }
}

function formatOptionBadge(sourceLabel?: string) {
  if (!sourceLabel) return ''
  return formatGroupLabel(sourceLabel)
}

function hasPreview(preview: string) {
  return Boolean(preview && preview !== '—')
}

function togglePicker(index: number) {
  if (props.readonly) return
  openPickerIndex.value = openPickerIndex.value === index ? null : index
}

function closePicker() {
  openPickerIndex.value = null
}

function onDocumentPointerDown(event: PointerEvent) {
  const target = event.target
  if (!(target instanceof Element)) return
  if (target.closest('.field-picker')) return
  closePicker()
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
})
</script>

<template>
  <section class="end-output-params">
    <header class="end-output-head">
      <h4>{{ t('workflow.fields.endOutputParams') }}</h4>
      <button
        v-if="!readonly"
        type="button"
        class="add-btn"
        :disabled="!hasUpstream"
        @click="addParam"
      >
        {{ t('workflow.fields.endOutputAdd') }}
      </button>
    </header>

    <p class="end-output-hint">{{ t('workflow.fields.endOutputHint') }}</p>

    <p
      v-if="hasUpstream && upstreamNodes.length > 1 && !outputParams.length"
      class="end-output-aggregate-hint"
    >
      {{ t('workflow.fields.endOutputAggregateHint') }}
    </p>

    <p v-if="!hasUpstream" class="end-output-empty">
      {{ t('workflow.fields.endOutputNoUpstream') }}
    </p>

    <p v-else-if="!outputParams.length" class="end-output-empty">
      {{ t('workflow.fields.endOutputEmpty') }}
    </p>

    <article
      v-for="(param, index) in outputParams"
      :key="index"
      class="end-output-card"
    >
      <div class="end-output-card-head">
        <span class="end-output-card-label">{{ t('workflow.fields.endOutputKey') }}</span>
        <button
          v-if="!readonly"
          type="button"
          class="remove-btn"
          :title="t('workflow.fields.endOutputRemove')"
          @click="removeParam(index)"
        >
          ×
        </button>
      </div>

      <input
        class="end-output-key-input"
        :value="param.key"
        type="text"
        :disabled="readonly"
        :placeholder="t('workflow.fields.endOutputKeyPlaceholder')"
        @input="updateParamKey(index, ($event.target as HTMLInputElement).value)"
      />

      <span class="end-output-card-label source-label">{{ t('workflow.fields.endOutputSource') }}</span>

      <div
        class="field-picker"
        :class="{ open: openPickerIndex === index, readonly }"
      >
        <button
          type="button"
          class="field-picker-trigger"
          :disabled="readonly"
          @click="togglePicker(index)"
        >
          <template v-if="findOption(param.sourcePath)">
            <span
              v-if="findOption(param.sourcePath).sourceLabel"
              class="field-picker-badge"
            >
              {{ formatOptionBadge(findOption(param.sourcePath).sourceLabel) }}
            </span>
            <span class="field-picker-main">
              <span class="field-picker-path">{{ findOption(param.sourcePath).path }}</span>
              <span
                v-if="hasPreview(findOption(param.sourcePath).preview)"
                class="field-picker-preview"
              >
                {{ findOption(param.sourcePath).preview }}
              </span>
            </span>
          </template>
          <span class="field-picker-chevron" aria-hidden="true">▾</span>
        </button>

        <div
          v-if="openPickerIndex === index"
          class="field-picker-menu"
          role="listbox"
        >
          <div
            v-for="[groupLabel, options] in groupedFieldOptions"
            :key="groupLabel"
            class="field-picker-group"
          >
            <div class="field-picker-group-label">{{ groupLabel }}</div>
            <button
              v-for="option in options"
              :key="option.path"
              type="button"
              class="field-picker-option"
              :class="{ active: option.path === param.sourcePath }"
              role="option"
              :aria-selected="option.path === param.sourcePath"
              @click="updateParamPath(index, option.path)"
            >
              <span class="field-picker-option-path">{{ option.path }}</span>
              <span
                v-if="hasPreview(option.preview)"
                class="field-picker-option-preview"
              >
                {{ option.preview }}
              </span>
            </button>
          </div>
        </div>
      </div>
    </article>

    <p v-if="hasUpstream && upstreamNodes.length" class="end-output-upstream">
      {{ t('workflow.fields.endOutputUpstream', { label: upstreamNodes.map((node) => node.label).join('、') }) }}
    </p>
  </section>
</template>

<style scoped>
.end-output-params {
  margin-bottom: 0.75rem;
  padding: 0.65rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-deep);
}

.end-output-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.35rem;
}

.end-output-head h4 {
  margin: 0;
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--text-secondary);
  line-height: 1.45;
}

.add-btn {
  padding: 0.2rem 0.5rem;
  font-size: var(--text-2xs);
  box-shadow: none;
}

.add-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.end-output-hint,
.end-output-aggregate-hint,
.end-output-upstream,
.end-output-empty {
  margin: 0 0 0.55rem;
  font-size: var(--text-2xs);
  color: var(--text-faint);
  line-height: 1.45;
}

.end-output-aggregate-hint {
  padding: 0.45rem 0.5rem;
  border-radius: 6px;
  border: 1px solid rgba(184, 149, 106, 0.25);
  background: rgba(184, 149, 106, 0.08);
  color: var(--text-muted);
}

.end-output-empty {
  padding: 0.45rem 0.5rem;
  border-radius: 6px;
  border: 1px dashed var(--border);
  text-align: center;
}

.end-output-card {
  margin-bottom: 0.55rem;
  padding: 0.55rem 0.6rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
}

.end-output-card:last-of-type {
  margin-bottom: 0.65rem;
}

.end-output-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
  margin-bottom: 0.3rem;
}

.end-output-card-label {
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-muted);
}

.end-output-card-label.source-label {
  display: block;
  margin: 0.45rem 0 0.3rem;
}

.end-output-key-input {
  width: 100%;
  padding: 0.4rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  font: inherit;
  font-size: var(--text-xs);
  background: var(--bg-deep);
}

.field-picker {
  position: relative;
}

.field-picker-trigger {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  width: 100%;
  padding: 0.42rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-deep);
  text-align: left;
  box-shadow: none;
  cursor: pointer;
}

.field-picker.open .field-picker-trigger,
.field-picker-trigger:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(184, 149, 106, 0.06);
}

.field-picker-trigger:disabled {
  cursor: default;
  opacity: 0.85;
}

.field-picker-badge {
  flex-shrink: 0;
  margin-top: 0.05rem;
  padding: 0.1rem 0.35rem;
  border-radius: 4px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: var(--text-2xs);
  font-weight: 700;
  line-height: 1.3;
}

.field-picker-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.12rem;
}

.field-picker-path {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-secondary);
  line-height: 1.35;
  word-break: break-all;
}

.field-picker-preview {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.field-picker-chevron {
  flex-shrink: 0;
  margin-top: 0.1rem;
  color: var(--text-faint);
  font-size: 12px;
  transition: transform 0.15s ease;
}

.field-picker.open .field-picker-chevron {
  transform: rotate(180deg);
}

.field-picker-menu {
  position: absolute;
  z-index: 30;
  top: calc(100% + 0.25rem);
  left: 0;
  right: 0;
  max-height: 220px;
  overflow-y: auto;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--surface-raised);
  box-shadow: var(--shadow-raised-sm);
  padding: 0.25rem;
}

.field-picker-group + .field-picker-group {
  margin-top: 0.25rem;
  padding-top: 0.25rem;
  border-top: 1px dashed var(--border);
}

.field-picker-group-label {
  padding: 0.2rem 0.45rem 0.3rem;
  font-size: var(--text-2xs);
  font-weight: 700;
  color: var(--text-faint);
  letter-spacing: 0.02em;
}

.field-picker-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.12rem;
  width: 100%;
  padding: 0.42rem 0.45rem;
  border: none;
  border-radius: 6px;
  background: transparent;
  text-align: left;
  box-shadow: none;
  cursor: pointer;
}

.field-picker-option:hover,
.field-picker-option.active {
  background: rgba(184, 149, 106, 0.1);
}

.field-picker-option.active .field-picker-option-path {
  color: var(--primary-hover);
  font-weight: 600;
}

.field-picker-option-path {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-secondary);
  line-height: 1.35;
  word-break: break-all;
}

.field-picker-option-preview {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.remove-btn {
  flex-shrink: 0;
  width: 1.35rem;
  height: 1.35rem;
  padding: 0;
  border-radius: 4px;
  font-size: 15px;
  line-height: 1;
  color: var(--text-faint);
  box-shadow: none;
}

.remove-btn:hover {
  color: var(--danger);
  background: var(--danger-light);
}
</style>

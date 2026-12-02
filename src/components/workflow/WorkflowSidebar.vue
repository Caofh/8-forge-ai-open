<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { WorkflowMeta } from '@shared/workflow/types'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import WorkflowSampleWorkflows from './WorkflowSampleWorkflows.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'

defineProps<{
  workflows: WorkflowMeta[]
  activeId: string | null
  sampleWorkflowsEnabled?: boolean
}>()

const emit = defineEmits<{
  select: [id: string]
  create: []
  copy: [id: string]
  delete: [id: string]
  imported: [workflowId: string]
}>()

const { t } = useI18n({ useScope: 'global' })
const { tooltip, show: showTooltip, hide: hideTooltip } = useFloatingTooltip()
</script>

<template>
  <aside class="workflow-sidebar">
    <FloatingTooltip :tooltip="tooltip" />

    <section class="workflow-section">
      <div class="workflow-sidebar-head">
        <span>{{ t('workflow.listTitle') }}</span>
        <button
          type="button"
          class="workflow-add-btn"
          :aria-label="t('workflow.createTooltip')"
          @click="emit('create')"
          @mouseenter="showTooltip($event, t('workflow.createTooltip'))"
          @mouseleave="hideTooltip"
        >
          +
        </button>
      </div>

      <div class="workflow-list">
      <div
        v-for="item in workflows"
        :key="item.id"
        class="workflow-list-item"
        :class="{ active: activeId === item.id }"
        role="button"
        tabindex="0"
        @click="emit('select', item.id)"
        @keydown.enter.prevent="emit('select', item.id)"
        @keydown.space.prevent="emit('select', item.id)"
      >
        <span class="workflow-list-name">{{ item.name }}</span>
        <span class="workflow-list-version">v{{ item.version }}</span>
        <button
          type="button"
          class="workflow-list-action workflow-list-copy"
          :aria-label="t('workflow.copyTooltip')"
          @click.stop="emit('copy', item.id)"
          @mouseenter="showTooltip($event, t('workflow.copyTooltip'))"
          @mouseleave="hideTooltip"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M5.5 2.5h7a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 4 11V4a1.5 1.5 0 0 1 1.5-1.5zm0 1.5V11h7V4h-7zM2.5 5.5h1v7.5h7v1h-7a1.5 1.5 0 0 1-1.5-1.5V5.5z"
            />
          </svg>
        </button>
        <button
          type="button"
          class="workflow-list-action workflow-list-delete"
          :aria-label="t('workflow.deleteTooltip')"
          @click.stop="emit('delete', item.id)"
          @mouseenter="showTooltip($event, t('workflow.deleteTooltip'))"
          @mouseleave="hideTooltip"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M4.1 3.5 3.5 4.1 7.4 8l-3.9 3.9.6.6L8 8.6l3.9 3.9.6-.6L8.6 8l3.9-3.9-.6-.6L8 7.4 4.1 3.5z"
            />
          </svg>
        </button>
      </div>
      <p v-if="!workflows.length" class="workflow-empty">{{ t('workflow.empty') }}</p>
      </div>
    </section>

    <WorkflowSampleWorkflows
      :enabled="sampleWorkflowsEnabled"
      @imported="emit('imported', $event)"
    />
  </aside>
</template>

<style scoped>
.workflow-sidebar {
  width: 240px;
  min-width: 0;
  border-right: 1px solid var(--border);
  background: var(--bg-base);
  padding: 0.6rem 0.5rem;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.workflow-section {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.workflow-sidebar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 0.35rem 0.5rem;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-muted);
}

.workflow-add-btn {
  width: 1.5rem;
  height: 1.5rem;
  padding: 0;
  box-shadow: none;
}

.workflow-list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.workflow-list-item {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.5rem 0.55rem;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  text-align: left;
  cursor: pointer;
  box-shadow: none;
}

.workflow-list-item:hover,
.workflow-list-item.active {
  background: rgba(184, 149, 106, 0.08);
  border-color: rgba(184, 149, 106, 0.22);
}

.workflow-list-name {
  flex: 1;
  min-width: 0;
  font-size: var(--text-md);
  font-weight: 600;
  line-height: 1.25rem;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workflow-list-version {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.65rem;
  height: 1.2rem;
  padding: 0 0.35rem;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.03em;
  line-height: 1;
  color: var(--primary-hover);
  background: var(--primary-light);
  border: 1px solid var(--primary-ring);
}

.workflow-list-item.active .workflow-list-version {
  color: var(--text-secondary);
  background: rgba(184, 149, 106, 0.24);
  border-color: var(--primary-ring);
}

.workflow-list-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 1.25rem;
  height: 1.25rem;
  padding: 0;
  border: none;
  line-height: 1;
  color: var(--text-faint);
  background: transparent;
  box-shadow: none;
}

.workflow-list-action:hover:not(:disabled) {
  transform: none;
  box-shadow: none;
  color: var(--text-secondary);
  background: rgba(184, 149, 106, 0.12);
}

.workflow-list-delete:hover:not(:disabled) {
  color: var(--danger);
  background: var(--danger-light);
}

.workflow-list-action svg {
  width: 0.78rem;
  height: 0.78rem;
}

.workflow-empty {
  padding: 1rem 0.5rem;
  text-align: center;
  font-size: var(--text-sm);
  color: var(--text-faint);
}
</style>

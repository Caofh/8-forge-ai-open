<script setup lang="ts">
import { ref, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { useToast } from '@/composables/useToast'
import { usePlatformCapabilities } from '@/composables/usePlatformCapabilities'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import { listWorkflowSamples } from '@shared/workflow/sample-workflows'

const emit = defineEmits<{
  imported: [workflowId: string]
}>()

const props = withDefaults(
  defineProps<{
    enabled?: boolean
  }>(),
  { enabled: true },
)

const { t, te, tm } = useI18n({ useScope: 'global' })
const toast = useToast()
const { tooltip, show: showTooltip, hide: hideTooltip } = useFloatingTooltip()
const caps = usePlatformCapabilities()

const samples = computed(() =>
  listWorkflowSamples(caps.isWindows.value ? 'win32' : undefined),
)
const sectionExpanded = ref(false)
const importingId = ref<string | null>(null)
const sampleWorkflowsTooltip = '几个工作流的示例，便于学习和理解工作流思维。'

function toggleSection() {
  if (!props.enabled) {
    toast.show(t('agent.addModelFirst'), 'info')
    return
  }
  sectionExpanded.value = !sectionExpanded.value
}

function labelFor(key: string) {
  if (!te(key)) return key
  const rawMessage = tm(key)
  return typeof rawMessage === 'string' ? rawMessage : t(key)
}

function formatError(errorValue: unknown) {
  const message =
    errorValue instanceof Error ? errorValue.message : String(errorValue)
  return te(message) ? t(message) : message
}

async function onImport(sampleId: string) {
  if (importingId.value) return
  if (!props.enabled) {
    toast.show(t('agent.addModelFirst'), 'info')
    return
  }
  const sample = samples.value.find((item) => item.id === sampleId)
  if (!sample) return

  importingId.value = sampleId
  try {
    const name = labelFor(sample.nameKey)
    const created = await bridge.workflow.createFromSample(sampleId, name)
    emit('imported', created.id)
    toast.show(t('workflow.sampleWorkflows.imported'), 'success')
  } catch (errorValue) {
    toast.show(formatError(errorValue), 'error')
  } finally {
    importingId.value = null
  }
}
</script>

<template>
  <section class="sample-workflows-section">
    <FloatingTooltip :tooltip="tooltip" />
    <button
      type="button"
      class="sample-workflows-head"
      :class="{ disabled: !enabled, collapsed: !sectionExpanded }"
      :aria-expanded="sectionExpanded"
      :aria-disabled="!enabled"
      @click="toggleSection"
      @mouseenter="showTooltip($event, sampleWorkflowsTooltip)"
      @mouseleave="hideTooltip"
      @focus="showTooltip($event, sampleWorkflowsTooltip)"
      @blur="hideTooltip"
    >
      <span class="sample-workflows-head-main">
        <span class="sample-workflows-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16">
            <path
              fill="currentColor"
              d="M3.25 2.5A1.75 1.75 0 0 0 1.5 4.25v7.5c0 .97.78 1.75 1.75 1.75h9.5c.97 0 1.75-.78 1.75-1.75v-5.5c0-.97-.78-1.75-1.75-1.75H8.34a.75.75 0 0 1-.53-.22L6.53 3a1.75 1.75 0 0 0-1.24-.5H3.25Zm0 1h2.04c.2 0 .39.08.53.22L7.1 5c.33.32.77.5 1.24.5h4.41c.41 0 .75.34.75.75v5.5c0 .41-.34.75-.75.75h-9.5a.75.75 0 0 1-.75-.75v-7.5c0-.41.34-.75.75-.75Zm1.5 5.25a.5.5 0 0 1 .5-.5h5.5a.5.5 0 0 1 0 1h-5.5a.5.5 0 0 1-.5-.5Zm.5 1.75a.5.5 0 0 0 0 1h3.5a.5.5 0 0 0 0-1h-3.5Z"
            />
          </svg>
        </span>
        <span class="sample-workflows-title">{{ t('workflow.sampleWorkflows.title') }}</span>
      </span>
      <span class="sample-workflows-head-side">
        <span class="sample-workflows-count">{{ samples.length }}</span>
        <svg
          class="sample-workflows-chevron"
          viewBox="0 0 16 16"
          aria-hidden="true"
          :class="{ collapsed: !sectionExpanded }"
        >
          <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
        </svg>
      </span>
    </button>

    <Transition name="sample-workflows-collapse">
      <div v-show="sectionExpanded" class="sample-workflows-body">
        <p class="sample-workflows-hint">{{ t('workflow.sampleWorkflows.hint') }}</p>
        <button
          v-for="sample in samples"
          :key="sample.id"
          type="button"
          class="sample-workflow-card"
          :aria-disabled="!enabled"
          :disabled="importingId === sample.id"
          :class="{ disabled: !enabled }"
          @click="onImport(sample.id)"
        >
          <span class="sample-workflow-card-main">
            <strong class="sample-workflow-name">{{ labelFor(sample.nameKey) }}</strong>
            <span class="sample-workflow-desc">{{ labelFor(sample.descKey) }}</span>
          </span>
          <span class="sample-workflow-action">
            {{ importingId === sample.id ? t('common.loading') : t('workflow.sampleWorkflows.use') }}
          </span>
        </button>
      </div>
    </Transition>
  </section>
</template>

<style scoped>
.sample-workflows-section {
  flex-shrink: 0;
  margin-top: 0.55rem;
  padding-top: 0.65rem;
  border-top: 1px solid rgba(158, 142, 122, 0.18);
}

.sample-workflows-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.55rem;
  width: 100%;
  min-height: 2.25rem;
  margin-bottom: 0.5rem;
  padding: 0.32rem 0.42rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 12px;
  background:
    linear-gradient(135deg, rgba(184, 149, 106, 0.14), rgba(255, 255, 255, 0.7)),
    var(--surface-raised);
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.75),
    0 8px 20px rgba(82, 68, 52, 0.06);
}

.sample-workflows-head:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.32);
  background:
    linear-gradient(135deg, rgba(184, 149, 106, 0.2), rgba(255, 255, 255, 0.82)),
    var(--surface-raised);
  color: var(--primary-hover);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.82),
    0 10px 24px rgba(82, 68, 52, 0.08);
  transform: translateY(-1px);
}

.sample-workflows-head.collapsed:not(.disabled) {
  animation: sample-workflows-nudge 5s ease-in-out infinite;
}

.sample-workflows-head.collapsed:not(.disabled):hover,
.sample-workflows-head.collapsed:not(.disabled):focus-visible {
  animation-play-state: paused;
}

.sample-workflows-head:active:not(:disabled) {
  transform: translateY(0);
  box-shadow: var(--shadow-inset-sm);
}

.sample-workflows-head.disabled {
  cursor: not-allowed;
  opacity: 0.58;
}

.sample-workflows-head.disabled:hover {
  border-color: rgba(184, 149, 106, 0.18);
  background:
    linear-gradient(135deg, rgba(184, 149, 106, 0.14), rgba(255, 255, 255, 0.7)),
    var(--surface-raised);
  color: var(--text-secondary);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.75),
    0 8px 20px rgba(82, 68, 52, 0.06);
  transform: none;
}

.sample-workflows-head-main,
.sample-workflows-head-side {
  display: inline-flex;
  align-items: center;
}

.sample-workflows-head-main {
  min-width: 0;
  gap: 0.45rem;
}

.sample-workflows-head-side {
  flex-shrink: 0;
  gap: 0.28rem;
}

.sample-workflows-icon {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.35rem;
  height: 1.35rem;
  border-radius: 9px;
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.16);
  border: 1px solid rgba(184, 149, 106, 0.2);
}

.sample-workflows-icon svg {
  width: 0.86rem;
  height: 0.86rem;
}

.sample-workflows-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-md);
  font-weight: 700;
  letter-spacing: 0.015em;
  color: currentColor;
}

.sample-workflows-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.35rem;
  height: 1.15rem;
  padding: 0 0.34rem;
  border-radius: 999px;
  border: 1px solid rgba(184, 149, 106, 0.26);
  background: rgba(255, 255, 255, 0.64);
  color: var(--primary-hover);
  font-size: 9.5px;
  font-weight: 800;
  line-height: 1;
}

.sample-workflows-chevron {
  flex-shrink: 0;
  width: 0.82rem;
  height: 0.82rem;
  color: currentColor;
  opacity: 0.64;
  transition: transform 0.24s var(--ease-out), opacity 0.24s var(--ease-out);
}

.sample-workflows-chevron.collapsed {
  transform: rotate(-90deg);
}

.sample-workflows-body {
  max-height: min(50vh, 28rem);
  overflow-y: auto;
  padding: 0 0.15rem 0.15rem;
  transform-origin: top center;
}

.sample-workflows-collapse-enter-active,
.sample-workflows-collapse-leave-active {
  max-height: min(50vh, 28rem);
  overflow: hidden;
}

.sample-workflows-collapse-enter-active {
  animation: sample-workflows-open 0.44s var(--ease-spring) both;
}

.sample-workflows-collapse-leave-active {
  animation: sample-workflows-close 0.36s cubic-bezier(0, 0, 0.2, 1) both;
}

.sample-workflows-collapse-enter-from {
  max-height: 0;
  opacity: 0;
  transform: translateY(-0.35rem) scaleY(0.98);
  filter: blur(2px);
}

.sample-workflows-collapse-leave-to {
  max-height: 0;
  opacity: 0;
  transform: translateY(-0.32rem) scaleY(0.96);
  filter: blur(0);
}

.sample-workflows-collapse-enter-to,
.sample-workflows-collapse-leave-from {
  max-height: min(50vh, 28rem);
  opacity: 1;
  transform: translateY(0) scaleY(1);
  filter: blur(0);
}

@keyframes sample-workflows-open {
  0% {
    max-height: 0;
    opacity: 0;
    transform: translateY(-0.45rem) scaleY(0.96);
    filter: blur(2px);
  }

  64% {
    max-height: min(50vh, 28rem);
    opacity: 1;
    transform: translateY(0.18rem) scaleY(1.045);
    filter: blur(0);
  }

  100% {
    max-height: min(50vh, 28rem);
    opacity: 1;
    transform: translateY(0) scaleY(1);
    filter: blur(0);
  }
}

@keyframes sample-workflows-close {
  0% {
    max-height: min(50vh, 28rem);
    opacity: 1;
    transform: translateY(0) scaleY(1);
    filter: blur(0);
  }

  34% {
    max-height: min(50vh, 28rem);
    opacity: 1;
    transform: translateY(0.08rem) scaleY(1.015);
    filter: blur(0);
  }

  72% {
    max-height: 7rem;
    opacity: 0.36;
    transform: translateY(-0.1rem) scaleY(0.985);
    filter: blur(0);
  }

  100% {
    max-height: 0;
    opacity: 0;
    transform: translateY(-0.32rem) scaleY(0.96);
    filter: blur(0);
  }
}

@keyframes sample-workflows-nudge {
  0%,
  9%,
  100% {
    transform: translateY(0) scale(1);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.75),
      0 8px 20px rgba(82, 68, 52, 0.06);
  }

  2% {
    transform: translateY(-0.42rem) scale(1.018);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.84),
      0 16px 28px rgba(82, 68, 52, 0.12);
  }

  4% {
    transform: translateY(0.08rem) scale(0.996);
  }

  6% {
    transform: translateY(-0.22rem) scale(1.01);
  }
}

@media (prefers-reduced-motion: reduce) {
  .sample-workflows-head.collapsed:not(.disabled) {
    animation: none;
  }
}

.sample-workflows-hint {
  margin: 0 0 0.45rem;
  padding: 0 0.2rem;
  font-size: var(--text-xs);
  line-height: 1.45;
  color: var(--text-faint);
}

.sample-workflow-card {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.45rem;
  width: 100%;
  margin-bottom: 0.35rem;
  padding: 0.5rem 0.55rem;
  border: 1px solid rgba(74, 98, 136, 0.18);
  border-radius: 8px;
  background: linear-gradient(
    160deg,
    rgba(74, 98, 136, 0.06) 0%,
    rgba(255, 255, 255, 0.62) 100%
  );
  text-align: left;
  cursor: pointer;
  box-shadow: none;
}

.sample-workflow-card:hover:not(:disabled) {
  border-color: rgba(74, 98, 136, 0.32);
  background: linear-gradient(
    160deg,
    rgba(74, 98, 136, 0.1) 0%,
    rgba(255, 255, 255, 0.78) 100%
  );
  transform: none;
}

.sample-workflow-card:disabled {
  opacity: 0.7;
  cursor: wait;
}

.sample-workflow-card.disabled {
  cursor: not-allowed;
  opacity: 0.58;
}

.sample-workflow-card.disabled:hover {
  border-color: rgba(74, 98, 136, 0.18);
  background: linear-gradient(
    160deg,
    rgba(74, 98, 136, 0.06) 0%,
    rgba(255, 255, 255, 0.62) 100%
  );
}

.sample-workflow-card-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.18rem;
}

.sample-workflow-name {
  font-size: var(--text-xs);
  font-weight: 700;
  line-height: 1.35;
  color: #4a6288;
}

.sample-workflow-desc {
  font-size: var(--text-xs);
  line-height: 1.45;
  color: var(--text-faint);
}

.sample-workflow-action {
  flex-shrink: 0;
  padding: 0.12rem 0.4rem;
  border-radius: 999px;
  background: rgba(74, 98, 136, 0.1);
  border: 1px solid rgba(74, 98, 136, 0.18);
  font-size: var(--text-2xs);
  font-weight: 600;
  line-height: 1.3;
  color: #4a6288;
}
</style>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  versions: number[]
  latestVersion: number | null
  value: number
}>()

const emit = defineEmits<{
  select: [version: number]
}>()

const { t } = useI18n({ useScope: 'global' })

const showMenu = ref(false)
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)

const isViewingLatest = computed(
  () => props.latestVersion != null && props.value === props.latestVersion,
)

function isLatestVersion(version: number) {
  return props.latestVersion != null && version === props.latestVersion
}

function toggleMenu() {
  showMenu.value = !showMenu.value
  if (!showMenu.value) triggerRef.value?.blur()
}

function selectVersion(version: number) {
  emit('select', version)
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
  <div ref="rootRef" class="workflow-version-picker">
    <button
      ref="triggerRef"
      type="button"
      class="workflow-version-trigger"
      :class="{ open: showMenu, history: !isViewingLatest }"
      :aria-expanded="showMenu"
      aria-haspopup="listbox"
      :aria-label="t('workflow.versionSelect')"
      @click.stop="toggleMenu"
    >
      <span class="workflow-version-badge">v{{ value }}</span>
      <span v-if="isViewingLatest" class="workflow-version-latest-tag">
        {{ t('workflow.latestVersion') }}
      </span>
      <svg
        class="workflow-version-chevron"
        :class="{ open: showMenu }"
        viewBox="0 0 16 16"
        aria-hidden="true"
      >
        <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
      </svg>
    </button>

    <Transition name="workflow-version-menu">
      <div v-if="showMenu" class="workflow-version-menu" role="listbox">
        <button
          v-for="version in versions"
          :key="version"
          type="button"
          class="workflow-version-option"
          :class="{ active: value === version }"
          role="option"
          :aria-selected="value === version"
          @click="selectVersion(version)"
        >
          <span class="workflow-version-option-main">
            <span
              class="workflow-version-badge"
              :class="{ muted: !isLatestVersion(version) }"
            >
              v{{ version }}
            </span>
            <span v-if="isLatestVersion(version)" class="workflow-version-latest-tag">
              {{ t('workflow.latestVersion') }}
            </span>
          </span>
          <svg
            v-if="value === version"
            class="workflow-version-check"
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
.workflow-version-picker {
  position: relative;
  flex-shrink: 0;
}

.workflow-version-trigger {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.28rem 0.45rem 0.28rem 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.32);
  border-radius: 999px;
  background: linear-gradient(145deg, var(--surface-raised) 0%, var(--bg) 100%);
  color: var(--text);
  cursor: pointer;
  box-shadow: var(--shadow-raised-sm);
  transition:
    transform var(--transition-fast),
    box-shadow var(--transition-normal),
    border-color var(--transition-fast),
    background var(--transition-normal);
}

.workflow-version-trigger:hover {
  transform: translateY(-1px);
  border-color: var(--primary-ring);
}

.workflow-version-trigger.open,
.workflow-version-trigger:focus-visible {
  border-color: var(--primary-ring);
  /* box-shadow: var(--shadow-inset-sm), 0 0 0 2px var(--primary-ring); */
  outline: none;
}

.workflow-version-trigger.history {
  border-color: rgba(158, 142, 122, 0.45);
  background: rgba(158, 142, 122, 0.08);
}

.workflow-version-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.75rem;
  height: 1.25rem;
  padding: 0 0.4rem;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.03em;
  line-height: 1;
  color: var(--primary-hover);
  background: var(--primary-light);
  border: 1px solid var(--primary-ring);
}

.workflow-version-badge.muted {
  color: var(--text-muted);
  background: rgba(158, 142, 122, 0.1);
  border-color: rgba(158, 142, 122, 0.22);
}

.workflow-version-latest-tag {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--primary-hover);
  white-space: nowrap;
}

.workflow-version-chevron {
  flex-shrink: 0;
  width: 0.72rem;
  height: 0.72rem;
  margin-left: 0.05rem;
  color: var(--text-muted);
  transition: transform 0.2s var(--ease-out);
}

.workflow-version-chevron.open {
  transform: rotate(180deg);
}

.workflow-version-menu {
  position: absolute;
  top: calc(100% + 0.4rem);
  left: 0;
  z-index: 60;
  min-width: 11rem;
  max-height: 16rem;
  overflow-y: auto;
  padding: 0.35rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.workflow-version-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem;
  width: 100%;
  padding: 0.45rem 0.5rem;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
  box-shadow: none;
  transition:
    background 0.15s var(--ease-out),
    color 0.15s var(--ease-out);
}

.workflow-version-option:hover {
  background: var(--primary-light);
}

.workflow-version-option.active {
  background: rgba(184, 149, 106, 0.16);
}

.workflow-version-option-main {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  min-width: 0;
}

.workflow-version-check {
  flex-shrink: 0;
  width: 0.85rem;
  height: 0.85rem;
  color: var(--primary);
}

.workflow-version-menu-enter-active,
.workflow-version-menu-leave-active {
  transition:
    opacity 0.18s var(--ease-out),
    transform 0.18s var(--ease-spring);
}

.workflow-version-menu-enter-from,
.workflow-version-menu-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(0.97);
}
</style>

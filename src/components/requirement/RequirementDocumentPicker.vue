<script setup lang="ts">
/**
 * 「关联文档」选择弹窗。
 *
 * 候选来自主进程 `requirement:list-candidate-documents`：文档库的全部文档，按空间分组。
 * 需求正文适合写「要做什么」，而方案、评审记录、接口约定通常已经在「文档-写作」里写好了，
 * 关联过来就能从需求一键跳过去，不必复制粘贴。
 *
 * 与「绑定会话」同款规则：已关联的置灰不可再勾选；支持按标题 / 空间名过滤。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import type { RequirementCandidateDocumentGroup } from '@shared/requirements/types'

const props = defineProps<{ requirementId: string }>()
const emit = defineEmits<{
  close: []
  /** 只传 `{ documentId, spaceId }` 纯对象数组，Proxy 过不了 ipc 的结构化克隆 */
  confirm: [documents: Array<{ documentId: string; spaceId: string }>]
}>()

const i18n = useI18n({ useScope: 'global' })
const { t } = i18n

const groups = ref<RequirementCandidateDocumentGroup[]>([])
const loading = ref(true)
const loadError = ref('')
const keyword = ref('')
const selected = ref<string[]>([])
const searchInput = ref<HTMLInputElement | null>(null)

const selectedSet = computed(() => new Set(selected.value))

/** 文档 id → 所属空间 id，勾选后要一起回传（留档「绑定当时的位置」）。 */
const spaceOf = computed(() => {
  const map = new Map<string, string>()
  for (const group of groups.value) {
    for (const doc of group.documents) map.set(doc.documentId, group.spaceId)
  }
  return map
})

const filteredGroups = computed(() => {
  const text = keyword.value.trim().toLowerCase()
  return groups.value
    .map((group) => ({
      ...group,
      documents: group.documents.filter((doc) => {
        if (!text) return true
        return doc.title.toLowerCase().includes(text) || group.spaceName.toLowerCase().includes(text)
      }),
    }))
    .filter((group) => group.documents.length > 0)
})

const totalDocumentCount = computed(() =>
  groups.value.reduce((sum, group) => sum + group.documents.length, 0),
)

async function load() {
  if (!isIpcAvailable()) {
    loading.value = false
    loadError.value = t('requirement.desktopOnly')
    return
  }
  loading.value = true
  loadError.value = ''
  try {
    groups.value = await bridge.requirement.listCandidateDocuments(props.requirementId)
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : String(error)
  } finally {
    loading.value = false
  }
}

function toggle(documentId: string, bound: boolean) {
  if (bound) return
  selected.value = selectedSet.value.has(documentId)
    ? selected.value.filter((id) => id !== documentId)
    : [...selected.value, documentId]
}

function confirm() {
  if (!selected.value.length) return
  emit(
    'confirm',
    selected.value.map((documentId) => ({ documentId, spaceId: spaceOf.value.get(documentId) ?? '' })),
  )
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.stopPropagation()
    emit('close')
  }
}

onMounted(async () => {
  await load()
  await nextTick()
  searchInput.value?.focus()
  window.addEventListener('keydown', handleKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown)
})
</script>

<template>
  <div class="req-doc-mask" @click.self="emit('close')">
    <div class="req-doc-picker" role="dialog" aria-modal="true">
      <header class="req-doc-head">
        <div>
          <h3>{{ t('requirement.documentPickerTitle') }}</h3>
          <p>{{ t('requirement.documentPickerSubtitle', { count: totalDocumentCount }) }}</p>
        </div>
        <button type="button" class="req-doc-close" :aria-label="t('requirement.close')" @click="emit('close')">
          ×
        </button>
      </header>

      <div class="req-doc-search">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="7" cy="7" r="4.3" />
          <path d="m10.2 10.2 3 3" />
        </svg>
        <input
          ref="searchInput"
          v-model="keyword"
          type="text"
          :placeholder="t('requirement.documentPickerSearchPlaceholder')"
        />
        <button v-if="keyword" type="button" class="req-doc-search-clear" @click="keyword = ''">×</button>
      </div>

      <div class="req-doc-body">
        <p v-if="loading" class="req-doc-hint">{{ t('requirement.loading') }}</p>
        <p v-else-if="loadError" class="req-doc-hint is-error">{{ loadError }}</p>
        <p v-else-if="!filteredGroups.length" class="req-doc-hint">
          {{ totalDocumentCount ? t('requirement.documentPickerNoMatch') : t('requirement.documentPickerNoDocument') }}
        </p>
        <div v-for="group in filteredGroups" :key="group.spaceId" class="req-doc-group">
          <div class="req-doc-group-head">
            <span class="req-doc-space">{{ group.spaceName }}</span>
            <em>{{ t('requirement.sessionCount', { count: group.documents.length }) }}</em>
          </div>
          <label
            v-for="doc in group.documents"
            :key="doc.documentId"
            class="req-doc-row"
            :class="{ 'is-bound': doc.bound }"
          >
            <input
              type="checkbox"
              :checked="doc.bound || selectedSet.has(doc.documentId)"
              :disabled="doc.bound"
              @change="toggle(doc.documentId, doc.bound)"
            />
            <span class="req-doc-row-main">
              <span class="req-doc-title">{{ doc.title || t('requirement.untitledDocument') }}</span>
              <span class="req-doc-sub">
                <em v-if="doc.bound" class="req-doc-tag">{{ t('requirement.documentBound') }}</em>
                <span>{{ t('requirement.charCount', { count: doc.charCount }) }}</span>
              </span>
            </span>
          </label>
        </div>
      </div>

      <footer class="req-doc-foot">
        <span class="req-doc-selected">{{ t('requirement.pickerSelected', { count: selected.length }) }}</span>
        <div class="req-doc-actions">
          <button type="button" class="req-doc-btn" @click="emit('close')">
            {{ t('requirement.cancel') }}
          </button>
          <button type="button" class="req-doc-btn is-primary" :disabled="!selected.length" @click="confirm">
            {{ t('requirement.confirmBind') }}
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.req-doc-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  background: rgba(38, 34, 30, 0.32);
  backdrop-filter: blur(2px);
}

.req-doc-picker {
  display: flex;
  flex-direction: column;
  width: min(520px, 100%);
  max-height: min(620px, 86vh);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}

.req-doc-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.1rem 0.6rem;
}

.req-doc-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: var(--text-lg);
  font-weight: 800;
}

.req-doc-head p {
  margin: 0.2rem 0 0;
  color: var(--text-faint);
  font-size: 11px;
}

.req-doc-close {
  flex: 0 0 auto;
  width: 1.6rem;
  height: 1.6rem;
  border: none;
  border-radius: 0.4rem;
  background: transparent;
  color: var(--text-faint);
  font-size: 1.1rem;
  line-height: 1;
  padding: 0;
}

.req-doc-close:hover {
  background: var(--bg-deep);
  color: var(--text-heading);
}

.req-doc-search {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin: 0 1.1rem 0.6rem;
  padding: 0.34rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 0.6rem;
  background: var(--bg-base);
}

.req-doc-search svg {
  width: 0.85rem;
  height: 0.85rem;
  flex: 0 0 auto;
  fill: none;
  stroke: var(--text-faint);
  stroke-width: 1.6;
  stroke-linecap: round;
}

.req-doc-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--text);
  font-size: var(--text-sm);
  outline: none;
}

.req-doc-search-clear {
  border: none;
  background: transparent;
  color: var(--text-faint);
  font-size: 0.95rem;
  line-height: 1;
}

.req-doc-body {
  flex: 1;
  min-height: 0;
  padding: 0 0.8rem 0.6rem;
  overflow-y: auto;
}

.req-doc-hint {
  margin: 1.2rem 0.4rem;
  color: var(--text-faint);
  font-size: var(--text-sm);
  line-height: 1.7;
  text-align: center;
}

.req-doc-hint.is-error {
  color: var(--danger);
}

.req-doc-group + .req-doc-group {
  margin-top: 0.5rem;
}

.req-doc-group-head {
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
  padding: 0.35rem 0.35rem 0.25rem;
}

.req-doc-space {
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.04em;
}

.req-doc-group-head em {
  color: var(--text-faint);
  font-style: normal;
  font-size: 11px;
}

.req-doc-row {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  padding: 0.42rem 0.45rem;
  border-radius: 0.5rem;
  cursor: pointer;
}

.req-doc-row:hover {
  background: var(--bg-deep);
}

.req-doc-row.is-bound {
  cursor: default;
  opacity: 0.65;
}

.req-doc-row input {
  margin-top: 0.18rem;
  accent-color: var(--primary);
}

.req-doc-row-main {
  flex: 1;
  min-width: 0;
}

.req-doc-title {
  display: block;
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.req-doc-sub {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin-top: 0.1rem;
  color: var(--text-faint);
  font-size: 11px;
}

.req-doc-tag {
  padding: 0.02rem 0.3rem;
  border-radius: 0.28rem;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-style: normal;
  font-weight: 700;
}

.req-doc-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
  padding: 0.7rem 1.1rem;
  border-top: 1px solid var(--border);
  background: var(--surface);
}

.req-doc-selected {
  color: var(--text-faint);
  font-size: var(--text-2xs);
}

.req-doc-actions {
  display: flex;
  gap: 0.45rem;
}

.req-doc-btn {
  padding: 0.36rem 0.8rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.55rem;
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 700;
}

.req-doc-btn:hover {
  border-color: var(--primary);
  color: var(--primary-hover);
}

.req-doc-btn.is-primary {
  border-color: var(--primary);
  background: var(--primary);
  color: #fff;
}

.req-doc-btn.is-primary:disabled {
  border-color: var(--border);
  background: var(--bg-deep);
  color: var(--text-faint);
  cursor: not-allowed;
}
</style>

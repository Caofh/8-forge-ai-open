<script setup lang="ts">
/**
 * 「绑定会话」选择弹窗。
 *
 * 候选来自主进程 `requirement:list-candidate-sessions`：**全部项目**的主会话，
 * 按「未归档 / 已归档」两个页签分开，且**过滤与分页都在主进程完成**。
 * 这样用户不必先切项目才能挂上另一边的会话 —— 一个需求本来就可能横跨前端仓、
 * 后端仓和文档仓；会话总量到几百条时也不会把整份列表塞进内存里慢慢滚。
 *
 * 四条可见规则：
 *  - 已绑定的会话置灰且不可再勾选（避免「点了没反应」）；
 *  - 已归档的会话可以勾选（把历史会话挂回需求留个出处），绑进需求后它在详情里只读；
 *  - 勾选跨页签 / 跨页保留：`selected` 是独立于当前页的集合，翻页不会丢失已选项；
 *  - 关键字对两个页签同时生效，页签角标显示的是同一关键字下的命中数。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import { translateSessionTitle } from '@/i18n/utils/translate'
import type {
  RequirementCandidateSession,
  RequirementSessionArchiveTab,
} from '@shared/requirements/types'

const props = defineProps<{ requirementId: string }>()
const emit = defineEmits<{
  close: []
  /** 只传纯字符串数组：Proxy 数组交给 ipc 会在结构化克隆时抛错 */
  confirm: [sessionIds: string[]]
}>()

const i18n = useI18n({ useScope: 'global' })
const { t } = i18n

const PAGE_SIZE = 20

const sessions = ref<RequirementCandidateSession[]>([])
const activeTab = ref<RequirementSessionArchiveTab>('active')
const page = ref(1)
const total = ref(0)
const activeTotal = ref(0)
const archivedTotal = ref(0)
const loading = ref(true)
const loadError = ref('')
const keyword = ref('')
const selected = ref<string[]>([])
const searchInput = ref<HTMLInputElement | null>(null)

const selectedSet = computed(() => new Set(selected.value))

const pageCount = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))

/** 会话默认标题存的是 i18n key（`agent.newChat`），渲染前翻译成当前语言。 */
function sessionTitleOf(title: string) {
  if (!title) return ''
  return translateSessionTitle(i18n, title)
}

const TABS = computed<Array<{ key: RequirementSessionArchiveTab; label: string; count: number }>>(() => [
  { key: 'active', label: t('requirement.pickerTabActive'), count: activeTotal.value },
  { key: 'archived', label: t('requirement.pickerTabArchived'), count: archivedTotal.value },
])

let requestSeq = 0

/**
 * 拉当前页。所有参数现拼成**新对象**再交给桥接层：
 * 直接把 `keyword.value` 等响应式值组成对象传下去会被 ipc 克隆拒绝。
 */
async function load() {
  if (!isIpcAvailable()) {
    loading.value = false
    loadError.value = t('requirement.desktopOnly')
    return
  }
  const seq = ++requestSeq
  loading.value = true
  loadError.value = ''
  try {
    const result = await bridge.requirement.listCandidateSessions({
      requirementId: props.requirementId,
      keyword: keyword.value.trim(),
      tab: activeTab.value,
      page: page.value,
      pageSize: PAGE_SIZE,
    })
    // 慢响应后到会把新结果覆盖掉（打字快 + 翻页时会出现），按序号丢弃过期响应。
    if (seq !== requestSeq) return
    sessions.value = result.sessions
    total.value = result.total
    page.value = result.page
    activeTotal.value = result.activeTotal
    archivedTotal.value = result.archivedTotal
  } catch (error) {
    if (seq !== requestSeq) return
    loadError.value = error instanceof Error ? error.message : String(error)
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

/** 关键字防抖：每敲一个字都发一次 IPC 会拖慢输入（尤其会话量大时）。 */
let searchTimer: ReturnType<typeof setTimeout> | undefined
watch(keyword, () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    page.value = 1
    void load()
  }, 220)
})

function switchTab(tab: RequirementSessionArchiveTab) {
  if (activeTab.value === tab) return
  activeTab.value = tab
  page.value = 1
  void load()
}

function goPage(next: number) {
  const target = Math.min(pageCount.value, Math.max(1, next))
  if (target === page.value) return
  page.value = target
  void load()
}

function toggle(sessionId: string, bound: boolean) {
  if (bound) return
  selected.value = selectedSet.value.has(sessionId)
    ? selected.value.filter((id) => id !== sessionId)
    : [...selected.value, sessionId]
}

function confirm() {
  if (!selected.value.length) return
  // 展开成普通数组再 emit：`selected` 是 ref 里的数组，直接传下去会被 ipc 克隆拒绝
  // （报错 `An object could not be cloned`）—— 这正是上一版点击「绑定」失败的原因。
  emit('confirm', [...selected.value])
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
  clearTimeout(searchTimer)
  window.removeEventListener('keydown', handleKeydown)
})
</script>

<template>
  <div class="req-picker-mask" @click.self="emit('close')">
    <div class="req-picker" role="dialog" aria-modal="true">
      <header class="req-picker-head">
        <div>
          <h3>{{ t('requirement.pickerTitle') }}</h3>
          <p>{{ t('requirement.pickerSubtitle', { count: activeTotal + archivedTotal }) }}</p>
        </div>
        <button type="button" class="req-picker-close" :aria-label="t('requirement.close')" @click="emit('close')">
          ×
        </button>
      </header>

      <div class="req-picker-search">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="7" cy="7" r="4.3" />
          <path d="m10.2 10.2 3 3" />
        </svg>
        <input
          ref="searchInput"
          v-model="keyword"
          type="text"
          :placeholder="t('requirement.pickerSearchPlaceholder')"
        />
        <button
          v-if="keyword"
          type="button"
          class="req-picker-search-clear"
          :aria-label="t('requirement.clearSearch')"
          @click="keyword = ''"
        >×</button>
      </div>

      <div class="req-picker-tabs" role="tablist">
        <button
          v-for="tab in TABS"
          :key="tab.key"
          type="button"
          role="tab"
          class="req-picker-tab"
          :class="{ active: activeTab === tab.key }"
          :aria-selected="activeTab === tab.key"
          @click="switchTab(tab.key)"
        >
          {{ tab.label }}
          <em>{{ tab.count }}</em>
        </button>
      </div>

      <div class="req-picker-body">
        <p v-if="loadError" class="req-picker-hint is-error">{{ loadError }}</p>
        <p v-else-if="loading && !sessions.length" class="req-picker-hint">{{ t('requirement.loading') }}</p>
        <p v-else-if="!sessions.length" class="req-picker-hint">
          {{ keyword ? t('requirement.pickerNoMatch') : activeTab === 'archived'
            ? t('requirement.pickerNoArchived')
            : t('requirement.pickerNoSession') }}
        </p>
        <template v-else>
          <label
            v-for="session in sessions"
            :key="session.sessionId"
            class="req-picker-row"
            :class="{ 'is-bound': session.bound, 'is-archived': session.archived }"
          >
            <input
              type="checkbox"
              :checked="session.bound || selectedSet.has(session.sessionId)"
              :disabled="session.bound"
              @change="toggle(session.sessionId, session.bound)"
            />
            <span class="req-picker-row-main">
              <span class="req-picker-session-title">
                {{ sessionTitleOf(session.title) || t('requirement.untitledSession') }}
              </span>
              <span class="req-picker-session-sub">
                <em v-if="session.bound" class="req-picker-tag is-bound">{{ t('requirement.pickerBound') }}</em>
                <em v-if="session.archived" class="req-picker-tag is-archived">{{ t('requirement.archived') }}</em>
                <span class="req-picker-project">{{ session.projectName || t('requirement.projectUnknown') }}</span>
                <span>{{ t('requirement.messageCount', { count: session.messageCount }) }}</span>
              </span>
            </span>
          </label>
        </template>
      </div>

      <div v-if="pageCount > 1" class="req-picker-pager">
        <button type="button" class="req-picker-page-btn" :disabled="page <= 1" @click="goPage(page - 1)">
          ‹
        </button>
        <span class="req-picker-page-info">{{ t('requirement.pickerPage', { page, pages: pageCount }) }}</span>
        <button
          type="button"
          class="req-picker-page-btn"
          :disabled="page >= pageCount"
          @click="goPage(page + 1)"
        >
          ›
        </button>
        <span class="req-picker-page-total">{{ t('requirement.pickerTotal', { count: total }) }}</span>
      </div>

      <footer class="req-picker-foot">
        <span class="req-picker-selected">
          {{ t('requirement.pickerSelected', { count: selected.length }) }}
        </span>
        <div class="req-picker-actions">
          <button type="button" class="req-picker-btn" @click="emit('close')">
            {{ t('requirement.cancel') }}
          </button>
          <button
            type="button"
            class="req-picker-btn is-primary"
            :disabled="!selected.length"
            @click="confirm"
          >
            {{ t('requirement.confirmBind') }}
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.req-picker-mask {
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

.req-picker {
  display: flex;
  flex-direction: column;
  width: min(560px, 100%);
  max-height: min(660px, 88vh);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}

.req-picker-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.1rem 0.6rem;
}

.req-picker-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: var(--text-lg);
  font-weight: 800;
}

.req-picker-head p {
  margin: 0.2rem 0 0;
  color: var(--text-faint);
  font-size: 11px;
}

.req-picker-close {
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

.req-picker-close:hover {
  background: var(--bg-deep);
  color: var(--text-heading);
}

.req-picker-search {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin: 0 1.1rem 0.6rem;
  padding: 0.34rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 0.6rem;
  background: var(--bg-base);
}

.req-picker-search svg {
  width: 0.85rem;
  height: 0.85rem;
  flex: 0 0 auto;
  fill: none;
  stroke: var(--text-faint);
  stroke-width: 1.6;
  stroke-linecap: round;
}

.req-picker-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--text);
  font-size: var(--text-sm);
  outline: none;
}

.req-picker-search-clear {
  border: none;
  background: transparent;
  color: var(--text-faint);
  font-size: 0.95rem;
  line-height: 1;
}

/* 页签：未归档 / 已归档 —— 与需求详情里「已归档仅展示」的语义对应 */
.req-picker-tabs {
  display: flex;
  gap: 0.3rem;
  margin: 0 1.1rem 0.5rem;
  padding: 0.2rem;
  border-radius: 0.6rem;
  background: var(--bg-deep);
}

.req-picker-tab {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.3rem;
  padding: 0.3rem 0.5rem;
  border: none;
  border-radius: 0.48rem;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 700;
}

.req-picker-tab em {
  color: var(--text-faint);
  font-style: normal;
  font-weight: 600;
  font-size: 11px;
}

.req-picker-tab.active {
  background: var(--surface-raised);
  box-shadow: var(--shadow-raised-sm);
  color: var(--text-heading);
}

.req-picker-tab.active em {
  color: var(--primary-hover);
}

.req-picker-body {
  flex: 1;
  min-height: 0;
  padding: 0 0.8rem 0.4rem;
  overflow-y: auto;
}

.req-picker-hint {
  margin: 1.2rem 0.4rem;
  color: var(--text-faint);
  font-size: var(--text-sm);
  line-height: 1.7;
  text-align: center;
}

.req-picker-hint.is-error {
  color: var(--danger);
}

.req-picker-row {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  padding: 0.42rem 0.45rem;
  border-radius: 0.5rem;
  cursor: pointer;
}

.req-picker-row:hover {
  background: var(--bg-deep);
}

.req-picker-row.is-bound {
  cursor: default;
  opacity: 0.65;
}

.req-picker-row.is-archived .req-picker-session-title {
  color: var(--text-muted);
}

.req-picker-row input {
  margin-top: 0.18rem;
  accent-color: var(--primary);
}

.req-picker-row-main {
  flex: 1;
  min-width: 0;
}

.req-picker-session-title {
  display: block;
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.req-picker-session-sub {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.1rem;
  color: var(--text-faint);
  font-size: 11px;
}

.req-picker-project {
  max-width: 12rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--primary-hover);
  font-weight: 700;
}

.req-picker-tag {
  padding: 0.02rem 0.3rem;
  border-radius: 0.28rem;
  font-style: normal;
  font-weight: 700;
}

.req-picker-tag.is-bound {
  background: var(--primary-light);
  color: var(--primary-hover);
}

.req-picker-tag.is-archived {
  background: rgba(133, 124, 114, 0.18);
  color: var(--text-muted);
}

.req-picker-pager {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.45rem 1.1rem;
  border-top: 1px solid var(--border);
  color: var(--text-faint);
  font-size: 11px;
}

.req-picker-page-btn {
  width: 1.5rem;
  height: 1.5rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.4rem;
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: 0.85rem;
  line-height: 1;
}

.req-picker-page-btn:hover:not(:disabled) {
  border-color: var(--primary);
  color: var(--primary-hover);
}

.req-picker-page-btn:disabled {
  color: var(--text-faint);
  opacity: 0.5;
  cursor: not-allowed;
}

.req-picker-page-info {
  color: var(--text-secondary);
  font-weight: 700;
}

.req-picker-page-total {
  margin-left: auto;
}

.req-picker-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
  padding: 0.7rem 1.1rem;
  border-top: 1px solid var(--border);
  background: var(--surface);
}

.req-picker-selected {
  color: var(--text-faint);
  font-size: var(--text-2xs);
}

.req-picker-actions {
  display: flex;
  gap: 0.45rem;
}

.req-picker-btn {
  padding: 0.36rem 0.8rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.55rem;
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 700;
}

.req-picker-btn:hover {
  border-color: var(--primary);
  color: var(--primary-hover);
}

.req-picker-btn.is-primary {
  border-color: var(--primary);
  background: var(--primary);
  color: #fff;
}

.req-picker-btn.is-primary:disabled {
  border-color: var(--border);
  background: var(--bg-deep);
  color: var(--text-faint);
  cursor: not-allowed;
}
</style>

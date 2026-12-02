<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import SkillDeleteIcon from '@/components/agent/SkillDeleteIcon.vue'
import SkillImportDialog from '@/components/agent/SkillImportDialog.vue'
import SkillViewIcon from '@/components/agent/SkillViewIcon.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import { translateError } from '@/i18n/utils/translate'
import type { SkillDetail, SkillImportResult, SkillMeta } from '@shared/agents/skill-types'

/** 主入口路径的默认值：skill 目录下的 SKILL.md，也是输入框的占位提示。 */
const DEFAULT_SKILL_ENTRY = 'SKILL.md'

const emit = defineEmits<{
  saved: []
}>()

const { t, te } = useI18n({ useScope: 'global' })
const { tooltip: viewTooltip, show: showViewTooltip, hide: hideViewTooltip } = useFloatingTooltip()

const loading = ref(false)
const saving = ref(false)
const importing = ref(false)
const importOpen = ref(false)
const error = ref('')
const success = ref('')
const skillsDir = ref('')
const skills = ref<SkillMeta[]>([])
const enabledIds = ref<string[]>([])
const draftEnabledIds = ref<string[]>([])
const searchQuery = ref('')

const detailOpen = ref(false)
const detailLoading = ref(false)
const detailSkill = ref<SkillDetail | null>(null)
const detailEditing = ref(false)
const detailDraft = ref({ name: '', description: '', content: '' })

/**
 * 主入口路径输入框的草稿值（按 skill id 记录）。
 *
 * 这个输入框常驻可编辑，值统一从 `entryDrafts` 派生：没编辑过时显示列表返回的实际
 * 主入口路径（默认 `SKILL.md`），用户敲字时只改草稿，回车 / 失焦才真正落盘。
 */
const entryDrafts = ref<Record<string, string>>({})
/** 正在保存主入口路径的 skill id（禁用这些行的输入框，避免连改连发请求）。 */
const entrySavingIds = ref<string[]>([])

function isEntrySaving(id: string) {
  return entrySavingIds.value.includes(id)
}

function entryValue(skill: SkillMeta) {
  return entryDrafts.value[skill.id] ?? skill.entryPath ?? DEFAULT_SKILL_ENTRY
}

function onEntryInput(id: string, event: Event) {
  const value = (event.target as HTMLInputElement).value
  entryDrafts.value = { ...entryDrafts.value, [id]: value }
}

function clearEntryDraft(id: string) {
  if (!(id in entryDrafts.value)) return
  const next = { ...entryDrafts.value }
  delete next[id]
  entryDrafts.value = next
}

function resetEntryDraft(skill: SkillMeta) {
  // 直接丢掉草稿即可：模板上是 :value 绑定，草稿移除后会自动回落到当前生效的主入口
  clearEntryDraft(skill.id)
}

/**
 * 提交主入口路径。
 *
 * 空值 = 「恢复默认」：交给主进程解析回默认的 SKILL.md（根目录缺失时会自动落到
 * 目录里搜到的那一份），因此这里不做前端的默认值补全。
 * 成功后重新拉列表与详情，让「查看详情」展示新的入口文件内容。
 */
async function commitEntryPath(skill: SkillMeta) {
  const draft = entryDrafts.value[skill.id]
  // 只挡同一个 skill 的重复提交：主进程写记录是同步串行的，
  // 若用全局互斥，用户在 A 行改完立刻去改 B 行时 B 的提交会被吞掉。
  if (draft === undefined || isEntrySaving(skill.id)) return
  const current = skill.entryPath ?? DEFAULT_SKILL_ENTRY
  const next = draft.trim()
  if (next === current) {
    resetEntryDraft(skill)
    return
  }

  entrySavingIds.value = [...entrySavingIds.value, skill.id]
  error.value = ''
  success.value = ''
  try {
    const updated = await bridge.agent.setSkillEntryPath(skill.id, next)
    clearEntryDraft(skill.id)
    await reloadSkillList()
    if (detailSkill.value?.id === skill.id) {
      detailSkill.value = updated
      detailDraft.value = {
        name: updated.name,
        description: updated.description,
        content: updated.content,
      }
      detailEditing.value = false
    }
    success.value = t('agent.skillEntrySaved', { path: updated.entryPath ?? DEFAULT_SKILL_ENTRY })
  } catch (e) {
    error.value = translateError({ t, te }, e instanceof Error ? e.message : String(e))
    // 填错路径时输入框回退到仍然生效的那条，避免界面上留着一条不存在的主入口
    resetEntryDraft(skill)
  } finally {
    entrySavingIds.value = entrySavingIds.value.filter((id) => id !== skill.id)
  }
}

/** 列表里某一行正在删除（用于禁用该行按钮，避免连点）。 */
const deletingId = ref('')

const filteredSkills = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return skills.value
  return skills.value.filter((skill) =>
    skill.id.toLowerCase().includes(q)
    || skill.name.toLowerCase().includes(q)
    || skill.description.toLowerCase().includes(q),
  )
})

const selectedCount = computed(() => draftEnabledIds.value.length)

const hasUnsavedChanges = computed(() => {
  const current = [...draftEnabledIds.value].sort().join('\0')
  const saved = [...enabledIds.value].sort().join('\0')
  return current !== saved
})

function isEnabled(id: string) {
  return draftEnabledIds.value.includes(id)
}

function toggleSkill(id: string) {
  if (isEnabled(id)) {
    draftEnabledIds.value = draftEnabledIds.value.filter((item) => item !== id)
  } else {
    draftEnabledIds.value = [...draftEnabledIds.value, id]
  }
}

async function loadData() {
  loading.value = true
  error.value = ''
  try {
    const [list, config, dir] = await Promise.all([
      bridge.agent.listSkills(),
      bridge.agent.getConfig(),
      bridge.agent.getSkillsDir(),
    ])
    skills.value = list
    skillsDir.value = dir
    enabledIds.value = [...(config.enabledSkillIds ?? [])]
    draftEnabledIds.value = [...enabledIds.value]
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

/**
 * 只重拉 Skill 列表（不碰启用勾选的草稿）。
 *
 * 保存主入口路径后调用：入口可能连带改变名称 / 描述（读的是新的文件），
 * 但用户在勾选上的未保存改动不应被这次刷新抹掉。
 */
async function reloadSkillList() {
  try {
    skills.value = await bridge.agent.listSkills()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

async function saveEnabled() {
  saving.value = true
  error.value = ''
  success.value = ''
  try {
    const config = await bridge.agent.setEnabledSkills([...draftEnabledIds.value])
    enabledIds.value = [...(config.enabledSkillIds ?? [])]
    draftEnabledIds.value = [...enabledIds.value]
    success.value = t('agent.skillsSaved')
    emit('saved')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}

async function openDetail(id: string) {
  detailOpen.value = true
  detailEditing.value = false
  detailLoading.value = true
  detailSkill.value = null
  try {
    const skill = await bridge.agent.getSkill(id)
    if (!skill) {
      error.value = t('agent.errors.skillNotFound')
      detailOpen.value = false
      return
    }
    detailSkill.value = skill
    detailDraft.value = {
      name: skill.name,
      description: skill.description,
      content: skill.content,
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    detailOpen.value = false
  } finally {
    detailLoading.value = false
  }
}

function closeDetail() {
  detailOpen.value = false
  detailSkill.value = null
  detailEditing.value = false
}

async function saveDetail() {
  if (!detailSkill.value) return
  detailLoading.value = true
  error.value = ''
  try {
    const updated = await bridge.agent.updateSkill({
      id: detailSkill.value.id,
      name: detailDraft.value.name.trim() || detailSkill.value.id,
      description: detailDraft.value.description.trim(),
      content: detailDraft.value.content,
    })
    detailSkill.value = updated
    detailEditing.value = false
    await loadData()
    success.value = t('agent.skillUpdated')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    detailLoading.value = false
  }
}

async function deleteCurrentSkill() {
  if (!detailSkill.value) return
  if (!window.confirm(t('agent.skillDeleteConfirm', { name: detailSkill.value.name || detailSkill.value.id }))) {
    return
  }
  detailLoading.value = true
  error.value = ''
  try {
    await bridge.agent.deleteSkill(detailSkill.value.id)
    draftEnabledIds.value = draftEnabledIds.value.filter((id) => id !== detailSkill.value?.id)
    closeDetail()
    await loadData()
    success.value = t('agent.skillDeleted')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    detailLoading.value = false
  }
}

/**
 * 「导入 Skill 压缩包」：只负责打开共享弹窗（选 zip / 预览 / 确认都收在 SkillImportDialog 里）。
 *
 * 这个弹窗默认清空并回到「先选文件」这一步，避免上次导入的预览残留在界面上。
 */
function openImportDialog() {
  importOpen.value = true
  error.value = ''
  success.value = ''
}

function closeImportDialog() {
  importOpen.value = false
}

/** 弹窗里点了「确认导入」并解包成功：同步启用列表 + 刷新本地列表。 */
async function onImported(result: SkillImportResult) {
  importing.value = true
  try {
    enabledIds.value = [...result.enabledSkillIds]
    draftEnabledIds.value = [...result.enabledSkillIds]
    await loadData()
    success.value = t(result.replaced ? 'agent.skillImportedReplaced' : 'agent.skillImported', {
      name: result.skill.name || result.skill.id,
    })
    emit('saved')
  } finally {
    importing.value = false
  }
}

/**
 * 列表项的删除按钮：二次确认后直接从 `agents/skills` 删掉整个目录。
 *
 * 与详情弹窗里的删除复用同一个 IPC（`agent:delete-skill`），它已经处理了
 * 「清版本记录 + 从启用列表摘掉」这两件收尾工作。
 */
async function deleteSkillFromList(skill: SkillMeta) {
  if (deletingId.value) return
  const displayName = skill.name || skill.id
  if (!window.confirm(t('agent.skillDeleteConfirm', { name: displayName }))) return

  deletingId.value = skill.id
  error.value = ''
  success.value = ''
  try {
    await bridge.agent.deleteSkill(skill.id)
    draftEnabledIds.value = draftEnabledIds.value.filter((id) => id !== skill.id)
    await loadData()
    success.value = t('agent.skillDeleted')
  } catch (e) {
    error.value = translateError({ t, te }, e instanceof Error ? e.message : String(e))
  } finally {
    deletingId.value = ''
  }
}

async function refresh() {
  await loadData()
}

/**
 * 点击「Skill 目录」标签：用 Finder 打开该目录本身（不是定位到它的父目录）。
 * 走 open-local-path 而不是 reveal-in-finder，是因为后者只会在 Finder 里选中这一项、
 * 展示的还是上一级目录，不符合「点开就是目标目录」的直觉。
 */
async function openSkillsDir() {
  const dir = skillsDir.value.trim()
  if (!dir) return
  error.value = ''
  try {
    await bridge.app.openLocalPath({ path: dir })
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

/** 标签被省略号截断时，tooltip 里给出完整路径 + 点击后会做什么。 */
function showDirTooltip(event: Event) {
  const dir = skillsDir.value.trim()
  if (!dir) return
  showViewTooltip(event, `${t('agent.skillsDirOpenFinder')}\n${dir}`, 'bottom')
}

onMounted(() => {
  void loadData()
})

defineExpose({ refresh })
</script>

<template>
  <div class="skills-panel">
    <p class="skills-path">
      <span class="skills-path-label">{{ t('agent.skillsDirLabel') }}</span>
      <button
        type="button"
        class="skills-path-chip"
        :disabled="!skillsDir"
        :aria-label="t('agent.skillsDirHint', { path: skillsDir || '…' })"
        @mouseenter="showDirTooltip"
        @mouseleave="hideViewTooltip"
        @click="openSkillsDir"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path
            fill="currentColor"
            d="M1.5 4.75A1.25 1.25 0 0 1 2.75 3.5h2.53c.33 0 .65.13.88.37l.72.71h6.37a1.25 1.25 0 0 1 1.25 1.25v5.42a1.25 1.25 0 0 1-1.25 1.25H2.75A1.25 1.25 0 0 1 1.5 11.25V4.75Z"
          />
        </svg>
        <span class="skills-path-chip-text">{{ skillsDir || '…' }}</span>
      </button>
    </p>

    <div v-if="error" class="skills-inline-error">{{ error }}</div>
    <div v-if="success" class="skills-inline-success">{{ success }}</div>

    <div class="skills-toolbar">
      <label class="skills-search">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path
            fill="currentColor"
            d="M7 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zm0 1a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zm4.35 7.65-.7-.7 2.4-2.4.7.7-2.4 2.4z"
          />
        </svg>
        <input
          v-model="searchQuery"
          type="search"
          :placeholder="t('agent.skillsSearchPlaceholder')"
        />
      </label>
      <button
        type="button"
        class="skills-add-btn"
        :disabled="importing"
        @click="openImportDialog"
      >
        {{ t('agent.skillsImportZip') }}
      </button>
    </div>

    <div class="skills-list-head">
      <span>{{ t('agent.skillsAvailable') }}</span>
      <span class="skills-selected-count">{{ t('agent.skillsSelectedCount', { count: selectedCount }) }}</span>
    </div>

    <div v-if="loading" class="skills-state">{{ t('common.loading') }}</div>
    <div v-else-if="!filteredSkills.length" class="skills-state">{{ t('agent.skillsEmpty') }}</div>
    <div v-else class="skills-list">
      <label
        v-for="skill in filteredSkills"
        :key="skill.id"
        class="skills-item"
        :class="{ selected: isEnabled(skill.id) }"
      >
        <input
          type="checkbox"
          :checked="isEnabled(skill.id)"
          @change="toggleSkill(skill.id)"
        />
        <span class="skills-item-body">
          <span class="skills-item-title-row">
            <span class="skills-item-title">{{ skill.name || skill.id }}</span>
            <span class="skills-item-entry" @click.stop @mousedown.stop>
              <span class="skills-item-entry-label">{{ t('agent.skillEntryLabel') }}</span>
              <input
                type="text"
                class="skills-item-entry-input"
                :data-skill-entry="skill.id"
                :value="entryValue(skill)"
                :placeholder="DEFAULT_SKILL_ENTRY"
                :disabled="isEntrySaving(skill.id)"
                :aria-label="t('agent.skillEntryLabel')"
                :title="t('agent.skillEntryHint')"
                spellcheck="false"
                @click.stop
                @mousedown.stop
                @input="onEntryInput(skill.id, $event)"
                @keydown.enter.prevent="commitEntryPath(skill)"
                @keydown.esc.prevent="resetEntryDraft(skill)"
                @blur="commitEntryPath(skill)"
              />
            </span>
          </span>
          <span v-if="skill.description" class="skills-item-desc">{{ skill.description }}</span>
          <span class="skills-item-id">{{ skill.id }}</span>
        </span>
        <span class="skills-item-actions">
          <button
            type="button"
            class="skills-view-btn"
            :aria-label="t('agent.skillsViewDetail')"
            @mouseenter="showViewTooltip($event, t('agent.skillsViewDetail'))"
            @mouseleave="hideViewTooltip"
            @click.prevent.stop="openDetail(skill.id)"
          >
            <SkillViewIcon />
          </button>
          <button
            type="button"
            class="skills-view-btn skills-delete-btn"
            :disabled="deletingId === skill.id"
            :aria-label="t('agent.skillDelete')"
            @mouseenter="showViewTooltip($event, t('agent.skillDelete'))"
            @mouseleave="hideViewTooltip"
            @click.prevent.stop="deleteSkillFromList(skill)"
          >
            <SkillDeleteIcon />
          </button>
        </span>
      </label>
    </div>

    <div class="skills-actions">
      <button type="button" :disabled="saving" @click="refresh">
        {{ t('agent.modelLogsRefresh') }}
      </button>
      <button
        type="button"
        class="btn-primary"
        :disabled="saving || !hasUnsavedChanges"
        @click="saveEnabled"
      >
        {{ saving ? t('common.loading') : t('common.save') }}
      </button>
    </div>

    <Transition name="modal-fade">
      <div v-if="detailOpen" class="skills-detail-overlay">
        <div class="skills-detail-modal">
          <header class="skills-detail-header">
            <div>
              <h3>{{ detailSkill?.name || detailSkill?.id || t('agent.skillsViewDetail') }}</h3>
              <p v-if="detailSkill" class="skills-detail-id">{{ detailSkill.id }}</p>
            </div>
            <button type="button" class="skills-close-btn" @click="closeDetail">×</button>
          </header>

          <div v-if="detailLoading" class="skills-state">{{ t('common.loading') }}</div>
          <template v-else-if="detailSkill">
            <div v-if="!detailEditing" class="skills-detail-meta">
              <p v-if="detailSkill.description" class="skills-detail-desc">{{ detailSkill.description }}</p>
            </div>

            <div class="skills-detail-entry">
              <span class="skills-detail-entry-label">{{ t('agent.skillEntryLabel') }}</span>
              <input
                type="text"
                class="skills-item-entry-input"
                :value="entryValue(detailSkill)"
                :placeholder="DEFAULT_SKILL_ENTRY"
                :disabled="isEntrySaving(detailSkill.id)"
                :title="t('agent.skillEntryHint')"
                spellcheck="false"
                @input="onEntryInput(detailSkill.id, $event)"
                @keydown.enter.prevent="commitEntryPath(detailSkill)"
                @keydown.esc.prevent="resetEntryDraft(detailSkill)"
                @blur="commitEntryPath(detailSkill)"
              />
            </div>

            <div v-if="detailEditing" class="skills-detail-form">
              <label class="field">
                <span>{{ t('agent.skillName') }}</span>
                <input v-model="detailDraft.name" type="text" />
              </label>
              <label class="field">
                <span>{{ t('agent.skillDescription') }}</span>
                <input v-model="detailDraft.description" type="text" />
              </label>
            </div>

            <label class="field skills-detail-content-field">
              <span>{{ t('agent.skillContent') }}</span>
              <textarea
                v-model="detailDraft.content"
                :readonly="!detailEditing"
                rows="14"
              />
            </label>

            <div class="skills-detail-actions">
              <button
                type="button"
                class="delete-skill-btn"
                @click="deleteCurrentSkill"
              >
                {{ t('agent.skillDelete') }}
              </button>
              <div class="skills-detail-actions-right">
                <button
                  v-if="!detailEditing"
                  type="button"
                  @click="detailEditing = true"
                >
                  {{ t('common.edit') }}
                </button>
                <template v-else>
                  <button type="button" @click="detailEditing = false">
                    {{ t('common.cancel') }}
                  </button>
                  <button type="button" class="btn-primary" @click="saveDetail">
                    {{ t('common.save') }}
                  </button>
                </template>
              </div>
            </div>
          </template>
        </div>
      </div>
    </Transition>
    <SkillImportDialog
      :open="importOpen"
      @close="closeImportDialog"
      @imported="onImported"
    />
    <FloatingTooltip :tooltip="viewTooltip" />
  </div>
</template>

<style scoped>
.skills-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  gap: 0.75rem;
}

.skills-path {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 0.4rem;
  min-width: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-muted);
}

.skills-path-label {
  flex-shrink: 0;
}

/* 目录标签：可点击后直接用 Finder 打开该目录，样式上做成「胶囊标签」而不是普通按钮。 */
.skills-path-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  min-width: 0;
  max-width: 100%;
  flex: 0 1 auto;
  padding: 0.12rem 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0;
  line-height: 1.6;
  box-shadow: none;
  cursor: pointer;
}

.skills-path-chip svg {
  width: 0.85rem;
  height: 0.85rem;
  flex-shrink: 0;
}

.skills-path-chip-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.skills-path-chip:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.5);
  background: rgba(184, 149, 106, 0.22);
  color: var(--primary-hover);
  box-shadow: none;
  transform: none;
}

.skills-path-chip:active:not(:disabled) {
  box-shadow: var(--shadow-inset-sm);
  transform: none;
}

.skills-path-chip:disabled {
  cursor: default;
  opacity: 0.7;
}

.skills-toolbar {
  display: flex;
  align-items: center;
  gap: 0.65rem;
}

.skills-search {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex: 1;
  min-width: 0;
  padding: 0.45rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  box-shadow: var(--shadow-inset-sm);
}

.skills-search svg {
  width: 0.95rem;
  height: 0.95rem;
  color: var(--text-faint);
  flex-shrink: 0;
}

.skills-search input {
  width: 100%;
  border: none;
  background: transparent;
  padding: 0;
  font-size: 13.5px;
  color: var(--text);
  box-shadow: none;
}

.skills-search input:focus {
  outline: none;
  box-shadow: none;
}

.skills-add-btn {
  flex-shrink: 0;
  font-size: 13px;
}

.skills-list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-secondary);
}

.skills-selected-count {
  font-weight: 500;
  color: var(--text-muted);
}

.skills-state {
  padding: 1.5rem 0;
  text-align: center;
  font-size: 13.5px;
  color: var(--text-muted);
}

.skills-list {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 0.15rem;
}

.skills-item {
  display: flex;
  align-items: flex-start;
  gap: 0.65rem;
  padding: 0.65rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}

.skills-item:hover {
  border-color: rgba(184, 149, 106, 0.35);
  background: var(--surface-raised);
}

.skills-item.selected {
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(248, 240, 230, 0.75);
}

.skills-item input[type='checkbox'] {
  margin-top: 0.15rem;
  width: 1rem;
  height: 1rem;
  accent-color: var(--primary);
  flex-shrink: 0;
}

.skills-item-body {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
  flex: 1;
}

.skills-item-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}

/* 标题行：名称在左，主入口路径输入框右对齐，两者同一行（对应需求里红框那一处）。 */
.skills-item-title-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  min-width: 0;
}

.skills-item-title-row .skills-item-title {
  flex-shrink: 0;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.skills-item-desc {
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--text-secondary);
}

.skills-item-id {
  font-size: 11px;
  color: var(--text-faint);
  font-family: var(--font-mono, ui-monospace, monospace);
}

/**
 * 主入口路径行：常驻可编辑。
 *
 * 卡片本身是 label（点哪都能切换勾选），所以这一行必须自己拦住 click / mousedown，
 * 否则一点输入框就会把 Skill 的启用状态切反。
 */
.skills-item-entry {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex: 1;
  min-width: 0;
  cursor: text;
}

.skills-item-entry-label {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
}

.skills-item-entry-input {
  flex: 1;
  min-width: 0;
  padding: 0.1rem 0.45rem;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-deep);
  color: var(--text-secondary);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
  line-height: 1.7;
  box-shadow: none;
}

.skills-item-entry-input:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.4);
}

.skills-item-entry-input:focus {
  outline: none;
  border-color: rgba(184, 149, 106, 0.6);
  background: var(--surface);
  color: var(--text);
}

.skills-item-entry-input:disabled {
  opacity: 0.6;
  cursor: default;
}

.skills-view-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.8rem;
  height: 1.8rem;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
}

.skills-view-btn svg {
  width: 1rem;
  height: 1rem;
}

.skills-view-btn:hover {
  background: var(--primary-light);
  border-color: rgba(184, 149, 106, 0.25);
  color: var(--primary-hover);
  transform: none;
}

/* 右侧操作区：查看 + 删除，纵向不换行，不让两个按钮撑高卡片。 */
.skills-item-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.15rem;
  flex-shrink: 0;
}

.skills-delete-btn:hover:not(:disabled) {
  background: var(--danger-light);
  border-color: rgba(199, 91, 91, 0.3);
  color: var(--danger);
}

.skills-delete-btn:disabled {
  cursor: default;
  opacity: 0.5;
}

.skills-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  padding-top: 0.35rem;
  border-top: 1px solid var(--border);
}

.skills-detail-overlay {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(58, 54, 50, 0.35);
  backdrop-filter: blur(4px);
  padding: 1rem;
}

.skills-detail-modal {
  width: min(640px, 92vw);
  max-height: min(78vh, 720px);
  display: flex;
  flex-direction: column;
  padding: 1rem 1.1rem;
  border-radius: var(--radius-xl);
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}

.skills-detail-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.75rem;
}

.skills-detail-header h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}

.skills-detail-id {
  margin: 0.25rem 0 0;
  font-size: 11.5px;
  color: var(--text-faint);
  font-family: var(--font-mono, ui-monospace, monospace);
}

.skills-close-btn {
  width: 1.75rem;
  height: 1.75rem;
  padding: 0;
  border: none;
  background: transparent;
  font-size: 20px;
  line-height: 1;
  color: var(--text-muted);
  box-shadow: none;
}

.skills-detail-desc {
  margin: 0 0 0.75rem;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary);
}

/* 详情里的主入口行：与列表项共用输入框样式，只补一行标签。 */
.skills-detail-entry {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}

.skills-detail-entry-label {
  flex-shrink: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-secondary);
}

.skills-detail-entry .skills-item-entry-input {
  font-size: 12px;
}

.skills-detail-form {
  margin-bottom: 0.5rem;
}

.skills-detail-content-field {
  flex: 1;
  min-height: 0;
  margin-bottom: 0.75rem;
}

.skills-detail-content-field textarea {
  width: 100%;
  min-height: 280px;
  resize: vertical;
  padding: 0.65rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12.5px;
  line-height: 1.55;
  background: var(--bg-deep);
  color: var(--text);
  box-shadow: var(--shadow-inset-sm);
}

.skills-detail-content-field textarea:focus {
  outline: none;
  border-color: rgba(184, 149, 106, 0.5);
}

.skills-detail-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.skills-detail-actions-right {
  display: flex;
  gap: 0.5rem;
}

.delete-skill-btn {
  color: var(--danger);
  border-color: rgba(199, 91, 91, 0.3);
  background: var(--danger-light);
  font-size: 13px;
}

.skills-inline-success {
  margin-bottom: 0.25rem;
  padding: 0.55rem 0.7rem;
  border-radius: var(--radius-sm);
  background: var(--success-bg);
  color: var(--success-text);
  font-size: 13px;
  border: 1px solid var(--success-border);
}

.skills-inline-error {
  margin-bottom: 0.75rem;
  padding: 0.55rem 0.7rem;
  border-radius: var(--radius-sm);
  background: var(--danger-light);
  color: var(--danger);
  font-size: 13px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-bottom: 0.85rem;
  font-size: var(--text-base);
}

.field > span {
  font-weight: 600;
  color: var(--text-secondary);
  font-size: 13px;
}

.field input {
  padding: 0.55rem 0.8rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: 13.5px;
  background: var(--bg-deep);
  color: var(--text);
}

.field small {
  color: var(--text-muted);
  font-size: 11.5px;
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

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import SkillDeleteIcon from '@/components/agent/SkillDeleteIcon.vue'
import SkillImportDialog from '@/components/agent/SkillImportDialog.vue'
import SkillViewIcon from '@/components/agent/SkillViewIcon.vue'
import McpServicesPanel from '@/components/agent/McpServicesPanel.vue'
import ProjectResourcesPanel from '@/components/agent/ProjectResourcesPanel.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import { translateError } from '@/i18n/utils/translate'
import type { SkillDetail, SkillImportResult, SkillMeta } from '@shared/agents/skill-types'
import type { WorkspaceProject } from '@shared/agents/types'
import type { CoreAgentMode } from '@shared/agents/types'
import { CORE_AGENT_MODES, DEFAULT_CORE_AGENT, normalizeCoreAgent } from '@shared/agents/types'

const props = defineProps<{
  open: boolean
  project: WorkspaceProject | null
}>()

const emit = defineEmits<{
  close: []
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
const activeSection = ref<'basic' | 'skills' | 'mcp' | 'prompt' | 'memory' | 'resources'>('basic')
const savedCustomPrompt = ref('')
const draftCustomPrompt = ref('')
const promptSaving = ref(false)
const savedMemory = ref('')
const draftMemory = ref('')
const memorySaving = ref(false)

const coreAgent = ref<CoreAgentMode>(DEFAULT_CORE_AGENT)
const coreAgentSaving = ref(false)
const coreAgentChanged = ref(false)
const globalCoreAgentDefault = ref<CoreAgentMode>(DEFAULT_CORE_AGENT)

async function resetCoreAgent() {
  coreAgent.value = globalCoreAgentDefault.value
  coreAgentChanged.value = false
}

const detailOpen = ref(false)
const detailLoading = ref(false)
const detailSkill = ref<SkillDetail | null>(null)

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

const hasPromptUnsavedChanges = computed(() => draftCustomPrompt.value !== savedCustomPrompt.value)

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
  const project = props.project
  if (!project) return

  loading.value = true
  error.value = ''
  success.value = ''
  try {
    const [list, dir] = await Promise.all([
      bridge.agent.listProjectSkills(project.id),
      bridge.agent.getProjectSkillsDir(project.id),
    ])
    skills.value = list
    skillsDir.value = dir
    enabledIds.value = [...(project.enabledSkillIds ?? [])]
    draftEnabledIds.value = [...enabledIds.value]
    savedCustomPrompt.value = project.customPrompt ?? ''
    draftCustomPrompt.value = savedCustomPrompt.value
    savedMemory.value = project.memory ?? ''
    draftMemory.value = savedMemory.value
    // 核心 agent 模式：优先使用项目级覆盖，未设置时继承全局默认。
    const globalConfig = await bridge.agent.getConfig().catch(() => null)
    globalCoreAgentDefault.value = globalConfig?.coreAgent ?? DEFAULT_CORE_AGENT
    coreAgent.value = project.coreAgent ?? globalCoreAgentDefault.value
    coreAgentChanged.value = false
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

// 只重新扫描 Skill 目录，不覆盖用户尚未保存的勾选草稿。
// 之前「刷新」复用 loadData()，既被 hasUnsavedChanges 禁用，又会丢弃草稿，所以磁盘新增的 Skill 无法刷新出来。
async function refreshSkills() {
  const project = props.project
  if (!project || loading.value) return

  loading.value = true
  error.value = ''
  try {
    const [list, dir] = await Promise.all([
      bridge.agent.listProjectSkills(project.id),
      bridge.agent.getProjectSkillsDir(project.id),
    ])
    skills.value = list
    skillsDir.value = dir
    // 已不存在的 Skill 从草稿中剔除，避免保存出悬空 id。
    const available = new Set(list.map((skill) => skill.id))
    draftEnabledIds.value = draftEnabledIds.value.filter((id) => available.has(id))
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

async function saveEnabled() {
  const project = props.project
  if (!project) return

  saving.value = true
  error.value = ''
  success.value = ''
  try {
    const updated = await bridge.agent.setProjectEnabledSkills(project.id, [...draftEnabledIds.value])
    enabledIds.value = [...(updated.enabledSkillIds ?? [])]
    draftEnabledIds.value = [...enabledIds.value]
    success.value = t('agent.projectSkillsSaved')
    emit('saved')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}

async function saveCustomPrompt() {
  const project = props.project
  if (!project) return

  promptSaving.value = true
  error.value = ''
  success.value = ''
  try {
    const updated = await bridge.agent.setProjectCustomPrompt(project.id, draftCustomPrompt.value)
    savedCustomPrompt.value = updated.customPrompt ?? ''
    draftCustomPrompt.value = savedCustomPrompt.value
    success.value = '自定义 Prompt 已保存'
    emit('saved')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    promptSaving.value = false
  }
}

async function saveMemory() {
  const project = props.project
  if (!project) return

  memorySaving.value = true
  error.value = ''
  success.value = ''
  try {
    const updated = await bridge.agent.setProjectMemory(project.id, draftMemory.value)
    savedMemory.value = updated.memory ?? ''
    draftMemory.value = savedMemory.value
    success.value = t('agent.projectMemorySaved')
    emit('saved')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    memorySaving.value = false
  }
}

async function saveCoreAgent() {
  const project = props.project
  if (!project) return
  if (coreAgentSaving.value) return
  coreAgentSaving.value = true
  error.value = ''
  success.value = ''
  try {
    // 若选择继承全局默认，则清空项目级覆盖；否则写项目级覆盖，仅影响本项目。
    const mode = coreAgent.value === globalCoreAgentDefault.value ? '' : coreAgent.value
    const updated = await bridge.agent.setProjectCoreAgent(project.id, mode)
    coreAgent.value = normalizeCoreAgent(updated.coreAgent) ?? globalCoreAgentDefault.value
    coreAgentChanged.value = false
    success.value = t('agent.basicSettingsSaved')
    emit('saved')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    coreAgentSaving.value = false
  }
}

function onSelectCoreAgent(mode: CoreAgentMode) {
  if (mode === coreAgent.value) return
  coreAgent.value = mode
  coreAgentChanged.value = true
}

async function openDetail(id: string) {
  const project = props.project
  if (!project) return

  detailOpen.value = true
  detailLoading.value = true
  detailSkill.value = null
  try {
    const skill = await bridge.agent.getProjectSkill(project.id, id)
    if (!skill) {
      error.value = t('agent.errors.skillNotFound')
      detailOpen.value = false
      return
    }
    detailSkill.value = skill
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
}

/**
 * 点击「项目 Skill 目录」：用 Finder 打开该目录本身。
 *
 * 走 open-local-path 而不是 reveal-in-finder，理由和全局 Skill 面板一致：
 * 后者只会在父目录里选中这一项，不符合「点开就是目标目录」的直觉。
 * 目录还不存在时（项目从没放过 Skill）先由主进程建出来，否则 Finder 会报路径不存在。
 */
async function openSkillsDir() {
  const project = props.project
  if (!project) return
  error.value = ''
  try {
    const dir = await bridge.agent.ensureProjectSkillsDir(project.id)
    skillsDir.value = dir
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

/**
 * 「新增 Skill」：与设置里的「导入 Skill 压缩包」是同一个弹窗（SkillImportDialog），
 * 只是带上 projectId，解包目标变成该项目的 `.agents/skills`。
 */
function openImportDialog() {
  importOpen.value = true
  error.value = ''
  success.value = ''
}

function closeImportDialog() {
  importOpen.value = false
}

/**
 * 导入成功：立刻勾上并保存该项目启用列表（对应全局那边的「直接应用」）。
 *
 * 与全局不同，项目启用的 id 存在项目记录里，所以这里显式写一次，
 * 用户不用再点「保存」才生效。
 */
async function onImported(result: SkillImportResult) {
  const project = props.project
  if (!project) return
  importing.value = true
  error.value = ''
  try {
    skills.value = await bridge.agent.listProjectSkills(project.id)
    const next = draftEnabledIds.value.includes(result.skill.id)
      ? draftEnabledIds.value
      : [...draftEnabledIds.value, result.skill.id]
    const updated = await bridge.agent.setProjectEnabledSkills(project.id, next)
    enabledIds.value = [...(updated.enabledSkillIds ?? [])]
    draftEnabledIds.value = [...enabledIds.value]
    success.value = t(result.replaced ? 'agent.skillImportedReplaced' : 'agent.skillImported', {
      name: result.skill.name || result.skill.id,
    })
    emit('saved')
  } catch (e) {
    error.value = translateError({ t, te }, e instanceof Error ? e.message : String(e))
  } finally {
    importing.value = false
  }
}

/**
 * 列表项右侧的删除按钮：二次确认后删掉项目自己的 `.agents/skills/<id>`。
 *
 * 走 `agent:delete-project-skill`（只删项目目录 + 从本项目启用列表摘除），
 * 不能复用全局的 deleteSkill —— 那一个是删全局目录。
 */
async function deleteProjectSkillFromList(skill: SkillMeta) {
  const project = props.project
  if (!project || deletingId.value) return
  const displayName = skill.name || skill.id
  if (!window.confirm(t('agent.projectSkillDeleteConfirm', { name: displayName }))) return

  deletingId.value = skill.id
  error.value = ''
  success.value = ''
  try {
    await bridge.agent.deleteProjectSkill(project.id, skill.id)
    // 已启用的勾选也要同步摘掉，否则会留下指向已删目录的悬空 id
    draftEnabledIds.value = draftEnabledIds.value.filter((id) => id !== skill.id)
    enabledIds.value = enabledIds.value.filter((id) => id !== skill.id)
    await refreshSkills()
    success.value = t('agent.skillDeleted')
    emit('saved')
  } catch (e) {
    error.value = translateError({ t, te }, e instanceof Error ? e.message : String(e))
  } finally {
    deletingId.value = ''
  }
}

function handleClose() {
  detailOpen.value = false
  detailSkill.value = null
  // 关掉整个项目配置弹窗时，导入弹窗也要跟着收起，避免再打开时残留上一次的预览
  importOpen.value = false
  emit('close')
}

watch(
  () => [props.open, props.project?.id, props.project?.enabledSkillIds?.join('\0')] as const,
  ([open]) => {
    if (open) void loadData()
  },
  { immediate: true },
)

// 每次切到 Skill 配置页都重新扫描目录，保证磁盘上新增/删除的 Skill 能及时出现。
watch(
  () => [props.open, activeSection.value] as const,
  ([open, section]) => {
    if (open && section === 'skills' && !loading.value) void refreshSkills()
  },
)
</script>

<template>
  <Transition name="modal-fade">
    <div v-if="open && project" class="project-skills-overlay">
      <div class="project-skills-modal project-config-modal">
        <aside class="project-config-sidebar">
          <div class="project-config-sidebar-title">项目配置</div>
          <button
            type="button"
            class="project-config-tab"
            :class="{ active: activeSection === 'basic' }"
            @click="activeSection = 'basic'"
          >
            基本设置
          </button>
          <button
            type="button"
            class="project-config-tab"
            :class="{ active: activeSection === 'skills' }"
            @click="activeSection = 'skills'"
          >
            Skill 配置
          </button>
          <button
            type="button"
            class="project-config-tab"
            :class="{ active: activeSection === 'mcp' }"
            @click="activeSection = 'mcp'"
          >
            MCP 服务
          </button>
          <button
            type="button"
            class="project-config-tab"
            :class="{ active: activeSection === 'prompt' }"
            @click="activeSection = 'prompt'"
          >
            {{ t('agent.projectPromptSection') }}
          </button>
          <button
            type="button"
            class="project-config-tab"
            :class="{ active: activeSection === 'memory' }"
            @click="activeSection = 'memory'"
          >
            {{ t('agent.projectMemorySection') }}
          </button>
          <button
            type="button"
            class="project-config-tab"
            :class="{ active: activeSection === 'resources' }"
            @click="activeSection = 'resources'"
          >
            项目资源
          </button>
        </aside>

        <section class="project-config-content">
          <header class="project-skills-header">
            <div>
              <h3>{{ activeSection === 'basic' ? '基本设置' : activeSection === 'skills' ? t('agent.projectSkillsTitle') : activeSection === 'mcp' ? t('agent.projectMcpTitle') : activeSection === 'prompt' ? t('agent.projectPromptSection') : activeSection === 'memory' ? t('agent.projectMemorySection') : '项目资源' }}</h3>
              <p class="project-skills-subtitle">{{ activeSection === 'basic' ? '核心 agent 与运行模式' : project.name }}</p>
            </div>
            <button type="button" class="project-skills-close" @click="handleClose">×</button>
          </header>

          <div v-if="error" class="project-skills-inline-error">{{ error }}</div>
          <div v-if="success" class="project-skills-inline-success">{{ success }}</div>

          <template v-if="activeSection === 'basic'">
            <p class="project-skills-desc">{{ t('agent.coreAgentProjectDesc') }}</p>

            <div class="core-agent-list">
              <label
                v-for="mode in CORE_AGENT_MODES"
                :key="mode.id"
                class="core-agent-item"
                :class="{ selected: coreAgent === mode.id }"
              >
                <input
                  type="radio"
                  :name="'core-agent'"
                  :value="mode.id"
                  :checked="coreAgent === mode.id"
                  @change="onSelectCoreAgent(mode.id)"
                />
                <span class="core-agent-item-body">
                  <span class="core-agent-item-title">{{ mode.label }}</span>
                  <span class="core-agent-item-desc">{{ mode.description }}</span>
                </span>
              </label>
            </div>

            <p class="core-agent-hint">{{ t('agent.coreAgentProjectResetHint') }}</p>

            <div class="project-skills-actions">
              <button
                type="button"
                :disabled="coreAgentSaving || !coreAgentChanged"
                @click="resetCoreAgent"
              >
                还原
              </button>
              <button
                type="button"
                class="btn-primary"
                :disabled="coreAgentSaving || !coreAgentChanged"
                @click="saveCoreAgent"
              >
                {{ coreAgentSaving ? t('common.loading') : t('common.save') }}
              </button>
            </div>
          </template>

          <template v-else-if="activeSection === 'skills'">
            <p class="project-skills-desc">{{ t('agent.projectSkillsDesc') }}</p>
            <p class="project-skills-path">
              <span class="project-skills-path-label">{{ t('agent.projectSkillsDirLabel') }}</span>
              <button
                type="button"
                class="project-skills-path-chip"
                :disabled="!skillsDir"
                :aria-label="t('agent.projectSkillsDirHint', { path: skillsDir || '…' })"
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
                <span class="project-skills-path-chip-text">{{ skillsDir || '…' }}</span>
              </button>
            </p>

            <div class="project-skills-toolbar">
              <label class="project-skills-search">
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
                class="project-skills-add-btn"
                :disabled="importing"
                @click="openImportDialog"
              >
                {{ t('agent.skillsImportZip') }}
              </button>
            </div>

            <div class="project-skills-list-head">
              <span>{{ t('agent.skillsAvailable') }}</span>
              <span class="project-skills-selected-count">
                {{ t('agent.skillsSelectedCount', { count: selectedCount }) }}
              </span>
            </div>

            <div v-if="loading" class="project-skills-state">{{ t('common.loading') }}</div>
            <div v-else-if="!filteredSkills.length" class="project-skills-state">
              {{ t('agent.projectSkillsEmpty') }}
            </div>
            <div v-else class="project-skills-list">
              <label
                v-for="skill in filteredSkills"
                :key="skill.id"
                class="project-skills-item"
                :class="{ selected: isEnabled(skill.id) }"
              >
                <input
                  type="checkbox"
                  :checked="isEnabled(skill.id)"
                  @change="toggleSkill(skill.id)"
                />
                <span class="project-skills-item-body">
                  <span class="project-skills-item-title">{{ skill.name || skill.id }}</span>
                  <span v-if="skill.description" class="project-skills-item-desc">{{ skill.description }}</span>
                  <span class="project-skills-item-id">{{ skill.id }}</span>
                </span>
                <span class="project-skills-item-actions">
                  <button
                    type="button"
                    class="project-skills-view-btn"
                    :aria-label="t('agent.skillsViewDetail')"
                    @mouseenter="showViewTooltip($event, t('agent.skillsViewDetail'))"
                    @mouseleave="hideViewTooltip"
                    @click.prevent.stop="openDetail(skill.id)"
                  >
                    <SkillViewIcon />
                  </button>
                  <button
                    type="button"
                    class="project-skills-view-btn project-skills-delete-btn"
                    :disabled="deletingId === skill.id"
                    :aria-label="t('agent.skillDelete')"
                    @mouseenter="showViewTooltip($event, t('agent.skillDelete'))"
                    @mouseleave="hideViewTooltip"
                    @click.prevent.stop="deleteProjectSkillFromList(skill)"
                  >
                    <SkillDeleteIcon />
                  </button>
                </span>
              </label>
            </div>

            <div class="project-skills-actions">
              <button type="button" :disabled="saving || loading" @click="refreshSkills">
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
          </template>

          <template v-else-if="activeSection === 'mcp'">
            <p class="project-skills-desc">
              配置仅对当前项目生效。全局 MCP 服务仍在设置中独立管理；项目 MCP 与全局 MCP 会同时暴露给本项目对话。
            </p>
            <McpServicesPanel :project-id="project.id" class="project-mcp-panel" />
          </template>

          <template v-else-if="activeSection === 'prompt'">
            <p class="project-skills-desc">
              配置后会追加到本项目所有主会话和子会话的模型系统提示中，适合放项目约定、编码规范、业务背景等。
            </p>
            <textarea
              v-model="draftCustomPrompt"
              class="project-custom-prompt-input"
              placeholder="例如：本项目使用 Vue 3 + TypeScript；修改代码后请优先运行类型检查；回复使用简体中文……"
            />
            <div class="project-skills-actions">
              <button type="button" :disabled="promptSaving || !hasPromptUnsavedChanges" @click="draftCustomPrompt = savedCustomPrompt">
                还原
              </button>
              <button
                type="button"
                class="btn-primary"
                :disabled="promptSaving || !hasPromptUnsavedChanges"
                @click="saveCustomPrompt"
              >
                {{ promptSaving ? t('common.loading') : t('common.save') }}
              </button>
            </div>
          </template>

          <template v-else-if="activeSection === 'memory'">
            <div class="project-memory-hero">
              <div class="project-memory-icon" aria-hidden="true">✦</div>
              <div>
                <h4>{{ t('agent.projectMemoryTitle') }}</h4>
                <p>{{ t('agent.projectMemoryDesc') }}</p>
              </div>
            </div>
            <div class="project-memory-editor">
              <div class="project-memory-editor-head">
                <span>{{ t('agent.projectMemoryContent') }}</span>
                <span>{{ t('agent.projectMemoryCharCount', { count: draftMemory.length }) }}</span>
              </div>
              <textarea
                v-model="draftMemory"
                class="project-custom-prompt-input project-memory-input"
                :placeholder="t('agent.projectMemoryPlaceholder')"
              />
            </div>
            <p class="project-memory-tip">{{ t('agent.projectMemoryTip') }}</p>
            <div class="project-skills-actions">
              <button type="button" :disabled="memorySaving || draftMemory === savedMemory" @click="draftMemory = savedMemory">
                {{ t('agent.projectMemoryRestore') }}
              </button>
              <button
                type="button"
                class="btn-primary"
                :disabled="memorySaving || draftMemory === savedMemory"
                @click="saveMemory"
              >
                {{ memorySaving ? t('common.loading') : t('common.save') }}
              </button>
            </div>
          </template>

          <ProjectResourcesPanel
            v-else-if="activeSection === 'resources'"
            :project="project"
          />
        </section>
      </div>
    </div>
  </Transition>

  <Transition name="modal-fade">
    <div v-if="detailOpen" class="project-skills-overlay project-skills-detail-overlay" @click.self="closeDetail">
      <div class="project-skills-detail-modal">
        <header class="project-skills-header">
          <div>
            <h3>{{ detailSkill?.name || detailSkill?.id || t('agent.skillsViewDetail') }}</h3>
            <p v-if="detailSkill" class="project-skills-subtitle">{{ detailSkill.id }}</p>
          </div>
          <button type="button" class="project-skills-close" @click="closeDetail">×</button>
        </header>

        <div v-if="detailLoading" class="project-skills-state">{{ t('common.loading') }}</div>
        <template v-else-if="detailSkill">
          <p v-if="detailSkill.description" class="project-skills-detail-desc">{{ detailSkill.description }}</p>
          <pre class="project-skills-detail-content">{{ detailSkill.content }}</pre>
        </template>
      </div>
    </div>
  </Transition>
  <SkillImportDialog
    :open="importOpen"
    :project-id="project?.id"
    @close="closeImportDialog"
    @imported="onImported"
  />
  <FloatingTooltip :tooltip="viewTooltip" />
</template>

<style scoped>
.project-skills-overlay {
  position: fixed;
  inset: 0;
  z-index: 130;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(58, 54, 50, 0.35);
  backdrop-filter: blur(4px);
  padding: 1rem;
}

.project-skills-detail-overlay {
  z-index: 131;
}

.project-skills-modal {
  width: min(560px, 92vw);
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

.project-config-modal {
  width: min(980px, 94vw);
  min-height: min(560px, 78vh);
  flex-direction: row;
  padding: 0;
}

.project-config-sidebar {
  width: 11rem;
  flex-shrink: 0;
  padding: 1rem 0.75rem;
  border-right: 1px solid var(--border);
  background: rgba(248, 240, 230, 0.45);
}

.project-config-sidebar-title {
  padding: 0 0.55rem 0.7rem;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--text-muted);
}

.project-config-tab {
  width: 100%;
  justify-content: flex-start;
  padding: 0.65rem 0.75rem;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: 14px;
  font-weight: 600;
  box-shadow: none;
}

.project-config-tab:hover,
.project-config-tab.active {
  background: var(--surface);
  border-color: var(--border);
  color: var(--text);
  transform: none;
}

.project-config-content {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  padding: 1rem 1.1rem;
}

.project-mcp-panel {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.project-skills-detail-modal {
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

.project-skills-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.5rem;
}

.project-skills-header h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}

.project-skills-subtitle {
  margin: 0.25rem 0 0;
  font-size: 12.5px;
  color: var(--text-muted);
}

.project-skills-close {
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

.project-skills-desc {
  margin: 0 0 0.45rem;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-muted);
}

/* 目录行：标签 + 可点击路径胶囊（点击在 Finder 打开，视觉与全局 Skill 面板一致）。 */
.project-skills-path {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin: 0 0 0.75rem;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-muted);
  word-break: break-all;
}

.project-skills-path-label {
  flex-shrink: 0;
  color: var(--text-muted);
}

.project-skills-path-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  min-width: 0;
  max-width: 100%;
  padding: 0.18rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text-secondary);
  font-size: 12px;
  font-family: var(--font-mono, ui-monospace, monospace);
  box-shadow: none;
}

.project-skills-path-chip svg {
  width: 0.85rem;
  height: 0.85rem;
  flex-shrink: 0;
  color: var(--text-muted);
}

.project-skills-path-chip-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-skills-path-chip:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.45);
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.project-skills-path-chip:hover:not(:disabled) svg {
  color: var(--primary-hover);
}

.project-skills-path-chip:disabled {
  cursor: default;
  opacity: 0.6;
}

.project-skills-toolbar {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.65rem;
}

.project-skills-add-btn {
  flex-shrink: 0;
  font-size: 13px;
}

.project-skills-search {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  width: 100%;
  padding: 0.45rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  box-shadow: var(--shadow-inset-sm);
}

.project-skills-search svg {
  width: 0.95rem;
  height: 0.95rem;
  color: var(--text-faint);
  flex-shrink: 0;
}

.project-skills-search input {
  width: 100%;
  border: none;
  background: transparent;
  padding: 0;
  font-size: 13.5px;
  color: var(--text);
  box-shadow: none;
}

.project-skills-search input:focus {
  outline: none;
}

.project-skills-list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 0.45rem;
}

.project-skills-selected-count {
  font-weight: 500;
  color: var(--text-muted);
}

.project-skills-state {
  padding: 1.5rem 0;
  text-align: center;
  font-size: 13.5px;
  color: var(--text-muted);
}

.project-skills-list {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 0.15rem;
}

.project-skills-item {
  display: flex;
  align-items: flex-start;
  gap: 0.65rem;
  padding: 0.65rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  cursor: pointer;
}

.project-skills-item.selected {
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(248, 240, 230, 0.75);
}

.project-skills-item input[type='checkbox'] {
  margin-top: 0.15rem;
  width: 1rem;
  height: 1rem;
  accent-color: var(--primary);
  flex-shrink: 0;
}

.project-skills-item-body {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
  flex: 1;
}

.project-skills-item-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}

.project-skills-item-desc {
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--text-secondary);
}

.project-skills-item-id {
  font-size: 11px;
  color: var(--text-faint);
  font-family: var(--font-mono, ui-monospace, monospace);
}

.project-skills-view-btn {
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

.project-skills-view-btn svg {
  width: 1rem;
  height: 1rem;
}

.project-skills-view-btn:hover {
  background: var(--primary-light);
  border-color: rgba(184, 149, 106, 0.25);
  color: var(--primary-hover);
  transform: none;
}

/* 右侧操作区：查看 + 删除，横排且不换行，避免两个按钮把卡片撑高。 */
.project-skills-item-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.15rem;
  flex-shrink: 0;
}

.project-skills-delete-btn:hover:not(:disabled) {
  background: var(--danger-light);
  border-color: rgba(199, 91, 91, 0.3);
  color: var(--danger);
}

.project-skills-delete-btn:disabled {
  cursor: default;
  opacity: 0.5;
}

.project-skills-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  padding-top: 0.75rem;
  margin-top: 0.35rem;
  border-top: 1px solid var(--border);
}

.project-custom-prompt-input {
  flex: 1;
  min-height: 18rem;
  width: 100%;
  resize: none;
  padding: 0.75rem 0.85rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  color: var(--text);
  font-size: 14px;
  line-height: 1.6;
  box-shadow: var(--shadow-inset-sm);
}

.project-memory-hero {
  display: flex;
  align-items: flex-start;
  gap: 0.7rem;
  padding: 0.8rem 0;
  color: var(--text-secondary);
}

.project-memory-icon {
  display: grid;
  place-items: center;
  width: 1.9rem;
  height: 1.9rem;
  flex: 0 0 auto;
  border: 1px solid rgba(184, 149, 106, 0.35);
  border-radius: 8px;
  background: rgba(248, 240, 230, 0.8);
  color: var(--primary);
  font-size: 16px;
}

.project-memory-hero h4 {
  margin: 0;
  color: var(--text);
  font-size: 15px;
}

.project-memory-hero p,
.project-memory-tip {
  margin: 0.25rem 0 0;
  color: var(--text-muted);
  font-size: 12.5px;
  line-height: 1.5;
}

.project-memory-editor {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  padding: 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: rgba(248, 240, 230, 0.35);
}

.project-memory-editor-head {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.55rem;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 600;
}

.project-memory-editor-head span:last-child {
  color: var(--text-faint);
  font-weight: 500;
}

.project-memory-input {
  flex: 1;
  min-height: 20rem;
  background: var(--surface);
}

.project-memory-tip {
  margin-top: 0.55rem;
}

.project-skills-detail-desc {
  margin: 0 0 0.75rem;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.project-skills-detail-content {
  flex: 1;
  min-height: 0;
  margin: 0;
  overflow: auto;
  padding: 0.65rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12.5px;
  line-height: 1.55;
  background: var(--bg-deep);
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
}

.core-agent-list {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  margin-bottom: 0.6rem;
}

.core-agent-item {
  display: flex;
  align-items: flex-start;
  gap: 0.65rem;
  padding: 0.75rem 0.8rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  cursor: pointer;
}

.core-agent-item.selected {
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(248, 240, 230, 0.75);
}

.core-agent-item input[type='radio'] {
  margin-top: 0.15rem;
  width: 1rem;
  height: 1rem;
  accent-color: var(--primary);
  flex-shrink: 0;
}

.core-agent-item-body {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  min-width: 0;
  flex: 1;
}

.core-agent-item-title {
  font-size: 14px;
  font-weight: 650;
  color: var(--text);
}

.core-agent-item-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.core-agent-hint {
  margin: 0 0 0.6rem;
  font-size: 12px;
  color: var(--text-muted);
}

.project-skills-inline-success {
  margin-bottom: 0.5rem;
  padding: 0.55rem 0.7rem;
  border-radius: var(--radius-sm);
  background: var(--success-bg);
  color: var(--success-text);
  font-size: 13px;
  border: 1px solid var(--success-border);
}

.project-skills-inline-error {
  margin-bottom: 0.5rem;
  padding: 0.55rem 0.7rem;
  border-radius: var(--radius-sm);
  background: var(--danger-light);
  color: var(--danger);
  font-size: 13px;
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

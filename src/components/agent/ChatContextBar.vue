<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import cursorIcon from '@/assets/images/project-open-apps/cursor.png'
import finderIcon from '@/assets/images/project-open-apps/finder.png'
import itermIcon from '@/assets/images/project-open-apps/iterm.png'
import terminalIcon from '@/assets/images/project-open-apps/terminal.png'
import vscodeIcon from '@/assets/images/project-open-apps/vscode.png'
import xcodeIcon from '@/assets/images/project-open-apps/xcode.png'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import { useToast } from '@/composables/useToast'
import { usePlatformCapabilities } from '@/composables/usePlatformCapabilities'
import type { ProjectPresetTask, ProjectPresetTaskType } from '@shared/agents/types'

const props = defineProps<{
  projectName: string
  sessionTitle: string
  projectDescription?: string
  sessionDescription?: string
  rootPath: string
  sidePanelOpen: boolean
  presetTasks?: ProjectPresetTask[]
  interactionDisabled?: boolean
  showParallelPanel?: boolean
  parallelPanelOpen?: boolean
  parallelPanelLoading?: boolean
}>()

const emit = defineEmits<{
  'open-preset-tasks': []
  'run-preset-task': [task: ProjectPresetTask]
  'edit-preset-task': [task: ProjectPresetTask]
  'toggle-side-panel': []
  'toggle-parallel-panel': []
  'open-code-editor': []
  'open-git-control': []
}>()

const { t } = useI18n({ useScope: 'global' })
const toast = useToast()
const { tooltip: sidePanelTooltip, show: showSidePanelTooltip, hide: hideSidePanelTooltip } = useFloatingTooltip()
const {
  tooltip: contextDescriptionTooltip,
  show: showContextDescriptionTooltip,
  moveX: moveContextDescriptionTooltipX,
  hide: hideContextDescriptionTooltip,
} = useFloatingTooltip()
const {
  tooltip: presetTaskTooltip,
  show: showPresetTaskTip,
  hide: hidePresetTaskTip,
} = useFloatingTooltip()
let contextDescriptionCloseTimer: number | null = null
const openAppMenuOpen = ref(false)
const openAppButtonRef = ref<HTMLButtonElement | null>(null)
const openAppMenuRef = ref<HTMLElement | null>(null)
const openAppMenuStyle = ref<Record<string, string>>({})
const presetTaskMenuOpen = ref(false)
const presetTaskButtonRef = ref<HTMLButtonElement | null>(null)
const presetTaskMenuRef = ref<HTMLElement | null>(null)
const presetTaskMenuStyle = ref<Record<string, string>>({})
let presetTaskCloseTimer: number | null = null
const actionsMenuOpen = ref(false)
const actionsButtonRef = ref<HTMLButtonElement | null>(null)
const actionsMenuRef = ref<HTMLElement | null>(null)
const actionsMenuStyle = ref<Record<string, string>>({})
const codegraphDialogOpen = ref(false)
const codegraphGenerating = ref(false)
const codegraphUpdating = ref(false)
const codegraphCancelRequested = ref(false)
const codegraphBusy = computed(() => codegraphGenerating.value || codegraphUpdating.value)
const codegraphTooltipText = computed(() => (
  codegraphBusy.value
    ? t('agent.codegraphBusyTooltip')
    : t('agent.codegraphTooltip')
))
const sidePanelTooltipText = computed(() => (
  props.sidePanelOpen ? t('agent.collapseProjectPanel') : t('agent.expandProjectPanel')
))
const openAppTooltipText = computed(() => t('agent.openProjectWithAppTooltip'))
const presetTaskTooltipText = computed(() => t('agent.projectPresetTasksTooltip'))
const parallelPanelTooltipText = computed(() => t('agent.parallelRequirementsTooltip'))
const codeEditorTooltipText = computed(() => t('agent.projectSideTabCodeEditor'))
const actionsMenuTooltipText = computed(() => t('agent.contextMoreActions'))
const gitControlTooltipText = computed(() => t('agent.gitControlTooltip'))
const interactionDisabledTooltip = computed(() => {
  if (props.parallelPanelLoading) return t('common.loading')
  if (props.parallelPanelOpen) return '多需求隔离串行面板打开中，此功能不可用'
  if (props.sidePanelOpen) return '右侧侧边栏打开中，此功能不可用'
  return props.interactionDisabled ? t('agent.sessionGenerating') : ''
})
// 侧边栏开关按钮自身的提示：它只负责开/关右侧面板，不受“面板已打开/正在生成”这类禁用文案影响
const sideToggleTooltipText = computed(() => {
  if (props.parallelPanelLoading) return t('common.loading')
  if (props.parallelPanelOpen) return '多需求隔离串行面板打开中，此功能不可用'
  return sidePanelTooltipText.value
})
const presetTasks = computed(() => props.presetTasks ?? [])
const presetTaskTypeLabels = computed<Record<ProjectPresetTaskType, string>>(() => ({
  silent_shell: t('agent.projectPresetTaskTypeSilentShell'),
  terminal_shell: t('agent.projectPresetTaskTypeTerminalShell'),
  multi_terminal: t('agent.projectPresetTaskTypeMultiTerminal'),
  ai_task: t('agent.projectPresetTaskTypeAiTask'),
  workflow: t('agent.projectPresetTaskTypeWorkflow'),
  markdown: t('agent.projectPresetTaskTypeMarkdown'),
}))

function presetTaskDescription(task: ProjectPresetTask) {
  if (task.description?.trim()) return task.description.trim()
  if (task.type === 'multi_terminal') {
    const count = task.terminalCommands?.length ?? 0
    return count ? t('agent.projectPresetTaskMultiTerminalCount', { count }) : t('agent.projectPresetTaskNoDesc')
  }
  return task.content || t('agent.projectPresetTaskNoDesc')
}
const PROJECT_OPEN_APP_STORAGE_KEY = 'forge:last-project-open-app'

const projectOpenApps = [
  { id: 'vscode', label: 'VS Code', iconSrc: vscodeIcon },
  { id: 'cursor', label: 'Cursor', iconSrc: cursorIcon },
  { id: 'finder', label: 'Finder', iconSrc: finderIcon },
  { id: 'terminal', label: 'Terminal', iconSrc: terminalIcon },
  { id: 'iterm', label: 'iTerm2', iconSrc: itermIcon },
  { id: 'xcode', label: 'Xcode', iconSrc: xcodeIcon },
] as const

type ProjectOpenApp = (typeof projectOpenApps)[number]['id']

/**
 * 当前平台可用的「打开方式」。
 *
 * iTerm2 / Xcode 是 macOS 独占应用，Windows 上既装不了也打不开，
 * 因此在这两个平台上把入口过滤掉（macOS 上列表与原来完全一致）。
 * Terminal 在 Windows 上映射到 Windows Terminal，Finder 映射到资源管理器
 * （底层 `finder` 这个 id 不变，只是展示名不同 —— Windows 上叫 "Finder" 会让用户困惑）。
 */
const { isWindows, externalTerminalLabel } = usePlatformCapabilities()
const availableProjectOpenApps = computed(() => {
  if (!isWindows.value) return projectOpenApps
  return projectOpenApps
    .filter((item) => item.id !== 'iterm' && item.id !== 'xcode')
    .map((item) => {
      if (item.id === 'terminal') return { ...item, label: externalTerminalLabel.value }
      if (item.id === 'finder') return { ...item, label: t('agent.projectOpenAppExplorer') }
      return item
    })
})

function isProjectOpenApp(value: unknown): value is ProjectOpenApp {
  return projectOpenApps.some((item) => item.id === value)
}

function getStoredProjectOpenApp(): ProjectOpenApp {
  if (typeof window === 'undefined') return 'vscode'
  try {
    const stored = window.localStorage.getItem(PROJECT_OPEN_APP_STORAGE_KEY)
    if (isProjectOpenApp(stored)) return stored
  } catch {
    return 'vscode'
  }
  return 'vscode'
}

function storeProjectOpenApp(app: ProjectOpenApp) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PROJECT_OPEN_APP_STORAGE_KEY, app)
  } catch {
    return
  }
}

const lastOpenAppId = ref<ProjectOpenApp>(getStoredProjectOpenApp())
const lastOpenApp = computed(() => (
  projectOpenApps.find((item) => item.id === lastOpenAppId.value) ?? projectOpenApps[0]
))
const openLastAppTooltipText = computed(() => `${openAppTooltipText.value}: ${lastOpenApp.value.label}`)

async function updateOpenAppMenuPosition() {
  const button = openAppButtonRef.value
  if (!button) return

  const rect = button.getBoundingClientRect()
  const menuWidth = 178
  const margin = 12
  const left = Math.min(
    Math.max(rect.right - menuWidth, margin),
    window.innerWidth - menuWidth - margin,
  )
  openAppMenuStyle.value = {
    top: `${Math.round(rect.bottom + 8)}px`,
    left: `${Math.round(left)}px`,
    width: `${menuWidth}px`,
  }
  await nextTick()
}

async function updatePresetTaskMenuPosition() {
  const button = presetTaskButtonRef.value
  if (!button) return

  const rect = button.getBoundingClientRect()
  const menuWidth = 360
  const margin = window.innerWidth - rect.left - rect.width
  const left = Math.min(
    Math.max(rect.left, margin),
    window.innerWidth - menuWidth - margin,
  )
  presetTaskMenuStyle.value = {
    top: `${Math.round(rect.bottom + 8)}px`,
    left: `${Math.round(left)}px`,
    width: `${menuWidth}px`,
  }
  await nextTick()
}

function clearPresetTaskCloseTimer() {
  if (!presetTaskCloseTimer) return
  window.clearTimeout(presetTaskCloseTimer)
  presetTaskCloseTimer = null
}

async function openPresetTaskMenu() {
  clearPresetTaskCloseTimer()
  hideSidePanelTooltip()
  hidePresetTaskTip()
  openAppMenuOpen.value = false
  presetTaskMenuOpen.value = true
  await updatePresetTaskMenuPosition()
}

function togglePresetTaskMenu() {
  // if (props.interactionDisabled) return
  hidePresetTaskTip()
  if (presetTaskMenuOpen.value) {
    presetTaskMenuOpen.value = false
    return
  }
  openPresetTaskMenu()
}

function scheduleClosePresetTaskMenu() {
  // 鼠标移出按钮/菜单时只隐藏 tooltip，不自动关闭面板。
  // 面板通过点击内部按钮（执行/编辑/管理）、再次点击开关按钮或点击面板外部关闭。
  hidePresetTaskTip()
}

function openPresetTasksModal() {
  presetTaskMenuOpen.value = false
  clearPresetTaskCloseTimer()
  emit('open-preset-tasks')
}

function runPresetTask(task: ProjectPresetTask) {
  presetTaskMenuOpen.value = false
  clearPresetTaskCloseTimer()
  emit('run-preset-task', task)
}

function editPresetTask(task: ProjectPresetTask) {
  presetTaskMenuOpen.value = false
  clearPresetTaskCloseTimer()
  emit('edit-preset-task', task)
}

function presetTaskActionLabel(task: ProjectPresetTask) {
  return task.type === 'markdown' ? '查看' : t('agent.projectPresetTaskRun')
}

function presetTaskAutoClose(task: ProjectPresetTask) {
  return task.autoClose === true || task.terminalCommands?.some((command) => command.autoClose === true) === true
}

async function toggleOpenAppMenu() {
  hideSidePanelTooltip()
  presetTaskMenuOpen.value = false
  actionsMenuOpen.value = false
  openAppMenuOpen.value = !openAppMenuOpen.value
  if (openAppMenuOpen.value) await updateOpenAppMenuPosition()
}

async function toggleActionsMenu() {
  hideSidePanelTooltip()
  hidePresetTaskTip()
  openAppMenuOpen.value = false
  presetTaskMenuOpen.value = false
  actionsMenuOpen.value = !actionsMenuOpen.value
  if (actionsMenuOpen.value) await updateActionsMenuPosition()
}

async function updateActionsMenuPosition() {
  const button = actionsButtonRef.value
  if (!button) return

  const rect = button.getBoundingClientRect()
  const menuWidth = 190
  const margin = 12
  const left = Math.min(
    Math.max(rect.right - menuWidth, margin),
    window.innerWidth - menuWidth - margin,
  )
  actionsMenuStyle.value = {
    top: `${Math.round(rect.bottom + 8)}px`,
    left: `${Math.round(left)}px`,
    width: `${menuWidth}px`,
  }
  await nextTick()
}

function closeActionsMenu() {
  actionsMenuOpen.value = false
}

async function openProjectWithApp(app: ProjectOpenApp) {
  openAppMenuOpen.value = false
  hideSidePanelTooltip()
  lastOpenAppId.value = app
  storeProjectOpenApp(app)
  try {
    await bridge.app.openProjectPath({ path: props.rootPath, app })
  } catch (error) {
    toast.show(error instanceof Error ? error.message : String(error), 'error')
  }
}

async function openLastProjectApp() {
  await openProjectWithApp(lastOpenApp.value.id)
}

function openCodegraphDialog() {
  hideSidePanelTooltip()
  openAppMenuOpen.value = false
  presetTaskMenuOpen.value = false
  codegraphDialogOpen.value = true
}

function closeCodegraphDialog() {
  if (codegraphBusy.value) return
  codegraphDialogOpen.value = false
}

/**
 * 取消按钮：任务进行中时中止后端双图谱任务并关闭弹窗；空闲时等价于关闭弹窗。
 * 取消后由 generate/sync 的 catch 复位 busy 状态，这里只负责发起中止与收尾 UI。
 */
async function cancelCodegraphTask() {
  if (!codegraphBusy.value) {
    codegraphDialogOpen.value = false
    return
  }
  codegraphCancelRequested.value = true
  try {
    await bridge.app.cancelProjectCodegraph(props.rootPath)
  } catch {
    // 取消调用失败不阻塞 UI；后端 runCommand 的超时（20 分钟）仍会兜底结束任务。
  }
  codegraphGenerating.value = false
  codegraphUpdating.value = false
  codegraphDialogOpen.value = false
  toast.show('已取消知识图谱任务', 'info')
}

async function openGraphWebsite(url: string) {
  try {
    await bridge.app.openExternal(url)
  } catch (error) {
    toast.show(error instanceof Error ? error.message : String(error), 'error')
  }
}

async function confirmGenerateCodegraph() {
  if (codegraphBusy.value) return
  codegraphGenerating.value = true
  try {
    const status = await bridge.app.checkProjectCodegraph(props.rootPath)
    if (status.codegraph && status.codeReviewGraph) {
      toast.show('当前项目已存在知识图谱，无需重复初始化，请点击“更新双图谱”同步最新内容。', 'info')
      return
    }

    await bridge.app.generateProjectCodegraph(props.rootPath)
    codegraphDialogOpen.value = false
    toast.show('项目双知识图谱初始化完成', 'success')
  } catch (error) {
    // 用户主动取消时后端抛「已取消」，由取消按钮统一提示，不再报错。
    if (codegraphCancelRequested.value) {
      codegraphCancelRequested.value = false
    } else {
      toast.show(error instanceof Error ? error.message : String(error), 'error')
    }
  } finally {
    codegraphGenerating.value = false
  }
}

async function syncCodegraph() {
  if (codegraphBusy.value) return
  codegraphUpdating.value = true
  try {
    await bridge.app.syncProjectCodegraph(props.rootPath)
    codegraphDialogOpen.value = false
    toast.show('项目双知识图谱更新完成', 'success')
  } catch (error) {
    // 用户主动取消时后端抛「已取消」，由取消按钮统一提示，不再报错。
    if (codegraphCancelRequested.value) {
      codegraphCancelRequested.value = false
    } else {
      toast.show(error instanceof Error ? error.message : String(error), 'error')
    }
  } finally {
    codegraphUpdating.value = false
  }
}

function handleCodegraphDialogKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  event.preventDefault()
  // 任务进行中按 Escape 等价于点击「取消」：中止任务并关闭弹窗。
  if (codegraphBusy.value) {
    void cancelCodegraphTask()
    return
  }
  closeCodegraphDialog()
}

defineExpose({ openCodegraphDialog })

function toggleSidePanel() {
  if (props.parallelPanelOpen) return
  hideSidePanelTooltip()
  openAppMenuOpen.value = false
  presetTaskMenuOpen.value = false
  emit('toggle-side-panel')
}

function toggleParallelPanel() {
  if (props.interactionDisabled || props.sidePanelOpen) return
  hideSidePanelTooltip()
  openAppMenuOpen.value = false
  presetTaskMenuOpen.value = false
  actionsMenuOpen.value = false
  emit('toggle-parallel-panel')
}

function openCodeEditor() {
  if (props.interactionDisabled) return
  hideSidePanelTooltip()
  openAppMenuOpen.value = false
  presetTaskMenuOpen.value = false
  actionsMenuOpen.value = false
  emit('open-code-editor')
}

function openGitControl() {
  // if (props.interactionDisabled) return
  hideSidePanelTooltip()
  openAppMenuOpen.value = false
  presetTaskMenuOpen.value = false
  actionsMenuOpen.value = false
  emit('open-git-control')
}

function clearContextDescriptionCloseTimer() {
  if (!contextDescriptionCloseTimer) return
  window.clearTimeout(contextDescriptionCloseTimer)
  contextDescriptionCloseTimer = null
}

function showContextTooltip(event: Event, text?: string) {
  const content = text?.trim()
  if (!content) return
  clearContextDescriptionCloseTimer()
  showContextDescriptionTooltip(event, content, 'bottom', { followMouseOnShow: true })
}

function scheduleHideContextTooltip() {
  clearContextDescriptionCloseTimer()
  contextDescriptionCloseTimer = window.setTimeout(() => {
    // 图片右键菜单是由 AgentPanel Teleport 到 body 的，鼠标从 Markdown 浮层移到
    // “复制图片”菜单时会触发浮层 mouseleave。此时不要关闭浮层，否则菜单刚出现，
    // 背后的 Markdown 内容就会消失。
    if (document.querySelector('.image-context-menu')) {
      scheduleHideContextTooltip()
      return
    }
    hideContextDescriptionTooltip()
    contextDescriptionCloseTimer = null
  }, 260)
}

const projectTooltipText = computed(() => props.projectDescription?.trim() ?? '')
const sessionTooltipText = computed(() => props.sessionDescription?.trim() ?? '')

function handleDocumentClick(event: MouseEvent) {
  const target = event.target as Node | null
  if (!target) return
  // 点击面板外部时关闭预置任务面板或“打开应用”菜单；
  // 点击面板内部（开关按钮 / 菜单自身）则不关闭。
  if (
    presetTaskMenuOpen.value &&
    !presetTaskButtonRef.value?.contains(target) &&
    !presetTaskMenuRef.value?.contains(target)
  ) {
    presetTaskMenuOpen.value = false
  }
  if (
    openAppMenuOpen.value &&
    !openAppButtonRef.value?.contains(target) &&
    !openAppMenuRef.value?.contains(target)
  ) {
    openAppMenuOpen.value = false
  }
  if (
    actionsMenuOpen.value &&
    !actionsButtonRef.value?.contains(target) &&
    !actionsMenuRef.value?.contains(target)
  ) {
    actionsMenuOpen.value = false
  }
}

function handleWindowResize() {
  if (openAppMenuOpen.value) void updateOpenAppMenuPosition()
  if (presetTaskMenuOpen.value) void updatePresetTaskMenuPosition()
  if (actionsMenuOpen.value) void updateActionsMenuPosition()
}

onMounted(() => {
  document.addEventListener('click', handleDocumentClick)
  window.addEventListener('resize', handleWindowResize)
})

onBeforeUnmount(() => {
  clearPresetTaskCloseTimer()
  clearContextDescriptionCloseTimer()
  document.removeEventListener('click', handleDocumentClick)
  window.removeEventListener('resize', handleWindowResize)
})
</script>

<template>
  <div class="project-context-bar">
    <span
      class="project-context-name"
      :class="{ 'has-description': projectTooltipText }"
      tabindex="0"
      @mouseenter="showContextTooltip($event, projectTooltipText)"
      @mousemove="moveContextDescriptionTooltipX"
      @mouseleave="scheduleHideContextTooltip"
      @focus="showContextTooltip($event, projectTooltipText)"
      @blur="scheduleHideContextTooltip"
    >{{ projectName }}</span>
    <span class="project-context-sep" aria-hidden="true">/</span>
    <span
      class="project-context-session"
      :class="{ 'has-description': sessionTooltipText }"
      tabindex="0"
      @mouseenter="showContextTooltip($event, sessionTooltipText)"
      @mousemove="moveContextDescriptionTooltipX"
      @mouseleave="scheduleHideContextTooltip"
      @focus="showContextTooltip($event, sessionTooltipText)"
      @blur="scheduleHideContextTooltip"
    >{{ sessionTitle }}</span>
    <div class="project-context-path-group">
      <span class="project-context-divider" aria-hidden="true" />
      <span class="project-context-path-label">{{ t('agent.projectPathLabel') }}</span>
      <span class="project-context-path">{{ rootPath }}</span>
    </div>
    <span class="project-context-open-app-control" :class="{ open: openAppMenuOpen }">
      <button
        type="button"
        class="project-context-open-app-main-btn"
        :aria-label="openLastAppTooltipText"
        @mouseenter="showSidePanelTooltip($event, openLastAppTooltipText)"
        @mouseleave="hideSidePanelTooltip"
        @focus="showSidePanelTooltip($event, openLastAppTooltipText)"
        @blur="hideSidePanelTooltip"
        @click.stop="openLastProjectApp"
      >
        <img class="project-open-app-icon open-app-main-icon" :src="lastOpenApp.iconSrc" alt="" aria-hidden="true">
      </button>
      <button
        ref="openAppButtonRef"
        type="button"
        class="project-context-open-app-menu-btn"
        :aria-label="openAppTooltipText"
        :aria-expanded="openAppMenuOpen"
        aria-haspopup="menu"
        @mouseenter="showSidePanelTooltip($event, openAppTooltipText)"
        @mouseleave="hideSidePanelTooltip"
        @focus="showSidePanelTooltip($event, openAppTooltipText)"
        @blur="hideSidePanelTooltip"
        @click.stop="toggleOpenAppMenu"
      >
        <svg class="open-app-chevron" viewBox="0 0 16 16" aria-hidden="true">
          <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
        </svg>
      </button>
    </span>
    <button
      ref="presetTaskButtonRef"
      type="button"
      class="project-context-preset-btn"
      :class="{ open: presetTaskMenuOpen }"
      :aria-label="presetTaskTooltipText"
      :aria-expanded="presetTaskMenuOpen"
      aria-haspopup="menu"
      @mouseenter="showPresetTaskTip($event, presetTaskTooltipText)"
      @mouseleave="scheduleClosePresetTaskMenu"
      @focus="showPresetTaskTip($event, presetTaskTooltipText)"
      @blur="scheduleClosePresetTaskMenu"
      @click="togglePresetTaskMenu"
    >
      <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
        <path
          d="M4 2.5h8A1.5 1.5 0 0 1 13.5 4v8A1.5 1.5 0 0 1 12 13.5H4A1.5 1.5 0 0 1 2.5 12V4A1.5 1.5 0 0 1 4 2.5Z"
          stroke="currentColor"
          stroke-width="1.25"
        />
        <path d="m6.4 5.4 3.7 2.4-3.7 2.4V5.4Z" fill="currentColor" />
      </svg>
    </button>
    <button
      type="button"
      class="project-context-git-control-btn"
      :aria-label="gitControlTooltipText"
      @mouseenter="showSidePanelTooltip($event, gitControlTooltipText)"
      @mouseleave="hideSidePanelTooltip"
      @focus="showSidePanelTooltip($event, gitControlTooltipText)"
      @blur="hideSidePanelTooltip"
      @click="openGitControl"
    >
      <svg viewBox="0 0 18 18" aria-hidden="true" fill="none">
        <circle cx="6.5" cy="4" r="2" stroke="currentColor" stroke-width="1.4" />
        <circle cx="6.5" cy="14" r="2" stroke="currentColor" stroke-width="1.4" />
        <circle cx="14" cy="9" r="2" stroke="currentColor" stroke-width="1.4" />
        <path d="M7.6 5.5a8 8 0 0 0 0 7M8.4 5.5c2.1.8 3.9 2 3.9 3.5 0 1.5-1.8 2.7-3.9 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
      </svg>
    </button>
    <button
      type="button"
      class="project-context-codegraph-btn"
      :aria-label="codegraphTooltipText"
      :disabled="codegraphBusy"
      @mouseenter="showSidePanelTooltip($event, codegraphTooltipText)"
      @mouseleave="hideSidePanelTooltip"
      @focus="showSidePanelTooltip($event, codegraphTooltipText)"
      @blur="hideSidePanelTooltip"
      @click="openCodegraphDialog"
    >
      <svg viewBox="0 0 18 18" aria-hidden="true" fill="none">
        <circle cx="9" cy="9" r="4.6" stroke="currentColor" stroke-width="1.35" />
        <circle cx="9" cy="3.4" r="1.25" stroke="currentColor" stroke-width="1.1" />
        <circle cx="13.85" cy="6.2" r="1.25" stroke="currentColor" stroke-width="1.1" />
        <circle cx="13.85" cy="11.8" r="1.25" stroke="currentColor" stroke-width="1.1" />
        <circle cx="9" cy="14.6" r="1.25" stroke="currentColor" stroke-width="1.1" />
        <circle cx="4.15" cy="11.8" r="1.25" stroke="currentColor" stroke-width="1.1" />
        <circle cx="4.15" cy="6.2" r="1.25" stroke="currentColor" stroke-width="1.1" />
        <circle cx="9" cy="9" r="1.4" fill="currentColor" />
      </svg>
    </button>
    <button
      ref="actionsButtonRef"
      type="button"
      class="project-context-actions-btn"
      :class="{ open: actionsMenuOpen }"
      :aria-label="actionsMenuTooltipText"
      :aria-expanded="actionsMenuOpen"
      aria-haspopup="menu"
      @mouseenter="showSidePanelTooltip($event, actionsMenuTooltipText)"
      @mouseleave="hideSidePanelTooltip"
      @focus="showSidePanelTooltip($event, actionsMenuTooltipText)"
      @blur="hideSidePanelTooltip"
      @click.stop="toggleActionsMenu"
    >
      <svg class="actions-more-icon" viewBox="0 0 16 16" aria-hidden="true">
        <path fill="currentColor" d="M3.5 8a1.25 1.25 0 1 1 2.5 0 1.25 1.25 0 0 1-2.5 0Zm3.25 0a1.25 1.25 0 1 1 2.5 0 1.25 1.25 0 0 1-2.5 0ZM10 8a1.25 1.25 0 1 1 2.5 0A1.25 1.25 0 0 1 10 8Z" />
      </svg>
    </button>
    <button
      type="button"
      class="project-context-side-toggle"
      :class="{ open: sidePanelOpen }"
      :aria-pressed="sidePanelOpen"
      :aria-label="sideToggleTooltipText"
      :disabled="parallelPanelOpen"
      @mouseenter="showSidePanelTooltip($event, sideToggleTooltipText)"
      @mouseleave="hideSidePanelTooltip"
      @focus="showSidePanelTooltip($event, sideToggleTooltipText)"
      @blur="hideSidePanelTooltip"
      @click="toggleSidePanel"
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path
          fill="currentColor"
          d="M2.5 3A1.5 1.5 0 0 1 4 1.5h8A1.5 1.5 0 0 1 13.5 3v10A1.5 1.5 0 0 1 12 14.5H4A1.5 1.5 0 0 1 2.5 13V3Zm1.5 0v10h5V3H4Zm6.5 0v10H12V3h-1.5Z"
        />
      </svg>
    </button>
    <FloatingTooltip :tooltip="sidePanelTooltip" />
    <FloatingTooltip :tooltip="presetTaskTooltip" />
    <FloatingTooltip
      :tooltip="contextDescriptionTooltip"
      markdown
      @mouseenter="clearContextDescriptionCloseTimer"
      @mouseleave="scheduleHideContextTooltip"
    />
    <Teleport to="body">
      <Transition name="codegraph-dialog-motion">
        <div
          v-if="codegraphDialogOpen"
          class="codegraph-dialog-backdrop"
          @mousedown.self="closeCodegraphDialog"
          @keydown="handleCodegraphDialogKeydown"
        >
          <section
            class="codegraph-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="codegraph-dialog-title"
          >
            <header class="codegraph-dialog-header">
              <span class="codegraph-dialog-icon" aria-hidden="true">
                <svg viewBox="0 0 20 20" fill="none">
                  <circle cx="10" cy="3.75" r="2" stroke="currentColor" stroke-width="1.5" />
                  <circle cx="4.5" cy="15.25" r="2" stroke="currentColor" stroke-width="1.5" />
                  <circle cx="15.5" cy="15.25" r="2" stroke="currentColor" stroke-width="1.5" />
                  <path d="M9 5.5 5.5 13.5M11 5.5l3.5 8M6.5 15.25h7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
                </svg>
              </span>
              <div>
                <h2 id="codegraph-dialog-title">创建/更新双知识图谱</h2>
                <p>{{ projectName }}</p>
              </div>
            </header>
            <div class="codegraph-dialog-body">
              <p>
                点击“初始化双图谱”后，将在当前项目中同时初始化 <code>.codegraph</code> 和 <code>.code-review-graph</code>，分别供 codegraph 与 code-review-graph MCP 使用；后续大模型可通过两套知识图谱检索项目相关信息。
              </p>
              <p>如果项目已经初始化过知识图谱，可点击“更新双图谱”，同时执行两个 MCP 的同步命令，更新两套图谱内容。</p>
              <p>两个图谱任务会并行执行；首次使用 code-review-graph 时，应用会在后台检查并通过 pipx 安装所需的 Python MCP。</p>
              <p>可根据项目定位决定是否将知识图谱内容上传到 Git 远端。</p>
              <div class="codegraph-website-links">
                <a
                  class="codegraph-website-link"
                  href="https://colbymchenry.github.io/codegraph/"
                  @click.prevent="openGraphWebsite('https://colbymchenry.github.io/codegraph/')"
                >
                  <span>
                    <small>codegraph 官网</small>
                    https://colbymchenry.github.io/codegraph/
                  </span>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path fill="currentColor" d="M9 2h5v5h-1.5V4.56L7.53 9.53 6.47 8.47l4.97-4.97H9V2Z" />
                    <path fill="currentColor" d="M3.5 3H7v1.5H3.5v8h8V9H13v3.5A1.5 1.5 0 0 1 11.5 14h-8A1.5 1.5 0 0 1 2 12.5v-8A1.5 1.5 0 0 1 3.5 3Z" />
                  </svg>
                </a>
                <a
                  class="codegraph-website-link"
                  href="https://code-review-graph.com/"
                  @click.prevent="openGraphWebsite('https://code-review-graph.com/')"
                >
                  <span>
                    <small>code-review-graph 官网</small>
                    https://code-review-graph.com/
                  </span>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path fill="currentColor" d="M9 2h5v5h-1.5V4.56L7.53 9.53 6.47 8.47l4.97-4.97H9V2Z" />
                    <path fill="currentColor" d="M3.5 3H7v1.5H3.5v8h8V9H13v3.5A1.5 1.5 0 0 1 11.5 14h-8A1.5 1.5 0 0 1 2 12.5v-8A1.5 1.5 0 0 1 3.5 3Z" />
                  </svg>
                </a>
              </div>
            </div>
            <footer class="codegraph-dialog-actions">
              <button type="button" @click="cancelCodegraphTask">
                {{ codegraphBusy ? '取消任务' : '取消' }}
              </button>
              <div class="codegraph-dialog-main-actions">
                <button
                  type="button"
                  class="secondary"
                  :disabled="codegraphBusy"
                  @click="syncCodegraph"
                >
                  <span v-if="codegraphUpdating" class="codegraph-action-spinner dark" aria-hidden="true" />
                  {{ codegraphUpdating ? '更新双图谱中...' : '更新双图谱' }}
                </button>
                <button
                  type="button"
                  class="primary"
                  :disabled="codegraphBusy"
                  autofocus
                  @click="confirmGenerateCodegraph"
                >
                  <span v-if="codegraphGenerating" class="codegraph-action-spinner" aria-hidden="true" />
                  {{ codegraphGenerating ? '初始化双图谱中...' : '初始化双图谱' }}
                </button>
              </div>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <div
        v-if="presetTaskMenuOpen"
        ref="presetTaskMenuRef"
        class="project-preset-task-menu"
        :style="presetTaskMenuStyle"
        role="menu"
        @mouseenter="clearPresetTaskCloseTimer"
        @mouseleave="scheduleClosePresetTaskMenu"
        @click.stop
      >
        <div class="project-preset-task-menu-head">
          <span>{{ t('agent.projectPresetTasksTooltip') }}</span>
          <button type="button" class="project-preset-task-manage-btn" @click="openPresetTasksModal">
            {{ t('agent.projectPresetTaskManage') }}
          </button>
        </div>
        <div v-if="presetTasks.length" class="project-preset-task-list">
          <div
            v-for="task in presetTasks"
            :key="task.id"
            class="project-preset-task-item"
            role="menuitem"
          >
            <div class="project-preset-task-info">
              <div class="project-preset-task-title-row">
                <span class="project-preset-task-name">{{ task.name }}</span>
                <span class="project-preset-task-type">{{ presetTaskTypeLabels[task.type] }}</span>
                <span v-if="presetTaskAutoClose(task)" class="project-preset-task-auto-close">自动关闭</span>
              </div>
              <p class="project-preset-task-desc">
                {{ presetTaskDescription(task) }}
              </p>
            </div>
            <div class="project-preset-task-actions">
              <button
                v-if="task.type === 'workflow'"
                type="button"
                class="project-preset-task-edit-btn"
                @click="editPresetTask(task)"
              >
                编辑
              </button>
              <button type="button" class="project-preset-task-run-btn" @click="runPresetTask(task)">
                {{ presetTaskActionLabel(task) }}
              </button>
            </div>
          </div>
        </div>
        <div v-else class="project-preset-task-empty">
          {{ t('agent.projectPresetTaskEmpty') }}
        </div>
      </div>
    </Teleport>
    <Teleport to="body">
      <div
        v-if="actionsMenuOpen"
        ref="actionsMenuRef"
        class="project-context-actions-menu"
        :style="actionsMenuStyle"
        @click.stop
      >
        <button
          v-if="showParallelPanel"
          type="button"
          class="project-context-actions-menu-item"
          :class="{ disabled: interactionDisabled || sidePanelOpen }"
          :disabled="interactionDisabled || sidePanelOpen"
          @click="toggleParallelPanel"
        >
          <span class="actions-menu-icon" aria-hidden="true">
            <svg viewBox="0 0 18 18" fill="none">
              <path
                d="M4.35 4.35h3.35c1.05 0 1.9.85 1.9 1.9v5.5c0 1.05.85 1.9 1.9 1.9h2.15"
                stroke="currentColor"
                stroke-width="1.55"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
              <path
                d="M4.35 13.65h3.35c.78 0 1.45-.47 1.74-1.14"
                stroke="currentColor"
                stroke-width="1.55"
                stroke-linecap="round"
                stroke-linejoin="round"
                opacity="0.58"
              />
              <path
                d="M12.05 2.75 14.65 5.35l-2.6 2.6M12.05 10.05l2.6 2.6-2.6 2.6"
                stroke="currentColor"
                stroke-width="1.55"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </span>
          <span class="actions-menu-label">{{ parallelPanelTooltipText }}</span>
        </button>
        <button
          type="button"
          class="project-context-actions-menu-item"
          :class="{ disabled: interactionDisabled }"
          :disabled="interactionDisabled"
          @click="openCodeEditor"
        >
          <span class="actions-menu-icon" aria-hidden="true">
            <svg viewBox="0 0 16 16" fill="none">
              <path
                d="M5.4 4.4 2.6 8l2.8 3.6M10.6 4.4 13.4 8l-2.8 3.6M9.35 3.6 6.65 12.4"
                stroke="currentColor"
                stroke-width="1.35"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </span>
          <span class="actions-menu-label">{{ codeEditorTooltipText }}</span>
        </button>
      </div>
    </Teleport>
    <Teleport to="body">
      <div
        v-if="openAppMenuOpen"
        ref="openAppMenuRef"
        class="project-open-app-menu"
        :style="openAppMenuStyle"
        @click.stop
      >
        <button
          v-for="item in availableProjectOpenApps"
          :key="item.id"
          type="button"
          class="project-open-app-item"
          :class="{ active: item.id === lastOpenApp.id }"
          @click="openProjectWithApp(item.id)"
        >
          <img class="project-open-app-icon" :src="item.iconSrc" alt="" aria-hidden="true">
          <span>{{ item.label }}</span>
        </button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.project-context-bar {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  padding: 0.55rem 1.5rem;
  border-bottom: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.35);
  min-width: 0;
  min-height: 2.65rem;
  height: 51px;
  font-weight: 700;
  transition: none;
  contain: layout style;
}

.project-context-name {
  /* font-size: 13px; */
  font-weight: inherit;
  color: var(--text);
  flex-shrink: 0;
}

.project-context-sep {
  flex-shrink: 0;
  /* font-size: 12px; */
  font-weight: inherit;
  color: var(--text-faint);
}

.project-context-session {
  /* font-size: 13px; */
  font-weight: inherit;
  color: var(--text);
  flex-shrink: 0;
  /* max-width: 28rem; */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.project-context-name.has-description,
.project-context-session.has-description {
  cursor: help;
}

.project-context-name:focus-visible,
.project-context-session:focus-visible {
  outline: 2px solid rgba(184, 149, 106, 0.36);
  outline-offset: 3px;
  border-radius: 5px;
}

.project-context-path-group {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  min-width: 0;
  margin-left: auto;
}

.project-context-divider {
  width: 1px;
  height: 1.25rem;
  margin-right: 0.2rem;
  background: rgba(158, 142, 122, 0.34);
  flex-shrink: 0;
}

.project-context-path-label {
  flex-shrink: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

.project-context-path {
  /* font-size: 13px; */
  font-weight: inherit;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: min(34vw, 30rem);
}

.project-context-preset-btn {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 1.75rem;
  height: 1.75rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.84);
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
  transition:
    color 0.16s ease,
    background 0.16s ease,
    border-color 0.16s ease;
}

.project-context-preset-btn:hover,
.project-context-preset-btn.open {
  color: var(--primary-hover);
  background: var(--primary-light);
  border-color: rgba(184, 149, 106, 0.36);
  transform: none;
}

.project-context-preset-btn svg {
  width: 1rem;
  height: 1rem;
}

.project-context-side-toggle,
.project-context-parallel-toggle,
.project-context-codegraph-btn,
.project-context-code-editor-btn,
.project-context-actions-btn,
.project-context-git-control-btn {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 1.75rem;
  height: 1.75rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.84);
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
  transition:
    color 0.16s ease,
    background 0.16s ease,
    border-color 0.16s ease;
}

.parallel-toggle-icon {
  display: block;
  width: 1.08rem;
  height: 1.08rem;
  color: #c7894b;
  filter: drop-shadow(0 1px 1px rgba(45, 36, 26, 0.1));
  transition:
    color 0.16s ease,
    transform 0.16s ease;
}

.project-context-parallel-toggle:hover .parallel-toggle-icon {
  color: var(--primary-hover);
  transform: rotate(-8deg) scale(1.04);
}

.project-context-parallel-toggle.loading {
  color: var(--primary-hover);
  background: var(--primary-light);
  opacity: 1;
}

.project-context-side-toggle:disabled,
.project-context-parallel-toggle:disabled,
.project-context-codegraph-btn:disabled,
.project-context-code-editor-btn:disabled,
.project-context-actions-btn:disabled,
.project-context-git-control-btn:disabled {
  cursor: not-allowed;
  opacity: 0.52;
  box-shadow: none;
}

.project-context-side-toggle:disabled:hover,
.project-context-parallel-toggle:disabled:hover,
.project-context-codegraph-btn:disabled:hover,
.project-context-code-editor-btn:disabled:hover,
.project-context-actions-btn:disabled:hover,
.project-context-git-control-btn:disabled:hover {
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.84);
  border-color: rgba(184, 149, 106, 0.22);
}

.parallel-toggle-spinner {
  width: 0.92rem;
  height: 0.92rem;
  border: 2px solid rgba(184, 149, 106, 0.28);
  border-top-color: var(--primary-hover);
  border-radius: 50%;
  animation: context-parallel-spin 0.75s linear infinite;
}

@keyframes context-parallel-spin {
  to {
    transform: rotate(360deg);
  }
}

.project-context-open-app-control {
  display: inline-flex;
  align-items: stretch;
  flex-shrink: 0;
  height: 1.75rem;
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.84);
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
  transition:
    color 0.16s ease,
    background 0.16s ease,
    border-color 0.16s ease;
}

.project-context-open-app-control:hover,
.project-context-open-app-control.open,
.project-context-side-toggle:hover,
.project-context-side-toggle.open,
.project-context-parallel-toggle:hover,
.project-context-codegraph-btn:hover,
.project-context-code-editor-btn:hover,
.project-context-actions-btn:hover,
.project-context-actions-btn.open,
.project-context-git-control-btn:hover,
.project-context-git-control-btn.open {
  color: var(--primary-hover);
  background: var(--primary-light);
  border-color: rgba(184, 149, 106, 0.36);
  transform: none;
}

.project-context-open-app-main-btn,
.project-context-open-app-menu-btn {
  display: grid;
  place-items: center;
  height: 100%;
  padding: 0;
  border: none;
  border-radius: 0;
  background: transparent;
  color: inherit;
  box-shadow: none;
}

.project-context-open-app-main-btn {
  width: 1.78rem;
}

.project-context-open-app-menu-btn {
  width: 1rem;
  border-left: 1px solid rgba(184, 149, 106, 0.18);
}

.project-context-open-app-main-btn:hover,
.project-context-open-app-menu-btn:hover {
  background: rgba(184, 149, 106, 0.1);
  transform: none;
}

.project-open-app-icon.open-app-main-icon {
  width: 1.05rem;
  height: 1.05rem;
}

.open-app-chevron {
  width: 0.62rem;
  height: 0.62rem;
  opacity: 0.72;
}

.project-context-side-toggle svg,
.project-context-codegraph-btn svg,
.project-context-code-editor-btn svg,
.project-context-actions-btn svg,
.project-context-git-control-btn svg {
  display: block;
  width: 1rem;
  height: 1rem;
}

.project-context-side-toggle svg {
  transform: translateY(0.5px);
}

.project-context-codegraph-btn {
  color: #678877;
}

.project-context-codegraph-btn:hover {
  color: #3f6f59;
}

.project-context-code-editor-btn {
  color: #47775a;
}

.project-context-code-editor-btn:hover {
  color: #356445;
}

.project-context-actions-btn {
  color: var(--text-muted);
}

.project-context-git-control-btn {
  color: #55757c;
}

.project-context-git-control-btn:hover {
  color: #3e5a61;
}

.actions-more-icon {
  width: 1rem;
  height: 1rem;
}

.project-context-actions-menu {
  position: fixed;
  z-index: 3000;
  display: flex;
  flex-direction: column;
  padding: 0.45rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.97);
  box-shadow: var(--shadow-float);
  backdrop-filter: blur(16px);
  animation: open-app-menu-in 0.16s ease;
}

.project-context-actions-menu-item {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  width: 100%;
  min-width: 0;
  padding: 0.46rem 0.5rem;
  border: none;
  border-radius: 10px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 700;
  text-align: left;
  box-shadow: none;
}

.project-context-actions-menu-item:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
  transform: none;
}

.project-context-actions-menu-item.disabled,
.project-context-actions-menu-item:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.actions-menu-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.08rem;
  height: 1.08rem;
  color: var(--primary-hover);
}

.actions-menu-icon svg {
  width: 1rem;
  height: 1rem;
}

.actions-menu-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.codegraph-dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 3600;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 31, 25, 0.28);
  backdrop-filter: blur(5px);
}

.codegraph-dialog-motion-enter-active,
.codegraph-dialog-motion-leave-active {
  transition: opacity 0.2s var(--ease-out);
}

.codegraph-dialog-motion-enter-active .codegraph-dialog,
.codegraph-dialog-motion-leave-active .codegraph-dialog {
  transition:
    opacity 0.2s var(--ease-out),
    transform 0.2s var(--ease-out);
}

.codegraph-dialog-motion-enter-from,
.codegraph-dialog-motion-leave-to {
  opacity: 0;
}

.codegraph-dialog-motion-enter-from .codegraph-dialog,
.codegraph-dialog-motion-leave-to .codegraph-dialog {
  opacity: 0;
  transform: translateY(10px) scale(0.97);
}

.codegraph-dialog {
  width: min(32rem, calc(100vw - 3rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.25);
  border-radius: 8px;
  background: #fffdf9;
  color: var(--text);
  box-shadow:
    0 24px 70px rgba(82, 68, 52, 0.22),
    0 8px 24px rgba(82, 68, 52, 0.12);
}

.codegraph-dialog-header {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 1rem 1.15rem 0.85rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
}

.codegraph-dialog-icon {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 2.25rem;
  height: 2.25rem;
  border-radius: 8px;
  background: rgba(77, 125, 99, 0.1);
  color: #4d7d63;
}

.codegraph-dialog-icon svg {
  width: 1.25rem;
  height: 1.25rem;
}

.codegraph-dialog-header h2 {
  margin: 0;
  color: var(--text);
  font-size: var(--text-lg);
  font-weight: 800;
  letter-spacing: 0;
}

.codegraph-dialog-header p {
  max-width: 24rem;
  margin: 0.2rem 0 0;
  overflow: hidden;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.codegraph-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  padding: 1rem 1.15rem;
}

.codegraph-dialog-body p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.65;
}

.codegraph-dialog-body code {
  padding: 0.12rem 0.32rem;
  border-radius: 4px;
  background: rgba(77, 125, 99, 0.1);
  color: #3f6f59;
  font-size: 0.9em;
  font-weight: 800;
}

.codegraph-website-links {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.55rem;
  margin-top: 0.25rem;
}

.codegraph-website-link {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  min-width: 0;
  padding: 0.65rem 0.75rem;
  border: 1px solid rgba(77, 125, 99, 0.2);
  border-radius: 8px;
  background: rgba(77, 125, 99, 0.06);
  color: #3f6f59;
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1.35;
  text-decoration: none;
}

.codegraph-website-link:hover {
  border-color: rgba(77, 125, 99, 0.38);
  background: rgba(77, 125, 99, 0.1);
  color: #315b47;
}

.codegraph-website-link span {
  min-width: 0;
  overflow-wrap: anywhere;
}

.codegraph-website-link small {
  display: block;
  margin-bottom: 0.12rem;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 800;
}

.codegraph-website-link svg {
  flex-shrink: 0;
  width: 1rem;
  height: 1rem;
}

.codegraph-dialog-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem;
  padding: 0.85rem 1.15rem 1rem;
  border-top: 1px solid rgba(184, 149, 106, 0.14);
}

.codegraph-dialog-main-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.65rem;
}

.codegraph-dialog-actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  min-width: 5.25rem;
  height: 2.25rem;
  padding: 0 0.9rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.8);
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 750;
  box-shadow: 0 2px 7px rgba(82, 68, 52, 0.08);
}

.codegraph-dialog-actions button:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.4);
  background: #fff;
  color: var(--text);
  transform: translateY(-1px);
}

.codegraph-dialog-actions button.secondary {
  border-color: rgba(77, 125, 99, 0.28);
  background: rgba(77, 125, 99, 0.08);
  color: #3f6f59;
}

.codegraph-dialog-actions button.secondary:hover:not(:disabled) {
  border-color: rgba(63, 111, 89, 0.42);
  background: rgba(77, 125, 99, 0.14);
  color: #315b47;
}

.codegraph-dialog-actions button.primary {
  border-color: rgba(63, 111, 89, 0.4);
  background: #4d7d63;
  color: #fff;
  box-shadow: 0 5px 14px rgba(63, 111, 89, 0.22);
}

.codegraph-dialog-actions button.primary:hover:not(:disabled) {
  border-color: #315b47;
  background: #3f6f59;
  color: #fff;
}

.codegraph-dialog-actions button:disabled {
  cursor: not-allowed;
  opacity: 0.58;
  box-shadow: none;
}

.codegraph-action-spinner {
  width: 0.82rem;
  height: 0.82rem;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #fff;
  border-radius: 50%;
  animation: context-parallel-spin 0.75s linear infinite;
}

.codegraph-action-spinner.dark {
  border-color: rgba(63, 111, 89, 0.22);
  border-top-color: #3f6f59;
}

.project-open-app-menu {
  position: fixed;
  z-index: 3000;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  padding: 0.45rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.96);
  box-shadow: var(--shadow-float);
  backdrop-filter: blur(16px);
  animation: open-app-menu-in 0.16s ease;
}

.project-preset-task-menu {
  position: fixed;
  z-index: 3000;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  max-height: min(15rem, calc(100vh - 5rem));
  padding: 0.55rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.97);
  box-shadow: var(--shadow-float);
  backdrop-filter: blur(16px);
  animation: open-app-menu-in 0.16s ease;
}

.project-preset-task-menu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.1rem 0.15rem 0.25rem;
  color: var(--text);
  font-size: 13px;
  font-weight: 800;
}

.project-preset-task-manage-btn {
  flex-shrink: 0;
  padding: 0.22rem 0.45rem;
  border: none;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 800;
  box-shadow: none;
}

.project-preset-task-manage-btn:hover {
  background: var(--primary-light);
  transform: none;
}

.project-preset-task-list {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  overflow: auto;
  padding-right: 0.1rem;
}

.project-preset-task-item {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  padding: 0.55rem;
  border-radius: 12px;
  background: transparent;
  transition: background 0.16s ease;
}

.project-preset-task-item:hover {
  background: rgba(184, 149, 106, 0.08);
}

.project-preset-task-info {
  min-width: 0;
  flex: 1;
}

.project-preset-task-title-row {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  min-width: 0;
}

.project-preset-task-name {
  min-width: 0;
  overflow: hidden;
  color: var(--text);
  font-size: 13.5px;
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-preset-task-type {
  flex-shrink: 0;
  padding: 0.08rem 0.35rem;
  border-radius: 999px;
  background: rgba(158, 142, 122, 0.12);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 800;
}

.project-preset-task-auto-close {
  flex-shrink: 0;
  padding: 0.08rem 0.35rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
  font-size: 11px;
  font-weight: 800;
}

.project-preset-task-desc {
  margin: 0.18rem 0 0;
  overflow: hidden;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-preset-task-actions {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: 0.38rem;
}

.project-preset-task-run-btn,
.project-preset-task-edit-btn {
  flex-shrink: 0;
  padding: 0.34rem 0.62rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  font-size: var(--text-xs);
  font-weight: 800;
  box-shadow: none;
}

.project-preset-task-run-btn {
  background: var(--primary);
  color: #fff;
}

.project-preset-task-edit-btn {
  background: rgba(255, 255, 255, 0.86);
  color: var(--primary-hover);
}

.project-preset-task-run-btn:hover {
  background: var(--primary-hover);
  color: #fff;
  transform: none;
}

.project-preset-task-edit-btn:hover {
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.project-preset-task-empty {
  padding: 1rem 0.75rem;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 700;
  text-align: center;
}

.project-open-app-item {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  width: 100%;
  padding: 0.42rem 0.5rem;
  border: none;
  border-radius: 10px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 700;
  text-align: left;
  box-shadow: none;
}

.project-open-app-item:hover {
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
  transform: none;
}

.project-open-app-item.active {
  background: var(--primary-light);
  color: var(--primary-hover);
}

.project-open-app-icon {
  flex-shrink: 0;
  width: 1.08rem;
  height: 1.08rem;
  object-fit: contain;
  filter: drop-shadow(0 1px 1px rgba(45, 36, 26, 0.14));
}

@keyframes open-app-menu-in {
  from {
    opacity: 0;
    transform: translateY(-0.25rem) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}
</style>

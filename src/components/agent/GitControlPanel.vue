<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { unwrapErrorMessage } from '@/i18n/utils/translate'
import type { AgentCodeReviewChange, AgentCodeReviewCommit, AgentCodeReviewPreview } from '@shared/bridge/ipc'
import type { GitTreeCommit, GitTreeFileChange } from '@shared/agents/types'

const props = defineProps<{
  open: boolean
  projectId: string
  rootPath: string
}>()

const emit = defineEmits<{
  close: []
}>()

const { t, te } = useI18n({ useScope: 'global' })

type GitControlTab = 'files' | 'commits'
const activeTab = ref<GitControlTab>('files')

const loading = ref(false)
const error = ref('')
const currentBranch = ref('')
const baselineBranch = ref('')
// 基线分支默认由后端基于 git 祖先关系推断；用户手动选择后不再被自动推断覆盖。
const baselineBranchTouched = ref(false)
const baselineSwitching = ref(false)
const localBranches = ref<string[]>([])
const remoteBranches = ref<string[]>([])
const baselineMenuOpen = ref(false)
const baselineSearch = ref('')
const baselineSelectRef = ref<HTMLElement | null>(null)
const baselineMenuRef = ref<HTMLElement | null>(null)
const baselineSearchInputRef = ref<HTMLInputElement | null>(null)
/** 基线切换失败的提示：以弹窗展示，不在面板内容区占用位置。 */
const baselineAlertOpen = ref(false)
const baselineAlertMessage = ref('')
/** 最近一次成功生效的基线分支（用于失败回退判断）。 */
const appliedBaselineBranch = ref('')
/** 已加载基线的项目 ID：项目切换时把基线恢复为后端自动推断值。 */
let loadedBaselineProjectId = ''
const commits = ref<AgentCodeReviewCommit[]>([])
const changesMap = ref<Record<string, AgentCodeReviewChange>>({})
type WorkspaceChange = {
  path: string
  status: string
  additions: number
  deletions: number
  binary?: boolean
  patch?: string
}
const workspaceFiles = ref<WorkspaceChange[]>([])
const selectedFileKey = ref('')

// commit 详情弹窗
const commitDetailOpen = ref(false)
const commitDetailLoading = ref(false)
const commitDetailError = ref('')
const commitDetailCommit = ref<GitTreeCommit | null>(null)
const commitDetailFiles = ref<GitTreeFileChange[]>([])
const commitDetailFileKey = ref('')
const commitDetailPatch = ref('')

// 提交模块（基于未提交改动 → commit 或 commit+push）
const commitMessage = ref('')
const commitGenerating = ref(false)
const commitLoading = ref(false)
const commitShouldPush = ref(false)
const commitMessageText = ref('')
// 提交模块收起/展开（节省窗口空间）
const commitBoxCollapsed = ref(false)

// AI 生成 commit 的设置
type WorkspaceCommitPrefix = NonNullable<import('@shared/bridge/ipc').AgentGenerateGitCommitOptions['prefix']>
type WorkspaceCommitLanguage = NonNullable<import('@shared/bridge/ipc').AgentGenerateGitCommitOptions['language']>
const commitAiPrefixValues = [
  'auto',
  'feat',
  'fix',
  'refactor',
  'style',
  'docs',
  'test',
  'chore',
] as const satisfies readonly WorkspaceCommitPrefix[]
const commitAiLanguageValues = [
  'zh-CN',
  'en',
  'auto',
] as const satisfies readonly WorkspaceCommitLanguage[]
const commitAiPrefix = ref<WorkspaceCommitPrefix>('auto')
const commitAiLanguage = ref<WorkspaceCommitLanguage>('zh-CN')
const commitAiMenuOpen = ref(false)
const commitAiMenuButtonRef = ref<HTMLElement | null>(null)
const commitAiMenuRef = ref<HTMLElement | null>(null)

type GitControlCommitPrefixLabel = (typeof commitAiPrefixValues)[number]
type GitControlCommitLanguageLabel = (typeof commitAiLanguageValues)[number]

const commitAiPrefixOptions: { value: GitControlCommitPrefixLabel; label: string }[] =
  commitAiPrefixValues.map((value) => ({ value, label: value }))
const commitAiLanguageOptions: { value: GitControlCommitLanguageLabel; label: string }[] =
  commitAiLanguageValues.map((value) => ({
    value,
    label:
      value === 'zh-CN'
        ? t('agent.gitCommitLanguageChinese')
        : value === 'en'
          ? t('agent.gitCommitLanguageEnglish')
          : t('agent.gitCommitLanguageAuto'),
  }))
const commitAiPrefixLabel = computed(() => {
  if (commitAiPrefix.value === 'auto') return t('agent.gitCommitPrefixAuto')
  return commitAiPrefix.value
})
const commitAiLanguageLabel = computed(() => {
  if (commitAiLanguage.value === 'zh-CN') return t('agent.gitCommitLanguageChinese')
  if (commitAiLanguage.value === 'en') return t('agent.gitCommitLanguageEnglish')
  return t('agent.gitCommitLanguageAuto')
})

function toggleCommitAiMenu() {
  if (commitGenerating.value || commitLoading.value) return
  commitAiMenuOpen.value = !commitAiMenuOpen.value
}

function closeCommitAiMenu() {
  commitAiMenuOpen.value = false
}

function selectCommitAiPrefix(prefix: WorkspaceCommitPrefix) {
  commitAiPrefix.value = prefix
}

function selectCommitAiLanguage(language: WorkspaceCommitLanguage) {
  commitAiLanguage.value = language
}

function handleCommitAiGlobalClick(event: MouseEvent) {
  const target = event.target as Node | null
  if (
    commitAiMenuButtonRef.value?.contains(target) ||
    commitAiMenuRef.value?.contains(target)
  ) {
    return
  }
  closeCommitAiMenu()
}

function formatCommitDate(value?: string) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

async function loadCommitDetailPatch(filePath: string) {
  if (!props.projectId || !commitDetailCommit.value) return
  commitDetailFileKey.value = filePath
  commitDetailLoading.value = true
  try {
    const result = await bridge.agent.getGitTreeCommitPatch(
      props.projectId,
      commitDetailCommit.value,
      filePath,
    )
    commitDetailPatch.value = result.selectedFilePatch || ''
  } catch (e) {
    commitDetailPatch.value = ''
    commitDetailError.value = e instanceof Error ? e.message : String(e)
  } finally {
    commitDetailLoading.value = false
  }
}

async function openCommitDetail(commit: AgentCodeReviewCommit) {
  if (!props.projectId) return
  commitDetailOpen.value = true
  commitDetailLoading.value = true
  commitDetailError.value = ''
  commitDetailCommit.value = null
  commitDetailFiles.value = []
  commitDetailFileKey.value = ''
  commitDetailPatch.value = ''
  try {
    const detail = await bridge.agent.getGitTreeCommitDetail(
      props.projectId,
      commit.hash,
    )
    const files = detail.selectedCommitFiles ?? []
    commitDetailCommit.value = detail.selectedCommit
    commitDetailFiles.value = files
    const firstPath = files[0]?.filePath ?? ''
    if (firstPath) {
      await loadCommitDetailPatch(firstPath)
    } else {
      commitDetailPatch.value = ''
      commitDetailLoading.value = false
    }
  } catch (e) {
    commitDetailError.value = e instanceof Error ? e.message : String(e)
    commitDetailLoading.value = false
  }
}

function closeCommitDetail() {
  commitDetailOpen.value = false
}

// 提交模块逻辑
const workspaceCommitPaths = computed(() =>
  workspaceChanges.value.map((file) => file.path),
)

const workspaceCommitCanSubmit = computed(
  () => Boolean(commitMessage.value.trim()) && workspaceCommitPaths.value.length > 0,
)

/**
 * 「commit 并推送」的推送目标文案，紧跟文件数提示之后，
 * 例如「2 个文件将被提交到 origin/master 分支上。」。
 * 后端固定推送到 origin/<当前分支>（见 service.commitGitTreeWorkspace 的 pushBranchesAndTrack 调用）。
 */
const commitPushTargetText = computed(() => {
  const branch = currentBranch.value.trim()
  return branch ? t('agent.gitControlWillCommitTarget', { branch }) : ''
})

async function generateGitControlCommit() {
  if (!props.projectId || commitGenerating.value || commitLoading.value) return
  if (!workspaceCommitPaths.value.length) {
    commitMessageText.value = t('agent.errors.noGitChanges')
    return
  }
  commitGenerating.value = true
  commitMessageText.value = t('agent.gitCommitGenerating')
  try {
    const message = await bridge.agent.generateGitCommitMessage(props.projectId, undefined, {
      prefix: commitAiPrefix.value,
      language: commitAiLanguage.value,
    })
    if (message?.trim()) {
      commitMessage.value = message.trim()
      commitMessageText.value = t('agent.gitCommitGenerated', { message: commitMessage.value })
    } else {
      commitMessageText.value = t('agent.gitCommitNoGenerated')
    }
  } catch (e) {
    commitMessageText.value = e instanceof Error ? e.message : String(e)
  } finally {
    commitGenerating.value = false
  }
}

async function commitGitControlChanges(push: boolean) {
  if (!props.projectId || commitLoading.value) return
  const message = commitMessage.value.trim()
  if (!message) {
    commitMessageText.value = t('agent.gitCommitMessageRequired')
    return
  }
  if (!workspaceCommitPaths.value.length) {
    commitMessageText.value = t('agent.errors.noGitChanges')
    return
  }
  commitShouldPush.value = push
  commitLoading.value = true
  commitMessageText.value = t('agent.gitCommitCommitting')
  try {
    const result = await bridge.agent.commitGitTreeWorkspace(props.projectId, {
      message,
      filePaths: workspaceCommitPaths.value,
      shouldPush: push,
    })
    commitMessage.value = ''
    commitMessageText.value = push
      ? t('agent.gitCommitCommittedAndPushed', {
          commit: result.commit,
          branch: result.branch || currentBranch.value,
        })
      : t('agent.gitCommitCommitted', { commit: result.commit })
    // 提交后刷新
    await loadGitControl()
  } catch (e) {
    commitMessageText.value = e instanceof Error ? e.message : String(e)
  } finally {
    commitLoading.value = false
  }
}

function commitDetailFileIcon(file: GitTreeFileChange) {
  const status = (file.status || '').trim().toUpperCase()
  if (status === '??') return '?'
  if (status.includes('U') || status === 'AA' || status === 'DD') return '!'
  if (status.includes('R')) return '↔'
  if (status.includes('C')) return '⧉'
  if (status.includes('A')) return '+'
  if (status.includes('D')) return '−'
  return '•••'
}

function commitDetailFileType(file: GitTreeFileChange) {
  const status = (file.status || '').trim().toUpperCase()
  if (status === '??') return 'unknown'
  if (status.includes('U') || status === 'AA' || status === 'DD') return 'conflict'
  if (status.includes('R')) return 'renamed'
  if (status.includes('C')) return 'copied'
  if (status.includes('A')) return 'added'
  if (status.includes('D')) return 'deleted'
  return 'modified'
}

const commitDetailPatchLines = computed(() =>
  parseDiffPatchLines(commitDetailPatch.value),
)

// 整个侧边栏自身宽度（可拖拽面板左边缘调整）
const gitControlPanelWidth = ref(720)
/**
 * 用户最近一次拖拽确定的面板宽度（已按当时的可用空间夹紧）。
 * 显示宽度 = 期望宽度再按当前可用空间夹紧：
 * 空间变小时面板跟着变窄，空间恢复后再回到这个宽度。
 */
const gitControlPanelDesiredWidth = ref(720)
const panelResizeRef = ref<HTMLElement | null>(null)
const panelRef = ref<HTMLElement | null>(null)
const isResizingPanel = ref(false)
let panelResizeStartWidth = 0
let panelResizeStartX = 0

/** 面板最小宽度；再窄自己的内容也放不下。 */
const minGitControlPanelWidth = 440
/** 中间内容区（聊天区）的最小宽度：拖拽时不允许把它压得比这个更窄。 */
const minMiddlePaneWidth = 458

/**
 * 以面板所在的 flex 容器为基准，算出面板最大可用宽度：
 * 容器宽度 - 不可伸缩的兄弟节点宽度 - 中间内容区最小宽度。
 * 「可伸缩」的兄弟（flex-grow > 0，如 .chat-main）就是中间内容区，不预占宽度。
 * 空间实在不够时（算出来比面板最小宽度还窄，如窗口过窄）只好退化为最小宽度，
 * 此时中间内容区只能跟着变窄——这是没有解法的情况，优先保住面板自身的可用性。
 */
function resolveGitControlPanelMaxWidth() {
  const panel = panelRef.value
  const container = panel?.parentElement ?? null
  const containerWidth = container?.getBoundingClientRect().width ?? 0
  if (!container || !containerWidth) {
    return Math.max(minGitControlPanelWidth, window.innerWidth - minMiddlePaneWidth)
  }
  let fixedSiblingWidth = 0
  for (const child of Array.from(container.children)) {
    if (child === panel) continue
    const el = child as HTMLElement
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) continue
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') continue
    if (style.position === 'absolute' || style.position === 'fixed') continue
    if (Number.parseFloat(style.flexGrow || '0') > 0) continue
    fixedSiblingWidth += rect.width
  }
  const maxByMiddlePane = containerWidth - fixedSiblingWidth - minMiddlePaneWidth
  return Math.max(minGitControlPanelWidth, Math.min(containerWidth, maxByMiddlePane))
}

/** 中间内容区（flex-grow > 0 的兄弟节点），即被挤压时需要保护的那个区域。 */
function middlePaneElement(): HTMLElement | null {
  const panel = panelRef.value
  const container = panel?.parentElement ?? null
  if (!panel || !container) return null
  for (const child of Array.from(container.children)) {
    if (child === panel) continue
    const el = child as HTMLElement
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') continue
    if (style.position === 'absolute' || style.position === 'fixed') continue
    if (Number.parseFloat(style.flexGrow || '0') > 0) return el
  }
  return null
}

/** 拖拽时按当前可用空间夹紧并同时记入期望宽度。 */
function setGitControlPanelWidth(width: number) {
  const next = Math.min(resolveGitControlPanelMaxWidth(), Math.max(minGitControlPanelWidth, width))
  gitControlPanelDesiredWidth.value = next
  gitControlPanelWidth.value = next
}

/** 可用空间变化时只重算显示宽度，期望宽度保留，便于空间恢复后自动变回去。 */
function syncGitControlPanelWidth() {
  const maxWidth = resolveGitControlPanelMaxWidth()
  gitControlPanelWidth.value = Math.max(
    minGitControlPanelWidth,
    Math.min(maxWidth, gitControlPanelDesiredWidth.value),
  )
}

function stopResizePanel() {
  if (!isResizingPanel.value) return
  isResizingPanel.value = false
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  window.removeEventListener('pointermove', resizePanel)
  window.removeEventListener('pointerup', stopResizePanel)
  window.removeEventListener('pointercancel', stopResizePanel)
}

function resizePanel(event: PointerEvent) {
  // 面板靠左边缘固定在右侧，拖拽时往左拉则变宽（panelWidth = startWidth - dx）
  const startX = panelResizeStartX
  const dx = event.clientX - startX
  // 往左拖（dx < 0）变宽，往右拖（dx > 0）变窄。
  // 最大宽度保证中间内容区不小于 458px，最小 440px。
  setGitControlPanelWidth(panelResizeStartWidth - dx)
}

function startResizePanel(event: PointerEvent) {
  event.preventDefault()
  // 拖拽开始前先归一化一次，避免面板停在超出当前可用宽度的位置。
  syncGitControlPanelWidth()
  const resizerEl = event.currentTarget as HTMLElement | null
  if (resizerEl && typeof resizerEl.setPointerCapture === 'function') {
    try {
      resizerEl.setPointerCapture(event.pointerId)
    } catch {
      // ignore, pointer capture is best-effort
    }
  }
  panelResizeStartWidth = gitControlPanelWidth.value
  panelResizeStartX = event.clientX
  isResizingPanel.value = true
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  window.addEventListener('pointermove', resizePanel)
  window.addEventListener('pointerup', stopResizePanel)
  window.addEventListener('pointercancel', stopResizePanel)
}

// 文件列表与 diff 之间的分栏宽度（可拖拽，不设最小宽度）
const gitControlFileWidth = ref(300)
const gitControlSplitRef = ref<HTMLElement | null>(null)
const fileListRef = ref<HTMLElement | null>(null)
const isResizingGitControlSplit = ref(false)
let resizeStartWidth = 0
let resizeStartX = 0

function stopResizeGitControlSplit() {
  if (!isResizingGitControlSplit.value) return
  isResizingGitControlSplit.value = false
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  window.removeEventListener('pointermove', resizeGitControlSplit)
  window.removeEventListener('pointerup', stopResizeGitControlSplit)
  window.removeEventListener('pointercancel', stopResizeGitControlSplit)
}

function resizeGitControlSplit(event: PointerEvent) {
  const splitEl = gitControlSplitRef.value
  if (!splitEl) return
  // 只依据「初始宽度 + 鼠标位移」计算，避免受 padding/border 影响导致漂移
  const splitWidth = splitEl.getBoundingClientRect().width
  // 不设置最小宽度：允许一直拖到接近 0，仅限制不超过容器宽度（避免 diff 区域消失）
  const maxWidth = Math.max(0, splitWidth)
  let nextWidth = resizeStartWidth + (event.clientX - resizeStartX)
  if (nextWidth < 0) nextWidth = 0
  if (nextWidth > maxWidth) nextWidth = maxWidth
  gitControlFileWidth.value = nextWidth
}

function startResizeGitControlSplit(event: PointerEvent) {
  event.preventDefault()
  // 锁定指针，确保拖拽过程中即使指针离开竖线也能持续收到 move 事件
  const resizerEl = event.currentTarget as HTMLElement | null
  if (resizerEl && typeof resizerEl.setPointerCapture === 'function') {
    try {
      resizerEl.setPointerCapture(event.pointerId)
    } catch {
      // ignore, pointer capture is best-effort
    }
  }
  resizeStartWidth = gitControlFileWidth.value
  resizeStartX = event.clientX
  isResizingGitControlSplit.value = true
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  window.addEventListener('pointermove', resizeGitControlSplit)
  window.addEventListener('pointerup', stopResizeGitControlSplit)
  window.addEventListener('pointercancel', stopResizeGitControlSplit)
}

type ParsedChange = AgentCodeReviewChange & { additions: number; deletions: number }
const changes = computed<ParsedChange[]>(() =>
  Object.values(changesMap.value).map((change) => {
    const { additions, deletions } = parsePatchStats(change.patch ?? '')
    return { ...change, additions, deletions }
  }),
)

// 未提交（工作区/暂存区）的改动，排在已提交改动之上。
// 状态位说明：首字符为暂存区(索引)状态，次字符为工作区状态。
const workspaceChanges = computed<WorkspaceChange[]>(() => workspaceFiles.value)

// 当前选中的文件 key，区分「未提交 vs 已提交」
const selectedDiff = computed(() => {
  if (!selectedFileKey.value) return null
  if (selectedFileKey.value === 'workspace:') return null
  return changes.value.find((change) => change.path === selectedFileKey.value) ?? null
})

const selectedPatchLines = computed(() => {
  if (!selectedFileKey.value) return []
  // 未提交文件：用 workspace patch
  if (selectedFileKey.value.startsWith('workspace:')) {
    const path = selectedFileKey.value.slice('workspace:'.length)
    const file = workspaceFiles.value.find((item) => item.path === path)
    return file ? parseDiffPatchLines(file.patch ?? '') : []
  }
  const change = changes.value.find((item) => item.path === selectedFileKey.value)
  return change ? parseDiffPatchLines(change.patch ?? '') : []
})

function statusLabel(status: string) {
  const normalized = (status || '').trim().toUpperCase()
  if (normalized === 'A') return t('agent.gitControlFileStatusAdded')
  if (normalized === 'D') return t('agent.gitControlFileStatusDeleted')
  if (normalized === 'R') return t('agent.gitControlFileStatusRenamed')
  if (normalized === 'C') return t('agent.gitControlFileStatusCopied')
  if (normalized.includes('U') || normalized === 'AA' || normalized === 'DD') {
    return t('agent.gitControlFileStatusConflict')
  }
  if (normalized === '??') return t('agent.gitControlFileStatusUnknown')
  return t('agent.gitControlFileStatusModified')
}

function statusIcon(status: string) {
  const normalized = (status || '').trim().toUpperCase()
  if (normalized === 'A') return '+'
  if (normalized === 'D') return '−'
  if (normalized === 'R') return '↔'
  if (normalized === 'C') return '⧉'
  if (normalized.includes('U') || normalized === 'AA' || normalized === 'DD') return '!'
  if (normalized === '??') return '?'
  return '•••'
}

function parsePatchStats(patch: string) {
  let additions = 0
  let deletions = 0
  for (const line of String(patch ?? '').split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1
  }
  return { additions, deletions }
}

function diffLineType(line: string) {
  if (line.startsWith('+++ ') || line.startsWith('--- ')) return 'file'
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'delete'
  if (line.startsWith('diff ') || line.startsWith('index ')) return 'meta'
  return 'context'
}

function parseDiffPatchLines(patch: string) {
  let oldLine = 0
  let newLine = 0
  const lines: {
    key: string
    content: string
    displayContent: string
    marker: string
    oldLineNumber: string
    newLineNumber: string
    type: string
  }[] = []
  const hunkMatch = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/

  String(patch ?? '').split('\n').forEach((content, index) => {
    const type = diffLineType(content)

    // 去除 diff 头部的 meta 行（diff --git / index / --- / +++），只保留实际代码改动
    if (type === 'file' || type === 'meta') return

    let marker = ''
    let displayContent = content
    let oldLineNumber = ''
    let newLineNumber = ''

    if (type === 'hunk') {
      const match = content.match(hunkMatch)
      if (match) {
        oldLine = Number(match[1])
        newLine = Number(match[3])
      }
    } else if (type === 'delete') {
      oldLineNumber = oldLine ? String(oldLine) : ''
      if (oldLine) oldLine += 1
      marker = '-'
      displayContent = content.slice(1)
    } else if (type === 'add') {
      newLineNumber = newLine ? String(newLine) : ''
      if (newLine) newLine += 1
      marker = '+'
      displayContent = content.slice(1)
    } else if (type === 'context') {
      oldLineNumber = oldLine ? String(oldLine) : ''
      newLineNumber = newLine ? String(newLine) : ''
      if (oldLine) oldLine += 1
      if (newLine) newLine += 1
      displayContent = content.startsWith(' ') ? content.slice(1) : content
    }
    lines.push({
      key: `${index}-${content}`,
      content,
      displayContent,
      marker,
      oldLineNumber,
      newLineNumber,
      type,
    })
  })
  return lines
}

// 基线分支候选：本地分支 + 远端分支（远端带 origin/ 前缀），供用户手动切换
const baselineBranchGroups = computed(() => [
  { key: 'local' as const, label: t('agent.codeReviewLocalBranch'), branches: localBranches.value },
  { key: 'remote' as const, label: t('agent.codeReviewRemoteBranch'), branches: remoteBranches.value },
])

const filteredBaselineBranchGroups = computed(() => {
  const query = baselineSearch.value.trim().toLowerCase()
  return baselineBranchGroups.value.map((group) => ({
    ...group,
    branches: query
      ? group.branches.filter((branch) => branch.toLowerCase().includes(query))
      : group.branches,
  }))
})

const hasBaselineBranchOptions = computed(() =>
  filteredBaselineBranchGroups.value.some((group) => group.branches.length),
)

function toggleBaselineMenu() {
  if (loading.value || baselineSwitching.value) return
  baselineMenuOpen.value = !baselineMenuOpen.value
  if (baselineMenuOpen.value) {
    baselineSearch.value = ''
    void nextTick(() => baselineSearchInputRef.value?.focus({ preventScroll: true }))
  }
}

function closeBaselineMenu() {
  baselineMenuOpen.value = false
  baselineSearch.value = ''
}

function handleBaselineGlobalClick(event: MouseEvent) {
  if (!baselineMenuOpen.value) return
  const target = event.target as Node | null
  if (baselineSelectRef.value?.contains(target) || baselineMenuRef.value?.contains(target)) return
  closeBaselineMenu()
}

async function selectBaselineBranch(branch: string) {
  const next = branch.trim()
  if (!next || next === baselineBranch.value) {
    closeBaselineMenu()
    return
  }
  closeBaselineMenu()
  baselineBranchTouched.value = true
  const previous = baselineBranch.value
  baselineBranch.value = next
  const failure = await reloadBaselineComparison(next)
  // 基线关系不合法（如不是祖先）时回退到上一个可用基线，并弹窗提示原因。
  if (failure) {
    baselineBranch.value = previous
    baselineBranchTouched.value = previous === appliedBaselineBranch.value
    showBaselineAlert(failure)
  }
}

/** 基线分支为什么会失败：只保留对用户有用的原因。 */
function scopeReasonLabel(reason: string) {
  const messages: Record<string, string> = {
    UNRELATED_HISTORIES: t('agent.gitControlBaselineUnrelated'),
    TARGET_NOT_ANCESTOR: t('agent.gitControlBaselineNotAncestor'),
    NO_CHANGES: t('agent.codeReviewScopeNoChanges'),
    TOO_MANY_COMMITS: t('agent.codeReviewScopeTooManyCommits'),
    TOO_MANY_FILES: t('agent.codeReviewScopeTooManyFiles'),
    TOO_MANY_LINES: t('agent.codeReviewScopeTooManyLines'),
    DIFF_TOO_LARGE: t('agent.codeReviewScopeDiffTooLarge'),
    FILE_DIFF_TOO_LARGE: t('agent.codeReviewScopeFileDiffTooLarge'),
    TOO_MANY_BINARY_FILES: t('agent.codeReviewScopeTooManyBinaryFiles'),
  }
  return messages[reason] ?? ''
}

/** 决定分支能否作为基线的原因码；命中时其余规模类原因都是连带噪音。 */
const baselineRelationCodes = ['TARGET_NOT_ANCESTOR', 'UNRELATED_HISTORIES']

/** 从「代码审查范围不可用」类错误里提取原因码；不属于该类错误时返回空数组。 */
function parseScopeReasonCodes(raw: string) {
  const message = unwrapErrorMessage(raw)
  const scopeMatch = message.match(
    /(?:代码审查范围不可用|The code review scope is blocked)\s*[:：]\s*(.+)$/i,
  )
  if (!scopeMatch?.[1]) return []
  return scopeMatch[1]
    .split(/[、,，]+/)
    .map((code) => code.trim())
    .filter(Boolean)
}

/**
 * 分支相对基线没有任何提交（典型场景：多需求隔离串行刚切到从基线新建的目标分支，
 * 或当前分支的 tip 与基线相同）时，后端会以 NO_CHANGES 阻断「代码审查预览」。
 * 对 Git 控制面板来说这是正常的「暂无变更」，不是错误。
 */
function isEmptyComparisonError(raw: string) {
  const codes = parseScopeReasonCodes(raw)
  return codes.length > 0 && codes.every((code) => code === 'NO_CHANGES')
}

/** 把 IPC / 代码审查范围错误整理成一句可读提示，剥掉无意义的包装文案与原因码。 */
function describeBaselineError(raw: string) {
  const message = unwrapErrorMessage(raw)
  const codes = parseScopeReasonCodes(raw)
  if (codes.length) {
    // 分支关系不满足是切换基线失败的唯一根因，此时「Diff 过大」等规模原因只是连带噪音，不展示。
    const relationCode = codes.find((code) => baselineRelationCodes.includes(code))
    const reasons = (relationCode ? [relationCode] : codes)
      .map((code) => scopeReasonLabel(code))
      .filter(Boolean)
    // 能识别的范围原因码翻译成可读文案；识别不了时只给一句通用提示，不暴露原始错误码。
    return reasons.length
      ? reasons.join(t('agent.codeReviewScopeReasonSeparator'))
      : t('agent.gitControlBaselineSwitchFailed')
  }
  const known = scopeReasonLabel(message)
  if (known) return known
  return te(message) ? t(message) : message || t('agent.gitControlBaselineSwitchFailed')
}

function showBaselineAlert(message: string) {
  baselineAlertMessage.value = message
  baselineAlertOpen.value = true
}

function closeBaselineAlert() {
  baselineAlertOpen.value = false
  baselineAlertMessage.value = ''
}

/** 重新加载 Git 控制面板内容（保留当前 Tab）。 */
async function refreshGitControl() {
  if (loading.value || baselineSwitching.value) return
  closeBaselineMenu()
  await loadGitControl({ keepTab: true })
}

/** 恢复为后端自动推断的基线（派生来源）。 */
async function resetBaselineBranch() {
  if (baselineSwitching.value) return
  closeBaselineMenu()
  const previous = baselineBranch.value
  const previousTouched = baselineBranchTouched.value
  const inferred = await bridge.agent
    .resolveBranchBaseline(props.projectId, currentBranch.value)
    .catch(() => '')
  const next = (inferred || '').trim()
  baselineBranchTouched.value = false
  baselineBranch.value = next
  const failure = await reloadBaselineComparison(next)
  if (failure) {
    baselineBranch.value = previous
    baselineBranchTouched.value = previousTouched
    showBaselineAlert(failure)
  }
}

/** 把预览结果写回面板状态；返回按 path 索引的已提交改动。 */
function applyPreview(
  preview: Pick<AgentCodeReviewPreview, 'commits' | 'changes'> | null,
  baseline: string,
) {
  commits.value = preview?.commits ?? []
  const nextChanges: Record<string, AgentCodeReviewChange> = {}
  for (const change of preview?.changes ?? []) {
    nextChanges[change.path] = change
  }
  changesMap.value = nextChanges
  appliedBaselineBranch.value = baseline
  return nextChanges
}

/**
 * 拉取基线对比预览。分支相对基线没有任何提交时后端会以 NO_CHANGES 阻断，
 * 这属于合法的「暂无变更」（多需求隔离串行切到新建目标分支时尤其常见），
 * 这里统一降级为空列表，不向用户暴露 IPC 原始报错。
 */
async function loadBaselinePreview(baseline: string) {
  try {
    const preview = await bridge.agent.getCodeReviewPreview(
      props.projectId,
      currentBranch.value || 'HEAD',
      baseline,
      true,
    )
    return { changes: applyPreview(preview, baseline), failure: '' }
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e)
    if (!isEmptyComparisonError(raw)) {
      return { changes: {} as Record<string, AgentCodeReviewChange>, failure: describeBaselineError(raw) }
    }
    return { changes: applyPreview(null, baseline), failure: '' }
  }
}

/** 按给定基线重新计算已提交改动 + commit 列表；成功返回空字符串，失败返回可读提示。 */
async function reloadBaselineComparison(baselineInput?: string) {
  if (!props.projectId) return ''
  const baseline = (baselineInput ?? baselineBranch.value).trim()
  baselineSwitching.value = true
  try {
    if (!baseline) {
      commits.value = []
      changesMap.value = {}
      selectedFileKey.value = workspaceFiles.value[0] ? `workspace:${workspaceFiles.value[0].path}` : ''
      return t('agent.gitControlNoBaseline')
    }
    const { changes: nextChanges, failure } = await loadBaselinePreview(baseline)
    if (failure) return failure
    if (
      !selectedFileKey.value
      || (!selectedFileKey.value.startsWith('workspace:') && !nextChanges[selectedFileKey.value])
    ) {
      selectedFileKey.value = workspaceFiles.value[0]
        ? `workspace:${workspaceFiles.value[0].path}`
        : (Object.keys(nextChanges)[0] ?? '')
    }
    return ''
  } finally {
    baselineSwitching.value = false
  }
}

async function loadGitControl(options: { keepTab?: boolean } = {}) {
  if (!props.open || !props.projectId) return
  loading.value = true
  error.value = ''
  // 手动刷新时保留当前 Tab，切换项目/打开面板时回到「文件」。
  if (!options.keepTab) activeTab.value = 'files'
  try {
    // 并行加载：分支基线信息 + 未提交（工作区/暂存区）改动
    const [branchResult, workspaceStatus] = await Promise.all([
      bridge.agent.listGitBranches(props.projectId),
      bridge.agent.getGitTreeWorkspaceStatus(props.projectId).catch(() => null),
    ])
    currentBranch.value = branchResult.current?.trim() || ''
    localBranches.value = Array.from(
      new Set((branchResult.localBranches ?? []).map((branch) => branch.trim()).filter(Boolean)),
    )
    remoteBranches.value = Array.from(
      new Set((branchResult.branches ?? []).map((branch) => branch.trim()).filter(Boolean)),
    )
    // 未手动切换过基线时，沿用后端基于 git 祖先关系推断的派生来源。
    if (!baselineBranchTouched.value || !baselineBranch.value) {
      const baseline = branchResult.baseline?.trim()
        || await bridge.agent.resolveBranchBaseline(props.projectId, currentBranch.value).catch(() => '')
      baselineBranch.value = (baseline || '').trim()
    }

    if (!baselineBranch.value) {
      commits.value = []
      changesMap.value = {}
      workspaceFiles.value = []
      selectedFileKey.value = ''
      appliedBaselineBranch.value = ''
      error.value = t('agent.gitControlNoBaseline')
      return
    }
    appliedBaselineBranch.value = baselineBranch.value

    // 从工作区状态获取未提交文件列表，并逐个拉取 patch
    if (workspaceStatus?.files?.length) {
      const nextWorkspace: WorkspaceChange[] = []
      for (const file of workspaceStatus.files) {
        const patch = await bridge.agent
          .getGitTreeWorkspaceFilePatch(props.projectId, file.path)
          .catch(() => ({ filePath: file.path, patch: '' }))
        const { additions, deletions } = parsePatchStats(patch.patch ?? '')
        nextWorkspace.push({
          path: file.path,
          status: file.status,
          additions,
          deletions,
          binary: file.isBinary,
          patch: patch.patch,
        })
      }
      workspaceFiles.value = nextWorkspace
    } else {
      workspaceFiles.value = []
    }

    const { changes: nextChanges, failure: previewFailure } = await loadBaselinePreview(baselineBranch.value)
    if (previewFailure) throw new Error(previewFailure)
    // 默认选中第一个未提交改动；若无未提交改动则选中第一个已提交改动
    selectedFileKey.value = workspaceFiles.value[0]
      ? `workspace:${workspaceFiles.value[0].path}`
      : (Object.keys(nextChanges)[0] ? Object.keys(nextChanges)[0] : '')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    commits.value = []
    changesMap.value = {}
    workspaceFiles.value = []
    selectedFileKey.value = ''
    appliedBaselineBranch.value = ''
  } finally {
    loading.value = false
  }
}

function selectChange(key: string) {
  selectedFileKey.value = key
}

watch(
  () => [props.open, props.projectId],
  ([open]) => {
    if (open) {
      // 切换项目/仓库时，基线回到后端自动推断，避免沿用上一个项目的选择。
      if (loadedBaselineProjectId !== props.projectId) {
        loadedBaselineProjectId = props.projectId
        baselineBranchTouched.value = false
        baselineBranch.value = ''
        closeBaselineMenu()
      }
      // 展开时先按当前可用宽度归一化，保证中间内容区不被压到 458px 以下。
      // 面板此时可能才首次渲染（此前 .chat-content-shell 不存在），需要补挂布局观察。
      void nextTick(() => {
        observeGitControlLayout()
        syncGitControlPanelWidth()
      })
      void loadGitControl()
    } else {
      error.value = ''
      commits.value = []
      changesMap.value = {}
      workspaceFiles.value = []
      selectedFileKey.value = ''
      baselineBranchTouched.value = false
      closeBaselineMenu()
      closeBaselineAlert()
    }
  },
  { immediate: true },
)

function handleKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !props.open) return
  // 基线切换失败弹窗打开时，Esc 先关闭弹窗。
  if (baselineAlertOpen.value) {
    event.stopPropagation()
    closeBaselineAlert()
    return
  }
  // 基线分支下拉打开时，Esc 先关闭下拉，避免直接关掉整个面板。
  if (baselineMenuOpen.value) {
    event.stopPropagation()
    closeBaselineMenu()
    return
  }
  emit('close')
}

document.addEventListener('keydown', handleKeydown)
window.addEventListener('click', handleCommitAiGlobalClick)
window.addEventListener('click', handleBaselineGlobalClick)

// 父容器尺寸变化（窗口缩放、侧栏宽度变化）与中间内容区被挤压（并排面板开合）时，
// 都要重新夹紧：「中间内容区不小于 458px」是硬约束。
// 夹紧只会收窄面板，收敛后不再触发，因此不会来回抖动。
let panelContainerObserver: ResizeObserver | null = null

function observeGitControlLayout() {
  if (typeof ResizeObserver === 'undefined') return
  const container = panelRef.value?.parentElement ?? null
  const middle = middlePaneElement()
  if (!panelContainerObserver) panelContainerObserver = new ResizeObserver(() => syncGitControlPanelWidth())
  panelContainerObserver.disconnect()
  if (container) panelContainerObserver.observe(container)
  if (middle) panelContainerObserver.observe(middle)
}

onMounted(() => {
  observeGitControlLayout()
  syncGitControlPanelWidth()
})

onBeforeUnmount(() => {
  panelContainerObserver?.disconnect()
  panelContainerObserver = null
  document.removeEventListener('keydown', handleKeydown)
  window.removeEventListener('click', handleCommitAiGlobalClick)
  window.removeEventListener('click', handleBaselineGlobalClick)
  stopResizeGitControlSplit()
  stopResizePanel()
})
</script>

<template>
  <aside
    ref="panelRef"
    class="git-control-panel"
    :class="{ open, resizing: isResizingPanel }"
    :style="{ '--git-control-panel-width': `${gitControlPanelWidth}px` }"
    :aria-hidden="!open"
    @keydown="handleKeydown"
  >
    <button
      v-if="open"
      type="button"
      class="git-control-panel-resizer"
      :aria-label="t('agent.gitControlResizePanel')"
      :title="t('agent.gitControlResizePanel')"
      @pointerdown="startResizePanel"
    ></button>
    <div class="git-control-panel-inner">
        <header class="git-control-head">
          <div class="git-control-tabs" role="tablist" aria-label="Git 控制">
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'files'"
              :class="{ active: activeTab === 'files' }"
              @click="activeTab = 'files'"
            >
              {{ t('agent.gitControlFilesTab') }}
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'commits'"
              :class="{ active: activeTab === 'commits' }"
              @click="activeTab = 'commits'"
            >
              {{ t('agent.gitControlCommitsTab') }}
            </button>
          </div>
          <button
            type="button"
            class="git-control-close"
            :aria-label="t('agent.gitControlClose')"
            :title="t('agent.gitControlClose')"
            @click="emit('close')"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path fill="currentColor" d="M4.7 4.7 11.3 11.3M11.3 4.7 4.7 11.3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
            </svg>
          </button>
        </header>

        <div class="git-control-branchline">
          <span class="git-control-branch" :title="currentBranch">{{ currentBranch || '—' }}</span>
          <span class="git-control-arrow" aria-hidden="true">→</span>
          <div
            ref="baselineSelectRef"
            class="git-control-baseline-select"
            :class="{ open: baselineMenuOpen, busy: baselineSwitching }"
          >
            <button
              type="button"
              class="git-control-branch baseline git-control-baseline-trigger"
              :disabled="loading || baselineSwitching"
              :title="t('agent.gitControlBaselineSwitch')"
              :aria-expanded="baselineMenuOpen"
              :aria-label="t('agent.gitControlBaselineSwitch')"
              @click.stop="toggleBaselineMenu"
            >
              <span class="git-control-baseline-value">{{ baselineBranch || '—' }}</span>
              <span v-if="baselineSwitching" class="git-control-baseline-spinner" aria-hidden="true" />
              <svg v-else class="git-control-baseline-chevron" viewBox="0 0 16 16" aria-hidden="true">
                <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
              </svg>
            </button>
            <div v-if="baselineMenuOpen" ref="baselineMenuRef" class="git-control-baseline-menu" @click.stop>
              <div class="git-control-baseline-search">
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" />
                </svg>
                <input
                  ref="baselineSearchInputRef"
                  v-model="baselineSearch"
                  type="search"
                  :placeholder="t('agent.codeReviewBranchSearch')"
                  @click.stop
                  @keydown.esc.stop.prevent="closeBaselineMenu"
                />
              </div>
              <div class="git-control-baseline-options">
                <template v-for="group in filteredBaselineBranchGroups" :key="group.key">
                  <div v-if="group.branches.length" class="git-control-baseline-group-label">
                    {{ group.label }}
                  </div>
                  <button
                    v-for="branch in group.branches"
                    :key="`${group.key}-${branch}`"
                    type="button"
                    class="git-control-baseline-option"
                    :class="{ active: baselineBranch === branch }"
                    @click="selectBaselineBranch(branch)"
                  >
                    <span class="git-control-baseline-option-name">{{ branch }}</span>
                    <span v-if="baselineBranch === branch" class="git-control-baseline-check" aria-hidden="true">✓</span>
                  </button>
                </template>
                <div v-if="!hasBaselineBranchOptions" class="git-control-baseline-empty">
                  {{ t('agent.codeReviewBranchNoMatch') }}
                </div>
              </div>
              <button
                type="button"
                class="git-control-baseline-reset"
                :disabled="baselineSwitching"
                @click="resetBaselineBranch"
              >
                {{ t('agent.gitControlBaselineReset') }}
              </button>
            </div>
          </div>
          <button
            type="button"
            class="git-control-refresh"
            :class="{ spinning: loading || baselineSwitching }"
            :disabled="loading || baselineSwitching"
            :aria-label="t('agent.gitControlRefresh')"
            :title="t('agent.gitControlRefresh')"
            @click="refreshGitControl"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path
                d="M13.2 8A5.2 5.2 0 1 1 11.6 4.2"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
              />
              <path
                d="M13.7 1.9v2.6h-2.6"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
        </div>

        <div v-if="loading" class="git-control-loading">
          {{ t('agent.gitControlLoading') }}
        </div>
        <div v-else-if="error" class="git-control-error">
          {{ error }}
        </div>
        <template v-else>
          <!-- 文件 Tab：未提交改动 + 基线对比的已提交改动 -->
          <section v-if="activeTab === 'files'" class="git-control-files-body">
            <div class="git-control-commit-box" :class="{ collapsed: commitBoxCollapsed }">
              <div class="git-control-commit-row">
                <div>
                  <span class="git-control-commit-hint">{{ t('agent.gitControlCommitHint') }}</span>
                  <button
                    type="button"
                    class="git-control-commit-collapse"
                    :class="{ collapsed: commitBoxCollapsed }"
                    :aria-expanded="!commitBoxCollapsed"
                    :aria-label="commitBoxCollapsed ? t('agent.gitControlCommitExpand') : t('agent.gitControlCommitCollapse')"
                    :title="commitBoxCollapsed ? t('agent.gitControlCommitExpand') : t('agent.gitControlCommitCollapse')"
                    @click="commitBoxCollapsed = !commitBoxCollapsed"
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        d="M4 6.5 8 10.5 12 6.5"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.7"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </button>
                </div>
                <div class="git-control-commit-ai-wrap">
                  <button
                    type="button"
                    class="git-control-ai-commit-button"
                    :disabled="commitGenerating || commitLoading || !workspaceCommitPaths.length"
                    @click="generateGitControlCommit"
                  >
                    {{ commitGenerating ? t('agent.gitCommitGenerating') : t('agent.gitCommitAiGenerate') }}
                  </button>
                  <button
                    ref="commitAiMenuButtonRef"
                    type="button"
                    class="git-control-ai-commit-settings"
                    :class="{ open: commitAiMenuOpen }"
                    :disabled="commitGenerating || commitLoading"
                    :aria-label="t('agent.gitCommitAiSettings')"
                    :title="t('agent.gitCommitAiSettings')"
                    @click.stop="toggleCommitAiMenu"
                  >
                    <svg viewBox="0 0 20 20" aria-hidden="true">
                      <path
                        d="M10 6.85A3.15 3.15 0 1 0 10 13.15 3.15 3.15 0 0 0 10 6.85Z"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.65"
                      />
                      <path
                        d="M10 2.6v2M10 15.4v2M4.77 4.77l1.41 1.41M13.82 13.82l1.41 1.41M2.6 10h2M15.4 10h2M4.77 15.23l1.41-1.41M13.82 6.18l1.41-1.41"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.65"
                        stroke-linecap="round"
                      />
                    </svg>
                  </button>
                  <div
                    v-if="commitAiMenuOpen"
                    ref="commitAiMenuRef"
                    class="git-control-commit-ai-menu"
                    @click.stop
                  >
                    <section class="git-control-commit-ai-menu-section">
                      <div class="git-control-commit-ai-menu-head">
                        <span class="git-control-commit-ai-menu-title">{{ t('agent.gitCommitPrefix') }}</span>
                        <span class="git-control-commit-ai-menu-current">{{ commitAiPrefixLabel }}</span>
                      </div>
                      <div class="git-control-commit-ai-option-grid prefix-grid">
                        <button
                          v-for="item in commitAiPrefixOptions"
                          :key="item.value"
                          type="button"
                          class="git-control-commit-ai-option"
                          :class="{ active: commitAiPrefix === item.value }"
                          @click="selectCommitAiPrefix(item.value)"
                        >
                          <span class="git-control-commit-ai-option-check">{{ commitAiPrefix === item.value ? '✓' : '' }}</span>
                          <span class="git-control-commit-ai-option-label">{{ item.label }}</span>
                        </button>
                      </div>
                    </section>
                    <section class="git-control-commit-ai-menu-section">
                      <div class="git-control-commit-ai-menu-head">
                        <span class="git-control-commit-ai-menu-title">{{ t('agent.gitCommitLanguage') }}</span>
                        <span class="git-control-commit-ai-menu-current">{{ commitAiLanguageLabel }}</span>
                      </div>
                      <div class="git-control-commit-ai-option-grid language-grid">
                        <button
                          v-for="item in commitAiLanguageOptions"
                          :key="item.value"
                          type="button"
                          class="git-control-commit-ai-option"
                          :class="{ active: commitAiLanguage === item.value }"
                          @click="selectCommitAiLanguage(item.value)"
                        >
                          <span class="git-control-commit-ai-option-check">{{ commitAiLanguage === item.value ? '✓' : '' }}</span>
                          <span class="git-control-commit-ai-option-label">{{ item.label }}</span>
                        </button>
                      </div>
                    </section>
                  </div>
                </div>
              </div>
              <div class="git-control-commit-expandable" :class="{ collapsed: commitBoxCollapsed }">
                <div class="git-control-commit-expandable-inner">
              <textarea
                v-model="commitMessage"
                class="git-control-commit-list-input"
                :placeholder="t('agent.gitCommitMessagePlaceholder')"
                :disabled="commitLoading || commitGenerating"
              ></textarea>
              <div class="git-control-commit-actions">
                <span
                  class="git-control-commit-count-text"
                  :title="`${t('agent.gitControlWillCommit', { count: workspaceCommitPaths.length })}${commitPushTargetText}`"
                >
                  {{ t('agent.gitControlWillCommit', { count: workspaceCommitPaths.length }) }}{{ commitPushTargetText }}
                </span>
                <button
                  type="button"
                  class="git-control-commit-button"
                  :disabled="commitLoading || commitGenerating || !workspaceCommitCanSubmit"
                  @click="commitGitControlChanges(false)"
                >
                  {{ commitLoading ? t('agent.gitCommitCommitting') : t('agent.gitCommitGenerate') }}
                </button>
                <button
                  type="button"
                  class="git-control-commit-button primary"
                  :disabled="commitLoading || commitGenerating || !workspaceCommitCanSubmit"
                  @click="commitGitControlChanges(true)"
                >
                  {{ commitLoading ? t('agent.gitCommitCommitting') : t('agent.gitCommitDirectConfirm') }}
                </button>
              </div>
              <pre
                v-if="commitMessageText"
                class="git-control-commit-message"
              >{{ commitMessageText }}</pre>
                </div>
              </div>
            </div>
            <div class="git-control-summary">
              <span>{{ t('agent.gitControlChangedSince', { baseline: baselineBranch }) }}</span>
              <span class="git-control-file-count">{{ t('agent.gitControlFileCount', { count: changes.length }) }}</span>
            </div>
            <div
              ref="gitControlSplitRef"
              class="git-control-files-split"
              :class="{ resizing: isResizingGitControlSplit }"
            >
              <div
                ref="fileListRef"
                class="git-control-file-list"
                :style="{ width: `${gitControlFileWidth}px` }"
              >
                <!-- 未提交（工作区/暂存区）改动 -->
                <div v-if="workspaceChanges.length" class="git-control-group-label">
                  {{ t('agent.gitControlUncommitted') }}
                </div>
                <button
                  v-for="file in workspaceChanges"
                  :key="`workspace:${file.path}`"
                  type="button"
                  class="git-control-file-item"
                  :class="{ active: selectedFileKey === `workspace:${file.path}` }"
                  @click="selectChange(`workspace:${file.path}`)"
                >
                  <span
                    class="git-control-file-icon"
                    :class="`type-${(file.status || 'M').trim().toUpperCase()}`"
                    :title="statusLabel(file.status)"
                  >{{ statusIcon(file.status) }}</span>
                  <span class="git-control-file-path" :title="file.path">{{ file.path }}</span>
                  <span v-if="file.binary" class="git-control-binary">二进制</span>
                  <span v-else class="git-control-file-stats">
                    <span v-if="file.additions" class="add">+{{ file.additions }}</span>
                    <span v-if="file.deletions" class="del">-{{ file.deletions }}</span>
                    <span class="status">{{ statusLabel(file.status) }}</span>
                  </span>
                </button>

                <!-- 已提交（相对基线）改动 -->
                <div v-if="changes.length" class="git-control-group-label">
                  {{ t('agent.gitControlCommitted') }}
                </div>
                <button
                  v-for="change in changes"
                  :key="`committed:${change.path}`"
                  type="button"
                  class="git-control-file-item"
                  :class="{ active: selectedFileKey === change.path }"
                  @click="selectChange(change.path)"
                >
                  <span
                    class="git-control-file-icon"
                    :class="`type-${(change.status || 'M').trim().toUpperCase()}`"
                    :title="statusLabel(change.status)"
                  >{{ statusIcon(change.status) }}</span>
                  <span class="git-control-file-path" :title="change.path">{{ change.path }}</span>
                  <span v-if="change.binary" class="git-control-binary">二进制</span>
                  <span v-else class="git-control-file-stats">
                    <span v-if="change.additions" class="add">+{{ change.additions }}</span>
                    <span v-if="change.deletions" class="del">-{{ change.deletions }}</span>
                    <span class="status">{{ statusLabel(change.status) }}</span>
                  </span>
                </button>

                <div v-if="!changes.length && !workspaceChanges.length" class="git-control-empty">
                  {{ t('agent.gitControlEmptyFiles') }}
                </div>
              </div>
              <button
                type="button"
                class="git-control-file-resizer"
                :aria-label="t('agent.gitControlResizeSplit')"
                :title="t('agent.gitControlResizeSplit')"
                @pointerdown="startResizeGitControlSplit"
              ></button>
              <div class="git-control-file-diff">
                <div v-if="selectedDiff?.binary" class="git-control-diff-binary">
                  二进制文件，无法预览内容
                </div>
                <div v-else class="git-control-diff-code">
                  <div class="git-control-diff-lines">
                    <div
                      v-for="line in selectedPatchLines"
                      :key="line.key"
                      class="git-control-diff-line"
                      :class="`diff-line-${line.type}`"
                    >
                      <span class="git-control-diff-line-no old">{{ line.oldLineNumber }}</span>
                      <span class="git-control-diff-line-no new">{{ line.newLineNumber }}</span>
                      <span class="git-control-diff-marker">{{ line.marker }}</span>
                      <code :class="{ 'diff-hunk-code': line.type === 'hunk' }">{{ line.displayContent || ' ' }}</code>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- commit Tab：基线对比的提交列表 -->
          <section v-else class="git-control-commits-body">
            <div class="git-control-summary">
              <span>{{ t('agent.gitControlChangedSince', { baseline: baselineBranch }) }}</span>
              <span class="git-control-commit-count">{{ t('agent.gitControlCommitCount', { count: commits.length }) }}</span>
            </div>
            <div v-if="!commits.length" class="git-control-empty">
              {{ t('agent.gitControlEmptyCommits') }}
            </div>
            <div v-else class="git-control-commit-list">
              <button
                v-for="commit in commits"
                :key="commit.hash"
                type="button"
                class="git-control-commit-item"
                @click="openCommitDetail(commit)"
              >
                <span class="git-control-commit-hash" :title="commit.hash">{{ commit.shortHash }}</span>
                <span class="git-control-commit-subject" :title="commit.subject">{{ commit.subject }}</span>
                <span class="git-control-commit-meta">
                  <span v-if="commit.author" class="author">{{ commit.author }}</span>
                  <span v-if="commit.date" class="date">{{ formatCommitDate(commit.date) }}</span>
                </span>
              </button>
            </div>
          </section>
        </template>
    </div>

    <!-- 基线切换失败提示弹窗 -->
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="baselineAlertOpen"
          class="git-control-baseline-alert-overlay"
          @click.self="closeBaselineAlert"
        >
          <section
            class="git-control-baseline-alert"
            role="alertdialog"
            aria-modal="true"
            :aria-label="t('agent.gitControlBaselineAlertTitle')"
          >
            <header class="git-control-baseline-alert-head">
              <span class="git-control-baseline-alert-icon" aria-hidden="true">!</span>
              <strong>{{ t('agent.gitControlBaselineAlertTitle') }}</strong>
            </header>
            <p class="git-control-baseline-alert-text">{{ baselineAlertMessage }}</p>
            <p class="git-control-baseline-alert-hint">
              {{ t('agent.gitControlBaselineAlertHint') }}
            </p>
            <footer class="git-control-baseline-alert-footer">
              <button
                type="button"
                class="git-control-baseline-alert-button"
                @click="closeBaselineAlert"
              >
                {{ t('agent.gitControlBaselineAlertConfirm') }}
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>

    <!-- commit 详情弹窗 -->
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="commitDetailOpen"
          class="git-control-commit-modal-overlay"
          @click.self="closeCommitDetail"
        >
          <section
            class="git-control-commit-modal"
            role="dialog"
            aria-modal="true"
            :aria-label="commitDetailCommit?.subject || 'commit 详情'"
          >
            <header class="git-control-commit-modal-head">
              <strong :title="commitDetailCommit?.subject || ''">{{ commitDetailCommit?.subject || 'commit 详情' }}</strong>
              <button
                type="button"
                class="git-control-commit-modal-close"
                :aria-label="t('agent.gitControlClose')"
                :title="t('agent.gitControlClose')"
                @click="closeCommitDetail"
              >
                ×
              </button>
            </header>

            <div v-if="commitDetailLoading" class="git-control-commit-modal-loading">
              {{ t('agent.gitControlLoading') }}
            </div>
            <div v-else-if="commitDetailError" class="git-control-commit-modal-error">
              {{ commitDetailError }}
            </div>
            <template v-else>
              <div class="git-control-commit-modal-body">
                <aside class="git-control-commit-modal-files">
                  <div class="git-control-commit-modal-files-title">{{ t('agent.gitControlFilesTab') }}</div>
                  <div class="git-control-commit-modal-files-list">
                    <button
                      v-for="file in commitDetailFiles"
                      :key="file.filePath"
                      type="button"
                      class="git-control-commit-modal-file"
                      :class="{ active: commitDetailFileKey === file.filePath }"
                      @click="loadCommitDetailPatch(file.filePath)"
                    >
                      <span
                        class="git-control-commit-modal-file-icon"
                        :class="`type-${commitDetailFileType(file)}`"
                      >{{ commitDetailFileIcon(file) }}</span>
                      <span class="git-control-commit-modal-file-path" :title="file.filePath">{{ file.filePath }}</span>
                    </button>
                    <div
                      v-if="!commitDetailFiles.length"
                      class="git-control-commit-modal-empty"
                    >
                      {{ t('agent.gitControlEmptyFiles') }}
                    </div>
                  </div>
                </aside>
                <section class="git-control-commit-modal-diff">
                  <div class="git-control-commit-modal-diff-code">
                    <div class="git-control-diff-lines">
                      <div
                        v-for="line in commitDetailPatchLines"
                        :key="line.key"
                        class="git-control-diff-line"
                        :class="`diff-line-${line.type}`"
                      >
                        <span class="git-control-diff-line-no old">{{ line.oldLineNumber }}</span>
                        <span class="git-control-diff-line-no new">{{ line.newLineNumber }}</span>
                        <span class="git-control-diff-marker">{{ line.marker }}</span>
                        <code :class="{ 'diff-hunk-code': line.type === 'hunk' }">{{ line.displayContent || ' ' }}</code>
                      </div>
                    </div>
                  </div>
                  <p v-if="!commitDetailPatchLines.length && !commitDetailLoading" class="git-control-commit-modal-empty">
                    {{ t('agent.gitControlEmptyFiles') }}
                  </p>
                </section>
              </div>

              <div v-if="commitDetailCommit" class="git-control-commit-modal-meta">
                <div class="git-control-commit-modal-meta-row">
                  <span>{{ t('agent.gitControlCommitHash') }}</span>
                  <b>{{ commitDetailCommit.hash }} ({{ commitDetailCommit.shortHash }})</b>
                </div>
                <div class="git-control-commit-modal-meta-row">
                  <span>{{ t('agent.gitControlCommitAuthor') }}</span>
                  <b>{{ commitDetailCommit.author || '—' }}</b>
                </div>
                <div class="git-control-commit-modal-meta-row">
                  <span>{{ t('agent.gitControlCommitDate') }}</span>
                  <b>{{ formatCommitDate(commitDetailCommit.date) || '—' }}</b>
                </div>
              </div>
            </template>
          </section>
        </div>
      </Transition>
    </Teleport>
  </aside>
</template>

<style scoped>
.git-control-panel {
  --git-control-panel-width: min(40rem, 48vw);
  position: relative;
  flex: 0 0 0;
  width: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  opacity: 0;
  pointer-events: none;
  overflow: hidden;
  /* border-left: 1px solid transparent; */
  background:
    radial-gradient(circle at 18% 0%, rgba(184, 149, 106, 0.1), transparent 30%),
    linear-gradient(180deg, rgba(255, 253, 249, 0.98), rgba(248, 243, 236, 0.97));
  color: var(--text);
  box-shadow: inset 1px 0 0 rgba(255, 255, 255, 0.68);
  transition:
    flex-basis 0.24s ease,
    width 0.24s ease,
    opacity 0.18s ease,
    border-color 0.18s ease;
}

.git-control-panel.resizing {
  transition: none;
}

.git-control-panel.open {
  flex: 0 0 var(--git-control-panel-width);
  width: var(--git-control-panel-width);
  opacity: 1;
  pointer-events: auto;
  border-left-color: var(--border);
}

/* 面板左边缘的可拖拽手柄（调整整个侧边栏宽度） */
.git-control-panel-resizer {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -0.4rem;
  width: 0.8rem;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  cursor: col-resize;
  padding: 0;
  margin: 0;
  z-index: 30;
  touch-action: none;
}
.git-control-panel-resizer:hover {
  box-shadow: none;
}
.git-control-panel-resizer::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  transform: translateX(-50%);
  width: 3px;
  border-radius: 999px;
  background: rgba(158, 142, 122, 0.22);
  transition: background 0.15s ease, box-shadow 0.15s ease, width 0.15s ease;
}

.git-control-panel-resizer:hover::after,
.git-control-panel-resizer:active::after {
  background: rgba(184, 149, 106, 0.7);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.16);
}

.git-control-panel-inner {
  container: git-control-panel-inner / inline-size;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 0;
  height: 100%;
  padding: 0.75rem;
}

.git-control-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  padding: 0.7rem 0.8rem 0.55rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.16);
  background: rgba(255, 255, 255, 0.66);
}

.git-control-tabs {
  display: inline-flex;
  gap: 0.25rem;
  padding: 0.25rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 999px;
  background: rgba(250, 246, 239, 0.86);
}

.git-control-tabs button {
  min-width: 4.6rem;
  height: 2rem;
  padding: 0 0.85rem;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 850;
  box-shadow: none;
}

.git-control-tabs button:hover {
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
}

.git-control-tabs button.active {
  background: #fff;
  color: var(--text);
  box-shadow: 0 4px 12px rgba(91, 63, 37, 0.1);
}

.git-control-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.9rem;
  height: 1.9rem;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  box-shadow: none;
}

.git-control-close:hover {
  background: rgba(199, 91, 91, 0.14);
  color: var(--danger);
}

.git-control-close svg {
  width: 1rem;
  height: 1rem;
}

.git-control-branchline {
  position: relative;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
  padding: 0.55rem 0.85rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.12);
  background: rgba(250, 246, 239, 0.62);
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 800;
}

.git-control-branch {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-control-branch.baseline {
  color: var(--primary-hover);
}

.git-control-baseline-select {
  min-width: 0;
  flex: 0 1 auto;
}

.git-control-baseline-trigger {
  display: inline-flex;
  align-items: center;
  gap: 0.34rem;
  max-width: min(100%, 18rem);
  height: 1.75rem;
  padding: 0 0.5rem 0 0.62rem;
  border: 1px solid rgba(184, 149, 106, 0.26);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.78);
  font: inherit;
  font-size: 13px;
  font-weight: 800;
  box-shadow: none;
  cursor: pointer;
}

.git-control-baseline-trigger:hover:not(:disabled),
.git-control-baseline-select.open .git-control-baseline-trigger {
  border-color: rgba(184, 149, 106, 0.5);
  background: rgba(255, 255, 255, 0.96);
  transform: none;
}

.git-control-baseline-trigger:disabled {
  opacity: 0.6;
  cursor: default;
}

.git-control-baseline-value {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-control-baseline-chevron {
  flex: 0 0 auto;
  width: 0.7rem;
  height: 0.7rem;
  color: var(--text-muted);
}

.git-control-baseline-spinner {
  flex: 0 0 auto;
  width: 0.72rem;
  height: 0.72rem;
  border: 2px solid rgba(184, 149, 106, 0.32);
  border-top-color: var(--primary-hover);
  border-radius: 50%;
  animation: git-control-spin 0.75s linear infinite;
}

@keyframes git-control-spin {
  to {
    transform: rotate(360deg);
  }
}

.git-control-baseline-menu {
  position: absolute;
  top: calc(100% + 0.35rem);
  left: 0;
  z-index: 80;
  /* 面板内部宽度用容器查询单位（.git-control-panel-inner 为容器），避免下拉被面板 overflow 裁切 */
  width: min(21rem, calc(100cqi - 1.7rem));
  padding: 0.42rem;
  border: 1px solid rgba(158, 142, 122, 0.24);
  border-radius: 0.9rem;
  background: rgba(255, 254, 251, 0.98);
  box-shadow: 0 0.85rem 2.1rem rgba(66, 56, 45, 0.18);
}

.git-control-baseline-search {
  display: flex;
  align-items: center;
  gap: 0.42rem;
  height: 2rem;
  margin-bottom: 0.34rem;
  padding: 0 0.6rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 0.7rem;
  background: rgba(250, 247, 241, 0.78);
}

.git-control-baseline-search svg {
  flex: 0 0 auto;
  width: 0.85rem;
  height: 0.85rem;
  color: var(--text-muted);
}

.git-control-baseline-search input {
  min-width: 0;
  flex: 1;
  height: 100%;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 13px;
  font-weight: 700;
  box-shadow: none;
}

.git-control-baseline-options {
  max-height: 14rem;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.git-control-baseline-group-label {
  padding: 0.4rem 0.5rem 0.24rem;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 900;
}

.git-control-baseline-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  width: 100%;
  min-height: 1.95rem;
  padding: 0.34rem 0.5rem;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 13px;
  font-weight: 750;
  text-align: left;
  box-shadow: none;
  cursor: pointer;
}

.git-control-baseline-option:hover,
.git-control-baseline-option.active {
  background: rgba(184, 149, 106, 0.12);
  color: var(--text);
  transform: none;
}

.git-control-baseline-option-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-control-baseline-check {
  flex: 0 0 auto;
  color: var(--primary-hover);
  font-weight: 900;
}

.git-control-baseline-empty {
  padding: 0.65rem 0.5rem;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 800;
  text-align: center;
}

.git-control-baseline-reset {
  display: block;
  width: 100%;
  min-height: 1.9rem;
  margin-top: 0.34rem;
  padding: 0 0.5rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 8px;
  background: rgba(250, 247, 241, 0.86);
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 850;
  box-shadow: none;
  cursor: pointer;
}

.git-control-baseline-reset:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.4);
  color: var(--primary-hover);
  transform: none;
}

.git-control-baseline-reset:disabled {
  opacity: 0.6;
  cursor: default;
}

.git-control-arrow {
  color: var(--text-faint);
  flex-shrink: 0;
}

/* 刷新 Git 控制内容（分支行右侧） */
.git-control-refresh {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.75rem;
  height: 1.75rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.26);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.78);
  color: var(--text-muted);
  box-shadow: none;
  cursor: pointer;
}

.git-control-refresh:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.5);
  background: rgba(255, 255, 255, 0.96);
  color: var(--primary-hover);
  transform: none;
}

.git-control-refresh:disabled {
  opacity: 0.6;
  cursor: default;
}

.git-control-refresh svg {
  width: 0.92rem;
  height: 0.92rem;
}

.git-control-refresh.spinning svg {
  animation: git-control-spin 0.75s linear infinite;
}

.git-control-loading,
.git-control-empty {
  margin: auto;
  padding: 1.5rem;
  color: var(--text-muted);
  font-size: 14px;
  font-weight: 800;
  text-align: center;
}

/* 基线切换失败提示弹窗 */
.git-control-baseline-alert-overlay {
  position: fixed;
  inset: 0;
  z-index: 420;
  display: grid;
  place-items: center;
  padding: 2rem;
  background: rgba(42, 34, 28, 0.42);
  backdrop-filter: blur(8px);
}

.git-control-baseline-alert {
  width: min(24rem, 92vw);
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
  padding: 1.05rem 1.15rem 0.95rem;
  border: 1px solid rgba(199, 91, 91, 0.22);
  border-radius: 1rem;
  background: rgba(255, 253, 249, 0.98);
  box-shadow: var(--shadow-modal);
  color: var(--text);
}

.git-control-baseline-alert-head {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.git-control-baseline-alert-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.35rem;
  height: 1.35rem;
  border-radius: 999px;
  background: rgba(199, 91, 91, 0.14);
  color: var(--danger);
  font-size: 13px;
  font-weight: 900;
}

.git-control-baseline-alert-head strong {
  color: var(--text-heading);
  font-size: var(--text-base);
  font-weight: 850;
}

.git-control-baseline-alert-text {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
  line-height: 1.55;
}

.git-control-baseline-alert-hint {
  margin: 0;
  padding-top: 0.05rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1.5;
}

.git-control-baseline-alert-footer {
  display: flex;
  justify-content: flex-end;
}

.git-control-baseline-alert-button {
  height: 1.9rem;
  padding: 0 0.95rem;
  border: 1px solid rgba(184, 149, 106, 0.3);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.9);
  color: var(--text-heading);
  box-shadow: none;
  font-size: 12.5px;
  font-weight: 850;
}

.git-control-baseline-alert-button:hover {
  border-color: rgba(184, 149, 106, 0.55);
  background: rgba(250, 246, 239, 0.96);
  transform: none;
}

.git-control-error {
  margin: auto;
  padding: 1.5rem;
  color: var(--danger);
  font-size: 14px;
  font-weight: 800;
  text-align: center;
}

.git-control-summary {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  min-width: 0;
  padding: 0.55rem 0.85rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.12);
  background: rgba(255, 255, 255, 0.5);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 800;
}

.git-control-summary > span:first-child {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-control-file-count,
.git-control-commit-count {
  flex-shrink: 0;
  padding: 0.12rem 0.55rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: 11.5px;
  font-weight: 850;
}

.git-control-files-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.git-control-commit-box {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.55rem 0.7rem;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: 0.75rem;
  background: rgba(255, 255, 255, 0.52);
  transition: gap 0.26s ease;
}

.git-control-commit-box.collapsed {
  gap: 0;
}

.git-control-commit-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
}

.git-control-commit-hint {
  flex: 0 1 auto;
  min-width: 0;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 800;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-right: 10px;
}

/* 提交模块收起/展开按钮 */
.git-control-commit-collapse {
  flex: 0 0 auto;
  width: 1.6rem;
  height: 1.6rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 0.45rem;
  background: rgba(255, 255, 255, 0.84);
  color: var(--text-muted);
  box-shadow: none;
}

.git-control-commit-collapse:hover {
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
}

.git-control-commit-collapse svg {
  width: 0.85rem;
  height: 0.85rem;
  transition: transform 0.18s ease;
  transform: rotate(180deg);
}

.git-control-commit-collapse.collapsed svg {
  transform: rotate(0deg);
}

.git-control-commit-box.collapsed .git-control-commit-row {
  padding-bottom: 0;
}

.git-control-commit-expandable {
  display: grid;
  grid-template-rows: 1fr;
  min-height: 0;
  transition: grid-template-rows 0.26s ease;
}

.git-control-commit-expandable.collapsed {
  grid-template-rows: 0fr;
}

.git-control-commit-expandable-inner {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  min-height: 0;
  overflow: hidden;
}

.git-control-ai-commit-button {
  flex-shrink: 0;
  height: 1.8rem;
  padding: 0 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.84);
  color: var(--text-secondary);
  box-shadow: none;
  font-size: 11.5px;
  font-weight: 850;
}

.git-control-ai-commit-button:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
}

.git-control-ai-commit-button:disabled {
  cursor: no-drop;
  opacity: 0.55;
}

/* AI 生成 commit：按钮组 + 设置弹层 */
.git-control-commit-ai-wrap {
  position: relative;
  display: inline-flex;
  align-items: stretch;
  gap: 0;
  border-radius: 0.55rem;
  overflow: visible;
}

.git-control-commit-ai-wrap .git-control-ai-commit-button {
  border-radius: 0.55rem 0 0 0.55rem;
  background: rgba(255, 255, 255, 0.84);
}

.git-control-ai-commit-settings {
  flex: 0 0 auto;
  width: 1.8rem;
  min-width: 1.8rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-left: 0;
  border-radius: 0 0.55rem 0.55rem 0;
  background: rgba(255, 255, 255, 0.84);
  color: var(--text-secondary);
  box-shadow: none;
  padding: 0;
  line-height: 1;
}

.git-control-ai-commit-settings:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-heading);
}

.git-control-ai-commit-settings.open {
  background: rgba(184, 149, 106, 0.2);
  color: var(--text-heading);
}

.git-control-ai-commit-settings:disabled {
  cursor: no-drop;
  opacity: 0.55;
}

.git-control-ai-commit-settings svg {
  width: 0.95rem;
  height: 0.95rem;
}

.git-control-commit-ai-menu {
  position: absolute;
  top: calc(100% + 0.45rem);
  right: 0;
  z-index: 70;
  width: 16.8rem;
  display: grid;
  gap: 0.65rem;
  padding: 0.68rem;
  border: 1px solid rgba(158, 142, 122, 0.24);
  border-radius: 0.9rem;
  background: rgba(255, 254, 251, 0.98);
  box-shadow: 0 0.85rem 2.1rem rgba(66, 56, 45, 0.18);
}

.git-control-commit-ai-menu-section {
  display: grid;
  gap: 0.48rem;
}

.git-control-commit-ai-menu-section + .git-control-commit-ai-menu-section {
  padding-top: 0.62rem;
  border-top: 1px solid rgba(158, 142, 122, 0.14);
}

.git-control-commit-ai-menu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.7rem;
  min-height: 1.55rem;
  padding: 0 0.08rem;
}

.git-control-commit-ai-menu-title {
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 900;
  letter-spacing: -0.01em;
}

.git-control-commit-ai-menu-current {
  max-width: 7rem;
  overflow: hidden;
  padding: 0.18rem 0.48rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 850;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-control-commit-ai-option-grid {
  display: grid;
  gap: 0.32rem;
}

.git-control-commit-ai-option-grid.prefix-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.git-control-commit-ai-option-grid.language-grid {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.git-control-commit-ai-option {
  width: 100%;
  min-width: 0;
  min-height: 2.05rem;
  display: grid;
  grid-template-columns: 1rem minmax(0, 1fr);
  align-items: center;
  gap: 0.28rem;
  padding: 0 0.52rem;
  border: 1px solid transparent;
  border-radius: 0.58rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 820;
  text-align: left;
}

.git-control-commit-ai-option:hover,
.git-control-commit-ai-option.active {
  transform: none;
  border-color: rgba(184, 149, 106, 0.16);
  background: rgba(184, 149, 106, 0.12);
  box-shadow: none;
}

.git-control-commit-ai-option.active {
  background: rgba(184, 149, 106, 0.16);
  color: var(--text-heading);
  font-weight: 900;
}

.git-control-commit-ai-option-check {
  color: var(--primary-hover);
  font-weight: 900;
  line-height: 1;
  text-align: center;
}

.git-control-commit-ai-option-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-control-commit-list-input {
  width: 100%;
  min-height: 3.2rem;
  resize: vertical;
  padding: 0.4rem 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 0.55rem;
  background: #fff;
  color: var(--text-heading);
  font: inherit;
  font-size: 13px;
  outline: none;
}

.git-control-commit-list-input::placeholder {
  color: var(--text-muted);
  font-weight: 400;
}

.git-control-commit-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.git-control-commit-count-text {
  flex: 0 1 auto;
  min-width: 0;
  margin-right: auto;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 800;
  /* 文案变长（含推送目标分支）时换行展示，避免把右侧提交按钮挤压变形 */
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.git-control-commit-actions .git-control-commit-button {
  flex: 0 0 auto;
}

.git-control-commit-button {
  height: 1.85rem;
  padding: 0 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.9);
  color: var(--text-secondary);
  box-shadow: none;
  font-size: 11.5px;
  font-weight: 850;
}

.git-control-commit-button.primary {
  border-color: rgba(43, 109, 255, 0.35);
  background: #2b6dff;
  color: #fff;
}

.git-control-commit-button:hover:not(:disabled) {
  filter: brightness(0.98);
}

.git-control-commit-button:disabled {
  cursor: no-drop;
  opacity: 0.55;
}

.git-control-commit-message {
  max-height: 5.5rem;
  overflow: auto;
  margin: 0;
  padding: 0.45rem 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 0.55rem;
  background: rgba(246, 241, 233, 0.68);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  white-space: pre-wrap;
}

.git-control-files-split {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 0;
  padding: 0.7rem;
  overflow: hidden;
}

.git-control-files-split.resizing {
  cursor: col-resize;
  user-select: none;
}

.git-control-file-list {
  flex: 0 0 auto;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  padding: 0.3rem;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: 0.9rem;
  background: rgba(255, 255, 255, 0.62);
}

.git-control-group-label {
  flex-shrink: 0;
  margin: 0.3rem 0.5rem 0.25rem;
  padding: 0.3rem 0.55rem;
  border-radius: 0.5rem;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: 11px;
  font-weight: 850;
  letter-spacing: 0.02em;
}

.git-control-file-resizer {
  flex: 0 0 0.4rem;
  align-self: stretch;
  position: relative;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  cursor: col-resize;
  padding: 0;
  touch-action: none;
}

/* 可拖拽竖线的可视中线 */
.git-control-file-resizer::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  transform: translateX(-50%);
  width: 2px;
  border-radius: 999px;
  background: rgba(158, 142, 122, 0.3);
  transition: background 0.15s ease, box-shadow 0.15s ease;
}

.git-control-file-resizer:hover::after,
.git-control-files-split.resizing .git-control-file-resizer::after {
  background: rgba(184, 149, 106, 0.6);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.14);
}

.git-control-file-resizer:active {
  transform: translateY(0) scale(1);
}

.git-control-file-resizer:hover,
.git-control-files-split.resizing .git-control-file-resizer {
  background: rgba(184, 149, 106, 0.16);
  border-left-color: rgba(184, 149, 106, 0.35);
  border-right-color: rgba(184, 149, 106, 0.42);
}

.git-control-file-item {
  display: flex;
  align-items: center;
  gap: 0.42rem;
  min-width: 0;
  padding: 0.45rem 0.5rem;
  border: 0;
  border-radius: 0.65rem;
  background: transparent;
  color: var(--text);
  text-align: left;
  box-shadow: none;
}

.git-control-file-item:hover {
  background: rgba(184, 149, 106, 0.1);
}

.git-control-file-item.active {
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.98), rgba(251, 245, 236, 0.94));
  box-shadow: inset 3px 0 0 var(--primary);
}

.git-control-file-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.25rem;
  height: 1.25rem;
  border-radius: 0.35rem;
  background: #f0b84f;
  color: #fff;
  font-size: 11px;
  font-weight: 900;
}

.git-control-file-icon.type-A {
  background: #49a461;
}
.git-control-file-icon.type-D {
  background: #d85045;
}
.git-control-file-icon.type-R,
.git-control-file-icon.type-C {
  background: #7b5aa6;
}
.git-control-file-icon.type-UU,
.git-control-file-icon.type-AA,
.git-control-file-icon.type-DD {
  background: #d84315;
}
/* `?` 在 CSS 中是选择器语法字符，直接写 `.type-??` 会被解析成伪类选择器，
   lightningcss 压缩时报 `Unexpected token Delim('?')` 导致构建失败，
   因此改用 class 属性选择器匹配 `type-??` 这个类名。 */
.git-control-file-icon[class~="type-??"] {
  background: #d99a46;
}

.git-control-file-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm);
  font-weight: 750;
}

.git-control-binary {
  flex-shrink: 0;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 750;
}

.git-control-file-stats {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  font-size: 11px;
  font-weight: 800;
}

.git-control-file-stats .add {
  color: #2f8a4a;
}

.git-control-file-stats .del {
  color: #b0362b;
}

.git-control-file-stats .status {
  color: var(--text-faint);
}

.git-control-file-diff {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: 0.9rem;
  background: #fbfbfb;
}

.git-control-diff-binary {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  font-size: 13.5px;
  font-weight: 750;
}

.git-control-diff-code {
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: #fbfbfb;
  color: #292929;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.58;
}

.git-control-diff-lines {
  display: inline-block;
  min-width: 100%;
}

.git-control-diff-line {
  display: grid;
  grid-template-columns: 2.6rem 2.6rem 1.35rem max-content;
  min-width: 100%;
  white-space: pre;
}

.git-control-diff-line-no,
.git-control-diff-marker {
  user-select: none;
}

.git-control-diff-line-no {
  position: sticky;
  z-index: 2;
  padding: 0 0.55rem;
  background: #f2f2f2;
  color: #a1a1a1;
  text-align: right;
}

.git-control-diff-line-no.old {
  left: 0;
}

.git-control-diff-line-no.new {
  left: 2.6rem;
  border-right: 1px solid #dedede;
}

.git-control-diff-marker {
  padding: 0 0.35rem;
  text-align: center;
  color: #9c9c9c;
}

.git-control-diff-line code {
  display: block;
  padding: 0 1rem 0 0.35rem;
  font: inherit;
  color: inherit;
  border-radius: 0;
  background: transparent;
}

.git-control-diff-line code.diff-hunk-code {
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 1rem;
  padding: 5px 0;
}

.git-control-diff-line.diff-line-add {
  color: #226b36;
  background: #e8f7ed;
}

.git-control-diff-line.diff-line-add .git-control-diff-line-no,
.git-control-diff-line.diff-line-add .git-control-diff-marker {
  background: #dcf0e3;
  color: #62a276;
}

.git-control-diff-line.diff-line-delete {
  color: #9b3129;
  background: #fde9e7;
}

.git-control-diff-line.diff-line-delete .git-control-diff-line-no,
.git-control-diff-line.diff-line-delete .git-control-diff-marker {
  background: #f6deda;
  color: #c06e65;
}

.git-control-diff-line.diff-line-hunk {
  position: sticky;
  top: 0;
  z-index: 3;
  color: #8a8a8a;
  background: #eeeeee;
  font-size: 11.5px;
}

.git-control-diff-line.diff-line-hunk .git-control-diff-line-no,
.git-control-diff-line.diff-line-hunk .git-control-diff-marker {
  background: #eeeeee;
}

.git-control-diff-line.diff-line-hunk code {
  color: #8a8a8a;
}

.git-control-diff-line.diff-line-context {
  background: #fbfbfb;
}

.git-control-diff-line.diff-line-context .git-control-diff-line-no,
.git-control-diff-line.diff-line-context .git-control-diff-marker {
  background: #f2f2f2;
}

.git-control-diff-line.diff-line-context:hover,
.git-control-diff-line.diff-line-add:hover,
.git-control-diff-line.diff-line-delete:hover {
  filter: brightness(0.985);
}

.git-control-commits-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.git-control-commit-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding: 0.7rem;
}

.git-control-commit-item {
  display: grid;
  grid-template-columns: 6rem minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.6rem;
  min-width: 0;
  padding: 0.5rem 0.6rem;
  border: 0;
  border-radius: 0.65rem;
  background: transparent;
  color: var(--text);
  text-align: left;
  box-shadow: none;
}

.git-control-commit-item:hover {
  background: rgba(184, 149, 106, 0.1);
}

.git-control-commit-hash {
  color: var(--primary-hover);
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 850;
}

.git-control-commit-subject {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 800;
}

.git-control-commit-meta {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 750;
}

/* commit 详情弹窗 */
.git-control-commit-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 400;
  display: grid;
  place-items: center;
  padding: 2rem;
  background: rgba(42, 34, 28, 0.42);
  backdrop-filter: blur(8px);
}

.git-control-commit-modal {
  width: min(56rem, 92vw);
  height: 80vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 1.1rem 1.2rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 1.05rem;
  background: rgba(255, 253, 249, 0.97);
  box-shadow: var(--shadow-modal);
  color: var(--text);
}

.git-control-commit-modal-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding-bottom: 0.7rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.16);
}

.git-control-commit-modal-head strong {
  min-width: 0;
  overflow: hidden;
  color: var(--text-heading);
  font-size: var(--text-lg);
  font-weight: 850;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-control-commit-modal-close {
  flex: 0 0 auto;
  width: 1.9rem;
  height: 1.9rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 21px;
  line-height: 1;
  padding: 0;
}

.git-control-commit-modal-close:hover {
  background: rgba(199, 91, 91, 0.14);
  color: var(--danger);
}

.git-control-commit-modal-loading,
.git-control-commit-modal-error {
  margin: auto;
  padding: 2rem;
  text-align: center;
  font-weight: 800;
}

.git-control-commit-modal-error {
  color: var(--danger);
}

.git-control-commit-modal-body {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 0.75rem;
  padding: 0.75rem 0;
  overflow: hidden;
}

.git-control-commit-modal-files {
  flex: 0 0 auto;
  width: 16rem;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: 0.85rem;
  background: rgba(255, 255, 255, 0.62);
}

.git-control-commit-modal-files-title {
  flex-shrink: 0;
  padding: 0.55rem 0.75rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.12);
  background: rgba(246, 241, 233, 0.82);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 850;
}

.git-control-commit-modal-files-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0.35rem;
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.git-control-commit-modal-file {
  display: flex;
  align-items: center;
  gap: 0.42rem;
  min-width: 0;
  padding: 0.4rem 0.45rem;
  border: 0;
  border-radius: 0.55rem;
  background: transparent;
  color: var(--text);
  text-align: left;
  box-shadow: none;
}

.git-control-commit-modal-file:hover {
  background: rgba(184, 149, 106, 0.1);
}

.git-control-commit-modal-file.active {
  background: rgba(184, 149, 106, 0.18);
  color: var(--text-heading);
}

.git-control-commit-modal-file-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.2rem;
  height: 1.2rem;
  border-radius: 0.32rem;
  background: #f0b84f;
  color: #fff;
  font-size: 11px;
  font-weight: 900;
}

.git-control-commit-modal-file-icon.type-added {
  background: #49a461;
}
.git-control-commit-modal-file-icon.type-deleted {
  background: #d85045;
}
.git-control-commit-modal-file-icon.type-renamed,
.git-control-commit-modal-file-icon.type-copied {
  background: #7b5aa6;
}
.git-control-commit-modal-file-icon.type-conflict,
.git-control-commit-modal-file-icon.type-unknown {
  background: #d99a46;
}

.git-control-commit-modal-file-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  font-weight: 750;
}

.git-control-commit-modal-empty {
  padding: 1.2rem;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 800;
  text-align: center;
}

.git-control-commit-modal-diff {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: 0.85rem;
  background: #fbfbfb;
}

.git-control-commit-modal-diff-code {
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: #fbfbfb;
  color: #292929;
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.58;
}

.git-control-commit-modal-diff .git-control-diff-lines {
  min-width: 100%;
}

.git-control-commit-modal-meta {
  flex-shrink: 0;
  display: grid;
  gap: 0.35rem;
  padding: 0.75rem 0.1rem 0.1rem;
  border-top: 1px solid rgba(158, 142, 122, 0.16);
}

.git-control-commit-modal-meta-row {
  display: grid;
  grid-template-columns: 4.5rem minmax(0, 1fr);
  gap: 0.6rem;
  align-items: start;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
  line-height: 1.5;
}

.git-control-commit-modal-meta-row span {
  color: var(--text-muted);
  font-weight: 850;
}

.git-control-commit-modal-meta-row b {
  min-width: 0;
  color: var(--text-heading);
  font-weight: 800;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 180ms ease;
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}
</style>

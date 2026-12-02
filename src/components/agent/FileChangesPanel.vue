<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import DiffView from '@/components/agent/DiffView.vue'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import { useToast } from '@/composables/useToast'
import { usePlatformCapabilities } from '@/composables/usePlatformCapabilities'
import type { FileChangeItem } from '@/utils/file-changes'
import { countDiffStats, sumDiffStats, type FileChangeKind } from '@/utils/diff-stats'

const props = defineProps<{
  changes: FileChangeItem[]
  rootPath?: string
  projectId?: string
}>()

const { t } = useI18n({ useScope: 'global' })
const toast = useToast()

const {
  tooltip: filePathTooltip,
  show: showFilePathTooltip,
  hide: hideFilePathTooltip,
} = useFloatingTooltip()

/** 为「撤回全部」按钮展示的说明式 tooltip（与文件路径 tooltip 相互独立）。 */
const {
  tooltip: revertAllTooltip,
  show: showRevertAllTooltip,
  hide: hideRevertAllTooltip,
} = useFloatingTooltip()

/** 为单个文件「撤回」按钮展示的说明式 tooltip（与文件路径 / 撤回全部 tooltip 相互独立）。 */
const {
  tooltip: revertTooltip,
  show: showRevertTooltip,
  hide: hideRevertTooltip,
} = useFloatingTooltip()

/** 只有当文本真的被省略号截断时才显示自定义 tooltip，短路径不打扰。 */
function showFilePathTooltipIfOverflow(event: MouseEvent, path: string) {
  const target = event.currentTarget as HTMLElement
  if (target.scrollWidth <= target.clientWidth) return
  showFilePathTooltip(event, path)
}

/** 悬停「撤回全部」按钮时显示说明 tooltip；撤回中不打扰。 */
function onRevertAllTooltipEnter(event: MouseEvent) {
  if (revertingAll.value || revertConfirm.value) return
  showRevertAllTooltip(event, t('agent.fileRevertAllHint'))
}

/** 悬停到单个文件「撤回」按钮时显示说明 tooltip，并夹带当前文件名；撤回中不打扰。 */
function onRevertTooltipEnter(event: MouseEvent, change: FileChangeItem) {
  if (revertingAll.value || revertConfirm.value) return
  showRevertTooltip(event, t('agent.fileRevertHint', { fileName: change.filePath }))
}

const panelExpanded = ref(true)
const openFileIds = ref<Set<string>>(new Set())

/**
 * 收起缓动时长：与 CSS 中 `grid-template-rows 0.28s` 对齐，略留余量后再卸载 DOM，
 * 保证「缓动走完才移除节点」，肉眼看不到跳动。
 */
const COLLAPSE_UNMOUNT_DELAY = 300

/**
 * 折叠状态下的 DOM 生命周期管理。
 *
 * 目标：收起后不再把整块 diff 内容留在 DOM 里（长 diff 节点太多），但仍然保留原来的缓动。
 * 做法：
 * - 收起：先切 `open` 类跑 0fr 缓动，缓动结束后再把节点从 DOM 移除（v-if 卸载）。
 * - 展开：先瞬间把内容挂回 DOM（此时仍是 0fr），强制一次重排让浏览器拿到初始样式，
 *   再切 `open` 类，于是过渡依旧从 0fr 走到 1fr，缓动效果与改动前一致。
 */
const panelBodyMounted = ref(true)
/** 面板内容区的视觉展开态（驱动 `open` 类，与逻辑态 `panelExpanded` 分开以便「先挂载再动画」）。 */
const panelBodyOpen = ref(true)
const panelBodyShellRef = ref<HTMLElement | null>(null)

/** 已挂载（含收起缓动中尚未卸载）的文件 diff id 集合。 */
const fileDiffMounted = ref<Set<string>>(new Set())
/** 文件 diff 的视觉展开态（驱动 `open` 类）。 */
const fileDiffOpen = ref<Set<string>>(new Set())
const fileDiffShellRefs = new Map<string, HTMLElement>()

let panelBodyUnmountTimer: ReturnType<typeof setTimeout> | null = null
const fileUnmountTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** 强制一次样式重排：新插入的节点需要先有初始样式，随后的类切换才会产生过渡。 */
function forceReflow(el?: HTMLElement | null) {
  if (el) void el.offsetHeight
}

function clearPanelBodyUnmountTimer() {
  if (!panelBodyUnmountTimer) return
  clearTimeout(panelBodyUnmountTimer)
  panelBodyUnmountTimer = null
}

function clearFileUnmountTimer(id: string) {
  const pending = fileUnmountTimers.get(id)
  if (!pending) return
  clearTimeout(pending)
  fileUnmountTimers.delete(id)
}

function clearAllFileUnmountTimers() {
  for (const timer of fileUnmountTimers.values()) clearTimeout(timer)
  fileUnmountTimers.clear()
}

function setFileDiffShellRef(id: string, el: unknown) {
  if (el instanceof HTMLElement) fileDiffShellRefs.set(id, el)
  else fileDiffShellRefs.delete(id)
}

function isFileDiffMounted(id: string) {
  return fileDiffMounted.value.has(id)
}

function isFileDiffOpen(id: string) {
  return fileDiffOpen.value.has(id)
}

function setFileDiffOpen(id: string, open: boolean) {
  if (fileDiffOpen.value.has(id) === open) return
  const next = new Set(fileDiffOpen.value)
  if (open) next.add(id)
  else next.delete(id)
  fileDiffOpen.value = next
}

function mountFileDiff(id: string) {
  clearFileUnmountTimer(id)
  if (fileDiffMounted.value.has(id)) return
  const next = new Set(fileDiffMounted.value)
  next.add(id)
  fileDiffMounted.value = next
}

/** 收起缓动结束后，把该文件的 diff 节点从 DOM 里移除。 */
function scheduleFileDiffUnmount(id: string) {
  clearFileUnmountTimer(id)
  const timer = setTimeout(() => {
    fileUnmountTimers.delete(id)
    if (!fileDiffMounted.value.has(id)) return
    const next = new Set(fileDiffMounted.value)
    next.delete(id)
    fileDiffMounted.value = next
    fileDiffShellRefs.delete(id)
  }, COLLAPSE_UNMOUNT_DELAY)
  fileUnmountTimers.set(id, timer)
}

/** 面板收起缓动结束后，整块内容区（含所有文件 diff）一起从 DOM 移除。 */
function schedulePanelBodyUnmount() {
  clearPanelBodyUnmountTimer()
  panelBodyUnmountTimer = setTimeout(() => {
    panelBodyUnmountTimer = null
    panelBodyMounted.value = false
    clearAllFileUnmountTimers()
    fileDiffMounted.value = new Set()
    fileDiffOpen.value = new Set()
    fileDiffShellRefs.clear()
  }, COLLAPSE_UNMOUNT_DELAY)
}

/** 面板重新展开时，把逻辑上仍处于展开状态的文件内容瞬间恢复（不逐个再跑动画）。 */
function restoreOpenFileDiffs() {
  const ids = props.changes.filter((change) => openFileIds.value.has(change.id)).map((change) => change.id)
  fileDiffMounted.value = new Set(ids)
  fileDiffOpen.value = new Set(ids)
}
/** 展开文件时实时获取的工作区 patch（含 AI + 人工改动），用于 DiffView 区分 AI / 人工 hunk。 */
const livePatchMap = ref<Record<string, string>>({})
const openMenuFileId = ref<string | null>(null)
const openMenuPosition = ref({ top: 0, left: 0 })
const maximizedFileId = ref<string | null>(null)
const maximizeOverlayRef = ref<HTMLDivElement | null>(null)

const fileOpenApps = [
  { id: 'vscode', label: 'VS Code' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'xcode', label: 'Xcode' },
  { id: 'textedit', label: 'Txt' },
] as const

type FileOpenApp = (typeof fileOpenApps)[number]['id']

/**
 * 当前平台可用的「打开方式」。
 *
 * Xcode 是 macOS 独占应用，Windows 上过滤掉；Txt 在 Windows 上映射到记事本。
 * macOS 上列表与原来完全一致。
 */
const { isWindows } = usePlatformCapabilities()
const availableFileOpenApps = computed(() => {
  if (!isWindows.value) return fileOpenApps
  return fileOpenApps
    .filter((item) => item.id !== 'xcode')
    .map((item) =>
      item.id === 'textedit' ? { ...item, label: 'Txt' } : item,
    )
})

const changeSetKey = computed(() => props.changes.map((change) => change.id).join('\0'))

/** 每个文件的「本轮对话 AI 改动」变更行内容集合，用于 DiffView 标记 AI 区块。 */
const changeAiChangeLines = computed(() => {
  const map = new Map<string, Set<string>>()
  for (const change of props.changes) {
    // 优先使用工具调用 patch 提取的 AI 锚点；回退为空集合。
    map.set(change.id, change.aiChangeLines ?? new Set<string>())
  }
  return map
})

const openMenuChange = computed(() => (
  props.changes.find((change) => change.id === openMenuFileId.value) ?? null
))

const maximizedFile = computed(() => (
  props.changes.find((change) => change.id === maximizedFileId.value) ?? null
))

const totals = computed(() => sumDiffStats(props.changes.map((change) => change.patch)))

const title = computed(() =>
  props.changes.length === 1
    ? t('agent.fileChangesOne')
    : t('agent.fileChangesMany', { count: props.changes.length }),
)

/** Only sync open rows when the file list identity changes — not on every parent re-render. */
watch(
  changeSetKey,
  (key, prevKey) => {
    if (!key) {
      openFileIds.value = new Set()
      openMenuFileId.value = null
      clearAllFileUnmountTimers()
      fileDiffMounted.value = new Set()
      fileDiffOpen.value = new Set()
      fileDiffShellRefs.clear()
      return
    }
    if (key === prevKey) return

    const next = new Set<string>()
    for (const change of props.changes) {
      if (openFileIds.value.has(change.id)) next.add(change.id)
    }
    openFileIds.value = next
    openMenuFileId.value = null

    // 文件列表变化时同步 diff 挂载 / 展开态，避免残留已不存在文件的 DOM。
    const validIds = new Set(props.changes.map((change) => change.id))
    for (const id of [...fileDiffMounted.value]) {
      if (!validIds.has(id)) {
        clearFileUnmountTimer(id)
        fileDiffShellRefs.delete(id)
      }
    }
    fileDiffMounted.value = new Set(
      [...fileDiffMounted.value].filter((id) => validIds.has(id)),
    )
    fileDiffOpen.value = new Set(
      [...fileDiffOpen.value].filter((id) => validIds.has(id) && next.has(id)),
    )
  },
  { immediate: true },
)

async function togglePanel() {
  if (panelExpanded.value) {
    // 收起：先跑 0fr 缓动，动画结束后再把内容从 DOM 移除。
    panelExpanded.value = false
    panelBodyOpen.value = false
    schedulePanelBodyUnmount()
    return
  }

  const needsRemount = !panelBodyMounted.value
  clearPanelBodyUnmountTimer()
  panelBodyMounted.value = true
  panelExpanded.value = true

  if (!needsRemount) {
    // 内容一直在 DOM 里（收起缓动还没结束就重新展开），直接把 open 切回来继续缓动。
    panelBodyOpen.value = true
    return
  }

  // 内容刚从 DOM 恢复：先保持 0fr 并强制重排，再切 open 让缓动从 0fr → 1fr。
  restoreOpenFileDiffs()
  panelBodyOpen.value = false
  await nextTick()
  forceReflow(panelBodyShellRef.value)
  // 等待期间可能又被收起（快速连点），此时不要再把 open 打开。
  if (!panelExpanded.value || !panelBodyMounted.value) return
  panelBodyOpen.value = true
}

function isFileOpen(id: string) {
  return openFileIds.value.has(id)
}

async function toggleFile(id: string) {
  const next = new Set(openFileIds.value)
  const willOpen = !next.has(id)
  if (willOpen) next.add(id)
  else next.delete(id)
  openFileIds.value = next

  if (!willOpen) {
    // 收起该文件：缓动结束后再卸载它的 diff 内容。
    setFileDiffOpen(id, false)
    scheduleFileDiffUnmount(id)
    return
  }

  // 展开时拉取实时工作区 patch，用于 DiffView 区分 AI / 人工 hunk。
  const change = props.changes.find((c) => c.id === id)
  if (change && props.projectId && !livePatchMap.value[id]) {
    loadLivePatch(change)
  }

  // 展开：内容若已被卸载则先瞬间挂回（0fr），重排后再切 open 触发缓动。
  const alreadyMounted = isFileDiffMounted(id)
  mountFileDiff(id)
  setFileDiffOpen(id, false)
  if (!alreadyMounted) {
    await nextTick()
    forceReflow(fileDiffShellRefs.get(id))
    // 等待期间可能又被收起（快速连点），此时不要再把 open 打开。
    if (!openFileIds.value.has(id)) return
  }
  setFileDiffOpen(id, true)
}

/** 获取文件用于展示的 diff patch：优先实时工作区 patch（含 AI + 人工改动），否则回退会话快照。 */
function displayPatchForChange(change: FileChangeItem): string {
  return livePatchMap.value[change.id] || change.patch
}

/** 从后端拉取实时工作区 patch 并缓存，失败时静默沿用会话快照。 */
async function loadLivePatch(change: FileChangeItem) {
  if (!props.projectId) return
  try {
    const live = await bridge.agent.getGitTreeWorkspaceFilePatch(props.projectId, change.filePath)
    if (live?.patch && live.patch.trim() && live.patch !== '当前文件git无法diff') {
      livePatchMap.value = { ...livePatchMap.value, [change.id]: live.patch }
    }
  } catch {
    // 实时获取失败时沿用会话快照。
  }
}

function closeOpenMenu() {
  openMenuFileId.value = null
}

function toggleOpenMenu(id: string, event: MouseEvent) {
  if (openMenuFileId.value === id) {
    closeOpenMenu()
    return
  }

  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const menuWidth = 128
  const menuHeight = 148
  const gap = 6
  const edgePadding = 8
  const maxLeft = Math.max(edgePadding, window.innerWidth - menuWidth - edgePadding)
  const left = Math.min(maxLeft, Math.max(edgePadding, rect.right - menuWidth))
  const opensUpward = rect.bottom + gap + menuHeight > window.innerHeight
  const top = opensUpward
    ? Math.max(edgePadding, rect.top - gap - menuHeight)
    : rect.bottom + gap

  openMenuPosition.value = { top, left }
  openMenuFileId.value = id
}

async function openFile(change: FileChangeItem, app: FileOpenApp) {
  closeOpenMenu()
  try {
    await bridge.app.openFilePath({
      rootPath: props.rootPath ?? '',
      filePath: change.filePath,
      app,
    })
  } catch (error) {
    console.warn('Failed to open changed file', error)
  }
}

/** 归一化变更行内容：去掉 +/− 前缀，忽略行尾空白（跨 jsdiff / NodeGit 来源保持一致）。 */
function normalizeChangeContent(line: string): string {
  return line.slice(1).trim()
}

interface HunkPiece {
  /** 带文件头的完整 hunk patch，可被 git apply --reverse 直接消费。 */
  patch: string
  /** 该 hunk 内所有 +/− 变更行内容（去前缀），用于识别是否为本轮 AI 改动。 */
  changeLines: string[]
}

/**
 * 把单个文件的整个 diff 按 hunk（@@ 区块）拆分，返回每个区块的完整 patch 片段及变更行。
 * 兼容两类来源：
 * - Git-tree 的 NodeGit patch（含 `diff --git` / `index` / `---` / `+++`）
 * - 本轮对话的 jsdiff patch（以 `===...===` 开头，仅含 `---` / `+++`）
 * 关键处理：跳过 `===...===` 装饰行，保留 `\ No newline at end of file` 到 hunk 末尾，
 * 使每个片段都能被后端的 `git apply --reverse` 正确消费。
 */
function splitPatchIntoHunks(patch: string): HunkPiece[] {
  const lines = (patch ?? '').split('\n')
  const fileHeader: string[] = []
  const hunks: { header: string[]; body: string[] }[] = []
  let current: { header: string[]; body: string[] } | null = null

  for (const line of lines) {
    // jsdiff 的装饰头，git apply 不识别，必须丢弃。
    if (line.startsWith('===')) continue

    if (line.startsWith('diff --git ')) {
      fileHeader.length = 0
      fileHeader.push(line)
      current = null
      continue
    }
    if (
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('index ')
    ) {
      if (!fileHeader.includes(line)) fileHeader.push(line)
      continue
    }
    if (line.startsWith('@@')) {
      current = { header: [line], body: [] }
      hunks.push(current)
      continue
    }
    // 文件末尾无换行标记必须保留在当前 hunk 末尾，否则 git apply --reverse 会报"补丁损坏"。
    if (line.startsWith('\\ No newline at end of file')) {
      if (current) current.body.push(line)
      continue
    }
    if (current) {
      current.body.push(line)
    }
  }

  return hunks
    .map((hunk) => {
      const changeLines: string[] = []
      for (const bodyLine of hunk.body) {
        // 同时采集 +（新增）与 −（删除）行内容作为「本轮 AI 改动」的匹配线索。
        // 否则纯删除 hunk（只有 − 行、无 + 行）的 changeLines 为空，无法命中
        // aiChangeLines 锚点，导致该 hunk 被当作非 AI 改动跳过、撤回不了。
        if (bodyLine.startsWith('+') && !bodyLine.startsWith('+++')) {
          changeLines.push(normalizeChangeContent(bodyLine))
        } else if (bodyLine.startsWith('-') && !bodyLine.startsWith('---')) {
          changeLines.push(normalizeChangeContent(bodyLine))
        }
      }
      return {
        patch: [...fileHeader, ...hunk.header, ...hunk.body].join('\n'),
        changeLines,
      }
    })
    .filter((piece) => piece.patch)
}

/** 文件变更类型对应的 tag 标签文案 key。 */
function fileChangeKindLabelKey(kind: FileChangeKind | undefined): string {
  switch (kind) {
    case 'added': return 'agent.fileChangeKindAdded'
    case 'deleted': return 'agent.fileChangeKindDeleted'
    case 'modified': return 'agent.fileChangeKindModified'
    default: return 'agent.fileChangeKindModified'
  }
}

/** 本轮已经成功撤回过的文件 id：用于区分「已撤回，再点一次」与「本来就没有 AI 区块」。 */
const revertedChangeIds = ref<Set<string>>(new Set())

function markChangeReverted(id: string) {
  const next = new Set(revertedChangeIds.value)
  next.add(id)
  revertedChangeIds.value = next
}

/** 单文件撤回结果：供「撤回全部」汇总展示。 */
interface RevertFileResult {
  ok: boolean
  type: 'success' | 'error' | 'info'
  message: string
  /** 实际撤回的区块 / 文件数量，用于汇总展示。 */
  revertedCount: number
}

/** 撤回单个文件更改。新增 / 删除文件整文件丢弃；修改文件只还原本轮对话 AI 修改的区块。 */
async function revertFileInternal(change: FileChangeItem): Promise<RevertFileResult> {
  const projectId = props.projectId
  if (!projectId || !props.rootPath) {
    return { ok: false, type: 'error', message: t('agent.fileRevertNoProject'), revertedCount: 0 }
  }
  if (!change.patch) {
    return { ok: false, type: 'info', message: t('agent.fileRevertNoDiff'), revertedCount: 0 }
  }

  // 优先使用后端实时计算的工作区 patch（与 Git-tree 「文件状态」右侧来源一致），
  // 避免会话期间的历史 patch 快照与文件实际状态不一致，导致 git apply --reverse 报
  // 「补丁损坏 / 未达第 n 行」。实时获取失败时回退到会话快照。
  let livePatch: string | null = null
  try {
    const live = await bridge.agent.getGitTreeWorkspaceFilePatch(projectId, change.filePath)
    if (live && typeof live.patch === 'string') livePatch = live.patch
  } catch {
    // 实时获取失败时沿用会话快照 patch。
  }

  // 当前工作区已没有该文件的任何改动（典型：刚刚已经撤回过，再次点击）：
  // 直接提示「当前无需要撤回的内容」，不再把反向补丁发给 git，
  // 否则 git 会抛出 "patch does not apply" 并弹错误。
  if (livePatch !== null && !livePatch.trim()) {
    return { ok: false, type: 'info', message: t('agent.fileRevertNothing'), revertedCount: 0 }
  }

  // 新增 / 删除文件：用 git 指令放弃整个文件（新增未跟踪→删除文件，删除→恢复文件），
  // 避免逐 hunk 反向应用整文件补丁因 diff 尾部空白上下文行而报「补丁损坏」。
  const kind = change.kind ?? 'modified'
  if (kind === 'added' || kind === 'deleted') {
    try {
      await bridge.agent.discardGitTreeWorkspaceFile(projectId, change.filePath)
      return { ok: true, type: 'success', message: t('agent.fileRevertFileDiscarded', { count: 1 }), revertedCount: 1 }
    } catch (error) {
      return { ok: false, type: 'error', message: error instanceof Error ? error.message : String(error), revertedCount: 0 }
    }
  }

  // 本轮对话 AI 改动的锚点：取自 AI 工具调用 patch（change.aiChangeLines），
  // 而「不是」工作区 diff（change.patch）——后者可能混入人工编辑，
  // 若用它判断会把人工改动误标为 AI、误撤回。
  // 只要实时工作区 patch 中某个 hunk 含任意一条该集合里的变更行，即为本次 AI 改的区块；
  // 人工 / 其他 AI 改的行不会出现在工具调用 patch 里，因此能精准区分，不误伤。
  const aiChangeLines = change.aiChangeLines
  if (!aiChangeLines?.size) {
    return { ok: false, type: 'info', message: t('agent.fileRevertNoAiHunk'), revertedCount: 0 }
  }

  // 复用上面已取到的实时 patch；只有实时获取失败（或返回占位文案）时才回退会话快照。
  let patch = change.patch
  if (livePatch && livePatch.trim() && livePatch !== '当前文件git无法diff') {
    patch = livePatch
  }

  const hunks = splitPatchIntoHunks(patch)
  if (!hunks.length) {
    return { ok: false, type: 'info', message: t('agent.fileRevertNoDiff'), revertedCount: 0 }
  }

  // 只挑选命中本轮 AI 锚点的 hunk，其余（人工 / 其他 AI）一律不碰。
  const aiHunks = hunks.filter((hunk) =>
    hunk.changeLines.some((line) => aiChangeLines.has(line)),
  )
  if (!aiHunks.length) {
    // 已经成功撤回过这个文件（再点一次）：统一提示「当前无需要撤回的内容」，
    // 避免把「本轮 AI 区块已撤回、只剩人工改动」解释成一条让人困惑的长文案。
    return {
      ok: false,
      type: 'info',
      message: t(revertedChangeIds.value.has(change.id) ? 'agent.fileRevertNothing' : 'agent.fileRevertNoAiHunk'),
      revertedCount: 0,
    }
  }

  let success = 0
  const failed: string[] = []

  // 逐 hunk 撤回（与 Git-tree 「放弃区块」一致），各自的失败独立记录。
  for (const hunkPatch of aiHunks) {
    try {
      await bridge.agent.discardGitTreeWorkspaceHunk(projectId, {
        filePath: change.filePath,
        hunkPatch: hunkPatch.patch,
      })
      success += 1
    } catch (error) {
      failed.push(error instanceof Error ? error.message : String(error))
    }
  }

  if (failed.length) {
    // 竞态兜底：撤回过程中文件已被还原（或已被其他操作撤回）时，git 会报
    // “patch does not apply”。此时重新检查一次工作区，若本轮 AI 区块已不在，
    // 就不把它当成错误抛给用户，只提示「当前无需要撤回的内容」。
    if (!success) {
      const stillRevertable = await hasRevertableAiHunks(projectId, change.filePath, aiChangeLines)
      if (!stillRevertable) {
        return { ok: false, type: 'info', message: t('agent.fileRevertNothing'), revertedCount: 0 }
      }
    }
    return { ok: false, type: 'error', message: t('agent.fileRevertPartial', { success, failed }), revertedCount: success }
  }
  return { ok: true, type: 'success', message: t('agent.fileRevertSuccess', { count: success }), revertedCount: success }
}

/**
 * 复查工作区：该文件当前是否还存在命中本轮 AI 锚点的区块（即“仍可撤回”）。
 * 文件已完全干净、或只剩人工 / 其他 AI 改动时均返回 false；
 * 探活失败时保守返回 true，避免把真实错误吞掉变成「无内容可撤回」。
 */
async function hasRevertableAiHunks(
  projectId: string,
  filePath: string,
  aiChangeLines: Set<string> | undefined,
): Promise<boolean> {
  if (!aiChangeLines?.size) return false
  try {
    const live = await bridge.agent.getGitTreeWorkspaceFilePatch(projectId, filePath)
    const patch = String(live?.patch ?? '')
    if (!patch.trim() || patch === '当前文件git无法diff') return false
    return splitPatchIntoHunks(patch).some((hunk) =>
      hunk.changeLines.some((line) => aiChangeLines.has(line)),
    )
  } catch {
    return true
  }
}

/** 撤回单个文件更改。新增 / 删除文件整文件丢弃；修改文件只还原本轮对话 AI 修改的区块。 */
async function revertFile(change: FileChangeItem) {
  const result = await revertFileInternal(change)
  if (result.ok) markChangeReverted(change.id)
  toast.show(result.message, result.type)
}

const revertingAll = ref(false)

/**
 * 撤回二次确认气泡：撤回不可恢复，点击撤回按钮时先在按钮附近弹出气泡确认，
 * 不使用整屏弹窗。
 */
interface RevertConfirmState {
  /** 确认目标：某个文件，或本轮全部文件。 */
  scope: 'file' | 'all'
  /** scope='file' 时为文件 change.id。 */
  fileId?: string
  /** 气泡定位（fixed 坐标）。 */
  top: number
  left: number
  /** 箭头相对气泡左边的偏移，让箭头指向触发按钮。 */
  arrowLeft: number
  /** 气泡显示在按钮下方（true）还是上方。 */
  below: boolean
  /** 气泡内的说明文案。 */
  desc: string
}

const revertConfirm = ref<RevertConfirmState | null>(null)
const revertConfirmRef = ref<HTMLDivElement | null>(null)
/** 触发气泡的按钮：点击同一按钮时做开关切换，而不是关掉又立刻重新打开。 */
const revertConfirmAnchor = ref<HTMLElement | null>(null)

const REVERT_CONFIRM_WIDTH = 236
const REVERT_CONFIRM_HEIGHT = 124

/** 在触发按钮附近打开确认气泡：下方空间不足时向上弹出，并夹在视口内。 */
function openRevertConfirm(scope: 'file' | 'all', event: MouseEvent, change?: FileChangeItem) {
  if (revertingAll.value) return
  hideRevertTooltip()
  hideRevertAllTooltip()

  const anchor = event.currentTarget as HTMLElement
  const current = revertConfirm.value
  // 同一个按钮再次点击：关闭气泡（开关式），不做「先关再开」的无意义闪烁。
  if (
    current &&
    current.scope === scope &&
    current.fileId === change?.id &&
    revertConfirmAnchor.value === anchor
  ) {
    closeRevertConfirm()
    return
  }

  const rect = anchor.getBoundingClientRect()
  const gap = 8
  const edge = 8
  const maxLeft = Math.max(edge, window.innerWidth - REVERT_CONFIRM_WIDTH - edge)
  const left = Math.min(maxLeft, Math.max(edge, rect.right - REVERT_CONFIRM_WIDTH))
  const below = rect.bottom + gap + REVERT_CONFIRM_HEIGHT <= window.innerHeight
  const top = below
    ? rect.bottom + gap
    : Math.max(edge, rect.top - gap - REVERT_CONFIRM_HEIGHT)
  const arrowLeft = Math.min(
    REVERT_CONFIRM_WIDTH - 16,
    Math.max(16, rect.left + rect.width / 2 - left),
  )

  revertConfirmAnchor.value = anchor
  revertConfirm.value = {
    scope,
    fileId: change?.id,
    top,
    left,
    arrowLeft,
    below,
    desc: scope === 'all'
      ? t('agent.fileRevertConfirmDescAll')
      : t('agent.fileRevertConfirmDesc', { fileName: change?.filePath ?? '' }),
  }
  void nextTick(() => {
    // 文案较长时气泡实际高度会超过预估，这里按真实高度校正一次：
    // 下方放不下就整体翻到按钮上方，避免溢出视口底部或压住按钮。
    const el = revertConfirmRef.value
    const latest = revertConfirm.value
    if (!el || !latest) return
    const height = el.offsetHeight
    const overflow = latest.top + height - (window.innerHeight - edge)
    if (overflow > 0) {
      const anchorRect = anchor.getBoundingClientRect()
      const aboveTop = anchorRect.top - gap - height
      revertConfirm.value = {
        ...latest,
        top: aboveTop >= edge ? aboveTop : Math.max(edge, latest.top - overflow),
        below: aboveTop >= edge ? false : latest.below,
      }
    }
    el.focus()
  })
}

function closeRevertConfirm() {
  revertConfirm.value = null
  revertConfirmAnchor.value = null
}

/** 确认气泡内点击「确认撤回」：真正执行撤回。 */
async function confirmRevert() {
  const target = revertConfirm.value
  if (!target) return
  closeRevertConfirm()
  if (target.scope === 'all') {
    await revertAll()
    return
  }
  const change = props.changes.find((item) => item.id === target.fileId)
  if (change) await revertFile(change)
}

function onRevertConfirmKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') closeRevertConfirm()
}

/** Esc 关闭确认气泡：焦点可能不在气泡内（例如点击后停留在按钮上），因此监听 window。 */
function onRevertConfirmGlobalKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && revertConfirm.value) closeRevertConfirm()
}

/** 任一滚动容器滚动（capture 捕获内层容器）或窗口尺寸变化时，气泡位置会失真，直接关闭。 */
function closeRevertConfirmOnViewportChange() {
  if (revertConfirm.value) closeRevertConfirm()
}

/** 点击气泡外部（含再次点击撤回按钮）时关闭气泡；气泡自身已 stopPropagation。 */
function onRevertConfirmOutsideMouseDown(e: MouseEvent) {
  if (!revertConfirm.value) return
  const target = e.target as HTMLElement | null
  if (target?.closest('.file-revert-confirm')) return
  // 点在触发按钮上交给 click 处理（开关式），避免 mousedown 先关、click 又重开导致闪烁。
  if (revertConfirmAnchor.value?.contains(target)) return
  closeRevertConfirm()
}

onMounted(() => {
  window.addEventListener('keydown', onRevertConfirmGlobalKeydown)
  window.addEventListener('scroll', closeRevertConfirmOnViewportChange, true)
  window.addEventListener('resize', closeRevertConfirmOnViewportChange)
  document.addEventListener('mousedown', onRevertConfirmOutsideMouseDown, true)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onRevertConfirmGlobalKeydown)
  window.removeEventListener('scroll', closeRevertConfirmOnViewportChange, true)
  window.removeEventListener('resize', closeRevertConfirmOnViewportChange)
  document.removeEventListener('mousedown', onRevertConfirmOutsideMouseDown, true)
  clearPanelBodyUnmountTimer()
  clearAllFileUnmountTimers()
})

/** 撤回本轮全部文件更改：逐个遍历文件，复用其单文件撤回逻辑，汇总成功 / 失败。 */
async function revertAll() {
  if (revertingAll.value || !props.changes.length) return
  revertingAll.value = true
  try {
    let okCount = 0
    let failedCount = 0
    let skippedCount = 0
    const failedMessages: string[] = []

    for (const change of props.changes) {
      const result = await revertFileInternal(change)
      if (result.ok) markChangeReverted(change.id)
      if (result.type === 'error') {
        failedCount += 1
        failedMessages.push(`${change.filePath}: ${result.message}`)
      } else if (result.type === 'info') {
        // 该文件已无可撤回内容（例如刚撤回过），不计入成功，避免误报「已撤回 N 个文件」。
        skippedCount += 1
      } else {
        okCount += 1
      }
    }

    if (!failedCount && !okCount && skippedCount) {
      // 全部文件都没有可撤回的内容：只做中性提示，不报错。
      toast.show(t('agent.fileRevertNothing'), 'info')
    } else if (failedCount) {
      toast.show(t('agent.fileRevertAllPartial', { ok: okCount, failed: failedCount, messages: failedMessages.join('\n') }), 'error')
    } else {
      toast.show(t('agent.fileRevertAllSuccess', { count: okCount }), 'success')
    }
  } finally {
    revertingAll.value = false
  }
}

function maximizeFile(id: string) {
  maximizedFileId.value = id
  window.dispatchEvent(new CustomEvent('forge:diff-maximize-open'))
}

function closeMaximized() {
  maximizedFileId.value = null
}

function onMaximizeKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') closeMaximized()
}

watch(maximizedFileId, (id) => {
  if (id) nextTick(() => maximizeOverlayRef.value?.focus())
})
</script>

<template>
  <section v-if="changes.length" class="file-changes">
    <button
      type="button"
      class="file-changes-header"
      :aria-expanded="panelExpanded"
      @click="togglePanel"
    >
      <span class="file-changes-icon-box" aria-hidden="true">
        <span class="file-changes-icon">📄</span>
      </span>
      <span class="file-changes-title-wrap">
        <span class="file-changes-title">{{ title }}</span>
        <span v-if="totals" class="file-changes-totals">
          <span class="diff-stat-add">+{{ totals.added }}</span>
          <span class="diff-stat-sep">·</span>
          <span class="diff-stat-remove">-{{ totals.removed }}</span>
        </span>
      </span>
      <span class="file-changes-actions">
        <button
          type="button"
          class="file-changes-revert-all-btn"
          :disabled="revertingAll"
          @mouseenter="onRevertAllTooltipEnter"
          @mouseleave="hideRevertAllTooltip"
          @click.stop="openRevertConfirm('all', $event)"
        >
          <span v-if="revertingAll" class="file-changes-revert-all-spinner" aria-hidden="true"></span>
          <span v-else aria-hidden="true">↩</span>
          <span class="file-changes-revert-all-label">{{ revertingAll ? t('agent.fileRevertAllBusy') : t('agent.fileRevertAll') }}</span>
        </button>
        <span class="file-changes-chevron" :class="{ collapsed: !panelExpanded }" aria-hidden="true">▾</span>
      </span>
    </button>

    <div v-if="panelBodyMounted" ref="panelBodyShellRef" class="file-changes-body-shell" :class="{ open: panelBodyOpen }">
      <div class="file-changes-body">
        <div
          v-for="change in changes"
          :key="change.id"
          class="file-change-item"
          :class="{ open: isFileOpen(change.id) }"
        >
          <div
            class="file-change-row"
            role="button"
            tabindex="0"
            :aria-expanded="isFileOpen(change.id)"
            @click="toggleFile(change.id)"
            @keydown.enter.prevent="toggleFile(change.id)"
            @keydown.space.prevent="toggleFile(change.id)"
          >
            <span
              class="file-change-path"
              @mouseenter="showFilePathTooltipIfOverflow($event, change.filePath)"
              @mouseleave="hideFilePathTooltip"
            >{{ change.filePath }}</span>
            <span
              class="file-change-kind"
              :class="`file-change-kind-${change.kind ?? 'modified'}`"
            >{{ t(fileChangeKindLabelKey(change.kind)) }}</span>
            <span v-if="countDiffStats(change.patch)" class="file-change-stats">
              <span class="diff-stat-add">+{{ countDiffStats(change.patch)!.added }}</span>
              <span class="diff-stat-remove">-{{ countDiffStats(change.patch)!.removed }}</span>
            </span>
            <span class="file-open-wrap" @click.stop>
              <button
                type="button"
                class="file-revert-btn"
                @mouseenter="onRevertTooltipEnter($event, change)"
                @mouseleave="hideRevertTooltip"
                @click.stop="openRevertConfirm('file', $event, change)"
              >
                {{ t('agent.fileDiffRevert') }}
              </button>
              <button
                type="button"
                class="file-open-btn"
                :title="t('agent.fileDiffOpen')"
                @click="toggleOpenMenu(change.id, $event)"
              >
                {{ t('agent.fileDiffOpen')}}
              </button>
              <button
                type="button"
                class="file-maximize-btn"
                :title="t('agent.fileDiffMaximize')"
                @click.stop="maximizeFile(change.id)"
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
            </span>
            <span class="file-change-chevron" :class="{ collapsed: !isFileOpen(change.id) }" aria-hidden="true">▾</span>
          </div>

          <div
            :ref="(el) => setFileDiffShellRef(change.id, el)"
            class="file-change-diff-shell"
            :class="{ open: isFileDiffOpen(change.id) }"
          >
            <div class="file-change-diff">
              <DiffView
                v-if="isFileDiffMounted(change.id)"
                :patch="displayPatchForChange(change)"
                :file-path="change.filePath"
                :root-path="rootPath"
                :show-header="false"
                :ai-change-lines="changeAiChangeLines.get(change.id)"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>

  <Teleport to="body">
    <div
      v-if="openMenuChange"
      class="file-open-popover-layer"
      @click="closeOpenMenu"
      @wheel.passive="closeOpenMenu"
    >
      <div
        class="file-open-menu"
        :style="{ top: `${openMenuPosition.top}px`, left: `${openMenuPosition.left}px` }"
        @click.stop
      >
        <button
          v-for="app in availableFileOpenApps"
          :key="app.id"
          type="button"
          @click="openFile(openMenuChange, app.id)"
        >
          {{ app.label }}
        </button>
      </div>
    </div>
  </Teleport>

  <!-- 撤回二次确认气泡：贴近触发按钮弹出，不使用整屏弹窗（不铺遮罩，避免挡住其它操作） -->
  <Teleport to="body">
    <div
      v-if="revertConfirm"
      ref="revertConfirmRef"
      class="file-revert-confirm"
      :class="{ 'arrow-top': revertConfirm.below, 'arrow-bottom': !revertConfirm.below }"
      :style="{
        top: `${revertConfirm.top}px`,
        left: `${revertConfirm.left}px`,
        '--revert-confirm-arrow-left': `${revertConfirm.arrowLeft}px`,
      }"
      role="dialog"
      aria-modal="false"
      tabindex="-1"
      @mousedown.stop
      @keydown="onRevertConfirmKeydown"
    >
      <p class="file-revert-confirm-title">{{ t('agent.fileRevertConfirmTitle') }}</p>
      <p class="file-revert-confirm-desc">{{ revertConfirm.desc }}</p>
      <p class="file-revert-confirm-warning">{{ t('agent.fileRevertConfirmWarning') }}</p>
      <div class="file-revert-confirm-actions">
        <button type="button" class="file-revert-confirm-cancel" @click="closeRevertConfirm">
          {{ t('common.cancel') }}
        </button>
        <button type="button" class="file-revert-confirm-ok" @click="confirmRevert">
          {{ t('agent.fileRevertConfirmOk') }}
        </button>
      </div>
    </div>
  </Teleport>

  <Teleport to="body">
    <Transition name="diff-maximize">
      <div
        v-if="maximizedFile"
        ref="maximizeOverlayRef"
        class="diff-maximize-overlay"
        tabindex="-1"
        @click.self="closeMaximized"
        @keydown="onMaximizeKeydown"
      >
        <div class="diff-maximize-container">
          <div class="diff-maximize-header">
            <span class="diff-maximize-title">{{ maximizedFile.filePath }}</span>
            <button
              type="button"
              class="diff-maximize-close"
              :title="t('agent.fileDiffClose')"
              @click="closeMaximized"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
              </svg>
            </button>
          </div>
          <div class="diff-maximize-body">
            <DiffView :patch="displayPatchForChange(maximizedFile)" :file-path="maximizedFile.filePath" :root-path="rootPath" :show-header="true" :max-height="9999" :ai-change-lines="changeAiChangeLines.get(maximizedFile.id)" />
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>

  <FloatingTooltip :tooltip="filePathTooltip" />
  <FloatingTooltip :tooltip="revertAllTooltip" />
  <FloatingTooltip :tooltip="revertTooltip" />
</template>

<style scoped>
.file-changes {
  position: relative;
  margin: 0.75rem 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.75rem;
  background: rgba(255, 255, 255, 0.94);
  overflow: hidden;
  box-shadow: 0 8px 24px rgba(86, 103, 136, 0.08);
}

.file-changes-header {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  width: 100%;
  padding: 0.75rem 0.9rem;
  border: none;
  background: rgba(252, 249, 244, 0.92);
  text-align: left;
  cursor: pointer;
  border-radius: 0;
}
.file-changes-header:active {
  transform: scale(1);
}

.file-changes-header:hover {
  background: rgba(248, 240, 230, 0.95);
  transform: translateY(0);
}

.file-changes-icon-box {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 2.2rem;
  height: 2.2rem;
  border-radius: 0.55rem;
  background: rgba(248, 240, 230, 0.85);
  flex-shrink: 0;
}

.file-changes-icon {
  font-size: 16px;
  line-height: 1;
}

.file-changes-title-wrap {
  min-width: 0;
  flex: 1;
}

.file-changes-title {
  display: block;
  font-family: var(--font-ui);
  font-size: 14px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--text-reading);
}

.file-changes-totals {
  display: block;
  margin-top: 0.18rem;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
}

.file-changes-chevron,
.file-change-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 1.5rem;
  height: 1.5rem;
  border-radius: 0.45rem;
  background: rgba(184, 149, 106, 0.13);
  color: var(--text-muted);
  font-size: 16px;
  font-weight: 800;
  line-height: 1;
  transition:
    transform 0.22s var(--ease-out, ease),
    color 0.18s ease,
    background 0.18s ease;
}

.file-changes-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  flex-shrink: 0;
}

/* 撤回全部按钮 */
.file-changes-revert-all-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.28rem;
  height: 1.55rem;
  padding: 0 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.45rem;
  background: rgba(255, 255, 255, 0.88);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  box-shadow: var(--shadow-raised-sm);
  transition: color 0.18s ease, border-color 0.18s ease, background 0.18s ease, opacity 0.18s ease;
}

.file-changes-revert-all-btn:hover {
  color: #b91c1c;
  border-color: rgba(185, 28, 28, 0.38);
  background: rgba(239, 68, 68, 0.08);
}

.file-changes-revert-all-btn:disabled {
  opacity: 0.55;
  cursor: default;
  color: var(--text-muted);
  border-color: rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.88);
}

.file-changes-revert-all-label {
  font-size: 11px;
  font-weight: 700;
}

.file-changes-revert-all-spinner {
  width: 0.72rem;
  height: 0.72rem;
  border: 2px solid rgba(184, 149, 106, 0.35);
  border-top-color: var(--text-muted);
  border-radius: 50%;
  animation: file-changes-revert-all-spin 0.7s linear infinite;
}

@keyframes file-changes-revert-all-spin {
  to { transform: rotate(360deg); }
}

.file-changes-header:hover .file-changes-chevron,
.file-change-row:hover .file-change-chevron {
  background: rgba(184, 149, 106, 0.22);
  color: var(--text-reading);
}

.file-changes-chevron.collapsed,
.file-change-chevron.collapsed {
  transform: rotate(-90deg);
}

.file-changes-body-shell,
.file-change-diff-shell {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  overflow: hidden;
  transition:
    grid-template-rows 0.28s var(--ease-out, ease),
    opacity 0.2s ease;
}

.file-changes-body-shell.open,
.file-change-diff-shell.open {
  grid-template-rows: 1fr;
  opacity: 1;
}

.file-changes-body {
  min-height: 0;
  overflow: hidden;
  border-top: 1px solid rgba(184, 149, 106, 0.14);
}

.file-change-item {
  border-bottom: 1px solid rgba(184, 149, 106, 0.1);
  transition: background 0.22s ease;
}

.file-change-item:last-child {
  border-bottom: none;
}

.file-change-item.open {
  background: rgba(252, 249, 244, 0.45);
}

.file-change-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 0.65rem;
  width: 100%;
  padding: 0.62rem 0.9rem;
  border: none;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.file-change-row:focus-visible {
  outline: 2px solid rgba(184, 149, 106, 0.42);
  outline-offset: -2px;
}
.file-change-row:active {
  transform: scale(1);
}

.file-change-row:hover {
  background: rgb(248, 240, 230);
}

.file-change-path {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-reading);
}

.file-change-stats {
  flex-shrink: 0;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
}

.file-change-stats .diff-stat-remove {
  margin-left: 0.4rem;
}

.file-change-kind {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  height: 1.15rem;
  padding: 0 0.35rem;
  border-radius: 0.3rem;
  font-family: var(--font-ui, system-ui, sans-serif);
  font-size: 9.5px;
  font-weight: 800;
  line-height: 1;
  letter-spacing: 0.02em;
}

.file-change-kind-modified {
  color: #b45309;
  background: rgba(217, 119, 6, 0.12);
}

.file-change-kind-added {
  color: #15803d;
  background: rgba(22, 163, 74, 0.12);
}

.file-change-kind-deleted {
  color: #b91c1c;
  background: rgba(220, 38, 38, 0.12);
}

.file-open-wrap {
  position: relative;
  flex-shrink: 0;
}

.file-open-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 2.2rem;
  height: 1.55rem;
  padding: 0 0.5rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.45rem;
  background: rgba(255, 255, 255, 0.88);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 700;
  box-shadow: var(--shadow-raised-sm);
}

.file-open-btn:hover {
  color: var(--primary-hover);
  border-color: rgba(184, 149, 106, 0.38);
  background: var(--surface);
}

/* Revert button */
.file-revert-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 2.2rem;
  height: 1.55rem;
  padding: 0 0.5rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.45rem;
  background: rgba(255, 255, 255, 0.88);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 700;
  box-shadow: var(--shadow-raised-sm);
  cursor: pointer;
  transition: color 0.18s ease, border-color 0.18s ease, background 0.18s ease;
}

.file-revert-btn:hover {
  color: #b91c1c;
  border-color: rgba(185, 28, 28, 0.38);
  background: rgba(239, 68, 68, 0.08);
}

.file-open-popover-layer {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: transparent;
}

.file-open-menu {
  position: fixed;
  display: grid;
  min-width: 8rem;
  padding: 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 0.65rem;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: var(--shadow-raised);
}

.file-open-menu button {
  padding: 0.42rem 0.55rem;
  border: none;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  font-size: 12.5px;
  font-weight: 700;
  box-shadow: none;
}

.file-open-menu button:hover {
  color: var(--text-heading);
  background: rgba(184, 149, 106, 0.12);
}

/* 撤回二次确认气泡（贴近按钮弹出，不使用整屏弹窗） */
.file-revert-confirm {
  position: fixed;
  z-index: 3001;
  width: 236px;
  padding: 0.6rem 0.68rem 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.99);
  box-shadow:
    0 16px 40px rgba(82, 68, 52, 0.16),
    0 4px 12px rgba(82, 68, 52, 0.1);
  outline: none;
}

.file-revert-confirm::after {
  content: '';
  position: absolute;
  left: var(--revert-confirm-arrow-left, 50%);
  width: 9px;
  height: 9px;
  background: rgba(255, 255, 255, 0.99);
  transform: translateX(-50%) rotate(45deg);
}

.file-revert-confirm.arrow-top::after {
  top: -5px;
  border-left: 1px solid rgba(184, 149, 106, 0.28);
  border-top: 1px solid rgba(184, 149, 106, 0.28);
}

.file-revert-confirm.arrow-bottom::after {
  bottom: -5px;
  border-right: 1px solid rgba(184, 149, 106, 0.28);
  border-bottom: 1px solid rgba(184, 149, 106, 0.28);
}

.file-revert-confirm-title {
  margin: 0;
  color: var(--text-reading);
  font-size: 12.5px;
  font-weight: 800;
  line-height: 1.4;
}

.file-revert-confirm-desc {
  margin: 0.25rem 0 0;
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 650;
  line-height: 1.45;
  overflow-wrap: break-word;
}

.file-revert-confirm-warning {
  margin: 0.3rem 0 0;
  color: #b91c1c;
  font-size: 11.5px;
  font-weight: 750;
  line-height: 1.45;
}

.file-revert-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.4rem;
  margin-top: 0.55rem;
}

.file-revert-confirm-actions button {
  height: 1.5rem;
  padding: 0 0.6rem;
  border-radius: 0.42rem;
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
  box-shadow: none;
}

.file-revert-confirm-cancel {
  border: 1px solid rgba(184, 149, 106, 0.28);
  background: rgba(255, 255, 255, 0.9);
  color: var(--text-muted);
}

.file-revert-confirm-cancel:hover {
  color: var(--text-reading);
  border-color: rgba(184, 149, 106, 0.45);
}

.file-revert-confirm-ok {
  border: 1px solid rgba(185, 28, 28, 0.5);
  background: rgba(220, 38, 38, 0.92);
  color: #fff;
}

.file-revert-confirm-ok:hover {
  background: rgba(185, 28, 28, 0.96);
  border-color: rgba(185, 28, 28, 0.6);
}

.file-change-diff {
  min-height: 0;
  overflow: hidden;
  padding: 0.75rem;
  transition: padding 0.28s var(--ease-out, ease);
}

.file-change-diff-shell:not(.open) .file-change-diff {
  padding-top: 0;
  padding-bottom: 0;
}

.diff-stat-add {
  color: #15803d;
}

.diff-stat-remove {
  color: #b91c1c;
}

.diff-stat-sep {
  margin: 0 0.25rem;
  color: var(--text-faint);
}

/* Maximize button */
.file-open-wrap {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
}

.file-maximize-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.55rem;
  height: 1.55rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.45rem;
  background: rgba(255, 255, 255, 0.88);
  color: var(--text-muted);
  cursor: pointer;
  box-shadow: var(--shadow-raised-sm);
  transition: color 0.18s ease, border-color 0.18s ease, background 0.18s ease;
  padding: 0;
}

.file-maximize-btn:hover {
  color: var(--primary-hover);
  border-color: rgba(184, 149, 106, 0.38);
  background: var(--surface);
}

/* Fullscreen overlay */
.diff-maximize-overlay {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(4px);
  /* Teleport 到 body 后仍需要显式声明 no-drag，避免全屏时被顶部原生拖拽区吞掉点击 */
  -webkit-app-region: no-drag;
}

.diff-maximize-overlay * {
  -webkit-app-region: no-drag;
}

.diff-maximize-container {
  display: flex;
  flex-direction: column;
  width: calc(100vw - 4rem);
  height: calc(100vh - 4rem);
  max-width: 1400px;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.85rem;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.diff-maximize-header {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  padding: 0.75rem 1rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.15);
  background: rgba(248, 240, 230, 0.72);
  flex-shrink: 0;
}

.diff-maximize-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 13px;
  font-weight: 700;
  color: var(--text-reading);
}

.diff-maximize-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1.8rem;
  height: 1.8rem;
  border: none;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.18s ease, color 0.18s ease;
  padding: 0;
}

.diff-maximize-close:hover {
  background: rgba(239, 68, 68, 0.12);
  color: #b91c1c;
}

.diff-maximize-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0;
}

.diff-maximize-body :deep(.diff-view) {
  border: none;
  border-radius: 0;
  height: 100%;
}

.diff-maximize-body :deep(.diff-view-body) {
  max-height: none !important;
  height: calc(100% - 50px);
}

/* Transition */
.diff-maximize-enter-active,
.diff-maximize-leave-active {
  transition: opacity 0.22s ease;
}

.diff-maximize-enter-active .diff-maximize-container,
.diff-maximize-leave-active .diff-maximize-container {
  transition: transform 0.22s var(--ease-out, ease), opacity 0.22s ease;
}

.diff-maximize-enter-from,
.diff-maximize-leave-to {
  opacity: 0;
}

.diff-maximize-enter-from .diff-maximize-container,
.diff-maximize-leave-to .diff-maximize-container {
  transform: scale(0.95);
  opacity: 0;
}
</style>

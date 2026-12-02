<script setup lang="ts">
/**
 * 文档右侧 AI 助手面板。
 *
 * 与「办公助手」一致的交互：会话记录落 SQLite、流式展示思考与正文、
 * 模型改写整篇文档时给出可一键应用的 Markdown 代码块。
 * 面板只负责「提需求 + 展示 + 应用」，写作语义由主进程的文档提示词约束。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { renderMarkdown } from '@/utils/markdown'
import { splitAssistantMessage } from '@/utils/assistant-markdown'
import { buildDocumentChangeSummary } from '@/utils/document-changes'
import {
  changeSummaryForMessage,
  isBlockApplied,
  legacyBlockSummary,
  mergeDocumentApplyState,
} from '@shared/documents/apply-state'
import { useToast } from '@/composables/useToast'
import { createExternalLinkHandlers } from '@/utils/external-link'
import { useImagePreview, imageItemFromAttachment } from '@/composables/useImagePreview'
import {
  formatBytes,
  attachmentFileType,
  isPersistedImageAttachment,
} from '@shared/agents/attachments'
import {
  extractClipboardFiles,
  readFilesAsAttachments,
  toMessageAttachments,
  revokeAttachmentPreviews,
  type PendingAttachment,
} from '@/utils/attachments'
import { translateError } from '@/i18n/utils/translate'
import TextSearchBar from './TextSearchBar.vue'
import {
  ASSISTANT_SEARCH_HIGHLIGHT_NAME,
  applyTextHighlights,
  clearTextHighlights,
  collectTextMatches,
  type TextMatch,
} from '@/utils/text-search'
import type {
  DocumentChangeSummary,
  DocumentChatApplyUpdate,
  DocumentChatMessageRecord,
  DocumentChatModelOption,
  DocumentDetail,
  DocumentEditMode,
} from '@shared/documents/types'
import type { MessageAttachment } from '@shared/agents/types'
import type { DocumentWritingPresetRequest } from '@/utils/document-writing-presets'
import type { AgentSessionMeta, WorkspaceProject } from '@shared/agents/types'
import type { DocumentSessionReference } from '@shared/documents/types'
import { buildSessionReference } from '@/utils/document-session-reference'
import { translateSessionTitle } from '@/i18n/utils/translate'
import {
  buildSelectionQuoteDraft,
  type DocumentSelectionQuoteRequest,
} from '@/utils/document-selection-quote'
import {
  buildDocumentCompatRepairPrompt,
  collectDocumentCompatSymptoms,
  isDocumentCompatRepairComplete,
  type DocumentCompatRepairOutcome,
} from '@/utils/document-compat-repair'
import {
  auditDocumentMarkdownFidelity,
  type DocumentRichFidelity,
} from '@/utils/document-rich-extensions'
const props = defineProps<{
  document: DocumentDetail | null
  mode: DocumentEditMode
  /** 文档正文字数，展示在「当前文档」卡片上 */
  charCount: number
}>()

const emit = defineEmits<{
  /** 用模型给出的 Markdown 整体替换文档正文 */
  apply: [markdown: string]
  /** 生成中：父级据此在编辑器上做只读保护，避免人工输入与模型结果互相覆盖 */
  'busy-changed': [busy: boolean]
  /**
   * 「修复兼容」这一轮结束（成功与否都发）：父级据此复位按钮态并提示用户。
   *
   * 结果里带上「有没有真的写回正文」：写回走的是 apply 事件，但**没写回**的两种情形
   * （模型没给出完整文档 / 改完仍不合格）必须让用户看见原因，否则按钮点完就像没反应。
   */
  'compat-repair-done': [result: DocumentCompatRepairOutcome]
}>()

const i18n = useI18n({ useScope: 'global' })
const { t } = i18n
const { show: showToast } = useToast()

const messages = ref<DocumentChatMessageRecord[]>([])
const draft = ref('')
const sending = ref(false)
/** 已点「停止」：界面立刻冻结在已生成的部分，等主进程收尾 */
const stopping = ref(false)
/** 流式过程中的实时文本（不落库，成功后再写入会话记录） */
const streamingText = ref('')
const streamingReasoning = ref('')
const reasoningOpen = ref(false)
const runId = ref('')
const models = ref<DocumentChatModelOption[]>([])
const modelId = ref('')
const modelMenuOpen = ref(false)
const scrollRef = ref<HTMLElement | null>(null)
/** 面板根节点：`/` 菜单的可用高度要相对它的上沿算（见 syncSessionMenuHeight） */
const panelRef = ref<HTMLElement | null>(null)
/** 输入卡片：既是菜单的定位上下文，也是它的下边界 */
const composerCardRef = ref<HTMLElement | null>(null)
/** 输入框元素：只有「添加到 AI 会话」需要它（把光标放到追加内容的末尾）。 */
const composerInputRef = ref<HTMLTextAreaElement | null>(null)
const copiedMessageId = ref('')
/** 消息卡片级「复制」的反馈态（与文档块级 copiedMessageId 分开，互不干扰） */
const copiedCardMessageId = ref('')

/* ------------------------------------------------- 底栏（输入区）高度拖拽 */

/**
 * 底栏 = 「快捷指令」+ 输入卡片（输入卡片会吃掉底栏的剩余高度）。
 *
 * 上边那条横线（`.doc-assistant-foot-resizer`）可上下拖拽：向上拖底栏变高，
 * 消息区 `flex: 1` 跟着变矮。底栏记的是「**至少**占多高」——落到 DOM 上是内联
 * `min-height`，不是 `height`。
 *
 * 为什么用 min-height：内容比它矮时以它为准（拖拽就是在这里生效，多出来的
 * 高度由 `.doc-composer` 伸展承接）；内容被撑高时（粘贴了截图、加了附件）
 * 底栏自己长高。改成固定 `height` 就得在附件增删、窗口缩放、字号令牌变化时
 * 逐处回来重算，漏一处就把输入卡片裁掉半截。
 *
 * 下限不是一个写死的数字，而是量出来的（见 footContentHeight）：拖到底时
 * 底栏恰好等于「内边距 + 快捷指令一行 + 输入卡片」，输入卡片永远不会被压扁。
 */
const ASSISTANT_FOOT_DEFAULT = 150
/** 量不到 DOM 时的兜底下限（真机上下限以 footContentHeight 为准） */
const ASSISTANT_FOOT_MIN = 96
/** 消息区至少留出的高度：到顶后底栏不再继续吃消息区 */
const ASSISTANT_FOOT_MESSAGES_MIN = 180
/** 上限经验值与面板宽度同一量级（见 AgentPanel 的 COMPOSER_HEIGHT_MAX）：
 *  再高就不再是「输入区」，而是把消息区挤没了。 */
const ASSISTANT_FOOT_MAX = 420
const ASSISTANT_FOOT_HEIGHT_KEY = '8-forge-ai-document-assistant-foot-height'

const footHeight = ref(ASSISTANT_FOOT_DEFAULT)
const footRef = ref<HTMLElement | null>(null)
let stopFootResize: (() => void) | null = null

/**
 * 输入卡片的**固有**高度（不含被拉伸出来的那部分）。
 *
 * 不能直接量 `.doc-composer` 的 rect：它在底栏里是伸缩项，底栏被拖高时卡片
 * 跟着变高，回读到的就是「当前高度」——拿它当下限会形成正反馈（拖高之后
 * 下限一起长高，横线再往下就拖不动了；实测复现：288 → 294）。所以这里按子块
 * 累加固有高度：附件预览与底排动作都是不伸缩的固定块，唯一会伸长的是文字域，
 * 它的固有高度取 `min-height`（≈两行）。
 */
function composerIntrinsicHeight(composer: HTMLElement): number {
  const style = getComputedStyle(composer)
  const borders =
    (Number.parseFloat(style.borderTopWidth) || 0)
    + (Number.parseFloat(style.borderBottomWidth) || 0)
  let inner = 0
  for (const child of Array.from(composer.children) as HTMLElement[]) {
    const childStyle = getComputedStyle(child)
    // 绝对定位的子块（`/` 引用会话的菜单）不占布局空间，但它自己有高度 ——
    // 算进来会让底栏下限随「菜单开着 / 关着」来回跳，拖拽横线跟着抖。
    if (childStyle.position === 'absolute') continue
    const own = child.classList.contains('doc-composer-input')
      ? Number.parseFloat(childStyle.minHeight) || 0
      : child.getBoundingClientRect().height
    inner += own
      + (Number.parseFloat(childStyle.marginTop) || 0)
      + (Number.parseFloat(childStyle.marginBottom) || 0)
  }
  return Math.ceil(inner + borders)
}

/**
 * 底栏内容的固有高度 = 上下内边距 + 快捷指令一行 + 输入卡片的固有高度。
 *
 * 底栏本身不设 overflow，子块被拖矮时是「溢出」而不是「被压缩」，量到的
 * 仍是自然高度 —— 于是这个值可以直接当拖拽下限用，不需要事先知道字号、
 * 行高或有没有附件。
 */
function footContentHeight(): number {
  const foot = footRef.value
  if (!foot) return ASSISTANT_FOOT_MIN
  const footStyle = getComputedStyle(foot)
  const padding =
    (Number.parseFloat(footStyle.paddingTop) || 0)
    + (Number.parseFloat(footStyle.paddingBottom) || 0)
  const quick = foot.querySelector<HTMLElement>('.doc-quick-actions')
  const quickHeight = quick
    ? quick.getBoundingClientRect().height
      + (Number.parseFloat(getComputedStyle(quick).marginBottom) || 0)
    : 0
  const composer = foot.querySelector<HTMLElement>('.doc-composer')
  const composerHeight = composer ? composerIntrinsicHeight(composer) : 0
  return Math.max(ASSISTANT_FOOT_MIN, Math.ceil(padding + quickHeight + composerHeight))
}

/** 上限：不超过 ASSISTANT_FOOT_MAX，且给消息区留出 ASSISTANT_FOOT_MESSAGES_MIN。 */
function footHeightMax(): number {
  const panel = footRef.value?.parentElement
  if (!panel) return ASSISTANT_FOOT_MAX
  const panelHeight = panel.getBoundingClientRect().height
  return Math.min(
    ASSISTANT_FOOT_MAX,
    Math.max(ASSISTANT_FOOT_MIN, panelHeight - ASSISTANT_FOOT_MESSAGES_MIN),
  )
}

function clampFootHeight(height: number): number {
  const min = footContentHeight()
  // 上下限反向时（面板太矮，内容本身就超过上限）以内容为准：宁可挤消息区，
  // 也不能把输入卡片裁掉 —— 那是用户唯一能打字的地方。
  // 末尾取整：高度会一路写进内联样式与 localStorage，留着 287.133px 这种小数
  // 只会让「拖完再打开」差出零点几像素，没有意义。
  return Math.round(Math.min(Math.max(min, height), Math.max(min, footHeightMax())))
}

/** 只写内存的赋值：拖拽过程走这条，避免每一帧都落 localStorage。 */
function applyFootHeight(height: number): void {
  footHeight.value = height
}

function persistFootHeight(height = footHeight.value): void {
  try {
    localStorage.setItem(ASSISTANT_FOOT_HEIGHT_KEY, String(Math.round(height)))
  } catch {
    /* ignore */
  }
}

function readFootHeight(): number {
  try {
    const raw = localStorage.getItem(ASSISTANT_FOOT_HEIGHT_KEY)
    const parsed = raw ? Number.parseFloat(raw) : Number.NaN
    if (Number.isFinite(parsed)) {
      return Math.min(Math.max(ASSISTANT_FOOT_MIN, parsed), ASSISTANT_FOOT_MAX)
    }
  } catch {
    /* ignore */
  }
  return ASSISTANT_FOOT_DEFAULT
}

/**
 * 恢复上次拖出来的高度。
 *
 * 刻意延后一帧（见 onMounted）：夹取要量 DOM，而挂载当帧底栏还停在初值上、
 * 面板高度也还没定下来，此刻量出来的是错的。
 */
function restoreFootHeight(): void {
  footHeight.value = clampFootHeight(readFootHeight())
}

/**
 * 拖拽底栏上沿：向上拖 = 底栏变高（消息区变小）。
 *
 * 与 `.doc-resizer` / `.composer-resizer` 同一套手势：拖动期给 body 打上
 * `row-resize` 光标并禁掉文本选中，否则指针划出横线后会变成选中文字。
 * 松手才落 localStorage —— 拖动期每帧写一遍没有任何意义。
 */
function startFootResize(event: MouseEvent): void {
  if (event.button !== 0) return
  event.preventDefault()
  stopFootResize?.()

  const startY = event.clientY
  /**
   * 从**当前实际高度**起算，而不是 `footHeight`：内容把底栏撑得比 min-height 高时
   * （有附件、快捷指令换了行）两者不相等，按后者起算会让横线在按下瞬间跳一下。
   */
  const startHeight = footRef.value?.getBoundingClientRect().height ?? footHeight.value

  function onMove(moveEvent: MouseEvent) {
    applyFootHeight(clampFootHeight(startHeight + (startY - moveEvent.clientY)))
  }

  function cleanup() {
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', cleanup)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    stopFootResize = null
    persistFootHeight()
  }

  stopFootResize = cleanup
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', cleanup)
  document.body.style.cursor = 'row-resize'
  document.body.style.userSelect = 'none'
}

/** 面板尺寸变化（窗口缩放）→ 重新夹取当前高度，避免把消息区挤没。 */
function onViewportResize(): void {
  applyFootHeight(clampFootHeight(footHeight.value))
}

let unsubscribeProgress: (() => void) | null = null

/* ------------------------------------------------------------ 附件（粘贴 / 选择） */

/**
 * 待发送附件。
 *
 * 与 Ai-agent 的 Composer 用同一套数据结构与读取工具（@/utils/attachments），
 * 因此粘贴截图 / 选择本地文件的行为、上限判断、图片压缩策略都保持一致；
 * 发送时随消息一起持久化，并在下发给模型时区分「图片走多模态、文本内联」。
 */
const pendingAttachments = ref<PendingAttachment[]>([])
const fileInputRef = ref<HTMLInputElement | null>(null)
const attachmentDragActive = ref(false)
let attachmentDragDepth = 0

const { open: openImagePreview } = useImagePreview()

/** 图片预览源：优先用本地 blob，避免每帧都拼接大段 base64。 */
function attachmentPreviewSrc(item: PendingAttachment) {
  if (item.previewUrl) return item.previewUrl
  if (item.kind === 'image') return `data:${item.mimeType};base64,${item.data}`
  return ''
}

function attachmentType(item: PendingAttachment) {
  return attachmentFileType(item.name)
}

function isImageAttachment(item: MessageAttachment | PendingAttachment) {
  return item.kind === 'image' && isPersistedImageAttachment(item)
}

async function addAttachmentFiles(files: File[] | FileList) {
  if (!files.length) return
  try {
    const picked = await readFilesAsAttachments(files, pendingAttachments.value.length)
    if (!picked.length) return
    pendingAttachments.value = [...pendingAttachments.value, ...picked]
  } catch (error) {
    showToast(messageFromError(error), 'error')
  }
}

function triggerFilePick() {
  if (!hasDocument.value) return
  fileInputRef.value?.click()
}

async function onFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const files = input.files
  input.value = ''
  if (!files?.length) return
  await addAttachmentFiles(files)
}

/**
 * 粘贴：只把剪贴板里的「文件」（截图、复制的文件）转成附件，
 * 纯文本仍由 textarea 原生插入，避免破坏正常的复制粘贴体验。
 */
async function onPaste(event: ClipboardEvent) {
  const clipboardData = event.clipboardData
  if (!clipboardData || sending.value || !hasDocument.value) return
  const files = extractClipboardFiles(clipboardData)
  if (!files.length) return
  event.preventDefault()
  await addAttachmentFiles(files)
}

function removeAttachment(id: string) {
  const index = pendingAttachments.value.findIndex((item) => item.id === id)
  if (index === -1) return
  const [removed] = pendingAttachments.value.splice(index, 1)
  pendingAttachments.value = [...pendingAttachments.value]
  if (removed?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(removed.previewUrl)
}

function clearAttachments() {
  revokeAttachmentPreviews(pendingAttachments.value)
  pendingAttachments.value = []
}

function openAttachmentImage(item: PendingAttachment) {
  if (!isImageAttachment(item)) return
  openImagePreview(imageItemFromAttachment(item))
}

/** 文件附件：交给系统默认程序打开（文档窗口没有项目文件解析面板）。 */
async function openAttachmentFile(item: PendingAttachment) {
  if (!item.filePath) {
    showToast(t('document.assistantAttachmentNoPath'), 'info')
    if (isImageAttachment(item)) openAttachmentImage(item)
    return
  }
  await bridge.app.openWithDefaultApp({ filePath: item.filePath }).catch((error) => {
    showToast(t('document.assistantAttachmentOpenFailed', { message: messageFromError(error) }), 'error')
  })
}

/** 拖拽：把文件直接拖进助手面板也能加为附件。 */
function onDragEnter(event: DragEvent) {
  if (!hasDocument.value || sending.value) return
  if (!event.dataTransfer?.types.includes('Files')) return
  attachmentDragDepth += 1
  attachmentDragActive.value = true
}

function onDragOver(event: DragEvent) {
  if (!attachmentDragActive.value) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}

function onDragLeave() {
  if (!attachmentDragActive.value) return
  attachmentDragDepth = Math.max(0, attachmentDragDepth - 1)
  if (!attachmentDragDepth) attachmentDragActive.value = false
}

async function onDrop(event: DragEvent) {
  if (!attachmentDragActive.value) return
  event.preventDefault()
  attachmentDragDepth = 0
  attachmentDragActive.value = false
  const files = Array.from(event.dataTransfer?.files ?? [])
  await addAttachmentFiles(files)
}

/* ------------------------------------------------- 引用 agent 会话（输入框 `/`） */

/**
 * 输入框里敲 `/` 弹出的命令面板。
 *
 * 三级结构，对齐 Ai-agent 的 slash 命令：先选「要引入什么」（目前只有
 * 「agent 会话」一条），再选项目，最后选项目里的会话。选中后不写进正文，
 * 而是变成一个可移除的「标签」挂在输入框上方，发送时连同提示词一起交给模型
 * （见 send 里的 `references`）。
 *
 * 为什么第一级只有一个条目还要留一层：`/` 面板本来就该是「命令列表」，
 * 以后要加「引用文档」「引用工作流」时直接在 root 里加一行即可，
 * 不必再改一次层级与键盘交互。
 */
type SessionPickerView = 'root' | 'project' | 'session'

const sessionMenuOpen = ref(false)
const sessionMenuView = ref<SessionPickerView>('root')
const sessionMenuSearch = ref('')
const sessionMenuActiveIndex = ref(0)
const sessionMenuLoading = ref(false)
const sessionMenuError = ref('')
/** 输入框里触发菜单的那段文本（`/`），选中后要原样清掉 */
const sessionMenuTrigger = ref('')
const sessionProjects = ref<WorkspaceProject[]>([])
const sessionProject = ref<WorkspaceProject | null>(null)
const sessionMetas = ref<AgentSessionMeta[]>([])

/**
 * 菜单的最大高度（内联）。
 *
 * 菜单向上弹，可用空间是「卡片上沿到面板顶部」——底栏被拖到很低时这段空间很窄，
 * 固定 19rem 会把菜单顶出面板被裁掉。这里按实际可用高度夹取，并留 8px 余量。
 */
const sessionMenuMaxHeight = ref('')
let sessionMenuResizeObserver: ResizeObserver | null = null

/**
 * 已引用的会话标签。
 *
 * 与附件分开存：附件走多模态 / 内联内容那条路，引用会话走的是
 * 「标题行 + 纯文本记录」的提示词段落，两者的截断与省略策略也不同
 * （见 electron/documents/chat.ts 的 describeSessionReferences）。
 */
const sessionReferences = ref<DocumentSessionReference[]>([])
const sessionRefPending = ref(false)

/** 菜单里的搜索框：菜单一打开就把焦点交给它，用户继续敲的字用来过滤列表 */
const sessionSearchInputRef = ref<HTMLInputElement | null>(null)

/**
 * slash 面板第一级的命令项。
 *
 * 目前只有「agent 会话」一条，但结构按「命令列表」写：加「引用文档」
 * 「引用工作流」时只需要在这里 push 一行，模板与键盘逻辑都不用动。
 */
const sessionRootItems = computed(() => [
  {
    key: 'session',
    title: t('document.sessionReferenceTitle'),
    desc: t('document.sessionReferenceRootDesc'),
  },
])

/**
 * 第一级里过滤命令项（只有一条，但保留过滤逻辑，与 Ai-agent 一致）。
 */
const filteredSessionRootItems = computed(() => {
  const query = sessionMenuSearch.value.trim().toLowerCase()
  if (!query) return sessionRootItems.value
  return sessionRootItems.value.filter((item) => (
    item.title.toLowerCase().includes(query) || item.desc.toLowerCase().includes(query)
  ))
})

/** 菜单里当前可键盘选中的条目（根命令 / 项目 / 会话三种视图各自一套） */
const sessionMenuItems = computed(() => {
  if (sessionMenuView.value === 'root') return filteredSessionRootItems.value
  if (sessionMenuView.value === 'project') return filteredSessionProjects.value
  return filteredSessionMetas.value
})

const filteredSessionProjects = computed(() => {
  const query = sessionMenuSearch.value.trim().toLowerCase()
  if (!query) return sessionProjects.value
  return sessionProjects.value.filter((project) => (
    project.name.toLowerCase().includes(query)
    || project.rootPath.toLowerCase().includes(query)
  ))
})

const filteredSessionMetas = computed(() => {
  const query = sessionMenuSearch.value.trim().toLowerCase()
  if (!query) return sessionMetas.value
  return sessionMetas.value.filter((meta) => (
    sessionTitleOf(meta).toLowerCase().includes(query)
    || (meta.description ?? '').toLowerCase().includes(query)
  ))
})

/** 会话标题存的是 i18n key（默认标题）时翻译成当前语言 */
function sessionTitleOf(meta: AgentSessionMeta) {
  return translateSessionTitle(i18n, meta.title) || meta.id
}

function formatSessionTime(iso?: string) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(i18n.locale.value === 'en' ? 'en-US' : 'zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

/**
 * 按「卡片上沿到面板顶部」的可用空间夹取菜单高度。
 *
 * 用 `getBoundingClientRect` 而不是读 offsetTop 链：菜单的定位上下文是输入卡片
 * （`.doc-composer` 有 `position: relative`），而可用空间要算到整个面板（`.doc-assistant`）
 * 的上沿，跨了几层盒模型，直接拿两者的 viewport 坐标相减最不容易算错。
 */
function syncSessionMenuHeight() {
  const panel = panelRef.value
  const composer = composerCardRef.value
  if (!panel || !composer) return
  const available = composer.getBoundingClientRect().top - panel.getBoundingClientRect().top - 8
  sessionMenuMaxHeight.value = `${Math.max(96, Math.round(available))}px`
}

function bindSessionMenuResize() {
  if (sessionMenuResizeObserver || typeof ResizeObserver === 'undefined') return
  const panel = panelRef.value
  if (!panel) return
  // 底栏可拖拽、窗口可缩放：菜单开着时尺寸一变就要重新夹取，否则会顶出面板。
  sessionMenuResizeObserver = new ResizeObserver(() => syncSessionMenuHeight())
  sessionMenuResizeObserver.observe(panel)
}

function unbindSessionMenuResize() {
  sessionMenuResizeObserver?.disconnect()
  sessionMenuResizeObserver = null
}

function openSessionMenu() {
  if (!hasDocument.value || sending.value) return
  sessionMenuOpen.value = true
  sessionMenuView.value = 'root'
  sessionMenuSearch.value = ''
  sessionMenuActiveIndex.value = 0
  sessionMenuError.value = ''
  // 项目列表在第一级就预拉：从 `/` 到「看到自己项目的会话」只差两次点击，
  // 让第二级等一次 IPC 会显得卡。
  void loadSessionProjects()
  // 菜单一打开就把焦点交给搜索框：用户接着敲的字就是过滤词，
  // 而不是在 textarea 里继续写 `/xxx`（那会被 watch 当成「离开斜杠触发」而关掉菜单）。
  void nextTick(() => {
    sessionSearchInputRef.value?.focus()
    syncSessionMenuHeight()
    bindSessionMenuResize()
  })
}

function closeSessionMenu(resetTrigger = true) {
  sessionMenuOpen.value = false
  sessionMenuView.value = 'root'
  sessionMenuSearch.value = ''
  sessionMenuActiveIndex.value = 0
  sessionMenuError.value = ''
  sessionProject.value = null
  sessionMetas.value = []
  sessionMenuMaxHeight.value = ''
  unbindSessionMenuResize()
  if (resetTrigger) clearSessionMenuTrigger()
  /*
   * 焦点归还输入框。
   *
   * 菜单打开时焦点在里面的搜索框上（见 openSessionMenu），菜单一关这个节点就
   * 被卸载了 —— 不显式还焦点，用户按完 Esc 会「打字没反应」，得再点一下输入框。
   * 只在焦点确实还留在菜单里时才抢回来：点外部关闭的场景，焦点该跟着用户点的地方走。
   */
  if (document.activeElement instanceof HTMLElement
    && document.activeElement.closest('.doc-session-menu')) {
    void nextTick(() => composerInputRef.value?.focus())
  }
}

/**
 * 拉项目列表。
 *
 * 只在第一次真正需要时拉：办公助手是常驻面板，打开就请求一次项目库
 * 对「只是想改个错别字」的用法是白费一次 IPC。拉过一次后缓存在内存里，
 * 关掉菜单再打开不会重复请求。
 */
async function loadSessionProjects() {
  if (sessionProjects.value.length) return
  sessionMenuLoading.value = true
  sessionMenuError.value = ''
  try {
    const workspace = await bridge.agent.getWorkspace()
    sessionProjects.value = workspace?.projects ?? []
  } catch (error) {
    sessionMenuError.value = messageFromError(error)
  } finally {
    sessionMenuLoading.value = false
  }
}

async function enterSessionProject(project: WorkspaceProject) {
  sessionProject.value = project
  sessionMenuView.value = 'session'
  sessionMenuSearch.value = ''
  sessionMenuActiveIndex.value = 0
  sessionMenuError.value = ''
  void nextTick(() => sessionSearchInputRef.value?.focus())
  // 项目列表在 root 阶段已经拉过了，这里只需要等会话列表。
  sessionMenuLoading.value = true
  try {
    const list = await bridge.agent.listSessions(project.id)
    // 没有消息的空会话引用进来毫无意义，还会把「选择」变成一次空操作。
    sessionMetas.value = (list ?? []).filter((meta) => meta.messageCount > 0)
  } catch (error) {
    sessionMenuError.value = messageFromError(error)
  } finally {
    sessionMenuLoading.value = false
  }
}

/** 从根命令进入项目列表（清空上一级的过滤词，避免列表一进来就是空的） */
function openSessionProjectView() {
  sessionMenuView.value = 'project'
  sessionMenuSearch.value = ''
  sessionMenuActiveIndex.value = 0
  sessionMenuError.value = ''
  void nextTick(() => sessionSearchInputRef.value?.focus())
}

/** 返回上一级：会话 → 项目 → 根命令 */
function backToSessionProjects() {
  sessionMenuSearch.value = ''
  sessionMenuActiveIndex.value = 0
  sessionMenuError.value = ''
  if (sessionMenuView.value === 'session') {
    sessionMenuView.value = 'project'
    sessionMetas.value = []
    sessionProject.value = null
    return
  }
  sessionMenuView.value = 'root'
}

/** 清掉输入框里触发菜单的 `/`（只清它自己，用户已经写的正文不动） */
function clearSessionMenuTrigger() {
  const trigger = sessionMenuTrigger.value
  if (!trigger) return
  if (draft.value.trim() === trigger) draft.value = ''
  sessionMenuTrigger.value = ''
}

/**
 * 选中一个会话：拉详情 → 压成纯文本快照 → 变成一个标签。
 *
 * 快照在这一步就做完（而不是发送时）：用户点选的是一份「当时的会话记录」，
 * 之后那个会话可能还在继续对话；先把这一刻的内容定下来，语义才稳定，
 * 标签上展示的消息条数也才对得上。
 */
async function applySessionReference(meta: AgentSessionMeta) {
  if (sessionRefPending.value || !sessionProject.value) return
  const exists = sessionReferences.value.some((item) => item.sessionId === meta.id)
  if (exists) {
    closeSessionMenu()
    clearSessionMenuTrigger()
    return
  }
  sessionRefPending.value = true
  sessionMenuError.value = ''
  const project = sessionProject.value
  try {
    const session = await bridge.agent.getSession(meta.id)
    if (!session) {
      sessionMenuError.value = t('document.sessionReferenceMissing')
      return
    }
    sessionReferences.value = [
      ...sessionReferences.value,
      buildSessionReference({
        session,
        meta,
        project,
        title: sessionTitleOf(meta),
      }),
    ]
    closeSessionMenu()
    clearSessionMenuTrigger()
    void nextTick(() => composerInputRef.value?.focus())
  } catch (error) {
    sessionMenuError.value = messageFromError(error)
  } finally {
    sessionRefPending.value = false
  }
}

function removeSessionReference(sessionId: string) {
  sessionReferences.value = sessionReferences.value.filter((item) => item.sessionId !== sessionId)
}

/** 键盘：上下移动 / 回车选中 / Esc 逐级返回或关闭 */
function handleSessionMenuKeydown(event: KeyboardEvent) {
  if (!sessionMenuOpen.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    if (sessionMenuView.value === 'root') closeSessionMenu()
    else backToSessionProjects()
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const total = sessionMenuItems.value.length
    if (!total) return
    const delta = event.key === 'ArrowDown' ? 1 : -1
    sessionMenuActiveIndex.value = (sessionMenuActiveIndex.value + delta + total) % total
    return
  }
  if (event.key !== 'Enter') return
  event.preventDefault()
  const entry = sessionMenuItems.value[sessionMenuActiveIndex.value]
  if (!entry) return
  if (sessionMenuView.value === 'root') {
    openSessionProjectView()
    return
  }
  if (sessionMenuView.value === 'project') {
    void enterSessionProject(entry as WorkspaceProject)
  } else {
    void applySessionReference(entry as AgentSessionMeta)
  }
}

/* ------------------------------------------------------------------ 搜索 */

/**
 * 助手区检索（⌘/Ctrl+F）。
 *
 * 与正文不同，这里的消息是 `v-html` 渲染的完整 DOM，没有虚拟滚动，
 * 所以直接用 Range 收集命中 + CSS Custom Highlight 上色即可，
 * 不需要（也不该）改动 DOM 结构 —— 那样会和 Vue 的更新互相踩。
 */
const searchOpen = ref(false)
const searchQuery = ref('')
const searchCaseSensitive = ref(false)
const searchActiveIndex = ref(-1)
const searchCount = ref(0)
const searchBarRef = ref<InstanceType<typeof TextSearchBar> | null>(null)

let searchHits: TextMatch[] = []

/** 高亮注册名：集中定义在 text-search，与样式表的 `::highlight()` 选择器同名。 */
const ASSISTANT_HIGHLIGHT_NAME = ASSISTANT_SEARCH_HIGHLIGHT_NAME

function paintSearchHighlights() {
  applyTextHighlights(ASSISTANT_HIGHLIGHT_NAME, searchHits, searchActiveIndex.value)
}

/** 重新收集命中并把游标拉回第一个。 */
function resetSearchCursor() {
  searchHits = collectTextMatches(scrollRef.value, searchQuery.value.trim(), {
    caseSensitive: searchCaseSensitive.value,
  })
  searchCount.value = searchHits.length
  searchActiveIndex.value = searchCount.value ? 0 : -1
  paintSearchHighlights()
}

/** 上下跳转：游标循环移动，并把当前命中滚到视口中间。 */
function stepSearch(delta: number) {
  if (!searchCount.value) return
  searchActiveIndex.value = (searchActiveIndex.value + delta + searchCount.value) % searchCount.value
  paintSearchHighlights()
  void nextTick(() => scrollToActiveHit())
}

function scrollToActiveHit() {
  const container = scrollRef.value
  const match = searchHits[searchActiveIndex.value]
  if (!container || !match) return
  const rect = match.range.getBoundingClientRect()
  const containerRect = container.getBoundingClientRect()
  const target =
    rect.top - containerRect.top + container.scrollTop - container.clientHeight / 2 + rect.height / 2
  container.scrollTo({ top: Math.max(target, 0), behavior: 'smooth' })
}

function openSearch() {
  const selection = window.getSelection()
  const selected = selection?.toString().trim() ?? ''
  const container = scrollRef.value
  const inPane =
    Boolean(selected) &&
    Boolean(container) &&
    Array.from({ length: selection?.rangeCount ?? 0 }, (_, index) =>
      selection!.getRangeAt(index),
    ).some((range) => container!.contains(range.commonAncestorContainer))
  if (inPane && selected.length <= 100) searchQuery.value = selected

  searchOpen.value = true
  void nextTick(() => {
    searchBarRef.value?.focus()
    resetSearchCursor()
    // 打开即定位到最近的命中，避免「有结果却看不到」。
    void nextTick(() => scrollToActiveHit())
  })
}

function closeSearch() {
  searchOpen.value = false
  searchQuery.value = ''
  searchCount.value = 0
  searchActiveIndex.value = -1
  searchHits = []
  clearTextHighlights(ASSISTANT_HIGHLIGHT_NAME)
}

function focusSearchInput() {
  searchBarRef.value?.focus()
}

/** 搜索是否已展开（父级据此在「再按一次 ⌘F」时只聚焦、不重开）。 */
function isSearchOpen(): boolean {
  return searchOpen.value
}

/**
 * 消息内容变化（发送 / 流式输出 / 切换会话）后重新收集命中。
 *
 * 只更新命中集合，不重新滚动 —— 流式输出时每一帧都跳一次会让面板抖得没法读。
 */
function refreshSearchHits() {
  if (!searchOpen.value) return
  searchHits = collectTextMatches(scrollRef.value, searchQuery.value.trim(), {
    caseSensitive: searchCaseSensitive.value,
  })
  searchCount.value = searchHits.length
  searchActiveIndex.value = searchCount.value
    ? Math.min(Math.max(searchActiveIndex.value, 0), searchCount.value - 1)
    : -1
  paintSearchHighlights()
}

const activeModelName = computed(() => {
  const found = models.value.find((item) => item.id === modelId.value) ?? models.value.find((item) => item.active)
  return found?.name ?? t('document.assistantNoModel')
})

const hasDocument = computed(() => Boolean(props.document?.id))

/* --------------------------------------------------------------- 会话加载 */

async function loadMessages(documentId: string) {
  if (!documentId) {
    messages.value = []
    return
  }
  messages.value = await bridge.document.listChatMessages(documentId).catch(() => [])
  await scrollToBottom()
}

watch(() => props.document?.id, (id) => {
  // 换文档 = 换一个输入现场：上一条待发引用属于另一篇文档的提问，带过去只会误发。
  // （待发附件同理，见上面的 clearAttachments 调用点。）
  if (sessionReferences.value.length) sessionReferences.value = []
  closeSessionMenu()
  void loadMessages(id ?? '')
}, { immediate: true })

async function loadModels() {
  models.value = await bridge.document.listChatModels().catch(() => [])
  const active = models.value.find((item) => item.active)
  if (!modelId.value && active) modelId.value = active.id
}

/* --------------------------------------------------------------- 流式进度 */

function subscribeProgress() {
  unsubscribeProgress = bridge.document.onChatProgress((event) => {
    if (event.runId !== runId.value) return
    // 已经点过「停止」：主进程可能还有在途增量，v-if="sending" 的流式块虽然已经移除，
    // 但 streamingText 一旦继续增长，落库/搜索仍会看到它；这里直接丢弃，
    // 保证画面与数据都定格在用户按下停止的那一刻。
    if (stopping.value) return
    if (event.kind === 'reasoning_delta' && event.delta) {
      streamingReasoning.value += event.delta
      return
    }
    if (event.kind === 'text_delta' && event.delta) {
      streamingText.value += event.delta
      void scrollToBottomUnlessSearching()
    }
  })
}

async function scrollToBottom() {
  await nextTick()
  const el = scrollRef.value
  if (el) el.scrollTop = el.scrollHeight
}

/**
 * 搜索打开时不再自动滚到底。
 *
 * 「发完消息跳到最新」与「搜索时停在命中处」是互斥诉求：搜索期间跟随到底，
 * 会把用户刚定位到的命中顶走。因此这里让搜索优先。
 */
async function scrollToBottomUnlessSearching() {
  if (searchOpen.value) return
  await scrollToBottom()
}

/* ------------------------------------------------------------------ 发送 */

/**
 * 把一次「已应用」更新并入消息状态。
 *
 * 规则与主进程同源（`@shared/documents/apply-state`）—— 渲染层先用它乐观更新，
 * 主进程随后用它落库，两边给出不同结果就会出现「点完按钮消失、重开又长出来」
 * 这种自相矛盾的状态。
 */
function withApplyUpdate(
  message: DocumentChatMessageRecord,
  update: DocumentChatApplyUpdate,
): DocumentChatMessageRecord {
  return { ...message, apply: mergeDocumentApplyState(message.apply, update) }
}

/**
 * 渲染助手消息：把 ```markdown 代码块替换成「可应用的卡片」。
 *
 * 分块规则（围栏状态机）集中放在 `@/utils/assistant-markdown`：
 * 模型给出的文档正文里常自带 ```js 等内层代码块，用非贪婪正则会从中截断，
 * 残留部分再被 marked 解析成乱样式 —— 详见该文件的说明。
 *
 * 这里额外给每个文档块补上两样模板需要的信息：
 *  - `docIndex`：块序号（0 起，只数文档块），「确定」时要连同消息 id 一起回传；
 *  - `applied`：这个块是否已经写回正文 —— 有值即收起该块的「确定」。
 *
 * 注意 `applied` **只表示按钮状态**，不再表示「改了什么」：改动明细挂在产出消息上
 * （见 `changesFor`），因为明细要展示在刚刚改了正文的那条回复后面。
 */
function assistantSegmentsFor(message: DocumentChatMessageRecord) {
  let blockIndex = -1
  return splitAssistantMessage(message.content).map((segment) => {
    if (segment.kind !== 'doc') return { ...segment, docIndex: -1, applied: false }
    blockIndex += 1
    return {
      ...segment,
      docIndex: blockIndex,
      applied: isBlockApplied(message.apply, blockIndex),
    }
  })
}

/**
 * 这条消息要展示的「改动明细」。
 *
 * 取的是**产出消息**上的那份（`kind: 'result'`）：它才是把内容写回正文的那一篇，
 * 明细跟在它后面，会话读下来就是「这是什么 → 改了哪几处」的顺序。
 * 挂在用户点「确定」的那条改写结果消息上则是反的 —— 上一条写着「已应用 + 改动列表」，
 * 真正落笔的最新回复反而没有任何说明。
 *
 * 老数据兼容：升级前明细记在改写结果消息的**块**上，这里把它取出来，
 * 直接挂在同一条消息（`kind: 'source'`）末尾，老会话的改动列表不会消失。
 * 那条路径要按分块结果才知道有哪些块，所以先判 `kind` 再分块 —— 新数据（占绝大多数）
 * 一次分块都不做。
 */
function changesFor(message: DocumentChatMessageRecord): DocumentChangeSummary | undefined {
  const state = message.apply
  if (!state) return undefined
  const own = changeSummaryForMessage(state)
  if (own) return own
  if (state.kind !== 'source') return undefined
  for (const segment of assistantSegmentsFor(message)) {
    if (segment.kind !== 'doc') continue
    const legacy = legacyBlockSummary(state, segment.docIndex)
    if (legacy) return legacy
  }
  return undefined
}

function renderText(content: string) {
  return renderMarkdown(content)
}

/**
 * 流式中的临时消息：**与已落库消息走同一套分块**。
 *
 * 之前这里直接把 `streamingText` 丢给 marked：模型刚吐出 ```markdown 时，
 * 外层文档块还没闭合，marked 只能把「整个文档块」当成一个 language-markdown
 * 的代码块渲染 —— 于是生成过程中看到的是一大坨等宽深底代码、格式全丢；
 * 等收尾围栏到达，内容才「啪」地跳成正常排版。
 *
 * 现在按同一套围栏状态机分块：已经吐完的部分立刻呈现为文档卡片，
 * 正在写的那一段作为普通回答渲染，生成过程中就能看到真实排版。
 * 未闭合的围栏按 CommonMark 处理（延伸到文末），不会因此抖成代码块。
 */
function streamingSegments() {
  if (!streamingText.value) return []
  return splitAssistantMessage(streamingText.value)
}

/**
 * 助手消息里的外链：单击交系统默认浏览器打开。
 *
 * 消息正文是 `v-html` 渲染的 Markdown，模型输出的链接很常见；
 * 不拦的话点击会把应用窗口导航走。
 */
const { onLinkPointerDown, onLinkClick } = createExternalLinkHandlers()

/**
 * 一次发送的可选项。
 *
 * 目前只有「确定修改」这一条旁路：它复用同一套流式链路，但不读输入框草稿、
 * 不吞待发附件，并在结束时把模型给出的整篇文档直接写回正文。
 */
type SendOptions = {
  /** 覆盖本次下发的用户指令（不读、不清空输入框） */
  prompt?: string
  /** 覆盖写入会话记录的用户消息文案；缺省记录 prompt 原文 */
  recordContent?: string
  /** 本轮结束后，把模型返回的整篇文档直接应用到正文（「确定」触发的自行修改轮） */
  applyResult?: boolean
  /**
   * 「确定」按钮所在的消息 id。
   *
   * 本轮跑完只把这条消息标记为「已应用」（收起对应文档块的按钮）——
   * 它是用户点「确定」的那条改写结果消息。
   *
   * 改动明细**不**挂在这里：明细要跟着刚刚改了正文的那条回复走
   * （见 `changesFor` 与 send 里的 `result` 更新），挂在这里就会出现
   * 「上一条写着改动列表、真正落笔的最新回复反而没说明」的倒序。
   */
  applySourceMessageId?: string
  /** 点「确定」的那个文档块在该消息里的序号（0 起），用于只收起这一个块的按钮 */
  applyBlockIndex?: number
  /**
   * 「修复兼容」轮：本轮产出的完整文档要先过本地门禁，**合格才写回正文**。
   *
   * 与 `applyResult` 的区别：那条通路（用户点「确定」）信任模型的结果直接落笔；
   * 这一条是门禁不合格才进来的，验收条件必须是「改完真的合格」，所以要多一道复核。
   */
  verifyCompat?: boolean
}

async function send(options: SendOptions = {}) {
  const overridePrompt = options.prompt?.trim() ?? ''
  /** 确认修改轮：草稿与待发附件都不属于这一轮，必须原样保留。 */
  const isOverrideRun = Boolean(overridePrompt)
  const prompt = isOverrideRun ? overridePrompt : draft.value.trim()
  const doc = props.document
  if (!doc || sending.value) return
  /**
   * 本轮正在收尾（用户刚点过停止、`runChat` 的 promise 还没落定）：拒绝开新一轮。
   *
   * 若放行，新一轮会把 `sending/streamingText/runId` 全部重置，
   * 而上一轮的 finally 随后也会跑，把这些状态再清一次 —— 新一轮的流式输出
   * 会被上一轮的 finally 抹掉（表现是「发出去没反应」），反过来上一轮的 result
   * 也可能被误写进新一轮的消息里。
   */
  if (stopping.value) return
  // 允许「只发附件不写文字」：与 Ai-agent 一致，附件本身也是提问内容。
  const attachments = isOverrideRun ? [] : toMessageAttachments(pendingAttachments.value)
  /**
   * 本轮引用的 agent 会话。
   *
   * 同样是「本身就是提问内容」的一类：只挂了一个会话就直接回车，意图是
   * 「照这段记录给意见」，不该被当成空消息拦下来。
   * 拷成普通对象交给 IPC —— 数组元素读出来是 Vue proxy，结构化克隆会失败。
   */
  const references = isOverrideRun
    ? []
    : sessionReferences.value.map((item) => ({ ...item }))
  if (!prompt && !attachments.length && !references.length) return
  if (!models.value.length) {
    showToast(t('document.assistantNoModel'), 'error')
    return
  }

  /**
   * 本轮的输入现场，用于失败时还原。
   *
   * 发送后必须立刻清空输入区（这轮已乐观展示在消息列表里），但只要这一轮
   * 没成功，就必须把原文与附件放回去：用户的内容不能因为一次模型/网络错误
   * 就凭空消失 —— 否则输入框空、发送按钮按 `!draft.trim()` 判定为禁用，
   * 界面看起来就是「报错了，还再也发不出去」。
   *
   * 确认修改轮不参与还原：它的指令由代码生成，不属于用户的输入区。
   */
  const draftSnapshot = isOverrideRun ? '' : prompt
  // 快照里丢掉 `previewUrl`：那是指向 blob: 的临时地址，clearAttachments() 会 revoke 掉它，
  // 原样带回来图片会变破图。图片附件改用内联的 base64（attachmentPreviewSrc 会兜底到 data URI）。
  const attachmentSnapshot = isOverrideRun ? [] : pendingAttachments.value.map((item) => {
    const { previewUrl: _previewUrl, ...rest } = item
    return { ...rest }
  })
  // 引用会话同样要能还原：失败后重新挑一遍会话意味着重新翻项目、重新等列表。
  const referenceSnapshot = isOverrideRun ? [] : references.map((item) => ({ ...item }))
  let composerRestored = false
  /** 还原输入现场；仅补空位，不覆盖请求期间用户新敲的内容。 */
  const restoreComposerOnFailure = () => {
    if (isOverrideRun || composerRestored) return
    composerRestored = true
    if (!draft.value.trim()) draft.value = draftSnapshot
    if (!pendingAttachments.value.length && attachmentSnapshot.length) {
      pendingAttachments.value = attachmentSnapshot.map((item) => ({ ...item }))
    }
    if (!sessionReferences.value.length && referenceSnapshot.length) {
      sessionReferences.value = referenceSnapshot.map((item) => ({ ...item }))
    }
  }

  const userRecord = await bridge.document
    .appendChatMessage(doc.id, 'user', options.recordContent?.trim() || prompt, attachments, references)
    .catch(() => null)
  if (userRecord) {
    messages.value = [...messages.value, userRecord]
  } else {
    // 用户消息没落库：这一轮不该继续，也不能把用户刚写的内容吞掉。
    restoreComposerOnFailure()
    showToast(t('document.assistantFailed', { message: t('document.assistantSaveFailed') }), 'error', 8000)
    return
  }

  if (!isOverrideRun) {
    draft.value = ''
    // 附件已随用户消息落库，清掉待发送区（并释放 blob 预览）。
    clearAttachments()
    // 引用跟随用户消息一起进了会话记录，输入区不该再挂着它。
    sessionReferences.value = []
  }

  // 历史里带上附件：图片需要作为多模态内容喂给模型，文本附件要内联内容。
  //
  // 附件必须重新拷成普通对象：`messages` 是 ref，数组元素读出来是 Vue proxy，
  // 直接进 `ipcRenderer.invoke` 会让结构化克隆失败并抛 “An object could not be cloned.”
  // —— 历史里必然带附件（第一轮之后），所以这个坑只在多轮对话时才暴露。
  const history = messages.value.slice(0, -1).map((item) => ({
    role: item.role,
    content: item.content,
    ...(item.attachments?.length ? { attachments: toMessageAttachments(item.attachments) } : {}),
    // 引用的会话同样要传给主进程：主进程按「本轮带全文、历史只留标题行」处理
    // （见 describeSessionReferences），这里的 references 也是 proxy，必须拷平。
    ...(item.references?.length
      ? { references: item.references.map((reference) => ({ ...reference })) }
      : {}),
  }))

  sending.value = true
  stopping.value = false
  streamingText.value = ''
  streamingReasoning.value = ''
  reasoningOpen.value = false
  runId.value = `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  emit('busy-changed', true)
  await scrollToBottom()

  try {
    const result = await bridge.document.runChat({
      runId: runId.value,
      documentId: doc.id,
      documentTitle: doc.title,
      documentContent: doc.content,
      mode: props.mode,
      history,
      prompt,
      ...(attachments.length ? { attachments } : {}),
      ...(references.length ? { references } : {}),
      modelId: modelId.value || undefined,
    })

    // 用户已点「停止」时，这里拿到的 streamingText 就是按下停止那一刻冻结的部分：
    // 与既有语义一致 —— 已经生成的内容照样落库展示（内容不丢），
    // 只是不再继续追加后续增量（见 subscribeProgress 的 stopping 判断）。
    const finalText = (result.content || streamingText.value).trim()
    if (finalText) {
      /**
       * 确认修改轮：先算出「这次改了什么」与「改写前后的两份正文」，再落库 / 写回正文。
       *
       * 基准取 `props.document?.content`（当前正文，先拷成 `contentBefore` 再判断——
       * `applyModelResult` 之后 `props.document.content` 会被换成新内容，那时两份就一样了）；
       * 目标取本轮要写回的那份完整文档。
       *
       * `contentBefore` 还会随消息一起落库：改动面板底栏上的「撤销」靠它还原正文
       * （见 `revertChange`）—— 撤销发生的时间点可能离这次改写很久，
       * 那时手上的 `props.document.content` 已经是改后的内容，无从反推。
       */
      const contentBefore = props.document?.content ?? ''
      const applyMarkdown = options.applyResult ? extractAppliedMarkdown(finalText) : ''
      const appliedMarkdown = options.applyResult ? (applyMarkdown || finalText) : ''
      const changeSourceId = options.applySourceMessageId ?? ''
      const summary = options.applyResult && changeSourceId
        ? buildDocumentChangeSummary(contentBefore, appliedMarkdown)
        : undefined
      /**
       * 真的改了正文才记正文快照：模型白跑一轮（`summary` 两栏都是 0）时前后两份内容一样，
       * 没有可还原的目标，存下来只会让界面上多出一枚点了也没意义的「撤销」。
       */
      const appliedChanged = Boolean(summary && (summary.added || summary.removed))
      const record = await bridge.document
        .appendChatMessage(doc.id, 'assistant', finalText)
        .catch(() => null)
      if (record) messages.value = [...messages.value, record]
      // 确认修改轮：模型这一轮产出的就是「改好后的完整文档」，直接写回正文。
      // 落库之后再应用，保证会话里能看到「用了哪一版改写、模型最终改成了什么」。
      if (options.applyResult) applyModelResult(appliedMarkdown)
      /**
       * 修复兼容轮：模型自述「修好了」不算数 —— 用**同一个门禁**复核一遍，
       * 合格才写回正文（见 `acceptanceForRepair` 的说明）。
       *
       * 落库在前、写回在后，与确认修改轮同序：会话里能看到这一版的修复结果，
       * 即使用户对结果不满意，也知道模型改成了什么样。
       */
      if (options.verifyCompat) {
        const resultMarkdown = extractRepairMarkdown(finalText)
        const outcome = acceptanceForRepair(doc.content, resultMarkdown)
        if (outcome.applied) applyModelResult(resultMarkdown)
        emit('compat-repair-done', outcome)
      }
      /**
       * 落库两条「应用状态」，两处「确定」按钮都会因此消失：
       *
       *  - 改写结果那条消息 → `source`（只记「哪个块已应用」）：收起该块的按钮；
       *  - 本轮产出那条消息 → `result` + **改动明细**：它的文档块就是刚写回正文的内容，
       *    再给个「确定」只会让用户白跑一轮模型；而「这次改了哪几处」也挂在它上面，
       *    因为它是刚刚真正改了正文的那条回复 —— 明细展示在它后面，顺序才对。
       *
       * 本地列表按**同一套合并规则**更新（不是整段覆盖）：同一条消息里可以先后
       * 应用多个文档块，整段覆盖会把先前那块「已应用」抹掉、按钮重新长出来。
       * 更新完再异步落库 —— 重开文档后依然不会再长出按钮，否则用户能对同一段
       * 改写反复点「确定」，每次都白跑一轮模型；改动明细同理，重开文档也要还在。
       */
      if (options.applyResult) {
        const updates: Array<{ messageId: string; update: DocumentChatApplyUpdate }> = []
        if (changeSourceId) {
          updates.push({
            messageId: changeSourceId,
            update: {
              kind: 'source',
              block: { blockIndex: options.applyBlockIndex ?? 0 },
            },
          })
        }
        // 明细与「改写前后两份正文」挂到本轮产出消息上：本轮没有产出消息（落库失败）
        // 就不落这些，不能把它们挂回改写结果消息 —— 那样界面又会回到「改动列表在上一条」。
        if (record) {
          updates.push({
            messageId: record.id,
            update: {
              kind: 'result',
              ...(summary ? { summary } : {}),
              // 快照只在真的改了正文时写：撤销要把正文还原成 `before`，
              // 而 `after` 是「点了撤销那一刻正文是否还是这一版」的比对基准
              // （见 `revertChange` 里的过期判断）。
              ...(appliedChanged ? { before: contentBefore, after: appliedMarkdown } : {}),
            },
          })
        }
        if (updates.length) {
          const byMessage = new Map(updates.map((item) => [item.messageId, item.update]))
          messages.value = messages.value.map((item) => {
            const update = byMessage.get(item.id)
            return update ? withApplyUpdate(item, update) : item
          })
          for (const { messageId, update } of updates) {
            void bridge.document.markChatMessageApplied(doc.id, messageId, update).catch(() => {})
          }
        }
      }
    } else if (result.error) {
      // 失败：把提问与附件还给用户，按钮随 `draft` 一起回到可点击，可直接重发。
      restoreComposerOnFailure()
      showToast(t('document.assistantFailed', { message: result.error }), 'error', 8000)
      if (options.verifyCompat) emit('compat-repair-done', { applied: false, failure: 'failed' })
    } else if (result.aborted) {
      // 主动停止不还原输入：这轮提问已经落库展示在会话里，内容并没有丢，
      // 再把它塞回输入框只会让用户重复发送同一条。保持「已停止」的语义即可。
      showToast(t('document.assistantAborted'), 'info')
      if (options.verifyCompat) emit('compat-repair-done', { applied: false, failure: 'aborted' })
    } else if (options.verifyCompat) {
      // 这一轮既没内容、也没报错、也没被中止（模型回了空串）：同样要复位按钮，
      // 否则提示条上的「修复兼容」会一直停在「修复中」。
      emit('compat-repair-done', { applied: false, failure: 'empty' })
    }
  } catch (error) {
    // IPC 本身失败（主进程异常 / 桥接不可用）：同样给出可见反馈，避免「点了发送没反应」。
    restoreComposerOnFailure()
    showToast(t('document.assistantFailed', { message: messageFromError(error) }), 'error', 8000)
    if (options.verifyCompat) emit('compat-repair-done', { applied: false, failure: 'failed' })
  } finally {
    sending.value = false
    stopping.value = false
    runId.value = ''
    streamingText.value = ''
    streamingReasoning.value = ''
    emit('busy-changed', false)
    await scrollToBottomUnlessSearching()
  }
}

/**
 * 「停止」：界面**当场**定格，同时叫停主进程。
 *
 * 用户报的「有时候不会立即停止」，根因是旧实现只下发 abort 请求：
 *  - 渲染层的 `sending` 一直保持 true，要等 `runChat` 的 promise 落定才复位，
 *    在这段往返里主进程仍在推 text_delta，画面看起来还在写；
 *  - `stop()` 自身不等 `sending` 就发请求，与「发送」之间没有任何互斥。
 *
 * 现在两件事同时做：
 *  1. `stopping = true` → 后续进度增量直接在 subscribeProgress 里丢弃，
 *     画面定格在按下停止的那一刻（已生成的部分仍会落库，内容不丢）；
 *  2. `sending = false` → 停止按钮立刻回到发送态，不再依赖 IPC 往返。
 *
 * `sending=false` 后到 promise 落定之间，`stopping` 仍为 true：
 * 它同时充当「本轮还在收尾」的闸门，send() 据此拒绝开新的一轮，
 * 避免两轮的 finally 互相清掉对方的流式状态。
 */
function stop() {
  if (!sending.value || stopping.value) return
  stopping.value = true
  sending.value = false
  emit('busy-changed', false)
  const id = runId.value
  // runId 已生成即按 id 中止；万一还没生成（仍在落库/建历史阶段），
  // 主进程侧有 abortRequestedRuns 账本兜底，注册 controller 时会立刻中止。
  if (id) void bridge.document.abortChat(id).catch(() => {})
}

function onKeydown(event: KeyboardEvent) {
  // 引用会话的菜单展开时，回车 / 上下 / Esc 都归菜单，别把半截 `/` 发出去。
  if (sessionMenuOpen.value) {
    handleSessionMenuKeydown(event)
    return
  }
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  void send()
}

/**
 * `/` 触发引用会话菜单。
 *
 * 与 Ai-agent 的 slash 命令同一套判定：**整段输入就是 `/`** 才弹菜单。
 * 不跟着「正文里任何位置出现 `/`」弹，是因为文档写作里 `/` 太常见
 * （日期、路径、分数），跟着弹会把正常输入打断。
 */
watch(draft, (value) => {
  if (!hasDocument.value) return
  const trimmed = value.trim()
  if (trimmed === '/') {
    if (!sessionMenuOpen.value) openSessionMenu()
    sessionMenuTrigger.value = '/'
    return
  }
  // 菜单展开后用户继续打字（或删掉 `/`）：关掉菜单，并把这段文本留给他继续写，
  // 不清输入框 —— 他可能是想写「/test 帮我改一下」这种正文。
  if (sessionMenuOpen.value) closeSessionMenu()
})

async function clearConversation() {
  const doc = props.document
  if (!doc) return
  if (!window.confirm(t('document.assistantClearConfirm'))) return
  await bridge.document.clearChatMessages(doc.id).catch(() => {})
  messages.value = []
}

/**
 * 「修复兼容」：把当前文档的语法问题交给模型修一轮，改完**由本地门禁复核**后再写回正文。
 *
 * 为什么不直接复用 `runPreset`：这一轮的验收条件比写作指令硬得多 ——
 * 「修完必须真的能在富文本与源码之间来回切」。让模型自述「已修好」没有意义
 * （它看不到门禁的往返结果），所以这里在写回前跑一次 `auditDocumentMarkdownFidelity`：
 * 仍不合格就不动正文，并把本地定位到的病灶回给用户，避免「越修越差还落了库」。
 *
 * 复核放在渲染层而不是主进程：门禁（TipTap 的 parse / serialize）本来就是渲染层的依赖，
 * 主进程里没有这套解析器；而「不合格就不写回」是个纯前端的取舍，不该为它加一条 IPC。
 *
 * `fidelity` 由父级传来（它已按落库正文算过一次）：父级才拿得到「用户点按钮那一刻的
 * 真源」，子级手上的 `props.document.content` 在面板刚挂载的那一帧可能还是空的。
 */
async function runCompatRepair(fidelity: DocumentRichFidelity) {
  const doc = props.document
  if (!doc) {
    emit('compat-repair-done', { applied: false, failure: 'no-document' })
    return
  }
  if (fidelity.eligible) {
    emit('compat-repair-done', { applied: false, failure: 'still-ineligible', reason: 'eligible' })
    return
  }
  if (sending.value || stopping.value) {
    showToast(t('document.writingPresetBusy'), 'info')
    emit('compat-repair-done', { applied: false, failure: 'busy' })
    return
  }
  if (!models.value.length) await loadModels()
  if (!models.value.length) {
    // 没有再往下走的意义：`send` 也会弹同一句提示，但那样按钮收不到结论 ——
    // 提示条上的「修复兼容」会一直停在「修复中」（见 DocumentPanel 的复位逻辑）。
    emit('compat-repair-done', { applied: false, failure: 'no-model' })
    return
  }
  await send({
    prompt: buildDocumentCompatRepairPrompt(doc.content, fidelity),
    // 会话里只记一句「修复 Markdown 兼容性」：完整指令带着病灶定位，
    // 贴进会话既长又会把用户真正的对话淹没（与「确认修改」同款处理）。
    recordContent: t('document.compatRepairRecord'),
    verifyCompat: true,
  })
  // 结论由 send 的 verifyCompat 分支发出（它的 finally 已经把 sending 复位）。
}

/** 修复轮的验收：先确认模型给的是**完整文档**，再确认它能过门禁。 */
function acceptanceForRepair(original: string, markdown: string): DocumentCompatRepairOutcome {
  const trimmed = markdown.trim()
  if (!trimmed) return { applied: false, failure: 'empty' }
  // 完整性先判：残片往往「更容易合格」，让它先过门禁就成了静默截断用户正文。
  if (!isDocumentCompatRepairComplete(original, trimmed)) {
    return { applied: false, failure: 'truncated' }
  }
  const fidelity = auditDocumentMarkdownFidelity(trimmed)
  if (!fidelity.eligible) {
    return {
      applied: false,
      failure: 'still-ineligible',
      reason: fidelity.reason,
      symptoms: collectDocumentCompatSymptoms(trimmed, fidelity),
    }
  }
  return { applied: true }
}

/**
 * 「是否确定修改？」→「确定」：把这段改写交给模型，由它自行完成对文档的修改。
 *
 * 为什么不再由客户端做字符串替换（旧版「应用到文档」）：
 * 模型给出的是**改写后的整篇文档**，客户端直接覆盖只能处理「整篇替换」这一种情况，
 * 遇到「只改几处」的诉求就会把用户在轮次之间的人工编辑一起抹掉；
 * 追加到末尾更是几乎没人用（用户反馈两个按钮都没用）。
 *
 * 现在改成把改写内容连同一句明确指令下发给模型，让它对着**当前正文**自行落笔：
 * 指令里要求先核对改动点，再输出完整的修改后文档，因此结果既可控又不会丢内容。
 * 这一轮复用同一套流式链路（send 的 override 分支），
 * 模型返回的整篇文档通过 applyResult 直接写回正文，不再出现第二个按钮。
 *
 * `messageId` 是这次改写结果所在的消息：跑完之后它被标记为「已应用」，
 * 界面据此把这个块的「确定」换成「已应用」标签 —— 同一个文档块不会再长出第二个「确定」。
 * 「这次改了哪几处」则挂在**本轮产出消息**上（见 send 的 `result` 更新），
 * 也就是下面那条最新回复，跟着改动一起展示。
 */
function confirmApply(markdown: string, messageId: string, blockIndex: number) {
  if (!markdown.trim()) return
  void send({
    prompt: buildApplyPrompt(markdown),
    // 会话里只记一句确认：完整指令会把下方卡片里的改写内容再贴一遍，非常吵。
    recordContent: t('document.assistantApplyConfirmAsked'),
    applyResult: true,
    applySourceMessageId: messageId,
    applyBlockIndex: blockIndex,
  })
}

/**
 * 确认修改轮的下发指令。
 *
 * 必须显式声明「下面是改写结果 / 请输出完整文档」两点：文档助手的系统提示词要求
 * 「改动正文时把完整文档放在唯一的 ```markdown 代码块里」，这条指令与之对齐，
 * 否则模型可能只回一句「好的」而不再给出可写回的正文。
 */
function buildApplyPrompt(markdown: string) {
  return [
    '我确认按下面的改写结果修改当前文档。',
    '请你以当前正文为基础自行完成修改：只改动下面确实需要变更的地方，',
    '其余段落、标题层级与格式保持原样，不要引入改写结果里没有的新内容。',
    '然后输出修改后的完整文档，放在唯一的 ```markdown 代码块里，代码块之前用一句话说明改了什么。',
    '',
    '改写结果：',
    '```markdown',
    markdown,
    '```',
  ].join('\n')
}

/**
 * 「是否确定修改？」→ 点「确定」**之前**的改动预览。
 *
 * 这一轮正文一个字都还没动（改写此刻只存在于对话里），因此改动只能靠本地算：
 * 基准是**当前正文**，目标是这个文档块的内容 —— 与「已应用」之后的明细完全同源
 * （同一个 `buildDocumentChangeSummary`），两处展示的「第 n 行」指向同一份参照物
 * （源码编辑模式下的当前正文），用户不会看到两套行号。
 *
 * 这只是一份**上界**：模型下一轮会拿着这段改写与当前正文核对，只落笔确实需要变更的
 * 地方，最终改动可能是这里的一个子集。因此文案用「预计」，不承诺逐字一致。
 *
 * 挂在 `messageChanges` 旁边而不是并进去：那份是「已经改完了什么」的结论，
 * 这份是「点下去预计会改什么」的预告，同一条消息上两者不会同时出现
 * （产出消息不再提供「确定」，见 isMessageApplied），但语义必须分开。
 */
function buildApplyPreview(markdown: string): DocumentChangeSummary {
  const before = props.document?.content ?? ''
  if (!before.trim() || !markdown.trim()) return { added: 0, removed: 0, hunks: [], omitted: 0 }
  return buildDocumentChangeSummary(before, markdown)
}

/**
 * 已展开预览的键：`消息 id:块序号`。
 *
 * 键里必须带块序号 —— 模型偶尔会在一轮里给出多个文档块，只按消息 id 做键会让
 * 同一条消息的几块共用一份展开态，点其中一块三块一起展开。
 */
const expandedPreviewKeys = ref<string[]>([])

function applyPreviewKey(messageId: string, blockIndex: number) {
  return `${messageId}:${blockIndex}`
}

function toggleApplyPreview(messageId: string, blockIndex: number) {
  const key = applyPreviewKey(messageId, blockIndex)
  expandedPreviewKeys.value = expandedPreviewKeys.value.includes(key)
    ? expandedPreviewKeys.value.filter((item) => item !== key)
    : [...expandedPreviewKeys.value, key]
}

function isApplyPreviewExpanded(messageId: string, blockIndex: number) {
  return expandedPreviewKeys.value.includes(applyPreviewKey(messageId, blockIndex))
}

/** 预览面板的视图：与「已应用」后的改动明细同形，只少「撤销」那一行。 */
interface ApplyPreviewView {
  hunks: DocumentChangeSummary['hunks']
  omitted: number
  stat: string
}

/** 预览的摘要文案：两栏都为零时（这段改写与当前正文没有差异）单独给一句说明。 */
function applyPreviewStat(summary: DocumentChangeSummary) {
  if (!summary.added && !summary.removed) return t('document.assistantChangesNone')
  return t('document.assistantChangesPreviewStat', { added: summary.added, removed: summary.removed })
}

/**
 * 消息 id → 块序号 → 预览面板视图。
 *
 * 与 `messageChanges` 同理做成 computed：模板里要读摘要文案、处数、明细列表三处，
 * 逐个在模板里调函数会把整篇文档的 diff 重算好几遍 —— 而这里比「已应用」那份更贵：
 * 它算的是**尚未落笔**的改写，正文可以到几万字，diff 是这一屏里最重的计算。
 *
 * 展开态刻意**不**放进这份视图：它是纯粹的界面开关，放进 computed 会让每一次
 * 「展开 / 收起」都重算一遍全量 diff。展开与否由模板单独读 ref（见 isApplyPreviewExpanded）。
 *
 * 只处理「还带着『确定』按钮」的文档块：产出消息整条不提供按钮（见 isMessageApplied），
 * 已应用的块也不提供，两者都不需要预览。
 */
const applyPreviews = computed(() => {
  const map = new Map<string, Map<number, ApplyPreviewView>>()
  for (const message of messages.value) {
    if (message.role !== 'assistant' || isMessageApplied(message)) continue
    for (const segment of assistantSegmentsFor(message)) {
      if (segment.kind !== 'doc' || segment.applied) continue
      const summary = buildApplyPreview(segment.content)
      const blocks = map.get(message.id) ?? new Map<number, ApplyPreviewView>()
      blocks.set(segment.docIndex, {
        hunks: summary.hunks,
        omitted: summary.omitted,
        stat: applyPreviewStat(summary),
      })
      map.set(message.id, blocks)
    }
  }
  return map
})

/** 取某个文档块的预览视图；没有（已应用 / 产出消息）时返回 undefined，界面不渲染预览。 */
function applyPreviewView(message: DocumentChatMessageRecord, blockIndex: number) {
  return applyPreviews.value.get(message.id)?.get(blockIndex)
}

/**
 * 从确认修改轮的回复里取出「要写回正文」的 Markdown。
 *
 * 只取 ```markdown 文档块（复用与消息展示同一套围栏状态机），
 * 代码块之前那句「改了什么」属于对话说明，不该混进正文；
 * 模型偶尔漏写围栏，这时按「整段就是正文」兜底，否则用户点了确定却什么都没发生。
 */
function extractAppliedMarkdown(content: string) {
  const docText = splitAssistantMessage(content)
    .filter((segment) => segment.kind === 'doc')
    .map((segment) => segment.content)
    .join('\n\n')
    .trim()
  return docText || content.trim()
}

/**
 * 修复轮专用的取正文：**只认文档块**，不做「整段兜底」。
 *
 * `extractAppliedMarkdown` 的兜底是为「确认修改」设计的：那一轮模型返回的基本就是正文，
 * 漏写围栏时按整段处理是合理的。修复轮不能这样 —— 指令要求模型「先写一句说明改动点」，
 * 一旦它把围栏写错（例如用了裸 ```` 而没有 markdown 标记），整段兜底就会连那句前言
 * 一起写进用户文档。这里宁可返回空串（走「没给出完整文档」的提示），也不动正文。
 */
function extractRepairMarkdown(content: string) {
  return splitAssistantMessage(content)
    .filter((segment) => segment.kind === 'doc')
    .map((segment) => segment.content)
    .join('\n\n')
    .trim()
}

/**
 * 把确认修改轮的结果写回正文。
 *
 * 是否有可写回的内容由调用方（send 的 applyResult 分支）先用
 * `extractAppliedMarkdown` 判断过：改动明细要在落库前算出来，
 * 那一步已经取出过正文，这里直接复用，不重复解析。
 */
function applyModelResult(markdown: string) {
  if (!markdown) {
    showToast(t('document.assistantApplyEmpty'), 'error')
    return
  }
  emit('apply', markdown)
  showToast(t('document.assistantApplied'), 'success')
}

/**
 * 改动明细的展开状态。
 *
 * 默认折叠：明细可能很长（整篇重写时一处就是几十行），全展开会把会话拉得没法读；
 * 用户想看细节时点一下即可。
 *
 * 键只按**消息 id**：明细一张消息一份（见 `changesFor`），不再按文档块分开 ——
 * 按块做键是明细还挂在块上时的遗留，那时同一条消息里多个块各有自己的列表。
 */
const expandedChangeKeys = ref<string[]>([])

function toggleChanges(messageId: string) {
  expandedChangeKeys.value = expandedChangeKeys.value.includes(messageId)
    ? expandedChangeKeys.value.filter((id) => id !== messageId)
    : [...expandedChangeKeys.value, messageId]
}

function isChangesExpanded(messageId: string) {
  return expandedChangeKeys.value.includes(messageId)
}

/** 「+n −m」的摘要文案：两栏都为零时（模型白跑一轮）单独给一句说明。 */
function changeSummaryText(changes: DocumentChangeSummary) {
  if (!changes.added && !changes.removed) return t('document.assistantChangesNone')
  return t('document.assistantChangesStat', { added: changes.added, removed: changes.removed })
}

/** 一条消息的改动面板视图：明细 + 摘要文案 + 展开态，一次算好给模板读。 */
interface MessageChangesView {
  hunks: DocumentChangeSummary['hunks']
  omitted: number
  stat: string
  expanded: boolean
  /**
   * 这一轮改动**能不能撤销**：只有「真正改过正文」的那一轮才存下了改写前的正文
   * （见 `DocumentChatApplyResult`），老记录与「模型白跑一轮」都没有可还原的目标。
   *
   * 撤销按钮据此显隐 —— 升级前的会话消息只有明细、没有快照，把按钮露出来
   * 只会点了个寂寞。
   */
  canUndo: boolean
  /** 这一轮改动已经撤销过（按钮换成一句「已撤销」说明） */
  reverted: boolean
  /**
   * 面板上是否还要显示「已应用」标签。
   *
   * 产出消息（`result`）的文档块底栏已经不再显示任何标签（见模板），标签由面板提供；
   * 老数据那条路径相反：明细挂在**改写结果消息**上，而这条消息的块底栏本来就带着
   * 「已应用」，面板再重复一枚就是同一句话写两遍。
   */
  showTag: boolean
}

/**
 * 消息 id → 改动面板视图。
 *
 * 做成 computed 而不是模板里逐个函数调用：模板里要读摘要文案、处数、展开态、明细列表
 * 四处，每次调用都重算一遍（旧数据那条路径还得把整条消息重新分块），
 * 而一条消息最多只有一份明细 —— 算一次、按 id 取，模板里只做 Map 查表。
 */
const messageChanges = computed(() => {
  const map = new Map<string, MessageChangesView>()
  for (const message of messages.value) {
    const summary = changesFor(message)
    if (!summary) continue
    const state = message.apply
    const reverted = state?.kind === 'result' && state.reverted === true
    map.set(message.id, {
      hunks: summary.hunks,
      omitted: summary.omitted,
      stat: changeSummaryText(summary),
      expanded: isChangesExpanded(message.id),
      canUndo: state?.kind === 'result' && typeof state.before === 'string' && !reverted,
      reverted,
      showTag: state?.kind === 'result',
    })
  }
  return map
})

/** 取某条消息的改动面板视图；没有明细时返回 undefined（界面不渲染面板）。 */
function changesView(message: DocumentChatMessageRecord): MessageChangesView | undefined {
  return messageChanges.value.get(message.id)
}

/**
 * 「撤销」正在进行：改动面板上的按钮据此禁用。
 *
 * 只覆盖「落库 + 写回正文 + 更新消息状态」这一段（都是本地操作，通常几十毫秒），
 * 不动 `sending` —— 那是模型轮的闸门；撤销跟模型没有任何关系，不该把发送按钮也禁掉。
 */
const revertingChangeId = ref('')

/**
 * 撤销某一条消息带来的改动：把正文还原成那次改写**之前**的那一份。
 *
 * 还原目标来自消息上落库的 `before` 快照，而不是现场反推 —— 这次改写可能发生在
 * 十几轮对话之前，用户中间还手工改过正文，拿 diff 去逆运算只会把那些人工编辑一起改坏。
 * 直接写回快照，「还原到本次改动之前」这句话才是准确的。
 *
 * 采用**替换整篇**（emit('apply') → 编辑器的 replaceAllContent）：一次撤销对应的改动
 * 可能横跨全文（模型整篇重写时 diff 只有一两处巨块），走区块级还原既做不完整，
 * 又会与用户此刻的光标位置打架；整体回灌的代价是编辑器自身的撤销栈被清掉
 * （下一次 ⌘Z 是「重新应用」），这一步的收益远大于代价。
 *
 * 顺序很重要：**先落库、再改正文与内存状态**。落库失败（IPC 异常）时文档一个字都没动，
 * 用户可以直接再点一次；反过来先改正文，失败后就只能靠手动复制粘贴找回来了。
 *
 * 还有一条互斥：模型轮（`sending` / `stopping`）进行中不允许撤销 —— 那一轮收尾时
 * 也会把自己的结果写回正文，两处写正文撞在一起，先落笔的那次会被后落笔的盖掉。
 */
async function revertChange(message: DocumentChatMessageRecord) {
  const doc = props.document
  const state = message.apply
  if (!doc || revertingChangeId.value) return
  /**
   * 模型轮进行中拒绝撤销（按钮同时是禁用态，这里是第二道闸门）。
   *
   * 这一轮跑完会 `emit('apply', ...)` 把正文换成模型的新版本 —— 撤销此刻把正文改成旧版，
   * 那一次写入随后会把它盖掉；反过来也一样。两者都写正文，必须互斥。
   */
  if (sending.value || stopping.value) return
  if (state?.kind !== 'result' || typeof state.before !== 'string') return
  const before = state.before
  /**
   * 正文已经被这次改动之后的新内容替代过？那就**什么都不做**。
   *
   * 撤销按钮只在「正文仍是这一轮写回的那一份」时才真的动手（见 `state.after`）：
   * 用户在这次改写之后又手写、又应用了别的轮次，此刻把正文换成更早的快照，
   * 等于把那些编辑一起丢掉 —— 而他点「撤销」的本意只是撤掉这一处改动。
   *
   * 这里刻意**不**落「已撤销」标记：落了按钮就会消失、结论区显示「已撤销」，
   * 而正文其实还停在更新的那一版上，那句话是假的。保持按钮可点，用户自己
   * 把正文改回那一版后还能接着撤；点一次就是一次明确的「为什么不行」。
   */
  if (typeof state.after === 'string' && doc.content !== state.after) {
    showToast(t('document.assistantUndoOutdated'), 'info', 8000)
    return
  }
  revertingChangeId.value = message.id
  try {
    /**
     * 会话记录上留一笔「已撤销」。
     *
     * 必须落库：不落的话，重开文档按钮又会回来，用户能对同一处改动反复撤销 ——
     * 每次都把正文写回同一个旧版本，中间的人工编辑会被静默抹掉。
     * 本次只带 `reverted`，正文快照与明细由合并规则保留（见 mergeDocumentApplyState）。
     */
    await bridge.document.markChatMessageApplied(doc.id, message.id, {
      kind: 'result',
      reverted: true,
    })
    messages.value = messages.value.map((item) => (
      item.id === message.id
        ? withApplyUpdate(item, { kind: 'result', reverted: true })
        : item
    ))
    // 写回正文：与「确认修改」同一条通路（编辑器整体替换 + 父级防抖落库）。
    emit('apply', before)
    await nextTick()
    refreshSearchHits()
    showToast(t('document.assistantUndoDone'), 'success')
  } catch (error) {
    showToast(t('document.assistantUndoFailed', { message: messageFromError(error) }), 'error', 8000)
  } finally {
    revertingChangeId.value = ''
  }
}

/**
 * 这条消息是不是「应用轮的产出」。
 *
 * 是的话整条消息都不提供「确定」：它的文档块就是刚刚写回正文的那一份，
 * 按钮点下去只会拿着同样的内容再跑一轮模型。与「某个块已应用」区分开 ——
 * 后者是改写结果消息，只在被点过的那个块上收起按钮。
 */
function isMessageApplied(message: DocumentChatMessageRecord) {
  return message.apply?.kind === 'result'
}

async function copyBlock(messageId: string, markdown: string) {
  await bridge.app.copyText(markdown).catch(() => {})
  copiedMessageId.value = messageId
  setTimeout(() => {
    if (copiedMessageId.value === messageId) copiedMessageId.value = ''
  }, 1600)
}

/**
 * 消息卡片的「复制」。
 *
 * 与 Ai-agent 的消息卡片一致：复制的是这条消息的正文（用户消息为提问原文，
 * 助手消息为模型输出）。与 `copyBlock`（只复制 Markdown 代码块）区分开：
 * 助手消息可能同时含说明文字与文档块，卡片级复制要的是整条。
 */
async function copyMessage(message: DocumentChatMessageRecord) {
  const text = message.content.trim()
  if (!text) return
  await bridge.app.copyText(text).catch(() => {})
  copiedCardMessageId.value = message.id
  setTimeout(() => {
    if (copiedCardMessageId.value === message.id) copiedCardMessageId.value = ''
  }, 1600)
}

/**
 * 消息卡片的「删除」。
 *
 * 只作用于单条已落库消息，删除后该轮提问 / 回复不再进入后续对话历史，
 * 也不会改动文档正文 —— 与「清空对话」是粗 / 细两种粒度。
 */
async function deleteMessage(message: DocumentChatMessageRecord) {
  const doc = props.document
  if (!doc) return
  if (!window.confirm(t('document.assistantDeleteMessageConfirm'))) return
  try {
    await bridge.document.deleteChatMessage(doc.id, message.id)
    messages.value = messages.value.filter((item) => item.id !== message.id)
    await nextTick()
    refreshSearchHits()
  } catch (error) {
    showToast(t('document.assistantFailed', { message: messageFromError(error) }), 'error')
  }
}

function pickModel(id: string) {
  modelId.value = id
  modelMenuOpen.value = false
}

function messageFromError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  // 附件读取抛的是 i18n key（如 agent.errors.attachmentTooMany），需要翻译成当前语言。
  return translateError(i18n, message)
}

function closeModelMenu(event: MouseEvent) {
  if (!(event.target as HTMLElement).closest('.doc-assistant-model')) modelMenuOpen.value = false
}

watch(modelMenuOpen, (open) => {
  if (open) document.addEventListener('click', closeModelMenu)
  else document.removeEventListener('click', closeModelMenu)
})

/** 快捷指令：文案即用户意图，避免用户不知道能让助手做什么。 */
const quickActions = computed(() => [
  { key: 'quickPolish', prompt: '请润色这篇文档的全文，保持原意与结构，直接给出改好后的完整文档。' },
  { key: 'quickContinue', prompt: '请顺着这篇文档继续写下去，保持同样的语气与结构，直接给出续写后的完整文档。' },
  { key: 'quickOutline', prompt: '请为这篇文档生成更清晰的标题层级大纲，直接给出整理后的完整文档。' },
  { key: 'quickSummarize', prompt: '请总结这篇文档的要点，用列表回答，不要改写原文。' },
  { key: 'quickTranslate', prompt: '请把这篇文档翻译成英文，保持 Markdown 结构，直接给出翻译后的完整文档。' },
  { key: 'quickProofread', prompt: '请检查这篇文档的错别字、标点与语病，直接给出修正后的完整文档。' },
])

function useQuickAction(prompt: string) {
  draft.value = prompt
  void send()
}

/**
 * 正文选中浮层点下的预制提示词：**直接发送**，不读也不写输入框。
 *
 * 走 send 的 override 分支（与「确认修改」同一条链路）：草稿与待发附件都属于用户
 * 自己的输入现场，不能被这轮吞掉；本轮的用户消息只记「动作名 + 选中原文」
 * （`recordContent`），避免把整段指令贴在会话里。
 *
 * 这里不新开一套请求逻辑：模型拿到的仍是文档助手那套系统提示词（带当前正文），
 * 因此「需要改正文 → 输出完整文档 → 是否确定修改？」这条通路原样可用。
 *
 * 输入区高度是用户自己拖出来的偏好，这条路不越权去改它：底栏的内联 min-height
 * 已经保证输入卡片不会被压扁（见 footContentHeight），消息区也始终留有余量。
 */
async function runPreset(request: DocumentWritingPresetRequest) {
  if (!request.prompt.trim()) return
  if (sending.value || stopping.value) {
    showToast(t('document.writingPresetBusy'), 'info')
    return
  }
  // 面板可能刚被父级打开（v-if 重新挂载），模型列表还在 IPC 路上：
  // 不等它就会误报「请先配置模型」。
  if (!models.value.length) await loadModels()
  await send({
    prompt: request.prompt,
    recordContent: request.recordContent,
  })
}

/**
 * 「添加到 AI 会话」：把选段写进输入框（**不发送**）。
 *
 * 为什么不做成「直接发一轮」：用户的用法是「引用一段话，再问一句」，问题还没写。
 * 直接发出去等于让模型对着一段没有问题的引用自由发挥，用户还得再补一轮；
 * 放进输入框则保留了「引用 + 提问」的完整现场，发送时机由用户决定。
 *
 * 草稿按**追加**处理（`buildSelectionQuoteDraft` 末尾留了空行）：
 * 用户可能已经写了一半问题再去正文里挑一段引用回来，覆盖掉就是把他的输入吃了。
 */
function addSelectionQuote(request: DocumentSelectionQuoteRequest) {
  const addition = buildSelectionQuoteDraft(request)
  if (!addition) return
  draft.value = draft.value.trim() ? `${draft.value.trimEnd()}\n\n${addition}` : addition
  // 光标落在末尾（追加后的最后一行）：接着打字就是问题本身。
  void nextTick(() => {
    const textarea = composerInputRef.value
    if (!textarea) return
    textarea.focus()
    const end = textarea.value.length
    textarea.setSelectionRange(end, end)
  })
}

/**
 * 菜单外点击关闭。
 *
 * 与模型下拉同款手势，但不复用 `closeModelMenu`：它挂在 document 上、只看
 * `.doc-assistant-model`，而菜单里的搜索框与列表都不在那个容器里。
 */
function closeSessionMenuOnOutside(event: MouseEvent) {
  if (!sessionMenuOpen.value) return
  const target = event.target as HTMLElement | null
  if (target?.closest('.doc-session-menu')) return
  // 点的是那枚 `/` 按钮：它的 click 自己会切状态，这里先关会让「开 → 关 → 再开」
  // 变成永远开着（mousedown 先跑，click 后跑）。
  if (target?.closest('.doc-slash-btn')) return
  // 点在输入框上也关：那是「我改主意了，直接写正文」，菜单不该继续挡着。
  closeSessionMenu()
}

watch(sessionMenuOpen, (open) => {
  if (open) document.addEventListener('mousedown', closeSessionMenuOnOutside, true)
  else document.removeEventListener('mousedown', closeSessionMenuOnOutside, true)
})

onMounted(() => {
  subscribeProgress()
  void loadModels()
  // 恢复上次拖出来的高度 / 夹取初值：必须等一帧，挂载当帧量与面板高度都还没定。
  void nextTick(() => restoreFootHeight())
  window.addEventListener('resize', onViewportResize)
})

onBeforeUnmount(() => {
  unsubscribeProgress?.()
  stopFootResize?.()
  unbindSessionMenuResize()
  window.removeEventListener('resize', onViewportResize)
  document.removeEventListener('click', closeModelMenu)
  document.removeEventListener('mousedown', closeSessionMenuOnOutside, true)
  clearTextHighlights(ASSISTANT_HIGHLIGHT_NAME)
  clearAttachments()
  if (runId.value) void bridge.document.abortChat(runId.value).catch(() => {})
})

/* ------------------------------------------------------------- 搜索的同步 */

// 关键词 / 大小写开关变化 → 重新收集命中并滚到第一个。
watch(
  () => [searchQuery.value, searchCaseSensitive.value] as const,
  () => {
    if (!searchOpen.value) return
    resetSearchCursor()
    void nextTick(() => scrollToActiveHit())
  },
)

// 会话内容变化（发送 / 流式输出 / 换文档）→ 只刷新命中，不重新滚动。
watch(
  () => [messages.value.length, streamingText.value] as const,
  () => refreshSearchHits(),
)

defineExpose({
  openSearch,
  closeSearch,
  focusSearchInput,
  isSearchOpen,
  runPreset,
  addSelectionQuote,
  runCompatRepair,
})
</script>

<template>
  <aside
    ref="panelRef"
    class="doc-assistant"
    :class="{ 'is-drag-active': attachmentDragActive }"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <header class="doc-assistant-head">
      <span class="doc-assistant-title">
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M8 1.8 9.4 5l3.2 1.4L9.4 7.8 8 11 6.6 7.8 3.4 6.4 6.6 5Z" />
        </svg>
        {{ t('document.assistantTitle') }}
      </span>
      <div class="doc-assistant-head-actions">
        <button
          type="button"
          class="doc-assistant-icon"
          :class="{ active: searchOpen }"
          :title="t('document.searchInAssistant')"
          :aria-label="t('document.searchInAssistant')"
          @click="searchOpen ? closeSearch() : openSearch()"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <circle cx="7.2" cy="7.2" r="4.4" />
            <path d="M10.6 10.6 14 14" />
          </svg>
        </button>
        <button
          type="button"
          class="doc-assistant-icon"
          :title="t('document.assistantClear')"
          :disabled="!messages.length || sending"
          @click="clearConversation"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M3.8 4.6h8.4M6.4 4.6V3.4h3.2v1.2M5 4.6l.5 8h5l.5-8" />
          </svg>
        </button>
      </div>

      <!--
        搜索条：**浮层，不占布局**。

        挂在头部内部、用 `top: 100%` 定位到头部下沿 —— 而不是写成固定的 rem 偏移，
        这样头部的内边距 / 图标尺寸变化时不用回来改数字（助手面板标题行高度随
        字号令牌变动过好几轮）。

        之前它是头部的**下一个 flex 兄弟**，一打开就把消息区整体下推、滚动位置
        随之跳变，搜索时看到的命中位置和你刚刚看的那一屏不是同一处。
        绝对定位后消息区高度与滚动位置都不受影响。

        `z-index` 需要在消息区之上：消息里的 `v-html` 可能含定位元素，
        不显式抬层可能被压住。
      -->
      <div v-if="searchOpen" class="doc-assistant-search">
        <TextSearchBar
          ref="searchBarRef"
          v-model:query="searchQuery"
          v-model:case-sensitive="searchCaseSensitive"
          :count="searchCount"
          :active-index="searchActiveIndex"
          :placeholder="t('document.searchInAssistant')"
          allow-case-sensitive
          @next="stepSearch(1)"
          @prev="stepSearch(-1)"
          @close="closeSearch"
        />
      </div>
    </header>

    <div
      ref="scrollRef"
      class="doc-assistant-body"
      @mousedown="onLinkPointerDown"
      @click="onLinkClick"
    >
      <!-- 「当前文档」引用卡片：对齐办公助手的上下文提示。
           data-search-ignore：它是 UI 元信息（文档名/字数），不是对话内容，不该被搜索命中。 -->
      <section v-if="document" class="doc-assistant-context" data-search-ignore>
        <div class="doc-assistant-context-head">
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M4 2.4h5l3 3v8.2H4Z" />
            <path d="M9 2.6v3h2.9" />
          </svg>
          <span>{{ t('document.assistantReference') }}</span>
          <em>{{ t('document.chars', { count: charCount }) }}</em>
        </div>
        <!-- 标题为空是合法状态：只换占位文案，不把「未命名文档」写进任何地方。 -->
        <strong :class="{ 'is-untitled': !document.title.trim() }">{{
          document.title.trim() || t('document.untitled')
        }}</strong>
      </section>

      <p v-if="!messages.length && !sending" class="doc-assistant-empty">
        {{ t('document.assistantEmpty') }}
      </p>

      <template v-for="message in messages" :key="message.id">
        <article v-if="message.role === 'user'" class="doc-msg doc-msg-user">
          <!--
            这条提问引用了哪些 agent 会话。
            与输入框上方的标签同款视觉，但这里是**只读的历史**：引用已经随消息落库，
            重开文档仍能看到「当时是拿哪一轮讨论改的这段」。
          -->
          <div v-if="message.references?.length" class="doc-msg-references" data-search-ignore>
            <span
              v-for="item in message.references"
              :key="item.sessionId"
              class="doc-msg-reference"
              :title="`${item.projectName} / ${item.title}`"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path
                  d="M3 3.5h10M3 8h10M3 12.5h6"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.4"
                  stroke-linecap="round"
                />
              </svg>
              <span class="doc-msg-reference-title">{{ item.title }}</span>
              <span v-if="item.projectName" class="doc-msg-reference-project">{{ item.projectName }}</span>
            </span>
          </div>
          <div v-if="message.attachments?.length" class="doc-msg-attachments" data-search-ignore>
            <div
              v-for="item in message.attachments"
              :key="item.id"
              class="doc-msg-attachment"
              :class="[item.kind, `attachment-type-${attachmentType(item)}`]"
            >
              <img
                v-if="isImageAttachment(item)"
                class="doc-msg-attachment-image"
                data-copyable-image="true"
                :src="`data:${item.mimeType};base64,${item.data}`"
                :alt="item.name"
                :title="item.name"
                @click="openAttachmentImage(item as PendingAttachment)"
              />
              <button
                v-else
                type="button"
                class="doc-msg-attachment-file"
                :title="item.name"
                @click="openAttachmentFile(item as PendingAttachment)"
              >
                <span class="doc-msg-attachment-mark" aria-hidden="true">{{ attachmentType(item) }}</span>
                <span class="doc-msg-attachment-copy">
                  <span class="doc-msg-attachment-name">{{ item.name }}</span>
                  <span class="doc-msg-attachment-meta">
                    {{ attachmentType(item).toUpperCase() }} · {{ formatBytes(item.size) }}
                  </span>
                </span>
              </button>
            </div>
          </div>
          <div v-if="message.content.trim()" class="doc-msg-bubble">{{ message.content }}</div>
          <!--
            消息卡片的浮层操作（hover 才出现，与 Ai-agent 的消息卡片同一套）：
            data-search-ignore —— 按钮上的「复制 / 删除」是 UI 文案，不是对话内容，
            不该被「在对话中查找」命中。
          -->
          <div class="doc-msg-actions" data-search-ignore>
            <button
              v-if="message.content.trim()"
              type="button"
              class="doc-msg-action"
              :title="t('document.assistantCopyMessage')"
              @click="copyMessage(message)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M5 2.5A1.5 1.5 0 0 1 6.5 1h5A1.5 1.5 0 0 1 13 2.5v5A1.5 1.5 0 0 1 11.5 9H11V7.5h.5v-5h-5V3H5v-.5ZM3 5a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 11 5v7.5A1.5 1.5 0 0 1 9.5 14h-5A1.5 1.5 0 0 1 3 12.5V5Zm1.5 0v7.5h5V5h-5Z"
                />
              </svg>
              <span>{{ copiedCardMessageId === message.id ? t('document.assistantCopied') : t('document.assistantCopy') }}</span>
            </button>
            <button
              v-if="!sending && !stopping"
              type="button"
              class="doc-msg-action is-danger"
              :title="t('document.assistantDeleteMessage')"
              :aria-label="t('document.assistantDeleteMessage')"
              @click="deleteMessage(message)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M5.5 2.5A1.5 1.5 0 0 1 7 1h2a1.5 1.5 0 0 1 1.5 1.5H13a.5.5 0 0 1 0 1h-.65l-.66 9.24A2.5 2.5 0 0 1 9.2 15H6.8a2.5 2.5 0 0 1-2.49-2.26L3.65 3.5H3a.5.5 0 0 1 0-1h2.5Zm1 0h3A.5.5 0 0 0 9 2H7a.5.5 0 0 0-.5.5Zm-1.85 1 .65 9.17A1.5 1.5 0 0 0 6.8 14h2.4a1.5 1.5 0 0 0 1.5-1.33l.65-9.17h-6.7ZM7 5.5a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5Zm2 0a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5Z"
                />
              </svg>
              <span>{{ t('document.assistantDeleteMessage') }}</span>
            </button>
          </div>
        </article>

        <article v-else class="doc-msg doc-msg-assistant">
          <template v-for="(segment, index) in assistantSegmentsFor(message)" :key="`${message.id}-${index}`">
            <div v-if="segment.kind === 'text'" class="doc-msg-text" v-html="renderText(segment.content)" />
            <div v-else class="doc-msg-docblock">
              <div class="doc-msg-docblock-head">
                <span>{{ t('document.assistantReference') }} · Markdown</span>
                <div class="doc-msg-docblock-actions">
                  <button type="button" @click="copyBlock(message.id, segment.content)">
                    {{ copiedMessageId === message.id ? t('document.assistantCopied') : t('document.assistantCopy') }}
                  </button>
                </div>
              </div>
              <pre class="doc-msg-docblock-body">{{ segment.content }}</pre>
              <!--
                卡片底部只留一个确认动作。

                旧版是「应用到文档 / 追加到文档」两个按钮，直接把这段 Markdown
                字符串替换 / 追加进正文 —— 用户反馈「没用」：模型给出的是**整篇**
                文档，客户端做字符串替换既容易与正文现状脱节，也处理不了需要判断的
                合并。现在先问一句「是否确定修改？」，点「确定」后把这段改写交给
                模型，由模型结合当前文档自行完成修改（见 confirmApply）。

                三种状态：
                 - 未应用：问句 + 「查看变动」+「确定」，可点（见 else 分支）。
                   「查看变动」是落笔**之前**的改动预览（见 buildApplyPreview）：
                   这段改写与当前正文差在哪几处、改哪几行，先看清再点「确定」；
                   它只在确实有差异时出现，展开的明细复用下面那套 .doc-changes 渲染。
                 - `segment.applied`：这个块已经写回正文 —— 不再显示按钮。
                   收起是**硬要求**：留着它，用户还能对同一段改写再点一次，
                   而正文其实已经改过了，再点就是把同一轮模型调用白跑一遍
                   （还会在改过的正文上再改一遍）。
                   「这次改了哪几处」不在这里，见消息末尾的改动面板。
                 - `isMessageApplied(message)`：这条消息是应用轮的产出 —— 它的文档块
                   本身就是写回正文的内容，整条消息都不提供按钮（理由同上）。
              -->
              <template v-if="segment.applied">
                <div class="doc-msg-docblock-foot is-applied">
                  <span class="doc-applied-tag">{{ t('document.assistantAppliedTag') }}</span>
                </div>
              </template>
              <!--
                产出消息的文档块：只留一句「已写回正文」。
                但若这条消息末尾就有改动面板（`changesView`），这里不再重复一遍 ——
                面板上已经有「已应用 + 改动 n」的结论，两处并列纯属噪音。
                注意必须**整块不渲染**，不能只留一个空底栏：底栏还带一条上边框，
                留空会在卡片底部多出一条莫名其妙的横线。
              -->
              <template v-else-if="isMessageApplied(message)">
                <div v-if="!changesView(message)" class="doc-msg-docblock-foot is-applied">
                  <span class="doc-applied-tag">{{ t('document.assistantApplyDone') }}</span>
                </div>
              </template>
              <div v-else class="doc-msg-docblock-foot">
                <span class="doc-apply-question">{{ t('document.assistantApplyConfirm') }}</span>
                <div class="doc-apply-actions">
                  <!--
                    「查看变动」：点「确定」**之前**的改动预览入口。

                    用户要先知道这一下会改动哪几处正文，才谈得上「确定」——
                    旧版只有一句「是否确定修改？」，点下去等于盲签：改动真正落笔之后
                    才能从改动明细里看到改了什么，不满意又得靠「撤销」回滚。

                    按钮只在这段改写与当前正文确实有差异时出现（没有差异就没可看的东西）；
                    展开的明细与「已应用」后的改动明细同一套渲染（行号 + 红删绿增），
                    因此用户在点「确定」前后看到的是同一种表达。
                  -->
                  <button
                    v-if="applyPreviewView(message, segment.docIndex)?.hunks.length"
                    type="button"
                    class="doc-apply-preview-toggle"
                    :class="{ active: isApplyPreviewExpanded(message.id, segment.docIndex) }"
                    :aria-expanded="isApplyPreviewExpanded(message.id, segment.docIndex)"
                    @click="toggleApplyPreview(message.id, segment.docIndex)"
                  >
                    {{ t('document.assistantChangesPreview') }}
                    <span class="doc-apply-preview-stat">
                      {{ applyPreviewView(message, segment.docIndex)!.stat }}
                    </span>
                  </button>
                  <button
                    type="button"
                    class="doc-apply-btn"
                    :disabled="sending || stopping"
                    @click="confirmApply(segment.content, message.id, segment.docIndex)"
                  >
                    {{ t('document.assistantApplyConfirmOk') }}
                  </button>
                </div>
              </div>
              <!--
                预览明细：展开后挂在确认那一行下面（与「查看改动」展开后的面板同一位置感），
                复用 .doc-changes 那一套列表样式，不另造一套。
              -->
              <ul
                v-if="isApplyPreviewExpanded(message.id, segment.docIndex)
                  && applyPreviewView(message, segment.docIndex)?.hunks.length"
                class="doc-changes is-preview"
              >
                <li
                  v-for="(hunk, hunkIndex) in applyPreviewView(message, segment.docIndex)!.hunks"
                  :key="`preview-${hunkIndex}`"
                  class="doc-change"
                >
                  <span class="doc-change-line">{{ t('document.assistantChangeLine', { line: hunk.line }) }}</span>
                  <div v-if="hunk.removed.length" class="doc-change-rows">
                    <p v-for="(text, rowIndex) in hunk.removed" :key="`pr-${rowIndex}`" class="doc-change-row is-removed">
                      <span class="doc-change-mark" aria-hidden="true">−</span><span>{{ text || ' ' }}</span>
                    </p>
                  </div>
                  <div v-if="hunk.added.length" class="doc-change-rows">
                    <p v-for="(text, rowIndex) in hunk.added" :key="`pa-${rowIndex}`" class="doc-change-row is-added">
                      <span class="doc-change-mark" aria-hidden="true">+</span><span>{{ text || ' ' }}</span>
                    </p>
                  </div>
                </li>
                <li v-if="applyPreviewView(message, segment.docIndex)!.omitted" class="doc-change-more">
                  {{ t('document.assistantChangesOmitted', { count: applyPreviewView(message, segment.docIndex)!.omitted }) }}
                </li>
              </ul>
            </div>
          </template>

          <!--
            改动明细：跟在**这条消息**末尾（也就是刚刚改了正文的那条回复后面）。

            放在消息级而不是文档块级，有两个原因：
             - 明细本来就属于「这一轮把正文改成了什么样」，不属于某个文档块；
             - 一份明细跟在整条消息后面，顺序才是「这是什么 → 改了哪几处」，
               不会出现「上一条写着改动列表，真正落笔的最新回复反而没说明」。
            默认折叠：明细可能很长，全展开会把会话拉得没法读。
          -->
          <div v-if="changesView(message)" class="doc-changes-panel">
            <div class="doc-msg-docblock-foot is-applied">
              <div>
                <div>
                  <span v-if="changesView(message)!.showTag" class="doc-applied-tag">
                    {{ t('document.assistantAppliedTag') }}
                  </span>
                  <span class="doc-applied-stat">{{ changesView(message)!.stat }}</span>
                </div>
                <div class="dat-tip">下面行号根据“源码编辑”模式计算</div>
              </div>
              <button
                v-if="changesView(message)!.hunks.length"
                type="button"
                class="doc-changes-toggle"
                :aria-expanded="changesView(message)!.expanded"
                @click="toggleChanges(message.id)"
              >
                {{ changesView(message)!.expanded ? t('document.assistantChangesHide') : t('document.assistantChangesShow') }}
              </button>
            </div>
            <!--
              「撤销」：把正文还原到**这一次改动之前** —— 独立一行放在「查看改动」下面，
              不挤进上面那条已经排了「已应用 + 改动 n + 查看改动」的底栏（面板最窄只有 280px，
              三枚元素并排会溢出）。

              按钮只在真的能撤销时出现（`canUndo`）：老会话记录只存了改动明细、没存改写前的
              正文，露出来也点不出结果；模型白跑一轮（正文没变）同样没有可还原的目标。
              撤销过一次则换成一句「已撤销」—— 留着按钮，用户能对同一处改动反复撤销，
              每次都把正文写回同一个旧版本，中间的人工编辑会被静默抹掉
              （标记本身也已落库，重开文档不会复活按钮）。
            -->
            <div
              v-if="changesView(message)!.canUndo || changesView(message)!.reverted"
              class="doc-changes-undo-row"
            >
              <span class="doc-changes-undo-label">{{ t('document.assistantUndoLabel') }}</span>
              <button
                v-if="changesView(message)!.canUndo"
                type="button"
                class="doc-changes-undo"
                :title="t('document.assistantUndoHint')"
                :disabled="Boolean(revertingChangeId) || sending || stopping"
                @click="revertChange(message)"
              >
                {{ t('document.assistantUndo') }}
              </button>
              <span v-else class="doc-changes-undone">{{ t('document.assistantUndone') }}</span>
            </div>
            <ul
              v-if="changesView(message)!.hunks.length && changesView(message)!.expanded"
              class="doc-changes"
            >
              <li v-for="(hunk, hunkIndex) in changesView(message)!.hunks" :key="hunkIndex" class="doc-change">
                <span class="doc-change-line">{{ t('document.assistantChangeLine', { line: hunk.line }) }}</span>
                <div v-if="hunk.removed.length" class="doc-change-rows">
                  <p v-for="(text, rowIndex) in hunk.removed" :key="`r-${rowIndex}`" class="doc-change-row is-removed">
                    <span class="doc-change-mark" aria-hidden="true">−</span><span>{{ text || ' ' }}</span>
                  </p>
                </div>
                <div v-if="hunk.added.length" class="doc-change-rows">
                  <p v-for="(text, rowIndex) in hunk.added" :key="`a-${rowIndex}`" class="doc-change-row is-added">
                    <span class="doc-change-mark" aria-hidden="true">+</span><span>{{ text || ' ' }}</span>
                  </p>
                </div>
              </li>
              <li v-if="changesView(message)!.omitted" class="doc-change-more">
                {{ t('document.assistantChangesOmitted', { count: changesView(message)!.omitted }) }}
              </li>
            </ul>
          </div>

          <!-- 助手消息同样支持整条复制 / 删除（见用户消息处的说明）。 -->
          <div class="doc-msg-actions" data-search-ignore>
            <button
              type="button"
              class="doc-msg-action"
              :title="t('document.assistantCopyMessage')"
              @click="copyMessage(message)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M5 2.5A1.5 1.5 0 0 1 6.5 1h5A1.5 1.5 0 0 1 13 2.5v5A1.5 1.5 0 0 1 11.5 9H11V7.5h.5v-5h-5V3H5v-.5ZM3 5a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 11 5v7.5A1.5 1.5 0 0 1 9.5 14h-5A1.5 1.5 0 0 1 3 12.5V5Zm1.5 0v7.5h5V5h-5Z"
                />
              </svg>
              <span>{{ copiedCardMessageId === message.id ? t('document.assistantCopied') : t('document.assistantCopy') }}</span>
            </button>
            <button
              v-if="!sending && !stopping"
              type="button"
              class="doc-msg-action is-danger"
              :title="t('document.assistantDeleteMessage')"
              :aria-label="t('document.assistantDeleteMessage')"
              @click="deleteMessage(message)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M5.5 2.5A1.5 1.5 0 0 1 7 1h2a1.5 1.5 0 0 1 1.5 1.5H13a.5.5 0 0 1 0 1h-.65l-.66 9.24A2.5 2.5 0 0 1 9.2 15H6.8a2.5 2.5 0 0 1-2.49-2.26L3.65 3.5H3a.5.5 0 0 1 0-1h2.5Zm1 0h3A.5.5 0 0 0 9 2H7a.5.5 0 0 0-.5.5Zm-1.85 1 .65 9.17A1.5 1.5 0 0 0 6.8 14h2.4a1.5 1.5 0 0 0 1.5-1.33l.65-9.17h-6.7ZM7 5.5a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5Zm2 0a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5Z"
                />
              </svg>
              <span>{{ t('document.assistantDeleteMessage') }}</span>
            </button>
          </div>
        </article>
      </template>

      <!-- 流式中的临时消息：与已落库消息同一套分块，生成过程中即为最终排版 -->
      <!--
        `sending || stopping`：点了停止之后不能立刻把这块摘掉。
        停止时 sending 立即归 false（按钮切回发送态），但追加的增量已经冻结、
        内容还没落库；若此时卸载，画面会先空白一下、等 runChat 的 promise 落定
        再把同一段内容当成消息渲染回来 —— 用户看到的是「文字闪了一下」。
        让它在收尾期间继续挂着，落库后由 messages 接管，画面连续。
      -->
      <article v-if="sending || stopping" class="doc-msg doc-msg-assistant">
        <div v-if="streamingReasoning" class="doc-reasoning">
          <button type="button" class="doc-reasoning-toggle" @click="reasoningOpen = !reasoningOpen">
            {{ t('document.assistantReasoning') }}
            <span>{{ reasoningOpen ? '−' : '+' }}</span>
          </button>
          <pre v-if="reasoningOpen" class="doc-reasoning-body">{{ streamingReasoning }}</pre>
        </div>
        <!--
          生成中的文档块：**只预览，不给「应用 / 追加」**。
          此刻正文还在流式写入，是半篇；提供应用按钮等于放任用户把
          未完成的文档覆盖进正文。按钮在消息落库后（生成结束）自然出现。
        -->
        <template
          v-for="(segment, index) in streamingSegments()"
          :key="`stream-${index}-${segment.kind}`"
        >
          <div v-if="segment.kind === 'text'" class="doc-msg-text" v-html="renderText(segment.content)" />
          <div v-else class="doc-msg-docblock is-streaming">
            <div class="doc-msg-docblock-head">
              <span>{{ t('document.assistantReference') }} · Markdown</span>
              <span class="doc-msg-docblock-live">
                {{ stopping ? t('document.assistantStopped') : t('document.assistantGenerating') }}
              </span>
            </div>
            <pre class="doc-msg-docblock-body">{{ segment.content }}</pre>
          </div>
        </template>
        <p v-if="!streamingText" class="doc-msg-thinking">
          {{ stopping ? t('document.assistantStopped') : t('document.assistantThinking') }}
        </p>
      </article>
    </div>

    <Transition name="doc-drop-fade">
      <div v-if="attachmentDragActive" class="doc-drop-hint" data-search-ignore>
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M10.7 4.1 5.9 8.9a1.7 1.7 0 0 0 2.4 2.4l4.8-4.8a3.1 3.1 0 1 0-4.4-4.4L3.7 8.2a4.5 4.5 0 0 0 6.4 6.4l4.1-4.1" />
        </svg>
        <span>{{ t('document.assistantDropHint') }}</span>
      </div>
    </Transition>

    <!--
      底栏上沿的拖拽横线：上下拖改变「输入区 / 消息区」的高度分配。
      放在 footer 之外、紧贴其上沿 —— 与 `.doc-resizer` / `.composer-resizer` 同构，
      同样是「独立的一条，不占用 <footer> 的内边距」。
    -->
    <div
      class="doc-assistant-foot-resizer"
      role="separator"
      aria-orientation="horizontal"
      :aria-valuenow="Math.round(footHeight)"
      @mousedown="startFootResize"
    ></div>

    <footer ref="footRef" class="doc-assistant-foot" :style="{ minHeight: `${footHeight}px` }">
      <div v-if="hasDocument" class="doc-quick-actions">
        <span class="doc-quick-label">{{ t('document.quickActions') }}</span>
        <button
          v-for="action in quickActions"
          :key="action.key"
          type="button"
          class="doc-quick-chip"
          :disabled="sending"
          @click="useQuickAction(action.prompt)"
        >
          {{ t(`document.${action.key}`) }}
        </button>
      </div>

      <div ref="composerCardRef" class="doc-composer">
        <!--
          已引用的 agent 会话：贴在输入框上方的一排标签。
          与附件预览分开一行（各自的移除按钮与视觉都不同），
          位置在输入框之上、附件之下 —— 引用是「这一轮提问的材料」，与正文同级。
        -->
        <div v-if="sessionReferences.length" class="doc-composer-references">
          <span
            v-for="item in sessionReferences"
            :key="item.sessionId"
            class="doc-composer-reference"
            :title="`${item.projectName} / ${item.title}`"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path
                d="M3 3.5h10M3 8h10M3 12.5h6"
                fill="none"
                stroke="currentColor"
                stroke-width="1.4"
                stroke-linecap="round"
              />
            </svg>
            <span class="doc-composer-reference-copy">
              <span class="doc-composer-reference-title">{{ item.title }}</span>
              <span class="doc-composer-reference-meta">
                {{ item.projectName }}
                <template v-if="item.messageCount">
                  · {{ t('document.sessionReferenceMessageCount', { count: item.messageCount }) }}
                </template>
              </span>
            </span>
            <button
              type="button"
              class="doc-composer-reference-remove"
              :title="t('document.sessionReferenceRemove')"
              :aria-label="t('document.sessionReferenceRemove')"
              :disabled="sending"
              @click.stop="removeSessionReference(item.sessionId)"
            >
              ×
            </button>
          </span>
        </div>

        <!-- 待发送附件预览：与 Ai-agent 的 Composer 同一套视觉（图片缩略图 / 文件卡片）。 -->
        <div v-if="pendingAttachments.length" class="doc-composer-attachments">
          <div
            v-for="item in pendingAttachments"
            :key="item.id"
            class="doc-composer-attachment"
            :class="[item.kind, `attachment-type-${attachmentType(item)}`]"
          >
            <img
              v-if="item.kind === 'image'"
              class="doc-composer-attachment-image"
              data-copyable-image="true"
              :src="attachmentPreviewSrc(item)"
              :alt="item.name"
              :title="item.name"
              @click="openAttachmentImage(item)"
            />
            <button
              v-else
              type="button"
              class="doc-composer-attachment-file"
              :title="item.name"
              @click="openAttachmentFile(item)"
            >
              <span class="doc-composer-attachment-mark" aria-hidden="true">{{ attachmentType(item) }}</span>
              <span class="doc-composer-attachment-copy">
                <span class="doc-composer-attachment-name">{{ item.name }}</span>
                <span class="doc-composer-attachment-meta">
                  {{ attachmentType(item).toUpperCase() }} · {{ formatBytes(item.size) }}
                </span>
              </span>
            </button>
            <button
              type="button"
              class="doc-composer-attachment-remove"
              :title="t('document.assistantRemoveAttachment')"
              :aria-label="t('document.assistantRemoveAttachment')"
              @click.stop="removeAttachment(item.id)"
            >
              ×
            </button>
          </div>
        </div>

        <!--
          `/` 弹出的快捷指令面板：三级（命令 → 项目 → 会话），向上弹出。
          结构对齐 Ai-agent 的 slash 面板（头部标题 + 搜索框 + 列表），
          容器贴在输入卡片上沿 —— 底栏在面板最底部，向下弹会被窗口裁掉。
        -->
        <Transition name="doc-menu-fade">
          <div
            v-if="sessionMenuOpen"
            class="doc-session-menu"
            role="dialog"
            :aria-label="t('document.slashCommandTitle')"
            @click.stop
          >
            <div class="doc-session-menu-head">
              <button
                v-if="sessionMenuView !== 'root'"
                type="button"
                class="doc-session-menu-back"
                :title="t('document.sessionReferenceBack')"
                :aria-label="t('document.sessionReferenceBack')"
                @click="backToSessionProjects"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
              <span class="doc-session-menu-title">
                <template v-if="sessionMenuView === 'root'">
                  {{ t('document.slashCommandTitle') }}
                </template>
                <template v-else-if="sessionMenuView === 'project'">
                  {{ t('document.sessionReferenceProjectTitle') }}
                </template>
                <template v-else>
                  {{ t('document.sessionReferenceSessionTitle') }}
                  <span v-if="sessionProject" class="doc-session-menu-scope">{{ sessionProject.name }}</span>
                </template>
              </span>
              <kbd>/</kbd>
            </div>
            <label class="doc-session-menu-search">
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path
                  fill="currentColor"
                  d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z"
                />
              </svg>
              <input
                ref="sessionSearchInputRef"
                v-model="sessionMenuSearch"
                type="search"
                :placeholder="sessionMenuView === 'project'
                  ? t('document.sessionReferenceSearchProject')
                  : sessionMenuView === 'session'
                    ? t('document.sessionReferenceSearchSession')
                    : t('document.assistantSlashSearchPlaceholder')"
                @keydown="handleSessionMenuKeydown"
              />
            </label>
            <div class="doc-session-menu-list">
              <p v-if="sessionMenuLoading && sessionMenuView !== 'root'" class="doc-session-menu-empty">
                {{ t('document.sessionReferenceLoading') }}
              </p>
              <p v-else-if="sessionMenuError" class="doc-session-menu-empty is-error">
                {{ sessionMenuError }}
              </p>
              <p
                v-else-if="!sessionMenuItems.length"
                class="doc-session-menu-empty"
              >
                {{ sessionMenuView === 'project'
                  ? t('document.sessionReferenceProjectEmpty')
                  : sessionMenuView === 'session'
                    ? t('document.sessionReferenceSessionEmpty')
                    : t('document.assistantSlashNoMatch') }}
              </p>
              <template v-else-if="sessionMenuView === 'root'">
                <button
                  v-for="(item, index) in filteredSessionRootItems"
                  :key="item.key"
                  type="button"
                  class="doc-session-menu-item"
                  :class="{ active: sessionMenuActiveIndex === index }"
                  @mouseenter="sessionMenuActiveIndex = index"
                  @click="openSessionProjectView()"
                >
                  <span class="doc-session-menu-item-title">{{ item.title }}</span>
                  <span class="doc-session-menu-item-desc">{{ item.desc }}</span>
                </button>
              </template>
              <template v-else-if="sessionMenuView === 'project'">
                <button
                  v-for="(project, index) in filteredSessionProjects"
                  :key="project.id"
                  type="button"
                  class="doc-session-menu-item"
                  :class="{ active: sessionMenuActiveIndex === index }"
                  @mouseenter="sessionMenuActiveIndex = index"
                  @click="enterSessionProject(project)"
                >
                  <span class="doc-session-menu-item-title">{{ project.name }}</span>
                  <span class="doc-session-menu-item-desc">{{ project.rootPath }}</span>
                </button>
              </template>
              <template v-else>
                <button
                  v-for="(meta, index) in filteredSessionMetas"
                  :key="meta.id"
                  type="button"
                  class="doc-session-menu-item"
                  :class="{ active: sessionMenuActiveIndex === index }"
                  :disabled="sessionRefPending"
                  @mouseenter="sessionMenuActiveIndex = index"
                  @click="applySessionReference(meta)"
                >
                  <span class="doc-session-menu-item-title">{{ sessionTitleOf(meta) }}</span>
                  <span class="doc-session-menu-item-desc">
                    <span>{{ t('document.sessionReferenceMessageCount', { count: meta.messageCount }) }}</span>
                    <span v-if="formatSessionTime(meta.updatedAt)">· {{ formatSessionTime(meta.updatedAt) }}</span>
                  </span>
                </button>
              </template>
            </div>
            <p class="doc-session-menu-foot">{{ t('document.sessionReferenceHint') }}</p>
          </div>
        </Transition>

        <textarea
          ref="composerInputRef"
          v-model="draft"
          class="doc-composer-input"
          :placeholder="t('document.assistantPlaceholder')"
          :disabled="!hasDocument"
          @keydown="onKeydown"
          @paste="onPaste"
        />
        <div class="doc-composer-actions">
          <div class="doc-composer-actions-left">
            <button
              type="button"
              class="doc-attach-btn"
              :title="t('document.assistantAttach')"
              :aria-label="t('document.assistantAttach')"
              :disabled="!hasDocument || sending"
              @click="triggerFilePick"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path
                  d="M10.7 4.1 5.9 8.9a1.7 1.7 0 0 0 2.4 2.4l4.8-4.8a3.1 3.1 0 1 0-4.4-4.4L3.7 8.2a4.5 4.5 0 0 0 6.4 6.4l4.1-4.1"
                />
              </svg>
            </button>
            <button
              type="button"
              class="doc-attach-btn doc-slash-btn"
              :class="{ active: sessionMenuOpen }"
              :title="t('document.assistantSlashHint')"
              :aria-label="t('document.assistantSlashHint')"
              :disabled="!hasDocument || sending"
              @click.stop="sessionMenuOpen ? closeSessionMenu() : openSessionMenu()"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M9.6 3 6.4 13" />
              </svg>
            </button>
            <div class="doc-assistant-model">
            <button
              type="button"
              class="doc-assistant-model-btn"
              :disabled="!models.length"
              @click.stop="modelMenuOpen = !modelMenuOpen"
            >
              <span>{{ activeModelName }}</span>
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4.5 6.5 8 10l3.5-3.5" /></svg>
            </button>
            <Transition name="doc-menu-fade">
              <div v-if="modelMenuOpen" class="doc-assistant-model-menu">
                <button
                  v-for="option in models"
                  :key="option.id"
                  type="button"
                  class="doc-assistant-model-item"
                  :class="{ active: option.id === modelId }"
                  @click="pickModel(option.id)"
                >
                  <span>{{ option.name }}</span>
                  <small v-if="option.active">{{ t('document.assistantModel') }}</small>
                </button>
              </div>
            </Transition>
            </div>
          </div>

          <button
            v-if="sending"
            type="button"
            class="doc-send-btn doc-send-btn-stop"
            @click="stop"
          >
            {{ t('document.assistantStop') }}
          </button>
          <button
            v-else
            type="button"
            class="doc-send-btn"
            :disabled="stopping || !hasDocument || (!draft.trim() && !pendingAttachments.length && !sessionReferences.length)"
            @click="send()"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="M2.4 8 13.6 3 9.6 13l-1.4-4Z" />
            </svg>
          </button>
        </div>
      </div>

      <input
        ref="fileInputRef"
        type="file"
        class="doc-composer-file-input"
        multiple
        :disabled="!hasDocument || sending"
        @change="onFilesSelected"
      />
    </footer>
  </aside>
</template>

<style scoped>
.doc-assistant {
  /* 相对定位：拖拽悬停提示与搜索浮层都靠它做定位上下文。 */
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--surface);
}

/*
 * 头部同时是搜索条浮层的定位上下文。
 *
 * `z-index` 必须加：消息区是头部 DOM 之后的兄弟，不抬层的话后绘制的消息区
 * 会盖住头部下沿的搜索条（`position: absolute` 只解决定位、不解决层序）。
 */
.doc-assistant-head {
  position: relative;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.6rem 0.8rem;
  border-bottom: 1px solid var(--border);
}

.doc-assistant-title {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 800;
}

.doc-assistant-title svg {
  width: 0.95rem;
  height: 0.95rem;
  fill: none;
  stroke: var(--primary-hover);
  stroke-width: 1.3;
  stroke-linejoin: round;
}

.doc-assistant-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
}

.doc-assistant-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.6rem;
  height: 1.6rem;
  padding: 0;
  border: none;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-faint);
}

.doc-assistant-icon:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

.doc-assistant-icon.active {
  background: rgba(184, 149, 106, 0.18);
  color: var(--primary-hover);
}

/* 搜索条浮层：绝对定位到头部下沿，**占位为 0**，不推动消息区。 */
.doc-assistant-search {
  position: absolute;
  top: 100%;
  left: 0.7rem;
  right: 0.7rem;
  z-index: 21;
  padding-top: 0.45rem;
}

.doc-assistant-search :deep(.text-search) {
  display: flex;
  width: 100%;
  /* 浮在消息之上，底色必须是不透明的，否则正文会透过来 */
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

/* 面板窄：输入框吃掉剩余宽度即可，不该按左右两侧的固定宽度去挤。 */
.doc-assistant-search :deep(.text-search-input) {
  flex: 1;
  width: auto;
}

.doc-assistant-icon:disabled {
  opacity: 0.4;
}

.doc-assistant-icon svg {
  width: 0.9rem;
  height: 0.9rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-assistant-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0.75rem 0.8rem 1rem;
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.doc-assistant-context {
  padding: 0.55rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: 0.7rem;
  background: var(--bg-base);
}

.doc-assistant-context-head {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 700;
}

.doc-assistant-context-head em {
  margin-left: auto;
  font-style: normal;
}

.doc-assistant-context-head svg {
  width: 0.8rem;
  height: 0.8rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.3;
  stroke-linejoin: round;
}

.doc-assistant-context strong {
  display: block;
  margin-top: 0.25rem;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-assistant-context strong.is-untitled {
  color: var(--text-faint);
  font-weight: 500;
}

.doc-assistant-empty {
  margin: 0.8rem 0.2rem;
  color: var(--text-faint);
  font-size: var(--text-sm);
  line-height: 1.7;
}

.doc-msg {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  /*
   * 底部预留浮层操作的高度。
   *
   * 这里的消息没有时间戳行（Ai-agent 是靠时间戳那一行来承载按钮、避免压住正文），
   * 所以自己留一条空槽位：按钮恰好从正文下沿开始向下排布，正文永远不会被盖住。
   * 取值与 .doc-msg-actions 的 bottom 联动：两者之差 = 按钮高度。
   */
  padding-bottom: 1.2rem;
}

.doc-msg-user {
  align-items: flex-end;
}

/*
 * 消息卡片浮层操作（复制 / 删除）：默认透明，hover 或键盘聚焦时出现。
 * 与 Ai-agent 的 ChatMessageList 保持同一套视觉，用户在两处的心智一致。
 *
 * `bottom: 0`：按钮正好落在上面预留的 padding 槽位里（按钮高度 ≈ 1.1rem），
 * 既不压正文，也不侵占下一条消息前的间距。
 * 按钮是 .doc-msg 的子元素，padding 区域仍属于该元素的命中范围，
 * 因此鼠标从正文移向按钮的途中不会丢失 hover。
 */
.doc-msg-actions {
  position: absolute;
  right: 0;
  bottom: 0;
  z-index: 3;
  display: flex;
  gap: 0.3rem;
  opacity: 0;
  transform: translateY(-2px);
  pointer-events: none;
  transition:
    opacity 0.14s ease,
    transform 0.14s ease;
}

.doc-msg:hover .doc-msg-actions,
.doc-msg:focus-within .doc-msg-actions {
  opacity: 1;
  transform: translateY(0);
  pointer-events: auto;
}

.doc-msg-action {
  display: inline-flex;
  align-items: center;
  gap: 0.24rem;
  padding: 0.2rem 0.46rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.94);
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 600;
  box-shadow: var(--shadow-raised-sm);
}

.doc-msg-action:hover {
  color: var(--primary-hover);
  background: var(--surface);
  border-color: rgba(184, 149, 106, 0.36);
}

.doc-msg-action.is-danger:hover {
  color: var(--danger);
  background: var(--danger-light);
  border-color: rgba(199, 91, 91, 0.3);
}

.doc-msg-action svg {
  width: 0.72rem;
  height: 0.72rem;
}

/* 用户消息里的附件：与输入区预览同一套配色，尺寸略大（这里是回看内容）。 */
.doc-msg-attachments {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.4rem;
  max-width: 92%;
}

/*
 * 用户消息上「引用了哪些 agent 会话」的只读标签。
 *
 * 右对齐（用户消息整列都是右对齐），配色与输入框上方的可移除标签一致：
 * 同一个东西在「待发送」与「已发出」两处的视觉应该对得上。
 */
.doc-msg-references {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.3rem;
  max-width: 92%;
}

.doc-msg-reference {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  max-width: 100%;
  padding: 0.12rem 0.4rem;
  border: 1px solid rgba(52, 92, 154, 0.24);
  border-radius: 999px;
  background: rgba(52, 92, 154, 0.07);
  color: #345c9a;
  font-size: 10px;
  font-weight: 700;
}

.doc-msg-reference > svg {
  flex: 0 0 auto;
  width: 0.7rem;
  height: 0.7rem;
}

.doc-msg-reference-title {
  overflow: hidden;
  max-width: 12rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-msg-reference-project {
  overflow: hidden;
  max-width: 8rem;
  color: rgba(52, 92, 154, 0.66);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-msg-attachment {
  --attachment-accent: #64748b;
  --attachment-soft: #f1f5f9;
  --attachment-border: rgba(100, 116, 139, 0.3);
  flex: none;
  overflow: hidden;
  border: 1px solid var(--attachment-border);
  border-radius: 7px;
  background: #fff;
  box-shadow: 0 2px 8px rgba(52, 58, 68, 0.08);
}

.doc-msg-attachment-image {
  display: block;
  width: 108px;
  height: 84px;
  object-fit: cover;
  cursor: zoom-in;
}

.doc-msg-attachment-file {
  display: grid;
  grid-template-columns: 2rem minmax(0, 1fr);
  align-items: center;
  gap: 0.45rem;
  width: 172px;
  height: 60px;
  padding: 0.4rem 0.55rem;
  border: 0;
  border-radius: 0;
  background: linear-gradient(135deg, #fff 52%, var(--attachment-soft));
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.doc-msg-attachment-file:hover {
  transform: none;
}

.doc-msg-attachment-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2.4rem;
  border: 1px solid var(--attachment-border);
  border-radius: 4px;
  background: var(--attachment-soft);
  color: var(--attachment-accent);
  font-size: 8.5px;
  font-weight: 950;
  text-transform: uppercase;
}

.doc-msg-attachment-copy {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  min-width: 0;
}

.doc-msg-attachment-name {
  overflow: hidden;
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 700;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-msg-attachment-meta {
  overflow: hidden;
  color: var(--attachment-accent);
  font-size: 9px;
  font-weight: 850;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-msg-bubble {
  max-width: 92%;
  padding: 0.45rem 0.7rem;
  border-radius: 0.75rem 0.75rem 0.2rem 0.75rem;
  background: rgba(184, 149, 106, 0.18);
  color: var(--text);
  font-size: var(--text-sm);
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}

.doc-msg-text {
  color: var(--text-reading);
  font-size: var(--text-sm);
  line-height: 1.72;
  word-break: break-word;
}

.doc-msg-text :deep(p) {
  margin: 0.4rem 0;
}

/* 消息里的外链：与项目其它 Markdown 区域保持同一套链接样式。 */
.doc-msg-text :deep(a) {
  color: var(--text-link);
  text-decoration: none;
  cursor: pointer;
  font-weight: 650;
  border-bottom: 1px solid rgba(143, 107, 66, 0.28);
  transition: color 0.15s, border-color 0.15s;
}

.doc-msg-text :deep(a:not([href])) {
  cursor: auto;
}

.doc-msg-text :deep(a:hover) {
  color: var(--text-link-hover);
  border-bottom-color: var(--text-link-hover);
}

.doc-msg-text :deep(ul),
.doc-msg-text :deep(ol) {
  padding-left: 1.2rem;
  margin: 0.4rem 0;
}

.doc-msg-text :deep(code) {
  padding: 0.06rem 0.28rem;
  border-radius: 0.3rem;
  background: var(--code-bg);
  color: var(--code-text);
  font-family: var(--font-mono);
  font-size: 0.88em;
  display: inline-block;
  white-space: pre-wrap;
  word-break: break-word;
}

.doc-msg-text :deep(h1),
.doc-msg-text :deep(h2),
.doc-msg-text :deep(h3) {
  margin: 0.6rem 0 0.3rem;
  font-size: var(--text-md);
  font-weight: 800;
}

.doc-msg-thinking {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--text-sm);
}

.doc-reasoning-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.15rem 0.45rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 700;
}

.doc-reasoning-body {
  max-height: 14rem;
  margin: 0.4rem 0 0;
  padding: 0.5rem 0.6rem;
  overflow-y: auto;
  border-radius: 0.55rem;
  background: var(--bg-base);
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 0.72rem;
  line-height: 1.6;
  white-space: pre-wrap;
}

.doc-msg-docblock {
  border: 1px solid var(--border-strong);
  border-radius: 0.7rem;
  overflow: hidden;
  background: var(--surface-raised);
}

.doc-msg-docblock-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.35rem 0.55rem;
  border-bottom: 1px solid var(--border);
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 700;
}

/*
 * 生成中的文档块：与最终卡片同形，但**更弱**——
 * 它是预览，不该看起来和落库后的结果一样权威。
 * 虚线边框 + 呼吸态文字，让「还在写」这件事一眼可见。
 */
.doc-msg-docblock.is-streaming {
  border-style: dashed;
  background: var(--bg-base);
}

.doc-msg-docblock-live {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  color: var(--primary-hover);
  font-weight: 800;
}

.doc-msg-docblock-live::before {
  content: '';
  width: 0.34rem;
  height: 0.34rem;
  border-radius: 999px;
  background: currentColor;
  animation: doc-live-pulse 1.1s ease-in-out infinite;
}

@keyframes doc-live-pulse {
  0%,
  100% {
    opacity: 0.35;
  }
  50% {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .doc-msg-docblock-live::before {
    animation: none;
  }
}

.doc-msg-docblock-actions button {
  padding: 0.1rem 0.4rem;
  border: 1px solid var(--border);
  border-radius: 0.4rem;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.doc-msg-docblock-actions button:hover {
  color: var(--primary-hover);
}

.doc-msg-docblock-body {
  max-height: 18rem;
  margin: 0;
  padding: 0.6rem 0.7rem;
  overflow: auto;
  color: var(--text-reading);
  font-family: var(--font-mono);
  font-size: 0.74rem;
  line-height: 1.65;
  white-space: pre-wrap;
}

/*
 * 卡片底部：一句确认问句 + 一枚「确定」。
 *
 * 旧版是两个并排的操作按钮（应用 / 追加），现在收敛成一个确认动作；
 * 问句靠左、按钮靠右，窄面板下也不会挤成两行。
 */
.doc-msg-docblock-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.45rem 0.55rem;
  border-top: 1px solid var(--border);
}

.doc-apply-question {
  min-width: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

.doc-apply-btn {
  flex: 0 0 auto;
  padding: 0.28rem 0.75rem;
  border: 1px solid var(--primary-ring);
  border-radius: 0.5rem;
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 800;
}

.doc-apply-btn:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.24);
}

.doc-apply-btn:disabled {
  opacity: 0.5;
}

/*
 * 确认那一行的右侧动作簇：左边「查看变动」，右边「确定」。
 *
 * 与左侧的问句用 space-between 排布（.doc-msg-docblock-foot），这一簇自己用
 * `flex: 0 0 auto` 站定右端 —— 面板最窄只有 280px，问句先让位、动作不被压缩。
 */
.doc-apply-actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

/*
 * 「查看变动」：描边式，视觉上比「确定」弱一档。
 *
 * 它是**只读**的预览入口，不该和「真的改正文」的「确定」抢注意力；
 * 用主色描边 + hover 加深，既有存在感（用户得看得见才谈得上先看一眼），
 * 又不至于让两个填充按钮并排打架。
 */
.doc-apply-preview-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.24rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
  white-space: nowrap;
}

.doc-apply-preview-toggle:hover,
.doc-apply-preview-toggle.active {
  border-color: var(--primary-ring);
  color: var(--primary-hover);
}

.doc-apply-preview-toggle.active {
  background: rgba(184, 149, 106, 0.12);
}

/* 「+n −m」：等宽字体对齐数字，与已应用后的改动摘要同一套字号。 */
.doc-apply-preview-stat {
  color: var(--text-faint);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--text-xs);
  font-weight: 700;
}

/*
 * 预览明细：复用 .doc-changes 的列表外形，但它是**卡片内部**的一段，不是独立面板，
 * 所以去掉圆角/底色那一层「面板感」，只留分隔线。
 */
.doc-changes.is-preview {
  background: var(--bg-base);
}

/*
 * 已应用状态：不再有「确定」，改为一句结果摘要 + 可展开的改动入口。
 *
 * 与未应用时的 .doc-msg-docblock-foot 同为一条底栏，只在语义上换掉右侧动作 ——
 * 视觉高度一致，消息卡片不会因为「点过一次确定」而跳一下。
 */
.doc-msg-docblock-foot.is-applied {
  justify-content: flex-start;
  gap: 0.45rem;
}

.doc-applied-tag {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  padding: 0.1rem 0.4rem;
  border-radius: 0.4rem;
  background: rgba(21, 128, 61, 0.12);
  color: #15803d;
  font-size: var(--text-xs);
  font-weight: 800;
  margin-right: 5px;
  margin-bottom: 3px;
}

.dat-tip {
  font-size: 10px;
  color: var(--text-muted);
}

.doc-applied-stat {
  min-width: 0;
  color: var(--text-muted);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--text-xs);
  font-weight: 700;
}

.doc-changes-toggle {
  flex: 0 0 auto;
  margin-left: auto;
  padding: 0.18rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

.doc-changes-toggle:hover {
  color: var(--primary-hover);
}

/*
 * 撤销那一行：独占面板底部的一条。
 *
 * 与「查看改动」那一行分开，是因为底栏在面板最窄（280px）时已经排了
 * 「已应用 + 改动 n + 查看改动」，再塞一枚按钮必然溢出。
 */
.doc-changes-undo-row {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.4rem 0.55rem;
  border-top: 1px solid var(--border);
}

.doc-changes-undo-label {
  min-width: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

/*
 * 撤销：底栏右侧的一枚小按钮，视觉上比「查看改动」**更弱一档**。
 *
 * 改动明细是只读信息，撤销会真的改写正文 —— 按钮不该比「查看改动」更抢眼，
 * 用描边式（无底色）+ hover 才显出危险色，降低误点。
 */
.doc-changes-undo {
  flex: 0 0 auto;
  margin-left: auto;
  padding: 0.18rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

.doc-changes-undo:hover:not(:disabled) {
  border-color: rgba(199, 91, 91, 0.4);
  color: var(--danger);
}

.doc-changes-undo:disabled {
  opacity: 0.5;
}

/**
 * 「已撤销」：与「已应用」标签同一枚外形，只换配色。
 *
 * 用灰而不是绿 —— 绿色在这个面板里一直是「内容已经写回正文」的意思，
 * 撤销过的改动恰恰相反。
 */
.doc-changes-undone {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  margin-left: auto;
  padding: 0.1rem 0.4rem;
  border-radius: 0.4rem;
  background: rgba(100, 116, 139, 0.14);
  color: #596579;
  font-size: var(--text-xs);
  font-weight: 800;
}

/*
 * 改动明细列表。
 *
 * 行内容用等宽字体并保留空白：Markdown 的缩进（列表层级、代码块）本身就是信息，
 * 折叠掉就没法判断「这一处到底改了哪一层」。
 */
.doc-changes {
  margin: 0;
  padding: 0.5rem 0.55rem 0.55rem;
  border-top: 1px solid var(--border);
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  max-height: 20rem;
  overflow: auto;
}

.doc-change {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.doc-change-line {
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 800;
}

.doc-change-rows {
  display: flex;
  flex-direction: column;
  border-radius: 0.4rem;
  overflow: hidden;
}

.doc-change-row {
  display: flex;
  gap: 0.3rem;
  margin: 0;
  padding: 0.1rem 0.35rem;
  font-family: var(--font-mono);
  font-size: 0.72rem;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.doc-change-row.is-removed {
  background: rgba(185, 28, 28, 0.08);
  color: #b91c1c;
}

.doc-change-row.is-added {
  background: rgba(21, 128, 61, 0.09);
  color: #15803d;
}

.doc-change-mark {
  flex: 0 0 auto;
  width: 0.6rem;
  font-weight: 800;
  opacity: 0.75;
}

.doc-change-more {
  color: var(--text-faint);
  font-size: var(--text-xs);
}

/*
 * 改动面板：挂在助手消息末尾的一张小卡片。
 *
 * 与文档块卡片同形（边框 / 圆角 / 底栏），让「已应用 + 改动明细」读起来是
 * 这条回复的一个结论，而不是一段漂在消息里的散落文字。
 * 它自带底栏（复用 .doc-msg-docblock-foot.is-applied），所以这里只给外形。
 */
.doc-changes-panel {
  align-self: stretch;
  overflow: hidden;
  border: 1px solid var(--border-strong);
  border-radius: 0.7rem;
  background: var(--surface-raised);
}

/* 面板内的底栏是卡片顶部那条，不需要再画一条上边框。 */
.doc-changes-panel > .doc-msg-docblock-foot {
  border-top: none;
}

/*
 * 底栏上沿：一条 5px 的透明拖拽带（hover 时显出主色细线）。
 *
 * 与 AgentPanel 的 `.composer-resizer` 同构 —— 手势与视觉一致，用户在两个模块里
 * 的心智不用重学。高度给足 5px：1px 的线看着更精致，但拖拽命中区太窄，
 * 实测很难按中（用户反馈过「拖不动」）。
 *
 * 上边框由本元素提供（而不是 `.doc-assistant-foot`）：拖动时高亮的是这条线，
 * 让它同时承担分隔线职责，横线位置与实际边界才是同一条。
 */
.doc-assistant-foot-resizer {
  flex: 0 0 auto;
  height: 5px;
  cursor: row-resize;
  touch-action: none;
  background: transparent;
  border-top: 1px solid var(--border);
  position: relative;
  z-index: 12;
}

.doc-assistant-foot-resizer::after {
  content: '';
  position: absolute;
  top: -1px;
  left: 0;
  width: 100%;
  height: 2px;
  border-radius: 999px;
  background: transparent;
  transition: background var(--transition-fast);
}

.doc-assistant-foot-resizer:hover::after,
.doc-assistant-foot-resizer:active::after {
  background: rgba(184, 149, 106, 0.78);
}

.doc-assistant-foot {
  /*
   * 内联 min-height 由拖拽给出（见 startFootResize）；这里只负责内边距与底色。
   *
   * `display: flex` 是「拖拽时输入框撑满」所必需的：底栏被拉高后，多出来的
   * 高度要落到 `.doc-composer` 身上（见下），而 flex 属性只对 flex 容器的
   * 直接子项生效 —— 底栏还是普通块级盒时，`.doc-composer` 的 `flex: 1 1 auto`
   * 完全不参与计算，卡片永远停在内容高度上，下方留一片空白。
   */
  display: flex;
  flex-direction: column;
  background: var(--surface);
  padding: 0.55rem 0.7rem 0.65rem;
  /*
   * 刻意不设 overflow：模型下拉菜单是「向上弹」的（`.doc-assistant-model-menu`
   * 用 `bottom: 100%` 定位到输入卡片之上），一旦在这里裁剪就会被切掉一半。
   * 底栏也不需要靠它兜底 —— 内联的是 min-height，内容多了它自己长高。
   */
}

.doc-quick-actions {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  flex-wrap: wrap;
  /* 固有高度，不参与伸缩：底栏多出来的高度全部让给输入卡片。 */
  flex: 0 0 auto;
  margin-bottom: 0.5rem;
}

.doc-quick-label {
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 700;
}

.doc-quick-chip {
  padding: 0.2rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.doc-quick-chip:hover:not(:disabled) {
  border-color: var(--primary-ring);
  color: var(--primary-hover);
}

.doc-composer {
  /*
   * 输入卡片吃掉底栏剩余高度（快捷指令那一行是固有高度，不参与伸缩）：
   * 拖拽横线把底栏拉高时，多出来的高度落在这里 —— 文字域跟着变高，
   * 而不是在输入卡片下方留一片空白。
   *
   * `flex: 1 1 auto` + `min-height: 0`：内容比卡片高时（贴了截图、加了附件）
   * 底栏仍会被撑开（底栏是 min-height 语义），卡片自身不裁剪内容；
   * 底栏拉得比内容高时卡片才伸展，两个方向都不冲突。
   *
   * 注意这会让卡片**不再是**「贴着内容高度的等宽块」：它现在是一条可伸缩的行。
   * 因此下面的 textarea 必须显式 `height: 100%`（textarea 不会自己填满父元素），
   * 否则卡片变高了、可打字的区域还是两三行，看着就像「输入框没跟着长」。
   */
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  /*
   * 相对定位：`/` 引用会话的菜单用 `bottom: 100%` 贴在卡片上沿向上弹，
   * 定位上下文必须是这张卡片（不能是 footer —— 那会把菜单推到快捷指令上方）。
   */
  position: relative;
  border: 1px solid var(--border-strong);
  border-radius: 0.75rem;
  background: var(--surface-raised);
}

/*
 * 待发送附件预览。
 *
 * 视觉对齐 Ai-agent 的 Composer：图片是缩略图，文件是「角标 + 文件名 + 大小」卡片，
 * 右上角统一一枚移除按钮（面板更窄，所以尺寸比 Ai-agent 小一号）。
 */
.doc-composer-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  padding: 0.5rem 0.5rem 0;
}

/*
 * 已引用的 agent 会话标签。
 *
 * 与附件预览同一块区域（输入卡片内、文字域之上），但视觉刻意区分：
 * 附件是「图 / 文件」，引用是「一段会话记录」—— 用一枚列表图标 + 两级文案
 * （标题 + 项目名 / 消息数），用户一眼能看出这条不是附件而是上下文。
 */
.doc-composer-references {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
  padding: 0.45rem 0.5rem 0;
}

.doc-composer-reference {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  max-width: 100%;
  padding: 0.2rem 0.3rem 0.2rem 0.4rem;
  border: 1px solid rgba(52, 92, 154, 0.26);
  border-radius: 0.5rem;
  background: rgba(52, 92, 154, 0.08);
  color: #345c9a;
}

.doc-composer-reference > svg {
  flex: 0 0 auto;
  width: 0.8rem;
  height: 0.8rem;
}

.doc-composer-reference-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.25;
}

.doc-composer-reference-title {
  overflow: hidden;
  font-size: var(--text-xs);
  font-weight: 750;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-composer-reference-meta {
  overflow: hidden;
  color: rgba(52, 92, 154, 0.72);
  font-size: 9px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-composer-reference-remove {
  flex: 0 0 auto;
  padding: 0 0.2rem;
  border: none;
  background: transparent;
  color: rgba(52, 92, 154, 0.65);
  font-size: var(--text-xs);
  line-height: 1;
  cursor: pointer;
}

.doc-composer-reference-remove:hover:not(:disabled) {
  color: var(--danger);
}

.doc-composer-reference-remove:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

/*
 * `/` 弹出的引用会话菜单。
 *
 * `bottom: 100%` 贴着输入卡片上沿向上弹 —— 与 `.doc-assistant-model-menu` 同款，
 * 底栏在面板最底部，向下弹会被窗口裁掉。
 */
.doc-session-menu {
  position: absolute;
  left: 0.4rem;
  right: 0.4rem;
  bottom: calc(100% + 0.35rem);
  z-index: 12;
  display: flex;
  flex-direction: column;
  /*
   * 兜底高度；实际可用高度由 syncSessionMenuHeight 按「卡片上沿到面板上沿」算出
   * 并写成内联 max-height（底栏被拖低 / 窗口变矮时也不会顶出面板被裁掉）。
   */
  max-height: 19rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 0.75rem;
  background: rgba(255, 255, 255, 0.98);
  box-shadow:
    0 16px 40px rgba(82, 68, 52, 0.14),
    0 4px 12px rgba(82, 68, 52, 0.07);
  backdrop-filter: blur(14px);
  animation: doc-session-menu-in 0.14s ease-out;
}

@keyframes doc-session-menu-in {
  from {
    opacity: 0;
    transform: translateY(4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.doc-session-menu-head {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.45rem 0.55rem 0.3rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
}

.doc-session-menu-back {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.1rem;
  height: 1.1rem;
  padding: 0;
  border: none;
  border-radius: 0.3rem;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.doc-session-menu-back:hover {
  background: rgba(158, 142, 122, 0.14);
  color: var(--text);
}

.doc-session-menu-back svg {
  width: 0.8rem;
  height: 0.8rem;
}

.doc-session-menu-title {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-session-menu-scope {
  overflow: hidden;
  color: var(--text-faint);
  font-weight: 700;
  text-overflow: ellipsis;
}

.doc-session-menu-head kbd {
  margin-left: auto;
  padding: 0 0.25rem;
  border: 1px solid rgba(158, 142, 122, 0.24);
  border-radius: 0.25rem;
  background: rgba(250, 247, 241, 0.9);
  color: var(--text-faint);
  font-family: var(--font-input);
  font-size: 10px;
  line-height: 1.35;
}

.doc-session-menu-search {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  margin: 0 0.55rem 0.35rem;
  padding: 0.25rem 0.4rem;
  border: 1px solid rgba(158, 142, 122, 0.2);
  border-radius: 0.45rem;
  background: rgba(250, 247, 241, 0.7);
}

.doc-session-menu-search svg {
  flex: 0 0 auto;
  width: 0.75rem;
  height: 0.75rem;
  color: var(--text-faint);
}

.doc-session-menu-search input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text);
  font-family: var(--font-input);
  font-size: var(--text-xs);
  outline: none;
}

.doc-session-menu-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 0 0.35rem;
}

.doc-session-menu-item {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  width: 100%;
  padding: 0.32rem 0.45rem;
  border: none;
  border-radius: 0.45rem;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.doc-session-menu-item:hover,
.doc-session-menu-item.active {
  background: rgba(184, 149, 106, 0.14);
}

.doc-session-menu-item:disabled {
  opacity: 0.55;
  cursor: progress;
}

.doc-session-menu-item-title {
  overflow: hidden;
  color: var(--text);
  font-size: var(--text-xs);
  font-weight: 750;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-session-menu-item-desc {
  display: flex;
  gap: 0.25rem;
  overflow: hidden;
  color: var(--text-faint);
  font-size: 10px;
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-session-menu-empty {
  margin: 0;
  padding: 0.6rem 0.5rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  line-height: 1.5;
}

.doc-session-menu-empty.is-error {
  color: var(--danger);
}

.doc-session-menu-foot {
  margin: 0;
  padding: 0.3rem 0.55rem 0.4rem;
  border-top: 1px solid rgba(158, 142, 122, 0.12);
  color: var(--text-faint);
  font-size: 10px;
  line-height: 1.4;
}


.doc-composer-attachment {
  --attachment-accent: #64748b;
  --attachment-soft: #f1f5f9;
  --attachment-border: rgba(100, 116, 139, 0.3);
  position: relative;
  flex: none;
  overflow: hidden;
  border: 1px solid var(--attachment-border);
  border-radius: 7px;
  background: #fff;
  box-shadow: 0 2px 8px rgba(52, 58, 68, 0.08);
}

.attachment-type-csv { --attachment-accent: #0f766e; --attachment-soft: #e6f6f3; --attachment-border: rgba(15, 118, 110, 0.28); }
.attachment-type-docx { --attachment-accent: #2563a9; --attachment-soft: #eaf2fb; --attachment-border: rgba(37, 99, 169, 0.28); }
.attachment-type-html { --attachment-accent: #c2410c; --attachment-soft: #fff0e8; --attachment-border: rgba(194, 65, 12, 0.28); }
.attachment-type-js { --attachment-accent: #8a6800; --attachment-soft: #fff7cf; --attachment-border: rgba(138, 104, 0, 0.3); }
.attachment-type-json { --attachment-accent: #6d4bb8; --attachment-soft: #f2edfc; --attachment-border: rgba(109, 75, 184, 0.28); }
.attachment-type-md { --attachment-accent: #176b87; --attachment-soft: #e9f6fa; --attachment-border: rgba(23, 107, 135, 0.28); }
.attachment-type-pdf { --attachment-accent: #c9363e; --attachment-soft: #fff0f1; --attachment-border: rgba(201, 54, 62, 0.28); }
.attachment-type-png { --attachment-accent: #a23b72; --attachment-soft: #fbeef5; --attachment-border: rgba(162, 59, 114, 0.28); }
.attachment-type-txt { --attachment-accent: #596579; --attachment-soft: #eef1f5; --attachment-border: rgba(89, 101, 121, 0.28); }
.attachment-type-xlsx { --attachment-accent: #287647; --attachment-soft: #e9f5ed; --attachment-border: rgba(40, 118, 71, 0.28); }

.doc-composer-attachment-image {
  display: block;
  width: 66px;
  height: 54px;
  object-fit: cover;
  cursor: zoom-in;
}

.doc-composer-attachment-file {
  display: grid;
  grid-template-columns: 1.7rem minmax(0, 1fr);
  align-items: center;
  gap: 0.4rem;
  width: 132px;
  height: 54px;
  padding: 0.34rem 1.3rem 0.34rem 0.4rem;
  border: 0;
  border-radius: 0;
  background: linear-gradient(135deg, #fff 52%, var(--attachment-soft));
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.doc-composer-attachment-file:hover {
  transform: none;
}

.doc-composer-attachment-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.7rem;
  height: 2.1rem;
  border: 1px solid var(--attachment-border);
  border-radius: 4px;
  background: var(--attachment-soft);
  color: var(--attachment-accent);
  font-size: 8px;
  font-weight: 950;
  text-transform: uppercase;
}

.doc-composer-attachment-copy {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
}

.doc-composer-attachment-name {
  overflow: hidden;
  color: var(--text-secondary);
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-composer-attachment-meta {
  overflow: hidden;
  color: var(--attachment-accent);
  font-size: 9px;
  font-weight: 850;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-composer-attachment-remove {
  position: absolute;
  z-index: 2;
  top: 0.15rem;
  right: 0.15rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.05rem;
  height: 1.05rem;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.72);
  color: #fff;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}

.doc-composer-attachment-remove:hover {
  background: rgba(15, 23, 42, 0.9);
}

.doc-composer-file-input {
  display: none;
}

/* 拖拽悬停提示：浮在面板上，不占布局（否则拖拽时消息区高度会跳）。 */
.doc-drop-hint {
  position: absolute;
  inset: 0.6rem;
  z-index: 30;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  border: 2px dashed var(--primary-ring);
  border-radius: 0.9rem;
  background: rgba(255, 252, 247, 0.86);
  backdrop-filter: blur(4px);
  color: var(--primary-hover);
  font-size: var(--text-sm);
  font-weight: 800;
  pointer-events: none;
}

.doc-drop-hint svg {
  width: 1.4rem;
  height: 1.4rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-drop-fade-enter-active,
.doc-drop-fade-leave-active {
  transition: opacity var(--transition-fast);
}

.doc-drop-fade-enter-from,
.doc-drop-fade-leave-to {
  opacity: 0;
}

.doc-composer-input {
  display: block;
  width: 100%;
  /* 显式撑满卡片（textarea 不会自己填满 flex 行）：底栏被拖高时可打字的区域跟着变高。 */
  height: 100%;
  /* 留给 2 行文字：底栏被拖到下限时输入卡片仍有两行可写，而不是缩成一条缝。 */
  min-height: 3.4rem;
  padding: 0.5rem 0.6rem 0.2rem;
  border: none;
  background: transparent;
  color: var(--text);
  font-family: var(--font-input);
  font-size: var(--text-sm);
  line-height: 1.6;
  resize: none;
}

.doc-composer-input:focus {
  outline: none;
}

.doc-composer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  padding: 0.3rem 0.45rem 0.45rem;
}

/* 左下角一簇：附件按钮 + 模型选择；右端留给发送 / 停止。 */
.doc-composer-actions-left {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  min-width: 0;
}

.doc-attach-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.6rem;
  height: 1.6rem;
  padding: 0;
  border: none;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-faint);
}

.doc-attach-btn svg {
  width: 0.9rem;
  height: 0.9rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.45;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-attach-btn:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

.doc-attach-btn:disabled {
  opacity: 0.4;
}

/*
 * `/` 快捷指令按钮：与附件按钮同形，但图标是斜杠本身 ——
 * 它是「输入框里敲 / 也能弹出同一个面板」的可发现入口。
 */
.doc-slash-btn svg {
  stroke-width: 1.7;
}

.doc-slash-btn.active {
  background: rgba(184, 149, 106, 0.18);
  color: var(--primary-hover);
}

.doc-assistant-model {
  position: relative;
  min-width: 0;
}

.doc-assistant-model-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  max-width: 11rem;
  padding: 0.15rem 0.4rem;
  border: none;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 700;
}

.doc-assistant-model-btn span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-assistant-model-btn svg {
  width: 0.75rem;
  height: 0.75rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-assistant-model-btn:hover:not(:disabled) {
  color: var(--primary-hover);
}

.doc-assistant-model-menu {
  position: absolute;
  bottom: calc(100% + 0.3rem);
  left: 0;
  z-index: 30;
  min-width: 18rem;
  max-height: 16rem;
  overflow-y: auto;
  padding: 0.25rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.65rem;
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.doc-assistant-model-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1.5rem;
  width: 100%;
  min-height: 2.5rem;
  padding: 0.3rem 0.45rem;
  border: none;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  text-align: left;
  margin: 3px 0;
}

.doc-assistant-model-item.active {
  background: rgba(184, 149, 106, 0.16);
  color: var(--text-heading);
}

.doc-assistant-model-item small {
  color: var(--text-faint);
  font-size: var(--text-xs);
}

.doc-send-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.3rem;
  min-width: 2rem;
  height: 1.8rem;
  padding: 0 0.55rem;
  border: none;
  border-radius: 0.6rem;
  background: linear-gradient(135deg, #d9a65b, #b98545);
  color: #fffaf5;
  font-size: var(--text-xs);
  font-weight: 800;
}

.doc-send-btn:disabled {
  background: rgba(184, 149, 106, 0.28);
  color: rgba(255, 255, 255, 0.7);
}

.doc-send-btn svg {
  width: 0.95rem;
  height: 0.95rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-send-btn-stop {
  background: rgba(199, 91, 91, 0.14);
  color: var(--danger);
}

.doc-menu-fade-enter-active,
.doc-menu-fade-leave-active {
  transition: opacity var(--transition-fast), transform var(--transition-fast);
}

.doc-menu-fade-enter-from,
.doc-menu-fade-leave-to {
  opacity: 0;
  transform: translateY(4px);
}
</style>

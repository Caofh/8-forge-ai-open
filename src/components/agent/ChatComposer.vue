<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useToast } from "@/composables/useToast";
import { bridge } from "@/bridge";
import type { AgentConfig, ModelProfile, ModelReasoningEffort, SlashChipMeta, TokenUsage } from '@shared/agents/types'
import type { AgentTrustDepth } from '@shared/agents/types'
import { AgentErrors } from '@shared/agents/errors'
import { DEFAULT_MODEL_CONTEXT_LENGTH, modelDisplayName } from '@shared/agents/types'
import type { PendingAttachment } from '@/utils/attachments'
import { splitPathSegments } from '@/utils/path-compat'
import { attachmentFileType, formatBytes } from '@shared/agents/attachments'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import WebviewDomContextPreviewModal from '@/components/agent/WebviewDomContextPreviewModal.vue'
import CommonPromptsControl from '@/components/agent/CommonPromptsControl.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import type {
  GitCommitGenerationOptions,
  GitCommitLanguage,
  GitCommitPrefix,
  GitCommitShortcutPayload,
  SlashCommandChip,
  SlashDirItem,
  SlashDocumentItem,
  SlashMcpItem,
  SlashSessionItem,
  SlashSessionProjectItem,
  SlashSkillItem,
  SlashWorkflowItem,
} from './chat-composer-types'
import { toPlainSlashChipMeta } from '@shared/agents/types'
import { describeWorkflow } from '@shared/workflow/describe'
import { buildSessionReference } from '@shared/documents/session-reference'
import type { DocumentSpaceNode } from '@shared/documents/types'
import { translateSessionTitle } from '@/i18n/utils/translate'

const input = defineModel<string>({ required: true })

const props = defineProps<{
  pendingAttachments: PendingAttachment[]
  config: AgentConfig
  activeModel: ModelProfile | null
  tokenUsage?: TokenUsage
  currentRoundTokenUsage?: TokenUsage
  contextTokenUsage?: TokenUsage
  /** 当前会话所有消息 content 字符串长度总和，用于动态计算上下文使用率 */
  contextContentLength?: number
  isPending: boolean
  canSend: boolean
  disabled?: boolean
  hideModelPicker?: boolean
  /** CLI 终端模式：隐藏 Agent 专属状态栏控件（信任/令牌/上下文/思考深度/模型切换） */
  cliMode?: boolean
  enableSlashCommands?: boolean
  gitBranches?: string[]
  localGitBranches?: string[]
  currentGitBranch?: string
  projectRootPath?: string
  projectId?: string
  projectName?: string
  commonPrompts?: import('@shared/agents/types').ProjectCommonPrompt[]
  showGitBranchOperations?: boolean
  gitBranchActionLoading?: boolean
  attachmentPreviewSrc: (item: PendingAttachment) => string
  /** 当前项目生效的 Skill（含全局 + 项目），用于 slash 命令选择 */
  slashSkills?: SlashSkillItem[]
  /** 当前项目生效的 MCP 服务（含全局 + 项目），用于 slash 命令选择 */
  slashMcpServers?: SlashMcpItem[]
  /** 工作区根路径，slash 命令文件选择器基于它逐层浏览 */
  slashWorkspaceRoot?: string
  /** 同一项目并发限制：非空时禁用发送按钮，并在悬浮时展示该提示 */
  sendBlockedReason?: string
}>()

const emit = defineEmits<{
  send: [slashChips?: SlashChipMeta[]]
  stop: []
  'height-change': [height: number]
  'trust-depth-change': [trustDepth: AgentTrustDepth]
  'reasoning-effort-change': [effort: ModelReasoningEffort]
  'switch-model': [modelId: string]
  'pick-files': []
  'files-selected': [event: Event]
  'remove-attachment': [id: string]
  'open-image': [item: PendingAttachment]
  'open-file': [item: PendingAttachment]
  'open-code-review-result': [item: PendingAttachment]
  'git-commit-command': [payload: GitCommitShortcutPayload]
  'generate-git-commit-message': [payload: GitCommitGenerationOptions & { resolve: (message: string) => void; reject: (error?: unknown) => void }]
  'load-git-branches': [options?: { showLoading?: boolean }]
  'switch-git-branch': [branch: string]
  'create-git-branch': [branch: string, baseBranch?: string]
  'common-prompts-changed': [project: import('@shared/agents/types').WorkspaceProject]
  'open-code-review': []
  paste: [event: ClipboardEvent]
  keydown: [event: KeyboardEvent]
  compositionstart: []
  compositionend: []
  /** slash 命令里选中一个本地文件后，作为附件加入输入框 */
  'slash-file-picked': [item: PendingAttachment]
  /**
   * 输入框真正失焦（焦点移出整个 Composer，而不是在附件按钮 / slash 菜单之间移动）。
   *
   * 宿主据此判断「用户清空输入框后离开了」，用于退出「编辑上一条提问」状态。
   */
  'input-blur': []
}>()

const composerDisabled = computed(() => props.disabled || props.isPending)

const composerCanSend = computed(() => props.canSend || slashChips.value.length > 0)

/** 发送按钮因并发限制被禁用（不叠加 isPending，否则停止按钮也会被误伤） */
const composerSendDisabled = computed(() => Boolean(props.sendBlockedReason))

/** 发送按钮悬浮时展示的 tooltip 文案 */
const composerSendTooltip = computed(() => props.sendBlockedReason || t('agent.send'))

/** CLI 终端模式：提示内置工具指令，方便用户直接调用当前项目内置能力（否则输入照常写入终端） */
const composerPlaceholder = computed(() => {
  if (props.cliMode) {
    return `${t('agent.cliBuiltinIntentHint')}\n${t('agent.inputPlaceholder')}`
  }
  return t('agent.inputPlaceholder')
})

const i18n = useI18n({ useScope: 'global' })
const { t, locale: i18nLocale } = i18n
const { tooltip: buttonTooltip, show: showButtonTooltip, hide: hideButtonTooltip } = useFloatingTooltip()
const showModelMenu = ref(false)
const showTrustMenu = ref(false)
const showReasoningMenu = ref(false)
const trustMode = ref<AgentTrustDepth>('full')
const modelMenuRef = ref<HTMLElement | null>(null)
const modelButtonRef = ref<HTMLButtonElement | null>(null)
const modelMenuStyle = ref<Record<string, string>>({})
const trustSwitcherRef = ref<HTMLElement | null>(null)
const trustButtonRef = ref<HTMLButtonElement | null>(null)
const trustMenuRef = ref<HTMLElement | null>(null)
const trustMenuStyle = ref<Record<string, string>>({})
const reasoningSwitcherRef = ref<HTMLElement | null>(null)
const reasoningMenuRef = ref<HTMLElement | null>(null)
const reasoningButtonRef = ref<HTMLButtonElement | null>(null)
const reasoningMenuStyle = ref<Record<string, string>>({})
const fileInputRef = ref<HTMLInputElement | null>(null)
const composerEl = ref<HTMLElement | null>(null)
const composerBoxRef = ref<HTMLElement | null>(null)
const branchBarRef = ref<HTMLElement | null>(null)
const codeReviewTitleRef = ref<HTMLSpanElement | null>(null)
const codeReviewTitleHidden = ref(false)
let codeReviewTitleLayoutResizeObserver: ResizeObserver | null = null
const attachmentListRef = ref<HTMLElement | null>(null)
const toolbarRef = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLTextAreaElement | null>(null)
/** slash 命令面板容器（头部/搜索框固定，内容列表滚动） */
const slashMenuRef = ref<HTMLElement | null>(null)
const showSlashMenu = ref(false)
const showGitCommitPanel = ref(false)
type SlashView = 'root' | 'file' | 'skill' | 'mcp' | 'session' | 'workflow' | 'document'
/**
 * root 列表项的特殊动作：
 * - builtinOverview：不进入子视图，直接把预设提示词发给模型并自动发送
 * - projectInfo：同上，只是预置的是「查看项目基本信息」
 */
type SlashRootAction = 'builtinOverview' | 'projectInfo'
interface SlashRootItem {
  view: SlashView
  icon: string
  title: string
  desc: string
  key?: string
  action?: SlashRootAction
}
const slashView = ref<SlashView>('root')
const slashSearch = ref('')
const slashFileStack = ref<SlashDirItem[]>([])
const slashDirPath = ref('')
const slashDirLoading = ref(false)
const slashDirError = ref('')
const slashFilePicking = ref(false)
const slashActiveIndex = ref(0)
const slashTriggerText = ref('')
/** 通过 slash 命令选择的 Skill / MCP / 工作流 / 文档，作为「标签」展示在输入框内的附件预览区，发送时合并进消息 */
const slashChips = ref<SlashCommandChip[]>([])
const isComposing = ref(false)
/**
 * 「工作流」「文档」「会话」三个库的列表。
 *
 * 这几份数据不像 Skill / MCP 那样由父组件按「当前项目生效」筛好传进来：
 * 工作流是应用级库、文档是整个文档模块、会话是「任意项目」的会话，
 * 与当前项目无关，所以在这里按需拉取，
 * 和 slash 文件选择器直接调 bridge 的做法保持一致。
 */
const slashWorkflows = ref<SlashWorkflowItem[]>([])
const slashDocuments = ref<SlashDocumentItem[]>([])
/**
 * 会话引用是三级列表：项目 → 会话。
 *
 * 沿用文档模块「办公助手」的做法（见 DocumentAssistantPane），
 * 而不是把所有项目的会话拍平成一个长列表：这里可能有几十个项目、
 * 上百条会话，先选项目再选会话才能在一屏里挑得准。
 */
const slashSessionProjects = ref<SlashSessionProjectItem[]>([])
const slashSessionProject = ref<SlashSessionProjectItem | null>(null)
const slashSessionMetas = ref<SlashSessionItem[]>([])
const slashLibraryLoading = ref(false)
const slashLibraryError = ref('')
const slashChipPreparing = ref(false)
const SLASH_VIEW_PREFIXES: Record<string, SlashView> = {
  file: 'file',
  skill: 'skill',
  mcp: 'mcp',
  session: 'session',
  workflow: 'workflow',
  document: 'document',
}
const SLASH_VIEW_KEYWORDS = Object.keys(SLASH_VIEW_PREFIXES)

/** 根据 slash 前缀匹配对应视图：支持完整命中（/skill、/session）与前缀命中（/sk、/se、/fi、/m） */
function matchSlashPrefix(word: string): SlashView | undefined {
  if (!word) return undefined
  const lower = word.toLowerCase()
  const exact = SLASH_VIEW_PREFIXES[lower]
  if (exact) return exact
  const prefixHits = SLASH_VIEW_KEYWORDS.filter((k) => k.startsWith(lower))
  // `/s` 同时命中 skill 与 session：取最短的那个（skill），保持加入 session 之前的
  // 老习惯不变；想进会话列表用 `/se` 或 `/session`。
  if (prefixHits.length) {
    const best = prefixHits.sort((a, b) => a.length - b.length || a.localeCompare(b))[0]
    return SLASH_VIEW_PREFIXES[best]
  }
  return undefined
}
const gitCommitMessage = ref('')
const gitCommitMode = ref<'verify' | 'aiDirect'>('verify')
const gitCommitShouldPush = ref('no')
const gitCommitBypassHooks = ref(false)
const gitCommitBranch = ref('')
const gitCommitGenerating = ref(false)
const gitCommitSubmitting = ref(false)
const gitCommitDirectAction = ref<null | 'commit' | 'push'>(null)
const gitCommitPrefix = ref<GitCommitPrefix>('feat')
const gitCommitLanguage = ref<GitCommitLanguage>('zh-CN')
const gitCommitMenu = ref<null | 'prefix' | 'language' | 'push' | 'branch'>(null)
const gitBranchSearch = ref('')
const showBranchOpsMenu = ref(false)
const branchOpsSearch = ref('')
const branchOpsCreating = ref(false)
const branchOpsNewBranch = ref('')
const branchOpsButtonRef = ref<HTMLButtonElement | null>(null)
const branchOpsMenuRef = ref<HTMLElement | null>(null)
const branchOpsOptionsRef = ref<HTMLElement | null>(null)
const branchOpsMenuStyle = ref<Record<string, string>>({})
const activeWebviewDomContext = ref<PendingAttachment | null>(null)

const BASE_MIN_HEIGHT = 136
const ATTACHMENT_MIN_HEIGHT = 200
const INPUT_MIN_HEIGHT = 64
const WEBVIEW_DOM_CONTEXT_MIME = 'text/x-forge-webview-dom'
const WEBVIEW_DOM_CONTEXT_MAX_LENGTH = 120_000
const INPUT_MAX_HEIGHT = 230
const GIT_COMMIT_ACTION_EXPIRE_MS = 150_000
const GIT_COMMIT_GENERATE_TOAST_MS = 150_000

let gitCommitActionExpireTimer: number | null = null
let gitCommitActionRunId = 0

const toast = useToast();

function clearGitCommitActionExpireTimer() {
  if (!gitCommitActionExpireTimer) return
  window.clearTimeout(gitCommitActionExpireTimer)
  gitCommitActionExpireTimer = null
}

function resetGitCommitActionButtons() {
  gitCommitGenerating.value = false
  gitCommitSubmitting.value = false
  gitCommitDirectAction.value = null
}

function startGitCommitActionExpireTimer() {
  const runId = ++gitCommitActionRunId
  clearGitCommitActionExpireTimer()
  gitCommitActionExpireTimer = window.setTimeout(() => {
    if (runId !== gitCommitActionRunId) return
    resetGitCommitActionButtons()
    gitCommitActionExpireTimer = null
    gitCommitActionRunId += 1
    void nextTick(syncComposerHeight)
  }, GIT_COMMIT_ACTION_EXPIRE_MS)
  return runId
}

function finishGitCommitAction(runId?: number) {
  if (typeof runId === 'number' && runId !== gitCommitActionRunId) return false
  clearGitCommitActionExpireTimer()
  resetGitCommitActionButtons()
  return true
}

const reasoningOptions: Array<{ value: ModelReasoningEffort; labelKey: string }> = [
  { value: 'off', labelKey: 'agent.reasoningOff' },
  { value: 'minimal', labelKey: 'agent.reasoningMinimal' },
  { value: 'low', labelKey: 'agent.reasoningLight' },
  { value: 'medium', labelKey: 'agent.reasoningMedium' },
  { value: 'high', labelKey: 'agent.reasoningHigh' },
  { value: 'xhigh', labelKey: 'agent.reasoningExtraHigh' },
  { value: 'max', labelKey: 'agent.reasoningMax' },
]

const gitCommitPrefixOptions: Array<{ value: GitCommitPrefix; labelKey: string }> = [
  { value: 'feat', labelKey: 'agent.gitCommitPrefixFeat' },
  { value: 'fix', labelKey: 'agent.gitCommitPrefixFix' },
  { value: 'refactor', labelKey: 'agent.gitCommitPrefixRefactor' },
  { value: 'style', labelKey: 'agent.gitCommitPrefixStyle' },
  { value: 'docs', labelKey: 'agent.gitCommitPrefixDocs' },
  { value: 'test', labelKey: 'agent.gitCommitPrefixTest' },
  { value: 'chore', labelKey: 'agent.gitCommitPrefixChore' },
  { value: 'auto', labelKey: 'agent.gitCommitPrefixAuto' },
]

const gitCommitLanguageOptions: Array<{ value: GitCommitLanguage; labelKey: string }> = [
  { value: 'zh-CN', labelKey: 'agent.gitCommitLanguageChinese' },
  { value: 'en', labelKey: 'agent.gitCommitLanguageEnglish' },
  { value: 'auto', labelKey: 'agent.gitCommitLanguageAuto' },
]

const gitCommitPushOptions = [
  { value: 'no', labelKey: 'agent.gitCommitPushNo' },
  { value: 'yes', labelKey: 'agent.gitCommitPushYes' },
]

const remoteGitBranches = computed(() => {
  const branches = props.gitBranches?.filter((branch) => /^[^/]+\/.+/.test(branch)) ?? []
  return Array.from(new Set(branches.filter(Boolean)))
})

const filteredGitBranches = computed(() => {
  const query = gitBranchSearch.value.trim().toLowerCase()
  const branches = remoteGitBranches.value
  const unique = Array.from(new Set(branches.filter(Boolean)))
  if (!query) return unique
  return unique.filter((branch) => branch.toLowerCase().includes(query))
})

const localGitBranches = computed(() => {
  const branches = props.localGitBranches?.length
    ? props.localGitBranches
    : (props.currentGitBranch ? [props.currentGitBranch] : [])
  return Array.from(new Set(branches.map((branch) => branch.trim()).filter(Boolean)))
})

const filteredBranchOpsBranches = computed(() => {
  const query = branchOpsSearch.value.trim().toLowerCase()
  if (!query) return localGitBranches.value
  return localGitBranches.value.filter((branch) => branch.toLowerCase().includes(query))
})

const normalizedNewBranchName = computed(() => branchOpsNewBranch.value.trim())

function labelModel(model: ModelProfile) {
  return modelDisplayName(model)
}

function formatTokenCount(value?: number) {
  if (!value) return '0'
  return new Intl.NumberFormat().format(value)
}

function hasTokenUsage(usage?: TokenUsage) {
  return typeof usage?.inputTokens === 'number' || typeof usage?.outputTokens === 'number'
}

function totalTokenCount(usage?: TokenUsage) {
  return (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)
}

function modelContextLength() {
  return props.activeModel?.contextLength && props.activeModel.contextLength > 0
    ? props.activeModel.contextLength
    : DEFAULT_MODEL_CONTEXT_LENGTH
}

function totalTokenCountContext(usage?: TokenUsage) {
  return (usage?.inputTokens ?? 0)
}
function contextTokenCount() {
  const base = props.contextContentLength ?? 0
  if (props.isPending && props.currentRoundTokenUsage) {
    return base + (props.currentRoundTokenUsage.inputTokens ?? 0) + (props.currentRoundTokenUsage.outputTokens ?? 0)
  }
  return base
}

function contextUsagePercent() {
  return Math.min(100, Math.round((contextTokenCount() / modelContextLength()) * 100))
}

function contextUsageTooltipText() {
  return t('agent.modelContextUsageTooltip', {
    used: formatTokenCount(contextTokenCount()),
    total: formatTokenCount(modelContextLength()),
    percent: contextUsagePercent(),
  })
}

function tokenUsageDetailText(usage?: TokenUsage) {
  return t('agent.tokenUsageDetail', {
    input: formatTokenCount(usage?.inputTokens),
    output: formatTokenCount(usage?.outputTokens),
    total: formatTokenCount(totalTokenCount(usage)),
  })
}

function tokenUsageTooltipText() {
  const sessionDetail = tokenUsageDetailText(props.tokenUsage)
  if (!hasTokenUsage(props.currentRoundTokenUsage)) return sessionDetail

  return [
    t('agent.tokenUsageLabeledDetail', { label: t('agent.tokenUsageCurrentSession'), detail: sessionDetail }),
    t('agent.tokenUsageLabeledDetail', { label: t('agent.tokenUsageCurrentRound'), detail: tokenUsageDetailText(props.currentRoundTokenUsage) }),
  ].join('\n')
}

function optionLabel(options: Array<{ value: string; labelKey: string }>, value: string) {
  const option = options.find((item) => item.value === value)
  return option ? t(option.labelKey) : value
}

function selectedGitBranchLabel() {
  return gitCommitBranch.value || preferredRemoteGitBranch() || t('agent.gitCommitBranchEmpty')
}

function preferredRemoteGitBranch() {
  const current = props.currentGitBranch?.trim()
  if (!current) return remoteGitBranches.value[0] ?? ''
  return remoteGitBranches.value.find((branch) => isCurrentRemoteBranch(branch))
    ?? remoteGitBranches.value[0]
    ?? ''
}

function isCurrentRemoteBranch(branch: string) {
  const current = props.currentGitBranch?.trim()
  return Boolean(current && (branch === current || branch.endsWith(`/${current}`)))
}

function toggleGitCommitMenu(menu: typeof gitCommitMenu.value) {
  gitCommitMenu.value = gitCommitMenu.value === menu ? null : menu
  if (menu === 'branch') gitBranchSearch.value = ''
}

function selectGitCommitPrefix(value: GitCommitPrefix) {
  gitCommitPrefix.value = value
  gitCommitMenu.value = null
}

function selectGitCommitLanguage(value: GitCommitLanguage) {
  gitCommitLanguage.value = value
  gitCommitMenu.value = null
}

function selectGitCommitPush(value: string) {
  gitCommitShouldPush.value = value
  if (value === 'yes') {
    gitCommitBranch.value = preferredRemoteGitBranch() || props.currentGitBranch?.trim() || ''
  }
  gitCommitMenu.value = null
}

function selectGitCommitBranch(value: string) {
  gitCommitBranch.value = value
  gitCommitMenu.value = null
  gitBranchSearch.value = ''
}

function prepareGitCommitDirectMode() {
  gitCommitShouldPush.value = 'yes'
  gitCommitBranch.value = preferredRemoteGitBranch() || props.currentGitBranch?.trim() || ''
  gitCommitMenu.value = null
  gitBranchSearch.value = ''
}

function isWebviewDomContextAttachment(item: PendingAttachment) {
  return item.mimeType === WEBVIEW_DOM_CONTEXT_MIME
}

function attachmentType(item: PendingAttachment) {
  return attachmentFileType(item.name)
}

function attachmentTypeClass(item: PendingAttachment) {
  return `attachment-type-${attachmentType(item)}`
}

function webviewDomContextMeta(item: PendingAttachment) {
  const content = (item.textContent ?? '').slice(0, WEBVIEW_DOM_CONTEXT_MAX_LENGTH)
  const title = content.match(/^页面标题: (.*)$/m)?.[1]?.trim() || item.name
  const tag = content.match(/^元素: <(.*)>$/m)?.[1]?.trim() || 'dom'
  const selector = content.match(/^选择器: (.*)$/m)?.[1]?.trim() || ''
  const text = content.match(/^文本: (.*)$/m)?.[1]?.trim() || ''
  const addedAt = content.match(/^添加时间: (.*)$/m)?.[1]?.trim() || ''
  const addedDate = addedAt ? new Date(addedAt) : null
  const time = addedDate && !Number.isNaN(addedDate.getTime())
    ? addedDate.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
    : '--:--'
  return {
    title,
    tag: tag.toUpperCase(),
    selector,
    text,
    time,
  }
}

function openWebviewDomContextPreview(item: PendingAttachment) {
  activeWebviewDomContext.value = item
}

function closeWebviewDomContextPreview() {
  activeWebviewDomContext.value = null
}

function triggerFilePick() {
  if (props.disabled) return
  hideButtonTooltip()
  fileInputRef.value?.click()
}

function focusInput(event?: MouseEvent) {
  const target = event?.target as HTMLElement | null
  if (target?.closest('button, select, textarea, .attachment-preview-image, .slash-command-menu, .git-commit-panel')) return

  inputRef.value?.focus()
}

/**
 * 输入框失焦。
 *
 * 只有焦点**离开整个 Composer** 才算失焦：点附件按钮、打开 slash 菜单、点工具栏
 * 模型/信任选择器时焦点也在移动，但那不是"用户离开了输入框"。
 * 用 `relatedTarget` 是否仍在 composerEl 内来区分，避免失焦事件在这些交互里误触发。
 */
function handleInputBlur(event: FocusEvent) {
  const next = event.relatedTarget as Node | null
  if (next && composerEl.value?.contains(next)) return
  // relatedTarget 为空时（点到不可聚焦的空白区域、或切走窗口）不一定真的离开：
  // composer 空白处的 click 处理器会 focusInput，焦点马上回到输入框。
  // 因此延到下一个宏任务，按焦点最终落点判断，避免这种"假失焦"被当成用户离开。
  window.setTimeout(() => {
    // 组件已卸载（composerEl 为空）时不再上报：此时无法判断焦点落点，
    // 也不该让"面板被切换掉"被当成用户主动放弃编辑。
    if (!composerEl.value) return
    const active = document.activeElement
    if (active && composerEl.value.contains(active)) return
    emit('input-blur')
  }, 0)
}

function closeSlashCommandMenu() {
  showSlashMenu.value = false
  slashView.value = 'root'
  slashSearch.value = ''
  slashFileStack.value = []
  slashDirPath.value = ''
  slashDirError.value = ''
  slashFilePicking.value = false
  slashSessionProject.value = null
  slashSessionMetas.value = []
  slashLibraryError.value = ''
  slashChipPreparing.value = false
  slashActiveIndex.value = 0
  slashTriggerText.value = ''
}

/** 「查看当前所有内置工具 / Skill / MCP」预设提示词（点击后直接发送给模型） */
const slashBuiltinOverviewPrompt = computed(() => t('agent.slashBuiltinOverviewPrompt'))
/** 「查看项目基本信息」预设提示词（同样是点击后直接发送给模型） */
const slashProjectInfoPrompt = computed(() => t('agent.slashProjectInfoPrompt'))

const slashRootItems = computed(() => {
  const items: SlashRootItem[] = []
  items.push({
    view: 'root',
    icon: 'builtin',
    title: t('agent.slashBuiltinOverviewTitle'),
    desc: t('agent.slashBuiltinOverviewDesc'),
    key: 'builtin',
    action: 'builtinOverview',
  })
  // 「项目基本信息」紧跟「查看全部工具」之后、在「选择文件」之前：
  // 两者都是「一句话补上下文」的预设提示词，排在一起更容易被想到。
  items.push({
    view: 'root',
    icon: 'projectInfo',
    title: t('agent.slashProjectInfoTitle'),
    desc: t('agent.slashProjectInfoDesc'),
    key: 'project-info',
    action: 'projectInfo',
  })
  items.push({ view: 'file', icon: 'file', title: t('agent.slashFileTitle'), desc: t('agent.slashFileDesc'), key: 'file' })
  if ((props.slashSkills?.length ?? 0) > 0) {
    items.push({ view: 'skill', icon: 'skill', title: t('agent.slashSkillTitle'), desc: t('agent.slashSkillDesc'), key: 'skill' })
  }
  if ((props.slashMcpServers?.length ?? 0) > 0) {
    items.push({ view: 'mcp', icon: 'mcp', title: t('agent.slashMcpTitle'), desc: t('agent.slashMcpDesc'), key: 'mcp' })
  }
  // 「选择会话」紧跟在「选择 MCP」之后：两者都是「给模型补上下文」的入口，
  // 而会话引用的内容体量最大，放在列表靠前的位置更容易被想到。
  items.push({ view: 'session', icon: 'session', title: t('agent.slashSessionTitle'), desc: t('agent.slashSessionDesc'), key: 'session' })
  items.push({ view: 'workflow', icon: 'workflow', title: t('agent.slashWorkflowTitle'), desc: t('agent.slashWorkflowDesc'), key: 'workflow' })
  items.push({ view: 'document', icon: 'document', title: t('agent.slashDocumentTitle'), desc: t('agent.slashDocumentDesc'), key: 'document' })
  items.push({ view: 'root', icon: 'git', title: t('agent.slashGitCommitTitle'), desc: t('agent.slashGitCommitDesc'), key: 'git' })
  return items
})

const filteredSlashRootItems = computed(() => {
  const query = slashSearch.value.trim().toLowerCase()
  if (!query) return slashRootItems.value
  return slashRootItems.value.filter((item) =>
    item.title.toLowerCase().includes(query) || item.desc.toLowerCase().includes(query),
  )
})

/** root 列表右侧的类型标签 */
function slashRootKeyLabel(icon: string) {
  if (icon === 'builtin') return 'Tools'
  if (icon === 'projectInfo') return 'Project'
  if (icon === 'file') return 'File'
  if (icon === 'skill') return 'Skill'
  if (icon === 'mcp') return 'MCP'
  if (icon === 'session') return 'Session'
  if (icon === 'workflow') return 'Workflow'
  if (icon === 'document') return 'Doc'
  return 'Git'
}

/**
 * 从任意子视图回到第一层（命令列表）。
 *
 * 目录栈一起清空：否则回到列表后再进「选择文件」，会先闪一下上次的目录路径。
 */
function slashBackToRoot() {
  slashView.value = 'root'
  slashSearch.value = ''
  slashActiveIndex.value = 0
  slashDirError.value = ''
  slashLibraryError.value = ''
  slashFileStack.value = []
  slashDirPath.value = ''
  slashSessionProject.value = null
  slashSessionMetas.value = []
  void nextTick(slashResetListScroll)
}

/**
 * 面板顶部返回按钮的行为。
 *
 * 默认回到命令列表；但「选择会话」是三级（命令 → 项目 → 会话），
 * 在会话列表里按返回应当先退回项目列表，而不是一路跳回命令列表 ——
 * 否则用户想换个项目就得从 `/` 重新点一遍。
 */
function slashHeaderBack() {
  if (slashView.value === 'session' && slashSessionProject.value) {
    slashBackToSessionProjects()
    return
  }
  slashBackToRoot()
}

/**
 * 面板顶部是否显示返回按钮。
 *
 * 只有第一层（命令列表）不显示；进入任何子视图（文件 / Skill / MCP / 会话 / 工作流 / 文档）
 * 都在顶部露出返回入口——之前只有文件视图的子目录里才有箭头，其余视图进得去出不来。
 */
const showSlashHeaderBack = computed(() => slashView.value !== 'root')

function openSlashView(view: SlashView) {
  slashView.value = view
  slashSearch.value = ''
  slashDirError.value = ''
  slashLibraryError.value = ''
  slashActiveIndex.value = 0
  void nextTick(slashResetListScroll)
  if (view === 'file') {
    void loadSlashDirectory('')
  } else if (view === 'session') {
    slashSessionProject.value = null
    slashSessionMetas.value = []
    void loadSlashSessionProjects()
  } else if (view === 'workflow') {
    void loadSlashWorkflows()
  } else if (view === 'document') {
    void loadSlashDocuments()
  }
}

/** 拉项目列表（「选择会话」的第一级；只看得到项目，还不需要碰会话库） */
async function loadSlashSessionProjects() {
  slashLibraryLoading.value = true
  slashLibraryError.value = ''
  try {
    const workspace = await bridge.agent.getWorkspace()
    const projects = (workspace?.projects ?? []).map((project) => ({
      id: project.id,
      name: project.name,
      rootPath: project.rootPath,
    }))
    // 当前会话所在项目排最前：用户点「选择会话」时，绝大多数是想引用本项目的历史，
    // 让它在列表第一位，就不必每次都在几十个项目里翻。
    const currentId = props.projectId?.trim()
    slashSessionProjects.value = currentId
      ? [
          ...projects.filter((project) => project.id === currentId),
          ...projects.filter((project) => project.id !== currentId),
        ]
      : projects
  } catch (e) {
    slashLibraryError.value = e instanceof Error ? e.message : String(e)
  } finally {
    slashLibraryLoading.value = false
  }
}

/** 拉某个项目下的会话列表（没有内容的空会话引用进来毫无意义，直接过滤掉） */
async function loadSlashSessions(project: SlashSessionProjectItem) {
  slashLibraryLoading.value = true
  slashLibraryError.value = ''
  try {
    const list = await bridge.agent.listSessions(project.id)
    slashSessionMetas.value = (list ?? [])
      .filter((meta) => meta.messageCount > 0)
      .map((meta) => ({
        id: meta.id,
        title: translateSessionTitle(i18n, meta.title) || meta.id,
        projectId: project.id,
        projectName: project.name,
        projectRootPath: project.rootPath,
        messageCount: meta.messageCount,
        updatedAt: meta.updatedAt,
      }))
  } catch (e) {
    slashLibraryError.value = e instanceof Error ? e.message : String(e)
  } finally {
    slashLibraryLoading.value = false
  }
}

/** 第一级「选项目」→ 第二级「选会话」 */
function slashEnterSessionProject(project: SlashSessionProjectItem) {
  slashSessionProject.value = project
  slashSessionMetas.value = []
  slashSearch.value = ''
  slashActiveIndex.value = 0
  slashLibraryError.value = ''
  void nextTick(slashResetListScroll)
  void loadSlashSessions(project)
}

/** 「选会话」列表里的返回：会话 → 项目列表；项目列表里的返回交给顶部的返回按钮 */
function slashBackToSessionProjects() {
  slashSessionProject.value = null
  slashSessionMetas.value = []
  slashSearch.value = ''
  slashActiveIndex.value = 0
  slashLibraryError.value = ''
  void nextTick(slashResetListScroll)
}

/** 拉取工作流库（应用级，与当前项目无关） */
async function loadSlashWorkflows() {
  slashLibraryLoading.value = true
  slashLibraryError.value = ''
  try {
    const list = await bridge.workflow.list()
    slashWorkflows.value = (list ?? []).map((item) => ({
      id: item.id,
      name: item.name,
      description: item.description ?? '',
      version: item.version,
      updatedAt: item.updatedAt,
    }))
  } catch (e) {
    slashLibraryError.value = e instanceof Error ? e.message : String(e)
  } finally {
    slashLibraryLoading.value = false
  }
}

/** 拉取文档模块的全部文档（按空间分组展开成一维列表，空间名用于区分同名文档） */
async function loadSlashDocuments() {
  slashLibraryLoading.value = true
  slashLibraryError.value = ''
  try {
    const tree: DocumentSpaceNode[] = await bridge.document.listTree()
    const items: SlashDocumentItem[] = []
    for (const node of tree ?? []) {
      for (const doc of node.documents ?? []) {
        items.push({
          id: doc.id,
          title: doc.title,
          spaceId: node.space?.id ?? doc.spaceId,
          spaceName: node.space?.name ?? '',
          charCount: doc.charCount,
          updatedAt: doc.updatedAt,
        })
      }
    }
    slashDocuments.value = items
  } catch (e) {
    slashLibraryError.value = e instanceof Error ? e.message : String(e)
  } finally {
    slashLibraryLoading.value = false
  }
}

async function loadSlashDirectory(relativePath: string) {
  const root = props.slashWorkspaceRoot?.trim()
  if (!root) {
    slashDirError.value = t('agent.slashFileNoWorkspace')
    slashView.value = 'root'
    return
  }
  slashDirLoading.value = true
  slashDirError.value = ''
  try {
    const result = await bridge.app.listWorkspaceDirectory({ rootPath: root, relativePath })
    slashDirPath.value = result.relativePath
    slashFileStack.value = result.items
  } catch (e) {
    slashDirError.value = e instanceof Error ? e.message : String(e)
  } finally {
    slashDirLoading.value = false
  }
}

const filteredSlashDirectory = computed(() => {
  const query = slashSearch.value.trim().toLowerCase()
  if (!query) return slashFileStack.value
  return slashFileStack.value.filter((item) => item.name.toLowerCase().includes(query))
})

const filteredSlashSkills = computed(() => {
  const query = slashSearch.value.trim().toLowerCase()
  const skills = props.slashSkills ?? []
  if (!query) return skills
  return skills.filter((skill) =>
    skill.name.toLowerCase().includes(query)
    || skill.id.toLowerCase().includes(query)
    || skill.description.toLowerCase().includes(query),
  )
})

const filteredSlashMcpServers = computed(() => {
  const query = slashSearch.value.trim().toLowerCase()
  const servers = props.slashMcpServers ?? []
  if (!query) return servers
  return servers.filter((mcp) =>
    mcp.name.toLowerCase().includes(query)
    || mcp.id.toLowerCase().includes(query)
    || (mcp.commandLabel ?? '').toLowerCase().includes(query),
  )
})

const filteredSlashWorkflows = computed(() => {
  const query = slashSearch.value.trim().toLowerCase()
  const workflows = slashWorkflows.value
  if (!query) return workflows
  return workflows.filter((workflow) =>
    workflow.name.toLowerCase().includes(query)
    || workflow.id.toLowerCase().includes(query)
    || workflow.description.toLowerCase().includes(query),
  )
})

const filteredSlashDocuments = computed(() => {
  const query = slashSearch.value.trim().toLowerCase()
  const documents = slashDocuments.value
  if (!query) return documents
  return documents.filter((doc) =>
    doc.title.toLowerCase().includes(query)
    || doc.spaceName.toLowerCase().includes(query)
  )
})

const filteredSlashSessionProjects = computed(() => {
  const query = slashSearch.value.trim().toLowerCase()
  const projects = slashSessionProjects.value
  if (!query) return projects
  return projects.filter((project) =>
    project.name.toLowerCase().includes(query)
    || project.rootPath.toLowerCase().includes(query)
  )
})

const filteredSlashSessions = computed(() => {
  const query = slashSearch.value.trim().toLowerCase()
  const sessions = slashSessionMetas.value
  if (!query) return sessions
  return sessions.filter((session) =>
    session.title.toLowerCase().includes(query)
    || session.id.toLowerCase().includes(query)
  )
})

/** 当前 slash 视图下可被键盘导航选中的活动列表 */
const slashActiveList = computed<Array<{ view: SlashView; item: any; rootItem?: SlashRootItem }>>(() => {
  switch (slashView.value) {
    case 'file':
      return filteredSlashDirectory.value.filter((item) => !slashDirLoading.value && !slashDirError.value).map((item) => ({ view: 'file', item }))
    case 'skill':
      return filteredSlashSkills.value.map((item) => ({ view: 'skill', item }))
    case 'mcp':
      return filteredSlashMcpServers.value.map((item) => ({ view: 'mcp', item }))
    case 'session':
      if (slashLibraryLoading.value || slashLibraryError.value) return []
      return slashSessionProject.value
        ? filteredSlashSessions.value.map((item) => ({ view: 'session', item }))
        : filteredSlashSessionProjects.value.map((item) => ({ view: 'session', item }))
    case 'workflow':
      return filteredSlashWorkflows.value.map((item) => ({ view: 'workflow', item }))
    case 'document':
      return filteredSlashDocuments.value.map((item) => ({ view: 'document', item }))
    default:
      return filteredSlashRootItems.value.map((item) => ({ view: item.view, item, rootItem: item }))
  }
})

/** 移动 active index，自动循环 */
function slashMoveActive(delta: number) {
  const list = slashActiveList.value
  if (!list.length) return
  const len = list.length
  slashActiveIndex.value = (slashActiveIndex.value + delta + len) % len
  void nextTick(slashEnsureActiveVisible)
}

/** 切换视图 / 搜索词变化时，把内容列表滚动位置归零 */
function slashResetListScroll() {
  const container = slashMenuRef.value?.querySelector<HTMLElement>('.slash-command-list')
  if (container) container.scrollTop = 0
}

/** 键盘上下切换时，把当前高亮项滚动到列表可视区域内（只滚动内容列表，不动头部搜索框） */
function slashEnsureActiveVisible() {
  const container = slashMenuRef.value?.querySelector<HTMLElement>('.slash-command-list')
  const active = container?.querySelector<HTMLElement>('.slash-command-item.active')
  if (!container || !active) return
  const containerRect = container.getBoundingClientRect()
  const activeRect = active.getBoundingClientRect()
  if (activeRect.top < containerRect.top) {
    container.scrollTop -= containerRect.top - activeRect.top + 4
  } else if (activeRect.bottom > containerRect.bottom) {
    container.scrollTop += activeRect.bottom - containerRect.bottom + 4
  }
}

/** 激活当前 active index 对应的项（Enter / Tab 时调用） */
function slashActivateCurrent() {
  const list = slashActiveList.value
  const entry = list[slashActiveIndex.value]
  if (!entry) return
  slashActivateEntry(entry)
}

/**
 * 「查看当前所有内置工具 / Skill / MCP」「查看项目基本信息」这类预设提示词：
 * 不走子视图，直接把预设提示词写进输入框并自动发送，
 * 由父组件按正常发送链路交给模型，因此会话状态、slash 标签、上下文告警逻辑都保持一致。
 */
function runSlashPresetPrompt(prompt: string) {
  if (props.disabled) return
  if (props.isPending) {
    toast.show(t('agent.sessionGenerating'), 'info')
    return
  }
  closeSlashCommandMenu()
  const meta = takeSlashChipsMeta()
  input.value = prompt
  void nextTick(() => {
    syncComposerHeight()
    inputRef.value?.focus()
    emit('send', meta)
  })
}

function runSlashBuiltinOverview() {
  runSlashPresetPrompt(slashBuiltinOverviewPrompt.value)
}

function runSlashProjectInfo() {
  runSlashPresetPrompt(slashProjectInfoPrompt.value)
}

/** root 列表项点击：预设动作 > git commit > 进入子视图 */
function slashRootItemClick(item: SlashRootItem) {
  if (item.action === 'builtinOverview') {
    runSlashBuiltinOverview()
    return
  }
  if (item.action === 'projectInfo') {
    runSlashProjectInfo()
    return
  }
  if (item.view === 'root') {
    openGitCommitPanel()
    return
  }
  openSlashView(item.view)
}

/** 激活指定的活动项 */
function slashActivateEntry(entry: { view: SlashView; item: any; rootItem?: SlashRootItem }) {
  // root 视图：复用点击逻辑，保证鼠标与键盘（Enter）行为一致
  if (slashView.value === 'root') {
    if (entry.rootItem) slashRootItemClick(entry.rootItem)
    return
  }
  switch (entry.view) {
    case 'file':
      void slashDirEnter(entry.item as SlashDirItem)
      return
    case 'skill':
      applySlashSkill(entry.item as SlashSkillItem)
      return
    case 'mcp':
      applySlashMcp(entry.item as SlashMcpItem)
      return
    case 'session':
      // 会话视图是两级的：项目行进入项目，会话行引入会话。
      if (slashSessionProject.value) void applySlashSession(entry.item as SlashSessionItem)
      else slashEnterSessionProject(entry.item as SlashSessionProjectItem)
      return
    case 'workflow':
      void applySlashWorkflow(entry.item as SlashWorkflowItem)
      return
    case 'document':
      void applySlashDocument(entry.item as SlashDocumentItem)
      return
    default:
      openGitCommitPanel()
  }
}

/** slash 菜单搜索输入框的键盘导航（上下键切换、回车选中、Esc 关闭） */
function handleSlashSearchKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    slashMoveActive(event.key === 'ArrowDown' ? 1 : -1)
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    slashActivateCurrent()
    return
  }
}

function slashDirUp() {
  if (!slashDirPath.value) return
  // 用 path-compat 处理：slashDirPath 正常情况下已是 `/` 分隔，
  // 但用户可能从别处粘进 `\` 形态的相对路径，这里统一兜住。
  const parts = splitPathSegments(slashDirPath.value)
  parts.pop()
  void loadSlashDirectory(parts.join('/'))
}

async function slashDirEnter(item: SlashDirItem) {
  if (!item.isDirectory) {
    await pickSlashDirectoryFile(item)
    return
  }
  const nextRel = slashDirPath.value
    ? `${slashDirPath.value}/${item.name}`
    : item.name
  void loadSlashDirectory(nextRel)
}

async function pickSlashDirectoryFile(item: SlashDirItem) {
  if (slashFilePicking.value) return
  const root = props.slashWorkspaceRoot?.trim()
  const relativePath = slashDirPath.value
    ? `${slashDirPath.value}/${item.name}`
    : item.name
  if (!root || !relativePath) return
  slashFilePicking.value = true
  try {
    const attachment = await bridge.app.readWorkspaceFileAttachment({
      rootPath: root,
      relativePath,
    })
    clearSlashTriggerChar()
    // 通过 slash 选择的文件直接作为附件（pendingAttachment）进入输入框，
    // 不再额外添加一个 file 类型的 slash tag，避免同一个文件出现两个标签。
    emit('slash-file-picked', attachment)
    closeSlashCommandMenu()
  } catch (e) {
    slashDirError.value = e instanceof Error ? e.message : String(e)
  } finally {
    slashFilePicking.value = false
  }
}

function slashSkillInput(skill: SlashSkillItem) {
  return t('agent.slashSkillCommand', { id: skill.id })
}

function slashMcpInput(mcp: SlashMcpItem) {
  const name = mcp.name || mcp.id
  return t('agent.slashMcpCommand', { name })
}

/** 会话列表里的更新时间（只到分钟：选择时是为了分辨「哪一条是最近那轮」） */
function formatSessionTime(iso?: string) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(i18nLocale.value === 'en' ? 'en-US' : 'zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function clearSlashTriggerChar() {
  // 输入框里触发了 slash 菜单的 `/` 或 `/file`、`/skill`、`/mcp` 前缀不应残留在注入后的指令里。
  const trigger = slashTriggerText.value
  if (trigger && input.value.trim() === trigger) {
    input.value = ''
    slashTriggerText.value = ''
    return
  }
  if (input.value.trim() === '/') input.value = ''
}

function applySlashSkill(skill: SlashSkillItem) {
  if (props.disabled) return
  clearSlashTriggerChar()
  addSlashChip({
    kind: 'skill',
    id: skill.id,
    label: skill.name || skill.id,
    key: `skill:${skill.id}`,
    scope: skill.scope,
  })
  closeSlashCommandMenu()
  void nextTick(() => {
    syncComposerHeight()
    inputRef.value?.focus()
  })
}

function applySlashMcp(mcp: SlashMcpItem) {
  if (props.disabled) return
  clearSlashTriggerChar()
  addSlashChip({
    kind: 'mcp',
    id: mcp.id,
    label: mcp.name || mcp.id,
    key: `mcp:${mcp.id}`,
  })
  closeSlashCommandMenu()
  void nextTick(() => {
    syncComposerHeight()
    inputRef.value?.focus()
  })
}

/**
 * 引入一条会话：选中时把整段会话记录快照进标签。
 *
 * 模型没有读 agent 会话库的工具（read_file 只认工作区路径），所以只给 id / 标题
 * 等于什么都没给。这里走 `bridge.agent.getSession` 取详情，再用文档模块
 * 「办公助手」同款实现压成纯文本（含项目信息、消息数、逐条正文），
 * 快照在这一步定下来：之后那个会话可能还在继续，引用语义要保持稳定。
 */
async function applySlashSession(session: SlashSessionItem) {
  if (props.disabled || slashChipPreparing.value) return
  slashChipPreparing.value = true
  slashLibraryError.value = ''
  try {
    const detail = await bridge.agent.getSession(session.id)
    if (!detail) {
      slashLibraryError.value = t('agent.slashSessionNotFound')
      return
    }
    const reference = buildSessionReference({
      session: detail,
      meta: null,
      project: {
        id: session.projectId,
        name: session.projectName,
        rootPath: session.projectRootPath ?? '',
      },
      title: session.title,
    })
    clearSlashTriggerChar()
    addSlashChip({
      kind: 'session',
      id: session.id,
      label: reference.title || session.title || session.id,
      key: `session:${session.id}`,
      content: reference.content,
      ...(session.projectName ? { projectName: session.projectName } : {}),
      ...(session.projectRootPath ? { projectRootPath: session.projectRootPath } : {}),
    })
    closeSlashCommandMenu()
    void nextTick(() => {
      syncComposerHeight()
      inputRef.value?.focus()
    })
  } catch (e) {
    slashLibraryError.value = e instanceof Error ? e.message : String(e)
  } finally {
    slashChipPreparing.value = false
  }
}

/**
 * 引入一个工作流：选中时就把工作流结构快照成文本放进标签。
 *
 * 模型没有访问工作流库的工具（read_file 只认工作区路径），如果只给 id / 名字，
 * 模型没有任何办法知道这个工作流长什么样；所以这里先 get 到定义、压成摘要再入标签。
 */
async function applySlashWorkflow(workflow: SlashWorkflowItem) {
  if (props.disabled || slashChipPreparing.value) return
  slashChipPreparing.value = true
  slashLibraryError.value = ''
  try {
    const definition = await bridge.workflow.get(workflow.id)
    if (!definition) {
      slashLibraryError.value = t('agent.slashWorkflowNotFound')
      return
    }
    clearSlashTriggerChar()
    addSlashChip({
      kind: 'workflow',
      id: workflow.id,
      label: definition.name || workflow.name || workflow.id,
      key: `workflow:${workflow.id}`,
      content: describeWorkflow(definition),
    })
    closeSlashCommandMenu()
    void nextTick(() => {
      syncComposerHeight()
      inputRef.value?.focus()
    })
  } catch (e) {
    slashLibraryError.value = e instanceof Error ? e.message : String(e)
  } finally {
    slashChipPreparing.value = false
  }
}

/**
 * 引入一篇文档：选中时把正文快照进标签，并把文档库的物理位置一并带上。
 *
 * 文档正文存在 documents.sqlite 里，不在工作区，模型的 read_file 读不到；
 * 引入的语义就是「把这篇文档的内容带进这轮对话」，所以取 detail.content。
 *
 * 同时把库位置（storage）写进标签：正文只在引入当轮下发，历史轮次会被省略，
 * 模型需要自己回查时只能靠 `run_command` + sqlite3 —— 路径必须由主进程给
 * （线上 ~/8-forge-ai、本地开发 ~/8-forge-ai-dev 由主进程按运行环境解析）。
 */
async function applySlashDocument(document: SlashDocumentItem) {
  if (props.disabled || slashChipPreparing.value) return
  slashChipPreparing.value = true
  slashLibraryError.value = ''
  try {
    const [detail, storage] = await Promise.all([
      bridge.document.get(document.id),
      bridge.document.getStorage().catch(() => null),
    ])
    if (!detail) {
      slashLibraryError.value = t('agent.slashDocumentNotFound')
      return
    }
    clearSlashTriggerChar()
    addSlashChip({
      kind: 'document',
      id: document.id,
      label: detail.title || document.title || document.id,
      key: `document:${document.id}`,
      content: detail.content ?? '',
      ...(storage
        ? {
            storage: {
              dir: storage.dir,
              fileName: storage.fileName,
              displayDir: storage.displayDir,
            },
          }
        : {}),
    })
    closeSlashCommandMenu()
    void nextTick(() => {
      syncComposerHeight()
      inputRef.value?.focus()
    })
  } catch (e) {
    slashLibraryError.value = e instanceof Error ? e.message : String(e)
  } finally {
    slashChipPreparing.value = false
  }
}

/** 添加一个 slash 标签（去重） */
function addSlashChip(chip: SlashCommandChip) {
  const exists = slashChips.value.some((item) => item.key === chip.key)
  if (exists) return
  slashChips.value = [...slashChips.value, chip]
}

/** 移除指定 slash 标签 */
function removeSlashChip(key: string) {
  slashChips.value = slashChips.value.filter((item) => item.key !== key)
}

/** 将 slash 标签渲染成指令文本 */
function slashChipText(chip: SlashCommandChip): string {
  if (chip.kind === 'skill') return t('agent.slashSkillCommand', { id: chip.id })
  if (chip.kind === 'mcp') return t('agent.slashMcpCommand', { name: chip.label })
  if (chip.kind === 'workflow') return t('agent.slashWorkflowCommand', { name: chip.label })
  if (chip.kind === 'document') return t('agent.slashDocumentCommand', { title: chip.label })
  if (chip.kind === 'session') return t('agent.slashSessionCommand', { title: chip.label })
  return chip.label
}

/** 输入框内标签右侧的类型文案 */
function slashChipKindLabel(kind: SlashCommandChip['kind']) {
  if (kind === 'skill') return 'Skill'
  if (kind === 'mcp') return 'MCP'
  if (kind === 'workflow') return 'Workflow'
  if (kind === 'document') return 'Doc'
  if (kind === 'session') return 'Session'
  return 'File'
}

/**
 * 将 slash 标签转换成可持久化的 meta（file 以附件存在，其余都进 meta）。
 *
 * 产物会直接经 IPC 交给主进程，所以必须是纯对象：storage 是嵌套对象，
 * 原样带出去就是响应式 Proxy（见 toPlainSlashChipMeta 的说明）。
 */
function slashChipsToMeta(): SlashChipMeta[] {
  return slashChips.value
    .filter((chip) => chip.kind !== 'file')
    .map((chip) =>
      toPlainSlashChipMeta({
        kind: chip.kind as SlashChipMeta['kind'],
        id: chip.id,
        label: chip.label,
        key: chip.key,
        ...(chip.scope ? { scope: chip.scope } : {}),
        ...(chip.content ? { content: chip.content } : {}),
        // 存储位置要一直跟着标签走：正文在历史轮次会被省略，模型只能靠这个路径回查。
        ...(chip.storage ? { storage: chip.storage } : {}),
        // 会话标签的项目信息同理：正文被省略后，至少还能看出这段讨论属于哪个项目。
        ...(chip.projectName ? { projectName: chip.projectName } : {}),
        ...(chip.projectRootPath ? { projectRootPath: chip.projectRootPath } : {}),
      }),
    )
}

/** 发送前取出 slash 标签 meta 并清空标签（不再把指令文本合并进输入内容） */
function takeSlashChipsMeta(): SlashChipMeta[] {
  const meta = slashChipsToMeta()
  slashChips.value = []
  return meta
}

function handleCompositionStart() {
  isComposing.value = true
  emit('compositionstart')
}

function handleCompositionEnd() {
  isComposing.value = false
  emit('compositionend')
}

function openGitCommitPanel() {
  showSlashMenu.value = false
  showGitCommitPanel.value = true
  gitCommitMode.value = 'verify'
  gitCommitBranch.value = preferredRemoteGitBranch() || props.currentGitBranch?.trim() || ''
  if (input.value.trim() === '/') input.value = ''
  emit('load-git-branches')
  void nextTick(syncComposerHeight)
}

function cancelGitCommitPanel() {
  console.log('gitCommitSubmitting', gitCommitSubmitting.value)
  
  // if (gitCommitSubmitting.value) return
  // gitCommitActionRunId += 1
  // clearGitCommitActionExpireTimer()
  showGitCommitPanel.value = false
  // gitCommitMenu.value = null
  // gitCommitMessage.value = ''
  // gitCommitMode.value = 'verify'
  // gitCommitShouldPush.value = 'no'
  // gitCommitBypassHooks.value = false
  // gitCommitBranch.value = props.currentGitBranch?.trim() || ''
  // gitCommitPrefix.value = 'feat'
  // gitCommitLanguage.value = 'zh-CN'
  // gitCommitSubmitting.value = false
  
  // gitCommitDirectAction.value = null
  // void nextTick(syncComposerHeight)
}

function confirmGitCommitPanel() {
  const message = gitCommitMessage.value.trim()
  submitGitCommit(message)
}

function submitGitCommit(message: string, options?: { closeOnResolve?: boolean; shouldPush?: boolean; runId?: number, makeAiCommitToastId?: number }) {
  if (!message.trim() || gitCommitSubmitting.value) return
  const runId = options?.runId ?? startGitCommitActionExpireTimer()
  gitCommitSubmitting.value = true
  gitCommitMenu.value = null

  emit('git-commit-command', {
    message: message.trim(),
    shouldPush: options?.shouldPush ?? gitCommitShouldPush.value === 'yes',
    branch: selectedGitBranchLabel(),
    bypassHooks: gitCommitBypassHooks.value,
    makeAiCommitToastId: options?.makeAiCommitToastId,
    resolve() {
      if (!finishGitCommitAction(runId)) return
      if (options?.closeOnResolve !== false) cancelGitCommitPanel()
    },
    reject(error?: unknown) {
      if (!finishGitCommitAction(runId)) return
      const message = error instanceof Error ? error.message : String(error ?? '')
      if (message.includes(AgentErrors.NO_GIT_CHANGES)) {
        gitCommitMessage.value = ''
        void nextTick(syncComposerHeight)
      }
    },
  })
}

function requestGitCommitMessage(options?: { commitAfterGenerate?: boolean; shouldPush?: boolean; action?: 'commit' | 'push' }) {
  if (gitCommitGenerating.value || gitCommitSubmitting.value) return false
  if (options?.shouldPush && !remoteGitBranches.value.length) return false

  // loading
  const makeAiCommitToastId = toast.show(t("agent.makeAiCommit"), "success", GIT_COMMIT_GENERATE_TOAST_MS);

  const runId = startGitCommitActionExpireTimer()
  if (gitCommitMode.value === 'aiDirect') gitCommitMessage.value = ''
  gitCommitDirectAction.value = options?.action ?? null
  gitCommitGenerating.value = true

  emit('generate-git-commit-message', {
    prefix: gitCommitPrefix.value,
    language: gitCommitLanguage.value,
    resolve(message: string) {
      if (runId !== gitCommitActionRunId) return
      gitCommitGenerating.value = false
      gitCommitMessage.value = message
      void nextTick(syncComposerHeight)
      if (options?.commitAfterGenerate) {
        submitGitCommit(message, { shouldPush: options.shouldPush, runId, makeAiCommitToastId })
      } else {
        finishGitCommitAction(runId)
        toast.dismiss(makeAiCommitToastId)
      }
    },
    reject(error?: unknown) {
      if (!finishGitCommitAction(runId)) return
      const message = error instanceof Error ? error.message : String(error ?? '')
      if (gitCommitMode.value === 'aiDirect' || message.includes(AgentErrors.NO_GIT_CHANGES)) {
        gitCommitMessage.value = ''
      }
      void nextTick(syncComposerHeight)
      toast.dismiss(makeAiCommitToastId)
    },
  })
  return true
}

function generateAndCommitOnly() {
  requestGitCommitMessage({ commitAfterGenerate: true, shouldPush: false, action: 'commit' })
}

function generateCommitAndPush() {
  requestGitCommitMessage({ commitAfterGenerate: true, shouldPush: true, action: 'push' })
}

async function updateModelMenuPosition() {
  const button = modelButtonRef.value
  if (!button) return

  const rect = button.getBoundingClientRect()
  const menuWidth = Math.min(320, Math.max(240, rect.width))
  const margin = 12
  const left = Math.min(
    Math.max(rect.right - menuWidth, margin),
    window.innerWidth - menuWidth - margin,
  )
  modelMenuStyle.value = {
    left: `${Math.round(left)}px`,
    bottom: `${Math.round(window.innerHeight - rect.top + 8)}px`,
    width: `${Math.round(menuWidth)}px`,
  }
  await nextTick()
}

async function toggleModelMenu() {
  if (props.disabled) return
  hideButtonTooltip()
  showModelMenu.value = !showModelMenu.value
  if (showModelMenu.value) await updateModelMenuPosition()
}

async function updateTrustMenuPosition() {
  const button = trustButtonRef.value
  if (!button) return

  const rect = button.getBoundingClientRect()
  const menuWidth = Math.min(416, Math.max(280, rect.width))
  const margin = 12
  const left = Math.min(
    Math.max(rect.left, margin),
    window.innerWidth - menuWidth - margin,
  )
  trustMenuStyle.value = {
    left: `${Math.round(left)}px`,
    bottom: `${Math.round(window.innerHeight - rect.top + 8)}px`,
    width: `${Math.round(menuWidth)}px`,
  }
  await nextTick()
}

async function toggleTrustMenu() {
  if (props.disabled) return
  hideButtonTooltip()
  showTrustMenu.value = !showTrustMenu.value
  if (showTrustMenu.value) await updateTrustMenuPosition()
}

async function updateReasoningMenuPosition() {
  const button = reasoningButtonRef.value
  if (!button) return

  const rect = button.getBoundingClientRect()
  const menuWidth = 184
  const margin = 12
  const left = Math.min(
    Math.max(rect.right - menuWidth, margin),
    window.innerWidth - menuWidth - margin,
  )
  reasoningMenuStyle.value = {
    left: `${Math.round(left)}px`,
    bottom: `${Math.round(window.innerHeight - rect.top + 8)}px`,
    width: `${menuWidth}px`,
  }
  await nextTick()
}

async function toggleReasoningMenu() {
  if (props.disabled) return
  hideButtonTooltip()
  showReasoningMenu.value = !showReasoningMenu.value
  if (showReasoningMenu.value) await updateReasoningMenuPosition()
}

async function updateBranchOpsMenuPosition() {
  const button = branchOpsButtonRef.value
  if (!button) return

  const rect = button.getBoundingClientRect()
  const menuWidth = Math.min(360, Math.max(280, rect.width + 120))
  const margin = 12
  const left = Math.min(
    Math.max(rect.left, margin),
    window.innerWidth - menuWidth - margin,
  )
  branchOpsMenuStyle.value = {
    left: `${Math.round(left)}px`,
    bottom: `${Math.round(window.innerHeight - rect.top + 8)}px`,
    width: `${Math.round(menuWidth)}px`,
  }
  await nextTick()
}

async function scrollBranchOpsToCurrentBranch() {
  if (!showBranchOpsMenu.value) return
  await nextTick()
  const optionsEl = branchOpsOptionsRef.value
  if (!optionsEl) return

  const currentBranch = props.currentGitBranch?.trim()
  if (!currentBranch) return

  const currentItem = Array.from(optionsEl.querySelectorAll<HTMLElement>('[data-branch-name]'))
    .find((item) => item.dataset.branchName === currentBranch)
  currentItem?.scrollIntoView({ block: 'center' })
}

function handleBranchOptionMouseEnter(branch: string, event: MouseEvent) {
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement)) return;

  const label = target.querySelector<HTMLElement>(
    ".composer-branch-option-label",
  );
  const realContent = target.querySelector<HTMLElement>(
    ".composer-branch-option-label .real-content",
  );
  
  if (!label || !realContent || realContent.scrollWidth <= label.clientWidth - 5) {
    hideButtonTooltip();
    return;
  }

  showButtonTooltip(event, branch, "top", { followMouseOnShow: false, variant: 'branch-name' });
}

async function toggleBranchOpsMenu() {
  if (!props.showGitBranchOperations || props.disabled) return
  hideButtonTooltip()
  showBranchOpsMenu.value = !showBranchOpsMenu.value
  showModelMenu.value = false
  showTrustMenu.value = false
  showReasoningMenu.value = false
  gitCommitMenu.value = null
  branchOpsCreating.value = false
  branchOpsSearch.value = ''
  branchOpsNewBranch.value = ''
  if (showBranchOpsMenu.value) {
    emit('load-git-branches')
    await updateBranchOpsMenuPosition()
    await scrollBranchOpsToCurrentBranch()
  }
}

function closeBranchOpsMenu() {
  showBranchOpsMenu.value = false
  branchOpsCreating.value = false
  branchOpsSearch.value = ''
  branchOpsNewBranch.value = ''
}

function refreshComposerGitBranches() {
  if (!props.showGitBranchOperations || props.disabled || props.gitBranchActionLoading) return
  hideButtonTooltip()
  branchOpsCreating.value = false
  branchOpsSearch.value = ''
  branchOpsNewBranch.value = ''
  gitCommitMenu.value = null
  emit('load-git-branches', { showLoading: true })
}

function switchComposerGitBranch(branch: string) {
  const target = branch.trim()
  if (!target || target === props.currentGitBranch || props.gitBranchActionLoading) return
  closeBranchOpsMenu()
  emit('switch-git-branch', target)
}

function startCreateComposerGitBranch() {
  branchOpsCreating.value = true
  branchOpsNewBranch.value = branchOpsSearch.value.trim()
  void nextTick(syncComposerHeight)
}

function cancelCreateComposerGitBranch() {
  branchOpsCreating.value = false
  branchOpsNewBranch.value = ''
  void nextTick(syncComposerHeight)
}

function createComposerGitBranch() {
  const branch = normalizedNewBranchName.value
  if (!branch || props.gitBranchActionLoading) return
  const baseBranch = props.currentGitBranch?.trim() || undefined
  closeBranchOpsMenu()
  emit('create-git-branch', branch, baseBranch)
}

function injectCommonPrompt(content: string) {
  const prompt = content.trim()
  if (!prompt || props.disabled) return
  input.value = input.value.trim() ? `${input.value.trimEnd()}\n\n${prompt}` : prompt
  void nextTick(() => {
    syncComposerHeight()
    inputRef.value?.focus()
    inputRef.value?.setSelectionRange(input.value.length, input.value.length)
  })
}

function handleBranchOpsCreateKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    cancelCreateComposerGitBranch()
    return
  }
  if (event.key !== 'Enter') return
  event.preventDefault()
  createComposerGitBranch()
}

function handleSwitchModel(modelId: string) {
  showModelMenu.value = false
  emit('switch-model', modelId)
}

function trustModeLabel() {
  return trustMode.value === 'full' ? t('agent.trustFull') : t('agent.trustAsk')
}

function currentReasoningEffort(): ModelReasoningEffort {
  return props.activeModel?.reasoningEffort ?? 'off'
}

function reasoningEffortLabel(effort = currentReasoningEffort()) {
  const option = reasoningOptions.find((item) => item.value === effort)
  return option ? t(option.labelKey) : effort
}

function selectTrustMode(mode: AgentTrustDepth) {
  hideButtonTooltip()
  trustMode.value = mode
  showTrustMenu.value = false
  emit('trust-depth-change', mode)
}

function selectReasoningEffort(effort: ModelReasoningEffort) {
  hideButtonTooltip()
  showReasoningMenu.value = false
  emit('reasoning-effort-change', effort)
}

function px(value: string) {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function updateCodeReviewTitleVisibility() {
  const title = codeReviewTitleRef.value
  const branchOpsButton = branchOpsButtonRef.value
  if (!title) return

  const chatMain = composerEl.value?.closest<HTMLElement>('.chat-main')
  const chatMainWidth = chatMain?.getBoundingClientRect().width ?? Number.POSITIVE_INFINITY

  // 仅在 chat-main 宽度小于 565px 时，才按标题自身宽度判断是否隐藏。
  if (chatMainWidth >= 565) {
    codeReviewTitleHidden.value = false
    title.classList.remove('is-hidden')
    branchOpsButton?.classList.remove('is-hidden')
    return
  }

  // display: none 后元素宽度为 0，测量前需临时恢复显示，确保容器变宽时能再次出现。
  title.classList.remove('is-hidden')
  const shouldHide = title.getBoundingClientRect().width < 48
  codeReviewTitleHidden.value = shouldHide
  title.classList.toggle('is-hidden', shouldHide)

  branchOpsButton?.classList.toggle('is-hidden', true)
}

/**
 * 量出 textarea 的**内容**高度（文字 + 内边距），不含任何被父级拉伸出来的空白。
 *
 * 为什么不能直接读 scrollHeight：
 *   `.composer-box` 是 flex 列容器，而 `.composer-input` 带 `flex: 1`（见 CSS）。
 *   在 flex 布局里，`height: auto` 完全不起作用——flex-basis 会把它覆盖掉，
 *   于是 textarea 被拉伸填满整个盒子，`scrollHeight` 量到的是「被撑开的盒子高度」，
 *   而不是真实文字高度。
 *   这会形成正反馈：syncComposerHeight 按这个虚高值把容器撑大 1px，下一次测量
 *   基线又高 1px …… 表现为「每多输入一个字符，整块输入区就上移一点」。
 *
 * 所以测量期间临时把 textarea 从 flex 流里摘出来（`flex: 0 0 auto` + `height: 0`
 * + `overflow: hidden`），让它按内容自然撑开后再读 scrollHeight，最后原样恢复。
 */
function measureInputContentHeight(textarea: HTMLTextAreaElement) {
  const prevFlex = textarea.style.flex
  const prevMinHeight = textarea.style.minHeight
  const prevHeight = textarea.style.height
  // CSS 里 `.composer-input` 写了 `overflow-y: auto !important`，
  // 普通内联样式压不住它，必须同样带 important 才能临时关掉滚动条。
  const prevOverflow = textarea.style.getPropertyValue('overflow')
  const prevOverflowPriority = textarea.style.getPropertyPriority('overflow')

  textarea.style.flex = '0 0 auto'
  textarea.style.minHeight = '0px'
  textarea.style.height = '0px'
  // 避免临时出现的滚动条影响换行宽度，导致测出的行数偏多。
  textarea.style.setProperty('overflow', 'hidden', 'important')

  const contentHeight = textarea.scrollHeight

  textarea.style.flex = prevFlex
  textarea.style.minHeight = prevMinHeight
  textarea.style.height = prevHeight
  if (prevOverflow) {
    textarea.style.setProperty('overflow', prevOverflow, prevOverflowPriority)
  } else {
    textarea.style.removeProperty('overflow')
  }

  return contentHeight
}

function syncComposerHeight() {
  const textarea = inputRef.value
  const composer = composerEl.value
  const box = composerBoxRef.value
  const toolbar = toolbarRef.value
  if (!textarea || !composer || !box || !toolbar) return

  const contentHeight = measureInputContentHeight(textarea)
  const inputHeight = Math.min(INPUT_MAX_HEIGHT, Math.max(INPUT_MIN_HEIGHT, contentHeight))
  textarea.style.height = `${inputHeight}px`
  textarea.style.overflowY = contentHeight > INPUT_MAX_HEIGHT ? 'auto' : 'hidden'

  const composerStyle = window.getComputedStyle(composer)
  const boxStyle = window.getComputedStyle(box)
  const rowGap = px(composerStyle.rowGap || composerStyle.gap)
  const verticalPadding = px(composerStyle.paddingTop) + px(composerStyle.paddingBottom)
  const boxBorder = px(boxStyle.borderTopWidth) + px(boxStyle.borderBottomWidth)
  const attachmentHeight = attachmentListRef.value?.offsetHeight ?? 0
  const branchBarHeight = branchBarRef.value?.offsetHeight ?? 0
  const minHeight = props.pendingAttachments.length ? ATTACHMENT_MIN_HEIGHT : BASE_MIN_HEIGHT
  const targetHeight = Math.max(
    minHeight,
    Math.ceil(verticalPadding + rowGap * (branchBarHeight ? 2 : 1) + toolbar.offsetHeight + attachmentHeight + branchBarHeight + inputHeight + boxBorder),
  )

  emit('height-change', targetHeight)
}

function closeFloatingMenus() {
  hideButtonTooltip()
  closeSlashCommandMenu()
  gitCommitMenu.value = null
  showModelMenu.value = false
  showTrustMenu.value = false
  showReasoningMenu.value = false
  closeBranchOpsMenu()
}

function handleInputKeydown(event: KeyboardEvent) {
  if (props.disabled) {
    event.preventDefault()
    return
  }
  if (showSlashMenu.value) {
    if (event.key === 'Escape') {
      event.preventDefault()
      if (slashView.value !== 'root') {
        // 与头部返回按钮同一套层级语义：会话列表里先退回项目列表
        slashHeaderBack()
        return
      }
      closeSlashCommandMenu()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      slashMoveActive(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      slashActivateCurrent()
      return
    }
  }

  if (event.key === 'Enter' && !event.shiftKey && !isComposing.value && slashChips.value.length) {
    // 有 slash 标签时，发送前把标签 meta 取出并随 send 事件交回父组件持久化
    event.preventDefault()
    const meta = takeSlashChipsMeta()
    void nextTick(syncComposerHeight)
    emit('send', meta)
    return
  }

  emit('keydown', event)
}

function handleStopClick() {
  if (props.disabled) return
  hideButtonTooltip()
  emit('stop')
}

function handleSendClick() {
  if (props.disabled || props.isPending || composerSendDisabled.value) return
  hideButtonTooltip()
  const meta = takeSlashChipsMeta()
  void nextTick(() => {
    syncComposerHeight()
    emit('send', meta)
  })
}

function handleDocumentClick(event: MouseEvent) {
  const target = event.target as Node | null
  if (!target) return
  const element = event.target as HTMLElement | null

  if (
    showModelMenu.value &&
    !modelButtonRef.value?.contains(target) &&
    !modelMenuRef.value?.contains(target)
  ) {
    showModelMenu.value = false
  }

  if (showTrustMenu.value && !trustButtonRef.value?.contains(target)) {
    if (!trustMenuRef.value?.contains(target)) {
      showTrustMenu.value = false
    }
  }

  if (showReasoningMenu.value && !reasoningSwitcherRef.value?.contains(target)) {
    if (!reasoningMenuRef.value?.contains(target)) {
      showReasoningMenu.value = false
    }
  }

  if (showSlashMenu.value && !composerEl.value?.contains(target)) {
    closeSlashCommandMenu()
  }

  if (
    showBranchOpsMenu.value &&
    !branchOpsButtonRef.value?.contains(target) &&
    !branchOpsMenuRef.value?.contains(target)
  ) {
    closeBranchOpsMenu()
  }

  if (showGitCommitPanel.value && !element?.closest('.git-commit-panel')) {
    cancelGitCommitPanel()
    return
  }

  if (gitCommitMenu.value && !element?.closest('.git-commit-custom-select')) {
    gitCommitMenu.value = null
  }
}

watch(
  () => input.value,
  (value) => {
    if (!props.enableSlashCommands || showGitCommitPanel.value) {
      showSlashMenu.value = false
      return
    }
    const trimmed = value.trim()
    if (trimmed === '/') {
      showSlashMenu.value = true
      slashView.value = 'root'
      slashSearch.value = ''
      slashActiveIndex.value = 0
      slashTriggerText.value = '/'
      return
    }
    // 前缀命令：/file、/skill、/mcp、/session 支持完整命中与前缀命中（/s、/sk、/fi、/m），后面可跟空格 + 搜索词
    const slashMatch = trimmed.match(/^\/([a-zA-Z]+)(?:\s+(.*))?$/)
    if (slashMatch) {
      const word = slashMatch[1].toLowerCase()
      const rest = slashMatch[2] ?? ''
      const targetView = matchSlashPrefix(word)
      if (targetView) {
        showSlashMenu.value = true
        slashView.value = targetView
        slashSearch.value = rest
        slashActiveIndex.value = 0
        // 真实输入里前缀可能带有搜索词（如 /skill skillname），仅当无搜索词时整段才算触发文本
        slashTriggerText.value = trimmed
        if (targetView === 'file') {
          void loadSlashDirectory('')
        } else if (targetView === 'session') {
          slashSessionProject.value = null
          slashSessionMetas.value = []
          void loadSlashSessionProjects()
        } else if (targetView === 'workflow') {
          void loadSlashWorkflows()
        } else if (targetView === 'document') {
          void loadSlashDocuments()
        }
        return
      }
    }
    showSlashMenu.value = false
    slashTriggerText.value = ''
  },
)

watch(
  () => props.currentGitBranch,
  () => {
    if (gitCommitShouldPush.value === 'yes' && !remoteGitBranches.value.includes(gitCommitBranch.value)) {
      gitCommitBranch.value = preferredRemoteGitBranch() || props.currentGitBranch?.trim() || ''
    }
  },
  { immediate: true },
)

watch([remoteGitBranches, gitCommitShouldPush], () => {
  if (gitCommitShouldPush.value !== 'yes') return
  gitCommitBranch.value = preferredRemoteGitBranch() || props.currentGitBranch?.trim() || ''
})

watch(gitCommitMode, (mode) => {
  if (mode === 'aiDirect') {
    prepareGitCommitDirectMode()
  } else {
    gitCommitShouldPush.value = 'no'
  }
  void nextTick(syncComposerHeight)
})

watch(
  () => [input.value, props.pendingAttachments.length],
  () => nextTick(syncComposerHeight),
  { flush: 'post' },
)

watch(
  () => slashChips.value.length,
  () => nextTick(syncComposerHeight),
  { flush: 'post' },
)

onMounted(() => {
  document.addEventListener('click', handleDocumentClick, true)
  void nextTick(() => {
    syncComposerHeight()
    updateCodeReviewTitleVisibility()
    const layout = branchBarRef.value
    const chatMain = composerEl.value?.closest<HTMLElement>('.chat-main')
    if (typeof ResizeObserver !== 'undefined') {
      codeReviewTitleLayoutResizeObserver = new ResizeObserver(updateCodeReviewTitleVisibility)
      if (layout) codeReviewTitleLayoutResizeObserver.observe(layout)
      if (chatMain) codeReviewTitleLayoutResizeObserver.observe(chatMain)
    }
  })
})

onBeforeUnmount(() => {
  gitCommitActionRunId += 1
  clearGitCommitActionExpireTimer()
  codeReviewTitleLayoutResizeObserver?.disconnect()
  codeReviewTitleLayoutResizeObserver = null
  document.removeEventListener('click', handleDocumentClick, true)
})

watch([showTrustMenu, showReasoningMenu, showGitCommitPanel, showSlashMenu], () => nextTick(syncComposerHeight))

// 搜索词变化时内容列表回到顶部（头部搜索框本身不滚动）
watch(slashSearch, () => {
  void nextTick(slashResetListScroll)
})

watch(
  [showBranchOpsMenu, filteredBranchOpsBranches, () => props.currentGitBranch],
  () => {
    if (!showBranchOpsMenu.value) return
    void scrollBranchOpsToCurrentBranch()
  },
  { flush: 'post' },
)

defineExpose({
  modelMenuRef,
  showModelMenu,
  trustMode,
  focusInput,
  syncComposerHeight,
  closeModelMenu: closeFloatingMenus,
})
</script>

<template>
  <div ref="composerEl" class="composer">
    <div v-if="showSlashMenu" ref="slashMenuRef" class="slash-command-menu" @click.stop>
      <div class="slash-command-head">
        <button
          v-if="showSlashHeaderBack"
          type="button"
          class="slash-command-back"
          :aria-label="t('agent.slashBackToCommands')"
          :title="t('agent.slashBackToCommands')"
          @mousedown.prevent
          @click="slashHeaderBack"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path fill="currentColor" d="M9.85 3.15a.5.5 0 0 1 0 .7L6.71 7H12.5a.5.5 0 0 1 0 1H6.71l3.14 3.15a.5.5 0 0 1-.7.7l-4-4a.5.5 0 0 1 0-.7l4-4a.5.5 0 0 1 .7 0Z" />
          </svg>
        </button>
        <span class="slash-command-head-title">
          <template v-if="slashView === 'session' && slashSessionProject">
            {{ t('agent.slashSessionTitle') }}
            <span class="slash-command-head-scope">{{ slashSessionProject.name }}</span>
          </template>
          <template v-else>{{ t('agent.slashCommandTitle') }}</template>
        </span>
        <kbd>/</kbd>
      </div>
      <div v-if="slashView === 'root'" class="slash-search-row">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" />
        </svg>
        <input
          v-model="slashSearch"
          type="search"
          :placeholder="t('agent.slashSearchPlaceholder')"
          @focus.stop
          @keydown="handleSlashSearchKeydown"
        />
      </div>
      <template v-if="slashView === 'root'">
        <div class="slash-command-list">
          <button
            v-for="(item, index) in filteredSlashRootItems"
            :key="item.view + (item.key ?? '')"
            type="button"
            class="slash-command-item"
            :class="{ active: slashActiveIndex === index }"
            @mouseenter="slashActiveIndex = index"
            @click="slashRootItemClick(item)"
          >
            <span class="slash-command-icon" aria-hidden="true">
              <svg v-if="item.icon === 'builtin'" viewBox="0 0 16 16">
                <path fill="currentColor" d="M1.5 2.75A1.25 1.25 0 0 1 2.75 1.5h3.5A1.25 1.25 0 0 1 7.5 2.75v3.5A1.25 1.25 0 0 1 6.25 7.5h-3.5A1.25 1.25 0 0 1 1.5 6.25v-3.5Zm7 0A1.25 1.25 0 0 1 9.75 1.5h3.5a1.25 1.25 0 0 1 1.25 1.25v3.5A1.25 1.25 0 0 1 13.25 7.5h-3.5A1.25 1.25 0 0 1 8.5 6.25v-3.5Zm-7 7A1.25 1.25 0 0 1 2.75 8.5h3.5A1.25 1.25 0 0 1 7.5 9.75v3.5A1.25 1.25 0 0 1 6.25 14.5h-3.5A1.25 1.25 0 0 1 1.5 13.25v-3.5Zm7 0A1.25 1.25 0 0 1 9.75 8.5h3.5a1.25 1.25 0 0 1 1.25 1.25v3.5a1.25 1.25 0 0 1-1.25 1.25h-3.5a1.25 1.25 0 0 1-1.25-1.25v-3.5Z" />
              </svg>
              <svg v-else-if="item.icon === 'projectInfo'" viewBox="0 0 16 16">
                <path fill="currentColor" d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm0 1a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11Zm0 1.75a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8ZM8 7.5a.6.6 0 0 1 .6.6v3.4a.6.6 0 0 1-1.2 0V8.1a.6.6 0 0 1 .6-.6Z" />
              </svg>
              <svg v-else-if="item.icon === 'file'" viewBox="0 0 16 16">
                <path fill="currentColor" d="M3 2.5A1.5 1.5 0 0 1 4.5 1h5.1c.4 0 .78.16 1.06.44l2.9 2.9c.28.28.44.66.44 1.06v8.1A1.5 1.5 0 0 1 12.5 15h-8A1.5 1.5 0 0 1 3 13.5v-11Zm6.5-.25V5a.5.5 0 0 0 .5.5h2.75L9.5 2.25ZM5.5 8a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1h-5Zm0 2.25a.5.5 0 0 0 0 1h3.75a.5.5 0 0 0 0-1H5.5Z" />
              </svg>
              <svg v-else-if="item.icon === 'skill'" viewBox="0 0 16 16">
                <path fill="currentColor" d="M8 1.25 9.2 5.1l3.9 1.15-3.9 1.2L8 11.25 6.8 7.45 2.9 6.25 6.8 5.1 8 1.25Zm4.2 8.2.55 1.8 1.8.55-1.8.55-.55 1.8-.55-1.8-1.8-.55 1.8-.55.55-1.8ZM4 10.1l.45 1.45 1.45.45-1.45.45L4 13.9l-.45-1.45L2.1 12l1.45-.45L4 10.1Z" />
              </svg>
              <svg v-else-if="item.icon === 'mcp'" viewBox="0 0 16 16">
                <path fill="currentColor" d="M3 2.5A1.5 1.5 0 0 1 4.5 1h7A1.5 1.5 0 0 1 13 2.5v5.3a1.5 1.5 0 0 1-1.5 1.5H10.1l.55 1.2a.5.5 0 0 1-.08.36l-1.5 2a.5.5 0 0 1-.82-.05L7.3 11.6 5.72 14.1a.5.5 0 0 1-.82.05l-1.5-2a.5.5 0 0 1-.08-.36L3.9 9.3H3.5A1.5 1.5 0 0 1 2 7.8V2.5l1-.09v-.06Zm1.5-.5A.5.5 0 0 0 4 2.5v5.3a.5.5 0 0 0 .5.5H6a.5.5 0 0 1 .48.64l-.58 1.7.02.03 1.08 1.27 1.26 1.67L7.3 2H4.5Zm7 0H8.6v5.3h2.9a.5.5 0 0 0 .5-.5V2.5a.5.5 0 0 0-.5-.5ZM5 5a.5.5 0 0 1 .5-.5h4a.5.5 0 0 1 0 1h-4A.5.5 0 0 1 5 5Zm0 2a.5.5 0 0 1 .5-.5h4a.5.5 0 0 1 0 1h-4A.5.5 0 0 1 5 7Z" />
              </svg>
              <svg v-else-if="item.icon === 'session'" viewBox="0 0 16 16">
                <path fill="currentColor" d="M8 2c3.6 0 6.5 2.32 6.5 5.2 0 2.88-2.9 5.2-6.5 5.2-.63 0-1.24-.07-1.82-.2l-2.42 1.5a.5.5 0 0 1-.75-.5l.28-1.72C1.9 10.4 1.5 8.87 1.5 7.2 1.5 4.32 4.4 2 8 2Zm-2.3 4.2a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7Zm4.6 0a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7Z" />
              </svg>
              <svg v-else-if="item.icon === 'workflow'" viewBox="0 0 16 16">
                <path fill="currentColor" d="M2.5 2h3A1.5 1.5 0 0 1 7 3.5v1A1.5 1.5 0 0 1 5.5 6h-3A1.5 1.5 0 0 1 1 4.5v-1A1.5 1.5 0 0 1 2.5 2Zm0 8h3A1.5 1.5 0 0 1 7 11.5v1A1.5 1.5 0 0 1 5.5 14h-3A1.5 1.5 0 0 1 1 12.5v-1A1.5 1.5 0 0 1 2.5 10Zm8-4h3A1.5 1.5 0 0 1 15 7.5v1A1.5 1.5 0 0 1 13.5 10h-3A1.5 1.5 0 0 1 9 8.5v-1A1.5 1.5 0 0 1 10.5 6ZM7 4.3h1.2a.5.5 0 0 1 0 1H7v-1Zm0 6.4h1.2a.5.5 0 0 1 0 1H7v-1Z" />
              </svg>
              <svg v-else-if="item.icon === 'document'" viewBox="0 0 16 16">
                <path fill="currentColor" d="M3.5 1.75A.75.75 0 0 1 4.25 1h5.4c.3 0 .58.12.79.33l2.23 2.23c.21.21.33.49.33.79v9.4a.75.75 0 0 1-.75.75h-8a.75.75 0 0 1-.75-.75V1.75Zm5.75.9V4.5h1.85L9.25 2.65ZM5.5 6.5a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1h-5Zm0 2.25a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1h-5Zm0 2.25a.5.5 0 0 0 0 1h3a.5.5 0 0 0 0-1h-3Z" />
              </svg>
              <svg v-else viewBox="0 0 16 16">
                <path fill="currentColor" d="M3 2.5A1.5 1.5 0 0 1 4.5 1h5.1c.4 0 .78.16 1.06.44l2.9 2.9c.28.28.44.66.44 1.06v8.1A1.5 1.5 0 0 1 12.5 15h-8A1.5 1.5 0 0 1 3 13.5v-11Zm6.5-.25V5a.5.5 0 0 0 .5.5h2.75L9.5 2.25ZM5.5 8a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1h-5Zm0 2.25a.5.5 0 0 0 0 1h3.75a.5.5 0 0 0 0-1H5.5Z" />
              </svg>
            </span>
            <span class="slash-command-copy">
              <strong>{{ item.title }}</strong>
              <small>{{ item.desc }}</small>
            </span>
            <span class="slash-command-key">{{ slashRootKeyLabel(item.icon) }}</span>
          </button>
          <div v-if="!filteredSlashRootItems.length" class="slash-command-empty">{{ t('agent.slashNoMatch') }}</div>
        </div>
      </template>

      <template v-else-if="slashView === 'file'">
        <div class="slash-file-bar">
          <button
            v-if="!(!slashDirPath || slashDirLoading)"
            type="button"
            class="slash-file-back"
            :disabled="!slashDirPath || slashDirLoading"
            :aria-label="t('agent.slashBack')"
            @click="slashDirUp"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M9.85 3.15a.5.5 0 0 1 0 .7L6.71 7H12.5a.5.5 0 0 1 0 1H6.71l3.14 3.15a.5.5 0 0 1-.7.7l-4-4a.5.5 0 0 1 0-.7l4-4a.5.5 0 0 1 .7 0Z" /></svg>
          </button>
          <span class="slash-file-path">{{ slashDirPath || t('agent.slashFileRoot') }}</span>
        </div>
        <div class="slash-search-row">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" />
          </svg>
          <input
            v-model="slashSearch"
            type="search"
            :placeholder="t('agent.slashFileSearchPlaceholder')"
            @focus.stop
            @keydown="handleSlashSearchKeydown"
          />
        </div>
        <div class="slash-command-list">
          <div v-if="slashDirLoading" class="slash-command-empty">{{ t('common.loading') }}</div>
          <div v-else-if="slashDirError" class="slash-command-empty slash-command-error">{{ slashDirError }}</div>
          <button
            v-for="(item, index) in filteredSlashDirectory"
            :key="item.absolutePath"
            type="button"
            class="slash-command-item"
            :class="{ 'is-dir': item.isDirectory, active: slashActiveIndex === index }"
            @mouseenter="slashActiveIndex = index"
            @click="slashDirEnter(item)"
          >
            <span class="slash-command-icon" aria-hidden="true">
              <svg v-if="item.isDirectory" viewBox="0 0 16 16">
                <path fill="currentColor" d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1c.4 0 .78.16 1.06.44l.9.9c.14.14.33.22.53.22H13a1.5 1.5 0 0 1 1.5 1.5v7.5A1.5 1.5 0 0 1 13 14H3a1.5 1.5 0 0 1-1.5-1.5v-9ZM3 3a.5.5 0 0 0-.5.5v9a.5.5 0 0 0 .5.5h10a.5.5 0 0 0 .5-.5V5a.5.5 0 0 0-.5-.5H9.06a.72.72 0 0 1-.53-.22l-.9-.9a.5.5 0 0 0-.35-.15H3Z" />
              </svg>
              <svg v-else viewBox="0 0 16 16">
                <path fill="currentColor" d="M3 2.5A1.5 1.5 0 0 1 4.5 1h5.1c.4 0 .78.16 1.06.44l2.9 2.9c.28.28.44.66.44 1.06v8.1A1.5 1.5 0 0 1 12.5 15h-8A1.5 1.5 0 0 1 3 13.5v-11Zm6.5-.25V5a.5.5 0 0 0 .5.5h2.75L9.5 2.25Z" />
              </svg>
            </span>
            <span class="slash-command-copy">
              <strong>{{ item.name }}</strong>
            </span>
            <span class="slash-command-key">{{ item.isDirectory ? 'Dir' : 'File' }}</span>
          </button>
          <div v-if="!slashDirLoading && !slashDirError && !filteredSlashDirectory.length" class="slash-command-empty">{{ t('agent.slashNoMatch') }}</div>
        </div>
      </template>

      <template v-else-if="slashView === 'skill'">
        <div class="slash-search-row">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" />
          </svg>
          <input
            v-model="slashSearch"
            type="search"
            :placeholder="t('agent.slashSkillSearchPlaceholder')"
            @focus.stop
            @keydown="handleSlashSearchKeydown"
          />
        </div>
        <div class="slash-command-list">
          <button
            v-for="(skill, index) in filteredSlashSkills"
            :key="skill.id"
            type="button"
            class="slash-command-item"
            :class="{ active: slashActiveIndex === index }"
            @mouseenter="slashActiveIndex = index"
            @click="applySlashSkill(skill)"
          >
            <span class="slash-command-icon" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <path fill="currentColor" d="M8 1.25 9.2 5.1l3.9 1.15-3.9 1.2L8 11.25 6.8 7.45 2.9 6.25 6.8 5.1 8 1.25Zm4.2 8.2.55 1.8 1.8.55-1.8.55-.55 1.8-.55-1.8-1.8-.55 1.8-.55.55-1.8ZM4 10.1l.45 1.45 1.45.45-1.45.45L4 13.9l-.45-1.45L2.1 12l1.45-.45L4 10.1Z" />
              </svg>
            </span>
            <span class="slash-command-copy">
              <strong>{{ skill.name || skill.id }}</strong>
              <small>{{ skill.description }}</small>
            </span>
            <span class="slash-command-key">{{ skill.scope === 'project' ? 'Project' : 'Global' }}</span>
          </button>
          <div v-if="!filteredSlashSkills.length" class="slash-command-empty">{{ t('agent.slashNoMatch') }}</div>
        </div>
      </template>

      <template v-else-if="slashView === 'mcp'">
        <div class="slash-search-row">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" />
          </svg>
          <input
            v-model="slashSearch"
            type="search"
            :placeholder="t('agent.slashMcpSearchPlaceholder')"
            @focus.stop
            @keydown="handleSlashSearchKeydown"
          />
        </div>
        <div class="slash-command-list">
          <button
            v-for="(mcp, index) in filteredSlashMcpServers"
            :key="mcp.id"
            type="button"
            class="slash-command-item"
            :class="{ active: slashActiveIndex === index }"
            @mouseenter="slashActiveIndex = index"
            @click="applySlashMcp(mcp)"
          >
            <span class="slash-command-icon" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <path fill="currentColor" d="M3 2.5A1.5 1.5 0 0 1 4.5 1h7A1.5 1.5 0 0 1 13 2.5v5.3a1.5 1.5 0 0 1-1.5 1.5H10.1l.55 1.2a.5.5 0 0 1-.08.36l-1.5 2a.5.5 0 0 1-.82-.05L7.3 11.6 5.72 14.1a.5.5 0 0 1-.82.05l-1.5-2a.5.5 0 0 1-.08-.36L3.9 9.3H3.5A1.5 1.5 0 0 1 2 7.8V2.5l1-.09v-.06Zm1.5-.5A.5.5 0 0 0 4 2.5v5.3a.5.5 0 0 0 .5.5H6a.5.5 0 0 1 .48.64l-.58 1.7.02.03 1.08 1.27 1.26 1.67L7.3 2H4.5Zm7 0H8.6v5.3h2.9a.5.5 0 0 0 .5-.5V2.5a.5.5 0 0 0-.5-.5ZM5 5a.5.5 0 0 1 .5-.5h4a.5.5 0 0 1 0 1h-4A.5.5 0 0 1 5 5Zm0 2a.5.5 0 0 1 .5-.5h4a.5.5 0 0 1 0 1h-4A.5.5 0 0 1 5 7Z" />
              </svg>
            </span>
            <span class="slash-command-copy">
              <strong>{{ mcp.name || mcp.id }}</strong>
              <small>{{ mcp.commandLabel || mcp.type || '' }}</small>
            </span>
            <span class="slash-command-key">MCP</span>
          </button>
          <div v-if="!filteredSlashMcpServers.length" class="slash-command-empty">{{ t('agent.slashNoMatch') }}</div>
        </div>
      </template>

      <!--
        选择会话：三级（命令 → 项目 → 会话）。
        与其它视图一样是「搜索框 + 列表」，只是列表内容随当前层级切换；
        二级标题带上项目名，用户始终知道自己在哪个项目里挑。
      -->
      <template v-else-if="slashView === 'session'">
        <div class="slash-search-row">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" />
          </svg>
          <input
            v-model="slashSearch"
            type="search"
            :placeholder="slashSessionProject ? t('agent.slashSessionSearchPlaceholder') : t('agent.slashSessionProjectSearchPlaceholder')"
            @focus.stop
            @keydown="handleSlashSearchKeydown"
          />
        </div>
        <div class="slash-command-list">
          <div v-if="slashLibraryLoading" class="slash-command-empty">{{ t('common.loading') }}</div>
          <div v-else-if="slashLibraryError" class="slash-command-empty slash-command-error">{{ slashLibraryError }}</div>
          <template v-else-if="!slashSessionProject">
            <button
              v-for="(project, index) in filteredSlashSessionProjects"
              :key="project.id"
              type="button"
              class="slash-command-item"
              :class="{ active: slashActiveIndex === index }"
              @mouseenter="slashActiveIndex = index"
              @click="slashEnterSessionProject(project)"
            >
              <span class="slash-command-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16">
                  <path fill="currentColor" d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1c.4 0 .78.16 1.06.44l.9.9c.14.14.33.22.53.22H13a1.5 1.5 0 0 1 1.5 1.5v7.5A1.5 1.5 0 0 1 13 14H3a1.5 1.5 0 0 1-1.5-1.5v-9ZM3 3a.5.5 0 0 0-.5.5v9a.5.5 0 0 0 .5.5h10a.5.5 0 0 0 .5-.5V5a.5.5 0 0 0-.5-.5H9.06a.72.72 0 0 1-.53-.22l-.9-.9a.5.5 0 0 0-.35-.15H3Z" />
                </svg>
              </span>
              <span class="slash-command-copy">
                <strong>{{ project.name }}</strong>
                <small>{{ project.rootPath }}</small>
              </span>
              <span class="slash-command-key">Project</span>
            </button>
            <div v-if="!filteredSlashSessionProjects.length" class="slash-command-empty">
              {{ slashSessionProjects.length ? t('agent.slashNoMatch') : t('agent.slashSessionProjectEmpty') }}
            </div>
          </template>
          <template v-else>
            <button
              v-for="(session, index) in filteredSlashSessions"
              :key="session.id"
              type="button"
              class="slash-command-item"
              :class="{ active: slashActiveIndex === index }"
              :disabled="slashChipPreparing"
              @mouseenter="slashActiveIndex = index"
              @click="applySlashSession(session)"
            >
              <span class="slash-command-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16">
                  <path fill="currentColor" d="M8 2c3.6 0 6.5 2.32 6.5 5.2 0 2.88-2.9 5.2-6.5 5.2-.63 0-1.24-.07-1.82-.2l-2.42 1.5a.5.5 0 0 1-.75-.5l.28-1.72C1.9 10.4 1.5 8.87 1.5 7.2 1.5 4.32 4.4 2 8 2Zm-2.3 4.2a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7Zm4.6 0a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7Z" />
                </svg>
              </span>
              <span class="slash-command-copy">
                <strong>{{ session.title }}</strong>
                <small>{{ t('agent.slashSessionMessageCount', { count: session.messageCount }) }}{{ session.updatedAt ? ` · ${formatSessionTime(session.updatedAt)}` : '' }}</small>
              </span>
              <span class="slash-command-key">{{ slashChipPreparing ? t('common.loading') : 'Session' }}</span>
            </button>
            <div v-if="!filteredSlashSessions.length" class="slash-command-empty">
              {{ slashSessionMetas.length ? t('agent.slashNoMatch') : t('agent.slashSessionEmpty') }}
            </div>
          </template>
        </div>
      </template>

      <template v-else-if="slashView === 'workflow'">
        <div class="slash-search-row">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" />
          </svg>
          <input
            v-model="slashSearch"
            type="search"
            :placeholder="t('agent.slashWorkflowSearchPlaceholder')"
            @focus.stop
            @keydown="handleSlashSearchKeydown"
          />
        </div>
        <div class="slash-command-list">
          <div v-if="slashLibraryLoading" class="slash-command-empty">{{ t('common.loading') }}</div>
          <div v-else-if="slashLibraryError" class="slash-command-empty slash-command-error">{{ slashLibraryError }}</div>
          <button
            v-for="(workflow, index) in filteredSlashWorkflows"
            :key="workflow.id"
            type="button"
            class="slash-command-item"
            :class="{ active: slashActiveIndex === index }"
            :disabled="slashChipPreparing"
            @mouseenter="slashActiveIndex = index"
            @click="applySlashWorkflow(workflow)"
          >
            <span class="slash-command-icon" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <path fill="currentColor" d="M2.5 2h3A1.5 1.5 0 0 1 7 3.5v1A1.5 1.5 0 0 1 5.5 6h-3A1.5 1.5 0 0 1 1 4.5v-1A1.5 1.5 0 0 1 2.5 2Zm0 8h3A1.5 1.5 0 0 1 7 11.5v1A1.5 1.5 0 0 1 5.5 14h-3A1.5 1.5 0 0 1 1 12.5v-1A1.5 1.5 0 0 1 2.5 10Zm8-4h3A1.5 1.5 0 0 1 15 7.5v1A1.5 1.5 0 0 1 13.5 10h-3A1.5 1.5 0 0 1 9 8.5v-1A1.5 1.5 0 0 1 10.5 6ZM7 4.3h1.2a.5.5 0 0 1 0 1H7v-1Zm0 6.4h1.2a.5.5 0 0 1 0 1H7v-1Z" />
              </svg>
            </span>
            <span class="slash-command-copy">
              <strong>{{ workflow.name || workflow.id }}</strong>
              <small>{{ workflow.description || t('agent.slashWorkflowNoDescription') }}</small>
            </span>
            <span class="slash-command-key">{{ slashChipPreparing ? t('common.loading') : workflow.version ? `v${workflow.version}` : 'Workflow' }}</span>
          </button>
          <div v-if="!slashLibraryLoading && !slashLibraryError && !filteredSlashWorkflows.length" class="slash-command-empty">
            {{ slashWorkflows.length ? t('agent.slashNoMatch') : t('agent.slashWorkflowEmpty') }}
          </div>
        </div>
      </template>

      <template v-else-if="slashView === 'document'">
        <div class="slash-search-row">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" />
          </svg>
          <input
            v-model="slashSearch"
            type="search"
            :placeholder="t('agent.slashDocumentSearchPlaceholder')"
            @focus.stop
            @keydown="handleSlashSearchKeydown"
          />
        </div>
        <div class="slash-command-list">
          <div v-if="slashLibraryLoading" class="slash-command-empty">{{ t('common.loading') }}</div>
          <div v-else-if="slashLibraryError" class="slash-command-empty slash-command-error">{{ slashLibraryError }}</div>
          <button
            v-for="(doc, index) in filteredSlashDocuments"
            :key="doc.id"
            type="button"
            class="slash-command-item"
            :class="{ active: slashActiveIndex === index }"
            :disabled="slashChipPreparing"
            @mouseenter="slashActiveIndex = index"
            @click="applySlashDocument(doc)"
          >
            <span class="slash-command-icon" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <path fill="currentColor" d="M3.5 1.75A.75.75 0 0 1 4.25 1h5.4c.3 0 .58.12.79.33l2.23 2.23c.21.21.33.49.33.79v9.4a.75.75 0 0 1-.75.75h-8a.75.75 0 0 1-.75-.75V1.75Zm5.75.9V4.5h1.85L9.25 2.65ZM5.5 6.5a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1h-5Zm0 2.25a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1h-5Zm0 2.25a.5.5 0 0 0 0 1h3a.5.5 0 0 0 0-1h-3Z" />
              </svg>
            </span>
            <span class="slash-command-copy">
              <strong>{{ doc.title || doc.id }}</strong>
              <small>{{ doc.spaceName ? `${doc.spaceName}` : '' }}{{ typeof doc.charCount === 'number' ? ` · ${t('agent.slashDocumentCharCount', { count: doc.charCount })}` : '' }}</small>
            </span>
            <span class="slash-command-key">{{ slashChipPreparing ? t('common.loading') : 'Doc' }}</span>
          </button>
          <div v-if="!slashLibraryLoading && !slashLibraryError && !filteredSlashDocuments.length" class="slash-command-empty">
            {{ slashDocuments.length ? t('agent.slashNoMatch') : t('agent.slashDocumentEmpty') }}
          </div>
        </div>
      </template>
    </div>
    <section v-if="showGitCommitPanel" class="git-commit-panel" @click.stop>
      <header class="git-commit-panel-head">
        <span class="git-commit-panel-title">{{ t('agent.gitCommitPanelTitle') }}</span>
        <span v-if="projectRootPath" class="git-commit-project-path">
          {{ t('agent.gitCommitProjectPath', { path: projectRootPath }) }}
        </span>
        <div class="git-commit-mode-group" role="radiogroup" :aria-label="t('agent.gitCommitModeLabel')">
          <label class="git-commit-mode" :class="{ active: gitCommitMode === 'verify' }">
            <input v-model="gitCommitMode" type="radio" value="verify" />
            <span>{{ t('agent.gitCommitModeVerify') }}</span>
          </label>
          <label class="git-commit-mode" :class="{ active: gitCommitMode === 'aiDirect' }">
            <input v-model="gitCommitMode" type="radio" value="aiDirect" />
            <span>{{ t('agent.gitCommitModeAiDirect') }}</span>
          </label>
        </div>
      </header>
      <div v-if="gitCommitMode === 'verify'" class="git-commit-field full">
        <span class="git-commit-label-row">
          <span>{{ t('agent.gitCommitMessage') }}</span>
          <span class="git-commit-generate-options">
            <div class="git-commit-custom-select compact">
              <span class="git-commit-select-label">{{ t('agent.gitCommitPrefix') }}</span>
              <button type="button" class="git-commit-select-trigger" @click.stop="toggleGitCommitMenu('prefix')">
                <span>{{ optionLabel(gitCommitPrefixOptions, gitCommitPrefix) }}</span>
                <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 6l4 4 4-4H4z" /></svg>
              </button>
              <div v-if="gitCommitMenu === 'prefix'" class="git-commit-select-menu">
                <button
                  v-for="option in gitCommitPrefixOptions"
                  :key="option.value"
                  type="button"
                  class="git-commit-option"
                  :class="{ active: gitCommitPrefix === option.value }"
                  @click="selectGitCommitPrefix(option.value)"
                >
                  {{ t(option.labelKey) }}
                </button>
              </div>
            </div>
            <div class="git-commit-custom-select compact">
              <span class="git-commit-select-label">{{ t('agent.gitCommitLanguage') }}</span>
              <button type="button" class="git-commit-select-trigger" @click.stop="toggleGitCommitMenu('language')">
                <span>{{ optionLabel(gitCommitLanguageOptions, gitCommitLanguage) }}</span>
                <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 6l4 4 4-4H4z" /></svg>
              </button>
              <div v-if="gitCommitMenu === 'language'" class="git-commit-select-menu">
                <button
                  v-for="option in gitCommitLanguageOptions"
                  :key="option.value"
                  type="button"
                  class="git-commit-option"
                  :class="{ active: gitCommitLanguage === option.value }"
                  @click="selectGitCommitLanguage(option.value)"
                >
                  {{ t(option.labelKey) }}
                </button>
              </div>
            </div>
          </span>
          <button
            type="button"
            class="git-commit-ai-btn"
            :disabled="gitCommitGenerating"
            @click.prevent="requestGitCommitMessage()"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path fill="currentColor" d="M8 1.25 9.2 5.1l3.9 1.15-3.9 1.2L8 11.25 6.8 7.45 2.9 6.25 6.8 5.1 8 1.25Zm4.2 8.2.55 1.8 1.8.55-1.8.55-.55 1.8-.55-1.8-1.8-.55 1.8-.55.55-1.8ZM4 10.1l.45 1.45 1.45.45-1.45.45L4 13.9l-.45-1.45L2.1 12l1.45-.45L4 10.1Z" />
            </svg>
            <span>{{ gitCommitGenerating ? t('agent.gitCommitGenerating') : t('agent.gitCommitAiGenerate') }}</span>
          </button>
        </span>
        <textarea
          v-model="gitCommitMessage"
          class="git-commit-textarea"
          rows="3"
          :placeholder="t('agent.gitCommitMessagePlaceholder')"
        />
      </div>
      <div v-if="gitCommitMode === 'verify'" class="git-commit-field" :class="{ full: gitCommitShouldPush !== 'yes' }">
        <span>{{ t('agent.gitCommitPush') }}</span>
        <div class="git-commit-custom-select block">
          <button type="button" class="git-commit-select-trigger" @click.stop="toggleGitCommitMenu('push')">
            <span>{{ optionLabel(gitCommitPushOptions, gitCommitShouldPush) }}</span>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 6l4 4 4-4H4z" /></svg>
          </button>
          <div v-if="gitCommitMenu === 'push'" class="git-commit-select-menu">
            <button
              v-for="option in gitCommitPushOptions"
              :key="option.value"
              type="button"
              class="git-commit-option"
              :class="{ active: gitCommitShouldPush === option.value }"
              @click="selectGitCommitPush(option.value)"
            >
              {{ t(option.labelKey) }}
            </button>
          </div>
        </div>
      </div>
      <div v-if="gitCommitMode === 'verify' && gitCommitShouldPush === 'yes'" class="git-commit-field">
        <span>{{ t('agent.gitCommitBranch') }}</span>
        <div class="git-commit-custom-select block branch-select">
          <button type="button" class="git-commit-select-trigger" @click.stop="toggleGitCommitMenu('branch')">
            <span>{{ selectedGitBranchLabel() }}</span>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 6l4 4 4-4H4z" /></svg>
          </button>
          <div v-if="gitCommitMenu === 'branch'" class="git-commit-select-menu branch-menu">
            <input
              v-model="gitBranchSearch"
              class="git-commit-branch-search"
              type="text"
              :placeholder="t('agent.gitCommitBranchSearch')"
              @click.stop
            />
            <div class="git-commit-branch-options">
              <button
                v-for="branch in filteredGitBranches"
                :key="branch"
                type="button"
                class="git-commit-option"
                :class="{ active: selectedGitBranchLabel() === branch }"
                @click="selectGitCommitBranch(branch)"
              >
                <span class="git-commit-option-main">{{ branch }}</span>
                <span class="git-commit-option-side">
                  <span v-if="isCurrentRemoteBranch(branch)" class="git-commit-current-branch-badge">
                    {{ t('agent.gitCommitCurrentBranch') }}
                  </span>
                  <span v-if="selectedGitBranchLabel() === branch" class="git-commit-option-check" aria-hidden="true">✓</span>
                </span>
              </button>
              <div v-if="!filteredGitBranches.length" class="git-commit-option-empty">
                {{ t('agent.gitCommitBranchEmpty') }}
              </div>
            </div>
          </div>
        </div>
      </div>
      <label class="git-commit-hook-option">
        <input v-model="gitCommitBypassHooks" type="checkbox" />
        <span>{{ t('agent.gitCommitBypassHooks') }}</span>
        <small>{{ t('agent.gitCommitBypassHooksHint') }}</small>
      </label>
      <template v-if="gitCommitMode === 'aiDirect'">
        <div class="git-commit-direct-row">
          <span class="git-commit-direct-dot" aria-hidden="true"></span>
          <span class="git-commit-direct-label">{{ t('agent.gitCommitAiGenerate') }}</span>
          <span class="git-commit-direct-message" :class="{ empty: !gitCommitMessage.trim() }">
            {{ gitCommitMessage.trim() || '' }}
          </span>
          <div class="git-commit-direct-options">
            <div class="git-commit-custom-select compact">
              <span class="git-commit-select-label">{{ t('agent.gitCommitPrefix') }}</span>
              <button type="button" class="git-commit-select-trigger" @click.stop="toggleGitCommitMenu('prefix')">
                <span>{{ optionLabel(gitCommitPrefixOptions, gitCommitPrefix) }}</span>
                <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 6l4 4 4-4H4z" /></svg>
              </button>
              <div v-if="gitCommitMenu === 'prefix'" class="git-commit-select-menu">
                <button
                  v-for="option in gitCommitPrefixOptions"
                  :key="option.value"
                  type="button"
                  class="git-commit-option"
                  :class="{ active: gitCommitPrefix === option.value }"
                  @click="selectGitCommitPrefix(option.value)"
                >
                  {{ t(option.labelKey) }}
                </button>
              </div>
            </div>
            <div class="git-commit-custom-select compact">
              <span class="git-commit-select-label">{{ t('agent.gitCommitLanguage') }}</span>
              <button type="button" class="git-commit-select-trigger" @click.stop="toggleGitCommitMenu('language')">
                <span>{{ optionLabel(gitCommitLanguageOptions, gitCommitLanguage) }}</span>
                <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 6l4 4 4-4H4z" /></svg>
              </button>
              <div v-if="gitCommitMenu === 'language'" class="git-commit-select-menu">
                <button
                  v-for="option in gitCommitLanguageOptions"
                  :key="option.value"
                  type="button"
                  class="git-commit-option"
                  :class="{ active: gitCommitLanguage === option.value }"
                  @click="selectGitCommitLanguage(option.value)"
                >
                  {{ t(option.labelKey) }}
                </button>
              </div>
            </div>
          </div>
          <button
            type="button"
            class="git-commit-generate-btn"
            :disabled="gitCommitGenerating || gitCommitSubmitting"
            @click="generateAndCommitOnly"
          >
            <span v-if="gitCommitDirectAction === 'commit' && (gitCommitGenerating || gitCommitSubmitting)" class="git-commit-confirm-spinner" aria-hidden="true" />
            <span>{{ gitCommitDirectAction === 'commit' && (gitCommitGenerating || gitCommitSubmitting) ? t('common.loading') : t('agent.gitCommitGenerate') }}</span>
          </button>
        </div>
        <div class="git-commit-direct-row branch-row">
          <div class="left">
            <div class="branch-label">
              <span class="git-commit-direct-dot" aria-hidden="true"></span>
              <span class="git-commit-direct-label">{{ t('agent.gitCommitBranch') }}</span>
            </div>
            <div class="git-commit-custom-select inline branch-select">
            <button type="button" class="git-commit-select-trigger" @click.stop="toggleGitCommitMenu('branch')">
              <span>{{ selectedGitBranchLabel() }}</span>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 6l4 4 4-4H4z" /></svg>
            </button>
            <div v-if="gitCommitMenu === 'branch'" class="git-commit-select-menu branch-menu">
              <input
                v-model="gitBranchSearch"
                class="git-commit-branch-search"
                type="text"
                :placeholder="t('agent.gitCommitBranchSearch')"
                @click.stop
              />
              <div class="git-commit-branch-options">
                <button
                  v-for="branch in filteredGitBranches"
                  :key="branch"
                  type="button"
                  class="git-commit-option"
                  :class="{ active: selectedGitBranchLabel() === branch }"
                  @click="selectGitCommitBranch(branch)"
                >
                  <span class="git-commit-option-main">{{ branch }}</span>
                  <span class="git-commit-option-side">
                    <span v-if="isCurrentRemoteBranch(branch)" class="git-commit-current-branch-badge">
                      {{ t('agent.gitCommitCurrentBranch') }}
                    </span>
                    <span v-if="selectedGitBranchLabel() === branch" class="git-commit-option-check" aria-hidden="true">✓</span>
                  </span>
                </button>
                <div v-if="!filteredGitBranches.length" class="git-commit-option-empty">
                  {{ t('agent.gitCommitBranchEmpty') }}
                </div>
              </div>
            </div>
          </div>
          </div>
          <button
            type="button"
            class="git-commit-confirm git-commit-direct-confirm"
            :class="{ submitting: gitCommitDirectAction === 'push' && gitCommitSubmitting }"
            :disabled="gitCommitGenerating || gitCommitSubmitting || !remoteGitBranches.length"
            @click="generateCommitAndPush"
          >
            <span v-if="gitCommitDirectAction === 'push' && (gitCommitGenerating || gitCommitSubmitting)" class="git-commit-confirm-spinner" aria-hidden="true" />
            <span>{{ gitCommitDirectAction === 'push' && (gitCommitGenerating || gitCommitSubmitting) ? t('common.loading') : t('agent.gitCommitDirectConfirm') }}</span>
          </button>
        </div>
      </template>
      <footer class="git-commit-actions">
        <button type="button" class="git-commit-cancel" :disabled="gitCommitSubmitting" @click="cancelGitCommitPanel">
          {{ t('common.cancel') }}
        </button>
        <button
          v-if="gitCommitMode === 'verify'"
          type="button"
          class="git-commit-confirm"
          :class="{ submitting: gitCommitSubmitting }"
          :disabled="!gitCommitMessage.trim() || gitCommitSubmitting || (gitCommitShouldPush === 'yes' && !remoteGitBranches.length)"
          @click="confirmGitCommitPanel"
        >
          <span v-if="gitCommitSubmitting" class="git-commit-confirm-spinner" aria-hidden="true" />
          <span>{{ gitCommitSubmitting
            ? t('common.loading')
            : t('agent.gitCommitConfirm') }}</span>
        </button>
      </footer>
    </section>
    <div v-if="showGitBranchOperations || projectId" ref="branchBarRef" class="composer-branch-bar">
      <template v-if="showGitBranchOperations">
      <button
        ref="branchOpsButtonRef"
        type="button"
        class="composer-branch-trigger"
        :class="{ open: showBranchOpsMenu, loading: gitBranchActionLoading }"
        :disabled="props.disabled || gitBranchActionLoading"
        @click.stop="toggleBranchOpsMenu"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path fill="currentColor" d="M5 2.25A1.75 1.75 0 1 0 3.75 5.2v5.6A1.75 1.75 0 1 0 5 10.8V8.5c0-.69.56-1.25 1.25-1.25H10A1.75 1.75 0 1 0 10 6H6.25c-.45 0-.88.12-1.25.34V5.2a1.75 1.75 0 0 0 0-2.95ZM3.25 3.5a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0Zm0 9a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0Zm8-5.75a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0Z" />
        </svg>
        <span>{{ currentGitBranch || t('agent.gitBranchUnknown') }}</span>
        <svg class="composer-branch-chevron" viewBox="0 0 16 16" aria-hidden="true">
          <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
        </svg>
      </button>
      <button
        type="button"
        class="composer-branch-refresh"
        :class="{ loading: gitBranchActionLoading }"
        :disabled="props.disabled || gitBranchActionLoading"
        :title="t('agent.gitBranchRefresh')"
        :aria-label="t('agent.gitBranchRefresh')"
        @click.stop="refreshComposerGitBranches"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path fill="currentColor" d="M13.65 3.15a.5.5 0 0 1 .5.5v3.1a.5.5 0 0 1-.5.5h-3.1a.5.5 0 0 1-.35-.85l1.18-1.18a4.15 4.15 0 1 0 .4 5.04.5.5 0 1 1 .84.54 5.15 5.15 0 1 1-.52-6.3l1.2-1.2a.5.5 0 0 1 .35-.15Z" />
        </svg>
      </button>
      <span class="composer-branch-divider" aria-hidden="true" />
      <button
        type="button"
        class="composer-code-review-btn"
        :aria-label="t('agent.codeReviewOpen')"
        @click.stop="emit('open-code-review')"
      >
        <svg viewBox="0 0 18 18" aria-hidden="true" fill="none">
          <path d="M4 3.5h7.2L14 6.3v8.2H4v-11Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
          <path d="M11 3.8V6.5h2.7M6.3 9h5.4M6.3 11.5h3.4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" />
          <path d="m12.2 12.1.55 1.1 1.1.55-1.1.55-.55 1.1-.55-1.1-1.1-.55 1.1-.55.55-1.1Z" fill="currentColor" />
        </svg>
        <span
          ref="codeReviewTitleRef"
          class="cr-title"
          :class="{ 'is-hidden': codeReviewTitleHidden }"
        >{{ t('agent.codeReviewTitle') }}</span>
        <span class="composer-code-review-ai-tag">AI</span>
      </button>
      </template>
      <span v-if="showGitBranchOperations" class="composer-branch-divider" aria-hidden="true" />
      <CommonPromptsControl
        :project-id="projectId ?? ''"
        :project-name="projectName ?? ''"
        :prompts="commonPrompts ?? []"
        :disabled="props.disabled"
        @select="injectCommonPrompt"
        @changed="emit('common-prompts-changed', $event)"
      />
    </div>
    <div ref="composerBoxRef" class="composer-box" @click="focusInput">
      <div v-if="pendingAttachments.length || slashChips.length" ref="attachmentListRef" class="attachment-preview-list">
        <span
          v-for="chip in slashChips"
          :key="chip.key"
          class="slash-chip"
          :class="`slash-chip-${chip.kind}`"
        >
          <span class="slash-chip-icon" aria-hidden="true">
            <svg v-if="chip.kind === 'skill'" viewBox="0 0 16 16">
              <path fill="currentColor" d="M8 1.25 9.2 5.1l3.9 1.15-3.9 1.2L8 11.25 6.8 7.45 2.9 6.25 6.8 5.1 8 1.25Zm4.2 8.2.55 1.8 1.8.55-1.8.55-.55 1.8-.55-1.8-1.8-.55 1.8-.55.55-1.8ZM4 10.1l.45 1.45 1.45.45-1.45.45L4 13.9l-.45-1.45L2.1 12l1.45-.45L4 10.1Z" />
            </svg>
            <svg v-else-if="chip.kind === 'mcp'" viewBox="0 0 16 16">
              <path fill="currentColor" d="M3 2.5A1.5 1.5 0 0 1 4.5 1h7A1.5 1.5 0 0 1 13 2.5v5.3a1.5 1.5 0 0 1-1.5 1.5H10.1l.55 1.2a.5.5 0 0 1-.08.36l-1.5 2a.5.5 0 0 1-.82-.05L7.3 11.6 5.72 14.1a.5.5 0 0 1-.82.05l-1.5-2a.5.5 0 0 1-.08-.36L3.9 9.3H3.5A1.5 1.5 0 0 1 2 7.8V2.5l1-.09v-.06Z" />
            </svg>
            <svg v-else-if="chip.kind === 'workflow'" viewBox="0 0 16 16">
              <path fill="currentColor" d="M2.5 2h3A1.5 1.5 0 0 1 7 3.5v1A1.5 1.5 0 0 1 5.5 6h-3A1.5 1.5 0 0 1 1 4.5v-1A1.5 1.5 0 0 1 2.5 2Zm0 8h3A1.5 1.5 0 0 1 7 11.5v1A1.5 1.5 0 0 1 5.5 14h-3A1.5 1.5 0 0 1 1 12.5v-1A1.5 1.5 0 0 1 2.5 10Zm8-4h3A1.5 1.5 0 0 1 15 7.5v1A1.5 1.5 0 0 1 13.5 10h-3A1.5 1.5 0 0 1 9 8.5v-1A1.5 1.5 0 0 1 10.5 6ZM7 4.3h1.2a.5.5 0 0 1 0 1H7v-1Zm0 6.4h1.2a.5.5 0 0 1 0 1H7v-1Z" />
            </svg>
            <svg v-else-if="chip.kind === 'document'" viewBox="0 0 16 16">
              <path fill="currentColor" d="M3 2.5A1.5 1.5 0 0 1 4.5 1h5.1c.4 0 .78.16 1.06.44l2.9 2.9c.28.28.44.66.44 1.06v8.1A1.5 1.5 0 0 1 12.5 15h-8A1.5 1.5 0 0 1 3 13.5v-11Zm6.5-.25V5a.5.5 0 0 0 .5.5h2.75L9.5 2.25ZM5.5 8a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1h-5Zm0 2.25a.5.5 0 0 0 0 1h3.75a.5.5 0 0 0 0-1H5.5Z" />
            </svg>
            <svg v-else-if="chip.kind === 'session'" viewBox="0 0 16 16">
              <path fill="currentColor" d="M8 2c3.6 0 6.5 2.32 6.5 5.2 0 2.88-2.9 5.2-6.5 5.2-.63 0-1.24-.07-1.82-.2l-2.42 1.5a.5.5 0 0 1-.75-.5l.28-1.72C1.9 10.4 1.5 8.87 1.5 7.2 1.5 4.32 4.4 2 8 2Zm-2.3 4.2a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7Zm4.6 0a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7Z" />
            </svg>
            <svg v-else viewBox="0 0 16 16">
              <path fill="currentColor" d="M3 2.5A1.5 1.5 0 0 1 4.5 1h5.1c.4 0 .78.16 1.06.44l2.9 2.9c.28.28.44.66.44 1.06v8.1A1.5 1.5 0 0 1 12.5 15h-8A1.5 1.5 0 0 1 3 13.5v-11Z" />
            </svg>
          </span>
          <span class="slash-chip-label">{{ chip.label }}</span>
          <span v-if="chip.kind === 'session' && chip.projectName" class="slash-chip-project">
            {{ chip.projectName }}
          </span>
          <span class="slash-chip-kind">
            {{ slashChipKindLabel(chip.kind) }}
          </span>
          <span v-if="chip.kind === 'skill' && chip.scope" class="slash-chip-scope">
            {{ chip.scope === 'project' ? 'Project' : 'Global' }}
          </span>
          <button
            type="button"
            class="slash-chip-remove"
            :aria-label="t('common.remove')"
            @click.stop="removeSlashChip(chip.key)"
          >
            ×
          </button>
        </span>
        <div
          v-for="item in pendingAttachments"
          :key="item.id"
          class="attachment-preview"
          :class="[item.kind, attachmentTypeClass(item), { 'webview-dom-context': isWebviewDomContextAttachment(item) }]"
        >
          <template v-if="isWebviewDomContextAttachment(item)">
            <div class="webview-dom-context-card">
              <div class="webview-dom-context-card-head">
                <span class="webview-dom-context-card-badge">
                  <span class="webview-dom-context-card-badge-icon" aria-hidden="true">✦</span>
                  {{ t('agent.webviewDomContextBadge') }}
                </span>
                <!-- <span class="webview-dom-context-role">AI 主会话</span> -->
              </div>
              <strong>{{ webviewDomContextMeta(item).title }}</strong>
              <p v-if="webviewDomContextMeta(item).text" class="webview-dom-context-preview">
                {{ webviewDomContextMeta(item).text }}
              </p>
              <small>{{ webviewDomContextMeta(item).time }} / {{ webviewDomContextMeta(item).tag }}</small>
              <em v-if="webviewDomContextMeta(item).selector">{{ webviewDomContextMeta(item).selector }}</em>
            </div>
            <button
              type="button"
              class="webview-dom-context-expand"
              :title="t('agent.webviewDomContextPreview')"
              :aria-label="t('agent.webviewDomContextPreview')"
              @click.stop="openWebviewDomContextPreview(item)"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="10.5" cy="10.5" r="5.75" fill="none" stroke="currentColor" stroke-width="1.8" />
                <path d="m15 15 4.25 4.25" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.8" />
              </svg>
            </button>
          </template>
          <template v-else-if="item.kind === 'image'">
            <img
              class="attachment-preview-image"
              data-copyable-image="true"
              :src="attachmentPreviewSrc(item)"
              :alt="item.name"
              @click.stop="emit('open-image', item)"
            />
            <span class="attachment-image-type">{{ attachmentType(item) }}</span>
          </template>
          <button
            v-else-if="item.kind === 'code-review'"
            type="button"
            class="attachment-preview-file code-review-pending-attachment"
            :aria-label="t('agent.codeReviewResultOpen', { name: item.name })"
            @click.stop="emit('open-code-review-result', item)"
          >
            <span class="attachment-file-mark code-review-pending-mark" aria-hidden="true">CR</span>
            <span class="attachment-file-copy">
              <span class="attachment-preview-name">{{ item.name }}</span>
              <span class="attachment-preview-meta">{{ t('agent.codeReviewAttachmentMeta') }}</span>
            </span>
            <span class="attachment-file-zoom" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <circle cx="6.8" cy="6.8" r="3.8" fill="none" stroke="currentColor" stroke-width="1.5" />
                <path d="m9.7 9.7 3.2 3.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
              </svg>
            </span>
          </button>
          <button
            v-else
            type="button"
            class="attachment-preview-file"
            :aria-label="`${t('agent.projectSideTabFileViewer')}: ${item.name}`"
            @click.stop="emit('open-file', item)"
          >
            <span class="attachment-file-mark" aria-hidden="true">{{ attachmentType(item) }}</span>
            <span class="attachment-file-copy">
              <span class="attachment-preview-name">{{ item.name }}</span>
              <span class="attachment-preview-meta">{{ attachmentType(item) }} · {{ formatBytes(item.size) }}</span>
            </span>
            <span class="attachment-file-zoom" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <circle cx="6.8" cy="6.8" r="3.8" fill="none" stroke="currentColor" stroke-width="1.5" />
                <path d="m9.7 9.7 3.2 3.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
              </svg>
            </span>
          </button>
          <button
            type="button"
            class="attachment-remove"
            :title="t('agent.removeAttachment')"
            :disabled="props.disabled"
            @click.stop="emit('remove-attachment', item.id)"
          >
            ×
          </button>
        </div>
      </div>
      <textarea
        ref="inputRef"
        v-model="input"
        class="composer-input"
        rows="1"
        :placeholder="composerPlaceholder"
        :disabled="props.disabled"
        @compositionstart="handleCompositionStart"
        @compositionend="handleCompositionEnd"
        @keydown="handleInputKeydown"
        @blur="handleInputBlur"
        @paste="props.disabled ? $event.preventDefault() : emit('paste', $event)"
      />
    </div>
    <input
      ref="fileInputRef"
      type="file"
      class="file-input-hidden"
      multiple
      :disabled="props.disabled"
      @change="emit('files-selected', $event)"
    />
    <div ref="toolbarRef" class="composer-toolbar">
      <div class="composer-toolbar-left">
        <button
          type="button"
            class="attach-btn"
            :aria-label="t('agent.attachFilesTooltip')"
            :disabled="composerDisabled"
          @mouseenter="showButtonTooltip($event, t('agent.attachFilesTooltip'))"
          @mouseleave="hideButtonTooltip"
          @click="triggerFilePick"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M2.4 4.25c0-.76.61-1.37 1.37-1.37h2.06c.37 0 .73.15.99.41l.9.9c.18.18.42.28.67.28h3.84c.76 0 1.37.61 1.37 1.37v5.91c0 .76-.61 1.37-1.37 1.37H3.77c-.76 0-1.37-.61-1.37-1.37v-7.5Z"
              fill="none"
              stroke="currentColor"
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="1.45"
            />
            <path
              d="M8 7.05v3.6M6.2 8.85h3.6"
              fill="none"
              stroke="currentColor"
              stroke-linecap="round"
              stroke-width="1.45"
            />
          </svg>
        </button>
        <div v-if="!cliMode" ref="trustSwitcherRef" class="trust-switcher">
          <button
            ref="trustButtonRef"
            type="button"
            class="trust-badge"
            :class="trustMode"
            :aria-label="t('agent.trustDepthTooltip')"
            :aria-expanded="showTrustMenu"
            :disabled="composerDisabled"
            @mouseenter="showButtonTooltip($event, t('agent.trustDepthTooltip'))"
            @mouseleave="hideButtonTooltip"
            @click.stop="toggleTrustMenu"
          >
            <svg class="trust-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path
                fill="currentColor"
                d="M8 1.5 13 3v4.1c0 3.2-1.9 5.9-5 7.4-3.1-1.5-5-4.2-5-7.4V3l5-1.5Zm0 1.25L4.2 3.88V7.1c0 2.55 1.4 4.72 3.8 6.05 2.4-1.33 3.8-3.5 3.8-6.05V3.88L8 2.75Zm2.25 3.35.75.75-3.4 3.4L5.25 7.9 6 7.15l1.6 1.6 2.65-2.65Z"
              />
            </svg>
            <span>{{ trustModeLabel() }}</span>
            <svg class="trust-chevron" viewBox="0 0 16 16" aria-hidden="true">
              <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
            </svg>
          </button>
        </div>
        <div
          v-if="!cliMode"
          class="token-usage"
          tabindex="0"
          @mouseenter="showButtonTooltip($event, tokenUsageTooltipText())"
          @mouseleave="hideButtonTooltip"
          @focus="showButtonTooltip($event, tokenUsageTooltipText())"
          @blur="hideButtonTooltip"
        >
          <span>{{ t('agent.tokenUsage') }}:</span>
          <strong>{{ formatTokenCount(totalTokenCount(tokenUsage)) }}</strong>
        </div>
      </div>
      <div class="composer-toolbar-actions">
        <div
          v-if="activeModel && !cliMode"
          class="context-usage"
          tabindex="0"
          :aria-label="contextUsageTooltipText()"
          @mouseenter="showButtonTooltip($event, contextUsageTooltipText())"
          @mouseleave="hideButtonTooltip"
          @focus="showButtonTooltip($event, contextUsageTooltipText())"
          @blur="hideButtonTooltip"
        >
          <span
            class="context-usage-ring"
            :style="{ '--context-usage-percent': `${contextUsagePercent()}%` }"
            aria-hidden="true"
          />
        </div>
        <div v-if="activeModel && !cliMode" ref="reasoningSwitcherRef" class="reasoning-switcher">
          <button
            ref="reasoningButtonRef"
            type="button"
            class="reasoning-badge"
            :aria-label="t('agent.reasoningDepthTooltip')"
            :aria-expanded="showReasoningMenu"
            :disabled="composerDisabled"
            @mouseenter="showButtonTooltip($event, t('agent.reasoningDepthTooltip'))"
            @mouseleave="hideButtonTooltip"
            @click.stop="toggleReasoningMenu"
          >
            <!-- <span>{{ t('agent.reasoningCustom') }}</span> -->
            <span class="reasoning-value">{{ reasoningEffortLabel() }}</span>
            <svg class="reasoning-chevron" viewBox="0 0 16 16" aria-hidden="true">
              <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
            </svg>
          </button>
        </div>
        <div v-if="config.models.length && !hideModelPicker && !cliMode" class="model-switcher">
          <button
            ref="modelButtonRef"
            type="button"
            class="model-badge"
            :aria-label="t('agent.switchModelTooltip')"
            :disabled="composerDisabled"
            @mouseenter="showButtonTooltip($event, t('agent.switchModelTooltip'))"
            @mouseleave="hideButtonTooltip"
            @click.stop="toggleModelMenu"
          >
            <svg class="model-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path
                fill="currentColor"
                transform="translate(0 2.2)"
                d="M8 1.5l1.1 2.2 2.4.35-1.75 1.7.41 2.4L8 6.9 5.84 8.15l.41-2.4L4.5 4.05l2.4-.35L8 1.5z"
              />
            </svg>
            <span class="model-name">{{
              activeModel ? labelModel(activeModel) : t('agent.unnamedModel')
            }}</span>
            <svg class="model-chevron" viewBox="0 0 16 16" aria-hidden="true">
              <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
            </svg>
          </button>
        </div>
        <button
          v-if="isPending"
          type="button"
          class="action-btn stop-btn"
          :disabled="props.disabled"
          :title="t('agent.stop')"
          @click="handleStopClick"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" />
          </svg>
        </button>
        <button
          v-else
          type="button"
          class="action-btn send-btn-icon"
          :disabled="!composerCanSend || props.disabled || composerSendDisabled"
          :title="composerSendTooltip"
          @mouseenter="composerSendDisabled ? showButtonTooltip($event, composerSendTooltip) : hideButtonTooltip()"
          @mouseleave="hideButtonTooltip"
          @click="handleSendClick"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M14.8 1.2 1.2 7.1c-.45.19-.45.81 0 1l4.8 2 2 4.8c.19.45.81.45 1 0l5.8-12.9c.19-.45-.21-.89-.7-.7zm-8.9 5.6L12.2 3.8 6.9 8.8 5.9 6.8z"
            />
          </svg>
        </button>
      </div>
    </div>
    <Teleport to="body">
      <section
        v-if="showBranchOpsMenu"
        ref="branchOpsMenuRef"
        class="composer-branch-menu"
        :style="branchOpsMenuStyle"
        @click.stop
      >
        <div class="composer-branch-search-row">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" />
          </svg>
          <input
            v-model="branchOpsSearch"
            type="search"
            :placeholder="t('agent.gitBranchSearch')"
            :disabled="gitBranchActionLoading"
            @keydown.esc.prevent="closeBranchOpsMenu"
          />
        </div>
        <div class="composer-branch-menu-title">{{ t('agent.gitBranchMenuTitle') }}</div>
        <div ref="branchOpsOptionsRef" class="composer-branch-options">
          <button
            v-for="branch in filteredBranchOpsBranches"
            :key="branch"
            type="button"
            class="composer-branch-option"
            :class="{ active: branch === currentGitBranch }"
            :data-branch-name="branch"
            :disabled="gitBranchActionLoading"
            @mouseenter="handleBranchOptionMouseEnter(branch, $event)"
            @mouseleave="hideButtonTooltip"
            @click="switchComposerGitBranch(branch)"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path fill="currentColor" d="M5 2.25A1.75 1.75 0 1 0 3.75 5.2v5.6A1.75 1.75 0 1 0 5 10.8V8.5c0-.69.56-1.25 1.25-1.25H10A1.75 1.75 0 1 0 10 6H6.25c-.45 0-.88.12-1.25.34V5.2a1.75 1.75 0 0 0 0-2.95ZM3.25 3.5a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0Zm0 9a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0Zm8-5.75a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0Z" />
            </svg>
            <span class="composer-branch-option-label">
              <span class="real-content">{{ branch }}</span>
            </span>
            <strong v-if="branch === currentGitBranch">✓</strong>
          </button>
          <div v-if="!filteredBranchOpsBranches.length" class="composer-branch-empty">{{ t('agent.gitBranchNoMatch') }}</div>
        </div>
        <div class="composer-branch-create">
          <button
            v-if="!branchOpsCreating"
            type="button"
            class="composer-branch-create-trigger"
            :disabled="gitBranchActionLoading"
            @click="startCreateComposerGitBranch"
          >
            <span aria-hidden="true">+</span>
            <strong>{{ t('agent.gitBranchCreateAndCheckout') }}</strong>
          </button>
          <div v-else class="composer-branch-create-form">
            <input
              v-model="branchOpsNewBranch"
              type="text"
              :placeholder="t('agent.gitBranchNewNamePlaceholder')"
              autofocus
              :disabled="gitBranchActionLoading"
              @keydown="handleBranchOpsCreateKeydown"
            />
            <button type="button" :disabled="gitBranchActionLoading" @click="cancelCreateComposerGitBranch">{{ t('common.cancel') }}</button>
            <button
              type="button"
              class="primary"
              :disabled="gitBranchActionLoading || !normalizedNewBranchName"
              @click="createComposerGitBranch"
            >
              {{ t('common.create') }}
            </button>
          </div>
        </div>
      </section>
      <div
        v-if="showTrustMenu"
        ref="trustMenuRef"
        class="trust-menu"
        :style="trustMenuStyle"
        @click.stop
      >
        <div class="trust-menu-title">
          {{ t('agent.trustPrompt') }}
        </div>
        <button
          type="button"
          class="trust-menu-item"
          :class="{ active: trustMode === 'ask' }"
          @click="selectTrustMode('ask')"
        >
          <span class="trust-menu-item-title">{{ t('agent.trustAsk') }}</span>
          <span class="trust-menu-item-desc">{{ t('agent.trustAskDesc') }}</span>
        </button>
        <button
          type="button"
          class="trust-menu-item"
          :class="{ active: trustMode === 'full' }"
          @click="selectTrustMode('full')"
        >
          <span class="trust-menu-item-title">{{ t('agent.trustFull') }}</span>
          <span class="trust-menu-item-desc">{{ t('agent.trustFullDesc') }}</span>
        </button>
      </div>
      <div
        v-if="showReasoningMenu"
        ref="reasoningMenuRef"
        class="reasoning-menu"
        :style="reasoningMenuStyle"
        @click.stop
      >
        <div class="trust-menu-title">
          {{ t('agent.modelReasoningDepth') }}
        </div>
        <button
          v-for="option in reasoningOptions"
          :key="option.value"
          type="button"
          class="trust-menu-item reasoning-menu-item"
          :class="{ active: currentReasoningEffort() === option.value }"
          @click="selectReasoningEffort(option.value)"
        >
          <span class="trust-menu-item-title">{{ t(option.labelKey) }}</span>
        </button>
      </div>
      <div
        v-if="showModelMenu"
        ref="modelMenuRef"
        class="model-menu"
        :style="modelMenuStyle"
        @click.stop
      >
        <button
          v-for="model in config.models"
          :key="model.id"
          type="button"
          class="model-menu-item"
          :class="{ active: model.id === activeModel?.id }"
          @click="handleSwitchModel(model.id)"
        >
          <span class="model-menu-label">{{ labelModel(model) }}</span>
          <span class="model-menu-id">{{ model.modelId }}</span>
        </button>
      </div>
    </Teleport>
    <FloatingTooltip :tooltip="buttonTooltip" />
    <WebviewDomContextPreviewModal
      :attachment="activeWebviewDomContext"
      @close="closeWebviewDomContextPreview"
    />
  </div>
</template>

<style scoped>
.composer {
  position: relative;
  z-index: 3;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.4rem var(--content-gutter) 0.7rem;
  /* border-top: 1px solid rgba(158, 142, 122, 0.12); */
  background: rgba(255, 255, 255, 0.28);
}

.slash-command-menu,
.git-commit-panel {
  position: absolute;
  left: 50%;
  bottom: calc(100% + 0.72rem);
  z-index: 20;
  width: calc(100% - var(--content-gutter) * 2);
  max-width: var(--content-max-width);
  transform: translateX(-50%);
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.96);
  box-shadow:
    0 18px 48px rgba(82, 68, 52, 0.14),
    0 4px 14px rgba(82, 68, 52, 0.08);
  backdrop-filter: blur(16px);
  animation: slash-panel-in 0.16s ease-out;
}

.slash-command-menu {
  /* 头部标题与搜索框固定，仅内容列表滚动 */
  display: flex;
  flex-direction: column;
  max-height: min(42vh, 23rem);
  padding: 0.42rem;
  overflow: hidden;
  overscroll-behavior: contain;
}

.slash-command-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: 0 0 auto;
  gap: 0.4rem;
  padding: 0.28rem 0.42rem 0.38rem;
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 800;
}

/* 子视图（文件/Skill/MCP/工作流/文档）回到第一层命令列表 */
.slash-command-back {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.55rem;
  height: 1.55rem;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  cursor: pointer;
  box-shadow: none;
}

.slash-command-back:hover {
  background: rgba(184, 149, 106, 0.2);
  transform: none;
}

.slash-command-back svg {
  width: 0.9rem;
  height: 0.9rem;
}

.slash-command-head-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 会话视图二级标题旁的项目名：淡一点，与「快捷指令」标题区分层级 */
.slash-command-head-scope {
  margin-left: 0.4rem;
  padding: 0.08rem 0.34rem;
  border-radius: 999px;
  background: rgba(122, 82, 40, 0.1);
  color: rgba(122, 82, 40, 0.82);
  font-size: 10px;
  font-weight: 900;
}

.slash-command-head kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.35rem;
  height: 1.25rem;
  padding: 0 0.34rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 7px;
  background: rgba(250, 247, 241, 0.82);
  color: var(--text-muted);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
}

.slash-command-item {
  display: grid;
  grid-template-columns: 1.75rem minmax(0, 1fr) auto;
  align-items: center;
  flex: 0 0 auto;
  gap: 0.55rem;
  width: 100%;
  min-height: 2.75rem;
  padding: 0.5rem 0.55rem;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--text);
  text-align: left;
  box-shadow: none;
  cursor: pointer;
}

.slash-command-item:hover {
  background: rgba(184, 149, 106, 0.1);
  transform: none;
}

.slash-command-item.active {
  background: rgba(184, 149, 106, 0.16);
  box-shadow:
    inset 0 0 0 1px rgba(184, 149, 106, 0.18),
    0 1px 2px rgba(82, 68, 52, 0.04);
}

.slash-command-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.75rem;
  height: 1.75rem;
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
}

.slash-command-icon svg {
  width: 0.9rem;
  height: 0.9rem;
}

.slash-command-copy {
  display: flex;
  flex-direction: column;
  gap: 0.18rem;
  min-width: 0;
}

.slash-command-copy strong {
  font-size: 13px;
  line-height: 1.2;
}

.slash-command-copy small {
  color: var(--text-muted);
  font-size: 11.5px;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.slash-command-key {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 2.35rem;
  height: 1.35rem;
  padding: 0 0.42rem;
  border-radius: 999px;
  background: rgba(250, 247, 241, 0.86);
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 800;
}

.slash-search-row {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  gap: 0.45rem;
  padding: 0.55rem 0.6rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.1);
  background: rgba(246, 241, 233, 0.72);
  border-radius: 10px;
  margin: 0.25rem 0.2rem 0.3rem;
}

.slash-search-row svg {
  flex: 0 0 auto;
  width: 0.9rem;
  height: 0.9rem;
  color: var(--text-muted);
}

.slash-search-row input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text-heading);
  font: inherit;
  font-size: 13px;
  font-weight: 700;
  box-shadow: none;
}

.slash-search-row input::placeholder {
  color: var(--text-muted);
}

.slash-command-list {
  /* 内容列表自身滚动，头部与搜索框保持固定 */
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  padding: 0.2rem;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.slash-command-empty {
  padding: 0.8rem 0.6rem;
  color: var(--text-muted);
  font-size: 12px;
  text-align: center;
}

.slash-command-error {
  color: #c0392b;
  font-weight: 600;
}

.slash-file-bar {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  gap: 0.4rem;
  padding: 0.45rem 0.6rem 0.05rem;
}

.slash-file-back {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.55rem;
  height: 1.55rem;
  border: 0;
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  cursor: pointer;
  box-shadow: none;
  padding: 0;
}

.slash-file-back:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.2);
  transform: none;
}

.slash-file-back:disabled {
  opacity: 0.4;
  cursor: default;
}

.slash-file-back svg {
  width: 0.9rem;
  height: 0.9rem;
}

.slash-file-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
  font-size: 11.5px;
  font-weight: 700;
}

.git-commit-panel {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.65rem;
  max-height: min(62vh, 25rem);
  padding: 0.78rem;
  overflow: visible;
  overscroll-behavior: contain;
}

.git-commit-panel-head,
.git-commit-field.full,
.git-commit-actions {
  grid-column: 1 / -1;
}

.git-commit-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  color: var(--text);
  font-size: 14px;
  font-weight: 800;
}

.git-commit-panel-title {
  flex: 0 0 auto;
}

.git-commit-project-path {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* padding: 0.28rem 0.52rem; */
  padding-left: 0;
  /* border: 1px solid rgba(184, 149, 106, 0.16); */
  /* border-radius: 999px; */
  /* background: rgba(250, 247, 241, 0.66); */
  color: var(--primary-hover);
  font-size: 12px;
  font-weight: 800;
  height: 27.5px;
  line-height: 29px;
}

.git-commit-mode-group {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.18rem;
  border: 1px solid rgba(158, 142, 122, 0.15);
  border-radius: 999px;
  background: rgba(250, 247, 241, 0.72);
}

.git-commit-mode {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.3rem;
  min-height: 1.65rem;
  padding: 0 0.58rem;
  border-radius: 999px;
  color: var(--text-muted);
  font-size: 11.5px;
  font-weight: 800;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background 0.15s ease,
    color 0.15s ease,
    box-shadow 0.15s ease;
}

.git-commit-mode input {
  width: 0.72rem;
  height: 0.72rem;
  margin: 0;
  accent-color: var(--primary);
}

.git-commit-mode.active {
  background: rgba(255, 255, 255, 0.96);
  color: var(--text);
  box-shadow:
    0 1px 2px rgba(82, 68, 52, 0.06),
    inset 0 0 0 1px rgba(184, 149, 106, 0.18);
}

.git-commit-field {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  min-width: 0;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 700;
}

.git-commit-hook-option {
  grid-column: 1 / -1;
  display: inline-flex;
  align-items: center;
  gap: 0.42rem;
  width: fit-content;
  min-height: 1.7rem;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 800;
  cursor: pointer;
  user-select: none;
}

.git-commit-hook-option input {
  width: 0.82rem;
  height: 0.82rem;
  margin: 0;
  accent-color: var(--primary);
}

.git-commit-hook-option small {
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 700;
}

.git-commit-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  flex-wrap: wrap;
}

.git-commit-generate-options {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.46rem;
  margin-left: auto;
  min-width: 0;
  flex: 1 1 18rem;
  flex-wrap: wrap;
}

.git-commit-custom-select {
  position: relative;
  min-width: 0;
}

.git-commit-custom-select.compact {
  display: inline-flex;
  align-items: center;
  gap: 0.34rem;
  min-width: max-content;
  height: 1.8rem;
  padding: 0.14rem 0.16rem 0.14rem 0.52rem;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.58);
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 800;
}

.git-commit-select-label {
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  flex: 0 0 auto;
  line-height: 1;
}

.git-commit-custom-select.block {
  width: 100%;
}

.git-commit-custom-select.inline {
  /* flex: 1 1 auto; */
  min-width: 13rem;
  max-width: 21rem;
  width: 15.7rem;
}

.git-commit-select-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.42rem;
  width: 100%;
  height: 1.55rem;
  min-width: 5.4rem;
  padding: 0 0.46rem 0 0.58rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 999px;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.96), rgba(250, 247, 241, 0.82));
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 800;
  line-height: 1;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.86),
    0 1px 2px rgba(82, 68, 52, 0.04);
  outline: none;
  cursor: pointer;
}

.git-commit-custom-select.compact .git-commit-select-trigger {
  width: auto;
  min-width: 5.1rem;
  max-width: 7rem;
  height: 1.48rem;
  padding: 0 0.42rem 0 0.5rem;
}

.git-commit-custom-select.compact .git-commit-select-trigger > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: 1.5;
}

.git-commit-custom-select.block .git-commit-select-trigger {
  height: 2.15rem;
  border-radius: 12px;
  font-size: 13px;
}

.git-commit-custom-select.inline .git-commit-select-trigger {
  height: 2rem;
  border-radius: 11px;
  font-size: 12.5px;
}

.git-commit-select-trigger svg {
  width: 0.75rem;
  height: 0.75rem;
  color: var(--text-muted);
}

.git-commit-select-trigger:hover,
.git-commit-select-trigger:focus-visible {
  border-color: rgba(184, 149, 106, 0.38);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.08);
  transform: none;
}

.git-commit-select-menu {
  position: absolute;
  top: calc(100% + 0.28rem);
  right: 0;
  z-index: 40;
  min-width: 8rem;
  max-height: 14rem;
  padding: 0.32rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 13px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow:
    0 14px 34px rgba(82, 68, 52, 0.14),
    0 2px 8px rgba(82, 68, 52, 0.08);
  overflow-y: auto;
  backdrop-filter: blur(14px);
}

.git-commit-custom-select.block .git-commit-select-menu {
  left: 0;
  right: auto;
  width: 100%;
}

.git-commit-custom-select.inline .git-commit-select-menu {
  left: 0;
  right: auto;
  width: 100%;
}

.branch-menu {
  min-width: min(22rem, 100%);
  max-height: none;
  overflow: hidden;
}

.git-commit-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 2rem;
  padding: 0.38rem 0.52rem;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 700;
  text-align: left;
  box-shadow: none;
  cursor: pointer;
}

.git-commit-option:hover,
.git-commit-option.active {
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
  transform: none;
}

.git-commit-option-main {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-commit-option-side {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.42rem;
  flex: 0 0 auto;
}

.git-commit-current-branch-badge {
  padding: 0.16rem 0.38rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  background: rgba(250, 247, 241, 0.92);
  color: var(--primary-hover);
  font-size: 11px;
  font-weight: 900;
  line-height: 1;
}

.git-commit-option-check {
  color: var(--primary-hover);
  font-weight: 900;
}

.git-commit-branch-search {
  position: sticky;
  top: 0;
  z-index: 1;
  width: 100%;
  height: 2rem;
  margin-bottom: 0.28rem;
  padding: 0 0.52rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 9px;
  background: rgba(250, 247, 241, 0.72);
  color: var(--text);
  font-size: 12.5px;
  outline: none;
}

.git-commit-branch-options {
  max-height: 11.5rem;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.git-commit-branch-search:focus {
  border-color: rgba(184, 149, 106, 0.38);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.08);
}

.git-commit-option-empty {
  padding: 0.55rem;
  color: var(--text-faint);
  font-size: 12px;
  text-align: center;
}

.git-commit-ai-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.28rem;
  min-height: 1.55rem;
  padding: 0.2rem 0.5rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(250, 247, 241, 0.82);
  color: var(--primary-hover);
  font-size: 11.5px;
  font-weight: 800;
  line-height: 1;
  cursor: pointer;
  box-shadow: none;
}

.git-commit-ai-btn svg {
  width: 0.82rem;
  height: 0.82rem;
}

.git-commit-ai-btn:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(255, 255, 255, 0.94);
  transform: none;
}

.git-commit-ai-btn:disabled {
  opacity: 0.62;
  cursor: wait;
}

.git-commit-direct-row {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  gap: 0.55rem;
  justify-content: space-between;
  min-height: 2.35rem;
  padding: 0.5rem 0.65rem;
  border: 1px solid rgba(158, 142, 122, 0.13);
  border-radius: 12px;
  background: rgba(250, 247, 241, 0.58);
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 800;
  flex-wrap: wrap;
}

.git-commit-direct-row.branch-row {
  /* display: grid;
  grid-template-columns: auto auto minmax(12rem, 1fr) auto;
  flex-wrap: wrap; */
  justify-content: space-between;
}
.git-commit-direct-row.branch-row .left {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  justify-content: space-between;
  flex: 1;
}

.git-commit-direct-row.branch-row .left .branch-label {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  justify-content: flex-start;
}
.git-commit-direct-dot {
  flex: 0 0 auto;
  width: 0.48rem;
  height: 0.48rem;
  border-radius: 999px;
  background: var(--primary);
  box-shadow: 0 0 0 4px rgba(184, 149, 106, 0.12);
}

.git-commit-direct-label {
  flex: 0 0 auto;
  min-width: 6.5rem;
  color: var(--text);
}

.git-commit-direct-row.branch-row .git-commit-direct-label {
  justify-self: start;
  min-width: 5.8rem;
}

.git-commit-direct-message {
  flex: 1;
  min-width: 0;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.git-commit-direct-message.empty {
  color: var(--text-faint);
  font-weight: 600;
}

.git-commit-direct-options {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.42rem;
  flex: 0 0 auto;
  min-width: 0;
}

.git-commit-direct-options .git-commit-custom-select.compact {
  background: rgba(255, 255, 255, 0.62);
}

.git-commit-generate-btn,
.git-commit-direct-confirm {
  flex: 0 0 auto;
  width: 8rem;
  height: 2rem;
  padding: 0 0.82rem;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 800;
  box-shadow: none;
}

.git-commit-generate-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.34rem;
  border: 1px solid rgba(184, 149, 106, 0.26);
  background: rgba(255, 255, 255, 0.78);
  color: var(--primary-hover);
  cursor: pointer;
  width: 125px;
}

.git-commit-generate-btn:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.38);
  background: rgba(255, 255, 255, 0.96);
  transform: none;
}

.git-commit-generate-btn:disabled {
  opacity: 0.62;
  cursor: wait;
}

.git-commit-direct-confirm {
  margin-left: 0.1rem;
}

.git-commit-textarea {
  width: 100%;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.82);
  color: var(--text);
  box-shadow: none;
  outline: none;
  min-height: 4.7rem;
  resize: vertical;
  padding: 0.55rem 0.65rem;
  font-family: var(--font-input);
  font-size: 13.5px;
  line-height: 1.45;
}

.git-commit-textarea:focus {
  border-color: rgba(184, 149, 106, 0.38);
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.08);
}

.git-commit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}

.git-commit-cancel,
.git-commit-confirm {
  min-width: 4.8rem;
  height: 2.05rem;
  padding: 0 0.85rem;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 800;
  box-shadow: none;
}

.git-commit-cancel {
  border: 1px solid rgba(158, 142, 122, 0.18);
  background: rgba(255, 255, 255, 0.58);
  color: var(--text-secondary);
}

.git-commit-confirm {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.34rem;
  border: 1px solid rgba(184, 149, 106, 0.32);
  background: linear-gradient(145deg, #c9a97a 0%, #b8956a 100%);
  color: #fff;
  width: 8rem;
}

.git-commit-confirm-spinner {
  width: 0.78rem;
  height: 0.78rem;
  border: 2px solid rgba(255, 255, 255, 0.42);
  border-top-color: rgba(255, 255, 255, 0.96);
  border-radius: 50%;
  animation: git-commit-spin 0.75s linear infinite;
}

.git-commit-cancel:hover,
.git-commit-confirm:hover:not(:disabled) {
  transform: none;
}

.git-commit-confirm:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.git-commit-cancel:disabled {
  opacity: 0.58;
  cursor: wait;
}

.git-commit-confirm.submitting:disabled {
  opacity: 0.78;
  cursor: wait;
}

.composer-branch-bar {
  display: flex;
  align-items: center;
  gap: 0.34rem;
  width: 100%;
  max-width: var(--content-max-width);
  margin: 0 auto;
}

.composer-branch-trigger {
  display: inline-flex;
  align-items: center;
  gap: 0.42rem;
  max-width: min(100%, 15rem);
  height: 2rem;
  padding: 0 0.66rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.58);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
  font-size: 12.5px;
  font-weight: 800;
}
.composer-branch-trigger.is-hidden {
  max-width: min(100%, 8rem);
}

.composer-branch-trigger:hover:not(:disabled),
.composer-branch-trigger.open {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(255, 255, 255, 0.92);
  color: var(--primary-hover);
  transform: none;
}

.composer-branch-trigger:disabled {
  cursor: wait;
  opacity: 0.62;
}

.composer-branch-trigger > svg {
  flex: 0 0 auto;
  width: 0.95rem;
  height: 0.95rem;
}

.composer-branch-trigger span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-branch-trigger .composer-branch-chevron {
  width: 0.72rem;
  height: 0.72rem;
  opacity: 0.68;
}

.composer-branch-refresh {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.9rem;
  height: 1.9rem;
  padding: 0;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.58);
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
}

.composer-branch-refresh svg {
  width: 0.86rem;
  height: 0.86rem;
}

.composer-branch-refresh:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(255, 255, 255, 0.92);
  color: var(--primary-hover);
  transform: none;
}

.composer-branch-refresh:disabled {
  cursor: wait;
  opacity: 0.62;
}

.composer-branch-refresh.loading svg {
  animation: git-commit-spin 0.75s linear infinite;
}

.composer-branch-divider {
  flex: 0 0 auto;
  width: 1px;
  height: 1.4rem;
  margin: 0 0.16rem;
  background: rgba(158, 142, 122, 0.24);
}

.composer-branch-menu {
  position: fixed;
  z-index: 3000;
  max-height: min(52vh, 25rem);
  padding: 0.58rem;
  overflow: hidden;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow:
    0 18px 48px rgba(82, 68, 52, 0.16),
    0 4px 14px rgba(82, 68, 52, 0.08);
  backdrop-filter: blur(16px);
  animation: menu-in 0.18s var(--ease-spring);
}

.composer-branch-search-row {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  height: 2.35rem;
  padding: 0 0.72rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 12px;
  background: rgba(250, 247, 241, 0.72);
}

.composer-branch-search-row svg {
  flex: 0 0 auto;
  width: 0.9rem;
  height: 0.9rem;
  color: var(--text-muted);
}

.composer-branch-search-row input,
.composer-branch-create-form input {
  min-width: 0;
  flex: 1;
  height: 100%;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 14px;
  font-weight: 760;
}

.composer-branch-search-row input::placeholder,
.composer-branch-create-form input::placeholder {
  color: var(--text-faint);
}

.composer-branch-menu-title {
  padding: 0.72rem 0.25rem 0.4rem;
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 900;
}

.composer-branch-options {
  max-height: min(31vh, 14.5rem);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.composer-branch-option,
.composer-branch-create-trigger {
  display: flex;
  align-items: center;
  gap: 0.58rem;
  width: 100%;
  min-height: 28px;
  padding: 3px 0.55rem;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--text-secondary);
  box-shadow: none;
  text-align: left;
}

.composer-branch-option:hover:not(:disabled),
.composer-branch-option.active,
.composer-branch-create-trigger:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
  transform: none;
}

.composer-branch-option svg {
  flex: 0 0 auto;
  width: 1rem;
  height: 1rem;
  color: var(--text-muted);
}

.composer-branch-option-label {
  min-width: 0;
  flex: 1;
  /* overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap; */
  font-size: 12px;
  font-weight: 760;
}
.composer-branch-option-label .real-content {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-branch-option strong {
  flex: 0 0 auto;
  color: var(--primary-hover);
  font-size: 14px;
  font-weight: 950;
}

.composer-branch-empty {
  padding: 0.75rem 0.5rem;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 780;
  text-align: center;
}

.composer-branch-create {
  margin-top: 0.42rem;
  padding-top: 0.42rem;
  border-top: 1px solid rgba(158, 142, 122, 0.14);
}

.composer-branch-create-trigger span {
  flex: 0 0 auto;
  width: 1.25rem;
  color: var(--text-muted);
  font-size: 20px;
  font-weight: 500;
  line-height: 1;
}

.composer-branch-create-trigger strong {
  min-width: 0;
  overflow: hidden;
  color: var(--text);
  font-size: 13px;
  font-weight: 820;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-branch-create-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 0.42rem;
  align-items: center;
  padding: 0.35rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 12px;
  background: rgba(250, 247, 241, 0.72);
}

.composer-branch-create-form button {
  height: 1.9rem;
  padding: 0 0.65rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.76);
  color: var(--text-secondary);
  box-shadow: none;
  font-size: 12px;
  font-weight: 850;
}

.composer-branch-create-form button.primary {
  border: 0;
  background: linear-gradient(145deg, #d5b98e 0%, #b8956a 100%);
  color: #fff;
}

.composer-branch-create-form button:hover:not(:disabled) {
  transform: none;
  color: var(--primary-hover);
}

.composer-branch-create-form button.primary:hover:not(:disabled) {
  color: #fff;
}

.composer-branch-create-form button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.composer-box {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.72);
  box-shadow: 0 1px 2px rgba(82, 68, 52, 0.04);
  overflow: hidden;
  transition:
    border-color 0.18s ease,
    background 0.18s ease,
    box-shadow 0.18s ease;
  width: 100%;
  max-width: var(--content-max-width);
  margin: 0 auto;
}

.composer-box:focus-within {
  border-color: rgba(184, 149, 106, 0.32);
  background: rgba(255, 255, 255, 0.92);
  box-shadow:
    0 0 0 3px rgba(184, 149, 106, 0.08),
    0 2px 8px rgba(82, 68, 52, 0.05);
}

.slash-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.36rem;
  height: 1.7rem;
  margin: auto 0;
  padding: 0.18rem 0.34rem 0.18rem 0.42rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(250, 247, 241, 0.9);
  color: var(--primary-hover);
  box-shadow: 0 1px 2px rgba(82, 68, 52, 0.04);
  font-size: 12px;
  font-weight: 800;
  line-height: 1;
}

.slash-chip.slash-chip-skill {
  border-color: rgba(63, 111, 89, 0.24);
  background: rgba(233, 245, 237, 0.92);
  color: #3f6f59;
}

.slash-chip.slash-chip-mcp {
  border-color: rgba(109, 75, 184, 0.24);
  background: rgba(242, 237, 252, 0.92);
  color: #6d4bb8;
}

.slash-chip.slash-chip-file {
  border-color: rgba(23, 107, 135, 0.24);
  background: rgba(233, 246, 250, 0.92);
  color: #176b87;
}

.slash-chip.slash-chip-workflow {
  border-color: rgba(166, 118, 42, 0.26);
  background: rgba(252, 245, 232, 0.94);
  color: #a6742a;
}

.slash-chip.slash-chip-document {
  border-color: rgba(52, 92, 154, 0.24);
  background: rgba(234, 241, 251, 0.94);
  color: #345c9a;
}

.slash-chip.slash-chip-session {
  border-color: rgba(122, 82, 40, 0.24);
  background: rgba(248, 241, 232, 0.94);
  color: #7a5228;
}

.slash-chip-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.05rem;
  height: 1.05rem;
  border-radius: 6px;
  background: rgba(184, 149, 106, 0.14);
}

.slash-chip.slash-chip-skill .slash-chip-icon {
  background: rgba(63, 111, 89, 0.12);
}

.slash-chip.slash-chip-mcp .slash-chip-icon {
  background: rgba(109, 75, 184, 0.12);
}

.slash-chip.slash-chip-file .slash-chip-icon {
  background: rgba(23, 107, 135, 0.12);
}

.slash-chip.slash-chip-workflow .slash-chip-icon {
  background: rgba(166, 118, 42, 0.14);
}

.slash-chip.slash-chip-document .slash-chip-icon {
  background: rgba(52, 92, 154, 0.12);
}

.slash-chip.slash-chip-session .slash-chip-icon {
  background: rgba(122, 82, 40, 0.12);
}

.slash-chip-icon svg {
  width: 0.7rem;
  height: 0.7rem;
}

.slash-chip-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 12rem;
}

.slash-chip-scope {
  padding: 0.08rem 0.3rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-faint);
  font-size: 10px;
  font-weight: 900;
  line-height: 1;
}

/* 会话标签的项目名：淡一点，用来分辨同名会话属于哪个项目 */
.slash-chip-project {
  min-width: 0;
  max-width: 9rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: rgba(122, 82, 40, 0.72);
  font-size: 10px;
  font-weight: 800;
  line-height: 1;
}

.slash-chip-kind {
  padding: 0.08rem 0.3rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: 9.5px;
  font-weight: 950;
  line-height: 1;
  letter-spacing: 0.02em;
}

.slash-chip.slash-chip-skill .slash-chip-kind {
  background: rgba(63, 111, 89, 0.14);
  color: #3f6f59;
}

.slash-chip.slash-chip-mcp .slash-chip-kind {
  background: rgba(109, 75, 184, 0.14);
  color: #6d4bb8;
}

.slash-chip.slash-chip-file .slash-chip-kind {
  background: rgba(23, 107, 135, 0.14);
  color: #176b87;
}

.slash-chip.slash-chip-workflow .slash-chip-kind {
  background: rgba(166, 118, 42, 0.14);
  color: #a6742a;
}

.slash-chip.slash-chip-document .slash-chip-kind {
  background: rgba(52, 92, 154, 0.14);
  color: #345c9a;
}

.slash-chip.slash-chip-session .slash-chip-kind {
  background: rgba(122, 82, 40, 0.14);
  color: #7a5228;
}

.slash-chip-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.1rem;
  height: 1.1rem;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: rgba(158, 142, 122, 0.14);
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  box-shadow: none;
}

.slash-chip-remove:hover {
  background: rgba(158, 142, 122, 0.26);
  color: var(--text);
  transform: none;
}

.attachment-preview-list {
  display: flex;
  flex-wrap: nowrap;
  overflow-x: auto;
  gap: 0.5rem;
  padding: 0.65rem 0.75rem 0;
}

.attachment-preview {
  --attachment-accent: #64748b;
  --attachment-soft: #f1f5f9;
  --attachment-border: rgba(100, 116, 139, 0.3);
  position: relative;
  flex: none;
  overflow: hidden;
  border: 1px solid var(--attachment-border);
  border-radius: 7px;
  background: #fff;
  box-shadow: 0 3px 10px rgba(52, 58, 68, 0.08);
  transition: transform 0.16s ease, box-shadow 0.16s ease;
}

.attachment-preview:hover {
  transform: translateY(-2px);
  box-shadow: 0 7px 16px rgba(52, 58, 68, 0.12);
}

.attachment-type-csv {
  --attachment-accent: #0f766e;
  --attachment-soft: #e6f6f3;
  --attachment-border: rgba(15, 118, 110, 0.28);
}

.attachment-type-docx {
  --attachment-accent: #2563a9;
  --attachment-soft: #eaf2fb;
  --attachment-border: rgba(37, 99, 169, 0.28);
}

.attachment-type-html {
  --attachment-accent: #c2410c;
  --attachment-soft: #fff0e8;
  --attachment-border: rgba(194, 65, 12, 0.28);
}

.attachment-type-js {
  --attachment-accent: #8a6800;
  --attachment-soft: #fff7cf;
  --attachment-border: rgba(138, 104, 0, 0.3);
}

.attachment-type-json {
  --attachment-accent: #6d4bb8;
  --attachment-soft: #f2edfc;
  --attachment-border: rgba(109, 75, 184, 0.28);
}

.attachment-type-md {
  --attachment-accent: #176b87;
  --attachment-soft: #e9f6fa;
  --attachment-border: rgba(23, 107, 135, 0.28);
}

.attachment-type-pdf {
  --attachment-accent: #c9363e;
  --attachment-soft: #fff0f1;
  --attachment-border: rgba(201, 54, 62, 0.28);
}

.attachment-type-png {
  --attachment-accent: #a23b72;
  --attachment-soft: #fbeef5;
  --attachment-border: rgba(162, 59, 114, 0.28);
}

.attachment-type-txt {
  --attachment-accent: #596579;
  --attachment-soft: #eef1f5;
  --attachment-border: rgba(89, 101, 121, 0.28);
}

.attachment-type-xlsx {
  --attachment-accent: #287647;
  --attachment-soft: #e9f5ed;
  --attachment-border: rgba(40, 118, 71, 0.28);
}

.attachment-preview.webview-dom-context {
  width: 150px;
  min-height: 88px;
  border-color: rgba(184, 149, 106, 0.24);
  border-radius: 12px;
  background:
    radial-gradient(circle at 16% 0%, rgba(184, 149, 106, 0.13), transparent 34%),
    linear-gradient(145deg, rgba(255, 253, 249, 0.98), rgba(248, 240, 230, 0.94));
  box-shadow: 0 10px 24px rgba(91, 63, 37, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.82);
}

.attachment-preview.webview-dom-context:hover {
  transform: translateY(-1px);
}

.webview-dom-context-expand {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: inherit;
  background: rgba(49, 43, 37, 0.38);
  color: #fff;
  box-shadow: none;
  cursor: zoom-in;
  opacity: 0;
  transition: opacity 0.16s ease;
}

.webview-dom-context-expand:hover,
.webview-dom-context-expand:focus-visible {
  background: rgba(49, 43, 37, 0.42);
  color: #fff;
  transform: none;
  opacity: 1;
}

.attachment-preview.webview-dom-context:hover .webview-dom-context-expand,
.attachment-preview.webview-dom-context:focus-within .webview-dom-context-expand {
  opacity: 1;
}

.webview-dom-context-expand svg {
  width: 1.7rem;
  height: 1.7rem;
  filter: drop-shadow(0 1px 3px rgba(0, 0, 0, 0.28));
}

.webview-dom-context-card {
  display: flex;
  flex-direction: column;
  gap: 0.22rem;
  min-width: 0;
  padding: 0.72rem 0.78rem 0.68rem;
  /* border: 1px solid rgba(184, 149, 106, 0.24); */
  border-radius: 14px;
  background:
    radial-gradient(circle at 18% 0%, rgba(184, 149, 106, 0.18), transparent 30%),
    linear-gradient(145deg, rgba(255, 253, 249, 0.98), rgba(248, 240, 230, 0.96));
  box-shadow:
    0 10px 24px rgba(91, 63, 37, 0.12),
    inset 0 1px 0 rgba(255, 255, 255, 0.86);
}

.webview-dom-context-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
}

.webview-dom-context-card-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.32rem;
  min-height: 1.35rem;
  padding: 0 0.48rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--primary-hover);
  font-size: 9.5px;
  font-weight: 900;
  letter-spacing: 0.04em;
  white-space: nowrap;
}

.webview-dom-context-card-badge-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 0.82rem;
  height: 0.82rem;
  border-radius: 999px;
  background: linear-gradient(145deg, #d6b98e, #b8956a);
  color: #fff;
  font-size: 8.5px;
  line-height: 1;
}

.webview-dom-context-role {
  align-self: flex-end;
  color: var(--text-faint);
  font-size: 9.5px;
  font-weight: 900;
  white-space: nowrap;
}

.webview-dom-context-card strong {
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  color: var(--text-heading);
  font-size: 13.5px;
  font-weight: 950;
  line-height: 1.24;
}

.webview-dom-context-preview {
  margin: 0;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  color: var(--text-secondary);
  font-size: 10.5px;
  font-weight: 780;
  line-height: 1.38;
}

.webview-dom-context-card small,
.webview-dom-context-card em {
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  font-size: 10px;
  font-style: normal;
  font-weight: 800;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.webview-dom-context-card em {
  max-width: 100%;
  align-self: flex-start;
  padding: 0.12rem 0.38rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.08);
  color: var(--primary-hover);
}

.attachment-preview-image {
  display: block;
  width: 96px;
  height: 78px;
  object-fit: cover;
  cursor: zoom-in;
}

.attachment-image-type {
  position: absolute;
  left: 0.38rem;
  bottom: 0.34rem;
  padding: 0.16rem 0.34rem;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.9);
  color: var(--attachment-accent);
  font-size: 9px;
  font-weight: 900;
  text-transform: uppercase;
  box-shadow: 0 1px 4px rgba(35, 26, 35, 0.15);
}

.attachment-preview-file {
  position: relative;
  display: grid;
  grid-template-columns: 2.4rem minmax(0, 1fr);
  align-items: center;
  gap: 0.58rem;
  width: 176px;
  height: 78px;
  padding: 0.58rem 1.75rem 0.58rem 0.58rem;
  border: 0;
  border-radius: 0;
  background: linear-gradient(135deg, #fff 52%, var(--attachment-soft));
  box-shadow: none;
  color: inherit;
  cursor: zoom-in;
  text-align: left;
}

.attachment-preview-file:hover {
  transform: none;
}

.code-review-pending-attachment {
  width: 218px;
  background: linear-gradient(135deg, #f8fffb 0%, #e8f5ed 100%);
}

.code-review-pending-mark {
  border-color: rgba(77, 125, 99, 0.28);
  background: rgba(77, 125, 99, 0.12);
  color: #3f6f59;
  font-size: 10px;
  letter-spacing: 0.04em;
}

.attachment-file-zoom {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(28, 34, 43, 0.5);
  color: #fff;
  opacity: 0;
  transition: opacity var(--transition-fast);
}

.attachment-preview-file:hover .attachment-file-zoom,
.attachment-preview-file:focus-visible .attachment-file-zoom {
  opacity: 1;
}

.attachment-file-zoom svg {
  width: 1.5rem;
  height: 1.5rem;
  filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.28));
}

.attachment-file-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.4rem;
  height: 2.9rem;
  border: 1px solid var(--attachment-border);
  border-radius: 5px;
  background: var(--attachment-soft);
  color: var(--attachment-accent);
  font-size: 9px;
  font-weight: 950;
  text-transform: uppercase;
}

.attachment-file-copy {
  display: flex;
  flex-direction: column;
  gap: 0.28rem;
  min-width: 0;
}

.attachment-preview-name {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 750;
  line-height: 1.3;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow-wrap: anywhere;
}

.attachment-preview-meta {
  overflow: hidden;
  color: var(--attachment-accent);
  font-size: 9.5px;
  font-weight: 850;
  text-overflow: ellipsis;
  text-transform: uppercase;
  white-space: nowrap;
}

.attachment-remove {
  position: absolute;
  z-index: 2;
  top: 0.2rem;
  right: 0.2rem;
  width: 1.25rem;
  height: 1.25rem;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.72);
  color: #fff;
  font-size: var(--text-base);
  line-height: 1;
  cursor: pointer;
}

.attachment-remove:hover {
  background: rgba(15, 23, 42, 0.9);
  color: #fff;
}

.file-input-hidden {
  display: none;
}

.composer-input {
  display: block;
  flex: 1;
  width: 100%;
  height: auto;
  min-height: 4rem;
  resize: none;
  padding: 0.7rem 0.9rem;
  border: none;
  border-radius: 0;
  font-family: var(--font-input);
  font-size: var(--text-lg);
  font-weight: 500;
  line-height: 1.55;
  letter-spacing: normal;
  text-rendering: auto;
  background: transparent;
  color: var(--text-reading);
  box-shadow: none;
  overflow-y: auto !important;
  -webkit-font-smoothing: subpixel-antialiased;
}

.composer-input::placeholder {
  color: var(--text-faint);
  font-family: var(--font-input);
  font-size: inherit;
  font-weight: 500;
  line-height: inherit;
  letter-spacing: inherit;
  font-style: normal;
  opacity: 0.85;
}

.composer-input:focus,
.composer-input:focus-visible {
  outline: none;
  box-shadow: none;
}

.composer-code-review-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  height: 1.7rem;
  padding: 0 0.58rem;
  border: 1px solid rgba(77, 125, 99, 0.3);
  border-radius: 999px;
  background: linear-gradient(135deg, rgba(77, 125, 99, 0.1), rgba(103, 165, 212, 0.08));
  color: #3f6f59;
  font-size: var(--text-xs);
  font-weight: 850;
  box-shadow: 0 2px 7px rgba(77, 125, 99, 0.08);
}

.composer-code-review-btn svg {
  width: 0.9rem;
  height: 0.9rem;
}

.cr-title.is-hidden {
  display: none;
}

.composer-code-review-btn:hover:not(:disabled) {
  border-color: rgba(77, 125, 99, 0.55);
  background: linear-gradient(135deg, rgba(77, 125, 99, 0.16), rgba(103, 165, 212, 0.14));
  color: #315b47;
  transform: translateY(-1px);
}

.composer-code-review-btn:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.composer-code-review-ai-tag {
  padding: 0.08rem 0.28rem;
  border: 1px solid rgba(103, 165, 212, 0.35);
  border-radius: 999px;
  background: rgba(103, 165, 212, 0.14);
  color: #4f86ad;
  font-size: 9.5px;
  font-weight: 950;
  letter-spacing: 0.08em;
}

.composer-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  width: 100%;
  max-width: var(--content-max-width);
  margin: 0 auto;
}

.composer-toolbar-left {
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.attach-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.55);
  color: var(--text-muted);
  cursor: pointer;
  box-shadow: none;
  transition:
    all 0.15s ease,
    background 0.15s ease,
    color 0.15s ease;
}

.attach-btn svg {
  width: 0.95rem;
  height: 0.95rem;
}

.attach-btn:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.28);
  color: var(--primary);
  background: rgba(255, 255, 255, 0.85);
}

.attach-btn:active:not(:disabled) {
  transform: scale(0.96);
  box-shadow: none;
}

.attach-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.trust-switcher {
  position: relative;
}

.parallel-sub-chat .trust-badge {
  width: 5.5rem;
}
.trust-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.32rem;
  min-height: 2rem;
  padding: 0.35rem 0.58rem;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.55);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  box-shadow: none;
  transition:
    all 0.15s ease,
    background 0.15s ease,
    color 0.15s ease;
}

.trust-badge.full {
  color: #d15f1a;
}

.trust-badge:hover {
  border-color: rgba(184, 149, 106, 0.28);
  background: rgba(255, 255, 255, 0.85);
}

.trust-icon,
.trust-chevron {
  display: block;
  flex-shrink: 0;
  width: 0.82rem;
  height: 0.82rem;
}

.trust-chevron {
  opacity: 0.62;
}

.trust-menu {
  position: fixed;
  z-index: 3000;
  width: min(26rem, 88vw);
  padding: 0.65rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.96);
  box-shadow: var(--shadow-raised);
  backdrop-filter: blur(16px);
  animation: menu-in 0.18s var(--ease-spring);
}

.trust-menu-title {
  margin: 0 0 0.35rem;
  padding: 0 0.1rem;
  font-size: 12px;
  color: var(--text-faint);
}

.trust-menu-item {
  display: grid;
  /* grid-template-columns: 1fr auto; */
  gap: 0.18rem 0.8rem;
  width: 100%;
  padding: 0.6rem 0.65rem;
  border: none;
  border-radius: 10px;
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;
  box-shadow: none;
}

.trust-menu-item:hover,
.trust-menu-item.active {
  background: rgba(184, 149, 106, 0.1);
  transform: none;
}

.trust-menu-item.active::after {
  content: "✓";
  grid-column: 2;
  grid-row: 1 / span 2;
  align-self: center;
  color: var(--primary-hover);
  font-weight: 800;
}

.trust-menu-item-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--text);
}

.trust-menu-item-desc {
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--text-muted);
}
.parallel-sub-chat .token-usage {
  flex-direction: column;
}
.token-usage {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 2rem;
  padding: 0.35rem 0.62rem;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.42);
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  user-select: none;
}

.token-usage strong {
  color: var(--text-secondary);
  font-weight: 800;
}

.token-usage:focus-visible {
  outline: none;
  border-color: rgba(184, 149, 106, 0.38);
  box-shadow: 0 0 0 2px var(--primary-ring);
}

.context-usage {
  display: inline-grid;
  place-items: center;
  width: 2rem;
  height: 2rem;
  border-radius: 999px;
  cursor: help;
  user-select: none;
}

.context-usage-ring {
  width: 0.9rem;
  height: 0.9rem;
  border-radius: 999px;
  background:
    radial-gradient(circle at center, var(--surface) 47%, transparent 49%),
    conic-gradient(var(--primary) var(--context-usage-percent, 0%), rgba(158, 142, 122, 0.24) 0);
  box-shadow: inset 0 0 0 1px rgba(158, 142, 122, 0.18);
}

.context-usage:focus-visible {
  outline: 2px solid var(--primary-ring);
  outline-offset: 2px;
}

.composer-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.reasoning-switcher {
  position: relative;
}

.parallel-sub-chat .reasoning-badge {
  padding: 0.35rem 0.3rem;
}
.reasoning-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.34rem;
  min-height: 2rem;
  padding: 0.35rem 0.6rem;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.55);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  box-shadow: none;
  transition:
    all 0.15s ease,
    background 0.15s ease,
    color 0.15s ease;
}

.reasoning-badge:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.24);
  background: rgba(255, 255, 255, 0.85);
  color: var(--primary-hover);
}

.reasoning-badge:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.reasoning-value {
  color: var(--text-faint);
  font-weight: 600;
}

.reasoning-chevron {
  display: block;
  flex-shrink: 0;
  width: 0.75rem;
  height: 0.75rem;
  color: var(--text-muted);
}

.reasoning-menu {
  position: fixed;
  z-index: 3000;
  min-width: 11.5rem;
  padding: 0.55rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.96);
  box-shadow: var(--shadow-raised);
  backdrop-filter: blur(16px);
  animation: menu-in 0.18s var(--ease-spring);
}

.reasoning-menu-item {
  grid-template-columns: 1fr auto;
  padding: 0.52rem 0.65rem;
}

@container chat-main (max-width: 45rem) {
  .token-usage,
  .reasoning-switcher {
    display: none;
  }
}

@container chat-main (max-width: 32.5rem) {
  .trust-switcher {
    display: none;
  }
}

.model-switcher {
  position: relative;
}

.model-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  max-width: 200px;
  min-height: 2rem;
  padding: 0.35rem 0.65rem;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.55);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
  box-shadow: none;
  transition:
    all 0.15s ease,
    background 0.15s ease,
    color 0.15s ease;
}

.model-badge:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.24);
  background: rgba(255, 255, 255, 0.85);
  color: var(--primary-hover);
}

.model-badge:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.model-chevron {
  display: block;
  flex-shrink: 0;
  width: 0.75rem;
  height: 0.75rem;
  color: var(--text-muted);
}

.model-menu {
  position: fixed;
  z-index: 3000;
  min-width: 220px;
  max-width: 320px;
  max-height: min(48vh, 26rem);
  padding: 0.35rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
  overflow-y: auto;
  overscroll-behavior: contain;
  animation: menu-in 0.18s var(--ease-spring);
}

.model-menu-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.1rem;
  width: 100%;
  padding: 0.45rem 0.55rem;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;
  box-shadow: none;
}

.model-menu-item:hover {
  background: var(--primary-light);
  color: var(--text);
  transform: none;
}

.model-menu-item.active {
  background: rgba(184, 149, 106, 0.16);
  color: var(--text);
}

.model-menu-label {
  font-size: 12.5px;
  font-weight: 600;
}

.model-menu-id {
  font-size: 11px;
  color: var(--text-muted);
}

.model-icon {
  display: block;
  flex-shrink: 0;
  width: 0.75rem;
  height: 0.75rem;
}

.model-name {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* line-height: 1; */
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--text-secondary);
}

.action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.25rem;
  height: 2.25rem;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: linear-gradient(145deg, #c9a97a 0%, #b8956a 55%, #a68458 100%);
  color: #fff;
  cursor: pointer;
  box-shadow:
    3px 3px 10px rgba(140, 115, 85, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.35);
  transition:
    transform var(--transition-fast),
    box-shadow var(--transition-normal),
    background var(--transition-normal);
}

.action-btn svg {
  width: 0.95rem;
  height: 0.95rem;
}

.action-btn:hover:not(:disabled) {
  transform: translateY(-2px) scale(1.05);
  box-shadow:
    5px 5px 16px rgba(140, 115, 85, 0.45),
    inset 0 1px 0 rgba(255, 255, 255, 0.4);
}

.action-btn:active:not(:disabled) {
  transform: scale(0.94);
  box-shadow: var(--shadow-inset-sm);
}

.action-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.stop-btn {
  background: linear-gradient(145deg, #d96a6a 0%, #c75b5b 55%, #b04a4a 100%);
  box-shadow:
    3px 3px 10px rgba(180, 70, 70, 0.35),
    inset 0 1px 0 rgba(255, 255, 255, 0.3);
}

.stop-btn:hover:not(:disabled) {
  background: linear-gradient(145deg, #d96a6a 0%, #c75b5b 55%, #b04a4a 100%);
}

@keyframes menu-in {
  from {
    opacity: 0;
    transform: translateY(6px) scale(0.96);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes slash-panel-in {
  from {
    opacity: 0;
    transform: translate(-50%, 6px);
  }
  to {
    opacity: 1;
    transform: translate(-50%, 0);
  }
}

@keyframes git-commit-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>

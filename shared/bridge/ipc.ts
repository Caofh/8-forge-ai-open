/**
 * 主进程 / 渲染进程共享的 IPC 契约。
 * 新增通道时只需在此补充类型，再在对应 handler 与 api 模块实现。
 */

import type { CodeReviewRule } from '../agents/code-review-rules'
import type { DataRecord, DataRecordDraft } from '../agents/data-records'
import type { CacheClearLogsResidual, CacheClearLogsResult, CacheClearLogsSummary } from '../agents/cache-clear'
import type { AgentScreenshotTask } from '../agents/types'
import type { ScreenshotTargetLanguageId } from '../agents/screenshot-languages'
import type {
  DataBackupInspection,
  DataBackupProgress,
  DataBackupResult,
  DataBackupScopeSummary,
  DataRestoreResult,
} from '../agents/data-backup'
import type {
  AgentArchivedSessionDetail,
  AgentArchivedSessionMeta,
  AgentArchivedSessionPage,
  AgentConfig,
  AgentChildSession,
  AgentSession,
  AgentSessionMeta,
  AgentTrustDepth,
  AgentWorkspace,
  GitTreeCommitDetail,
  GitTreeCommitFilesResult,
  GitTreeCommitLogResult,
  GitTreeCommitMetaResult,
  GitTreeCommitAnalysis,
  GitTreeCommitMark,
  GitTreeCommitPatchResult,
  GitTreeCommitSelectedFilePathResult,
  GitTreeCurrentBranchResult,
  GitTreeData,
  GitTreeLocalBranchesResult,
  GitTreeRemoteBranchesResult,
  GitTreeBranchUpstreamResult,
  GitTreeAllBranchUpstreamResult,
  GitTreeSetBranchUpstreamOptions,
  GitTreeSetBranchUpstreamResult,
  GitTreeProjectSummary,
  GitTreeSearchOptions,
  GitTreeSearchResponse,
  GitTreeCommitRefSearchOptions,
  GitTreeStashApplyOptions,
  GitTreeStashApplyResult,
  GitTreeStashCreateOptions,
  GitTreeStashCreateResult,
  GitTreeStashDetailResult,
  GitTreeStashDropOptions,
  GitTreeStashDropResult,
  GitTreeStashListResult,
  GitTreeWorkspaceCommitOptions,
  GitTreeWorkspaceCommitResult,
  GitTreeWorkspaceFileActionResult,
  GitTreeWorkspaceFilePatchResult,
  GitTreeWorkspaceHunkDiscardOptions,
  GitTreeWorkspaceStatusResult,
  ExternalModelConfigCandidate,
  ExternalModelConfigScanResult,
  FileChangeRecord,
  MessageAttachment,
  ParallelRequirementsData,
  ProjectCommonPrompt,
  ProjectPresetTask,
  ProjectPresetTaskDraft,
  ProjectPresetTaskRunResult,
  WorkspaceProject,
} from '../agents/types'
import type {
  DocumentChatApplyUpdate,
  DocumentChatModelOption,
  DocumentChatMessageRecord,
  DocumentChatProgressEvent,
  DocumentChatRequest,
  DocumentChatResult,
  DocumentDetail,
  DocumentEditMode,
  DocumentFeishuShare,
  DocumentInfo,
  DocumentLibraryChangePayload,
  DocumentMeta,
  DocumentOrigin,
  DocumentPublishResult,
  DocumentSessionReference,
  DocumentShare,
  DocumentSharingAccess,
  DocumentSpace,
  DocumentSpaceNode,
  DocumentStorageInfo,
  FeishuChannelStatus,
  FeishuConfigInitResult,
  FeishuDryRunResult,
  FeishuLoginStartResult,
  FeishuLoginStatus,
  FeishuPublishResult,
} from '../documents/types'
import type {
  MyMusicAddInput,
  MyMusicAddResult,
  MyMusicRecord,
  MyMusicUpdateInput,
  OfficialMusicResult,
} from '../music/types'
import type {
  RequirementAttachmentInput,
  RequirementCandidateDocumentGroup,
  RequirementCandidateSessionPage,
  RequirementCandidateSessionQuery,
  RequirementDraft,
  RequirementRecord,
} from '../requirements/types'
import type {
  LowCodeCodeAssistRequest,
  LowCodeCodeAssistResult,
  LowCodeDataSourceRequest,
  LowCodeDataSourceResult,
  LowCodeExportRequest,
  LowCodeExportResult,
  LowCodeGenerateProtocolRequest,
  LowCodeGenerateProtocolResult,
  LowCodePage,
  LowCodePageMeta,
  LowCodePreviewRequest,
  LowCodePreviewResult,
  LowCodeProtocol,
} from '../lowcode/types'
import type { SendMessagePayload } from '../agents/attachments'
import type { ModelLogDaySummary, ModelLogRound, ModelLogRoundPage } from '../agents/model-log'
import type { ModelUsagePeriod, ModelUsageStats } from '../agents/model-usage'
import type {
  SkillCreatePayload,
  SkillDetail,
  SkillImportResult,
  SkillMeta,
  SkillPackagePreview,
  SkillUpdatePayload,
} from '../agents/skill-types'
import type {
  SkillMarketEntry,
  SkillMarketMutationResult,
} from '../agents/skill-market'
import type {
  McpMarketEntry,
  McpMarketMutationResult,
} from '../agents/mcp-market'
import type {
  ProjectResourceCreatePayload,
  ProjectResourceDetail,
  ProjectResourceDownload,
  ProjectResourceMeta,
  ProjectResourceUpdatePayload,
} from '../agents/resource-types'
import type {
  McpCallToolPayload,
  McpImportOptions,
  McpImportResult,
  McpServerConfig,
  McpServerSummary,
  McpServerUpdatePayload,
} from '../agents/mcp-types'
import type {
  WorkflowDefinition,
  WorkflowMeta,
  WorkflowNodeTemplate,
  WorkflowRun,
  WorkflowRunProgress,
  WorkflowLibraryChange,
} from '../workflow/types'
import type {
  WorkflowSharePublishResult,
  WorkflowShareReceiveResult,
  WorkflowShareRecord,
} from '../workflow/share'
import type { RuntimeEvent } from '../runtime/events'
import type {
  TerminalCreateOptions,
  TerminalExitEvent,
  TerminalOutputEvent,
  TerminalSessionInfo,
} from '../terminal/types'
import type {
  ScheduledTask,
  ScheduledTaskAgentPromptCompletedPayload,
  ScheduledTaskDraft,
  ScheduledTaskRunLog,
  ScheduledTasksChangedPayload,
} from '../scheduled-tasks/types'

export interface AgentApprovalRequestPayload {
  id: string
  threadId: string
  turnId: string
  toolName: string
  toolInput: string
}

export interface AgentGenerateGitCommitOptions {
  prefix?: 'feat' | 'fix' | 'refactor' | 'style' | 'docs' | 'test' | 'chore' | 'auto'
  language?: 'zh-CN' | 'en' | 'auto'
}

export interface AgentGitBranchesResult {
  current: string
  branches: string[]
  localBranches?: string[]
  /** 当前源分支的真实基线分支（派生来源）。基于 git 祖先关系推断；无法推断时为空串。 */
  baseline?: string
}

export interface AgentCodeReviewCommit {
  hash: string
  shortHash: string
  subject: string
  author?: string
  date?: string
}

export interface AgentCodeReviewChange {
  path: string
  status: string
  additions?: number
  deletions?: number
  /** 合并源分支和目标分支时，该文件是否产生冲突 */
  conflict?: boolean
  /** 当前文件相对目标分支的 unified diff；二进制文件不返回内容 */
  patch?: string
  /** Git 无法按文本展示的二进制变更 */
  binary?: boolean
}

export type AgentCodeReviewScopeLevel = 'safe' | 'confirm' | 'blocked'
export type AgentCodeReviewBranchRelation = 'ancestor' | 'diverged' | 'source-behind' | 'unrelated'

/** 在生成完整 Diff 前返回的轻量级 CR 规模检查结果。 */
export interface AgentCodeReviewScope {
  sourceBranch: string
  targetBranch: string
  sourceOid: string
  targetOid: string
  mergeBaseOid: string
  relation: AgentCodeReviewBranchRelation
  commitCount: number
  changedFiles: number
  additions: number
  deletions: number
  diffBytes: number
  maxFileDiffBytes: number
  conflictFiles: number
  binaryFiles: number
  level: AgentCodeReviewScopeLevel
  allowed: boolean
  requiresConfirmation: boolean
  reasonCodes: string[]
}

export interface AgentCodeReviewPreview {
  sourceBranch: string
  targetBranch: string
  commits: AgentCodeReviewCommit[]
  changes: AgentCodeReviewChange[]
  scope: AgentCodeReviewScope
  /** 主进程中短期缓存本次预览，运行 CR 时复用，避免完整 Diff 被生成两次。 */
  preparationId: string
  /** 源分支相对目标分支的完整 unified diff，供 AI 审查使用 */
  diff: string
}

export interface AgentCodeReviewFileDiff {
  path: string
  patch: string
  binary: boolean
}

export interface AgentCodeReviewResult extends AgentCodeReviewPreview {
  reviewMarkdown: string
}

export interface AgentCodeReviewOptions {
  sourceBranch: string
  targetBranch: string
  rules: string
  preparationId: string
  /** 用户已确认继续执行处于警告档位的较大审查。 */
  scopeConfirmed?: boolean
  /** UI locale used for review progress and generated context */
  locale?: 'zh-CN' | 'en'
  /** 标识本次 CR，进度事件据此与弹窗实例匹配 */
  runId?: string
}

export interface AgentCodeReviewCancelOptions {
  runId: string
}

export type AgentCodeReviewProgressKind =
  | 'status'
  | 'tool_started'
  | 'tool_finished'
  | 'reasoning_delta'
  | 'text_delta'

export interface AgentCodeReviewProgressEvent {
  runId: string
  projectId: string
  kind: AgentCodeReviewProgressKind
  timestamp: string
  message?: string
  toolName?: string
  delta?: string
}

export interface AgentGitBranchCleanResult {
  branch: string
  clean: boolean
}

export interface AgentGitBranchSwitchResult {
  branch: string
}

export interface AgentGitBranchRenameResult {
  branch: string
  oldBranch: string
}

export interface AgentGitBranchDeleteOptions {
  branch: string
  force?: boolean
  deleteRemote?: boolean
  /** 仅删除远端分支，不删除同名本地分支 */
  remoteOnly?: boolean
  remote?: string
}

export interface AgentGitBranchDeleteResult {
  branch: string
  deleted: boolean
  remoteDeleted: boolean
}

export interface AgentCommitGitChangesOptions {
  message: string
  shouldPush: boolean
  branch?: string
  bypassHooks?: boolean
}

export interface AgentCommitGitChangesResult {
  commit: string
  pushed: boolean
  branch: string
}

export interface AgentGitPullOptions {
  remote: string
  remoteBranch: string
  localBranch: string
}

export interface AgentGitPullResult {
  remote: string
  remoteBranch: string
  localBranch: string
  message: string
  summary: GitTreeProjectSummary
}

export interface AgentGitPushBranchTarget {
  localBranch: string
  remoteBranch?: string
}

export interface AgentGitPushOptions {
  remote: string
  branches: AgentGitPushBranchTarget[]
}

export interface AgentGitPushResult {
  remote: string
  branches: string[]
  message: string
  summary: GitTreeProjectSummary
}

/** 「添加项目 → 从 URL 克隆」的入参 */
export interface AgentCloneProjectOptions {
  /** 远程仓库地址（https / ssh / scp 形态均支持） */
  url: string
  /** 克隆目标目录（父目录）；最终路径为该目录下与仓库同名的子目录 */
  targetDir: string
  /**
   * 克隆的最终目录完整路径（含最后一级项目文件夹名）。
   * 用户重新指定过目标项目文件夹时传入：提供时直接作为克隆落点，
   * 不再用 targetDir 拼仓库名，因此文件夹名可以与仓库名不同。
   */
  targetPath?: string
  /** 项目名称；为空时取仓库名 */
  name?: string
  /** 克隆完成后归属的项目分组；为空表示未分组 */
  groupId?: string | null
}

export interface AgentCloneProjectResult {
  /** 克隆并登记到工作区后的项目 */
  project: import('../agents/types').WorkspaceProject
  /** 实际克隆到的仓库目录 */
  path: string
  /** 克隆后的当前分支，取不到时为空串 */
  branch: string
}

export interface AgentGitMergeOptions {
  /** 要合并的来源 ref：可以是分支名，也可以是提交 hash */
  sourceRef?: string
  /** @deprecated use sourceRef */
  sourceBranch?: string
}

export interface AgentGitMergeResult {
  sourceBranch: string
  sourceRef: string
  targetBranch: string
  message: string
  summary: GitTreeProjectSummary
}

export interface AgentTranslateTextResult {
  text: string
  provider: 'baidu' | 'ai'
}

/**
 * 全局快捷键「截图」触发后，主进程推给截图结果面板的载荷。
 *
 * ── 为什么是「已经是选区」的图，而不是整屏 ──────────────────────────────
 * 框选由系统 `screencapture -i` 完成（方案 B），因此这里的图**就是用户框出来的那一块**，
 * 渲染层不再需要「整屏图 + CSS 坐标 → 图像像素」那套换算，也不再需要缩放比。
 * 之前那种「整屏 14MB base64 先进渲染层、再裁掉 99%」的做法，是把一件系统已经能做好的事
 * 搬到进程间搬了两遍。
 *
 * `runId` 的作用：连按两次 ⌘⇧S 时，两次截图的「请求」与「任务结果」必须能配对，
 * 否则第一次的结果会落进第二个面板里。
 */
export interface ScreenshotRequestPayload {
  /**
   * 这次面板处理的是哪种来源。
   *
   * - `screenshot`（缺省）：用户框选出来的一块图像，`dataUrl` 有值；
   * - `selection`：别处选中的一段文字（⌥F 划词翻译），`text` 有值、`dataUrl` 为空串。
   *
   * 两者共用同一张卡片窗口（形态、目标语言、复制、打字机完全一致），
   * 差别只在「发给模型的是图还是文字」。缺省值刻意是 `screenshot`：
   * 旧载荷里没有这个字段，按缺省解释即可保持向后兼容。
   */
  source?: 'screenshot' | 'selection'
  /** 用户框选出来的那块图像（PNG dataURL），渲染层只做「压体积 + 发给模型」。 */
  dataUrl: string
  width: number
  height: number
  /**
   * 划词翻译选中的原文（`source === 'selection'` 时有值）。
   *
   * 为空串表示「按了快捷键但当时没有选中文字」：面板仍会打开（否则用户不知道
   * 快捷键有没有生效），但不会自动跑任务，而是提示先选中文字。
   */
  text?: string
  /**
   * 划词取词失败的原因，仅在 `source === 'selection'` 且 `text` 为空时有意义。
   *
   * 面板据此给出不同的引导：没授权辅助功能要去系统设置里勾选，没选中文字则是
   * 「先选中再按一次」，⌥ 一直按着则是「松开再按一次」。把原因带过来而不是让渲染层猜，
   * 是因为这几种成因对用户来说该做的事完全不同。
   */
  selectionFailure?: 'no-selection' | 'no-permission' | 'key-held' | 'failed'
  /** 本次截图的唯一标识，任务结果据此配对。 */
  runId: string
  /**
   * 面板拿到图之后**自动执行**的任务；null 表示等用户点按钮。
   *
   * 默认 `'translate'`：这个功能的入口是「看到一段看不懂的文字，想立刻知道意思」，
   * 所以框完就该出译文（与 Bob 一致）。策略放在载荷里而不是写死在渲染层，
   * 是为了让「自动跑什么」只有一个定义处。
   */
  autoRun: AgentScreenshotTask | null
}

/**
 * 截图面板「提取文字 / AI翻译」的结果载荷。
 *
 * `task` 与 `provider` 一并回传，是因为同一张截图可以先后跑两种任务：
 * 渲染层要靠 `task` 判断该把结果落进哪个面板，靠 `provider` 显示
 * 「AI 大模型 / 百度翻译」的来源标注。
 *
 * `runId` 回传本次截图标识：连按两次 ⌘⇧S 时，第一次的任务可能还在跑，
 * 第二次的面板已经开了——带上 runId 才能让晚到的结果落回它该在的那一次，
 * 而不是覆盖住新面板里的译文。
 */
export interface ScreenshotTaskResultPayload {
  task: AgentScreenshotTask
  text: string
  provider: 'ai' | 'baidu'
  runId?: string
}

/**
 * 截图任务的**流式增量**（结果区打字机效果的数据源）。
 *
 * 与结果载荷分开一条通道，而不是把「累计全文」塞进同一个事件：
 *  - 增量语义下渲染层只做 `text += delta`，不必每来一小段就重传整篇（长译文下
 *    整篇重传的开销随长度平方增长）；
 *  - 失败时半截内容留在结果区也无所谓 —— 最终的权威文本仍由
 *    `screenshot:task-result` 一次性覆盖，这条通道只负责「先看起来在动」。
 *
 * `runId` 与结果载荷同一套口径：连按两次 ⌘⇧S 时，旧流的增量必须能被渲染层丢弃，
 * 否则会出现「新面板里滚动着上一张图的译文」。
 */
export interface ScreenshotTaskProgressPayload {
  task: AgentScreenshotTask
  /** 本次增量文本（不是累计全文）。 */
  delta: string
  runId?: string
}

/**
 * 「问AI」正在跑工具时的活动提示（2026-10-23）。
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────
 * 工具集扩到与主 Agent 完全一致之后，一次提问可能包含多轮工具（读文件 → 改 → 跑测试），
 * 十几秒里一个字都不吐。此前面板只有「正在查询…」一句，用在那时是错的（它并没有在查），
 * 而且从第一秒到第十秒完全一样 —— 用户看不出它是在干活还是卡死了。
 *
 * 只报「现在在做什么」，不报结果：卡片只有 420px，工具输出应该进模型上下文而不是
 * 糊在用户脸上（真正要看过程该去主界面）。
 */
export interface ScreenshotTaskActivityPayload {
  task: AgentScreenshotTask
  /** 正在执行的工具名（例如 read_file / run_command），空串表示这一轮结束了。 */
  tool: string
  runId?: string
}

/**
 * 主进程推给**截图编辑器**窗口的本次编辑请求。
 *
 * 与 `ScreenshotRequestPayload` 分开的理由：那个载荷是「给模型看的材料」（含自动任务、
 * 划词原文、语言等一整套语义），而编辑器只关心「一张要画的图」。混用会让编辑器拿到一堆
 * 与自己无关的字段，也让面板的载荷为了编辑器多背几个可选项。
 */
export interface ScreenshotEditorRequestPayload {
  /** 要编辑的图像（PNG dataURL）。 */
  dataUrl: string
  /** 图像像素尺寸（dataURL 的真实像素，不是逻辑尺寸）。 */
  width: number
  height: number
}

/**
 * 要「固定到屏幕」的那张图。
 *
 * 固定窗口（pin window）是一扇独立的置顶小窗：它拿到的就是编辑器画布合成后的结果，
 * 因此这里只需要图本身与它的像素尺寸 —— 尺寸决定窗口大小（1 图像像素 = 1 逻辑像素
 * 会让 Retina 下的小图变成巨幅，因此渲染层会按显示器 scaleFactor 换算，见 editor.ts）。
 */
export interface ScreenshotPinRequestPayload {
  dataUrl: string
  width: number
  height: number
  /** 临时页面文案的语言（见 editor.ts 的 TEMP_PAGE_TEXTS），缺省简体中文。 */
  locale?: 'zh-CN' | 'en'
  /**
   * 钉住之后是否**关掉编辑器**（需求：「点击 固定到屏幕 之后，把当前 编辑截图 的弹窗关闭」）。
   *
   * 由主进程在同一次调用里完成，而不是让渲染层「先 pin、等返回、再 closeEditor」：
   * 后者要跨两跳 IPC，中途那扇固定窗已经可见、编辑器却还在 —— 用户会看到两张图同时
   * 停在屏幕上一瞬。放在主进程里则「钉住 → 关编辑器」是一次原子操作。
   */
  closeEditor?: boolean
}

/**
 * 固定窗上的「拖角缩放」。
 *
 * 传的是**屏幕坐标**（`screenX` / `screenY`），不是页面内的相对位移：
 * 拖动过程中窗口本身在移动，页面坐标的基准一直在变，用相对位移会越拖越偏；
 * 屏幕坐标与窗口位置无关，主进程可以直接拿它算新的窗口矩形。
 *
 * `x` / `y` / `width` / `height` 是**拖动开始那一刻**的窗口矩形（逻辑像素）。
 * 让页面带上起始矩形而不是由主进程记状态：主进程为每扇窗存一份「拖动起点」就要处理
 * 「拖动中窗口被关掉 / 用户又拖另一个角」这些收尾，而页面天然知道自己的起点。
 */
export interface ScreenshotPinResizePayload {
  corner: 'nw' | 'ne' | 'sw' | 'se'
  /** 拖动开始时的窗口矩形（逻辑像素，与 BrowserWindow.getBounds 同坐标系）。 */
  x: number
  y: number
  width: number
  height: number
  /** 当前指针所在的屏幕坐标（逻辑像素）。 */
  screenX: number
  screenY: number
}

/**
 * 选择层（悬停预选 + 单击即截）回报的选区。
 *
 * 由 `electron/screenshot/picker.ts` 的页面发出，主进程据此在帧图上裁切。
 */
export interface ScreenshotPickerConfirmPayload {
  /** 选区所在的显示器 id（多屏时决定裁哪张帧图）。 */
  displayId: number
  /**
   * 选区（逻辑像素，**相对该显示器左上角**）。
   *
   * 为什么是相对坐标而不是全局坐标：裁帧图时用的是「图像内的像素偏移」，
   * 两者只差一个显示器原点的平移。页面报自己看得见的相对坐标、主进程在裁切时补平移，
   * 避免两边各算一次全局坐标而错位。
   */
  rect: { x: number; y: number; width: number; height: number }
}

/**
 * 「沉淀技术文档」模型产出：标题与正文都由模型生成。
 * 渲染层拿到后写入「文档」模块（新建一篇文档），因此这里只描述草稿本身。
 */
export interface AgentTechnicalDocDraft {
  title: string
  content: string
}

/**
 * 一次「追问建议」推断的入参。
 *
 * 只传「这一轮到底发生了什么」的最小信息，不传整段会话：追问要贴着**刚才那条回答**
 * 给出下一步，上下文越干净越不容易跑成「换个说法重答一遍」。
 */
export interface AgentFollowUpSuggestRequest {
  /** 会话 id（主会话 / 侧栏子会话 / 多需求隔离子会话都可以） */
  sessionId: string
  /** 本轮用户提问的原文（多轮时取最近一条用户消息） */
  question: string
  /** 本轮助手回答的正文 */
  answer: string
  /** 界面语言：建议文案要跟着界面走，中文用户不该看到英文按钮 */
  locale?: 'zh-CN' | 'en'
  /**
   * 侧栏子会话归属：子会话在磁盘上是独立行，落盘时需要回填到主会话的那条子会话上。
   * 不传就是主会话。
   */
  childSessionId?: string
  /**
   * 多需求隔离串行：子会话存在项目的 parallel-requirements.json 里，不在会话表里，
   * 需要项目 id 才能定位并回写。
   */
  parallelRequirement?: { projectId: string; requirementId: string }
}

/** 追问建议推断结果。`suggestions` 为空数组表示「模型认为没有值得建议的下一步」，不是失败。 */
export interface AgentFollowUpSuggestResult {
  suggestions: string[]
}

export interface AgentLocateBrowserDomPayload {
  projectRoot: string
  pageUrl: string
  pageTitle?: string
  tag?: string
  selector?: string
  text?: string
  outerHTML?: string
  ancestorPath?: Array<{
    tag?: string
    selector?: string
    text?: string
    outerHTML?: string
  }>
  componentName?: string
  sourceFile?: string
  sourceLine?: number
  frameworkHints?: string[]
  attributes?: Record<string, string>
}

export interface AgentLocateBrowserDomResult {
  filePath: string
  line: number
  confidence: number
  reason?: string
}

export interface AgentGenerateBranchNameOptions {
  title: string
  existingBranches?: string[]
}

export interface AppUpdateInfo {
  version: string
  description?: string
  size?: number
  sizeInter?: number
  name?: string
  nameInter?: string
  downloadUrl?: string
  downloadUrlInter?: string
  downloadUrlQiniu?: string
  downloadUrlInterQiniu?: string
  platform?: string
  arch?: string
}

export interface AppUpdateCheckResult {
  currentVersion: string
  latestVersion: string
  hasUpdate: boolean
  info: AppUpdateInfo | null
}

/**
 * 平台能力快照（主进程 `getPlatformCapabilities()` 的渲染层镜像）。
 *
 * 渲染层用它决定「显示 / 隐藏」而非「可用 / 不可用」：
 * 当前平台没实现的能力，入口直接不出现，避免用户点了没反应。
 */
export interface AppPlatformCapabilities {
  platform: string
  isMac: boolean
  isWindows: boolean
  /** 截图 / 滚动截屏 */
  screenshot: boolean
  /** 划词翻译 */
  selectionTranslate: boolean
  /** 在外部终端执行命令 */
  externalTerminal: boolean
  /** SourceTree 命令行（stree） */
  sourceTreeCli: boolean
  /** 本机已安装软件扫描 */
  localAppScan: boolean
  /** 本机开发环境扫描（brew / nvm / nrm …） */
  localEnvScan: boolean
  /** 应用内自更新 */
  autoUpdate: boolean
  /** 环境依赖一键安装 */
  envAutoInstall: boolean
  /** 「打开系统通知设置」深链 */
  notificationSettingsDeeplink: boolean
  /** 当前平台外部终端的展示名 */
  externalTerminalLabel: string
}

export interface AppUpdateInstallProgress {
  message: string
  percent?: number
  raw?: string
}

/**
 * 主进程即将重启应用（`bridge:restart-app`、数据导入完成后的自动重启等）。
 *
 * 事件可能在「重启由主进程自己发起」时到达（导入完成自动重启），此时渲染层没有 await
 * 任何接口，只能靠这个事件把界面切到「正在重启」状态，避免用户以为应用闪退。
 */
export interface AppRestartingPayload {
  /** 触发来源，界面据此选择文案（例如 'update' → 更新安装完成后重启） */
  reason: 'restart' | 'update' | 'restore'
}

export type AppSystemNotificationTarget = 'agent' | 'update'

export interface AppSystemNotificationPayload {
  title: string
  body: string
  target: AppSystemNotificationTarget
  onlyWhenUnfocused?: boolean
}

export interface AppSystemNotificationClickPayload {
  target: AppSystemNotificationTarget
}

/**
 * 首次注册用系统通知的入参。
 * macOS 只有在本 App 投递过至少一条通知后，才会把它注册进系统通知中心，
 * 因此新电脑（通知设置里还没有本 App 记录）需要先推送一次，才能出现 8-forge-ai。
 */
export interface AppSystemNotificationPrimePayload {
  title: string
  body: string
}

export interface AppSystemNotificationPrimeResult {
  /** 是否投递了一次注册用系统通知（false = 系统已注册过或当前平台不支持） */
  primed: boolean
  /** 注册用通知是否成功展示 */
  shown: boolean
}

export type AppSystemNotificationPermissionStatus = 'default' | 'granted' | 'denied' | 'unsupported'

export interface AppSystemNotificationPermissionResult {
  status: AppSystemNotificationPermissionStatus
  bundleId?: string
  source: 'macos-ncprefs' | 'web' | 'unsupported-platform' | 'unknown'
  reason?: string
  auth?: number
  flags?: number
}

export interface AppSystemNotificationSettingsOpenResult {
  opened: boolean
  bundleId?: string
  url?: string
  reason?: string
}

export interface AppWindowFullScreenChangePayload {
  isFullScreen: boolean
}

export interface AppBrowserOpenNewTabPayload {
  url: string
  frameName?: string
}

/** CLI 历史记录查看器（claudecode-history-viewer）启动结果。 */
export interface AppOpenCliHistoryViewerResult {
  ok: boolean
  /** 查看器地址，ok 为 true 时返回。 */
  url?: string
  /** 实际使用的端口。 */
  port?: number
  /** true 表示复用了已在运行的查看器进程。 */
  alreadyRunning?: boolean
  error?: string
}

export interface AppResolvedSelectionFile {
  filePath: string
  line?: number
}

/** Slash 命令文件选择器：列出工作区某个目录的条目。 */
export interface AppWorkspaceDirectoryEntry {
  name: string
  isDirectory: boolean
  absolutePath: string
}

export interface AppWorkspaceDirectoryResult {
  rootPath: string
  path: string
  relativePath: string
  items: AppWorkspaceDirectoryEntry[]
}

/** 代码编辑器读取工作区文本文件的结果。 */
export interface AppWorkspaceFileTextResult {
  ok: boolean
  error?: string
  content: string
  relativePath: string
  size: number
}

/** 代码编辑器写回工作区文本文件的结果。 */
export interface AppWorkspaceFileWriteResult {
  ok: boolean
  error?: string
  relativePath: string
}

export interface AgentWebviewControlRequestPayload {
  id: string
  action: string
  args: Record<string, unknown>
}

export interface AgentWebviewDomContextPayload {
  url: string
  title: string
  tag: string
  selector: string
  text: string
  outerHTML: string
  rect: { x: number; y: number; width: number; height: number }
  x?: number
  y?: number
  timestamp?: string
}

export interface AgentWebviewControlResponsePayload {
  id: string
  ok: boolean
  result?: unknown
  error?: string
}

export interface AgentTerminalControlRequestPayload {
  id: string
  action: string
  args: Record<string, unknown>
}

export interface AgentTerminalControlResponsePayload {
  id: string
  ok: boolean
  result?: unknown
  error?: string
}

export interface AgentSidebarControlRequestPayload {
  id: string
  action: string
  args: Record<string, unknown>
}

export interface AgentSidebarControlResponsePayload {
  id: string
  ok: boolean
  result?: unknown
  error?: string
}

export interface AppWindowMeta {
  windowNumber: number
  /** 当前是否为临时实例（从主实例“打开新窗口”新起的独立进程） */
  isTempInstance: boolean
}

export interface AppOpenTempInstanceResult {
  ok: boolean
  tempDir?: string
  pid?: number
  error?: string
}

/**
 * 本机已安装的开发环境扫描结果（「环境-软件 → 本机已安装」面板）。
 *
 * 与下面 EnvDependencyKey 那套「项目启动必需依赖校验」是两件事：
 *   - EnvDependencyKey 只关心 node / nvm / python3 是否满足启动门槛，结果会影响启动拦截；
 *   - 这里的字段纯粹用于**展示**本机装了什么（版本、路径、别名、镜像源、包列表），
 *     不参与任何判定，因此尽量把原始信息原样带回，界面只负责排版。
 */
export interface LocalToolInfo {
  /** 稳定标识，与可执行文件名一致（node / npm / brew…） */
  key: string
  /** 展示名称，如 Node.js */
  name: string
  /** 版本号原文（如 v22.18.0 / Homebrew 7.0.6），取不到为 null */
  version: string | null
  /** 是否已安装（有版本或能在 PATH 中找到可执行文件即为已安装） */
  installed: boolean
  /** 可执行文件绝对路径，未找到为 null */
  path: string | null
}

/** nvm 管理的单个 Node 版本。 */
export interface LocalNodeVersionInfo {
  /** 目录名即版本号，如 v22.18.0 */
  version: string
  /** 该版本的安装目录 */
  path: string
  /** 是否 `nvm current` 指向的版本 */
  current: boolean
  /** 是否 default 别名指向的版本 */
  isDefault: boolean
}

export interface LocalNvmInfo {
  installed: boolean
  version: string | null
  /** nvm 根目录（$NVM_DIR 或 ~/.nvm） */
  dir: string
  /** `nvm current` 输出，如 v22.18.0 */
  current: string | null
  /** default 别名原文，如 22.18.0 */
  defaultAlias: string | null
  versions: LocalNodeVersionInfo[]
}

export interface LocalNrmRegistryInfo {
  name: string
  url: string
  /** 是否当前正在使用的镜像源（`nrm ls` 里的 * 标记） */
  isCurrent: boolean
}

export interface LocalNrmInfo {
  installed: boolean
  version: string | null
  /** 当前镜像源名称 */
  current: string | null
  registries: LocalNrmRegistryInfo[]
}

export interface LocalBrewPackageInfo {
  name: string
  version: string
  kind: 'formula' | 'cask'
}

export interface LocalBrewInfo {
  installed: boolean
  /** `brew --version` 首行原文 */
  version: string | null
  /** brew 安装前缀，如 /opt/homebrew */
  prefix: string | null
  formulae: LocalBrewPackageInfo[]
  casks: LocalBrewPackageInfo[]
}

/** Node 全局安装的包（npm / pnpm）。 */
export interface LocalNodePackageInfo {
  name: string
  version: string
  /** 包管理器来源：npm / pnpm */
  manager: string
}

export interface LocalEnvironmentScanResult {
  /** 扫描动作本身是否全部成功（个别分区失败不影响整体，见 errors） */
  ok: boolean
  scannedAt: number
  tools: LocalToolInfo[]
  nvm: LocalNvmInfo
  nrm: LocalNrmInfo
  brew: LocalBrewInfo
  nodePackages: LocalNodePackageInfo[]
  /** 分区级失败原因（如某个命令超时），界面据此给出提示 */
  errors: string[]
}

/** 本机已安装的 macOS 应用（.app）。 */
export interface LocalInstalledAppInfo {
  name: string
  /** .app 绝对路径 */
  path: string
  bundleId: string | null
  version: string | null
  /** 所在目录（/Applications、~/Applications…） */
  location: string
  /** 应用图标（PNG dataURL），取不到为 null，界面回退到首字母头像 */
  iconDataUrl: string | null
}

export interface LocalInstalledAppsResult {
  ok: boolean
  scannedAt: number
  apps: LocalInstalledAppInfo[]
  errors: string[]
}

/** 项目启动所依赖的本地环境工具 key */
export type EnvDependencyKey = 'node' | 'nvm' | 'python3'

/** 单个环境依赖的校验结果 */
export interface EnvDependencyItem {
  key: EnvDependencyKey
  /** 展示名称，如 Node.js / NVM / Python3 */
  name: string
  /** 所需版本或说明，如 v22+ / 已安装 */
  required: string
  /** 是否已安装并满足要求 */
  installed: boolean
  /** 检测到的版本，未安装为 null */
  version: string | null
  /** 安装脚本 URL（未安装时提供，用于一键安装） */
  installScriptUrl?: string
}

/** 环境依赖整体校验结果 */
export interface EnvDependencyCheckResult {
  /** 是否全部满足 */
  ok: boolean
  /** 全部依赖项（含已满足与缺失） */
  items: EnvDependencyItem[]
  /** 缺失（未安装或版本不满足）的依赖项 */
  missing: EnvDependencyItem[]
  /** 本次结果是否直接复用 1 天内的检测缓存（未实际执行检测命令） */
  fromCache?: boolean
}

/** 环境依赖检测的实时进度：启动蒙层据此展示「正在进行环境校验：xxx 环境校验中…」。 */
export interface EnvDependencyCheckProgress {
  /** 当前阶段文案，如「正在进行环境校验：Node.js 环境校验中…」 */
  text: string
  /** 当前阶段进度百分比（0-100） */
  percent: number
  /** 当前进度对应的依赖 key；整体性进度（开始/结束）时不带该字段 */
  key?: EnvDependencyKey
  /** 该依赖项本次校验是否已完成 */
  done?: boolean
}

export interface BridgeInvokeMap {
  'bridge:ping': {
    args: [message: string]
    return: { echo: string; time: string }
  }
  /**
   * 拉起系统交互式截图（macOS `screencapture -i -x`）并打开结果面板。
   *
   * 框选由系统完成，因此返回的就是**用户框出来的那块图**；用户按 Esc 取消时返回 null
   * （不抛错），调用方据此静默结束。
   *
   * ⚠️ 实现上有一个硬约束：**不能给 screencapture 设超时去强杀它**。
   * 被 SIGKILL 掉的交互会话会污染后续调用（实测：连续强杀后，紧接着的几次调用会
   * 「退出码 0 且不产生文件」，看起来像是「-i 不可用」）。详见 service.ts 里的说明。
   */
  'screenshot:capture': {
    args: []
    return: ScreenshotRequestPayload | null
  }
  /**
   * 滚动截屏（长截图）：框一块区域 → 边滚边抓帧 → 拼成一张长图 → 进剪贴板 + 打开编辑器。
   *
   * 与 `screenshot:capture` 并列（而不是带参数复用）：产物和窗口都不同（结果是长图 + 编辑器，
   * 不是译文小卡片），且它跑的时间从几秒到几十秒，不适合塞进同一条链路。
   * 共用的部分仍然共用：屏幕录制权限、程序坞借用、选择层（见 electron/screenshot/scroll.ts）。
   *
   * 返回 `true` = 已产出长图；`false` = 用户取消 / 与其它截图链路互斥 / 失败。
   */
  'screenshot:scroll-capture': {
    args: []
    return: boolean
  }
  /**
   * 滚动截屏工具栏上的动作（完成 / 取消 / 放大 / 滚轮转发）。
   *
   * 由 `electron/screenshot/scroll.ts` 拼出来的临时工具栏页面发起，handler 会校验
   * 发送方是不是当前那次滚动截屏的工具栏窗口 —— 别处调用无效（与 picker 的确认通道同理）。
   */
  'screenshot:scroll-action': {
    args: [
      payload: {
        action: 'finish' | 'cancel' | 'zoom' | 'forward-wheel'
        zoom?: boolean
        /** `forward-wheel` 专用：页面上这一下滚动的像素量（正 = 向下）。 */
        deltaY?: number
      },
    ]
    return: void
  }
  /**
   * 划词翻译：读取当前选中的文字并打开同一个结果面板。
   *
   * 与 `screenshot:capture` 并列（而不是带参数复用同一条）：两条链路的取词方式完全
   * 不同（系统框选 vs 辅助功能 / 剪贴板），落点却是同一个面板。
   */
  'screenshot:selection': {
    args: []
    return: ScreenshotRequestPayload | null
  }
  /** 关闭当前截图面板（面板窗口自身调用）。 */
  'screenshot:close': {
    args: []
    return: void
  }
  /**
   * 对截取的图像执行「提取文字」/「AI翻译」，或把用户的一句话交给模型（`ask`）；
   * runId 用于把结果配回对应的那次截图。
   *
   * `targetLanguage` 只在 `task === 'translate'` 时有意义（渲染层面板上的语言下拉框），
   * 主进程负责把 id 归一化成提示词里的语言名（见 shared/agents/screenshot-languages.ts）。
   * 缺省 / 非法值一律按默认语言（简体中文）翻译。
   */
  'screenshot:run-task': {
    args: [payload: {
      task: AgentScreenshotTask
      dataUrl: string
      /**
       * 含义随 `task` 变：
       *   - `ocr` / `translate`：划词翻译的原文。有值时主进程按**纯文本**任务处理、
       *     忽略 `dataUrl`。与图片链路互斥 —— 一次请求要么有图、要么有字；
       *   - `ask`：**用户写的问题**。此时 `dataUrl` 是可选上下文（可以是本次截图、
       *     也可以是用户粘贴的图，都可以为空），字与图**同时**生效。
       */
      text?: string
      runId?: string
      targetLanguage?: ScreenshotTargetLanguageId
      /**
       * 额外的图片（`ask` 专用，2026-10-23 起支持多图）。
       *
       * `dataUrl` 仍然是「主图」，这里放第二张起的那些：问AI 页可以连贴好几张，
       * 不设张数上限（体积由渲染层逐张压缩兜住）。ocr / translate 忽略这个字段。
       */
      extraImages?: string[]
    }]
    return: ScreenshotTaskResultPayload
  }
  /**
   * 中止正在跑的那一次任务（目前只有「问AI」用：卡片上的停止按钮）。
   *
   * `runId` 必传：面板可能被复用成新的一次截图，而旧任务还在跑 —— 不带 runId 的
   * 停止有可能掐掉用户**刚发出**的那一问，那比按钮没反应更糟。
   *
   * 中止要穿透到工具层（`run_command` 会 kill 整个进程组），因此主进程按
   * `<runId>\0<task>` 维护 controller，见 bridge/handlers/screenshot.ts。
   *
   * 返回「有没有找到这条任务」，仅供调用方做诊断：渲染层**不**用它判断是否显示
   * 「已停止」—— 那个判断必须来自请求真的以 `agent.errors.aborted` 结束（见
   * ScreenshotOverlay.vue 的 stopAsk 说明）。
   */
  'screenshot:abort-task': {
    args: [payload: { task: AgentScreenshotTask; runId?: string }]
    return: boolean
  }
  /**
   * 截图画布把卡片内容高度回报给主进程，主进程据此调整面板窗口高度。
   *
   * 译文长度不可预知（一行 vs 二十行），固定高度要么空一大块、要么截断结果。
   * 高度上限（PANEL_MAX_HEIGHT）在 window.ts 里，超出部分由卡片内部滚动。
   */
  'screenshot:resize-panel': {
    args: [contentHeight: number]
    return: void
  }
  /** 打开「屏幕录制」权限设置页（截图被系统拦截时的引导出口）。 */
  'screenshot:open-screen-permission': {
    args: []
    return: void
  }
  /** 打开「辅助功能」权限设置页（划词翻译读不到选中文字时的引导出口）。 */
  'screenshot:open-selection-permission': {
    args: []
    return: void
  }
  /**
   * 打开**截图编辑器**（面板上的「编辑截图」按钮）。
   *
   * 与截图面板是两扇不同的窗口：面板是 420px 的小卡片（只够放译文），编辑器要铺满
   * 一大块画布、还要一条工具条，塞不进同一个窗口。因此这里只负责「按需建窗 + 把图推过去」，
   * 编辑器的窗口形态与位置由 electron/screenshot/editor.ts 决定。
   *
   * `dataUrl` 为空时用主进程缓存的本次截图（面板刚拿到图、用户立刻点编辑的常态）。
   * 返回 false 表示当前没有可编辑的图（面板还没收到截图）。
   */
  'screenshot:open-editor': {
    args: [payload?: { dataUrl?: string }]
    return: boolean
  }
  /** 关闭截图编辑器（叉号）；`copy` 为真时先把合成结果写进系统剪贴板再关（对号）。 */
  'screenshot:close-editor': {
    args: [payload?: { copy?: boolean; dataUrl?: string }]
    return: boolean
  }
  /** 编辑器里的「下载图片」：弹系统保存对话框，把合成结果落盘。 */
  'screenshot:editor-download': {
    args: [payload: { dataUrl: string; name?: string }]
    return: string | null
  }
  /** 把合成结果「固定到屏幕」：开一扇独立的置顶小窗。 */
  'screenshot:editor-pin': {
    args: [payload: ScreenshotPinRequestPayload]
    return: boolean
  }
  /**
   * 关掉**发起调用的那扇**固定到屏幕小窗（它页面上的关闭按钮）。
   *
   * 为什么不让页面自己 `window.close()`：固定窗是主进程建的普通窗口，Chromium 对
   * 「脚本关闭窗口」有额外限制（只允许脚本自己 `window.open` 出来的窗口），在
   * `sandbox: true` 的临时页面里并不可靠 —— 实测点关闭按钮没有任何反应。因此改由
   * 页面把意图发回主进程，由主进程按 `event.sender` 找到那扇窗并销毁。
   */
  'screenshot:editor-pin-close': {
    args: []
    return: void
  }
  /**
   * 缩放**发起调用的那扇**固定到屏幕小窗（拖动图上四角之一）。
   *
   * 为什么由主进程改窗口尺寸、而不是在页面里把图缩放一下：
   *   1. 固定窗的窗口尺寸与图片是同一件事（页面里图宽高就是 100%），改图不改窗会把图
   *      裁掉或留白；
   *   2. 只有主进程知道屏幕工作区，能保证「再往外拖也不会拖出一扇比屏幕还大的窗」。
   *
   * `corner` 是**被拖动的那个角**，主进程据此固定对角不动（拖右下角时左上角不动），
   * 与 ScreenshotEditor.vue 里标注缩放的锚点规则一致。
   */
  'screenshot:editor-pin-resize': {
    args: [payload: ScreenshotPinResizePayload]
    return: void
  }
  /**
   * 告诉主进程「编辑器此刻是不是正在输入文字」。
   *
   * 主进程在 `before-input-event` 里拦 ⌘Z 时会先 `preventDefault()`（见 editor.ts 的
   * `installUndoShortcut`），那一下会把文本框原生的「撤销我刚打的字」一起吃掉。
   * 因此编辑器在文字输入框获得 / 失去焦点时同步一次这个状态：正在输入时主进程放行，
   * ⌘Z 回到文本框自己的语义。
   */
  'screenshot:editor-typing': {
    args: [typing: boolean]
    return: void
  }
  /**
   * 选择层页面回报「选中了这块区域」（悬停预选 / 拖框结束）。
   *
   * 由 `electron/screenshot/picker.ts` 的会话认领：handler 会校验发送方是不是
   * 当前选择层的窗口，别处调用无效（防止任何一扇窗口替用户「确认」）。
   *
   * `rect` 是**相对该显示器左上角**的逻辑像素 —— 页面与窗口几何逐字段一致，
   * 所以 `clientX/clientY` 拿来就能用，不需要换算。
   */
  'screenshot:picker-confirm': {
    args: [payload: ScreenshotPickerConfirmPayload]
    return: void
  }
  /** 选择层页面回报「取消」（Esc / 点空 / 窗口被关）。 */
  'screenshot:picker-cancel': {
    args: []
    return: void
  }
  'bridge:get-app-version': {
    args: []
    return: string
  }
  'bridge:get-platform-capabilities': {
    args: []
    return: AppPlatformCapabilities
  }
  'bridge:check-update': {
    args: []
    return: AppUpdateCheckResult
  }
  'bridge:install-update': {
    args: []
    return: void
  }
  'bridge:restart-app': {
    args: []
    return: void
  }
  'bridge:show-system-notification': {
    args: [payload: AppSystemNotificationPayload]
    return: boolean
  }
  'bridge:prime-system-notification': {
    args: [payload: AppSystemNotificationPrimePayload]
    return: AppSystemNotificationPrimeResult
  }
  'bridge:get-system-notification-permission': {
    args: []
    return: AppSystemNotificationPermissionResult
  }
  'bridge:open-system-notification-settings': {
    args: []
    return: AppSystemNotificationSettingsOpenResult
  }
  'bridge:open-new-window': {
    args: []
    return: void
  }
  'bridge:open-temp-instance': {
    args: [options?: { gitTreeOnly?: boolean; documentOnly?: boolean }]
    return: AppOpenTempInstanceResult
  }
  'bridge:get-window-meta': {
    args: []
    return: AppWindowMeta
  }
  'bridge:is-temp-instance': {
    args: []
    return: boolean
  }
  'bridge:open-terminal-command': {
    args: [payload: { command: string; title?: string; cwd?: string }]
    return: void
  }
  'bridge:open-cli-history-viewer': {
    args: [payload?: { cwd?: string; language?: 'zh' | 'en' }]
    return: AppOpenCliHistoryViewerResult
  }
  'bridge:check-env-dependencies': {
    args: [payload?: { force?: boolean }]
    return: EnvDependencyCheckResult
  }
  'bridge:install-env-dependency': {
    args: [key: EnvDependencyKey]
    return: { ok: boolean; error?: string }
  }
  /**
   * 扫描本机已安装的开发环境（Node / nvm / nrm / Homebrew / 全局 Node 包…）。
   * force=true 时忽略主进程内的短时缓存强制重新扫描（用户刚装完东西时点「刷新」）。
   */
  'bridge:scan-local-environment': {
    args: [payload?: { force?: boolean }]
    return: LocalEnvironmentScanResult
  }
  /** 扫描本机已安装的 macOS 应用（/Applications、~/Applications 下的 .app）。 */
  'bridge:scan-local-apps': {
    args: [payload?: { force?: boolean }]
    return: LocalInstalledAppsResult
  }
  'bridge:open-external': {
    args: [url: string]
    return: void
  }
  'bridge:open-project-path': {
    args: [payload: { path: string; app: 'vscode' | 'cursor' | 'finder' | 'terminal' | 'iterm' | 'xcode' | 'sourcetree' }]
    return: void
  }
  'bridge:check-project-codegraph': {
    args: [rootPath: string]
    return: { codegraph: boolean; codeReviewGraph: boolean }
  }
  /** 判断项目路径当前是否存在且为目录（编辑项目弹窗用来决定是否显示「拉取 git 仓库」） */
  'bridge:project-path-exists': {
    args: [rootPath: string]
    return: boolean
  }
  'bridge:generate-project-codegraph': {
    args: [rootPath: string]
    return: void
  }
  'bridge:sync-project-codegraph': {
    args: [rootPath: string]
    return: void
  }
  /** 取消指定项目进行中的双知识图谱任务；没有进行中的任务时返回 false */
  'bridge:cancel-project-codegraph': {
    args: [rootPath: string]
    return: boolean
  }
  'bridge:open-file-path': {
    args: [payload: { rootPath: string; filePath: string; app: 'vscode' | 'cursor' | 'xcode' | 'textedit' }]
    return: void
  }
  'bridge:open-html-file': {
    args: [payload: { rootPath?: string; filePath?: string; name?: string }]
    return: void
  }
  'bridge:open-file-at-line': {
    args: [payload: { rootPath: string; filePath: string; line: number; app: 'vscode' | 'cursor' }]
    return: void
  }
  'bridge:resolve-selection-file': {
    args: [payload: { rootPath: string; selection: string }]
    return: AppResolvedSelectionFile | null
  }
  'bridge:reveal-file-in-finder': {
    args: [payload: { rootPath: string; filePath: string }]
    return: void
  }
  /**
   * 在 Finder 中显示任意本地路径（文件或目录）。
   *
   * 与 bridge:reveal-file-in-finder 的区别：那个限制在「工作区文件」，只接受工作区内的普通文件；
   * 这里是「本机已安装软件」列表用的，目标通常是 /Applications 下的 .app 目录，
   * 因此只做绝对路径 + 存在性校验，不做工作区范围限制。
   */
  'bridge:reveal-in-finder': {
    args: [payload: { path: string }]
    return: void
  }
  /**
   * 用系统默认方式打开本地路径（「本机已安装软件」卡片的「打开」按钮）。
   *
   * 不能复用 bridge:open-with-default-app：那个只接受普通文件，而 .app 本身是目录，
   * 会被 `stat.isFile()` 拦掉。macOS 上 shell.openPath 对 .app 就是「启动该应用」。
   */
  'bridge:open-local-path': {
    args: [payload: { path: string }]
    return: void
  }
  'bridge:open-with-default-app': {
    args: [payload: { filePath: string }]
    return: void
  }
  'bridge:save-file': {
    args: [payload: { name: string; mimeType: string; data: string }]
    return: boolean
  }
  'bridge:copy-image': {
    args: [payload: { mimeType: string; data: string }]
    return: boolean
  }
  'bridge:copy-text': {
    args: [text: string]
    return: boolean
  }
  'bridge:save-markdown-image': {
    args: [payload: { name?: string; mimeType: string; data: string }]
    return: { path: string; url: string; markdown: string }
  }
  'bridge:save-document-image': {
    args: [payload: { name?: string; mimeType: string; data: string }]
    /** dir 为图片所在的本地目录（形如 ~/document-images），用于把「存在哪」直接告诉用户。 */
    return: { path: string; dir: string; url: string; markdown: string }
  }
  'bridge:pick-directory': {
    args: [defaultPath?: string]
    return: string | null
  }
  'bridge:pick-file': {
    args: [options?: { defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }]
    return: string | null
  }
  'bridge:list-workspace-directory': {
    args: [payload: { rootPath: string; relativePath?: string }]
    return: AppWorkspaceDirectoryResult
  }
  'bridge:read-workspace-file-attachment': {
    args: [payload: { rootPath: string; relativePath: string }]
    return: MessageAttachment
  }
  'bridge:read-workspace-file-text': {
    args: [payload: { rootPath: string; relativePath: string }]
    return: AppWorkspaceFileTextResult
  }
  'bridge:write-workspace-file-text': {
    args: [payload: { rootPath: string; relativePath: string; content: string }]
    return: AppWorkspaceFileWriteResult
  }
  'bridge:toggle-window-full-screen': {
    args: []
    return: boolean
  }
  'bridge:toggle-window-maximize': {
    args: []
    return: boolean
  }
  'bridge:reset-window-size': {
    args: []
    return: boolean
  }
  'bridge:minimize-window': {
    args: []
    return: void
  }
  'bridge:close-window': {
    args: []
    return: void
  }
  'bridge:force-close-window': {
    args: []
    return: void
  }
  'agent:get-config': {
    args: []
    return: AgentConfig
  }
  'agent:save-config': {
    args: [config: AgentConfig]
    return: void
  }
  'agent:set-active-model': {
    args: [modelId: string]
    return: AgentConfig
  }
  'agent:set-core-agent': {
    args: [mode: import('../agents/types').CoreAgentMode]
    return: AgentConfig
  }
  'agent:set-project-core-agent': {
    args: [projectId: string, mode: import('../agents/types').CoreAgentMode | '']
    return: import('../agents/types').WorkspaceProject
  }
  'agent:get-resolved-core-agent': {
    args: [projectId?: string]
    return: import('../agents/types').CoreAgentMode
  }
  'agent:scan-external-model-configs': {
    args: []
    return: ExternalModelConfigScanResult
  }
  'agent:import-external-model-configs': {
    args: [candidates: ExternalModelConfigCandidate[]]
    return: AgentConfig
  }
  'agent:get-workspace': {
    args: []
    return: AgentWorkspace
  }
  'agent:list-projects': {
    args: []
    return: WorkspaceProject[]
  }
  'agent:list-project-groups': {
    args: []
    return: import('../agents/types').ProjectGroup[]
  }
  'agent:create-project-group': {
    args: [name: string]
    return: import('../agents/types').ProjectGroup
  }
  'agent:rename-project-group': {
    args: [groupId: string, name: string]
    return: import('../agents/types').ProjectGroup
  }
  'agent:delete-project-group': {
    args: [groupId: string]
    return: WorkspaceProject[]
  }
  'agent:set-project-group': {
    args: [projectId: string, groupId: string | null]
    return: WorkspaceProject
  }
  'agent:reorder-project-group-projects': {
    args: [groupId: string | null, projectIds: string[]]
    return: WorkspaceProject[]
  }
  'agent:reorder-project-groups': {
    args: [groupIds: string[]]
    return: import('../agents/types').ProjectGroup[]
  }
  'agent:reorder-projects': {
    args: [projectIds: string[]]
    return: WorkspaceProject[]
  }
  'agent:set-active-project': {
    args: [projectId: string]
    return: WorkspaceProject
  }
  'agent:create-project': {
    args: [name: string, rootPath: string]
    return: WorkspaceProject
  }
  'agent:clone-project': {
    args: [options: AgentCloneProjectOptions]
    return: AgentCloneProjectResult
  }
  'agent:create-worktree-project': {
    args: [sourceProjectId: string, name: string]
    return: WorkspaceProject
  }
  'agent:get-worktree-projects-root': {
    args: []
    return: string
  }
  'agent:rename-project': {
    args: [projectId: string, name: string, description?: string, rootPath?: string]
    return: WorkspaceProject
  }
  /**
   * 读取项目 git 地址：添加项目时注入的项目字段（存 projects.sqlite），
   * 与项目目录内的 .git 无关，只读展示。
   */
  'agent:get-project-git-remote': {
    args: [projectId: string]
    return: string
  }
  /**
   * 项目路径不存在时恢复目录：打开本机终端，在项目父目录下执行
   * `git clone <项目 git 地址> <项目目录名>`。
   * 注意返回时只代表「命令已交给终端」，目录要等终端里的 clone 跑完才出现。
   */
  'agent:pull-project-git-remote': {
    args: [projectId: string]
    return: { path: string; branch: string }
  }
  /**
   * 把非 Git 项目就地升级成 Git 仓库：在项目路径下 git init 并把 origin 配成给定地址。
   * 不下载内容、不改动已有文件；地址同时写回项目 git 地址字段。
   */
  'agent:init-project-git-repository': {
    args: [projectId: string, gitAddress: string]
    return: { project: WorkspaceProject; path: string; branch: string }
  }
  /**
   * 删除项目的 git 配置：整体移除项目目录里的 .git（工作区文件与项目记录都不动）。
   * 项目 git 地址字段同时清空，项目退回「非 Git 项目」，可重新配置。
   */
  'agent:remove-project-git-repository': {
    args: [projectId: string]
    return: { project: WorkspaceProject; path: string; removed: boolean }
  }
  'agent:delete-project': {
    args: [projectId: string]
    return: WorkspaceProject | null
  }
  'agent:list-project-preset-tasks': {
    args: [projectId: string]
    return: ProjectPresetTask[]
  }
  'agent:create-project-preset-task': {
    args: [projectId: string, draft: ProjectPresetTaskDraft]
    return: ProjectPresetTask
  }
  'agent:update-project-preset-task': {
    args: [projectId: string, taskId: string, draft: ProjectPresetTaskDraft]
    return: ProjectPresetTask
  }
  'agent:delete-project-preset-task': {
    args: [projectId: string, taskId: string]
    return: void
  }
  'agent:get-parallel-requirements': {
    args: [projectId: string]
    return: ParallelRequirementsData
  }
  'agent:save-parallel-requirements': {
    args: [projectId: string, data: ParallelRequirementsData]
    return: ParallelRequirementsData
  }
  'agent:send-parallel-requirement-message': {
    args: [projectId: string, requirementId: string, payload: SendMessagePayload]
    return: AgentChildSession
  }
  'agent:edit-last-parallel-requirement-message': {
    args: [projectId: string, requirementId: string, messageId: string, payload: SendMessagePayload]
    return: AgentChildSession
  }
  'agent:run-project-preset-task': {
    args: [projectId: string, taskId: string]
    return: ProjectPresetTaskRunResult
  }
  'agent:run-project-preset-terminal-command': {
    args: [projectId: string, taskId: string, commandId: string]
    return: ProjectPresetTaskRunResult
  }
  'agent:list-sessions': {
    args: [projectId?: string]
    return: AgentSessionMeta[]
  }
  'agent:list-archived-sessions': {
    args: [projectId: string, page?: number, pageSize?: number, keyword?: string]
    return: AgentArchivedSessionPage
  }
  'agent:get-archived-session-detail': {
    args: [id: string]
    return: AgentArchivedSessionDetail | null
  }
  'agent:restore-archived-session': {
    args: [id: string]
    return: AgentArchivedSessionMeta
  }
  'agent:archive-session': {
    args: [id: string]
    return: AgentArchivedSessionMeta
  }
  'agent:archive-child-session': {
    args: [sessionId: string, childSessionId: string]
    return: AgentArchivedSessionMeta
  }
  'agent:get-session': {
    args: [id: string]
    return: AgentSession | null
  }
  'agent:create-session': {
    args: [projectId?: string, title?: string]
    return: AgentSession
  }
  'agent:create-child-session': {
    args: [sessionId: string, title: string]
    return: AgentChildSession
  }
  'agent:rename-child-session': {
    args: [sessionId: string, childSessionId: string, title: string]
    return: AgentChildSession
  }
  'agent:delete-child-session': {
    args: [sessionId: string, childSessionId: string]
    return: void
  }
  'agent:delete-session': {
    args: [id: string]
    return: void
  }
  'agent:delete-message': {
    args: [sessionId: string, messageId: string]
    return: AgentSession
  }
  'agent:clear-session-messages': {
    args: [sessionId: string]
    return: AgentSession
  }
  /**
   * 导出当前会话为本地 .md 文件。
   *
   * 正文由渲染层传入：它才持有「用户此刻看到的那一份」会话内容，且「复制当前会话」
   * 与「导出 md 文件」必须导出同一份排版（formatConversationDocument），
   * 放到主进程再拼一遍就会出现两套格式。主进程只负责弹保存框与落盘。
   * 用户取消返回 null。
   */
  'agent:export-session-markdown': {
    args: [payload: { title: string; content: string; defaultDir?: string }]
    return: string | null
  }
  'agent:delete-child-session-message': {
    args: [sessionId: string, childSessionId: string, messageId: string]
    return: AgentChildSession
  }
  'agent:delete-parallel-requirement-message': {
    args: [projectId: string, requirementId: string, messageId: string]
    return: AgentChildSession
  }
  'agent:rename-session': {
    args: [id: string, title: string, description?: string]
    return: AgentSession
  }
  'agent:move-session-to-project': {
    args: [sessionId: string, targetProjectId: string]
    return: AgentSession
  }
  'agent:set-session-model': {
    args: [sessionId: string, modelId: string]
    return: AgentSession
  }
  'agent:send-message': {
    args: [sessionId: string, payload: SendMessagePayload]
    return: AgentSession
  }
  'agent:edit-last-message': {
    args: [sessionId: string, messageId: string, payload: SendMessagePayload]
    return: AgentSession
  }
  'agent:send-child-session-message': {
    args: [sessionId: string, childSessionId: string, payload: SendMessagePayload]
    return: AgentChildSession
  }
  'agent:edit-last-child-session-message': {
    args: [sessionId: string, childSessionId: string, messageId: string, payload: SendMessagePayload]
    return: AgentChildSession
  }
  'agent:translate-text': {
    args: [text: string]
    return: AgentTranslateTextResult
  }
  'agent:locate-browser-dom': {
    args: [payload: AgentLocateBrowserDomPayload]
    return: AgentLocateBrowserDomResult
  }
  /** 总结指定会话，生成可沉淀的 Markdown 技术文档草稿（标题 + 正文） */
  'agent:generate-technical-doc': {
    args: [sessionId: string, fallbackTitle?: string]
    return: AgentTechnicalDocDraft
  }
  /**
   * 推断「追问建议」并落盘到对应助手消息上。
   *
   * 刻意做成同步返回：调用方（消息列表）需要在拿到结果后立刻渲染按钮，
   * 而它本身是回合结束后的**旁路**调用，不阻塞主流程。
   */
  'agent:suggest-follow-ups': {
    args: [request: AgentFollowUpSuggestRequest]
    return: AgentFollowUpSuggestResult
  }
  /**
   * 是否存在「进行中的模型任务」（全部项目统一口径）。
   *
   * 「沉淀技术文档」落库后据此决定是否立刻跳到「文档-写作」：
   * 还有模型在跑就不打断用户，只保留落库结果，让用户自己切过去。
   */
  'agent:has-running-model-task': {
    args: []
    return: boolean
  }
  'agent:generate-git-commit-message': {
    args: [projectId: string, sessionId?: string, options?: AgentGenerateGitCommitOptions]
    return: string
  }
  'agent:generate-branch-name': {
    args: [projectId: string, options: AgentGenerateBranchNameOptions]
    return: string
  }
  'agent:list-git-branches': {
    args: [projectId: string]
    return: AgentGitBranchesResult
  }
  /**
   * 分支栏展示专用：跳过基线推断，baseline 恒为空串。
   * 供只显示「当前分支 + 分支列表」的输入框分支栏使用；Git 控制面板与代码审查弹窗仍用 list-git-branches。
   */
  'agent:list-git-branches-quick': {
    args: [projectId: string]
    return: AgentGitBranchesResult
  }
  'agent:resolve-branch-baseline': {
    args: [projectId: string, branch: string]
    return: string
  }
  'agent:get-code-review-scope': {
    args: [projectId: string, sourceBranch: string, targetBranch: string]
    return: AgentCodeReviewScope
  }
  'agent:get-code-review-preview': {
    args: [projectId: string, sourceBranch: string, targetBranch: string, scopeConfirmed?: boolean]
    return: AgentCodeReviewPreview
  }
  'agent:list-code-review-rules': {
    args: []
    return: CodeReviewRule[]
  }
  'agent:create-code-review-rule': {
    args: [draft: { name: string; content: string }]
    return: CodeReviewRule
  }
  'agent:update-code-review-rule': {
    args: [id: string, draft: { name: string; content: string }]
    return: CodeReviewRule
  }
  'agent:delete-code-review-rule': {
    args: [id: string]
    return: void
  }
  'agent:list-data-records': {
    args: []
    return: DataRecord[]
  }
  'agent:create-data-record': {
    args: [draft: DataRecordDraft]
    return: DataRecord
  }
  'agent:update-data-record': {
    args: [id: string, draft: DataRecordDraft]
    return: DataRecord
  }
  'agent:delete-data-record': {
    args: [id: string]
    return: void
  }
  'agent:run-code-review': {
    args: [projectId: string, options: AgentCodeReviewOptions]
    return: AgentCodeReviewResult
  }
  'agent:cancel-code-review': {
    args: [projectId: string, options: AgentCodeReviewCancelOptions]
    return: void
  }
  'agent:list-git-tree-projects': {
    args: []
    return: GitTreeProjectSummary[]
  }
  'agent:check-git-tree-project': {
    args: [projectId: string]
    return: { isRepo: boolean }
  }
  /**
   * 编辑项目弹窗的入口判定：项目目录自己是否有 .git（不做父级 discover）。
   * hasLocalGit=true 显示「删除git配置」，false 显示「配置git」。
   */
  'agent:get-project-local-git-state': {
    args: [projectId: string]
    return: { hasLocalGit: boolean; isRepo: boolean }
  }
  'agent:get-git-tree-current-branch': {
    args: [projectId: string]
    return: GitTreeCurrentBranchResult
  }
  'agent:get-git-tree-local-branches': {
    args: [projectId: string]
    return: GitTreeLocalBranchesResult
  }
  'agent:get-git-tree-remote-branches': {
    args: [projectId: string]
    return: GitTreeRemoteBranchesResult
  }
  'agent:get-git-tree-branch-upstream': {
    args: [projectId: string, branch: string]
    return: GitTreeBranchUpstreamResult
  }
  'agent:get-git-tree-all-branch-upstreams': {
    args: [projectId: string, branches: string[]]
    return: GitTreeAllBranchUpstreamResult
  }
  'agent:set-git-tree-branch-upstream': {
    args: [projectId: string, options: GitTreeSetBranchUpstreamOptions]
    return: GitTreeSetBranchUpstreamResult
  }
  'agent:get-git-tree-commit-log': {
    args: [projectId: string, commitHash?: string, page?: number]
    return: GitTreeCommitLogResult
  }
  'agent:get-git-tree-commit-log-range': {
    args: [projectId: string, startIndex: number, count: number]
    return: GitTreeCommitLogResult
  }
  'agent:get-git-tree-commit-log-around-ref': {
    args: [projectId: string, refName: string, beforeCount?: number, afterCount?: number]
    return: GitTreeCommitLogResult
  }
  'agent:get-git-tree-commit-log-between': {
    args: [projectId: string, fromRef: string, toRef: string, bufferCount?: number]
    return: GitTreeCommitLogResult
  }
  'agent:search-git-tree-commits': {
    args: [projectId: string, options: GitTreeSearchOptions]
    return: GitTreeSearchResponse
  }
  /** 两点筛查选择器：在完整历史里检索 commit（可命中当前窗口之外的提交） */
  'agent:search-git-tree-commit-refs': {
    args: [projectId: string, options: GitTreeCommitRefSearchOptions]
    return: GitTreeSearchResponse
  }
  'agent:get-git-tree-data': {
    args: [projectId: string, commitHash?: string, filePath?: string]
    return: GitTreeData
  }
  /** 中止当前所有仍在执行的 git-tree 读取（切换项目时调用，避免旧项目操作阻塞新项目加载） */
  'agent:abort-git-tree-requests': {
    args: [projectId?: string]
    return: number
  }
  /** 结束仍在执行的拉取任务（拉取弹窗点「关闭」时调用），只取消拉取本身 */
  'agent:abort-git-tree-pull': {
    args: [projectId?: string]
    return: number
  }
  'agent:get-git-tree-commit-detail': {
    args: [projectId: string, commitHash: string, filePath?: string]
    return: GitTreeCommitDetail
  }
  'agent:get-git-tree-commit-meta': {
    args: [projectId: string, commitHash: string]
    return: GitTreeCommitMetaResult
  }
  'agent:get-git-tree-commit-analysis': {
    args: [projectId: string, commitHash: string]
    return: GitTreeCommitAnalysis | null
  }
  'agent:get-git-tree-commit-files': {
    args: [projectId: string, commitHash: string]
    return: GitTreeCommitFilesResult
  }
  'agent:get-git-tree-commit-selected-file-path': {
    args: [projectId: string, commitHash: string, filePath?: string]
    return: GitTreeCommitSelectedFilePathResult
  }
  'agent:get-git-tree-commit-patch': {
    args: [projectId: string, commitHash: string, filePath?: string]
    return: GitTreeCommitPatchResult
  }
  'agent:list-git-tree-commit-marks': {
    args: [projectId: string]
    return: GitTreeCommitMark[]
  }
  'agent:create-git-tree-commit-mark': {
    args: [projectId: string, commitHash: string, color: string, remark?: string]
    return: GitTreeCommitMark
  }
  'agent:delete-git-tree-commit-mark': {
    args: [projectId: string, id: string]
    return: void
  }
  'agent:fetch-git-tree': {
    args: [projectId: string]
    return: { ok: boolean; message: string; summary: GitTreeProjectSummary }
  }
  'agent:pull-git-tree': {
    args: [projectId: string, options: AgentGitPullOptions]
    return: AgentGitPullResult
  }
  'agent:push-git-tree': {
    args: [projectId: string, options: AgentGitPushOptions]
    return: AgentGitPushResult
  }
  'agent:merge-git-tree': {
    args: [projectId: string, options: AgentGitMergeOptions]
    return: AgentGitMergeResult
  }
  'agent:get-git-tree-workspace-status': {
    args: [projectId: string]
    return: GitTreeWorkspaceStatusResult
  }
  'agent:get-git-tree-workspace-file-patch': {
    args: [projectId: string, filePath: string]
    return: GitTreeWorkspaceFilePatchResult
  }
  'agent:discard-git-tree-workspace-file': {
    args: [projectId: string, filePath: string]
    return: GitTreeWorkspaceFileActionResult
  }
  'agent:discard-git-tree-workspace-hunk': {
    args: [projectId: string, options: GitTreeWorkspaceHunkDiscardOptions]
    return: GitTreeWorkspaceFileActionResult
  }
  'agent:discard-git-tree-workspace-all': {
    args: [projectId: string]
    return: GitTreeWorkspaceFileActionResult
  }
  'agent:remove-git-tree-workspace-file': {
    args: [projectId: string, filePath: string]
    return: GitTreeWorkspaceFileActionResult
  }
  'agent:commit-git-tree-workspace': {
    args: [projectId: string, options: GitTreeWorkspaceCommitOptions]
    return: GitTreeWorkspaceCommitResult
  }
  'agent:list-git-tree-stashes': {
    args: [projectId: string]
    return: GitTreeStashListResult
  }
  'agent:get-git-tree-stash-detail': {
    args: [projectId: string, ref: string]
    return: GitTreeStashDetailResult
  }
  'agent:create-git-tree-stash': {
    args: [projectId: string, options: GitTreeStashCreateOptions]
    return: GitTreeStashCreateResult
  }
  'agent:apply-git-tree-stash': {
    args: [projectId: string, options: GitTreeStashApplyOptions]
    return: GitTreeStashApplyResult
  }
  'agent:drop-git-tree-stash': {
    args: [projectId: string, options: GitTreeStashDropOptions]
    return: GitTreeStashDropResult
  }
  'agent:check-git-branch-clean': {
    args: [projectId: string, branch: string]
    return: AgentGitBranchCleanResult
  }
  'agent:switch-git-branch': {
    args: [projectId: string, branch: string, baseBranch?: string]
    return: AgentGitBranchSwitchResult
  }
  'agent:rename-git-branch': {
    args: [projectId: string, oldBranch: string, newBranch: string]
    return: AgentGitBranchRenameResult
  }
  'agent:delete-git-branch': {
    args: [projectId: string, options: AgentGitBranchDeleteOptions]
    return: AgentGitBranchDeleteResult
  }
  'agent:commit-git-changes': {
    args: [projectId: string, options: AgentCommitGitChangesOptions]
    return: AgentCommitGitChangesResult
  }
  'agent:abort-message': {
    args: [sessionId: string]
    return: void
  }
  /** 本轮模型循环进行中追加一句提示词（可带粘贴的截图）：不中断循环，下一次模型调用时注入。 */
  'agent:inject-turn-supplement': {
    args: [sessionId: string, text: string, images?: import('../agents/types').MessageAttachment[]]
    return: import('../agents/user-injection').AgentTurnInjectionAck
  }
  /** 本轮立即结束：让模型直接返回收尾结论，不再继续工具循环。 */
  'agent:request-finish-turn': {
    args: [sessionId: string]
    return: import('../agents/user-injection').AgentTurnInjectionAck
  }
  'agent:set-session-trust-depth': {
    args: [sessionId: string, trustDepth: AgentTrustDepth]
    return: void
  }
  'agent:get-turn-file-changes': {
    args: [sessionId: string]
    return: FileChangeRecord[]
  }
  'agent:load-runtime-events': {
    args: [sessionId: string, sinceSeq: number]
    return: RuntimeEvent[]
  }
  'agent:list-model-log-dates-sqlite': {
    args: []
    return: ModelLogDaySummary[]
  }
  'agent:get-model-log-rounds-sqlite': {
    args: [date: string]
    return: ModelLogRound[]
  }
  'agent:get-model-log-round-page-sqlite': {
    args: [date: string, page?: number, pageSize?: number]
    return: ModelLogRoundPage
  }
  'agent:get-model-log-round-detail-sqlite': {
    args: [id: string]
    return: ModelLogRound | null
  }
  'agent:get-model-usage-stats': {
    args: [period: ModelUsagePeriod]
    return: ModelUsageStats
  }
  'agent:get-model-usage-stats-sqlite': {
    args: [period: ModelUsagePeriod, bucketCount?: number]
    return: ModelUsageStats
  }
  'agent:clear-cache-logs': {
    args: []
    return: CacheClearLogsResult
  }
  'agent:get-cache-clear-summary': {
    args: []
    return: CacheClearLogsSummary
  }
  'agent:get-cache-clear-residual': {
    args: []
    return: CacheClearLogsResidual
  }
  /** 「备份全部数据」：备份前的内容速览（范围、规模、不参与备份的内容） */
  'agent:get-data-backup-scope': {
    args: []
    return: DataBackupScopeSummary
  }
  /** 「备份全部数据」：弹保存对话框并打包全部数据（用户取消返回 null） */
  'agent:export-all-data': {
    args: [payload?: { filePath?: string }]
    return: DataBackupResult | null
  }
  /** 「导入所有数据」：弹文件选择对话框，返回所选备份包路径（取消返回 null） */
  'agent:pick-data-backup-file': {
    args: []
    return: string | null
  }
  /** 「导入所有数据」：校验备份包格式并取回清单（不修改任何数据） */
  'agent:inspect-data-backup': {
    args: [filePath: string]
    return: DataBackupInspection
  }
  /** 「导入所有数据」：解包并替换本地数据（完成后需重启应用） */
  'agent:restore-all-data': {
    args: [filePath: string]
    return: DataRestoreResult
  }
  'agent:list-skills': {
    args: []
    return: SkillMeta[]
  }
  'agent:get-skill': {
    args: [id: string]
    return: SkillDetail | null
  }
  'agent:create-skill': {
    args: [payload: SkillCreatePayload]
    return: SkillDetail
  }
  'agent:update-skill': {
    args: [payload: SkillUpdatePayload]
    return: SkillDetail
  }
  /** 保存某个全局 Skill 的主入口路径（相对 skill 目录），返回按新入口重读的详情 */
  'agent:set-skill-entry-path': {
    args: [id: string, entryPath: string]
    return: SkillDetail
  }
  'agent:delete-skill': {
    args: [id: string]
    return: void
  }
  /** 「导入 Skill 压缩包」：弹文件选择框选一个本地 zip，返回路径（取消返回 null） */
  'agent:pick-skill-package-file': {
    args: []
    return: string | null
  }
  /** 「导入 Skill 压缩包」：只解析包内容做预览，不写盘（弹窗确认前调用）；传 projectId 时按项目目录预览 */
  'agent:preview-skill-package': {
    args: [filePath: string, projectId?: string]
    return: SkillPackagePreview
  }
  /** 「导入 Skill 压缩包」：解包到 agents/skills（或项目 .agents/skills）并直接启用 */
  'agent:import-skill-package': {
    args: [filePath: string, projectId?: string]
    return: SkillImportResult
  }
  'agent:get-skills-dir': {
    args: []
    return: string
  }
  'agent:set-enabled-skills': {
    args: [skillIds: string[]]
    return: AgentConfig
  }
  'agent:list-mcp-servers': {
    args: []
    return: McpServerSummary[]
  }
  'agent:get-mcp-config-path': {
    args: []
    return: string
  }
  'agent:upsert-mcp-server': {
    args: [payload: McpServerUpdatePayload]
    return: McpServerConfig
  }
  'agent:delete-mcp-server': {
    args: [id: string]
    return: void
  }
  'agent:set-mcp-server-disabled': {
    args: [id: string, disabled: boolean]
    return: McpServerConfig
  }
  'agent:import-mcp-json': {
    args: [text: string, options?: McpImportOptions]
    return: McpImportResult
  }
  'agent:call-mcp-tool': {
    args: [payload: McpCallToolPayload]
    return: string
  }
  'agent:list-project-mcp-servers': {
    args: [projectId: string]
    return: McpServerSummary[]
  }
  'agent:get-project-mcp-config-path': {
    args: [projectId: string]
    return: string
  }
  'agent:upsert-project-mcp-server': {
    args: [projectId: string, payload: McpServerUpdatePayload]
    return: McpServerConfig
  }
  'agent:delete-project-mcp-server': {
    args: [projectId: string, id: string]
    return: void
  }
  'agent:set-project-mcp-server-disabled': {
    args: [projectId: string, id: string, disabled: boolean]
    return: McpServerSummary
  }
  'agent:import-project-mcp-json': {
    args: [projectId: string, text: string, options?: McpImportOptions]
    return: McpImportResult
  }
  'agent:list-project-skills': {
    args: [projectId: string]
    return: SkillMeta[]
  }
  'agent:get-project-skill': {
    args: [projectId: string, id: string]
    return: SkillDetail | null
  }
  'agent:get-project-skills-dir': {
    args: [projectId: string]
    return: string
  }
  /** 删除项目级 Skill：只删项目自己的 .agents/skills/<id>，并从该项目启用列表摘除 */
  'agent:delete-project-skill': {
    args: [projectId: string, id: string]
    return: void
  }
  /** 确保项目的 Skill 目录存在（「点击目录在 Finder 打开」时用），返回该目录绝对路径 */
  'agent:ensure-project-skills-dir': {
    args: [projectId: string]
    return: string
  }
  'agent:list-project-resources': {
    args: [projectId: string]
    return: ProjectResourceMeta[]
  }
  'agent:get-project-resource': {
    args: [projectId: string, id: string]
    return: ProjectResourceDetail | null
  }
  'agent:download-project-resource': {
    args: [projectId: string, id: string]
    return: ProjectResourceDownload | null
  }
  'agent:copy-project-resource': {
    args: [projectId: string, id: string, targetDir: string]
    return: boolean
  }
  'agent:get-project-resources-dir': {
    args: [projectId: string]
    return: string
  }
  'agent:create-project-resource': {
    args: [projectId: string, payload: ProjectResourceCreatePayload]
    return: ProjectResourceDetail
  }
  'agent:update-project-resource': {
    args: [projectId: string, payload: ProjectResourceUpdatePayload]
    return: ProjectResourceDetail
  }
  'agent:delete-project-resource': {
    args: [projectId: string, id: string]
    return: void
  }
  'agent:set-project-enabled-skills': {
    args: [projectId: string, skillIds: string[]]
    return: WorkspaceProject
  }
  'agent:set-project-custom-prompt': {
    args: [projectId: string, customPrompt: string]
    return: WorkspaceProject
  }
  'agent:set-project-memory': {
    args: [projectId: string, memory: string]
    return: WorkspaceProject
  }
  'agent:set-project-common-prompts': {
    args: [projectId: string, commonPrompts: ProjectCommonPrompt[]]
    return: WorkspaceProject
  }
  /** 「插件市场 · 技能」：拉取线上目录（每次打开 tab 回源）+ 本机安装 / 启用状态 */
  'agent:list-skill-market': {
    args: []
    return: SkillMarketEntry[]
  }
  /** 「插件市场 · 技能」：下载并安装，完成后自动加入全局启用列表 */
  'agent:install-skill-market-item': {
    args: [id: string]
    return: SkillMarketMutationResult
  }
  /** 「插件市场 · 技能」：重新下载并替换本机目录（升级到线上最新版本） */
  'agent:upgrade-skill-market-item': {
    args: [id: string]
    return: SkillMarketMutationResult
  }
  /** 「插件市场 · 技能」：对已安装条目做启用 / 停用（只改启用列表） */
  'agent:set-skill-market-item-enabled': {
    args: [id: string, enabled: boolean]
    return: SkillMarketMutationResult
  }
  /** 「插件市场 · 技能」：卸载已安装条目 —— 删除 agents/skills/<id> 目录并从启用列表移除 */
  'agent:uninstall-skill-market-item': {
    args: [id: string]
    return: SkillMarketMutationResult
  }
  /** 「插件市场 · MCP」：拉取线上目录（每次打开 tab 回源）+ 本机安装状态 */
  'agent:list-mcp-market': {
    args: []
    return: McpMarketEntry[]
  }
  /** 「插件市场 · MCP」：把线上配置写进全局 MCP 配置并自动启用 */
  'agent:install-mcp-market-item': {
    args: [id: string]
    return: McpMarketMutationResult
  }
  /** 「插件市场 · MCP」：从全局 MCP 配置里删除这一条 */
  'agent:uninstall-mcp-market-item': {
    args: [id: string]
    return: McpMarketMutationResult
  }
  'terminal:create': {
    args: [options: TerminalCreateOptions]
    return: TerminalSessionInfo
  }
  'terminal:write': {
    args: [id: string, data: string]
    return: void
  }
  'terminal:resize': {
    args: [id: string, cols: number, rows: number]
    return: void
  }
  'terminal:close': {
    args: [id: string]
    return: void
  }
  'scheduled-tasks:list': {
    args: []
    return: ScheduledTask[]
  }
  'scheduled-tasks:create': {
    args: [draft: ScheduledTaskDraft]
    return: ScheduledTask
  }
  'scheduled-tasks:update': {
    args: [id: string, draft: ScheduledTaskDraft]
    return: ScheduledTask
  }
  'scheduled-tasks:delete': {
    args: [id: string]
    return: void
  }
  'scheduled-tasks:list-run-logs': {
    args: [taskId?: string]
    return: ScheduledTaskRunLog[]
  }
  'scheduled-tasks:run-now': {
    args: [id: string]
    return: ScheduledTask
  }
  'workflow:list': {
    args: []
    return: WorkflowMeta[]
  }
  'workflow:get': {
    args: [id: string]
    return: WorkflowDefinition | null
  }
  'workflow:create': {
    args: [name: string]
    return: WorkflowDefinition
  }
  'workflow:duplicate': {
    args: [sourceId: string, name: string]
    return: WorkflowDefinition
  }
  'workflow:create-from-sample': {
    args: [sampleId: string, name: string]
    return: WorkflowDefinition
  }
  'workflow:save': {
    args: [workflow: WorkflowDefinition, bumpVersion?: boolean]
    return: WorkflowDefinition
  }
  'workflow:delete': {
    args: [id: string]
    return: void
  }
  'workflow:list-versions': {
    args: [id: string]
    return: number[]
  }
  'workflow:get-version': {
    args: [id: string, version: number]
    return: WorkflowDefinition
  }
  'workflow:run': {
    args: [workflow: WorkflowDefinition, input?: Record<string, unknown>]
    return: WorkflowRun
  }
  'workflow:abort-run': {
    args: [runId: string]
    return: void
  }
  'workflow:get-run': {
    args: [workflowId: string, runId: string]
    return: WorkflowRun
  }
  'workflow:list-node-templates': {
    args: []
    return: WorkflowNodeTemplate[]
  }
  'workflow:save-node-template': {
    args: [template: WorkflowNodeTemplate]
    return: WorkflowNodeTemplate
  }
  /** 分享给朋友：推送工作流整体、返回秘钥（已分享过则更新同一条，秘钥不变） */
  'workflow:share': {
    args: [workflow: WorkflowDefinition]
    return: WorkflowSharePublishResult
  }
  /** 重置分享秘钥（内容不动，旧秘钥立即失效） */
  'workflow:reset-share-key': {
    args: [workflowId: string]
    return: string
  }
  /** 读取已分享状态；从未分享过返回 null */
  'workflow:get-share': {
    args: [workflowId: string]
    return: WorkflowShareRecord | null
  }
  /** 接收来自朋友的分享：按秘钥取回并新建成本机的一条工作流 */
  'workflow:receive-share': {
    args: [shareKey: string]
    return: WorkflowShareReceiveResult
  }
  /* ------------------------------------------------------------ lowcode */
  /**
   * 模块库（内置 + AI 生成的自定义协议）。
   *
   * 渲染层拿到的每一项都是可以直接拖到画布上的「原子模块」协议，
   * 属性面板按 `propsSchema.groups` 动态渲染，画布按 `render` 决定怎么画。
   */
  'lowcode:list-protocols': {
    args: []
    return: LowCodeProtocol[]
  }
  /** 保存 / 更新一个自定义协议（内置协议会被拒绝） */
  'lowcode:save-protocol': {
    args: [protocol: LowCodeProtocol]
    return: LowCodeProtocol
  }
  /** 删除一个自定义协议（内置协议会被拒绝） */
  'lowcode:delete-protocol': {
    args: [id: string]
    return: void
  }
  /** 一句话生成一个新模块：走当前激活模型，失败时返回 ok:false 而不是抛错 */
  'lowcode:generate-protocol': {
    args: [request: LowCodeGenerateProtocolRequest, modelId?: string]
    return: LowCodeGenerateProtocolResult
  }
  /**
   * 代码编辑器的 AI 助手（放大编辑右栏）。
   *
   * 与 `lowcode:generate-protocol` 的区别：那条是「从零造一个模块」，
   * 这条是「改编辑器里这一段已经有内容的代码」，所以带上了 surface（决定
   * 可用的 ctx 清单）与整段源码；返回整段改后代码，由渲染层交给 Monaco 覆盖。
   * 失败同样返回 ok:false，不 reject（用户态错误要能显示成一句人话）。
   */
  'lowcode:assist-code': {
    args: [request: LowCodeCodeAssistRequest]
    return: LowCodeCodeAssistResult
  }
  /** 页面列表（左侧页面下拉） */
  'lowcode:list-pages': {
    args: []
    return: LowCodePageMeta[]
  }
  'lowcode:get-page': {
    args: [id: string]
    return: LowCodePage | null
  }
  'lowcode:create-page': {
    args: [name: string]
    return: LowCodePage
  }
  /** 保存整份页面 JSON（blocks / dataSources / baseData / style 一并落盘） */
  'lowcode:save-page': {
    args: [page: LowCodePage]
    return: LowCodePage
  }
  'lowcode:delete-page': {
    args: [id: string]
    return: void
  }
  /**
   * 解析一条数据源。
   *
   * `base` 类型直接从传入的 `baseData` 里取（渲染层持有页面上下文）；
   * `http` 类型由主进程发请求（绕开渲染层 CORS 与证书问题）。
   */
  'lowcode:resolve-data-source': {
    args: [request: LowCodeDataSourceRequest]
    return: LowCodeDataSourceResult
  }
  /** 低代码面板可用的模型列表 */
  'lowcode:list-models': {
    args: []
    return: Array<{ id: string; name: string; modelId: string; active: boolean }>
  }
  /**
   * 在系统默认浏览器里预览当前页面。
   *
   * 渲染层传「已算好数据的自包含 HTML」，主进程落到临时目录再用默认浏览器打开。
   * 之所以不走渲染层 window.open：应用是 file:// 页面，Chromium 不允许脚本
   * 打开 file:// 窗口，只会得到空白页。
   */
  'lowcode:preview-page': {
    args: [request: LowCodePreviewRequest]
    return: LowCodePreviewResult
  }
  /**
   * 把当前页面导出成 .html 文件到用户选定的位置。
   *
   * 产物与预览是同一份自包含 HTML；`compress` 决定是否压掉注释 / 缩进 / CSS 空白，
   * 同名文件不会覆盖（主进程会加 (2)、(3) 后缀），返回最终落盘路径。
   */
  'lowcode:export-page': {
    args: [request: LowCodeExportRequest]
    return: LowCodeExportResult
  }
  'lowcode:inspect-reference-project': {
    args: [rootPath: string]
    return: import('./../lowcode/types').LowCodeReferenceProject
  }
  'lowcode:export-component': {
    args: [request: import('./../lowcode/types').LowCodeComponentExportRequest]
    return: import('./../lowcode/types').LowCodeComponentExportResult
  }
  /* ------------------------------------------------------------ documents */
  /** 左侧目录树：所有文档空间 + 空间内文档 */
  'document:list-tree': {
    args: []
    return: DocumentSpaceNode[]
  }
  /**
   * 文档库的物理位置（目录 / 文件名 / 绝对路径 / ~ 展示形式）。
   *
   * 供 Ai-agent 在「引入文档」的提示词里告诉模型：正文存在 SQLite 里、不在工作区，
   * 需要时可 `run_command` 执行 sqlite3 自行回查。目录由主进程按当前运行环境解析
   * （线上 ~/8-forge-ai、本地开发 ~/8-forge-ai-dev），渲染层不能自己拼。
   */
  'document:get-storage': {
    args: []
    return: DocumentStorageInfo
  }
  'document:create-space': {
    args: [name: string]
    return: DocumentSpace
  }
  'document:rename-space': {
    args: [spaceId: string, name: string]
    return: DocumentSpace
  }
  /** 删除空间（连同空间内文档） */
  'document:delete-space': {
    args: [spaceId: string]
    return: void
  }
  'document:create': {
    args: [spaceId: string, title?: string, origin?: DocumentOrigin]
    return: DocumentDetail
  }
  'document:get': {
    args: [documentId: string]
    return: DocumentDetail | null
  }
  /** 「文档详情」弹窗数据：创建 / 更新时间 + 来源 agent 会话名称 */
  'document:get-info': {
    args: [documentId: string]
    return: DocumentInfo | null
  }
  'document:rename': {
    args: [documentId: string, title: string]
    return: DocumentMeta
  }
  'document:save-content': {
    args: [documentId: string, content: string]
    return: DocumentMeta
  }
  'document:move': {
    args: [documentId: string, spaceId: string, position?: number]
    return: DocumentMeta
  }
  'document:delete': {
    args: [documentId: string]
    return: void
  }
  'document:list-chat-messages': {
    args: [documentId: string]
    return: DocumentChatMessageRecord[]
  }
  'document:append-chat-message': {
    args: [documentId: string, role: 'user' | 'assistant', content: string, attachments?: MessageAttachment[], references?: DocumentSessionReference[]]
    return: DocumentChatMessageRecord
  }
  /** 标记某条助手消息的文档块「已写回正文」（界面据此收起「确定」并列出改动） */
  'document:mark-chat-message-applied': {
    args: [documentId: string, messageId: string, update: DocumentChatApplyUpdate]
    return: void
  }
  /** 删除单条助手对话消息（消息卡片上的「删除」） */
  'document:delete-chat-message': {
    args: [documentId: string, messageId: string]
    return: void
  }
  'document:clear-chat-messages': {
    args: [documentId: string]
    return: void
  }
  'document:list-chat-models': {
    args: []
    return: DocumentChatModelOption[]
  }
  /** 文档 AI 助手单轮对话（带历史，流式进度通过 document:chat-progress 推送） */
  'document:run-chat': {
    args: [request: DocumentChatRequest]
    return: DocumentChatResult
  }
  /** 取消进行中的文档 AI 对话 */
  'document:abort-chat': {
    args: [runId: string]
    return: void
  }
  /** 导入本地 Markdown 文件为一个新文档（用户取消返回 null） */
  'document:import-markdown': {
    args: [spaceId: string]
    return: DocumentDetail | null
  }
  /** 把文档导出为本地 .md 文件（用户取消返回 null） */
  'document:export-markdown': {
    args: [payload: { title: string; content: string }]
    return: string | null
  }
  /**
   * 分享到线上：把 Markdown 源码（与标题）推到 8ForgeAi 的 md 文档接口，返回可直接打开的链接。
   *
   * 已分享过的文档会在原记录上更新（链接不变）；`forceNew` 为 true 时强制新建一条。
   * `title` 由渲染层传入（用户此刻看到的那一份，可能还没落库），主进程按
   * 服务端 `varchar(255)` 上限截断后写入；`fallbackTitle` 仅在标题为空时兜底。
   *
   * 正文里的**本地图片**（`forge-document-image://` / `forge-markdown-image://`）会先被
   * 上传到云端图床、地址替换成公开 URL 再推 md —— 私有协议原样推上去，别人打开链接只会
   * 看到破图。处理结果在返回体的 `images` 里（上传失败不阻断分享，只是那几张图是破的）。
   *
   * 图片地址确实被换掉时，主进程会把那份正文写回文档库，并把「正文里的原样地址 → 线上地址」
   * 的回传体 `imageReplacements` 交给渲染层；`persistRewrittenContent` 传 false 表示正文由
   * 渲染层自己落库（它才有编辑代数校验），主进程不再写一次。
   */
  'document:publish-online': {
    args: [payload: {
      documentId: string
      content: string
      title?: string
      fallbackTitle?: string
      forceNew?: boolean
      persistRewrittenContent?: boolean
    }]
    return: DocumentPublishResult
  }
  /** 取消分享：删掉线上那条文档（线上已不存在时同样按成功处理）。 */
  'document:unpublish-online': {
    args: [documentId: string]
    return: boolean
  }
  /** 读取文档的线上分享状态；从未分享过返回 null。 */
  'document:get-share': {
    args: [documentId: string]
    return: DocumentShare | null
  }
  /**
   * 回读线上文档的访问权限（是否设了密码 + 本机记下的密码明文）。
   *
   * 走一次线上 `get`：接口把 `is_set_password` 与 `password`（哈希）一起直出，
   * 主进程只取「是否设置」这一位 —— 哈希是服务端凭据，既不返回也不留痕。
   * `password` 字段回的是**本机自己记的明文**（本机密钥 + AES-256-GCM 加密存放），
   * 用于弹窗里的回显，见 shared/documents/types.ts 里该字段的说明。
   */
  'document:get-sharing-access': {
    args: [id: number]
    return: DocumentSharingAccess
  }
  /**
   * 设置 / 取消线上文档的访问密码（独立于「分享」的一次 update）。
   *
   * `isSetPassword = true` 时 `password` 必填（明文，服务端自行加盐哈希后入库）；
   * `false` 表示取消密码，服务端会把 password 置为 NULL。
   *
   * 写入成功后主进程会把明文加密记在本机（用于回显），因此返回值里带着
   * `password` / `passwordIsCurrent` 等字段 —— 渲染层拿到的就是可直接落进输入框的值。
   */
  'document:update-sharing-access': {
    args: [payload: { id: number; isSetPassword: boolean; password?: string }]
    return: DocumentSharingAccess
  }
  /**
   * 探测飞书通道：lark-cli 在不在、会以什么身份推、用户身份是否已登录。
   *
   * 单独一条通道而不是塞进「推送」里：身份决定了**推送成功的含义**（见
   * `FeishuChannelStatus.identity` 的说明）—— 以应用身份建出来的文档，用户打开会看到
   * 「没有权限访问」。这个信息必须在动手之前就摆在界面上，而不是等失败或等用户点开链接。
   */
  'document:feishu-status': {
    args: []
    return: FeishuChannelStatus
  }
  /**
   * 切换 lark-cli 的应用身份：用 appId / appSecret 跑一次 `lark-cli config init`。
   *
   * 与「在终端里手动执行 config init 再输入两个串」完全等价，只是把 secret 走 stdin
   * 交给 CLI（不进 argv，避免出现在 `ps` 的输出里）。
   *
   * 成败看 `ok`，**不要只看 reject**：凭据填错时主进程会正常返回 `ok:false`，
   * 并把 `~/.lark-cli/config.json` 回滚成调用前的那一份（`restored` 说明回滚是否成功）。
   * 这是必须的 —— CLI 是「先写盘后校验」，不回滚就会用一份坏凭据顶掉原本能用的应用。
   */
  'document:feishu-config-init': {
    args: [payload: { appId: string; appSecret: string }]
    return: FeishuConfigInitResult
  }
  /**
   * 发起 lark-cli 的登录授权，取回需要用户在浏览器里打开的链接。
   *
   * 对应终端里的 `lark-cli auth login --scope "docx:document:readonly"`，但那一条会
   * **阻塞到用户在浏览器里点完授权**。应用里不能这么挂，所以拆成两半：
   * 这条立刻返回 `verificationUrl`，同时主进程在后台起一个等待中的子进程，
   * 界面随后轮询 `document:feishu-login-status` 得知结果。
   *
   * 已有一次等待中的授权时返回**同一条链接**（不新起一轮，否则用户刚才打开的页面作废）。
   */
  'document:feishu-login-start': {
    args: []
    return: FeishuLoginStartResult
  }
  /**
   * 读取登录授权的进展（界面在等待期间轮询，建议 1.5 秒一次）。
   *
   * `state === 'success'` 的判据是 `lark-cli auth status` 里 user 身份可用 ——
   * 不是「后台那条命令跑完了」，见 `FeishuLoginStatus` 的说明。
   */
  'document:feishu-login-status': {
    args: []
    return: FeishuLoginStatus
  }
  /**
   * 取消当前这次登录授权（用户点了「取消等待」）。
   *
   * 会**杀掉**主进程里那条阻塞等待的子进程（否则它会一直轮询飞书到 device code 过期），
   * 并清掉会话 —— 于是下次 `feishu-login-start` 会拿到一条新链接，
   * 而不是把用户刚刚放弃的那条再交回给他。
   */
  'document:feishu-login-cancel': {
    args: []
    return: void
  }
  /**
   * 把文档源码推送到飞书云文档。
   *
   * 三种走向：`targetUrl` 有值 → 覆盖那一篇的正文；记账里已绑定且未 `forceNew` →
   * 更新同一篇（链接不变）；否则新建一篇。
   *
   * 正文里的本地图片会先用**与自建服务通道同一套**机制传上图床并替换地址（见
   * `online-feishu.ts` 文件头的取舍说明），结果在返回体的 `images` 里。
   * 返回体的 `warnings` 是本地对「身份 + 授权结果」的判读（面向用户，可直接展示），
   * `serverWarnings` 则是服务端对本次写入的技术性告警。
   */
  'document:publish-feishu': {
    args: [payload: {
      documentId: string
      content: string
      title?: string
      fallbackTitle?: string
      /** 指定已有的飞书文档链接 / token（只覆盖正文，不改标题） */
      targetUrl?: string
      forceNew?: boolean
      /** false = 正文由渲染层自己落库（它持有编辑代数），主进程不再写一次 */
      persistRewrittenContent?: boolean
    }]
    return: FeishuPublishResult
  }
  /**
   * 空跑一次推送：打印真实会发出的请求，但不产生任何副作用。
   *
   * 存在的理由是**试错成本**：bot-only 状态下真跑一次会建出一篇用户打不开的文档，
   * 而「会以什么身份、发到哪一篇」恰好是可以离线回答的。
   */
  'document:feishu-dry-run': {
    args: [payload: {
      documentId: string
      content: string
      title?: string
      fallbackTitle?: string
      targetUrl?: string
      forceNew?: boolean
    }]
    return: FeishuDryRunResult
  }
  /** 读取本地文档与飞书文档的绑定；从未推送过返回 null。 */
  'document:get-feishu-share': {
    args: [documentId: string]
    return: DocumentFeishuShare | null
  }
  /**
   * 解除本地文档与飞书文档的绑定（只删本地记账）。
   *
   * 刻意不删线上的飞书文档：那是用户可能已经发给别人的云文档，删掉是不可逆的破坏，
   * 而本应用当前也**没有**对应权限（实测缺 `drive:drive` / `space:document:delete`）。
   * 「忘记这条绑定」与「删掉那篇文档」是两件事，这里只做前者。
   */
  'document:unbind-feishu-share': {
    args: [documentId: string]
    return: boolean
  }
  /* --------------------------------------------------------- requirements */
  /**
   * 需求列表（跨项目）。
   *
   * 每条需求带上它绑定的全部会话（实时解析标题 / 项目名 / 归档状态），
   * 因此列表页可以直接展示「这一条需求涉及哪几个项目的哪几个会话」，
   * 不需要再按需求逐条发请求。
   */
  'requirement:list': {
    args: []
    return: RequirementRecord[]
  }
  'requirement:get': {
    args: [id: string]
    return: RequirementRecord | null
  }
  'requirement:create': {
    args: [draft?: RequirementDraft]
    return: RequirementRecord
  }
  /** 只更新传入的字段；未传的保持原值（详情面板按字段防抖保存） */
  'requirement:update': {
    args: [id: string, draft: RequirementDraft]
    return: RequirementRecord | null
  }
  /** 删除需求（连同会话 / 文档绑定行）；不触碰任何 agent 会话与文档 */
  'requirement:delete': {
    args: [id: string]
    return: boolean
  }
  /** 批量把会话绑定到需求（已绑定的静默跳过） */
  'requirement:bind-sessions': {
    args: [id: string, sessionIds: string[]]
    return: RequirementRecord | null
  }
  /** 解绑单个会话（只删绑定关系） */
  'requirement:unbind-session': {
    args: [id: string, sessionId: string]
    return: RequirementRecord | null
  }
  /**
   * 「绑定会话」的候选列表：全项目、含已归档，按页签（未归档 / 已归档）+ 关键字
   * 在服务端分页。传入 requirementId 时，已绑定的会话会标 `bound: true`。
   */
  'requirement:list-candidate-sessions': {
    args: [query?: RequirementCandidateSessionQuery]
    return: RequirementCandidateSessionPage
  }
  /** 批量关联「文档-写作」的文档到需求（已关联的静默跳过） */
  'requirement:bind-documents': {
    args: [id: string, documents: Array<{ documentId: string; spaceId?: string }>]
    return: RequirementRecord | null
  }
  /** 取消关联单篇文档（只删绑定关系） */
  'requirement:unbind-document': {
    args: [id: string, documentId: string]
    return: RequirementRecord | null
  }
  /** 「关联文档」的候选列表：文档库全部文档，按空间分组 */
  'requirement:list-candidate-documents': {
    args: [requirementId?: string]
    return: RequirementCandidateDocumentGroup[]
  }
  /**
   * 新增需求附件（正文粘贴的截图 / 「+」添加的本地文件）。
   *
   * 文件本体以 base64 上来，主进程落到 `<应用数据目录>/requirement-attachments/<需求 id>/`；
   * 返回的是**整条需求记录**，界面据此一次性刷新附件列表与 updatedAt。
   */
  'requirement:add-attachment': {
    args: [id: string, input: RequirementAttachmentInput]
    return: RequirementRecord | null
  }
  /** 删除单条附件（元信息 + 磁盘文件） */
  'requirement:remove-attachment': {
    args: [id: string, attachmentId: string]
    return: RequirementRecord | null
  }
  /* --------------------------------------------------------------- music */
  /**
   * 官方推荐列表（线上表 8ForgeAi_md_music）。
   *
   * 返回的是结果对象而不是裸数组：接口不通时会退回内置的 8 首，
   * `source` / `message` 让界面能说清「现在是兜底数据、原因是什么」。
   */
  'music:list-official': {
    args: []
    return: OfficialMusicResult
  }
  /** 我的音乐列表（本机 SQLite：agents/sql-DB/music.sqlite） */
  'music:list-mine': {
    args: []
    return: MyMusicRecord[]
  }
  /**
   * 把官方曲目加入我的音乐。
   * 返回 true=新增成功，false=本来就在里面（或参数不完整）。
   */
  'music:add-mine': {
    args: [track: { trackKey: string; name: string; artist: string; url: string }]
    return: boolean
  }
  /**
   * 用户自定义新增我的音乐（面板里的「添加」）。
   *
   * 两种模式共用一条通道，由入参 `origin` 决定主进程怎么落盘：
   *  - `url`：地址原样入库；
   *  - `file`：`sourcePath` 指向用户选中的本地音频，主进程复制进
   *    `<应用根目录>/music/` 后把 `forge-music://local/<文件名>` 入库。
   *
   * 之所以不拆成两条通道：调用方（添加弹窗）只是「提交一份表单」，
   * 校验与落盘都应发生在同一处，失败时也只面对一种返回结构。
   */
  'music:add-mine-custom': {
    args: [input: MyMusicAddInput]
    return: MyMusicAddResult
  }
  /**
   * 编辑我的音乐里「用户自己手动添加」的一条。
   *
   * 从官方推荐「应用」过来的记录不支持编辑（主进程会拒绝）：
   * 它引用的是线上表里的曲目，改名 / 换源会让两边脱节。
   *
   * 返回结构与新增一致（`{ ok, message, record }`），界面据 `ok` 决定关闭弹窗还是就地提示。
   */
  'music:update-mine': {
    args: [id: number, input: MyMusicUpdateInput]
    return: MyMusicAddResult
  }
  /** 从我的音乐移除一条（按 SQLite 行 id）；返回被删条数。 */
  'music:remove-mine': {
    args: [id: number]
    return: number
  }
  /** 批量移除；返回实际删掉的条数。 */
  'music:remove-mine-batch': {
    args: [ids: number[]]
    return: number
  }
}

export interface BridgeEventMap {
  'bridge:main-message': string
  /** App 更新安装脚本输出与下载进度 */
  'bridge:update-install-progress': AppUpdateInstallProgress
  /** 主进程即将重启应用（界面切到「正在重启」状态，避免看起来像闪退） */
  'bridge:restarting': AppRestartingPayload
  /** 用户点击系统通知后由主进程回传目标页面 */
  'bridge:system-notification-clicked': AppSystemNotificationClickPayload
  /**
   * 真正要推送系统通知但通知权限未开启时，由主进程请求渲染层弹出权限引导弹窗。
   * 权限判断统一收敛在主进程通知接口（bridge:show-system-notification）内，不再在启动时检查。
   */
  'bridge:system-notification-permission-required': void
  /** 环境依赖检测实时进度（启动蒙层展示校验阶段文案与进度） */
  'bridge:env-dependency-check-progress': EnvDependencyCheckProgress
  /** 主进程请求展示模型运行中关闭确认弹窗 */
  'bridge:confirm-close-with-agent-busy': void
  /** 主窗口进入 / 退出 macOS 全屏 */
  'bridge:window-full-screen-changed': AppWindowFullScreenChangePayload
  'bridge:browser-open-new-tab': AppBrowserOpenNewTabPayload
  'agent:webview-control-request': AgentWebviewControlRequestPayload
  'agent:webview-control-response': AgentWebviewControlResponsePayload
  'agent:terminal-control-request': AgentTerminalControlRequestPayload
  'agent:terminal-control-response': AgentTerminalControlResponsePayload
  'agent:sidebar-control-request': AgentSidebarControlRequestPayload
  'agent:sidebar-control-response': AgentSidebarControlResponsePayload
  /** 运行时 SSE 等价推送：payload 与 events.jsonl / SSE data 字段一致 */
  'agent:runtime-event': RuntimeEvent
  /** Agent 工具执行审批请求 */
  'agent:approval-requested': AgentApprovalRequestPayload
  /** 系统内置 MCP 异步初始化完成，通知设置页重新加载列表 */
  'agent:mcp-servers-changed': void
  /**
   * 「清除缓存」后台删库完成：磁盘空间已真正归还。
   *
   * 清理接口先返回（不阻塞界面），旧库文件的删除在后台进行；完成后推送一次残留规模，
   * 渲染层据此把「正在后台释放」收敛为最终结果。
   */
  'agent:cache-clear-disk-released': CacheClearLogsResidual
  /** 独立代码审查的模型思考、MCP 工具与文本流 */
  'agent:code-review-progress': AgentCodeReviewProgressEvent
  /** 「备份全部数据 / 导入所有数据」的实时进度（打包、压缩、解压、替换） */
  'agent:data-backup-progress': DataBackupProgress
  /** 工作流运行进度（节点开始/完成时推送） */
  'workflow:run-progress': WorkflowRunProgress
  /**
   * 工作流库被 AI 工具改动（新建 / 修改 / 删除），渲染层据此重读侧边栏列表。
   * 只重读列表，不替换当前画布 —— 那上面可能有用户未保存的改动。
   */
  'workflow:library-changed': WorkflowLibraryChange
  /** 嵌入式终端输出 */
  'terminal:output': TerminalOutputEvent
  /** 嵌入式终端退出 */
  'terminal:exit': TerminalExitEvent
  /** 定时任务创建、编辑、删除或执行状态变化 */
  'scheduled-tasks:changed': ScheduledTasksChangedPayload
  /** 定时任务中的 Agent Prompt 动作成功完成 */
  'scheduled-tasks:agent-prompt-completed': ScheduledTaskAgentPromptCompletedPayload
  /** 文档 AI 助手的流式进度（思考 / 正文增量） */
  'document:chat-progress': DocumentChatProgressEvent
  /**
   * 文档库在**本窗口之外**被改动了（Ai-agent 的 create_document / update_document /
   * delete_document 工具直接写库）。
   *
   * 文档面板自己改库时会在本地同步 tree / 正文，拿不到也不需要这条事件；
   * 而 Agent 是在主进程写库的，面板不会知道，于是会出现「AI 说建好了、左侧目录里却没有」。
   * 收到后只做一件事：重新拉一次目录树（见 DocumentPanel）。
   */
  'document:library-changed': DocumentLibraryChangePayload
  /**
   * 主进程要求截图浮层开始一次截图流程。
   *
   * 浮层窗口是在首次截图时才创建的，因此「谁来截」这件事必须在创建之后
   * 再通知一次渲染层；否则渲染层挂载时拿不到这次请求，会停在一个空浮层上。
   */
  'screenshot:request': ScreenshotRequestPayload
  /** 截图任务（提取文字 / AI翻译）的流式增量（打字机效果），最终结果仍走 task-result。 */
  'screenshot:task-progress': ScreenshotTaskProgressPayload
  /** 截图任务（提取文字 / AI翻译）结果或失败信息回推给浮层。 */
  'screenshot:task-result': ScreenshotTaskResultPayload
  'screenshot:task-error': string
  /** 「问AI」正在跑的工具（卡片上显示「正在执行 read_file…」这类提示）。 */
  'screenshot:task-activity': ScreenshotTaskActivityPayload
  /** 主进程推给截图编辑器窗口的「这次要画哪张图」。 */
  'screenshot:editor-request': ScreenshotEditorRequestPayload
  /**
   * 编辑器里的 ⌘Z（主进程拦下来的那一下，见 editor.ts 的 `installUndoShortcut`）。
   *
   * 为什么不靠渲染层的 keydown：macOS 上应用的 Edit → Undo **菜单加速键**先于页面
   * `keydown` 生效，那一下会被菜单吃掉（页面的监听根本收不到），表现为「⌘Z 没反应」。
   * 主进程用 `before-input-event` 拦下来、再回推给编辑器，撤回才稳定可用。
   */
  'screenshot:editor-undo': void
  /**
   * 滚动截屏工具栏的进度回推（已捕获帧数 / 是否触达上限）。
   *
   * 只发给滚动截屏自己那扇预览窗口，不走渲染层的全局事件总线。
   */
  'screenshot:scroll-progress': {
    frames: number
    limitReached?: boolean
    /**
     * 刚才有一帧因为「滚动太快、和已有内容对不上」被丢弃。
     *
     * 存在这个字段是因为丢帧是**静默**的：用户只会看到长图中间少了一段，却不知道为什么、
     * 也不知道该怎么做。前端据此显示一条「慢一点」的提示。不做成计数，只做布尔：
     * 用户要的是「我该慢一点」这个结论，不是「丢了 7 帧」这个数字。
     */
    tooFast?: boolean
  }
}

export type BridgeInvokeChannel = keyof BridgeInvokeMap
export type BridgeEventChannel = keyof BridgeEventMap

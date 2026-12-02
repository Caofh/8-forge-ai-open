export type AgentProtocol = 'openai' | 'anthropic'

export type AgentTrustDepth = 'ask' | 'full'

/** 核心 agent 运行模式：8-forge-ai 为内置对话式 agent；codex-cli / claude-cli 为外部 CLI agent。 */
export type CoreAgentMode = '8-forge-ai' | 'codex-cli' | 'claude-cli'

export const DEFAULT_CORE_AGENT: CoreAgentMode = '8-forge-ai'

export const CORE_AGENT_MODES: { id: CoreAgentMode; label: string; description: string }[] = [
  {
    id: '8-forge-ai',
    label: '8-forge-ai（默认）',
    description: '内置对话式 AI agent，提供工作流、会话、工具调用等全部能力。',
  },
  {
    id: 'codex-cli',
    label: 'codex-cli',
    description: '在本机终端内运行 codex CLI，由下方输入框驱动终端操作。',
  },
  {
    id: 'claude-cli',
    label: 'claude code-cli',
    description: '在本机终端内运行 Claude Code CLI，由下方输入框驱动终端操作。',
  },
]

/** 校验并归一化一个 core agent 运行模式值，非法值返回 undefined。 */
export function normalizeCoreAgent(value: unknown): CoreAgentMode | undefined {
  if (value === '8-forge-ai' || value === 'codex-cli' || value === 'claude-cli') {
    return value
  }
  return undefined
}

/**
 * 解析当前项目的有效 core agent 运行模式。
 * 优先级：项目级覆盖 > 全局默认 > 系统默认（8-forge-ai）。
 */
export function resolveProjectCoreAgent(
  project: Pick<WorkspaceProject, 'coreAgent'> | null | undefined,
  config: Pick<AgentConfig, 'coreAgent'> | null | undefined,
): CoreAgentMode {
  const projectMode = normalizeCoreAgent(project?.coreAgent)
  if (projectMode) return projectMode
  const globalMode = normalizeCoreAgent(config?.coreAgent)
  if (globalMode) return globalMode
  return DEFAULT_CORE_AGENT
}

export type ModelReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const DEFAULT_MODEL_CONTEXT_LENGTH = 1000000

export interface ModelProfile {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  modelId: string
  protocol: AgentProtocol
  contextLength?: number
  reasoningEffort?: ModelReasoningEffort
  /** JSON object merged into the provider request body. */
  requestParams?: string
}

export interface AgentConfig {
  models: ModelProfile[]
  activeModelId: string
  /** 全局提示词：会注入到所有对话的系统提示中 */
  globalPrompt?: string
  /** 全局启用的 Skill 目录 id 列表 */
  enabledSkillIds?: string[]
  /** 百度搜索 Cookie（从已登录浏览器导出），用于减少验证码/限流 */
  baiduSearchCookie?: string
  /**
   * 是否在助手回答下方显示「追问建议」（豆包式的推断按钮）。
   *
   * 缺省视为开启：这是一层纯增量的交互，用户没表态就按可用处理；
   * 但它每轮要额外调用一次模型，因此必须留一个开关，让在意成本的人能关掉。
   */
  followUpSuggestions?: boolean
  /** 核心 agent 运行模式：8-forge-ai（默认） | codex-cli | claude-cli */
  coreAgent?: CoreAgentMode
}

export interface ExternalModelConfigCandidate {
  id: string
  source: string
  sourcePath: string
  name: string
  baseUrl: string
  apiKey: string
  modelId: string
  protocol: AgentProtocol
}

export interface ExternalModelConfigSourceScan {
  id: string
  label: string
  path: string
  exists: boolean
  candidateCount: number
}

export interface ExternalModelConfigScanResult {
  sources: ExternalModelConfigSourceScan[]
  candidates: ExternalModelConfigCandidate[]
}

/** @deprecated Legacy flat config kept for migration only */
export interface LegacyAgentConfig {
  baseUrl?: string
  apiKey?: string
  modelId?: string
  protocol?: AgentProtocol
}

export function createModelProfile(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: crypto.randomUUID(),
    name: '',
    baseUrl: 'https://api.openai.com',
    apiKey: '',
    modelId: '',
    protocol: 'openai',
    contextLength: DEFAULT_MODEL_CONTEXT_LENGTH,
    reasoningEffort: 'off',
    requestParams: '',
    ...overrides,
  }
}

export function parseModelRequestParams(model: ModelProfile): Record<string, unknown> {
  const text = model.requestParams?.trim()
  if (!text) return {}
  const parsed = JSON.parse(text) as unknown
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('Model request params must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

export function modelReasoningEffortParam(model: ModelProfile): string | undefined {
  if (!model.reasoningEffort || model.reasoningEffort === 'off') return undefined
  return model.reasoningEffort
}

export function getActiveModel(config: AgentConfig): ModelProfile | null {
  if (!config.models.length) return null
  return config.models.find((m) => m.id === config.activeModelId) ?? config.models[0]
}

export function modelDisplayName(model: ModelProfile): string {
  return model.name.trim() || model.modelId.trim() || model.id
}

/**
 * 截图浮层可执行的任务。
 *
 * - `ocr`：把截图里的文字提取成纯文本；
 * - `translate`：把截图里的文字翻译成目标语言。目标语言由面板上的下拉框指定
 *   （见 shared/agents/screenshot-languages.ts），**默认简体中文**；
 *   选「自动选择」时才回到「按内容判断方向」（中文→英文、其它→简体中文）；
 * - `ask`：临时问 AI。输入是**用户自己写的一句话**（面板里自动预填原文，可改），
 *   可附带**一张或多张**图片（本次截图，以及用户在面板里连续粘贴的截图，张数不限）。
 *   与另外两个任务的差别不只在提示词：它不落库、不进任何会话，
 *   只是一次性的问答（见 electron/agents/service.ts 的 runAskTask）。
 */
export type AgentScreenshotTask = 'ocr' | 'translate' | 'ask'

/**
 * 截图任务结果。
 *
 * `provider` 与「AI 翻译」保持同一口径：`ai` 表示结果由当前激活的大模型产出，
 * 因此调用方可以据此区分「模型没配好」与「模型答非所问」两类失败。
 */
export interface AgentScreenshotTaskResult {
  text: string
  provider: 'ai' | 'baidu'
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  models: [createModelProfile({ name: 'Default', modelId: 'gpt-4o-mini' })],
  activeModelId: '',
  coreAgent: DEFAULT_CORE_AGENT,
}

DEFAULT_AGENT_CONFIG.activeModelId = DEFAULT_AGENT_CONFIG.models[0].id

/** slash 命令选中的 Skill / MCP / 工作流 / 文档 标签，持久化到消息里用于历史渲染（file 以附件形式存在） */
/**
 * 「文档」标签对应的库文件位置。
 *
 * 文档正文存在 SQLite 里、不在工作区，模型的 read_file 读不到。给模型这份位置信息，
 * 它就能在需要时用 run_command 自己回查（尤其是正文在历史轮次里被省略之后）。
 *
 * 目录由主进程按当前运行环境解析（线上 ~/8-forge-ai、本地开发 ~/8-forge-ai-dev），
 * 独立文档窗口还会指回主实例的 sql-DB，所以渲染层不能自己拼这段路径。
 */
export interface SlashChipStorage {
  /** 库文件所在目录的绝对路径 */
  dir: string
  /** 库文件名（documents.sqlite） */
  fileName: string
  /** 展示用目录（用户主目录替换成 ~），可直接粘进终端执行 */
  displayDir: string
}

export interface SlashChipMeta {
  kind: 'skill' | 'mcp' | 'workflow' | 'document' | 'session'
  id: string
  label: string
  /** 内部标识，用于区分同类多个标签 */
  key: string
  /** 是否为项目级（skill 专用） */
  scope?: 'global' | 'project'
  /**
   * 引入的内容快照：文档正文 / 工作流结构摘要 / 会话记录全文。
   *
   * 工作流、文档、会话都是应用内数据，模型没有工具能自己读到（read_file 只认工作区路径），
   * 所以在用户选中时就把内容快照进 chip，发送时随消息一起交给模型。
   */
  content?: string
  /** 引入内容的物理存储位置（目前只有「文档」标签有） */
  storage?: SlashChipStorage
  /** 会话标签所属项目名：会话记录快照的 header 里已经写过，这里留一份供历史标签展示 */
  projectName?: string
  /** 会话标签所属项目路径（同上，供提示词与标签悬浮可见） */
  projectRootPath?: string
}

/**
 * 把单个标签摊平成纯对象。
 *
 * 标签存放在 Vue 的 ref / reactive 里，读出来是响应式 Proxy，**嵌套**字段（storage）
 * 同样是 Proxy。顶层 `{...chip}` 只能摊平第一层，Proxy 走不了结构化克隆，
 * 经 IPC（agent:send-message 等）时就会抛 “An object could not be cloned.”。
 * 凡是把标签交给主进程之前，都必须先过这里。
 */
export function toPlainSlashChipMeta(chip: SlashChipMeta): SlashChipMeta {
  return {
    kind: chip.kind,
    id: chip.id,
    label: chip.label,
    key: chip.key,
    ...(chip.scope ? { scope: chip.scope } : {}),
    ...(chip.content !== undefined ? { content: chip.content } : {}),
    ...(chip.storage
      ? {
          storage: {
            dir: chip.storage.dir,
            fileName: chip.storage.fileName,
            displayDir: chip.storage.displayDir,
          },
        }
      : {}),
    ...(chip.projectName ? { projectName: chip.projectName } : {}),
    ...(chip.projectRootPath ? { projectRootPath: chip.projectRootPath } : {}),
  }
}

/** 批量摊平 slash 标签（undefined / 空数组原样返回，保持「未携带」与「清空」的语义区别） */
export function toPlainSlashChips(chips: SlashChipMeta[] | undefined): SlashChipMeta[] | undefined {
  if (!chips?.length) return chips
  return chips.map(toPlainSlashChipMeta)
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  /** 模型思考过程（推理模型），持久化于会话 */
  reasoning?: string
  createdAt: string
  toolRuns?: ToolRun[]
  attachments?: MessageAttachment[]
  /** 本轮对话产生的文件改动 diff（快照对比或工具 patch） */
  fileChanges?: FileChangeRecord[]
  tokenUsage?: TokenUsage
  /** slash 命令选中的 Skill / MCP 标签，发送时合并进 content 供模型使用，同时持久化用于历史 tag 渲染 */
  slashChips?: SlashChipMeta[]
  /** 本轮任务耗时（毫秒，含模型超时重试与退避等待）；仅助手消息在回合结束后写入 */
  durationMs?: number
  /** 本轮任务实际发起的模型调用轮数（工具循环的 iteration 数）；仅助手消息写入 */
  modelRounds?: number
  /**
   * 本轮被用户中途干预过的记录（补充提示词 / 立即结束）；仅助手消息写入。
   *
   * 为什么挂在助手消息上：这两个动作都发生在「模型正在跑」的中间态，用户是在
   * 一次正常提问**之后**追加了要求或强行收口，因此结论属于这一轮的回答。
   * 回合结束后据此在消息上打一个特殊 tag，让人回看时知道
   * 「这条结论不是自然跑完的，中途被改过要求 / 被要求收尾」。
   */
  turnIntervention?: TurnInterventionRecord
  /**
   * 这条回答的「追问建议」（豆包式推断按钮）。
   *
   * 由模型在回合结束后单独推断（不阻塞回合本身），落盘后历史回放直接可见，
   * 用户点一下即把它当一条新消息发出去。空数组 / 缺省都表示「没有建议」。
   */
  followUps?: FollowUpSuggestion[]
}

/** 一条追问建议：文案即用户点下时原样发出的那句话。 */
export type FollowUpSuggestion = string

export interface TurnSupplementRecord {
  /** 用户补充的原文；只贴了截图没写字时为空串 */
  text: string
  /** 随这条补充一起下发的截图数量（截图本身不重复存进消息） */
  imageCount: number
  /** 提交时刻（ISO 字符串） */
  createdAt: string
}

/**
 * 一次回合里用户对「正在进行的工作」做的干预。
 *
 * 与「停止」（abortMessage）刻意区分：停止会作废整轮、用户拿不到任何结论，
 * 这里两个动作都保留已做完的部分 —— 但它们都意味着这一轮**不是自然结束**的，
 * 因此需要留痕：用户回看时能分辨「模型自己跑完」和「我中途让它收尾」。
 */
export interface TurnInterventionRecord {
  /** 本轮投递过的补充提示词，按提交顺序排列（可多次） */
  supplements: TurnSupplementRecord[]
  /** 是否点过「立即结束」（模型直接收尾给结论，不再继续工具循环） */
  finishNow: boolean
  /** 「立即结束」的提交时刻（ISO 字符串）；未点过时为空串 */
  finishedAt: string
}

export interface TokenUsage {
  inputTokens?: number
  outputTokens?: number
}

export type MessageAttachmentKind = 'image' | 'file' | 'code-review'

export interface MessageAttachment {
  id: string
  kind: MessageAttachmentKind
  name: string
  mimeType: string
  /** base64 encoded payload */
  data: string
  /** decoded text for text-like files */
  textContent?: string
  /** 原始本地文件的绝对路径；仅由本地文件读取工具提供，普通上传附件没有该字段 */
  filePath?: string
  /** 原始本地文件所属工作区根目录 */
  rootPath?: string
  size: number
}

export interface ToolRun {
  name: string
  input: string
  output: string
}

export interface FileChangeRecord {
  filePath: string
  patch: string
}

export interface ChatResult {
  content: string
  reasoning?: string
  toolRuns?: ToolRun[]
  fileChanges?: FileChangeRecord[]
  /** 本轮通过文件写入/替换工具明确触达的文件路径，用于过滤本轮 diff 展示 */
  touchedFilePaths?: string[]
  tokenUsage?: TokenUsage
  /** 本次调用实际发起的模型请求轮数（工具循环轮次）；未发生轮次回调时省略 */
  modelRounds?: number
  /** 本次调用耗时（毫秒，含超时重试与退避等待）；由重试包装层回填 */
  durationMs?: number
  /**
   * 本轮被用户中途干预过的记录（补充提示词 / 立即结束）。
   *
   * 由 turn-runner 在回合成功时从投递箱的留痕账本取走并回填；
   * 没有开新字段 —— 自然跑完的回合这里是 undefined。
   */
  turnIntervention?: TurnInterventionRecord
}

export interface ProjectCommonPrompt {
  id: string
  name: string
  content: string
  createdAt: string
  updatedAt: string
}

/**
 * 左侧项目列表中的用户自定义分组。
 * 项目通过 WorkspaceProject.groupId 归属到某个分组；未设置时展示在「未分组」区域。
 */
export interface ProjectGroup {
  id: string
  name: string
  createdAt: string
  updatedAt: string
}

export interface WorkspaceProject {
  id: string
  name: string
  /** 所属项目分组 id；未设置或分组已不存在时展示为未分组项目 */
  groupId?: string
  /** 项目工作区根目录，工具 pwd / run_command 的默认 cwd */
  rootPath: string
  /** 是否为 Git worktree 派生出的永久工作树项目 */
  isWorktree?: boolean
  /** worktree 来源项目 id */
  worktreeSourceProjectId?: string
  /** worktree 来源项目路径 */
  worktreeSourceRootPath?: string
  /** 项目详细描述（可选） */
  description?: string
  /** 启用的项目内 Skill（.agents/skills/），默认不启用 */
  enabledSkillIds?: string[]
  /** 项目级自定义 Prompt：会追加到该项目所有 session 的模型系统提示中 */
  customPrompt?: string
  /** 项目级长期记忆：每次模型调用都会注入，模型也可通过工具持续更新 */
  memory?: string
  /** 项目预置任务 */
  presetTasks?: ProjectPresetTask[]
  /** 项目级常用提示词，可追加到任意会话输入框 */
  commonPrompts?: ProjectCommonPrompt[]
  /** 项目级核心 agent 运行模式覆盖；未设置时继承全局默认 */
  coreAgent?: CoreAgentMode
  createdAt: string
  updatedAt: string
}

export interface GitTreeProjectSummary {
  projectId: string
  name: string
  rootPath: string
  isRepo: boolean
  currentBranch: string
  aheadCount: number
  hasChanges: boolean
  /** 所属项目分组 id；与 agent 模块左侧项目列表共用同一份分组数据 */
  groupId?: string
}

export interface GitTreeCommit {
  hash: string
  shortHash: string
  subject: string
  author: string
  date: string
  parents: string[]
  refs: string[]
  graph: string
  graphLines?: string[]
  isGraphLine?: boolean
}

export interface GitTreeCommitMark {
  id: string
  projectId: string
  commitHash: string
  color: string
  /** 备注内容，可空 */
  remark?: string
  createdAt: string
}

export interface GitTreeStatusItem {
  path: string
  status: string
}

export interface GitTreeWorkspaceFile {
  path: string
  status: string
  stagedStatus: string
  worktreeStatus: string
  isBinary?: boolean
}

export interface GitTreeCommitterIdentity {
  name: string
  email: string
  display: string
}

export interface GitTreeWorkspaceStatusResult {
  files: GitTreeWorkspaceFile[]
  committer?: GitTreeCommitterIdentity | null
  /** Git 正在合并且存在冲突时，.git/MERGE_MSG 中的提交模板。 */
  mergeMessage?: string
}

export interface GitTreeWorkspaceFilePatchResult {
  filePath: string
  patch: string
}

export interface GitTreeWorkspaceHunkDiscardOptions {
  filePath: string
  hunkPatch: string
}

export interface GitTreeWorkspaceFileActionResult {
  filePath: string
  message: string
  summary: GitTreeProjectSummary
}

export interface GitTreeWorkspaceCommitOptions {
  message: string
  filePaths: string[]
  shouldPush?: boolean
  bypassHooks?: boolean
  amend?: boolean
}

export interface GitTreeWorkspaceCommitResult {
  commit: string
  pushed: boolean
  branch: string
  summary: GitTreeProjectSummary
  message: string
}

export interface GitTreeStashItem {
  ref: string
  index: number
  branch: string
  message: string
  subject: string
}

export interface GitTreeStashListResult {
  stashes: GitTreeStashItem[]
}

export interface GitTreeStashDetailResult {
  stash: GitTreeStashItem | null
  patch: string
}

export interface GitTreeStashCreateOptions {
  message?: string
  filePaths: string[]
}

export interface GitTreeStashCreateResult {
  stash: GitTreeStashItem | null
  message: string
  summary: GitTreeProjectSummary
}

export interface GitTreeStashApplyOptions {
  ref: string
  dropAfterApply?: boolean
}

export interface GitTreeStashApplyResult {
  ref: string
  message: string
  summary: GitTreeProjectSummary
}

export interface GitTreeStashDropOptions {
  ref: string
}

export interface GitTreeStashDropResult {
  ref: string
  message: string
  summary: GitTreeProjectSummary
}

export interface GitTreeFileChange {
  filePath: string
  status: string
  additions: number
  deletions: number
}

export type GitTreeSearchField = 'all' | 'message' | 'sha' | 'branch' | 'path' | 'content' | 'author'

export interface GitTreeSearchOptions {
  query: string
  field: GitTreeSearchField
  remoteScope?: string
  dateFrom?: string
  dateTo?: string
  limit?: number
  maxCommits?: number
}

export interface GitTreeSearchSnippet {
  filePath: string
  type: 'path' | 'content'
  text: string
}

export interface GitTreeSearchResult extends GitTreeCommit {
  matchedFields: string[]
  matchedFiles: GitTreeFileChange[]
  snippets: GitTreeSearchSnippet[]
}

export interface GitTreeSearchResponse {
  results: GitTreeSearchResult[]
}

/**
 * 两点筛查选择器的 commit 检索条件。
 * 只按关键字匹配完整历史（提交信息 / 短 hash / 作者 / 分支），不扫描路径与内容。
 */
export interface GitTreeCommitRefSearchOptions {
  /** 空关键字时返回最新的一页候选 */
  keyword?: string
  /** 返回条数上限 */
  limit?: number
  /** 参与匹配的最大历史扫描条数 */
  maxCommits?: number
}

export interface GitTreeBranchNode {
  name: string
  children: GitTreeBranchNode[]
}

export interface GitTreeData {
  projectId: string
  rootPath: string
  currentBranch: string
  localBranches: string[]
  remoteBranches: string[]
  branches: GitTreeBranchNode[]
  commits: GitTreeCommit[]
  statusItems?: GitTreeStatusItem[]
  selectedCommit?: GitTreeCommit | null
  selectedCommitFiles?: GitTreeFileChange[]
  selectedFilePatch?: string
  isRepo: boolean
  /** 每个提交的文件变更列表，首次加载时批量拉取 */
  commitFilesMap?: Record<string, GitTreeFileChange[]>
  /** 每个提交第一个文件的 patch，首次加载时批量拉取，点击提交时直接从缓存秒出 */
  commitPatchMap?: Record<string, { filePath: string; patch: string }>
}

export interface GitTreeCommitLogResult {
  commits: GitTreeCommit[]
  selectedCommit: GitTreeCommit | null
  hasMore: boolean
  nextPage: number
  /** 当前提交窗口上方是否还有更新的 commit，可用于围绕某个历史 commit 的双向加载 */
  hasMoreBefore?: boolean
  /** 当前提交窗口在完整历史里的起始真实 commit 下标 */
  windowStartIndex?: number
  /** 当前提交窗口在完整历史里的结束真实 commit 下标（不包含） */
  windowEndIndex?: number
  /** 「两点筛查」时两个端点解析出的完整 commit hash（未解析出时为空串） */
  fromResolvedHash?: string
  toResolvedHash?: string
}

export interface GitTreeCommitMetaResult {
  selectedCommit: GitTreeCommit | null
}

export interface GitTreeCommitFilesResult {
  selectedCommitFiles: GitTreeFileChange[]
}

export interface GitTreeCommitSelectedFilePathResult {
  selectedFilePath: string
}

export interface GitTreeCommitPatchResult {
  selectedFilePatch: string
}

export interface GitTreeCurrentBranchResult {
  currentBranch: string
}

export interface GitTreeLocalBranchesResult {
  localBranches: string[]
  branches?: GitTreeBranchNode[]
}

export interface GitTreeRemoteBranchesResult {
  remoteBranches: string[]
}

export interface GitTreeBranchUpstreamResult {
  branch: string
  upstream: string
  ahead: number
  behind: number
}

export interface GitTreeAllBranchUpstreamResult {
  items: GitTreeBranchUpstreamResult[]
}

export interface GitTreeSetBranchUpstreamOptions {
  branch: string
  upstream: string
}

export interface GitTreeSetBranchUpstreamResult {
  branch: string
  upstream: string
  message: string
  summary: GitTreeProjectSummary
}

export interface GitTreeCommitDetail {
  selectedCommit: GitTreeCommit | null
  selectedCommitFiles: GitTreeFileChange[]
  selectedFilePatch: string
  selectedFilePath: string
}

export interface GitTreeCommitParentInfo {
  hash: string
  shortHash: string
  branch: string
  commitsAhead: number
}

export interface GitTreeCommitAnalysis {
  commit: GitTreeCommit | null
  isMerge: boolean
  localBranches: string[]
  remoteBranches: string[]
  parents: string[]
  mergeBaseHash: string
  mergeBaseShortHash: string
  mergeBaseSubject: string
  mergeBaseBranches: string[]
  parentInfo: GitTreeCommitParentInfo[]
}

export type ParallelRequirementStatus = 'pending' | 'completed'

export interface ParallelRequirementItem {
  id: string
  title: string
  /** 当前需求状态 */
  status?: ParallelRequirementStatus
  /** 需求完成时间 */
  completedAt?: string
  /** 由 AI 根据需求名称生成的目标分支 */
  targetBranch?: string
  /** 需求详细内容 */
  content?: string
  /** 需求输入时附带的本地截图 / 文件附件 */
  attachments?: MessageAttachment[]
  /**
   * 多需求隔离串行内独立存储的子会话。
   * 注意：它不属于主会话 childSessions，也不会出现在右侧侧边栏子会话中。
   */
  parallelChildSession?: AgentChildSession
  /** @deprecated 旧版曾复用侧边栏子会话 ID，仅用于兼容旧数据，不再写入。 */
  childSessionId?: string
  createdAt: string
  updatedAt: string
}

export interface ParallelRequirementGroup {
  id: string
  title: string
  /** 创建需求组时选择的基线本地分支 */
  baselineBranch?: string
  items: ParallelRequirementItem[]
  createdAt: string
  updatedAt: string
}

export interface ParallelRequirementsData {
  groups: ParallelRequirementGroup[]
  updatedAt: string
}

export type ProjectPresetTaskType =
  | 'silent_shell'
  | 'terminal_shell'
  | 'multi_terminal'
  | 'ai_task'
  | 'workflow'
  | 'markdown'

export interface ProjectPresetTerminalCommand {
  id: string
  name: string
  command: string
  /** 执行完是否自动关闭当前 Terminal 窗口，默认 false */
  autoClose?: boolean
}

export interface ProjectPresetTask {
  id: string
  name: string
  type: ProjectPresetTaskType
  content: string
  description?: string
  workflowId?: string
  /**
   * 工作流类型任务：引用该工作流时追加传入的参数 JSON 文本（选填）。
   *
   * 字段会与工作流开始节点的「运行参数」合并（同名以这里为准），下游节点用 {{input.xxx}} 读取。
   * 保留原始文本，便于用户编辑中间态由 UI 校验。
   */
  workflowInput?: string
  /** 本地终端执行：执行完是否自动关闭当前 Terminal 窗口，默认 false */
  autoClose?: boolean
  terminalCommands?: ProjectPresetTerminalCommand[]
  createdAt: string
  updatedAt: string
}

export interface ProjectPresetTaskDraft {
  name: string
  type: ProjectPresetTaskType
  content: string
  description?: string
  workflowId?: string
  /** 工作流类型任务：引用时追加传入的参数 JSON 文本（选填） */
  workflowInput?: string
  /** 本地终端执行：执行完是否自动关闭当前 Terminal 窗口，默认 false */
  autoClose?: boolean
  terminalCommands?: ProjectPresetTerminalCommand[]
}

export interface ProjectPresetTaskRunResult {
  ok: boolean
  message: string
  sessionId?: string
  workflowRunId?: string
}

export function createProjectPresetTask(
  overrides: Partial<ProjectPresetTask> = {},
): ProjectPresetTask {
  const now = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    name: '',
    type: 'ai_task',
    content: '',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

export interface AgentWorkspace {
  projects: WorkspaceProject[]
  activeProjectId: string | null
  /** 用户自定义项目分组，未设置时视为空数组 */
  groups?: ProjectGroup[]
}

export function createProjectGroup(overrides: Partial<ProjectGroup> = {}): ProjectGroup {
  const now = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    name: '',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

export function createWorkspaceProject(overrides: Partial<WorkspaceProject> = {}): WorkspaceProject {
  const now = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    name: '',
    rootPath: '',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

export interface AgentSession {
  id: string
  projectId: string
  /** Session-scoped model profile id; defaults to AgentConfig.activeModelId when created. */
  modelId?: string
  title: string
  /** 会话详细描述（可选） */
  description?: string
  /** 用户手动重命名后不再被首条消息自动覆盖标题 */
  titleLocked?: boolean
  createdAt: string
  updatedAt: string
  /** 归档时间；存在时不出现在常规会话列表中。 */
  archivedAt?: string
  messages: ChatMessage[]
  /** 当前主会话内的子会话，不作为独立主 session 存储。 */
  childSessions?: AgentChildSession[]
}

export interface AgentChildSession {
  id: string
  title: string
  modelId?: string
  createdAt: string
  updatedAt: string
  /** 归档时间；存在时不出现在常规子会话标签中。 */
  archivedAt?: string
  messages: ChatMessage[]
}

export interface AgentSessionMeta {
  id: string
  projectId: string
  modelId?: string
  title: string
  description?: string
  createdAt: string
  updatedAt: string
  messageCount: number
}

export interface AgentArchivedSessionMeta {
  id: string
  projectId: string
  type: 'main' | 'child'
  parentSessionId?: string
  parentTitle?: string
  /** 子会话归档状态变化时，父会话用于列表排序的更新时间。 */
  parentUpdatedAt?: string
  modelId?: string
  title: string
  description?: string
  createdAt: string
  updatedAt: string
  archivedAt: string
  messageCount: number
}

export interface AgentArchivedSessionPage {
  items: AgentArchivedSessionMeta[]
  total: number
  totalItems: number
  page: number
  pageSize: number
}

export interface AgentArchivedSessionDetail {
  meta: AgentArchivedSessionMeta
  messages: ChatMessage[]
}

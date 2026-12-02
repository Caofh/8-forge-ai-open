import { bridgeClient } from '../client'
import type { SendMessagePayload } from '@shared/agents/attachments'
import { toPlainSlashChips } from '@shared/agents/types'
import type {
  AgentConfig,
  AgentWorkspace,
  ExternalModelConfigCandidate,
  GitTreeCommitFilesResult,
  GitTreeCommitLogResult,
  GitTreeCommitMetaResult,
  GitTreeCommitAnalysis,
  GitTreeCommitMark,
  GitTreeCommitPatchResult,
  GitTreeCommitSelectedFilePathResult,
  GitTreeCurrentBranchResult,
  GitTreeLocalBranchesResult,
  GitTreeRemoteBranchesResult,
  GitTreeBranchUpstreamResult,
  GitTreeAllBranchUpstreamResult,
  GitTreeSetBranchUpstreamOptions,
  GitTreeSetBranchUpstreamResult,
  GitTreeSearchOptions,
  GitTreeSearchResponse,
  GitTreeCommitRefSearchOptions,
  GitTreeStashApplyOptions,
  GitTreeStashCreateOptions,
  GitTreeStashDropOptions,
  GitTreeWorkspaceCommitOptions,
  GitTreeWorkspaceCommitResult,
  GitTreeWorkspaceFileActionResult,
  GitTreeWorkspaceFilePatchResult,
  GitTreeWorkspaceHunkDiscardOptions,
  GitTreeWorkspaceStatusResult,
  ParallelRequirementsData,
  ProjectCommonPrompt,
  WorkspaceProject,
} from '@shared/agents/types'
import type {
  AgentGitMergeOptions,
  AgentGitMergeResult,
  AgentGitPullOptions,
  AgentGitPushOptions,
} from '@shared/bridge/ipc'

/**
 * 发送前的最后一道「纯对象化」：
 *
 * slash 标签里带着嵌套的 storage 对象，从 ref / reactive 里取出来时是响应式 Proxy，
 * Proxy 无法通过 Electron IPC 的结构化克隆（报 “An object could not be cloned.”）。
 * 放在 bridge 层统一处理，是因为发送入口不止一个：主会话、编辑重发、子会话、
 * 多需求隔离串行，它们都可能把历史消息里读出的标签再拿去发送。
 */
function toPlainSendPayload(payload: SendMessagePayload): SendMessagePayload {
  return {
    ...payload,
    ...(payload.slashChips?.length ? { slashChips: toPlainSlashChips(payload.slashChips) } : {}),
  }
}

export const agentApi = {
  getConfig() {
    return bridgeClient.invoke('agent:get-config')
  },

  saveConfig(config: AgentConfig) {
    return bridgeClient.invoke('agent:save-config', config)
  },

  setActiveModel(modelId: string) {
    return bridgeClient.invoke('agent:set-active-model', modelId)
  },

  setCoreAgent(mode: import('@shared/agents/types').CoreAgentMode) {
    return bridgeClient.invoke('agent:set-core-agent', mode)
  },

  setProjectCoreAgent(projectId: string, mode: import('@shared/agents/types').CoreAgentMode | '') {
    return bridgeClient.invoke('agent:set-project-core-agent', projectId, mode)
  },

  getResolvedCoreAgent(projectId?: string) {
    return bridgeClient.invoke('agent:get-resolved-core-agent', projectId)
  },

  scanExternalModelConfigs() {
    return bridgeClient.invoke('agent:scan-external-model-configs')
  },

  importExternalModelConfigs(candidates: ExternalModelConfigCandidate[]) {
    return bridgeClient.invoke(
      'agent:import-external-model-configs',
      candidates.map((candidate) => ({ ...candidate })),
    )
  },

  getWorkspace() {
    return bridgeClient.invoke('agent:get-workspace')
  },

  listProjects() {
    return bridgeClient.invoke('agent:list-projects')
  },

  listProjectGroups() {
    return bridgeClient.invoke('agent:list-project-groups')
  },

  createProjectGroup(name: string) {
    return bridgeClient.invoke('agent:create-project-group', name)
  },

  renameProjectGroup(groupId: string, name: string) {
    return bridgeClient.invoke('agent:rename-project-group', groupId, name)
  },

  deleteProjectGroup(groupId: string) {
    return bridgeClient.invoke('agent:delete-project-group', groupId)
  },

  setProjectGroup(projectId: string, groupId: string | null) {
    return bridgeClient.invoke('agent:set-project-group', projectId, groupId)
  },

  reorderProjectGroupProjects(groupId: string | null, projectIds: string[]) {
    return bridgeClient.invoke('agent:reorder-project-group-projects', groupId, [...projectIds])
  },

  reorderProjectGroups(groupIds: string[]) {
    return bridgeClient.invoke('agent:reorder-project-groups', [...groupIds])
  },

  reorderProjects(projectIds: string[]) {
    return bridgeClient.invoke('agent:reorder-projects', [...projectIds])
  },

  setActiveProject(projectId: string) {
    return bridgeClient.invoke('agent:set-active-project', projectId)
  },

  createProject(name: string, rootPath: string) {
    return bridgeClient.invoke('agent:create-project', name, rootPath)
  },

  /** 「添加项目 → 从 URL 克隆」：克隆远程仓库并直接登记为项目 */
  cloneProject(options: import('@shared/bridge/ipc').AgentCloneProjectOptions) {
    return bridgeClient.invoke('agent:clone-project', options)
  },

  createWorktreeProject(sourceProjectId: string, name: string) {
    return bridgeClient.invoke('agent:create-worktree-project', sourceProjectId, name)
  },

  getWorktreeProjectsRoot() {
    return bridgeClient.invoke('agent:get-worktree-projects-root')
  },

  renameProject(projectId: string, name: string, description?: string, rootPath?: string) {
    return bridgeClient.invoke('agent:rename-project', projectId, name, description, rootPath)
  },

  /** 读取项目 git 地址（添加项目时注入的项目字段，编辑弹窗只读展示；不回源 .git） */
  getProjectGitRemote(projectId: string) {
    return bridgeClient.invoke('agent:get-project-git-remote', projectId)
  },

  /** 项目路径不存在时，打开本机终端按项目 git 地址执行 git clone 恢复目录 */
  pullProjectGitRemote(projectId: string) {
    return bridgeClient.invoke('agent:pull-project-git-remote', projectId)
  },

  /**
   * 把非 Git 项目就地升级成 Git 仓库：git init + origin 指向给定地址。
   * 不下载内容，目录里已有文件原样保留；地址同时写回项目 git 地址字段。
   */
  initProjectGitRepository(projectId: string, gitAddress: string) {
    return bridgeClient.invoke(
      'agent:init-project-git-repository',
      projectId,
      gitAddress,
    ) as Promise<{
      project: WorkspaceProject
      path: string
      branch: string
    }>
  },

  /**
   * 删除项目 git 配置：移除项目目录里的 .git（工作区文件不动），
   * 同时清空项目 git 地址字段，项目退回「非 Git 项目」。
   */
  removeProjectGitRepository(projectId: string) {
    return bridgeClient.invoke(
      'agent:remove-project-git-repository',
      projectId,
    ) as Promise<{
      project: WorkspaceProject
      path: string
      removed: boolean
    }>
  },

  deleteProject(projectId: string) {
    return bridgeClient.invoke('agent:delete-project', projectId)
  },

  listProjectPresetTasks(projectId: string) {
    return bridgeClient.invoke('agent:list-project-preset-tasks', projectId)
  },

  createProjectPresetTask(projectId: string, draft: import('@shared/agents/types').ProjectPresetTaskDraft) {
    return bridgeClient.invoke('agent:create-project-preset-task', projectId, { ...draft })
  },

  updateProjectPresetTask(
    projectId: string,
    taskId: string,
    draft: import('@shared/agents/types').ProjectPresetTaskDraft,
  ) {
    return bridgeClient.invoke('agent:update-project-preset-task', projectId, taskId, { ...draft })
  },

  deleteProjectPresetTask(projectId: string, taskId: string) {
    return bridgeClient.invoke('agent:delete-project-preset-task', projectId, taskId)
  },

  getParallelRequirements(projectId: string) {
    return bridgeClient.invoke('agent:get-parallel-requirements', projectId)
  },

  saveParallelRequirements(projectId: string, data: ParallelRequirementsData) {
    return bridgeClient.invoke('agent:save-parallel-requirements', projectId, { ...data })
  },

  sendParallelRequirementMessage(projectId: string, requirementId: string, payload: SendMessagePayload) {
    return bridgeClient.invoke('agent:send-parallel-requirement-message', projectId, requirementId, toPlainSendPayload(payload))
  },

  editLastParallelRequirementMessage(projectId: string, requirementId: string, messageId: string, payload: SendMessagePayload) {
    return bridgeClient.invoke('agent:edit-last-parallel-requirement-message', projectId, requirementId, messageId, toPlainSendPayload(payload))
  },

  runProjectPresetTask(projectId: string, taskId: string) {
    return bridgeClient.invoke('agent:run-project-preset-task', projectId, taskId)
  },

  runProjectPresetTerminalCommand(projectId: string, taskId: string, commandId: string) {
    return bridgeClient.invoke('agent:run-project-preset-terminal-command', projectId, taskId, commandId)
  },

  listSessions(projectId?: string) {
    return bridgeClient.invoke('agent:list-sessions', projectId)
  },

  listArchivedSessions(projectId: string, page?: number, pageSize?: number, keyword?: string) {
    return bridgeClient.invoke('agent:list-archived-sessions', projectId, page, pageSize, keyword)
  },

  getArchivedSessionDetail(id: string) {
    return bridgeClient.invoke('agent:get-archived-session-detail', id)
  },

  restoreArchivedSession(id: string) {
    return bridgeClient.invoke('agent:restore-archived-session', id)
  },

  archiveSession(id: string) {
    return bridgeClient.invoke('agent:archive-session', id)
  },

  archiveChildSession(sessionId: string, childSessionId: string) {
    return bridgeClient.invoke('agent:archive-child-session', sessionId, childSessionId)
  },

  getSession(id: string) {
    return bridgeClient.invoke('agent:get-session', id)
  },

  createSession(projectId?: string, title?: string) {
    return bridgeClient.invoke('agent:create-session', projectId, title)
  },

  createChildSession(sessionId: string, title: string) {
    return bridgeClient.invoke('agent:create-child-session', sessionId, title)
  },

  renameChildSession(sessionId: string, childSessionId: string, title: string) {
    return bridgeClient.invoke('agent:rename-child-session', sessionId, childSessionId, title)
  },

  deleteChildSession(sessionId: string, childSessionId: string) {
    return bridgeClient.invoke('agent:delete-child-session', sessionId, childSessionId)
  },

  deleteSession(id: string) {
    return bridgeClient.invoke('agent:delete-session', id)
  },

  deleteMessage(sessionId: string, messageId: string) {
    return bridgeClient.invoke('agent:delete-message', sessionId, messageId)
  },

  clearSessionMessages(sessionId: string) {
    return bridgeClient.invoke('agent:clear-session-messages', sessionId)
  },

  /** 导出当前会话为本地 .md 文件，返回最终路径（用户取消返回 null） */
  exportSessionMarkdown(payload: { title: string; content: string; defaultDir?: string }) {
    return bridgeClient.invoke('agent:export-session-markdown', payload)
  },

  deleteChildSessionMessage(sessionId: string, childSessionId: string, messageId: string) {
    return bridgeClient.invoke('agent:delete-child-session-message', sessionId, childSessionId, messageId)
  },

  deleteParallelRequirementMessage(projectId: string, requirementId: string, messageId: string) {
    return bridgeClient.invoke('agent:delete-parallel-requirement-message', projectId, requirementId, messageId)
  },

  renameSession(id: string, title: string, description?: string) {
    return bridgeClient.invoke('agent:rename-session', id, title, description)
  },

  moveSessionToProject(sessionId: string, targetProjectId: string) {
    return bridgeClient.invoke('agent:move-session-to-project', sessionId, targetProjectId)
  },

  setSessionModel(sessionId: string, modelId: string) {
    return bridgeClient.invoke('agent:set-session-model', sessionId, modelId)
  },

  sendMessage(sessionId: string, payload: SendMessagePayload) {
    return bridgeClient.invoke('agent:send-message', sessionId, toPlainSendPayload(payload))
  },

  editLastMessage(sessionId: string, messageId: string, payload: SendMessagePayload) {
    return bridgeClient.invoke('agent:edit-last-message', sessionId, messageId, toPlainSendPayload(payload))
  },

  sendChildSessionMessage(sessionId: string, childSessionId: string, payload: SendMessagePayload) {
    return bridgeClient.invoke('agent:send-child-session-message', sessionId, childSessionId, toPlainSendPayload(payload))
  },

  editLastChildSessionMessage(sessionId: string, childSessionId: string, messageId: string, payload: SendMessagePayload) {
    return bridgeClient.invoke('agent:edit-last-child-session-message', sessionId, childSessionId, messageId, toPlainSendPayload(payload))
  },

  translateText(text: string) {
    return bridgeClient.invoke('agent:translate-text', text)
  },

  locateBrowserDom(payload: import('@shared/bridge/ipc').AgentLocateBrowserDomPayload) {
    return bridgeClient.invoke('agent:locate-browser-dom', { ...payload })
  },

  /** 「沉淀技术文档」：总结指定会话，返回模型生成的文档标题与正文 */
  generateTechnicalDoc(sessionId: string, fallbackTitle?: string) {
    return bridgeClient.invoke('agent:generate-technical-doc', sessionId, fallbackTitle)
  },

  /**
   * 追问建议：根据「这一问一答」推断用户下一步可能问什么，并把结果落到该条回答上。
   *
   * 失败不抛错（返回空数组），调用方无需 try/catch —— 没有建议就当作没有按钮。
   */
  suggestFollowUps(request: import('@shared/bridge/ipc').AgentFollowUpSuggestRequest) {
    return bridgeClient.invoke('agent:suggest-follow-ups', { ...request })
  },

  /**
   * 是否有进行中的模型任务（全部项目）。
   * 「沉淀技术文档」落库后据此决定是否自动跳到「文档-写作」。
   */
  hasRunningModelTask() {
    return bridgeClient.invoke('agent:has-running-model-task')
  },

  generateGitCommitMessage(
    projectId: string,
    sessionId?: string,
    options?: import('@shared/bridge/ipc').AgentGenerateGitCommitOptions,
  ) {
    return bridgeClient.invoke('agent:generate-git-commit-message', projectId, sessionId, options ? { ...options } : undefined)
  },

  generateBranchName(projectId: string, options: import('@shared/bridge/ipc').AgentGenerateBranchNameOptions) {
    return bridgeClient.invoke('agent:generate-branch-name', projectId, { ...options })
  },

  listGitBranches(projectId: string) {
    return bridgeClient.invoke('agent:list-git-branches', projectId)
  },

  /** 分支栏展示专用：跳过基线推断，baseline 恒为空串（只用于「当前分支 + 分支列表」展示）。 */
  listGitBranchesQuick(projectId: string) {
    return bridgeClient.invoke('agent:list-git-branches-quick', projectId)
  },

  resolveBranchBaseline(projectId: string, branch: string) {
    return bridgeClient.invoke('agent:resolve-branch-baseline', projectId, branch)
  },

  listCodeReviewRules() {
    return bridgeClient.invoke('agent:list-code-review-rules')
  },

  createCodeReviewRule(draft: { name: string; content: string }) {
    return bridgeClient.invoke('agent:create-code-review-rule', { ...draft })
  },

  updateCodeReviewRule(id: string, draft: { name: string; content: string }) {
    return bridgeClient.invoke('agent:update-code-review-rule', id, { ...draft })
  },

  deleteCodeReviewRule(id: string) {
    return bridgeClient.invoke('agent:delete-code-review-rule', id)
  },

  listDataRecords() {
    return bridgeClient.invoke('agent:list-data-records')
  },

  createDataRecord(draft: import('@shared/agents/data-records').DataRecordDraft) {
    return bridgeClient.invoke('agent:create-data-record', { ...draft })
  },

  updateDataRecord(id: string, draft: import('@shared/agents/data-records').DataRecordDraft) {
    return bridgeClient.invoke('agent:update-data-record', id, { ...draft })
  },

  deleteDataRecord(id: string) {
    return bridgeClient.invoke('agent:delete-data-record', id)
  },

  getCodeReviewScope(projectId: string, sourceBranch: string, targetBranch: string) {
    return bridgeClient.invoke('agent:get-code-review-scope', projectId, sourceBranch, targetBranch)
  },

  getCodeReviewPreview(projectId: string, sourceBranch: string, targetBranch: string, scopeConfirmed = false) {
    return bridgeClient.invoke('agent:get-code-review-preview', projectId, sourceBranch, targetBranch, scopeConfirmed)
  },

  runCodeReview(projectId: string, options: import('@shared/bridge/ipc').AgentCodeReviewOptions) {
    return bridgeClient.invoke('agent:run-code-review', projectId, { ...options })
  },

  cancelCodeReview(projectId: string, runId: string) {
    return bridgeClient.invoke('agent:cancel-code-review', projectId, { runId })
  },

  onCodeReviewProgress(callback: (event: import('@shared/bridge/ipc').AgentCodeReviewProgressEvent) => void) {
    return bridgeClient.on('agent:code-review-progress', callback)
  },

  listGitTreeProjects() {
    return bridgeClient.invoke('agent:list-git-tree-projects')
  },

  checkGitTreeProject(projectId: string) {
    return bridgeClient.invoke('agent:check-git-tree-project', projectId)
  },

  /**
   * 编辑项目弹窗的入口判定：项目目录自己有没有 .git（不做父级 discover）。
   * hasLocalGit=true 显示「删除git配置」，false 显示「配置git」。
   */
  getProjectLocalGitState(projectId: string) {
    return bridgeClient.invoke('agent:get-project-local-git-state', projectId) as Promise<{
      hasLocalGit: boolean
      isRepo: boolean
    }>
  },

  /** 中止仍在执行的 git-tree 读取（切换项目时调用），返回被取消的请求数 */
  abortGitTreeRequests(projectId?: string): Promise<number> {
    return bridgeClient.invoke('agent:abort-git-tree-requests', projectId)
  },

  /** 结束仍在执行的拉取任务（拉取弹窗点「关闭」时调用），返回被取消的请求数 */
  abortGitTreePull(projectId?: string): Promise<number> {
    return bridgeClient.invoke('agent:abort-git-tree-pull', projectId)
  },

  getGitTreeCurrentBranch(projectId: string): Promise<GitTreeCurrentBranchResult> {
    return bridgeClient.invoke('agent:get-git-tree-current-branch', projectId)
  },

  getGitTreeLocalBranches(projectId: string): Promise<GitTreeLocalBranchesResult> {
    return bridgeClient.invoke('agent:get-git-tree-local-branches', projectId)
  },

  getGitTreeRemoteBranches(projectId: string): Promise<GitTreeRemoteBranchesResult> {
    return bridgeClient.invoke('agent:get-git-tree-remote-branches', projectId)
  },

  getGitTreeBranchUpstream(projectId: string, branch: string): Promise<GitTreeBranchUpstreamResult> {
    return bridgeClient.invoke('agent:get-git-tree-branch-upstream', projectId, branch)
  },

  getGitTreeAllBranchUpstreams(projectId: string, branches: string[]): Promise<GitTreeAllBranchUpstreamResult> {
    return bridgeClient.invoke('agent:get-git-tree-all-branch-upstreams', projectId, [...branches])
  },

  setGitTreeBranchUpstream(projectId: string, options: GitTreeSetBranchUpstreamOptions): Promise<GitTreeSetBranchUpstreamResult> {
    return bridgeClient.invoke('agent:set-git-tree-branch-upstream', projectId, { ...options })
  },

  getGitTreeCommitLog(projectId: string, commitHash?: string, page?: number): Promise<GitTreeCommitLogResult> {
    return bridgeClient.invoke('agent:get-git-tree-commit-log', projectId, commitHash, page)
  },

  getGitTreeCommitLogRange(projectId: string, startIndex: number, count: number): Promise<GitTreeCommitLogResult> {
    return bridgeClient.invoke('agent:get-git-tree-commit-log-range', projectId, startIndex, count)
  },

  getGitTreeCommitLogAroundRef(projectId: string, refName: string, beforeCount?: number, afterCount?: number): Promise<GitTreeCommitLogResult> {
    return bridgeClient.invoke('agent:get-git-tree-commit-log-around-ref', projectId, refName, beforeCount, afterCount)
  },

  getGitTreeCommitLogBetween(projectId: string, fromRef: string, toRef: string, bufferCount?: number): Promise<GitTreeCommitLogResult> {
    return bridgeClient.invoke('agent:get-git-tree-commit-log-between', projectId, fromRef, toRef, bufferCount)
  },

  searchGitTreeCommits(projectId: string, options: GitTreeSearchOptions): Promise<GitTreeSearchResponse> {
    return bridgeClient.invoke('agent:search-git-tree-commits', projectId, { ...options })
  },

  /** 两点筛查选择器：在完整历史里检索 commit（可命中当前窗口之外的提交） */
  searchGitTreeCommitRefs(projectId: string, options: GitTreeCommitRefSearchOptions): Promise<GitTreeSearchResponse> {
    return bridgeClient.invoke('agent:search-git-tree-commit-refs', projectId, { ...options })
  },

  getGitTreeData(projectId: string, commitHash?: string, filePath?: string) {
    return bridgeClient.invoke('agent:get-git-tree-data', projectId, commitHash, filePath)
  },

  getGitTreeCommitDetail(projectId: string, commitHash: string, filePath?: string) {
    return bridgeClient.invoke('agent:get-git-tree-commit-detail', projectId, commitHash, filePath)
  },

  getGitTreeCommitMeta(projectId: string, commitHash: string) {
    return bridgeClient.invoke('agent:get-git-tree-commit-meta', projectId, commitHash)
  },

  getGitTreeCommitAnalysis(projectId: string, commitHash: string): Promise<GitTreeCommitAnalysis | null> {
    return bridgeClient.invoke('agent:get-git-tree-commit-analysis', projectId, commitHash)
  },

  getGitTreeCommitFiles(projectId: string, commit: string) {
    return bridgeClient.invoke('agent:get-git-tree-commit-files', projectId, commit)
  },

  getGitTreeCommitSelectedFilePath(projectId: string, commitHash: string, filePath?: string) {
    return bridgeClient.invoke('agent:get-git-tree-commit-selected-file-path', projectId, commitHash, filePath)
  },

  getGitTreeCommitPatch(projectId: string, commit: unknown, filePath?: string) {
    return bridgeClient.invoke('agent:get-git-tree-commit-patch', projectId, JSON.stringify(commit), filePath)
  },

  listGitTreeCommitMarks(projectId: string): Promise<GitTreeCommitMark[]> {
    return bridgeClient.invoke('agent:list-git-tree-commit-marks', projectId)
  },

  createGitTreeCommitMark(projectId: string, commitHash: string, color: string, remark?: string): Promise<GitTreeCommitMark> {
    return bridgeClient.invoke('agent:create-git-tree-commit-mark', projectId, commitHash, color, remark)
  },

  deleteGitTreeCommitMark(projectId: string, id: string): Promise<void> {
    return bridgeClient.invoke('agent:delete-git-tree-commit-mark', projectId, id)
  },

  fetchGitTree(projectId: string) {
    return bridgeClient.invoke('agent:fetch-git-tree', projectId)
  },

  pullGitTree(projectId: string, options: AgentGitPullOptions) {
    return bridgeClient.invoke('agent:pull-git-tree', projectId, { ...options })
  },

  pushGitTree(projectId: string, options: AgentGitPushOptions) {
    return bridgeClient.invoke('agent:push-git-tree', projectId, { ...options })
  },

  mergeGitTree(projectId: string, options: AgentGitMergeOptions): Promise<AgentGitMergeResult> {
    return bridgeClient.invoke('agent:merge-git-tree', projectId, { ...options })
  },

  getGitTreeWorkspaceStatus(projectId: string): Promise<GitTreeWorkspaceStatusResult> {
    return bridgeClient.invoke('agent:get-git-tree-workspace-status', projectId)
  },

  getGitTreeWorkspaceFilePatch(projectId: string, filePath: string): Promise<GitTreeWorkspaceFilePatchResult> {
    return bridgeClient.invoke('agent:get-git-tree-workspace-file-patch', projectId, filePath)
  },

  discardGitTreeWorkspaceFile(projectId: string, filePath: string): Promise<GitTreeWorkspaceFileActionResult> {
    return bridgeClient.invoke('agent:discard-git-tree-workspace-file', projectId, filePath)
  },

  discardGitTreeWorkspaceHunk(projectId: string, options: GitTreeWorkspaceHunkDiscardOptions): Promise<GitTreeWorkspaceFileActionResult> {
    return bridgeClient.invoke('agent:discard-git-tree-workspace-hunk', projectId, { ...options })
  },

  discardGitTreeAllWorkspaceChanges(projectId: string): Promise<GitTreeWorkspaceFileActionResult> {
    return bridgeClient.invoke('agent:discard-git-tree-workspace-all', projectId)
  },

  removeGitTreeWorkspaceFile(projectId: string, filePath: string): Promise<GitTreeWorkspaceFileActionResult> {
    return bridgeClient.invoke('agent:remove-git-tree-workspace-file', projectId, filePath)
  },

  commitGitTreeWorkspace(projectId: string, options: GitTreeWorkspaceCommitOptions): Promise<GitTreeWorkspaceCommitResult> {
    return bridgeClient.invoke('agent:commit-git-tree-workspace', projectId, { ...options, filePaths: [...options.filePaths] })
  },

  listGitTreeStashes(projectId: string) {
    return bridgeClient.invoke('agent:list-git-tree-stashes', projectId)
  },

  getGitTreeStashDetail(projectId: string, ref: string) {
    return bridgeClient.invoke('agent:get-git-tree-stash-detail', projectId, ref)
  },

  createGitTreeStash(projectId: string, options: GitTreeStashCreateOptions) {
    return bridgeClient.invoke('agent:create-git-tree-stash', projectId, { ...options, filePaths: [...options.filePaths] })
  },

  applyGitTreeStash(projectId: string, options: GitTreeStashApplyOptions) {
    return bridgeClient.invoke('agent:apply-git-tree-stash', projectId, { ...options })
  },

  dropGitTreeStash(projectId: string, options: GitTreeStashDropOptions) {
    return bridgeClient.invoke('agent:drop-git-tree-stash', projectId, { ...options })
  },

  checkGitBranchClean(projectId: string, branch: string) {
    return bridgeClient.invoke('agent:check-git-branch-clean', projectId, branch)
  },

  switchGitBranch(projectId: string, branch: string, baseBranch?: string) {
    return bridgeClient.invoke('agent:switch-git-branch', projectId, branch, baseBranch)
  },

  renameGitBranch(projectId: string, oldBranch: string, newBranch: string) {
    return bridgeClient.invoke('agent:rename-git-branch', projectId, oldBranch, newBranch)
  },

  deleteGitBranch(projectId: string, options: import('@shared/bridge/ipc').AgentGitBranchDeleteOptions) {
    return bridgeClient.invoke('agent:delete-git-branch', projectId, { ...options })
  },

  commitGitChanges(projectId: string, options: import('@shared/bridge/ipc').AgentCommitGitChangesOptions) {
    return bridgeClient.invoke('agent:commit-git-changes', projectId, { ...options })
  },

  abortMessage(sessionId: string) {
    return bridgeClient.invoke('agent:abort-message', sessionId)
  },

  /** 本轮运行中追加提示词（可带粘贴的截图）：不中断循环，下一次模型调用时注入。 */
  injectTurnSupplement(sessionId: string, text: string, images?: import('@shared/agents/types').MessageAttachment[]) {
    return bridgeClient.invoke('agent:inject-turn-supplement', sessionId, text, images)
  },

  /** 本轮立即结束：模型直接返回收尾结论，不再继续工具循环。 */
  requestFinishTurn(sessionId: string) {
    return bridgeClient.invoke('agent:request-finish-turn', sessionId)
  },

  setSessionTrustDepth(sessionId: string, trustDepth: import('@shared/agents/types').AgentTrustDepth) {
    return bridgeClient.invoke('agent:set-session-trust-depth', sessionId, trustDepth)
  },

  getTurnFileChanges(sessionId: string) {
    return bridgeClient.invoke('agent:get-turn-file-changes', sessionId)
  },

  loadRuntimeEvents(sessionId: string, sinceSeq: number) {
    return bridgeClient.invoke('agent:load-runtime-events', sessionId, sinceSeq)
  },

  listModelLogDatesSqlite() {
    return bridgeClient.invoke('agent:list-model-log-dates-sqlite')
  },

  getModelLogRoundsSqlite(date: string) {
    return bridgeClient.invoke('agent:get-model-log-rounds-sqlite', date)
  },

  getModelLogRoundPageSqlite(date: string, page?: number, pageSize?: number): Promise<import('@shared/agents/model-log').ModelLogRoundPage> {
    return bridgeClient.invoke('agent:get-model-log-round-page-sqlite', date, page, pageSize)
  },

  getModelLogRoundDetailSqlite(id: string): Promise<import('@shared/agents/model-log').ModelLogRound | null> {
    return bridgeClient.invoke('agent:get-model-log-round-detail-sqlite', id)
  },

  getModelUsageStats(period: import('@shared/agents/model-usage').ModelUsagePeriod) {
    return bridgeClient.invoke('agent:get-model-usage-stats', period)
  },

  getModelUsageStatsSqlite(period: import('@shared/agents/model-usage').ModelUsagePeriod, bucketCount: number) {
    return bridgeClient.invoke('agent:get-model-usage-stats-sqlite', period, bucketCount)
  },

  /** 「清除缓存」：清空本地全部日志数据（模型调用日志 / Token 用量统计 / 会话日志） */
  clearCacheLogs(): Promise<import('@shared/agents/cache-clear').CacheClearLogsResult> {
    return bridgeClient.invoke('agent:clear-cache-logs')
  },

  getCacheClearSummary(): Promise<import('@shared/agents/cache-clear').CacheClearLogsSummary> {
    return bridgeClient.invoke('agent:get-cache-clear-summary')
  },

  /** 「清除缓存」：清理后的残留规模（确认后台磁盘回收是否已完成） */
  getCacheClearResidual(): Promise<import('@shared/agents/cache-clear').CacheClearLogsResidual> {
    return bridgeClient.invoke('agent:get-cache-clear-residual')
  },

  /** 「备份全部数据」：备份范围速览（大小、顶层内容、不参与备份的内容） */
  getDataBackupScope(): Promise<import('@shared/agents/data-backup').DataBackupScopeSummary> {
    return bridgeClient.invoke('agent:get-data-backup-scope')
  },

  /** 「备份全部数据」：弹保存对话框并打包（用户取消返回 null） */
  exportAllData(payload?: { filePath?: string }): Promise<import('@shared/agents/data-backup').DataBackupResult | null> {
    return bridgeClient.invoke('agent:export-all-data', payload)
  },

  /** 「导入所有数据」：弹文件选择对话框，返回所选备份包路径（取消返回 null） */
  pickDataBackupFile(): Promise<string | null> {
    return bridgeClient.invoke('agent:pick-data-backup-file')
  },

  /** 「导入所有数据」：校验备份包并取回清单（不修改任何数据） */
  inspectDataBackup(filePath: string): Promise<import('@shared/agents/data-backup').DataBackupInspection> {
    return bridgeClient.invoke('agent:inspect-data-backup', filePath)
  },

  /** 「导入所有数据」：解包并替换本地数据（完成后需重启应用） */
  restoreAllData(filePath: string): Promise<import('@shared/agents/data-backup').DataRestoreResult> {
    return bridgeClient.invoke('agent:restore-all-data', filePath)
  },

  listSkills() {
    return bridgeClient.invoke('agent:list-skills')
  },

  getSkill(id: string) {
    return bridgeClient.invoke('agent:get-skill', id)
  },

  createSkill(payload: import('@shared/agents/skill-types').SkillCreatePayload) {
    return bridgeClient.invoke('agent:create-skill', { ...payload })
  },

  updateSkill(payload: import('@shared/agents/skill-types').SkillUpdatePayload) {
    return bridgeClient.invoke('agent:update-skill', { ...payload })
  },

  /** 保存全局 Skill 的主入口路径（相对 skill 目录，空串 = 恢复默认 SKILL.md） */
  setSkillEntryPath(id: string, entryPath: string) {
    return bridgeClient.invoke('agent:set-skill-entry-path', id, entryPath)
  },

  deleteSkill(id: string) {
    return bridgeClient.invoke('agent:delete-skill', id)
  },

  /** 「导入 Skill 压缩包」：弹文件选择框选本地 zip（取消返回 null） */
  pickSkillPackageFile() {
    return bridgeClient.invoke('agent:pick-skill-package-file')
  },

  /** 「导入 Skill 压缩包」：只解析包内容做预览，不写盘（弹窗里点「确认导入」前调用） */
  previewSkillPackage(filePath: string, projectId?: string) {
    return bridgeClient.invoke('agent:preview-skill-package', filePath, projectId)
  },

  /** 「导入 Skill 压缩包」：解包到 agents/skills/<id> 并直接启用；传 projectId 时落到项目 .agents/skills */
  importSkillPackage(filePath: string, projectId?: string) {
    return bridgeClient.invoke('agent:import-skill-package', filePath, projectId)
  },

  getSkillsDir() {
    return bridgeClient.invoke('agent:get-skills-dir')
  },

  setEnabledSkills(skillIds: string[]) {
    return bridgeClient.invoke('agent:set-enabled-skills', [...skillIds])
  },

  /** 「插件市场 · 技能」：线上目录 + 本机安装 / 启用状态（每次打开 tab 回源） */
  listSkillMarket() {
    return bridgeClient.invoke('agent:list-skill-market')
  },

  /** 「插件市场 · 技能」：下载并安装，完成后自动加入全局启用列表 */
  installSkillMarketItem(id: string) {
    return bridgeClient.invoke('agent:install-skill-market-item', id)
  },

  /** 「插件市场 · 技能」：升级已安装条目到线上最新版本（重新下载并替换本机目录） */
  upgradeSkillMarketItem(id: string) {
    return bridgeClient.invoke('agent:upgrade-skill-market-item', id)
  },

  /** 「插件市场 · 技能」：启用 / 停用已安装条目 */
  setSkillMarketItemEnabled(id: string, enabled: boolean) {
    return bridgeClient.invoke('agent:set-skill-market-item-enabled', id, enabled)
  },

  /** 「插件市场 · 技能」：卸载已安装条目 —— 删除 agents/skills/<id> 目录并从启用列表移除 */
  uninstallSkillMarketItem(id: string) {
    return bridgeClient.invoke('agent:uninstall-skill-market-item', id)
  },

  /** 「插件市场 · MCP」：线上目录 + 本机安装状态（每次打开 tab 回源） */
  listMcpMarket() {
    return bridgeClient.invoke('agent:list-mcp-market')
  },

  /** 「插件市场 · MCP」：把线上配置写进全局 MCP 配置并自动启用 */
  installMcpMarketItem(id: string) {
    return bridgeClient.invoke('agent:install-mcp-market-item', id)
  },

  /** 「插件市场 · MCP」：从全局 MCP 配置里删除这一条 */
  uninstallMcpMarketItem(id: string) {
    return bridgeClient.invoke('agent:uninstall-mcp-market-item', id)
  },

  listMcpServers() {
    return bridgeClient.invoke('agent:list-mcp-servers')
  },

  getMcpConfigPath() {
    return bridgeClient.invoke('agent:get-mcp-config-path')
  },

  upsertMcpServer(payload: import('@shared/agents/mcp-types').McpServerUpdatePayload) {
    return bridgeClient.invoke('agent:upsert-mcp-server', { ...payload })
  },

  deleteMcpServer(id: string) {
    return bridgeClient.invoke('agent:delete-mcp-server', id)
  },

  setMcpServerDisabled(id: string, disabled: boolean) {
    return bridgeClient.invoke('agent:set-mcp-server-disabled', id, disabled)
  },

  importMcpJson(text: string, options?: import('@shared/agents/mcp-types').McpImportOptions) {
    return bridgeClient.invoke('agent:import-mcp-json', text, options ? { ...options } : undefined)
  },

  listProjectMcpServers(projectId: string) {
    return bridgeClient.invoke('agent:list-project-mcp-servers', projectId)
  },

  getProjectMcpConfigPath(projectId: string) {
    return bridgeClient.invoke('agent:get-project-mcp-config-path', projectId)
  },

  upsertProjectMcpServer(projectId: string, payload: import('@shared/agents/mcp-types').McpServerUpdatePayload) {
    return bridgeClient.invoke('agent:upsert-project-mcp-server', projectId, { ...payload })
  },

  deleteProjectMcpServer(projectId: string, id: string) {
    return bridgeClient.invoke('agent:delete-project-mcp-server', projectId, id)
  },

  setProjectMcpServerDisabled(projectId: string, id: string, disabled: boolean) {
    return bridgeClient.invoke('agent:set-project-mcp-server-disabled', projectId, id, disabled)
  },

  importProjectMcpJson(projectId: string, text: string, options?: import('@shared/agents/mcp-types').McpImportOptions) {
    return bridgeClient.invoke('agent:import-project-mcp-json', projectId, text, options ? { ...options } : undefined)
  },

  callMcpTool(payload: import('@shared/agents/mcp-types').McpCallToolPayload) {
    return bridgeClient.invoke('agent:call-mcp-tool', { ...payload })
  },

  listProjectSkills(projectId: string) {
    return bridgeClient.invoke('agent:list-project-skills', projectId)
  },

  getProjectSkill(projectId: string, id: string) {
    return bridgeClient.invoke('agent:get-project-skill', projectId, id)
  },

  getProjectSkillsDir(projectId: string) {
    return bridgeClient.invoke('agent:get-project-skills-dir', projectId)
  },

  /** 删除项目级 Skill：只删项目自己的 .agents/skills/<id>，并从该项目启用列表摘除 */
  deleteProjectSkill(projectId: string, id: string) {
    return bridgeClient.invoke('agent:delete-project-skill', projectId, id)
  },

  /** 确保项目的 Skill 目录存在并返回路径（供「在 Finder 打开」使用） */
  ensureProjectSkillsDir(projectId: string) {
    return bridgeClient.invoke('agent:ensure-project-skills-dir', projectId)
  },

  listProjectResources(projectId: string) {
    return bridgeClient.invoke('agent:list-project-resources', projectId)
  },

  getProjectResource(projectId: string, id: string) {
    return bridgeClient.invoke('agent:get-project-resource', projectId, id)
  },

  downloadProjectResource(projectId: string, id: string) {
    return bridgeClient.invoke('agent:download-project-resource', projectId, id)
  },

  copyProjectResource(projectId: string, id: string, targetDir: string) {
    return bridgeClient.invoke('agent:copy-project-resource', projectId, id, targetDir)
  },

  getProjectResourcesDir(projectId: string) {
    return bridgeClient.invoke('agent:get-project-resources-dir', projectId)
  },

  createProjectResource(projectId: string, payload: import('@shared/agents/resource-types').ProjectResourceCreatePayload) {
    return bridgeClient.invoke('agent:create-project-resource', projectId, { ...payload })
  },

  updateProjectResource(projectId: string, payload: import('@shared/agents/resource-types').ProjectResourceUpdatePayload) {
    return bridgeClient.invoke('agent:update-project-resource', projectId, { ...payload })
  },

  deleteProjectResource(projectId: string, id: string) {
    return bridgeClient.invoke('agent:delete-project-resource', projectId, id)
  },

  setProjectEnabledSkills(projectId: string, skillIds: string[]) {
    return bridgeClient.invoke('agent:set-project-enabled-skills', projectId, [...skillIds])
  },

  setProjectCustomPrompt(projectId: string, customPrompt: string) {
    return bridgeClient.invoke('agent:set-project-custom-prompt', projectId, customPrompt)
  },

  setProjectMemory(projectId: string, memory: string) {
    return bridgeClient.invoke('agent:set-project-memory', projectId, memory)
  },

  setProjectCommonPrompts(projectId: string, commonPrompts: ProjectCommonPrompt[]) {
    return bridgeClient.invoke(
      'agent:set-project-common-prompts',
      projectId,
      commonPrompts.map((prompt) => ({ ...prompt })),
    )
  },

  onRuntimeEvent(callback: (event: import('@shared/runtime/events').RuntimeEvent) => void) {
    return bridgeClient.on('agent:runtime-event', callback)
  },

  onApprovalRequested(callback: (payload: import('@shared/bridge/ipc').AgentApprovalRequestPayload) => void) {
    return bridgeClient.on('agent:approval-requested', callback)
  },

  /**
   * 回传用户在 ask-me 卡片上的答案（点按钮或自定义输入后确定）。
   *
   * 用 `send` 而不是 `invoke`：这是一条**单向**回包 —— 卡片已经在本次工具调用的
   * 运行时事件里画出来了，主进程只需要把答案交给正在等待的那次调用，没有返回值
   * 需要回传。走 `invoke` 会让每次点击都多一次无意义的往返。
   */
  resolveAsk(id: string, answer: import('@shared/agents/ask-user').AgentAskAnswer) {
    // 纯 Web 预览下没有 ipcRenderer：卡片仍可渲染（历史会话回放），但点击不应崩。
    if (!window.ipcRenderer?.send) return
    window.ipcRenderer.send('agent:ask-response', { id, answer })
  },

  onMcpServersChanged(callback: () => void) {
    return bridgeClient.on('agent:mcp-servers-changed', callback)
  },

  resolveApproval(id: string, approved: boolean) {
    window.ipcRenderer.send('agent:approval-response', { id, approved })
  },
}

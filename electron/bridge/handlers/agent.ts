import { BrowserWindow, dialog, ipcMain } from 'electron'
// 与 document.ts 一致的注意点：用 node:fs/promises，node:fs 的默认导出是回调式 API。
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { AgentConfig, AgentTrustDepth, ExternalModelConfigCandidate, MessageAttachment, ParallelRequirementsData, ProjectCommonPrompt } from '../../../shared/agents/types'
import type { SendMessagePayload } from '../../../shared/agents/attachments'
import type {
  AgentCloneProjectOptions,
  AgentFollowUpSuggestRequest,
  AgentGenerateBranchNameOptions,
  AgentGenerateGitCommitOptions,
  AgentGitMergeOptions,
  AgentGitMergeResult,
  AgentGitPullOptions,
  AgentGitPushOptions,
} from '../../../shared/bridge/ipc'
import { listSqliteModelLogDates, readSqliteModelLogRoundDetail, readSqliteModelLogRoundPage, readSqliteModelLogRounds, readSqliteModelUsageStats } from '../../agents/model-log-db'
import type { ModelUsagePeriod } from '../../../shared/agents/model-usage'
import { registerAgentApprovalHandlers } from '../../agents/approval'
import { registerAgentAskHandlers } from '../../agents/ask-user'
import { agentService } from '../../agents/service'
import { registerSidebarControlThread } from '../../agents/tools/sidebar-control'
import { exportAllData, getDataBackupScope, inspectDataBackup, pickDataBackupFile, restoreAllData } from '../../app/data-backup'
import { pickSkillPackageFile } from '../../agents/skill-import'

export function registerAgentHandlers() {
  registerAgentApprovalHandlers()
  registerAgentAskHandlers()

  ipcMain.handle('agent:get-config', () => agentService.getConfig())

  ipcMain.handle('agent:save-config', (_, config: AgentConfig) => {
    agentService.saveConfig(config)
  })

  ipcMain.handle('agent:set-active-model', (_, modelId: string) => {
    agentService.setActiveModel(modelId)
    return agentService.getConfig()
  })

  ipcMain.handle('agent:set-core-agent', (_, mode: import('../../../shared/agents/types').CoreAgentMode) => {
    return agentService.setCoreAgent(mode)
  })

  ipcMain.handle('agent:set-project-core-agent', (_, projectId: string, mode: import('../../../shared/agents/types').CoreAgentMode | '') => {
    return agentService.setProjectCoreAgent(projectId, mode)
  })

  ipcMain.handle('agent:get-resolved-core-agent', (_, projectId?: string) => {
    return agentService.getResolvedCoreAgent(projectId)
  })

  ipcMain.handle('agent:scan-external-model-configs', () => {
    return agentService.scanExternalModelConfigs()
  })

  ipcMain.handle('agent:import-external-model-configs', (_, candidates: ExternalModelConfigCandidate[]) => {
    return agentService.importExternalModelConfigs(candidates)
  })

  ipcMain.handle('agent:get-workspace', () => agentService.getWorkspace())

  ipcMain.handle('agent:list-projects', () => agentService.listProjects())

  ipcMain.handle('agent:list-project-groups', () => agentService.listProjectGroups())

  ipcMain.handle('agent:create-project-group', (_, name: string) => {
    return agentService.createProjectGroup(name)
  })

  ipcMain.handle('agent:rename-project-group', (_, groupId: string, name: string) => {
    return agentService.renameProjectGroup(groupId, name)
  })

  ipcMain.handle('agent:delete-project-group', (_, groupId: string) => {
    return agentService.deleteProjectGroup(groupId)
  })

  ipcMain.handle('agent:set-project-group', (_, projectId: string, groupId: string | null) => {
    return agentService.setProjectGroup(projectId, groupId)
  })

  ipcMain.handle('agent:reorder-project-group-projects', (_, groupId: string | null, projectIds: string[]) => {
    return agentService.reorderProjectGroupProjects(groupId, projectIds)
  })

  ipcMain.handle('agent:reorder-project-groups', (_, groupIds: string[]) => {
    return agentService.reorderProjectGroups(groupIds)
  })

  ipcMain.handle('agent:reorder-projects', (_, projectIds: string[]) => {
    return agentService.reorderProjects(projectIds)
  })

  ipcMain.handle('agent:set-active-project', (_, projectId: string) => {
    return agentService.setActiveProject(projectId)
  })

  ipcMain.handle('agent:create-project', (_, name: string, rootPath: string) => {
    return agentService.createProject(name, rootPath)
  })

  ipcMain.handle('agent:clone-project', (_, options: AgentCloneProjectOptions) => {
    return agentService.cloneProject(options)
  })

  ipcMain.handle('agent:create-worktree-project', (_, sourceProjectId: string, name: string) => {
    return agentService.createWorktreeProject(sourceProjectId, name)
  })

  ipcMain.handle('agent:get-worktree-projects-root', () => {
    return agentService.getWorktreeProjectsRoot()
  })

  ipcMain.handle('agent:rename-project', (_, projectId: string, name: string, description?: string, rootPath?: string) => {
    return agentService.renameProject(projectId, name, description, rootPath)
  })

  ipcMain.handle('agent:get-project-git-remote', (_, projectId: string) => {
    return agentService.getProjectGitRemote(projectId)
  })

  ipcMain.handle('agent:init-project-git-repository', (_, projectId: string, gitAddress: string) => {
    return agentService.initProjectGitRepository(projectId, gitAddress)
  })

  ipcMain.handle('agent:remove-project-git-repository', (_, projectId: string) => {
    return agentService.removeProjectGitRepository(projectId)
  })

  ipcMain.handle('agent:pull-project-git-remote', (_, projectId: string) => {
    return agentService.pullProjectGitRemote(projectId)
  })

  ipcMain.handle('agent:delete-project', (_, projectId: string) => {
    return agentService.deleteProject(projectId)
  })

  ipcMain.handle('agent:list-project-preset-tasks', (_, projectId: string) => {
    return agentService.listProjectPresetTasks(projectId)
  })

  ipcMain.handle('agent:create-project-preset-task', (_, projectId: string, draft) => {
    return agentService.createProjectPresetTask(projectId, draft)
  })

  ipcMain.handle('agent:update-project-preset-task', (_, projectId: string, taskId: string, draft) => {
    return agentService.updateProjectPresetTask(projectId, taskId, draft)
  })

  ipcMain.handle('agent:delete-project-preset-task', (_, projectId: string, taskId: string) => {
    agentService.deleteProjectPresetTask(projectId, taskId)
  })

  ipcMain.handle('agent:get-parallel-requirements', (_, projectId: string) => {
    return agentService.getParallelRequirements(projectId)
  })

  ipcMain.handle('agent:save-parallel-requirements', (_, projectId: string, data: ParallelRequirementsData) => {
    return agentService.saveParallelRequirements(projectId, data)
  })

  ipcMain.handle('agent:send-parallel-requirement-message', async (_, projectId: string, requirementId: string, payload: SendMessagePayload) => {
    return agentService.sendParallelRequirementMessage(projectId, requirementId, payload)
  })

  ipcMain.handle('agent:edit-last-parallel-requirement-message', async (_, projectId: string, requirementId: string, messageId: string, payload: SendMessagePayload) => {
    return agentService.editLastParallelRequirementMessage(projectId, requirementId, messageId, payload)
  })

  ipcMain.handle('agent:run-project-preset-task', (_, projectId: string, taskId: string) => {
    return agentService.runProjectPresetTask(projectId, taskId)
  })

  ipcMain.handle('agent:run-project-preset-terminal-command', (_, projectId: string, taskId: string, commandId: string) => {
    return agentService.runProjectPresetTerminalCommand(projectId, taskId, commandId)
  })

  ipcMain.handle('agent:list-sessions', (_, projectId?: string) => agentService.listSessions(projectId))

  ipcMain.handle('agent:list-archived-sessions', (_, projectId: string, page?: number, pageSize?: number, keyword?: string) => {
    return agentService.listArchivedSessions(projectId, page, pageSize, keyword)
  })

  ipcMain.handle('agent:get-archived-session-detail', (_, id: string) => {
    return agentService.getArchivedSessionDetail(id)
  })

  ipcMain.handle('agent:restore-archived-session', (_, id: string) => {
    return agentService.restoreArchivedSession(id)
  })

  ipcMain.handle('agent:archive-session', (_, id: string) => {
    return agentService.archiveSession(id)
  })

  ipcMain.handle('agent:archive-child-session', (_, sessionId: string, childSessionId: string) => {
    return agentService.archiveChildSession(sessionId, childSessionId)
  })

  ipcMain.handle('agent:get-session', (_, id: string) => agentService.getSession(id))

  ipcMain.handle('agent:create-session', (_, projectId?: string, title?: string) => {
    return agentService.createSession(projectId, title)
  })

  ipcMain.handle('agent:create-child-session', (_, sessionId: string, title: string) => {
    return agentService.createChildSession(sessionId, title)
  })

  ipcMain.handle('agent:rename-child-session', (_, sessionId: string, childSessionId: string, title: string) => {
    return agentService.renameChildSession(sessionId, childSessionId, title)
  })

  ipcMain.handle('agent:delete-child-session', (_, sessionId: string, childSessionId: string) => {
    agentService.deleteChildSession(sessionId, childSessionId)
  })

  ipcMain.handle('agent:delete-session', (_, id: string) => {
    agentService.removeSession(id)
  })

  ipcMain.handle('agent:delete-message', (_, sessionId: string, messageId: string) => {
    return agentService.deleteMessage(sessionId, messageId)
  })

  ipcMain.handle('agent:clear-session-messages', (_, sessionId: string) => {
    return agentService.clearSessionMessages(sessionId)
  })

  /**
   * 导出当前会话为本地 .md 文件（「小工具」菜单里「导出当前会话为md文件」）。
   *
   * 正文由渲染层传入（与「复制当前会话」同一份 formatConversationDocument 结果），
   * 主进程只负责弹保存框 + 写盘，避免两套排版各自演化。
   * 默认目录给项目根路径，用户通常就想把会话记录落在当前项目里。
   */
  ipcMain.handle(
    'agent:export-session-markdown',
    async (event, payload: { title: string; content: string; defaultDir?: string }) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      const safeName = (payload?.title || '会话记录').replace(/[/\\:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || '会话记录'
      const defaultDir = payload?.defaultDir?.trim()
      const dialogOptions = {
        defaultPath: defaultDir ? path.join(defaultDir, `${safeName}.md`) : `${safeName}.md`,
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      }
      // 分两种调用形态（与 data-backup 一致）：重载里 showSaveDialog(win, options)
      // 不接受 undefined 的 win，直接传会报类型错。
      const result = win
        ? await dialog.showSaveDialog(win, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions)
      if (result.canceled || !result.filePath) return null
      await fsp.writeFile(result.filePath, payload?.content ?? '', 'utf-8')
      return result.filePath
    },
  )

  ipcMain.handle('agent:delete-child-session-message', (_, sessionId: string, childSessionId: string, messageId: string) => {
    return agentService.deleteChildSessionMessage(sessionId, childSessionId, messageId)
  })

  ipcMain.handle('agent:delete-parallel-requirement-message', (_, projectId: string, requirementId: string, messageId: string) => {
    return agentService.deleteParallelRequirementMessage(projectId, requirementId, messageId)
  })

  ipcMain.handle('agent:rename-session', (_, id: string, title: string, description?: string) => {
    return agentService.renameSession(id, title, description)
  })

  ipcMain.handle('agent:move-session-to-project', (_, sessionId: string, targetProjectId: string) => {
    return agentService.moveSessionToProject(sessionId, targetProjectId)
  })

  ipcMain.handle('agent:set-session-model', (_, sessionId: string, modelId: string) => {
    return agentService.setSessionModel(sessionId, modelId)
  })

  ipcMain.handle('agent:send-message', async (event, sessionId: string, payload: SendMessagePayload) => {
    registerSidebarControlThread(sessionId, event.sender)
    // 「清除缓存」的后台删除可能已结束：在用户重新发起操作时补一次进度通知，
    // 渲染层据此把「正在后台释放磁盘」切换为最终结果。
    agentService.notifyCacheClearDiskReleased(event.sender)
    return agentService.sendMessage(sessionId, payload)
  })

  ipcMain.handle('agent:edit-last-message', async (event, sessionId: string, messageId: string, payload: SendMessagePayload) => {
    registerSidebarControlThread(sessionId, event.sender)
    return agentService.editLastMessage(sessionId, messageId, payload)
  })

  ipcMain.handle('agent:send-child-session-message', async (event, sessionId: string, childSessionId: string, payload: SendMessagePayload) => {
    registerSidebarControlThread(childSessionId, event.sender)
    return agentService.sendChildSessionMessage(sessionId, childSessionId, payload)
  })

  ipcMain.handle('agent:edit-last-child-session-message', async (event, sessionId: string, childSessionId: string, messageId: string, payload: SendMessagePayload) => {
    registerSidebarControlThread(childSessionId, event.sender)
    return agentService.editLastChildSessionMessage(sessionId, childSessionId, messageId, payload)
  })

  ipcMain.handle('agent:translate-text', async (_, text: string) => {
    return agentService.translateText(text)
  })

  ipcMain.handle('agent:locate-browser-dom', async (_, payload) => {
    return agentService.locateBrowserDom(payload)
  })

  ipcMain.handle('agent:generate-technical-doc', async (_, sessionId: string, fallbackTitle?: string) => {
    return agentService.generateTechnicalDoc(sessionId, fallbackTitle)
  })

  /*
   * 追问建议：回合结束后的旁路推断。
   *
   * 走 ipcMain.handle 而不是事件推送，是因为渲染层要在拿到结果的同一次调用里
   * 就把按钮挂到对应消息上；做成推送就得在三个消息列表里各订阅一次。
   */
  ipcMain.handle('agent:suggest-follow-ups', async (_, request: AgentFollowUpSuggestRequest) => {
    return agentService.suggestFollowUps(request)
  })

  // 以主进程的运行时账本为准判断「是否还有模型在跑」：渲染层只统计当前窗口
  // 打开过的会话，子会话 / 定时任务 / 其它窗口发起的回合可能不在它的视野里。
  ipcMain.handle('agent:has-running-model-task', async () => {
    return agentService.hasRunningModelTask()
  })

  ipcMain.handle('agent:generate-git-commit-message', async (_, projectId: string, sessionId?: string, options?: AgentGenerateGitCommitOptions) => {
    return agentService.generateGitCommitMessage(projectId, sessionId, options)
  })

  ipcMain.handle('agent:generate-branch-name', async (_, projectId: string, options: AgentGenerateBranchNameOptions) => {
    return agentService.generateBranchName(projectId, options)
  })

  ipcMain.handle('agent:list-git-branches', async (_, projectId: string) => {
    return agentService.listGitBranches(projectId)
  })

  // 分支栏展示专用：跳过基线推断，避免分支栏长时间停在「未识别分支」。
  ipcMain.handle('agent:list-git-branches-quick', async (_, projectId: string) => {
    return agentService.listGitBranchesQuick(projectId)
  })

  ipcMain.handle('agent:resolve-branch-baseline', async (_, projectId: string, branch: string) => {
    return agentService.resolveBranchBaseline(projectId, branch)
  })

  ipcMain.handle('agent:list-code-review-rules', () => {
    return agentService.listCodeReviewRules()
  })

  ipcMain.handle('agent:create-code-review-rule', (_, draft) => {
    return agentService.createCodeReviewRule(draft)
  })

  ipcMain.handle('agent:update-code-review-rule', (_, id: string, draft) => {
    return agentService.updateCodeReviewRule(id, draft)
  })

  ipcMain.handle('agent:delete-code-review-rule', (_, id: string) => {
    agentService.deleteCodeReviewRule(id)
  })

  ipcMain.handle('agent:list-data-records', () => {
    return agentService.listDataRecords()
  })

  ipcMain.handle('agent:create-data-record', (_, draft) => {
    return agentService.createDataRecord(draft)
  })

  ipcMain.handle('agent:update-data-record', (_, id: string, draft) => {
    return agentService.updateDataRecord(id, draft)
  })

  ipcMain.handle('agent:delete-data-record', (_, id: string) => {
    agentService.deleteDataRecord(id)
  })

  ipcMain.handle('agent:get-code-review-scope', async (_, projectId: string, sourceBranch: string, targetBranch: string) => {
    return agentService.getCodeReviewScope(projectId, sourceBranch, targetBranch)
  })

  ipcMain.handle('agent:get-code-review-preview', async (_, projectId: string, sourceBranch: string, targetBranch: string, scopeConfirmed?: boolean) => {
    return agentService.getCodeReviewPreview(projectId, sourceBranch, targetBranch, scopeConfirmed === true)
  })

  ipcMain.handle('agent:run-code-review', async (_, projectId: string, options) => {
    return agentService.runCodeReview(projectId, options)
  })

  ipcMain.handle('agent:cancel-code-review', (_, projectId: string, options) => {
    agentService.cancelCodeReview(projectId, options)
  })

  ipcMain.handle('agent:list-git-tree-projects', async () => {
    return agentService.listGitTreeProjects()
  })

  ipcMain.handle('agent:check-git-tree-project', async (_, projectId: string) => {
    return agentService.checkGitTreeProject(projectId)
  })

  ipcMain.handle('agent:get-project-local-git-state', async (_, projectId: string) => {
    return agentService.getProjectLocalGitState(projectId)
  })

  ipcMain.handle('agent:get-git-tree-current-branch', async (_, projectId: string) => {
    return agentService.getGitTreeCurrentBranch(projectId)
  })

  ipcMain.handle('agent:get-git-tree-local-branches', async (_, projectId: string) => {
    return agentService.getGitTreeLocalBranches(projectId)
  })

  ipcMain.handle('agent:get-git-tree-remote-branches', async (_, projectId: string) => {
    return agentService.getGitTreeRemoteBranches(projectId)
  })

  ipcMain.handle('agent:get-git-tree-branch-upstream', async (_, projectId: string, branch: string) => {
    return agentService.getGitTreeBranchUpstream(projectId, branch)
  })

  ipcMain.handle('agent:get-git-tree-all-branch-upstreams', async (_, projectId: string, branches: string[]) => {
    return agentService.getGitTreeAllBranchUpstreams(projectId, branches)
  })

  ipcMain.handle('agent:set-git-tree-branch-upstream', async (_, projectId: string, options) => {
    return agentService.setGitTreeBranchUpstream(projectId, options)
  })

  ipcMain.handle('agent:get-git-tree-commit-log', async (_, projectId: string, commitHash?: string, page?: number) => {
    return agentService.getGitTreeCommitLog(projectId, commitHash, page)
  })

  ipcMain.handle('agent:get-git-tree-commit-log-range', async (_, projectId: string, startIndex: number, count: number) => {
    return agentService.getGitTreeCommitLogRange(projectId, startIndex, count)
  })

  ipcMain.handle('agent:get-git-tree-commit-log-around-ref', async (_, projectId: string, refName: string, beforeCount?: number, afterCount?: number) => {
    return agentService.getGitTreeCommitLogAroundRef(projectId, refName, beforeCount, afterCount)
  })

  ipcMain.handle('agent:get-git-tree-commit-log-between', async (_, projectId: string, fromRef: string, toRef: string, bufferCount?: number) => {
    return agentService.getGitTreeCommitLogBetween(projectId, fromRef, toRef, bufferCount)
  })

  ipcMain.handle('agent:search-git-tree-commits', async (_, projectId: string, options) => {
    return agentService.searchGitTreeCommits(projectId, options)
  })

  ipcMain.handle('agent:search-git-tree-commit-refs', async (_, projectId: string, options) => {
    return agentService.searchGitTreeCommitRefs(projectId, options)
  })

  ipcMain.handle('agent:get-git-tree-data', async (_, projectId: string, commitHash?: string, filePath?: string) => {
    return agentService.getGitTreeData(projectId, commitHash, filePath)
  })

  ipcMain.handle('agent:abort-git-tree-requests', (_, projectId?: string) => {
    return agentService.abortGitTreeRequests(projectId)
  })

  ipcMain.handle('agent:abort-git-tree-pull', (_, projectId?: string) => {
    return agentService.abortGitTreePull(projectId)
  })

  ipcMain.handle('agent:get-git-tree-commit-detail', async (_, projectId: string, commitHash: string, filePath?: string) => {
    return agentService.getGitTreeCommitDetail(projectId, commitHash, filePath)
  })

  ipcMain.handle('agent:get-git-tree-commit-meta', async (_, projectId: string, commitHash: string) => {
    return agentService.getGitTreeCommitMeta(projectId, commitHash)
  })

  ipcMain.handle('agent:get-git-tree-commit-analysis', async (_, projectId: string, commitHash: string) => {
    return agentService.getGitTreeCommitAnalysis(projectId, commitHash)
  })

  ipcMain.handle('agent:get-git-tree-commit-files', async (_, projectId: string, commit: string) => {
    console.log('commit', commit)
    return agentService.getGitTreeCommitFiles(projectId, commit)
  })

  ipcMain.handle('agent:get-git-tree-commit-selected-file-path', async (_, projectId: string, commitHash: string, filePath?: string) => {
    return agentService.getGitTreeCommitSelectedFilePath(projectId, commitHash, filePath)
  })

  ipcMain.handle('agent:get-git-tree-commit-patch', async (_, projectId: string, commit: string, filePath?: string) => {
    return agentService.getGitTreeCommitPatch(projectId, commit, filePath)
  })

  ipcMain.handle('agent:list-git-tree-commit-marks', async (_, projectId: string) => {
    return agentService.listGitTreeCommitMarks(projectId)
  })

  ipcMain.handle('agent:create-git-tree-commit-mark', async (_, projectId: string, commitHash: string, color: string, remark?: string) => {
    return agentService.createGitTreeCommitMark(projectId, commitHash, color, remark)
  })

  ipcMain.handle('agent:delete-git-tree-commit-mark', async (_, projectId: string, id: string) => {
    return agentService.deleteGitTreeCommitMark(projectId, id)
  })

  ipcMain.handle('agent:fetch-git-tree', async (_, projectId: string) => {
    return agentService.fetchGitTree(projectId)
  })

  ipcMain.handle('agent:pull-git-tree', async (_, projectId: string, options: AgentGitPullOptions) => {
    return agentService.pullGitTree(projectId, options)
  })

  ipcMain.handle('agent:push-git-tree', async (_, projectId: string, options: AgentGitPushOptions) => {
    return agentService.pushGitTree(projectId, options)
  })

  ipcMain.handle('agent:merge-git-tree', async (_, projectId: string, options: AgentGitMergeOptions) => {
    return agentService.mergeGitTree(projectId, options)
  })

  ipcMain.handle('agent:get-git-tree-workspace-status', async (_, projectId: string) => {
    return agentService.getGitTreeWorkspaceStatus(projectId)
  })

  ipcMain.handle('agent:get-git-tree-workspace-file-patch', async (_, projectId: string, filePath: string) => {
    return agentService.getGitTreeWorkspaceFilePatch(projectId, filePath)
  })

  ipcMain.handle('agent:discard-git-tree-workspace-file', async (_, projectId: string, filePath: string) => {
    return agentService.discardGitTreeWorkspaceFile(projectId, filePath)
  })

  ipcMain.handle('agent:discard-git-tree-workspace-hunk', async (_, projectId: string, options) => {
    return agentService.discardGitTreeWorkspaceHunk(projectId, options)
  })

  ipcMain.handle('agent:discard-git-tree-workspace-all', async (_, projectId: string) => {
    return agentService.discardGitTreeAllWorkspaceChanges(projectId)
  })

  ipcMain.handle('agent:remove-git-tree-workspace-file', async (_, projectId: string, filePath: string) => {
    return agentService.removeGitTreeWorkspaceFile(projectId, filePath)
  })

  ipcMain.handle('agent:commit-git-tree-workspace', async (_, projectId: string, options) => {
    return agentService.commitGitTreeWorkspace(projectId, options)
  })

  ipcMain.handle('agent:list-git-tree-stashes', async (_, projectId: string) => {
    return agentService.listGitTreeStashes(projectId)
  })

  ipcMain.handle('agent:get-git-tree-stash-detail', async (_, projectId: string, ref: string) => {
    return agentService.getGitTreeStashDetail(projectId, ref)
  })

  ipcMain.handle('agent:create-git-tree-stash', async (_, projectId: string, options) => {
    return agentService.createGitTreeStash(projectId, options)
  })

  ipcMain.handle('agent:apply-git-tree-stash', async (_, projectId: string, options) => {
    return agentService.applyGitTreeStash(projectId, options)
  })

  ipcMain.handle('agent:drop-git-tree-stash', async (_, projectId: string, options) => {
    return agentService.dropGitTreeStash(projectId, options)
  })

  ipcMain.handle('agent:check-git-branch-clean', async (_, projectId: string, branch: string) => {
    return agentService.checkGitBranchClean(projectId, branch)
  })

  ipcMain.handle('agent:switch-git-branch', async (_, projectId: string, branch: string, baseBranch?: string) => {
    return agentService.switchGitBranch(projectId, branch, baseBranch)
  })

  ipcMain.handle('agent:rename-git-branch', async (_, projectId: string, oldBranch: string, newBranch: string) => {
    return agentService.renameGitBranch(projectId, oldBranch, newBranch)
  })

  ipcMain.handle('agent:delete-git-branch', async (_, projectId: string, options) => {
    return agentService.deleteGitBranch(projectId, options)
  })

  ipcMain.handle('agent:commit-git-changes', async (_, projectId: string, options) => {
    return agentService.commitGitChanges(projectId, options)
  })

  ipcMain.handle('agent:abort-message', (_, sessionId: string) => {
    agentService.abortMessage(sessionId)
  })

  ipcMain.handle('agent:inject-turn-supplement', (_, sessionId: string, text: string, images?: MessageAttachment[]) => {
    return agentService.injectTurnSupplement(sessionId, text, images)
  })

  ipcMain.handle('agent:request-finish-turn', (_, sessionId: string) => {
    return agentService.requestFinishTurn(sessionId)
  })

  ipcMain.handle('agent:set-session-trust-depth', (_, sessionId: string, trustDepth: AgentTrustDepth) => {
    agentService.setSessionTrustDepth(sessionId, trustDepth)
  })

  ipcMain.handle('agent:get-turn-file-changes', (_, sessionId: string) => {
    return agentService.getTurnFileChanges(sessionId)
  })

  ipcMain.handle('agent:load-runtime-events', (_, sessionId: string, sinceSeq: number) => {
    return agentService.loadRuntimeEvents(sessionId, sinceSeq)
  })

  ipcMain.handle('agent:list-model-log-dates-sqlite', () => listSqliteModelLogDates())

  ipcMain.handle('agent:get-model-log-rounds-sqlite', (_, date: string) => readSqliteModelLogRounds(date))

  ipcMain.handle('agent:get-model-log-round-page-sqlite', (_, date: string, page?: number, pageSize?: number) => readSqliteModelLogRoundPage(date, page, pageSize))

  ipcMain.handle('agent:get-model-log-round-detail-sqlite', (_, id: string) => readSqliteModelLogRoundDetail(id))

  ipcMain.handle('agent:get-model-usage-stats', (_, period: ModelUsagePeriod) => readSqliteModelUsageStats(period))

  ipcMain.handle('agent:get-model-usage-stats-sqlite', (_, period: ModelUsagePeriod, bucketCount: number) => readSqliteModelUsageStats(period, bucketCount))

  ipcMain.handle('agent:clear-cache-logs', (event) => {
    agentService.setCacheClearSender(event.sender)
    return agentService.clearCacheLogs()
  })

  ipcMain.handle('agent:get-cache-clear-summary', () => agentService.getCacheClearSummary())

  ipcMain.handle('agent:get-cache-clear-residual', () => agentService.getCacheClearResidual())

  /* -------------------- 备份全部数据 / 导入所有数据 -------------------- */

  ipcMain.handle('agent:get-data-backup-scope', () => getDataBackupScope())

  ipcMain.handle('agent:export-all-data', (event, payload?: { filePath?: string }) => {
    return exportAllData({ filePath: payload?.filePath, sender: event.sender })
  })

  ipcMain.handle('agent:pick-data-backup-file', (event) => pickDataBackupFile(event.sender))

  ipcMain.handle('agent:inspect-data-backup', (_, filePath: string) => inspectDataBackup(filePath))

  ipcMain.handle('agent:restore-all-data', (event, filePath: string) => {
    return restoreAllData({ filePath, sender: event.sender })
  })

  ipcMain.handle('agent:list-skills', () => agentService.listSkills())

  ipcMain.handle('agent:get-skill', (_, id: string) => agentService.getSkill(id))

  ipcMain.handle('agent:create-skill', (_, payload) => agentService.createSkill(payload))

  ipcMain.handle('agent:update-skill', (_, payload) => agentService.updateSkill(payload))

  ipcMain.handle('agent:set-skill-entry-path', (_, id: string, entryPath: string) => {
    return agentService.setSkillEntryPath(id, entryPath)
  })

  ipcMain.handle('agent:delete-skill', (_, id: string) => {
    agentService.deleteSkill(id)
  })

  ipcMain.handle('agent:pick-skill-package-file', (event) => pickSkillPackageFile(event.sender))

  ipcMain.handle('agent:preview-skill-package', (_, filePath: string, projectId?: string) => {
    return agentService.previewSkillPackage(filePath, projectId)
  })

  ipcMain.handle('agent:import-skill-package', (_, filePath: string, projectId?: string) => {
    return agentService.importSkillPackage(filePath, projectId)
  })

  ipcMain.handle('agent:get-skills-dir', () => agentService.getSkillsDir())

  ipcMain.handle('agent:set-enabled-skills', (_, skillIds: string[]) => {
    return agentService.setEnabledSkills(skillIds)
  })

  ipcMain.handle('agent:list-skill-market', () => agentService.listSkillMarket())

  ipcMain.handle('agent:install-skill-market-item', (_, id: string) => {
    return agentService.installSkillMarketItem(id)
  })

  ipcMain.handle('agent:upgrade-skill-market-item', (_, id: string) => {
    return agentService.upgradeSkillMarketItem(id)
  })

  ipcMain.handle('agent:set-skill-market-item-enabled', (_, id: string, enabled: boolean) => {
    return agentService.setSkillMarketItemEnabled(id, enabled)
  })

  ipcMain.handle('agent:uninstall-skill-market-item', (_, id: string) => {
    return agentService.uninstallSkillMarketItem(id)
  })

  ipcMain.handle('agent:list-mcp-market', () => agentService.listMcpMarket())

  ipcMain.handle('agent:install-mcp-market-item', (_, id: string) => {
    return agentService.installMcpMarketItem(id)
  })

  ipcMain.handle('agent:uninstall-mcp-market-item', (_, id: string) => {
    return agentService.uninstallMcpMarketItem(id)
  })

  ipcMain.handle('agent:list-mcp-servers', () => {
    return agentService.listMcpServers()
  })

  ipcMain.handle('agent:get-mcp-config-path', () => {
    return agentService.getMcpConfigPath()
  })

  ipcMain.handle('agent:upsert-mcp-server', (_, payload) => {
    return agentService.upsertMcpServer(payload)
  })

  ipcMain.handle('agent:delete-mcp-server', (_, id: string) => {
    agentService.deleteMcpServer(id)
  })

  ipcMain.handle('agent:set-mcp-server-disabled', (_, id: string, disabled: boolean) => {
    return agentService.setMcpServerDisabled(id, disabled)
  })

  ipcMain.handle('agent:import-mcp-json', (_, text: string, options) => {
    return agentService.importMcpJson(text, options)
  })

  ipcMain.handle('agent:call-mcp-tool', (_, payload) => {
    return agentService.callMcpTool(payload)
  })

  ipcMain.handle('agent:list-project-mcp-servers', (_, projectId: string) => {
    return agentService.listProjectMcpServers(projectId)
  })

  ipcMain.handle('agent:get-project-mcp-config-path', (_, projectId: string) => {
    return agentService.getProjectMcpConfigPath(projectId)
  })

  ipcMain.handle('agent:upsert-project-mcp-server', (_, projectId: string, payload) => {
    return agentService.upsertProjectMcpServer(projectId, payload)
  })

  ipcMain.handle('agent:delete-project-mcp-server', (_, projectId: string, id: string) => {
    agentService.deleteProjectMcpServer(projectId, id)
  })

  ipcMain.handle('agent:set-project-mcp-server-disabled', (_, projectId: string, id: string, disabled: boolean) => {
    return agentService.setProjectMcpServerDisabled(projectId, id, disabled)
  })

  ipcMain.handle('agent:import-project-mcp-json', (_, projectId: string, text: string, options) => {
    return agentService.importProjectMcpJson(projectId, text, options)
  })

  ipcMain.handle('agent:list-project-skills', (_, projectId: string) => {
    return agentService.listProjectSkills(projectId)
  })

  ipcMain.handle('agent:get-project-skill', (_, projectId: string, id: string) => {
    return agentService.getProjectSkill(projectId, id)
  })

  ipcMain.handle('agent:get-project-skills-dir', (_, projectId: string) => {
    return agentService.getProjectSkillsDir(projectId)
  })

  ipcMain.handle('agent:delete-project-skill', (_, projectId: string, id: string) => {
    agentService.deleteProjectSkill(projectId, id)
  })

  ipcMain.handle('agent:ensure-project-skills-dir', (_, projectId: string) => {
    return agentService.ensureProjectSkillsDir(projectId)
  })

  ipcMain.handle('agent:list-project-resources', (_, projectId: string) => {
    return agentService.listProjectResources(projectId)
  })

  ipcMain.handle('agent:get-project-resource', (_, projectId: string, id: string) => {
    return agentService.getProjectResource(projectId, id)
  })

  ipcMain.handle('agent:download-project-resource', (_, projectId: string, id: string) => {
    return agentService.downloadProjectResource(projectId, id)
  })

  ipcMain.handle('agent:copy-project-resource', (_, projectId: string, id: string, targetDir: string) => {
    return agentService.copyProjectResource(projectId, id, targetDir)
  })

  ipcMain.handle('agent:get-project-resources-dir', (_, projectId: string) => {
    return agentService.getProjectResourcesDir(projectId)
  })

  ipcMain.handle('agent:create-project-resource', (_, projectId: string, payload) => {
    return agentService.createProjectResource(projectId, payload)
  })

  ipcMain.handle('agent:update-project-resource', (_, projectId: string, payload) => {
    return agentService.updateProjectResource(projectId, payload)
  })

  ipcMain.handle('agent:delete-project-resource', (_, projectId: string, id: string) => {
    agentService.deleteProjectResource(projectId, id)
  })

  ipcMain.handle('agent:set-project-enabled-skills', (_, projectId: string, skillIds: string[]) => {
    return agentService.setProjectEnabledSkills(projectId, skillIds)
  })

  ipcMain.handle('agent:set-project-custom-prompt', (_, projectId: string, customPrompt: string) => {
    return agentService.setProjectCustomPrompt(projectId, customPrompt)
  })

  ipcMain.handle('agent:set-project-memory', (_, projectId: string, memory: string) => {
    return agentService.setProjectMemory(projectId, memory)
  })

  ipcMain.handle('agent:set-project-common-prompts', (_, projectId: string, commonPrompts: ProjectCommonPrompt[]) => {
    return agentService.setProjectCommonPrompts(projectId, commonPrompts)
  })
}

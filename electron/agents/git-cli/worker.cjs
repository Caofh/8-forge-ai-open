/**
 * Windows 版 Git worker 入口。
 *
 * ------------------------------------------------------------------ 协议（与 mac 侧完全相同）
 *
 *   stdin  每行一个 JSON：{ id: number, method: string, args: unknown[] }
 *   stdout 每行一个 JSON：{ id, ok: true, result }  或  { id, ok: false, error }
 *
 * 主进程侧（`nodegit-engine.ts`）只按方法名调用，不关心实现是 libgit2 还是 git CLI，
 * 因此这份 worker 可以直接替换掉 `nodegit-worker.cjs`，上层零改动。
 *
 * ------------------------------------------------------------------ 为什么用 CommonJS
 *
 * 该文件由 Node 直接 `node <script>` 启动（不经过 vite 打包），
 * 因此沿用 `.cjs` + `require`，与 mac 侧 `nodegit-worker.cjs` 保持一致。
 */

const repository = require('./repository.cjs')
const history = require('./history.cjs')
const writeOps = require('./write-ops.cjs')
const review = require('./review.cjs')

const { ok, fail, serializeError } = repository

// ===== 与 mac 侧同名同参的方法表 =====

const methods = {
  // 仓库识别
  isGitRepository: repository.isGitRepository,
  checkGitRepository: repository.checkGitRepository,
  hasLocalGitMetadata: repository.hasLocalGitMetadata,

  // 状态 / 文件
  gitStatusPorcelain: repository.gitStatusPorcelain,
  listTrackedFiles: repository.listTrackedFiles,
  listChangedFiles: repository.listChangedFiles,
  hasGitChanges: repository.hasGitChanges,

  // 分支
  currentBranch: repository.currentBranch,
  currentBranchResult: repository.currentBranchResult,
  listBranchRefs: repository.listBranchRefs,
  /**
   * 与 mac 侧同名的文本包装：把引用列表拼成 "一行一个 + 结尾换行"。
   *
   * mac 侧是 `ok(names.join('\n') + '\n')`，失败时 `fail(error)`；
   * 这里保持一致，调用方（`bridge:git-*` 里少数几处）按 `GitCommandResult` 取 stdout。
   */
  listBranchRefsResult: async (rootPath, type = 'all') => {
    try {
      const names = await repository.referenceNames(rootPath, type)
      return ok(`${names.join('\n')}\n`)
    } catch (error) {
      return fail(error)
    }
  },
  listBranches: repository.listBranches,
  listBranchesQuick: repository.listBranchesQuick,
  listBranchesWithBaseline: repository.listBranchesWithBaseline,
  resolveBranchBaseline: repository.resolveBranchBaseline,

  // 历史
  getCommitLog: history.getCommitLog,
  getCommitLogRange: history.getCommitLogRange,
  getCommitLogAroundRef: history.getCommitLogAroundRef,
  getCommitLogBetween: history.getCommitLogBetween,
  resolveCommit: history.resolveCommit,
  resolveCommitHash: history.resolveCommitHash,
  getCommitFiles: history.getCommitFiles,
  getAllCommitFiles: history.getAllCommitFiles,
  getCommitFileContent: history.getCommitFileContent,
  getCommitFilePatch: history.getCommitFilePatch,
  getHeadFileContent: history.getHeadFileContent,
  getWorkspaceFilePatch: history.getWorkspaceFilePatch,
  isBinaryWorkspaceFile: history.isBinaryWorkspaceFile,
  buildGitWorkspaceSummary: history.buildGitWorkspaceSummary,

  // 搜索 / 分析
  searchGitTreeCommits: review.searchGitTreeCommits,
  searchCommitRefs: review.searchCommitRefs,
  analyzeGitTreeCommit: review.analyzeGitTreeCommit,

  // 代码审查
  getCodeReviewScope: review.getCodeReviewScope,
  getCodeReviewPreview: review.getCodeReviewPreview,

  // remote
  aheadCount: writeOps.aheadCount,
  getRemoteUrl: writeOps.getRemoteUrl,
  fetchRemote: writeOps.fetchRemote,
  pushRefspecs: writeOps.pushRefspecs,
  pullRemoteBranch: writeOps.pullRemoteBranch,
  mergeBranch: writeOps.mergeBranch,

  // 工作区写操作
  restoreWorkspaceFile: writeOps.restoreWorkspaceFile,
  reverseApplyWorkspacePatch: writeOps.reverseApplyWorkspacePatch,
  isTracked: writeOps.isTracked,
  removeWorkspaceFile: writeOps.removeWorkspaceFile,
  resetIndex: writeOps.resetIndex,
  discardAllWorkspaceChanges: writeOps.discardAllWorkspaceChanges,
  addPaths: writeOps.addPaths,
  addAll: writeOps.addAll,
  hasStagedChanges: writeOps.hasStagedChanges,

  // 提交
  currentCommitter: writeOps.currentCommitter,
  readMergeMessage: writeOps.readMergeMessage,
  createCommit: writeOps.createCommit,
  shortHead: writeOps.shortHead,

  // stash
  listStashes: writeOps.listStashes,
  stashListPorcelain: writeOps.stashListPorcelain,
  stashSubject: writeOps.stashSubject,
  stashPatch: writeOps.stashPatch,
  createStash: writeOps.createStash,
  applyStash: writeOps.applyStash,
  dropStash: writeOps.dropStash,

  // worktree
  worktreePathForBranch: writeOps.worktreePathForBranch,
  addWorktree: writeOps.addWorktree,
  removeWorktree: writeOps.removeWorktree,

  // 分支写操作
  branchExists: writeOps.branchExists,
  remoteBranchExists: writeOps.remoteBranchExists,
  switchBranch: writeOps.switchBranch,
  setUpstream: writeOps.setUpstream,
  getUpstream: writeOps.getUpstream,
  getUpstreamDivergence: writeOps.getUpstreamDivergence,
  getAllBranchUpstreams: writeOps.getAllBranchUpstreams,
  renameBranch: writeOps.renameBranch,
  detachHead: writeOps.detachHead,
  deleteBranch: writeOps.deleteBranch,
  deleteRemoteBranch: writeOps.deleteRemoteBranch,

  // 克隆 / 初始化 / 删除 git 配置
  cloneRepository: writeOps.cloneRepository,
  initRepositoryWithRemote: writeOps.initRepositoryWithRemote,
  removeGitMetadata: writeOps.removeGitMetadata,

  // 取消
  __abortInFlight: repository.abortInFlight,
  __abortPullInFlight: repository.abortPullInFlight,
}

async function handleRequest(request) {
  const fn = methods[request.method]
  if (!fn) throw new Error(`Unknown Git method: ${request.method}`)
  return await fn(...(request.args || []))
}

// ===== stdin/stdout 循环（与 mac 侧逐行 JSON 协议一致） =====

let buffer = ''
let activeRequests = 0
let stdinEnded = false

function exitWhenIdle() {
  if (stdinEnded && activeRequests === 0) process.exit(0)
}

function dispatchRequest(request) {
  activeRequests += 1
  Promise.resolve()
    .then(() => handleRequest(request))
    .then((result) => {
      process.stdout.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`)
    }, (error) => {
      process.stdout.write(`${JSON.stringify({ id: request.id, ok: false, error: serializeError(error) })}\n`)
    })
    .finally(() => {
      activeRequests -= 1
      exitWhenIdle()
    })
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newlineIndex = buffer.indexOf('\n')
  while (newlineIndex >= 0) {
    const line = buffer.slice(0, newlineIndex)
    buffer = buffer.slice(newlineIndex + 1)
    if (line.trim()) {
      let request
      try {
        request = JSON.parse(line)
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ id: 0, ok: false, error: serializeError(error) })}\n`)
        newlineIndex = buffer.indexOf('\n')
        continue
      }
      dispatchRequest(request)
    }
    newlineIndex = buffer.indexOf('\n')
  }
})

process.stdin.on('end', () => {
  stdinEnded = true
  exitWhenIdle()
})

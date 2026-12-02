import { existsSync } from 'node:fs'
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { GitTreeCommit, GitTreeFileChange, GitTreeSearchOptions, GitTreeSearchResponse } from '../../shared/agents/types'
import type { AgentCodeReviewPreview, AgentCodeReviewScope, AgentGitBranchesResult } from '../../shared/bridge/ipc'

type GitCommandResult = { stdout: string; stderr: string; exitCode: number }

type WorkerRequest = {
  id: number
  method: string
  args: unknown[]
}

type WorkerResponse = {
  id: number
  ok: boolean
  result?: unknown
  error?: { name?: string; message?: string; stack?: string }
}

type PendingRequest = {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  // 该请求是否已被取消：取消后 worker 的结果会被直接丢弃，不再 resolve/reject。
  aborted: boolean
}

// 这些方法只用于 git-tree 面板的读取，取消是安全的（不会产生副作用）。
// 项目切换时只中断它们，写入类操作（commit / push / merge / stash ...）一律不受影响。
const ABORTABLE_WORKER_METHODS = new Set([
  'isGitRepository',
  'checkGitRepository',
  'currentBranch',
  'currentBranchResult',
  'listBranchRefs',
  'listBranches',
  'listBranchesQuick',
  'listBranchRefsResult',
  'getCommitLog',
  'getCommitLogRange',
  'getCommitLogAroundRef',
  'getCommitLogBetween',
  'searchGitTreeCommits',
  'searchCommitRefs',
  'resolveCommit',
  'resolveCommitHash',
  'analyzeGitTreeCommit',
  'getCommitFiles',
  'getAllCommitFiles',
  'getCommitFileContent',
  'getCommitFilePatch',
  'getHeadFileContent',
  'getWorkspaceFilePatch',
  'isBinaryWorkspaceFile',
  'buildGitWorkspaceSummary',
  'gitStatusPorcelain',
  'listTrackedFiles',
  'listChangedFiles',
  'hasGitChanges',
  'currentCommitter',
  'readMergeMessage',
  'shortHead',
  'listStashes',
  'stashListPorcelain',
  'stashSubject',
  'stashPatch',
  'getUpstream',
  'getUpstreamDivergence',
  'getAllBranchUpstreams',
  'branchExists',
  'remoteBranchExists',
  'worktreePathForBranch',
])

/** 与 AgentErrors.ABORTED 保持一致的错误标识（避免循环依赖，这里直接写字面量）。 */
const ABORTED_ERROR_MESSAGE = 'agent.errors.aborted'

function createAbortError() {
  const error = new Error(ABORTED_ERROR_MESSAGE)
  error.name = 'AbortError'
  return error
}

const __dirname = dirname(fileURLToPath(import.meta.url))

let worker: ChildProcessWithoutNullStreams | null = null
let workerBuffer = ''
let workerNextId = 1
const pendingRequests = new Map<number, PendingRequest>()

function appRoot() {
  return process.env.APP_ROOT || resolve(__dirname, '../..')
}

function nodegitWorkerPath() {
  // Windows：nodegit 没有 win32 预编译产物，改用 git 命令行实现的等价 worker
  //（方法名 / 协议 / 返回结构完全一致，见 electron/agents/git-cli/）。
  if (process.platform === 'win32') {
    const gitCliCandidates = [
      join(appRoot(), 'dist-electron/agents/git-cli/worker.cjs'),
      join(appRoot(), 'electron/agents/git-cli/worker.cjs'),
      join(process.cwd(), 'dist-electron/agents/git-cli/worker.cjs'),
      join(process.cwd(), 'electron/agents/git-cli/worker.cjs'),
      join(__dirname, 'git-cli/worker.cjs'),
    ]
    if (process.resourcesPath) {
      gitCliCandidates.unshift(
        join(process.resourcesPath, 'app.asar.unpacked/dist-electron/agents/git-cli/worker.cjs'),
        join(process.resourcesPath, 'app.asar.unpacked/electron/agents/git-cli/worker.cjs'),
      )
    }
    const found = gitCliCandidates.find((candidate) => existsSync(candidate))
    if (!found) throw new Error(`Git CLI worker not found. Tried: ${gitCliCandidates.join(', ')}`)
    return found
  }

  const candidates = [
    join(appRoot(), 'dist-electron/agents/nodegit-worker.cjs'),
    join(appRoot(), 'electron/agents/nodegit-worker.cjs'),
    join(process.cwd(), 'dist-electron/agents/nodegit-worker.cjs'),
    join(process.cwd(), 'electron/agents/nodegit-worker.cjs'),
    join(__dirname, '../agents/nodegit-worker.cjs'),
    join(__dirname, 'nodegit-worker.cjs'),
  ]

  if (process.resourcesPath) {
    candidates.unshift(
      join(process.resourcesPath, 'app.asar.unpacked/dist-electron/agents/nodegit-worker.cjs'),
      join(process.resourcesPath, 'app.asar.unpacked/electron/agents/nodegit-worker.cjs'),
    )
  }

  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) throw new Error(`NodeGit worker not found. Tried: ${candidates.join(', ')}`)
  return found
}

function nodegitNodeBinaryName() {
  return process.platform === 'win32' ? 'nodegit-node.exe' : 'nodegit-node'
}

function nodeExecutableCandidates() {
  const nodegitNode = nodegitNodeBinaryName()
  const candidates = [
    process.env.NODEGIT_NODE,
    process.env.NODE_BINARY,
    process.env.npm_node_execpath,
    process.env.NODE,
  ].filter((value): value is string => Boolean(value?.trim()))

  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'app.asar.unpacked/dist-electron/agents', nodegitNode))
  }

  // 打包环境中优先使用随 app 一起打进去的真实 Node.js。
  // Electron 42 内置 Node 24 / ABI 146，而 @readme/nodegit@3.2.0 的预编译包是 Node 22 / ABI 127。
  // 如果用 process.execPath + ELECTRON_RUN_AS_NODE 跑 worker，会按 Electron ABI 查找 nodegit 原生模块并失败。
  candidates.push(process.execPath)

  candidates.push(
    join(appRoot(), 'dist-electron/agents', nodegitNode),
    join(process.cwd(), 'dist-electron/agents', nodegitNode),
    join(__dirname, '../agents', nodegitNode),
    join(__dirname, nodegitNode),
  )

  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean)
  for (const dir of pathDirs) candidates.push(join(dir, 'node'))

  const nvmRoot = process.env.NVM_DIR || join(process.env.HOME || '', '.nvm')
  for (const version of ['v22.20.0', 'v22.19.0', 'v22.18.0', 'v22.16.0', 'v22.13.1']) {
    candidates.push(join(nvmRoot, 'versions/node', version, 'bin/node'))
  }

  candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node')
  return Array.from(new Set(candidates))
}

function isElectronExecutable(candidate: string) {
  if (process.platform === 'darwin') return /\.app\/Contents\/MacOS\//.test(candidate)
  // Windows：打包产物 `8-forge-ai.exe` 本身就是 Electron 可执行文件（没有 .app 那样的目录结构）。
  // 这里必须认出来，否则 ensureWorker 不会设置 ELECTRON_RUN_AS_NODE，
  // 于是 spawn 出来的是一个**新的应用实例**：它抢不到单实例锁（main/index.ts 的
  // requestSingleInstanceLock），立刻 app.quit() 退出，退出码恰好是 0。
  // 表现就是所有 git 请求都失败在 `NodeGit worker exited with 0`：
  // 克隆弹窗报这句话，git-tree 里所有项目一律显示「非Git项目」。
  if (process.platform === 'win32') {
    return path.normalize(candidate).toLowerCase() === path.normalize(process.execPath).toLowerCase()
  }
  return false
}

/**
 * 包管理器可执行文件名。它们会被 pnpm 写进 NODE / npm_node_execpath，
 * 但它们不是 Node 解释器，不能拿来启动 worker（详见 isNodeExecutable 注释）。
 */
const PACKAGE_MANAGER_BINARIES = new Set([
  'pnpm', 'pnpm.exe', 'pnpm.cmd',
  'npm', 'npm.exe', 'npm.cmd',
  'yarn', 'yarn.exe', 'yarn.cmd',
  'npx', 'npx.exe', 'npx.cmd',
  'corepack', 'corepack.exe', 'corepack.cmd',
  'bun', 'bun.exe', 'bunx', 'bunx.exe',
])

/**
 * 判断候选路径是不是「真正能跑 Node 脚本的解释器」。
 *
 * 背景：pnpm 会把 NODE 与 npm_node_execpath 都指向 pnpm 自己（pnpm 11+ 用的是原生二进制，
 * 实测 `nodegit-node -v` 输出 `10.0.0`）。一旦这种路径被当作解释器去 spawn worker，
 * 进程立刻以 EACCES 退出，随后 ensureWorker 的 exit 回调会 rejectAllPending，
 * 结果是所有 git 读取（是否为仓库 / 当前分支 / 远程地址 …）全部失败——
 * 在「添加项目」这条链路上就表现为 git 地址落成空串，弹窗提示「添加项目时未获取到」。
 * 这跟项目本身有没有 .git、有没有 remote 完全无关，纯粹是解释器选错了。
 *
 * 因此这里做两道判断：先按文件名排除包管理器，再实际问一次 `-v` 版本号。
 * 需求就是「必须是 Node」，用探测而不是硬编码路径，才能同时兼容 nvm / homebrew / 打包内置 Node，
 * 以及 Electron 可执行文件（它的 `-v` 同样返回 vX.Y.Z，配合 ELECTRON_RUN_AS_NODE 是合法用法）。
 */
function isNodeExecutable(candidate: string) {
  if (!candidate || !existsSync(candidate)) return false
  if (PACKAGE_MANAGER_BINARIES.has(basename(candidate).toLowerCase())) return false
  try {
    return /^v\d+\.\d+\.\d+/.test(execFileSync(candidate, ['-v'], { encoding: 'utf8', timeout: 10_000 }).trim())
  } catch {
    return false
  }
}

/** 解释器探测只在首次（或 worker 崩溃后重建）时做，结果缓存，避免重复 spawn `-v`。 */
let cachedNodeExecutable: string | null = null

function resolveNodeExecutable() {
  if (cachedNodeExecutable) return cachedNodeExecutable

  // Windows：worker 是纯 JS（git CLI 实现），没有 nodegit 的 ABI 约束，
  // 因此直接用 Electron 自带的 Node 跑最省事（ELECTRON_RUN_AS_NODE），
  // 不要求用户机器上另装 Node 22。
  if (process.platform === 'win32') {
    cachedNodeExecutable = process.execPath
    return cachedNodeExecutable
  }

  const candidates = nodeExecutableCandidates()
  // 优先真实 Node。最后那个 Electron 兜底分支不能提前命中：Electron 的 `-v` 也返回 vX.Y.Z（形如 v42.11.6），
  // 单看探测结果它像 Node，但它是 Electron 42 内置 Node 24 / ABI 146，而 @readme/nodegit 的预编译包是
  // Node 22 / ABI 127，实测会直接抛
  // 「No native build was found ... runtime=electron abi=146」。
  // dev 下 pnpm 注入的 NODE / npm_node_execpath 已由 isNodeExecutable 排除，
  // 这里再让真 Node 优先于 Electron，dev 无需任何环境变量即可自愈。
  const nativeNode = candidates.find((item) => isNodeExecutable(item) && !isElectronExecutable(item))
  if (nativeNode) {
    cachedNodeExecutable = nativeNode
    return nativeNode
  }

  // 兜底：打包环境若只剩 Electron 可执行文件，保持原设计用 ELECTRON_RUN_AS_NODE 启动。
  const fallback = candidates.find((item) => isNodeExecutable(item))
  if (!fallback) {
    throw new Error('NodeGit helper requires a Node.js executable. Set NODEGIT_NODE to your Node 22 binary path.')
  }
  cachedNodeExecutable = fallback
  return fallback
}

function rejectAllPending(error: Error) {
  for (const pending of pendingRequests.values()) pending.reject(error)
  pendingRequests.clear()
}

function parseWorkerLine(line: string) {
  if (!line.trim()) return
  let response: WorkerResponse
  try {
    response = JSON.parse(line) as WorkerResponse
  } catch {
    console.warn('[nodegit-worker]', line)
    return
  }

  const pending = pendingRequests.get(response.id)
  if (!pending) return
  pendingRequests.delete(response.id)

  // 请求已被取消：丢弃结果，避免旧项目的数据回填到新项目。
  if (pending.aborted) return

  if (response.ok) {
    pending.resolve(response.result)
    return
  }

  const error = new Error(response.error?.message || 'NodeGit worker request failed')
  error.name = response.error?.name || 'NodeGitWorkerError'
  if (response.error?.stack) error.stack = response.error.stack
  pending.reject(error)
}

function ensureWorker() {
  if (worker && !worker.killed) return worker

  const workerPath = nodegitWorkerPath()
  const workerRoot = resolve(dirname(workerPath), '../..')
  const nodeExecutable = resolveNodeExecutable()
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Windows 的 worker 不 require('nodegit')，因此不需要把 node_modules 塞进 NODE_PATH；
    // 用 path.delimiter 而不是硬编码 ':'，避免在 Windows 上拼出一条无效路径。
    NODE_PATH: [join(workerRoot, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter),
  }
  const shouldRunAsNode = isElectronExecutable(nodeExecutable)
  if (shouldRunAsNode) {
    env.ELECTRON_RUN_AS_NODE = '1'
  } else {
    delete env.ELECTRON_RUN_AS_NODE
  }

  // 关键：Electron 可执行文件必须真的以「Node 模式」启动。
  //
  // `ELECTRON_RUN_AS_NODE` 只在父进程把变量传下去时生效；而 Windows 上曾出现过
  // 打包产物被认不出是 Electron（isElectronExecutable 只匹配 .app 路径）的情况，
  // 结果 spawn 出来的是应用本体：它抢不到单实例锁就 app.quit() 退出，退出码 0，
  // 上层只能看到 `NodeGit worker exited with 0` 这种毫无线索的错误。
  // 这里补一道显式校验，把「启动姿势不对」直接暴露成可读错误。
  const runAsNode = env.ELECTRON_RUN_AS_NODE === '1'
  if (process.env.FORGE_GIT_WORKER_DEBUG === '1') {
    console.log(
      `[git-worker] spawn ${nodeExecutable} ${workerPath} (runAsNode=${runAsNode ? 'on' : 'off'}) cwd=${workerRoot}`,
    )
  }

  const child = spawn(nodeExecutable, [workerPath], {
    cwd: workerRoot,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    // Windows 上会短暂闪出一个控制台窗口，隐藏掉。
    windowsHide: true,
  })

  worker = child
  workerBuffer = ''
  // 记录 worker 的标准错误，退出时并入错误信息：
  // 否则「exited with 0」这种没有任何上下文的信息会让人完全无从排查。
  let workerStderr = ''

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    workerBuffer += chunk
    let newlineIndex = workerBuffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = workerBuffer.slice(0, newlineIndex)
      workerBuffer = workerBuffer.slice(newlineIndex + 1)
      parseWorkerLine(line)
      newlineIndex = workerBuffer.indexOf('\n')
    }
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    // 保留尾部（不无限增长），退出时并入错误信息。
    workerStderr = `${workerStderr}${chunk}`.slice(-4000)
    const text = chunk.trim()
    if (text) console.warn('[nodegit-worker]', text)
  })

  child.on('error', (error) => {
    worker = null
    rejectAllPending(error)
  })

  child.on('exit', (code, signal) => {
    worker = null
    const exitReason = signal ?? code ?? 'unknown status'
    const detail = workerStderr.trim()
    // 退出码 0 且没有任何输出 = 极可能是「Electron 没进 Node 模式，直接当应用启动了」。
    // 这种情况给一条能直接指向修复方向的提示，而不是把 exited with 0 抛给用户。
    const hint = exitReason === 0 && !detail
      ? '（worker 未输出任何内容就正常退出，通常说明它以应用模式启动而非 Node 模式：请确认打包产物被识别为 Electron 可执行文件，或改用独立 node 运行 worker）'
      : ''
    rejectAllPending(new Error(`NodeGit worker exited with ${exitReason}${hint}${detail ? `\n${detail}` : ''}`))
  })

  return child
}

/**
 * 只读查询的「在途合并」（in-flight coalescing）。
 *
 * 背景：分支栏刷新、Git 控制面板打开、代码审查弹窗、多需求隔离面板会在同一时刻各自
 * 请求一次分支数据，而所有 git 请求共用同一个 nodegit worker（worker 内多处使用阻塞式
 * spawnSync）。主进程被模型长任务占用时，这些重复请求只能相互排队，
 * 表现为「分支初始化 / 刷新特别慢」。
 *
 * 这里只合并「同一时刻已在途」的完全相同的请求：后到的调用者直接复用前一个 Promise，
 * 把一次突发收敛为一次 worker 往返。不引入 TTL 缓存，因此不存在数据过期问题——
 * 刷新按钮永远拿到新数据，只是不再重复发起同样的一次往返。
 * 失败的结果立即从表中移除，避免把瞬时错误固化成后续调用的连续失败。
 */
const inflightReadRequests = new Map<string, Promise<unknown>>()

/**
 * 拉取任务的取消。
 *
 * 与 abortGitTreeRequests 的区别：
 * - abortGitTreeRequests 面向「项目切换」，取消的是一批只读查询；
 * - 这里面向「用户在拉取弹窗点关闭」，只取消拉取本身（fetch + checkout + merge），
 *   不影响同时进行的其他 git 读取。
 *
 * 主进程侧先让在途的 pullRemoteBranch Promise 以 AbortError 失败（渲染层不再等待），
 * 再通知 worker 让正在跑的拉取在下一个检查点提前退出。
 */
export function abortPullRemoteBranch(rootPath?: string) {
  const cancelledIds: number[] = []
  for (const [id, pending] of pendingRequests) {
    if (pending.method !== 'pullRemoteBranch') continue
    pending.aborted = true
    cancelledIds.push(id)
    pending.reject(createAbortError())
  }
  for (const id of cancelledIds) pendingRequests.delete(id)

  if (worker && !worker.killed) {
    try {
      worker.stdin.write(`${JSON.stringify({ id: 0, method: '__abortPullInFlight', args: [rootPath ?? ''] })}\n`)
    } catch {
      // worker 已退出，无需处理
    }
  }

  return cancelledIds.length
}

/** 只读、且会被 UI 在同一时刻重复发起的查询：走「在途合并」。 */
const COALESCED_READ_METHODS = new Set([
  'isGitRepository',
  'checkGitRepository',
  'currentBranch',
  'currentBranchResult',
  'listBranches',
  'listBranchesQuick',
  'listBranchRefs',
  'resolveBranchBaseline',
])

function callWorkerCoalesced<T>(method: string, ...args: unknown[]): Promise<T> {
  const key = `${method}\u0000${JSON.stringify(args)}`
  const inflight = inflightReadRequests.get(key)
  if (inflight) return inflight as Promise<T>

  const value = callWorkerRaw<T>(method, ...args).finally(() => {
    // 仅当表里仍是本次请求时才删除，避免误删后续新一轮的同 key 请求。
    if (inflightReadRequests.get(key) === value) inflightReadRequests.delete(key)
  })
  inflightReadRequests.set(key, value)
  return value
}

function callWorker<T>(method: string, ...args: unknown[]): Promise<T> {
  return COALESCED_READ_METHODS.has(method)
    ? callWorkerCoalesced<T>(method, ...args)
    : callWorkerRaw<T>(method, ...args)
}

function callWorkerRaw<T>(method: string, ...args: unknown[]): Promise<T> {
  const child = ensureWorker()
  const id = workerNextId++
  const request: WorkerRequest = { id, method, args }
  return new Promise<T>((resolve, reject) => {
    pendingRequests.set(id, {
      method,
      resolve: resolve as (value: unknown) => void,
      reject,
      aborted: false,
    })
    child.stdin.write(`${JSON.stringify(request)}\n`, (error) => {
      if (!error) return
      pendingRequests.delete(id)
      reject(error)
    })
  })
}

/**
 * 从远程地址克隆仓库到目标目录。
 * 走与 git-tree 其他写操作同一个 nodegit worker，复用其凭据回调与取消机制。
 */
export async function cloneRepository(remoteUrl: string, targetPath: string): Promise<{ path: string; branch: string }> {
  return callWorker<{ path: string; branch: string }>('cloneRepository', remoteUrl, targetPath)
}

/**
 * 把普通文件夹就地升级成 Git 仓库：git init + 配置 origin 远程地址。
 *
 * 与 cloneRepository 的区别是「不下载任何内容」：目录里已有的文件保持原样，
 * 只是补上 .git 与 remote。已经是仓库时只更新 origin 地址。
 */
export async function initRepositoryWithRemote(
  rootPath: string,
  remoteUrl: string,
): Promise<{ path: string; branch: string; initialized: boolean; remoteUrl: string }> {
  return callWorker<{ path: string; branch: string; initialized: boolean; remoteUrl: string }>(
    'initRepositoryWithRemote',
    rootPath,
    remoteUrl,
  )
}


/**
 * 只判断「这个目录自己有没有 .git」（目录或 worktree 指针文件），不做 discover。
 * 用于编辑项目弹窗决定「配置git / 删除git配置」哪个入口出现。
 */
export async function hasLocalGitMetadata(rootPath: string): Promise<boolean> {
  return callWorker<boolean>('hasLocalGitMetadata', rootPath)
}

/**
 * 删除项目目录里的 git 配置：整体移除 .git（编辑项目弹窗里的「删除git配置」）。
 * 只动 .git，工作区文件、项目记录、分组与会话全部保留。
 */
export async function removeGitMetadata(
  rootPath: string,
): Promise<{ path: string; gitPath: string; removed: boolean }> {
  return callWorker<{ path: string; gitPath: string; removed: boolean }>(
    'removeGitMetadata',
    rootPath,
  )
}

/**
 * 取消当前所有仍在执行的、可安全中断的 git 读取请求（git-tree 面板切项目时调用）。
 * - 被取消的请求会立刻以 AbortError 失败，渲染层不再等待、也不会回填旧项目数据。
 * - 同时向 worker 发送取消指令，让进行中的 git 子进程尽快终止。
 * 写入类操作（commit / push / merge / stash / worktree 等）不在取消范围内。
 */
export function abortGitTreeRequests(rootPath?: string) {
  const cancelledIds: number[] = []
  for (const [id, pending] of pendingRequests) {
    if (!ABORTABLE_WORKER_METHODS.has(pending.method)) continue
    pending.aborted = true
    cancelledIds.push(id)
    pending.reject(createAbortError())
  }
  for (const id of cancelledIds) pendingRequests.delete(id)

  if (worker && !worker.killed) {
    // 无论渲染层此刻是否还有在途请求，都通知 worker 中止正在执行的 git 子进程/历史遍历：
    // 主进程已经丢弃这些回包，worker 侧也应该尽快停下来，把 CPU/IO 让给新项目。
    // worker 不支持该方法时静默忽略。
    try {
      worker.stdin.write(`${JSON.stringify({ id: 0, method: '__abortInFlight', args: [rootPath ?? ''] })}\n`)
    } catch {
      // worker 已退出，无需处理
    }
  }

  return cancelledIds.length
}

export async function isGitRepository(rootPath: string) {
  return callWorker<boolean>('isGitRepository', rootPath)
}

export async function checkGitRepository(rootPath: string): Promise<GitCommandResult> {
  return callWorker<GitCommandResult>('checkGitRepository', rootPath)
}

export async function gitStatusPorcelain(rootPath: string, pathspecs?: string[]): Promise<GitCommandResult> {
  return callWorker<GitCommandResult>('gitStatusPorcelain', rootPath, pathspecs)
}

export async function listTrackedFiles(rootPath: string) {
  return callWorker<string[]>('listTrackedFiles', rootPath)
}

export async function listChangedFiles(rootPath: string) {
  return callWorker<string[]>('listChangedFiles', rootPath)
}

export async function hasGitChanges(rootPath: string) {
  return callWorker<boolean>('hasGitChanges', rootPath)
}

export async function currentBranch(rootPath: string) {
  return callWorker<string>('currentBranch', rootPath)
}

export async function currentBranchResult(rootPath: string): Promise<GitCommandResult> {
  return callWorker<GitCommandResult>('currentBranchResult', rootPath)
}

export async function listBranchRefs(rootPath: string, type: 'local' | 'remote' | 'all' = 'all') {
  return callWorker<string[]>('listBranchRefs', rootPath, type)
}

export async function listBranches(rootPath: string, type: 'local' | 'remote') {
  return callWorker<string[]>('listBranches', rootPath, type)
}

/**
 * 分支初始化/刷新的一次性聚合查询：一次 worker 往返拿到
 * 当前分支 + 远程分支 + 本地分支 + 推断基线。
 *
 * 替代原先由主进程发起的 4 次独立往返，避免在 worker 拥挤（模型长任务进行中）时相互排队。
 */
export async function listBranchesWithBaseline(rootPath: string): Promise<AgentGitBranchesResult> {
  return callWorker<AgentGitBranchesResult>('listBranchesWithBaseline', rootPath)
}

/**
 * 分支栏专用的轻量查询：只取「当前分支 + 远程分支 + 本地分支」，跳过基线推断。
 *
 * 分支栏只展示当前分支名与分支列表，从不消费 baseline；而基线推断（`for-each-ref --merged`
 * 遍历源分支全部祖先）是这条链路上最大的开销，却串行阻塞在返回之前。
 * 单列一个方法而不是给 listBranchesWithBaseline 加参数，是为了让两条调用方的意图
 * 在类型和 IPC 层都显式可见，也避免误改需要基线的调用方。
 */
export async function listBranchesQuick(rootPath: string): Promise<AgentGitBranchesResult> {
  return callWorker<AgentGitBranchesResult>('listBranchesQuick', rootPath)
}

export async function resolveBranchBaseline(rootPath: string, sourceBranch: string) {
  return callWorker<string>('resolveBranchBaseline', rootPath, sourceBranch)
}

export async function getCodeReviewScope(
  rootPath: string,
  sourceBranch: string,
  targetBranch: string,
): Promise<AgentCodeReviewScope> {
  return callWorker<AgentCodeReviewScope>('getCodeReviewScope', rootPath, sourceBranch, targetBranch)
}

export async function getCodeReviewPreview(
  rootPath: string,
  sourceBranch: string,
  targetBranch: string,
  scopeConfirmed = false,
): Promise<AgentCodeReviewPreview> {
  return callWorker<AgentCodeReviewPreview>(
    'getCodeReviewPreview',
    rootPath,
    sourceBranch,
    targetBranch,
    scopeConfirmed,
  )
}

export async function listBranchRefsResult(rootPath: string, type: 'local' | 'remote'): Promise<GitCommandResult> {
  return callWorker<GitCommandResult>('listBranchRefsResult', rootPath, type)
}

export async function getCommitLog(rootPath: string, maxCount: number, skipCount: number) {
  return callWorker<GitTreeCommit[]>('getCommitLog', rootPath, maxCount, skipCount)
}

export async function getCommitLogRange(rootPath: string, startIndex: number, count: number) {
  return callWorker<{
    commits: GitTreeCommit[]
    hasMore: boolean
    hasMoreBefore: boolean
    windowStartIndex: number
    windowEndIndex: number
  }>('getCommitLogRange', rootPath, startIndex, count)
}

export async function getCommitLogAroundRef(
  rootPath: string,
  refName: string,
  beforeCount: number,
  afterCount: number,
) {
  return callWorker<{
    commits: GitTreeCommit[]
    selectedCommit: GitTreeCommit | null
    hasMore: boolean
    hasMoreBefore: boolean
    windowStartIndex: number
    windowEndIndex: number
  }>('getCommitLogAroundRef', rootPath, refName, beforeCount, afterCount)
}

export async function getCommitLogBetween(
  rootPath: string,
  fromRef: string,
  toRef: string,
  bufferCount: number,
) {
  return callWorker<{
    fromResolvedHash: string
    toResolvedHash: string
    commits: GitTreeCommit[]
    selectedCommit: GitTreeCommit | null
    hasMore: boolean
    hasMoreBefore: boolean
    windowStartIndex: number
    windowEndIndex: number
  }>('getCommitLogBetween', rootPath, fromRef, toRef, bufferCount)
}

export async function searchGitTreeCommits(rootPath: string, options: GitTreeSearchOptions) {
  return callWorker<GitTreeSearchResponse>('searchGitTreeCommits', rootPath, { ...options })
}

export async function searchCommitRefs(
  rootPath: string,
  keyword: string,
  limit: number,
  maxCommits: number,
) {
  return callWorker<GitTreeSearchResponse>('searchCommitRefs', rootPath, keyword, limit, maxCommits)
}

export async function resolveCommit(rootPath: string, commitHash: string) {
  return callWorker<GitTreeCommit | null>('resolveCommit', rootPath, commitHash)
}

export async function resolveCommitHash(rootPath: string, commitHash: string) {
  return callWorker<string>('resolveCommitHash', rootPath, commitHash)
}

export async function analyzeGitTreeCommit(rootPath: string, commitHash: string) {
  return callWorker<GitTreeCommitAnalysis | null>('analyzeGitTreeCommit', rootPath, commitHash)
}

export async function getCommitFiles(rootPath: string, commitHash: string) {
  return callWorker<GitTreeFileChange[]>('getCommitFiles', rootPath, commitHash)
}

export async function getAllCommitFiles(rootPath: string, commits: GitTreeCommit[]) {
  return callWorker<Record<string, GitTreeFileChange[]>>('getAllCommitFiles', rootPath, commits)
}

export async function getCommitFileContent(rootPath: string, commitHash: string, filePath: string) {
  return callWorker<string>('getCommitFileContent', rootPath, commitHash, filePath)
}

export async function getCommitFilePatch(rootPath: string, commitHash: string, filePath: string) {
  return callWorker<string>('getCommitFilePatch', rootPath, commitHash, filePath)
}

/**
 * HEAD 中某文件内容的读取结果，显式区分「不存在」与「读取失败」。
 * 详见 nodegit-worker.cjs 中 getHeadFileContent 的说明。
 */
export type HeadFileContentResult = {
  ok: boolean
  exists: boolean
  content: string
}

export async function getHeadFileContent(rootPath: string, filePath: string) {
  return callWorker<HeadFileContentResult>('getHeadFileContent', rootPath, filePath)
}

export async function getWorkspaceFilePatch(rootPath: string, filePath: string, isUntracked: boolean) {
  return callWorker<string>('getWorkspaceFilePatch', rootPath, filePath, isUntracked)
}

export async function isBinaryWorkspaceFile(rootPath: string, filePath: string) {
  return callWorker<boolean>('isBinaryWorkspaceFile', rootPath, filePath)
}

export async function buildGitWorkspaceSummary(rootPath: string) {
  return callWorker<string>('buildGitWorkspaceSummary', rootPath)
}

export async function aheadCount(rootPath: string) {
  return callWorker<number>('aheadCount', rootPath)
}

/**
 * 读取仓库 remote 地址（默认 origin）。
 * 非 Git 仓库或没有配置 remote 时返回空串，调用方无需做错误分支。
 */
export async function getRemoteUrl(rootPath: string, remoteName = 'origin') {
  return callWorker<string>('getRemoteUrl', rootPath, remoteName)
}

export async function fetchRemote(rootPath: string, remoteName = 'origin') {
  return callWorker<string>('fetchRemote', rootPath, remoteName)
}

export async function pushRefspecs(rootPath: string, remoteName: string, refspecs: string[]) {
  return callWorker<string>('pushRefspecs', rootPath, remoteName, refspecs)
}

export async function pullRemoteBranch(rootPath: string, remoteName: string, remoteBranch: string, localBranch?: string) {
  return callWorker<string>('pullRemoteBranch', rootPath, remoteName, remoteBranch, localBranch)
}

export async function mergeBranch(rootPath: string, sourceRef: string) {
  return callWorker<{ target: string; message: string }>('mergeBranch', rootPath, sourceRef)
}

export async function restoreWorkspaceFile(rootPath: string, filePath: string) {
  return callWorker<void>('restoreWorkspaceFile', rootPath, filePath)
}

export async function reverseApplyWorkspacePatch(rootPath: string, patch: string) {
  return callWorker<void>('reverseApplyWorkspacePatch', rootPath, patch)
}

export async function isTracked(rootPath: string, filePath: string) {
  return callWorker<boolean>('isTracked', rootPath, filePath)
}

export async function removeWorkspaceFile(rootPath: string, filePath: string) {
  return callWorker<void>('removeWorkspaceFile', rootPath, filePath)
}

export async function resetIndex(rootPath: string) {
  return callWorker<void>('resetIndex', rootPath)
}

export async function discardAllWorkspaceChanges(rootPath: string) {
  return callWorker<void>('discardAllWorkspaceChanges', rootPath)
}

export async function addPaths(rootPath: string, filePaths: string[]) {
  return callWorker<void>('addPaths', rootPath, filePaths)
}

export async function addAll(rootPath: string) {
  return callWorker<void>('addAll', rootPath)
}

export async function hasStagedChanges(rootPath: string) {
  return callWorker<boolean>('hasStagedChanges', rootPath)
}

export async function currentCommitter(rootPath: string) {
  return callWorker<{ name: string; email: string; display: string }>('currentCommitter', rootPath)
}

export async function readMergeMessage(rootPath: string) {
  return callWorker<string>('readMergeMessage', rootPath)
}

export async function createCommit(rootPath: string, message: string, amend = false) {
  return callWorker<string>('createCommit', rootPath, message, amend)
}

export async function shortHead(rootPath: string) {
  return callWorker<string>('shortHead', rootPath)
}

export async function listStashes(rootPath: string) {
  return callWorker<Array<{ index: number; hash: string; message: string; ref: string }>>('listStashes', rootPath)
}

export async function stashListPorcelain(rootPath: string) {
  return callWorker<string>('stashListPorcelain', rootPath)
}

export async function stashSubject(rootPath: string, stashRef: string) {
  return callWorker<string>('stashSubject', rootPath, stashRef)
}

export async function stashPatch(rootPath: string, stashRef: string) {
  return callWorker<string>('stashPatch', rootPath, stashRef)
}

export async function createStash(rootPath: string, message: string, filePaths: string[]) {
  return callWorker<string>('createStash', rootPath, message, filePaths)
}

export async function applyStash(rootPath: string, stashRef: string, dropAfterApply: boolean) {
  return callWorker<void>('applyStash', rootPath, stashRef, dropAfterApply)
}

export async function dropStash(rootPath: string, stashRef: string) {
  return callWorker<void>('dropStash', rootPath, stashRef)
}

export async function worktreePathForBranch(rootPath: string, branch: string) {
  return callWorker<string>('worktreePathForBranch', rootPath, branch)
}

export async function addWorktree(rootPath: string, worktreePath: string, branch: string) {
  return callWorker<string>('addWorktree', rootPath, worktreePath, branch)
}

export async function removeWorktree(rootPath: string, worktreePath: string) {
  return callWorker<string>('removeWorktree', rootPath, worktreePath)
}

export async function branchExists(rootPath: string, branch: string) {
  return callWorker<boolean>('branchExists', rootPath, branch)
}

export async function remoteBranchExists(rootPath: string, remote: string, branch: string) {
  return callWorker<boolean>('remoteBranchExists', rootPath, remote, branch)
}

export async function switchBranch(rootPath: string, branch: string, baseBranch?: string) {
  return callWorker<void>('switchBranch', rootPath, branch, baseBranch)
}

export async function setUpstream(rootPath: string, branch: string, upstream: string) {
  return callWorker<void>('setUpstream', rootPath, branch, upstream)
}

export async function getUpstream(rootPath: string, branch: string) {
  return callWorker<string>('getUpstream', rootPath, branch)
}

export async function getUpstreamDivergence(rootPath: string, branch: string) {
  return callWorker<{ upstream: string; ahead: number; behind: number }>(
    'getUpstreamDivergence',
    rootPath,
    branch,
  )
}

export async function getAllBranchUpstreams(rootPath: string, branches: string[]) {
  return callWorker<Array<{ branch: string; upstream: string; ahead: number; behind: number }>>(
    'getAllBranchUpstreams',
    rootPath,
    branches,
  )
}

export async function renameBranch(rootPath: string, oldBranch: string, newBranch: string) {
  return callWorker<void>('renameBranch', rootPath, oldBranch, newBranch)
}

export async function detachHead(rootPath: string) {
  return callWorker<void>('detachHead', rootPath)
}

export async function deleteBranch(rootPath: string, branch: string, force: boolean) {
  return callWorker<void>('deleteBranch', rootPath, branch, force)
}

export async function deleteRemoteBranch(rootPath: string, remote: string, branch: string) {
  return callWorker<void>('deleteRemoteBranch', rootPath, remote, branch)
}

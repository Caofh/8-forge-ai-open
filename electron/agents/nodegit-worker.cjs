const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const { spawn, spawnSync } = require('node:child_process')
const { rm, unlink, readFile } = require('node:fs/promises')
const { isAbsolute, join, relative, resolve, sep, dirname, basename } = require('node:path')
const { URL } = require('node:url')

const NodeGitImport = require('nodegit')
const NodeGit = NodeGitImport.default || NodeGitImport
// ===== 取消支持 =====
// git-tree 面板切换项目时，主进程会下发 __abortInFlight：这里递增 generation，
// 让正在跑的循环（revwalk 遍历 / 搜索结果组装等）尽快提前退出；
// 同时杀掉仍在运行的异步 git 子进程（例如 diff 统计）。
let abortGeneration = 0
const runningChildren = new Set()

function isAborted(generation) {
  return generation !== abortGeneration
}

function abortInFlight() {
  abortGeneration += 1
  const children = Array.from(runningChildren)
  runningChildren.clear()
  for (const child of children) {
    try {
      child.kill('SIGKILL')
    } catch {
    }
  }
  return abortGeneration
}

// 拉取任务的取消是单独一套代号：用户在拉取弹窗点「关闭」时，主进程下发 __abortPullInFlight。
// 不复用 abortGeneration，是为了不误伤同时进行的 git-tree 读取——
// 读取循环一旦被打断会返回不完整数据，而这里的取消只应该作用于拉取本身。
let pullAbortGeneration = 0

function isPullAborted(generation) {
  return generation !== pullAbortGeneration
}

function abortPullInFlight() {
  pullAbortGeneration += 1
  return pullAbortGeneration
}

/** 与主进程 AgentErrors.ABORTED 保持一致的取消错误标识。 */
function createAbortError() {
  const error = new Error('agent.errors.aborted')
  error.name = 'AbortError'
  return error
}

function ok(stdout = '', stderr = '') {
  return { stdout, stderr, exitCode: 0 }
}

function fail(error) {
  const message = error instanceof Error ? error.message : String(error)
  return { stdout: '', stderr: message, exitCode: 1 }
}

function errorText(value) {
  if (value instanceof Error) {
    return [value.name, value.message, value.stack].filter(Boolean).join(' ')
  }
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

function resolveGitDir(rootPath) {
  const gitPath = join(rootPath, '.git')
  if (!fs.existsSync(gitPath)) return ''

  try {
    const stats = fs.statSync(gitPath)
    if (stats.isDirectory()) return gitPath
    if (stats.isFile()) {
      const content = fs.readFileSync(gitPath, 'utf8')
      const match = content.match(/^gitdir:\s*(.+)$/mi)
      if (!match?.[1]) return ''
      const gitdir = match[1].trim()
      return isAbsolute(gitdir) ? gitdir : resolve(rootPath, gitdir)
    }
  } catch {
  }

  return ''
}

async function openRepository(rootPath) {
  const candidates = Array.from(new Set([
    resolveGitDir(rootPath),
    rootPath,
  ].filter(Boolean)))

  try {
    const discovered = await NodeGit.Repository.discover(rootPath, 0, '')
    if (discovered) candidates.unshift(discovered)
  } catch {
  }

  for (const candidate of candidates) {
    try {
      return await NodeGit.Repository.open(candidate)
    } catch {
    }
  }

  throw new Error(`无法打开 Git 仓库：${rootPath}`)
}

async function tryOpenRepository(rootPath) {
  try {
    return await openRepository(rootPath)
  } catch {
    return null
  }
}

function hasGitMetadata(rootPath) {
  return Boolean(resolveGitDir(rootPath))
}

/**
 * 只判断「这个目录自己有没有 .git」（目录或 worktree 指针文件），不做 discover。
 *
 * 与 isGitRepository 的区别：父级目录是仓库时，isGitRepository 会返回 true（libgit2 discover），
 * 但那种情况下这个目录里并没有自己的 .git，编辑项目弹窗不该给出「删除git配置」——
 * 删不到东西，也不该让人以为能删掉父仓库的配置。
 */
function hasLocalGitMetadata(rootPath) {
  return hasGitMetadata(String(rootPath || '').trim())
}

async function isGitRepository(rootPath) {
  if (hasGitMetadata(rootPath)) return true
  return Boolean(await tryOpenRepository(rootPath))
}

async function checkGitRepository(rootPath) {
  return await isGitRepository(rootPath) ? ok('true\n') : { stdout: '', stderr: '', exitCode: 1 }
}

function toSlashPath(path) {
  return path.replace(/\\/g, '/')
}

function normalizePathspec(path) {
  return toSlashPath(path.trim())
}

// ===== git 子进程环境兜底 =====
// app 从 Dock/Finder 启动时，Electron 进程继承的 PATH 只有系统默认值
// （/usr/bin:/bin:/usr/sbin:/sbin），而 git 的钩子脚本（Git LFS 的
// post-checkout / post-commit / post-merge / pre-push 等）依赖 Homebrew 等
// 目录里的可执行文件（如 /opt/homebrew/bin/git-lfs）。钩子找不到可执行文件时
// 会以非 0 退出，于是即使 git 本身已成功（如 "Switched to branch 'x'"），
// 子进程退出码仍会被上层判定为失败并弹出错误框。
// 这里为所有 git 子进程补齐常见可执行目录，与主进程 mcp-service.ts 的
// getFallbackExecutableSearchPaths() 保持同一套兜底规则。
const GIT_FALLBACK_SEARCH_PATHS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  '~/.local/bin',
  '~/.nvm/current/bin',
  '~/.volta/bin',
  '~/.asdf/shims',
]

function expandTildePath(value) {
  const home = process.env.HOME || process.env.USERPROFILE || ''
  if (!home) return value
  if (value === '~') return home
  if (value.startsWith('~/')) return join(home, value.slice(2))
  return value
}

function gitEnv() {
  const delimiter = process.platform === 'win32' ? ';' : ':'
  const pathSet = new Set()
  for (const item of [process.env.PATH || '', ...GIT_FALLBACK_SEARCH_PATHS]) {
    for (const part of item.split(delimiter)) {
      const trimmed = part.trim()
      if (trimmed) pathSet.add(expandTildePath(trimmed))
    }
  }
  return { ...process.env, PATH: Array.from(pathSet).join(delimiter) }
}

function gitCommand(rootPath, args, input) {
  const result = spawnSync('git', args, {
    cwd: rootPath,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: gitEnv(),
  })
  if (result.status !== 0) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim()
    throw new Error(detail || `git ${args.join(' ')} failed`)
  }
  return String(result.stdout || '')
}

function gitCommandLimited(rootPath, args, maxBuffer = 4 * 1024 * 1024) {
  const result = spawnSync('git', args, {
    cwd: rootPath,
    encoding: 'utf8',
    maxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: gitEnv(),
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim()
    throw new Error(detail || `git ${args.join(' ')} failed`)
  }
  return String(result.stdout || '')
}

function gitExitCode(rootPath, args) {
  const result = spawnSync('git', args, {
    cwd: rootPath,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'ignore'],
    env: gitEnv(),
  })
  return result.status
}

/**
 * 异步执行 git 命令，并登记到 runningChildren。
 * 与 spawnSync 版本不同，它可以在项目切换（__abortInFlight）时被真正杀掉，
 * 因此用于搜索这类可能长时间运行的读取。
 */
function gitCommandAsync(rootPath, args, maxBuffer = 32 * 1024 * 1024) {
  return new Promise((resolveOutput, rejectOutput) => {
    const child = spawn('git', args, {
      cwd: rootPath,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv(),
    })
    runningChildren.add(child)
    let stdout = ''
    let stderr = ''
    let killed = false

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (stdout.length > maxBuffer) {
        killed = true
        child.kill('SIGKILL')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      runningChildren.delete(child)
      rejectOutput(error)
    })
    child.on('close', (code) => {
      runningChildren.delete(child)
      // 被取消（杀进程）时返回空输出，由调用方的 generation 检查决定最终结果。
      if (killed || child.killed) {
        resolveOutput('')
        return
      }
      if (code !== 0) {
        const detail = `${stderr || ''}${stdout || ''}`.trim()
        if (!detail) {
          resolveOutput('')
          return
        }
        rejectOutput(new Error(detail || `git ${args.join(' ')} failed`))
        return
      }
      resolveOutput(stdout)
    })
  })
}

function streamedGitDiffStats(rootPath, args, maxBytes) {
  return new Promise((resolveStats, reject) => {
    const child = spawn('git', args, {
      cwd: rootPath,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: gitEnv(),
    })
    runningChildren.add(child)
    let diffBytes = 0
    let currentFileBytes = 0
    let maxFileDiffBytes = 0
    let pendingLine = Buffer.alloc(0)
    let stopped = false

    const accountLine = (line) => {
      if (line.subarray(0, 11).toString() === 'diff --git ') {
        maxFileDiffBytes = Math.max(maxFileDiffBytes, currentFileBytes)
        currentFileBytes = 0
      }
      currentFileBytes += line.length
    }

    child.stdout.on('data', (chunk) => {
      diffBytes += chunk.length
      const data = pendingLine.length ? Buffer.concat([pendingLine, chunk]) : chunk
      let cursor = 0
      let newline = data.indexOf(10, cursor)
      while (newline >= 0) {
        accountLine(data.subarray(cursor, newline + 1))
        cursor = newline + 1
        newline = data.indexOf(10, cursor)
      }
      pendingLine = data.subarray(cursor)
      if (!stopped && diffBytes > maxBytes) {
        stopped = true
        child.kill('SIGTERM')
      }
    })
    child.on('error', reject)
    child.on('close', (code) => {
      runningChildren.delete(child)
      if (pendingLine.length) accountLine(pendingLine)
      maxFileDiffBytes = Math.max(maxFileDiffBytes, currentFileBytes)
      if (stopped) {
        resolveStats({
          diffBytes: maxBytes + 1,
          maxFileDiffBytes: Math.min(maxFileDiffBytes, maxBytes + 1),
        })
        return
      }
      if (code !== 0) {
        reject(new Error(`git ${args.join(' ')} failed`))
        return
      }
      resolveStats({ diffBytes, maxFileDiffBytes })
    })
  })
}

const CODE_REVIEW_LIMITS = Object.freeze({
  safeCommits: 300,
  safeFiles: 500,
  safeLines: 30_000,
  safeDiffBytes: 10 * 1024 * 1024,
  safeBinaryFiles: 30,
  maxCommits: 1_000,
  maxFiles: 2_000,
  maxLines: 100_000,
  maxDiffBytes: 20 * 1024 * 1024,
  maxFileDiffBytes: 5 * 1024 * 1024,
  maxBinaryFiles: 100,
  diffContextLines: 80,
})

function statusHas(statusBit, value) {
  return (statusBit & value) !== 0
}

function statusCodeFromStatus(statusFile) {
  const bit = statusFile.statusBit()
  const status = NodeGit.Status.STATUS
  if (statusHas(bit, status.CONFLICTED)) return 'UU'

  const indexStatus = statusHas(bit, status.INDEX_RENAMED) ? 'R'
    : statusHas(bit, status.INDEX_NEW) ? 'A'
      : statusHas(bit, status.INDEX_DELETED) ? 'D'
        : statusHas(bit, status.INDEX_MODIFIED) ? 'M'
          : statusHas(bit, status.INDEX_TYPECHANGE) ? 'T'
            : ' '
  const worktreeStatus = statusHas(bit, status.WT_RENAMED) ? 'R'
    : statusHas(bit, status.WT_NEW) ? '?'
      : statusHas(bit, status.WT_DELETED) ? 'D'
        : statusHas(bit, status.WT_MODIFIED) ? 'M'
          : statusHas(bit, status.WT_TYPECHANGE) ? 'T'
            : ' '
  if (indexStatus === ' ' && worktreeStatus === '?') return '??'
  const code = `${indexStatus}${worktreeStatus}`
  return code.trim() ? code : 'M '
}

async function getStatusFiles(rootPath, pathspecs) {
  const repo = await openRepository(rootPath)
  // 关闭重命名检测（RENAMES_HEAD_TO_INDEX / RENAMES_INDEX_TO_WORKDIR）。
  // NodeGit 开启后会把手动“删除旧文件 + 新增新文件”（如移动文件）折叠成单条 `R`
  // 重命名记录且只保留新路径，导致旧文件不展示、其删除状态丢失。
  // 关闭后与真实 `git status --porcelain` 行为一致：删除与新增分别成两条独立记录，
  // 便于文件状态面板完整展示所有变更文件。
  const files = await repo.getStatusExt({
    flags: NodeGit.Status.OPT.INCLUDE_UNTRACKED
      | NodeGit.Status.OPT.RECURSE_UNTRACKED_DIRS,
    pathspec: pathspecs?.length ? pathspecs.map(normalizePathspec) : undefined,
  })
  return files.map((file) => ({ file, code: statusCodeFromStatus(file) }))
}

async function gitStatusPorcelain(rootPath, pathspecs) {
  try {
    const statuses = await getStatusFiles(rootPath, pathspecs)
    const output = statuses
      .map(({ file, code }) => `${code.padEnd(2, ' ')} ${file.path()}`)
      .join('\n')
    return ok(output ? `${output}\n` : '')
  } catch (error) {
    return fail(error)
  }
}

async function listTrackedFiles(rootPath) {
  const repo = await openRepository(rootPath)
  const index = await repo.refreshIndex()
  return index.entries().map((entry) => entry.path).filter(Boolean)
}

async function listChangedFiles(rootPath) {
  return (await getStatusFiles(rootPath)).map(({ file }) => file.path()).filter(Boolean)
}

async function hasGitChanges(rootPath) {
  const status = await gitStatusPorcelain(rootPath)
  if (status.exitCode !== 0) throw new Error(status.stderr || 'git status failed')
  return Boolean(status.stdout.trim())
}

/**
 * 读取 HEAD 指向的分支名（不要求该分支已存在）。
 *
 * 空仓库（git init 后还没有任何提交）里 getCurrentBranch() 会失败，
 * 但 .git/HEAD 依然是 `ref: refs/heads/xxx`，此时分支名是确定的，
 * 不能退化成 'HEAD'——否则提交后推送会指向 refs/heads/HEAD 这种非法分支。
 */
function readSymbolicHeadBranch(rootPath) {
  const gitDir = resolveGitDir(rootPath)
  if (!gitDir) return ''
  try {
    const head = fs.readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
    const match = head.match(/^ref:\s*refs\/heads\/(.+)$/)
    return match ? match[1].trim() : ''
  } catch {
    return ''
  }
}

async function currentBranch(rootPath) {
  const repo = await openRepository(rootPath)
  try {
    const ref = await repo.getCurrentBranch()
    return ref.shorthand() || 'HEAD'
  } catch {
    // 空仓库 / detached HEAD 之外的失败，尽量回退到 HEAD 文件里的分支名。
    return readSymbolicHeadBranch(rootPath) || 'HEAD'
  }
}

async function currentBranchResult(rootPath) {
  try {
    return ok(`${await currentBranch(rootPath)}\n`)
  } catch (error) {
    return fail(error)
  }
}

async function referenceNames(rootPath, type) {
  const repo = await openRepository(rootPath)
  const refs = await repo.getReferences()
  const names = refs
    .map((ref) => ref.name())
    .filter((name) => {
      if (type === 'local') return name.startsWith('refs/heads/')
      if (type === 'remote') return name.startsWith('refs/remotes/')
      return name.startsWith('refs/heads/') || name.startsWith('refs/remotes/') || name.startsWith('refs/tags/')
    })
    .filter((name) => !name.endsWith('/HEAD'))
  return Array.from(new Set(names)).sort((a, b) => a.localeCompare(b))
}

async function listBranchRefs(rootPath, type = 'all') {
  return referenceNames(rootPath, type)
}

async function listBranches(rootPath, type) {
  const prefix = type === 'local' ? 'refs/heads/' : 'refs/remotes/'
  return (await referenceNames(rootPath, type)).map((name) => name.replace(prefix, ''))
}

/**
 * 把一组完整 ref 名拆成「本地分支 / 远程分支」，并统一去重 + 排序。
 * 供 listBranchesWithBaseline（NodeGit 路径）与 listBranchesQuick（git 路径）共用，
 * 保证两条实现产出的分支名列表逐字符一致。
 */
function splitBranchNames(names) {
  const localBranches = []
  const remoteBranches = []
  for (const raw of names) {
    const name = String(raw || '')
    if (name.endsWith('/HEAD')) continue
    if (name.startsWith('refs/heads/')) localBranches.push(name.slice('refs/heads/'.length))
    else if (name.startsWith('refs/remotes/')) remoteBranches.push(name.slice('refs/remotes/'.length))
  }
  const sortNames = (list) => Array.from(new Set(list)).sort((a, b) => a.localeCompare(b))
  return { localBranches: sortNames(localBranches), remoteBranches: sortNames(remoteBranches) }
}

/**
 * 分支栏专用的轻量查询：只产出「当前分支 + 本地分支 + 远程分支」三个展示字段。
 *
 * 与 listBranchesWithBaseline 的唯一差别是**不做基线（派生来源）推断**。
 * 基线推断需要额外的 `for-each-ref --merged`（遍历源分支的全部祖先，仓库越大越慢），
 * 而分支栏从不消费该字段——它被算出来就被丢弃，却串行阻塞在返回之前，
 * 于是分支栏长时间停在「未识别分支」。需要基线的 Git 控制面板 / 代码审查弹窗
 * 仍走 listBranchesWithBaseline，行为不变。
 *
 * 这里进一步收敛为**一次** git 进程：用 `%(HEAD)` 原子直接标出当前分支，
 * 因此不必再单独 spawn 一次 symbolic-ref，也不必用 NodeGit 打开仓库。
 */
async function listBranchesQuick(rootPath) {
  try {
    const stdout = gitCommand(rootPath, [
      'for-each-ref',
      '--format=%(refname)\t%(HEAD)',
      'refs/heads',
      'refs/remotes',
    ])
    const names = []
    let current = ''
    for (const line of stdout.split('\n')) {
      if (!line) continue
      const tabIndex = line.indexOf('\t')
      const name = tabIndex >= 0 ? line.slice(0, tabIndex) : line
      const marker = tabIndex >= 0 ? line.slice(tabIndex + 1) : ''
      if (!name) continue
      names.push(name)
      // `*` 标记且只会出现在 refs/heads 上。
      if (marker === '*' && name.startsWith('refs/heads/')) {
        current = name.slice('refs/heads/'.length)
      }
    }
    // 没有 `*` 标记时有两种可能：detached HEAD 或 unborn 分支（HEAD 指向尚不存在的 ref）。
    // 为忠实复刻 NodeGit getCurrentBranch().shorthand() 的既有语义，这里再区分一次
    // （只在无标记这一少数情况下多一次很轻的 rev-parse）：
    //   detached HEAD → 'HEAD'（旧实现即如此，不能改成 'current'，否则 UI 会显示成“未识别分支”）
    //   unborn        → 'current'
    if (!current) {
      current = gitExitCode(rootPath, ['rev-parse', '--verify', '--quiet', 'HEAD']) === 0 ? 'HEAD' : 'current'
    }
    const { localBranches, remoteBranches } = splitBranchNames(names)
    return { current, branches: remoteBranches, localBranches }
  } catch {
    // git 不可用的极端环境下退回 NodeGit 枚举（只损失速度，不损失功能）。
    const repo = await openRepository(rootPath)
    let current = 'current'
    try {
      const ref = await repo.getCurrentBranch()
      current = ref.shorthand() || 'current'
    } catch {
      current = 'current'
    }
    const refs = await repo.getReferences()
    const { localBranches, remoteBranches } = splitBranchNames(refs.map((ref) => ref.name()))
    return { current, branches: remoteBranches, localBranches }
  }
}

/**
 * 分支初始化/刷新的一次性聚合查询。
 *
 * 旧实现由主进程发起 4 次独立 worker 往返（currentBranch + remote/local 分支 + 基线推断），
 * 每次都要各自 openRepository（NodeGit native 打开）或 spawn 子进程；而 worker 是单进程、
 * 内部多处使用阻塞式 spawnSync，主进程被模型长任务占用时这些请求会相互排队。
 *
 * 这里在同一次调用内只打开一次仓库，复用同一组 ref 名，把往返次数从 4 次降到 1 次，
 * 显著缩短分支栏首屏与刷新在拥挤期的等待时间。返回结构与原来的 4 个接口等价。
 */
async function listBranchesWithBaseline(rootPath) {
  const repo = await openRepository(rootPath)
  // 与主进程原实现保持一致：拿不到当前分支时回退为 'current'（而非 'HEAD'）。
  let current = 'current'
  try {
    const ref = await repo.getCurrentBranch()
    current = ref.shorthand() || 'current'
  } catch {
    current = 'current'
  }

  // 复用同一次 getReferences 结果同时产出本地/远程分支，避免重复打开仓库。
  // 拆分逻辑与 listBranchesQuick 共用同一个 helper，避免两条实现产出的列表漂移。
  const refs = await repo.getReferences()
  const { localBranches, remoteBranches } = splitBranchNames(refs.map((ref) => ref.name()))

  let baseline = ''
  try {
    baseline = await resolveBranchBaseline(rootPath, current || 'current')
  } catch {
    baseline = ''
  }

  return {
    current: current || 'current',
    branches: remoteBranches,
    localBranches,
    baseline,
  }
}

// 枚举“源分支 tip 的祖先”分支，并尽量一次拿到各候选到源的距离。
//
// 优先使用 `%(ahead-behind:<源>)` 原子（Git ≥ 2.41）：它在同一个 git 进程内一次遍历
// 就为所有 ref 算出 ahead/behind，替代对每个候选 spawn 一次 `git rev-list --count`。
// 在分支极多的仓库（如某些 monorepo：1679 个 ref、365 个祖先候选）这是 13～16 秒
// 与 ~140ms 的差别——而该耗时此前串行包含在 listBranchesWithBaseline 里，直接导致
// 分支栏长时间显示“未识别分支”。
//
// 旧版 git 不认识该原子并会致命退出，此时回退到不含距离的格式：距离字段留空，
// 由调用方用 rev-list 兜底补齐，只损失速度、不损失功能。
function forEachMergedRefsWithDistance(rootPath, sourceHash) {
  const refs = ['refs/heads', 'refs/remotes']
  const baseFields = '%(refname)%00%(objectname)%00%(refname:short)'
  try {
    return gitCommand(rootPath, ['for-each-ref', `--merged=${sourceHash}`, `--format=${baseFields}%00%(ahead-behind:${sourceHash})`, ...refs])
  } catch {
    return gitCommand(rootPath, ['for-each-ref', `--merged=${sourceHash}`, `--format=${baseFields}`, ...refs])
  }
}

// 基于真实 git 祖先关系推断某个源分支的“基线分支”（派生来源）。
// 判定规则：在所有候选分支中，只保留“其 tip 是源分支 tip 的祖先”的分支（merge-base --is-ancestor），
// 再按“距离最近（ahead 数最小）→ trunk（master/main/develop…）→ 优先远程”排序选出最佳基线。
// 返回的分支名与前端展示一致（本地无前缀，远程为 origin/xxx）。
async function resolveBranchBaseline(rootPath, sourceBranch) {
  const source = String(sourceBranch || '').trim().replace(/^remotes\//, '')
  if (!source) return ''
  // 用 git rev-parse 解析源分支 tip hash（无需 nodegit openRepository，避免额外 native 开销）。
  let sourceHash = ''
  try {
    sourceHash = gitCommand(rootPath, ['rev-parse', '--verify', `${source}^{commit}`]).trim()
  } catch {
    sourceHash = ''
  }
  if (!sourceHash || !/^[0-9a-f]{40}$/i.test(sourceHash)) return ''

  // 只枚举“源分支 tip 的祖先”分支：单次 for-each-ref --merged=<源> 完成祖先过滤，
  // 避免旧实现对每个候选分支 spawn `git merge-base --is-ancestor` 的子进程（仓库分支多时
  // 会触发上百次进程拉起，耗时数秒）。同为一次调用一并拿到候选的 tip hash。
  // --merged 天然只返回祖先，因此可省去 /HEAD 之外绝大部分分支的祖先判断。
  //
  // 距离也一并由 `%(ahead-behind:<源>)` 原子在本次调用内算出：
  // 原先在下面的 pool 循环里对每个候选 spawn 一次 `git rev-list --count <候选>..<源>`，
  // 在分支极多的仓库（如某些 monorepo：1679 个 ref、365 个祖先候选）会拉起上百次
  // git 进程，实测单次基线推断耗时 13～16 秒，直接把整条 listBranchesWithBaseline
  // 拖成“分支栏长时间显示未识别分支”。ahead-behind 原子由 git 在进程内一次遍历算出，
  // 同一个 2.6G 仓库实测从 ~15000ms 降到 ~140ms，且完全不改变选取结果。
  // 由于 --merged 已保证候选是源的祖先，此处恒有 ahead=0、behind=距离（与
  // `rev-list --count 候选..源` 等价），因此取第 2 个数作为 distance。
  //
  // `%(ahead-behind:)` 原子需要 Git ≥ 2.41：在更旧的 git 上引用未知原子会让 for-each-ref
  // 直接致命退出（"未知的字段名"）。因此这里做一次降级：旧版 git 回退到不带距离的格式，
  // 距离留空，由下面的 rev-list 兜底补齐，保证功能不退化为报错。
  const refOutput = forEachMergedRefsWithDistance(rootPath, sourceHash)
  const sourceShort = source.replace(/^origin\//, '')
  const candidates = []
  const trunkCandidates = []
  for (const line of refOutput.split('\n')) {
    if (!line) continue
    const [fullRef, hash, name, aheadBehind = ''] = line.split('\0')
    if (!fullRef || !hash || !name) continue
    if (fullRef.endsWith('/HEAD')) continue
    // 过滤裸露的 remote 组名（refs/remotes/origin 指向的是组而非具体分支）。
    // 注意：绝不能按 short 名是否含 "/" 判断——本地单段分支（如 dev、master）同样不含 "/"，
    // 之前会因此被误杀（如 skiingH5 的 `dev` 分支），导致候选只剩 origin/dev 与 origin/dev-ttt。
    // 必须用完整 ref 判断是否为"无子路径的远程组名"。
    if (fullRef.startsWith('refs/remotes/') && !fullRef.slice('refs/remotes/'.length).includes('/')) continue
    // 排除源分支自身及其同 tip 的远程镜像（origin/<source>），避免把"自己"当成基线。
    // 否则当源分支与远程镜像同 tip 时（如 dev-ttt 与 origin/dev-ttt 均为 fb16daf），
    // 会因 distance=0 且为远程而得分最低被误选。
    if (name === source) continue
    if (name === `origin/${sourceShort}`) continue
    // ahead-behind 原子输出形如 "0 243"（ahead behind）。--merged 保证候选是源的祖先，
    // 因此 behind 即为该候选到源的距离。解析失败时保留 null，下面回退到 rev-list 兜底。
    const distanceParts = String(aheadBehind || '').trim().split(/\s+/)
    const behind = Number.parseInt(distanceParts[1] ?? '', 10)
    const candidate = { name, hash, distance: Number.isInteger(behind) ? behind : null }
    candidates.push(candidate)
    const short = name.replace(/^origin\//, '')
    if (/^(master|main|develop|development)$/.test(short)) trunkCandidates.push(candidate)
  }
  if (!candidates.length) return ''

  // 打分为会为 trunk 分支让出 -1000 的权重，因此只要存在 trunk 候选（master/main/develop 及其
  // origin 版），它必然优于所有非 trunk 候选（除非非 trunk 与 trunk 的 ahead 差距超过 900，这在
  // 同一仓库的候选间几乎不可能）。因此只需对 trunk 候选算「相对源分支的距离」即可选出最佳基线，
  // 避免对全部祖先分支逐个 spawn `git rev-list --count`（祖先多时仍会上百次进程拉起，耗时数秒）。
  const pool = trunkCandidates.length ? trunkCandidates : candidates

  let best = ''
  let bestScore = Infinity
  for (const { name: candidate, hash: candidateHash, distance: knownDistance } of pool) {
    // 正常路径：距离已由上面的 ahead-behind 原子给出，无需任何子进程。
    // 保留 rev-list 兜底，仅用于 git 版本过低/原子不受支持导致解析失败的极端情况。
    let distance = knownDistance
    if (distance === null) {
      try {
        distance = parseInt(gitCommandLimited(rootPath, ['rev-list', '--count', `${candidateHash}..${sourceHash}`]).trim(), 10) || 0
      } catch {
        distance = 0
      }
    }
    const short = candidate.replace(/^origin\//, '')
    const isRemote = candidate.startsWith('origin/')
    const isTrunk = /^(master|main|develop|development)$/.test(short)
    // 分数越低越优：距离最近优先；trunk 让步到最前。
    // tie-break：trunk 池优先选远程（如 origin/master vs master 同 tip 时选远程，与用户“目标分支用远端”心智一致）；
    // 非 trunk 池优先选本地（如 dev vs origin/dev 同 tip 时选本地，因为本地才是真实派生源）。
    let score = distance
    if (isTrunk) score -= 1000
    if (isTrunk && isRemote) score -= 0.5
    if (!isTrunk && !isRemote) score -= 0.5
    if (score < bestScore) {
      bestScore = score
      best = candidate
    }
  }
  return best
}

async function resolveCodeReviewCommit(repo, refName) {
  const hash = await resolveRefCommitHash(repo, refName)
  if (!hash) throw new Error(`无法解析分支：${refName}`)
  return repo.getCommit(hash)
}

async function emptyMergeTree(repo) {
  const builder = await NodeGit.Treebuilder.create(repo, undefined)
  const oid = await builder.write()
  return repo.getTree(oid)
}

function mergeTreeConflictPaths(index) {
  return new Set(index.entries()
    .filter((entry) => NodeGit.Index.entryIsConflict(entry))
    .map((entry) => entry.path)
    .filter(Boolean))
}

async function checkoutMergeIndexToDirectory(repo, index, directory, targetBranch, sourceBranch) {
  await fs.promises.rm(directory, { recursive: true, force: true })
  await fs.promises.mkdir(directory, { recursive: true })
  await NodeGit.Checkout.index(repo, index, {
    targetDirectory: directory,
    checkoutStrategy: NodeGit.Checkout.STRATEGY.FORCE
      | NodeGit.Checkout.STRATEGY.ALLOW_CONFLICTS
      | NodeGit.Checkout.STRATEGY.CONFLICT_STYLE_MERGE
      | NodeGit.Checkout.STRATEGY.DONT_UPDATE_INDEX,
    ancestorLabel: 'base',
    ourLabel: targetBranch,
    theirLabel: sourceBranch,
  })
}

function addMergeTreeEntry(root, filePath, entry) {
  const parts = filePath.split('/').filter(Boolean)
  if (!parts.length) return
  let node = root
  for (const part of parts.slice(0, -1)) {
    if (!node.directories.has(part)) node.directories.set(part, { files: new Map(), directories: new Map() })
    node = node.directories.get(part)
  }
  node.files.set(parts.at(-1), { id: entry.id, mode: entry.mode })
}

async function writeMergeTreeNode(repo, node) {
  const builder = await NodeGit.Treebuilder.create(repo, undefined)
  for (const [name, entry] of node.files) {
    await builder.insert(name, entry.id, entry.mode)
  }
  for (const [name, child] of node.directories) {
    const childOid = await writeMergeTreeNode(repo, child)
    await builder.insert(name, childOid, 16384)
  }
  return builder.write()
}

async function writeConflictFreeMergeTree(repo, index, directory, targetBranch, sourceBranch) {
  const conflictPaths = mergeTreeConflictPaths(index)
  if (!conflictPaths.size) {
    const treeOid = await index.writeTreeTo(repo)
    return { tree: await repo.getTree(treeOid), conflictPaths }
  }

  // NodeGit cannot write an index containing conflict stages. Materialize its
  // conflict markers in a temporary directory, then build a separate tree
  // from the rendered blobs; the repository/worktree and the in-memory index
  // remain untouched.
  await checkoutMergeIndexToDirectory(repo, index, directory, targetBranch, sourceBranch)
  const renderedBlobs = new Map()
  for (const filePath of conflictPaths) {
    const absolutePath = join(directory, filePath)
    const content = await readFile(absolutePath).catch(() => null)
    if (content) renderedBlobs.set(filePath, await repo.createBlobFromBuffer(content))
  }

  const entriesByPath = new Map()
  for (const entry of index.entries()) {
    const filePath = entry.path
    const stage = NodeGit.Index.entryStage(entry)
    const current = entriesByPath.get(filePath) || {}
    if (stage === 0) current.normal = entry
    else current[stage] = entry
    entriesByPath.set(filePath, current)
  }

  const root = { files: new Map(), directories: new Map() }
  for (const [filePath, entries] of entriesByPath) {
    const entry = renderedBlobs.has(filePath)
      ? { id: renderedBlobs.get(filePath), mode: (entries[2] || entries[3] || entries.normal)?.mode }
      : entries.normal || entries[2] || entries[3]
    if (entry?.id && entry.mode) addMergeTreeEntry(root, filePath, entry)
  }

  const treeOid = await writeMergeTreeNode(repo, root)
  return { tree: await repo.getTree(treeOid), conflictPaths }
}

function parseCodeReviewNumstat(output) {
  let additions = 0
  let deletions = 0
  let changedFiles = 0
  let binaryFiles = 0
  for (const line of String(output || '').split('\n')) {
    if (!line.trim()) continue
    const [added = '-', deleted = '-'] = line.split('\t')
    changedFiles += 1
    if (added === '-' || deleted === '-') {
      binaryFiles += 1
      continue
    }
    additions += Number.parseInt(added, 10) || 0
    deletions += Number.parseInt(deleted, 10) || 0
  }
  return { additions, deletions, changedFiles, binaryFiles }
}

async function getCodeReviewScope(rootPath, sourceBranch, targetBranch) {
  const repo = await openRepository(rootPath)
  const targetCommit = await resolveCodeReviewCommit(repo, targetBranch)
  const sourceCommit = await resolveCodeReviewCommit(repo, sourceBranch)
  const sourceOid = sourceCommit.id().toString()
  const targetOid = targetCommit.id().toString()
  let mergeBaseOid = ''
  try {
    mergeBaseOid = (await NodeGit.Merge.base(repo, targetCommit.id(), sourceCommit.id())).toString()
  } catch {
  }

  let relation = 'unrelated'
  if (mergeBaseOid) {
    const targetIsAncestor = gitExitCode(rootPath, ['merge-base', '--is-ancestor', targetOid, sourceOid]) === 0
    const sourceIsAncestor = gitExitCode(rootPath, ['merge-base', '--is-ancestor', sourceOid, targetOid]) === 0
    relation = targetIsAncestor ? 'ancestor' : sourceIsAncestor ? 'source-behind' : 'diverged'
  }

  if (relation === 'unrelated') {
    return {
      sourceBranch: sourceBranch.trim(), targetBranch: targetBranch.trim(), sourceOid, targetOid, mergeBaseOid,
      relation, commitCount: 0, changedFiles: 0, additions: 0, deletions: 0, diffBytes: 0,
      maxFileDiffBytes: 0, conflictFiles: 0, binaryFiles: 0, level: 'blocked', allowed: false,
      requiresConfirmation: false, reasonCodes: ['UNRELATED_HISTORIES'],
    }
  }

  const commitCount = Number.parseInt(gitCommandLimited(rootPath, ['rev-list', '--count', `${targetOid}..${sourceOid}`]).trim(), 10) || 0
  const numstat = parseCodeReviewNumstat(gitCommandLimited(rootPath, ['diff', '--numstat', '--no-ext-diff', targetOid, sourceOid], 2 * 1024 * 1024))
  const diffStats = await streamedGitDiffStats(rootPath, [
    'diff',
    `--unified=${CODE_REVIEW_LIMITS.diffContextLines}`,
    '--binary',
    '--no-ext-diff',
    targetOid,
    sourceOid,
  ], CODE_REVIEW_LIMITS.maxDiffBytes)
  const totalLines = numstat.additions + numstat.deletions
  const reasonCodes = []
  if (relation !== 'ancestor') reasonCodes.push('TARGET_NOT_ANCESTOR')
  if (commitCount === 0 && numstat.changedFiles === 0) reasonCodes.push('NO_CHANGES')
  if (commitCount > CODE_REVIEW_LIMITS.maxCommits) reasonCodes.push('TOO_MANY_COMMITS')
  if (numstat.changedFiles > CODE_REVIEW_LIMITS.maxFiles) reasonCodes.push('TOO_MANY_FILES')
  if (totalLines > CODE_REVIEW_LIMITS.maxLines) reasonCodes.push('TOO_MANY_LINES')
  if (diffStats.diffBytes > CODE_REVIEW_LIMITS.maxDiffBytes) reasonCodes.push('DIFF_TOO_LARGE')
  if (diffStats.maxFileDiffBytes > CODE_REVIEW_LIMITS.maxFileDiffBytes) reasonCodes.push('FILE_DIFF_TOO_LARGE')
  if (numstat.binaryFiles > CODE_REVIEW_LIMITS.maxBinaryFiles) reasonCodes.push('TOO_MANY_BINARY_FILES')

  const blocked = reasonCodes.length > 0
  const requiresConfirmation = !blocked && (
    commitCount > CODE_REVIEW_LIMITS.safeCommits
    || numstat.changedFiles > CODE_REVIEW_LIMITS.safeFiles
    || totalLines > CODE_REVIEW_LIMITS.safeLines
    || diffStats.diffBytes > CODE_REVIEW_LIMITS.safeDiffBytes
    || numstat.binaryFiles > CODE_REVIEW_LIMITS.safeBinaryFiles
  )
  return {
    sourceBranch: sourceBranch.trim(), targetBranch: targetBranch.trim(), sourceOid, targetOid, mergeBaseOid,
    relation, commitCount, changedFiles: numstat.changedFiles, additions: numstat.additions,
    deletions: numstat.deletions, diffBytes: diffStats.diffBytes,
    maxFileDiffBytes: diffStats.maxFileDiffBytes, conflictFiles: 0,
    binaryFiles: numstat.binaryFiles, level: blocked ? 'blocked' : requiresConfirmation ? 'confirm' : 'safe',
    allowed: !blocked, requiresConfirmation, reasonCodes,
  }
}

async function getCodeReviewPreview(rootPath, sourceBranch, targetBranch, scopeConfirmed = false) {
  const scope = await getCodeReviewScope(rootPath, sourceBranch, targetBranch)
  if (!scope.allowed) throw new Error(`代码审查范围过大或分支关系不符合要求：${scope.reasonCodes.join(', ')}`)
  if (scope.requiresConfirmation && !scopeConfirmed) throw new Error('本次代码审查变更规模较大，需要确认后继续')
  const repo = await openRepository(rootPath)
  const targetCommit = await resolveCodeReviewCommit(repo, targetBranch)
  const sourceCommit = await resolveCodeReviewCommit(repo, sourceBranch)
  const targetTree = await targetCommit.getTree()
  const sourceTree = await sourceCommit.getTree()

  // Scope 校验只允许 target 是 source 的祖先，因此这里不需要构造三方合并树。
  // 直接比较两棵提交树可以跳过 Merge.trees、临时工作树和冲突材料化，显著降低
  // 大分支 CR 时 NodeGit worker 的 native 内存峰值。
  const diff = await NodeGit.Diff.treeToTree(repo, targetTree, sourceTree, {
    contextLines: CODE_REVIEW_LIMITS.diffContextLines,
  })
  await diff.findSimilar({ flags: NodeGit.Diff.FIND.RENAMES }).catch(() => undefined)
  // 只序列化一次完整 diff，再按文件拆分。对每个文件重复调用 treeToTree
  // 会触发 libgit2 的 native 路径处理，既慢又可能导致 worker 崩溃。
  const fullDiffBuffer = await diff.toBuf(NodeGit.Diff.FORMAT.PATCH)
  if (fullDiffBuffer.byteLength > CODE_REVIEW_LIMITS.maxDiffBytes) {
    throw new Error('代码审查 Diff 超过硬限制，已停止生成完整预览')
  }
  const fullDiff = fullDiffBuffer.toString()
  const patchByPath = new Map(splitPatchByFile(fullDiff).map((item) => [item.filePath, item.patch]))
  const patches = await diff.patches()
  const changes = []
  for (const patch of patches) {
    const status = patch.status()
    const oldPath = patch.oldFile().path()
    const newPath = patch.newFile().path()
    const pathValue = status === NodeGit.Diff.DELTA.DELETED ? oldPath : newPath
    if (!pathValue) continue
    const patchText = patchByPath.get(pathValue) || ''
    const binary = /Binary files .* differ|GIT binary patch/.test(patchText)
    changes.push({
      path: pathValue,
      status: deltaStatus(status),
      conflict: false,
      patch: binary ? '' : patchText,
      binary,
    })
  }
  const walk = repo.createRevWalk()
  walk.sorting(NodeGit.Revwalk.SORT.TIME)
  walk.push(sourceCommit.id())
  walk.hide(targetCommit.id())
  const commits = (await walk.getCommits(CODE_REVIEW_LIMITS.maxCommits)).map((commit) => {
    const hash = commit.sha()
    return {
      hash,
      shortHash: shortHash(hash),
      subject: commit.summary() || commit.message().split('\\n')[0] || '',
      author: commit.author().name() || '',
      date: commitAuthorDate(commit),
    }
  })
  return {
    sourceBranch: sourceBranch.trim(),
    targetBranch: targetBranch.trim(),
    commits,
    changes,
    scope,
    preparationId: randomUUID(),
    diff: fullDiff,
  }
}

async function listBranchRefsResult(rootPath, type) {
  try {
    return ok((await referenceNames(rootPath, type)).join('\n') + '\n')
  } catch (error) {
    return fail(error)
  }
}

function formatLocalDate(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return [
    date.getFullYear(),
    '-',
    pad(date.getMonth() + 1),
    '-',
    pad(date.getDate()),
    ' ',
    pad(date.getHours()),
    ':',
    pad(date.getMinutes()),
  ].join('')
}

function commitAuthorDate(commit) {
  try {
    const time = commit.author().when()
    const seconds = Number(time.time())
    const offset = Number(time.offset())
    if (!Number.isFinite(seconds) || !Number.isFinite(offset)) return commit.date().toISOString()
    const wallClock = new Date((seconds + offset * 60) * 1000)
    const pad = (value) => String(value).padStart(2, '0')
    const sign = String(time.sign()) === '-' ? '-' : '+'
    const offsetHours = Math.floor(Math.abs(offset) / 60)
    const offsetMinutes = Math.abs(offset) % 60
    return `${wallClock.getUTCFullYear()}-${pad(wallClock.getUTCMonth() + 1)}-${pad(wallClock.getUTCDate())}T${pad(wallClock.getUTCHours())}:${pad(wallClock.getUTCMinutes())}:${pad(wallClock.getUTCSeconds())}${sign}${pad(offsetHours)}:${pad(offsetMinutes)}`
  } catch {
    return commit.date().toISOString()
  }
}

function shortHash(hash) {
  return hash.slice(0, 7)
}

function displayRefName(ref) {
  const fullName = ref.name()
  if (fullName.startsWith('refs/heads/')) return fullName.slice('refs/heads/'.length)
  if (fullName.startsWith('refs/remotes/')) return fullName.slice('refs/remotes/'.length)
  if (fullName.startsWith('refs/tags/')) return `tag: ${fullName.slice('refs/tags/'.length)}`
  return ref.shorthand() || fullName
}

async function refsByCommit(rootPath) {
  const repo = await openRepository(rootPath)
  const refs = await repo.getReferences()
  const map = new Map()
  for (const ref of refs) {
    try {
      if (ref.name().endsWith('/HEAD')) continue
      const resolved = ref.isSymbolic() ? await ref.resolve() : ref
      const oid = resolved.target()?.toString()
      if (!oid) continue
      const name = displayRefName(ref)
      const list = map.get(oid) ?? []
      list.push(name)
      map.set(oid, list)
    } catch {
    }
  }
  return map
}

function commitToTreeCommit(commit, refs = []) {
  const hash = commit.sha()
  return {
    hash,
    shortHash: shortHash(hash),
    subject: commit.summary() || commit.message().split('\n')[0] || '',
    author: commit.author().name() || '',
    date: formatLocalDate(commit.date()),
    parents: commit.parents().map((oid) => oid.toString()),
    refs,
    graph: '*',
    graphLines: ['*'],
  }
}

async function getOrderedCommits(rootPath, maxCount, generation = abortGeneration) {
  const repo = await openRepository(rootPath)
  const walk = repo.createRevWalk()
  walk.sorting(NodeGit.Revwalk.SORT.TIME)

  const refNames = await referenceNames(rootPath, 'all')
  let seeded = false
  for (const refName of refNames) {
    try {
      walk.pushRef(refName)
      seeded = true
    } catch {
    }
  }
  if (!seeded) {
    try {
      walk.pushHead()
      seeded = true
    } catch {
    }
  }
  if (!seeded) return []

  // 逐条 next()，便于在中途被取消（切项目）时立即停止遍历，
  // 避免旧仓库的全量历史遍历继续占用 CPU。
  const commits = []
  try {
    for (let index = 0; index < maxCount; index += 1) {
      if (isAborted(generation)) break
      let oid
      try {
        oid = await walk.next()
      } catch (error) {
        if (error?.errno === NodeGit.Error.CODE.ITEROVER) break
        throw error
      }
      commits.push(await repo.getCommit(oid))
    }
  } catch {
    // 与原有实现保持一致：遍历中途出错时返回已取到的部分提交。
  }
  return commits
}

async function getCommitLog(rootPath, maxCount, skipCount) {
  const generation = abortGeneration
  const refs = await refsByCommit(rootPath)
  const commits = await getOrderedCommits(rootPath, skipCount + maxCount, generation)
  if (isAborted(generation)) return []
  return commits
    .slice(skipCount, skipCount + maxCount)
    .map((commit) => commitToTreeCommit(commit, refs.get(commit.sha()) ?? []))
}

async function getCommitLogRange(rootPath, startIndex, count) {
  const generation = abortGeneration
  const safeStart = Math.max(0, Math.floor(Number(startIndex) || 0))
  const safeCount = Math.max(1, Math.floor(Number(count) || 1))
  const refs = await refsByCommit(rootPath)
  const commits = await getOrderedCommits(rootPath, safeStart + safeCount + 1, generation)
  if (isAborted(generation)) {
    return {
      commits: [],
      hasMore: false,
      hasMoreBefore: false,
      windowStartIndex: safeStart,
      windowEndIndex: safeStart,
    }
  }
  const windowCommits = commits.slice(safeStart, safeStart + safeCount)
  return {
    commits: windowCommits.map((commit) => commitToTreeCommit(commit, refs.get(commit.sha()) ?? [])),
    hasMore: commits.length > safeStart + safeCount,
    hasMoreBefore: safeStart > 0,
    windowStartIndex: safeStart,
    windowEndIndex: safeStart + windowCommits.length,
  }
}

async function resolveRefCommitHash(repo, refName) {
  const normalized = String(refName || '').trim().replace(/^remotes\//, '')
  if (!normalized) return ''
  const candidates = normalized.startsWith('origin/')
    ? [`refs/remotes/${normalized}`]
    : [`refs/heads/${normalized}`, `refs/remotes/${normalized}`, `refs/tags/${normalized}`, normalized]

  for (const candidate of candidates) {
    try {
      const ref = await repo.getReference(candidate)
      const resolved = ref.isSymbolic() ? await ref.resolve() : ref
      const oid = resolved.target()?.toString()
      if (oid) return oid
    } catch {
    }
  }

  try {
    const commit = await repo.getCommit(normalized)
    return commit.sha()
  } catch {
    return ''
  }
}

async function getCommitLogAroundRef(rootPath, refName, beforeCount, afterCount) {
  const generation = abortGeneration
  const emptyWindow = {
    commits: [],
    selectedCommit: null,
    hasMore: false,
    hasMoreBefore: false,
    windowStartIndex: 0,
    windowEndIndex: 0,
  }
  const repo = await openRepository(rootPath)
  let targetHash = await resolveRefCommitHash(repo, refName)
  // 支持部分 hash 的模糊搜索：当无法按引用/完整 hash 解析时，用 git rev-parse
  // 把缩写 hash（如前 6-8 位）解析成完整 commit hash，从而实现「输入前缀即可定位」。
  const inputRef = String(refName || '').trim()
  if (!targetHash) {
    try {
      const resolved = gitCommand(rootPath, ['rev-parse', '--verify', `${inputRef}^{commit}`]).trim()
      if (resolved && /^[0-9a-f]{40}$/i.test(resolved)) targetHash = resolved
    } catch {
      targetHash = ''
    }
  }
  if (isAborted(generation)) return emptyWindow

  const safeBefore = Math.max(0, Math.floor(Number(beforeCount) || 0))
  const safeAfter = Math.max(0, Math.floor(Number(afterCount) || 0))
  const maxScanCount = 100000
  const refs = await refsByCommit(rootPath)
  const commits = await getOrderedCommits(rootPath, maxScanCount, generation)
  if (isAborted(generation)) return emptyWindow

  // 任意位置子串模糊匹配：当按引用/完整 hash/前缀都无法解析时，遍历历史 commit，
  // 找到完整 hash 中包含输入子串（无视大小写、任意位置）的目标 commit。
  if (!targetHash && inputRef) {
    const needle = inputRef.toLowerCase()
    const fuzzyMatch = commits.find((commit) =>
      commit.sha().toLowerCase().includes(needle),
    )
    targetHash = fuzzyMatch?.sha() || ''
  }

  if (!targetHash) {
    return {
      commits: [],
      selectedCommit: null,
      hasMore: false,
      hasMoreBefore: false,
      windowStartIndex: 0,
      windowEndIndex: 0,
    }
  }

  const targetIndex = commits.findIndex((commit) => commit.sha() === targetHash)
  if (targetIndex < 0) {
    const selectedCommit = await repo.getCommit(targetHash).then((commit) => commitToTreeCommit(commit, refs.get(commit.sha()) ?? [])).catch(() => null)
    return {
      commits: selectedCommit ? [selectedCommit] : [],
      selectedCommit,
      hasMore: false,
      hasMoreBefore: false,
      windowStartIndex: 0,
      windowEndIndex: selectedCommit ? 1 : 0,
    }
  }

  const startIndex = Math.max(0, targetIndex - safeBefore)
  const endIndex = Math.min(commits.length, targetIndex + safeAfter + 1)
  const windowCommits = commits.slice(startIndex, endIndex)
  return {
    commits: windowCommits.map((commit) => commitToTreeCommit(commit, refs.get(commit.sha()) ?? [])),
    selectedCommit: commitToTreeCommit(commits[targetIndex], refs.get(commits[targetIndex].sha()) ?? []),
    hasMore: endIndex < commits.length,
    hasMoreBefore: startIndex > 0,
    windowStartIndex: startIndex,
    windowEndIndex: endIndex,
  }
}

// 把「引用名 / 完整 hash / 缩写 hash / 任意位置子串」解析成完整 commit hash。
// 解析顺序与 getCommitLogAroundRef 保持一致（引用名 → rev-parse → 历史子串模糊匹配），
// 保证「两点筛查」的两个端点既能填分支名，也能填短 hash。
async function resolveLooseCommitHash(rootPath, repo, refName, commits) {
  const inputRef = String(refName || '').trim()
  if (!inputRef) return ''

  let hash = await resolveRefCommitHash(repo, inputRef)
  if (!hash) {
    try {
      const resolved = gitCommand(rootPath, ['rev-parse', '--verify', `${inputRef}^{commit}`]).trim()
      if (resolved && /^[0-9a-f]{40}$/i.test(resolved)) hash = resolved
    } catch {
      hash = ''
    }
  }
  if (!hash && commits?.length) {
    const needle = inputRef.toLowerCase()
    hash = commits.find((commit) => commit.sha().toLowerCase().includes(needle))?.sha() || ''
  }
  return hash
}

/**
 * 读取两个 commit 之间的历史区间，供 Git-tree「两点筛查」使用。
 *
 * - 两个端点按完整历史中的先后顺序自动排序，调用方不必保证传参有序。
 * - 区间含两个端点本身，并在区间两端各多带 bufferCount 条提交（上/下 buffer），
 *   让用户在结果上下继续滚动时不会立刻触底。
 * - 返回的窗口下标（windowStartIndex / windowEndIndex / hasMore / hasMoreBefore）
 *   与 getCommitLogRange / getCommitLogAroundRef 语义一致，因此前端可以沿用同一套
 *   滚动分页逻辑继续加载，不必为这个入口单独写一套加载机制。
 * - 端点解析失败或不在可遍历历史中时返回空 hash，由主进程给出明确提示。
 */
async function getCommitLogBetween(rootPath, fromRef, toRef, bufferCount) {
  const generation = abortGeneration
  const emptyResult = {
    fromResolvedHash: '',
    toResolvedHash: '',
    commits: [],
    selectedCommit: null,
    hasMore: false,
    hasMoreBefore: false,
    windowStartIndex: 0,
    windowEndIndex: 0,
  }
  const repo = await openRepository(rootPath)
  const maxScanCount = 100000
  const refs = await refsByCommit(rootPath)
  const commits = await getOrderedCommits(rootPath, maxScanCount, generation)
  if (isAborted(generation)) return emptyResult
  if (!commits.length) return emptyResult

  const fromHash = await resolveLooseCommitHash(rootPath, repo, fromRef, commits)
  const toHash = await resolveLooseCommitHash(rootPath, repo, toRef, commits)
  if (isAborted(generation)) return emptyResult

  const fromIndex = commits.findIndex((commit) => commit.sha() === fromHash)
  const toIndex = commits.findIndex((commit) => commit.sha() === toHash)
  if (fromIndex < 0 || toIndex < 0) {
    return { ...emptyResult, fromResolvedHash: fromHash, toResolvedHash: toHash }
  }

  const safeBuffer = Math.max(0, Math.floor(Number(bufferCount) || 0))
  const lowerIndex = Math.min(fromIndex, toIndex)
  const upperIndex = Math.max(fromIndex, toIndex)
  const startIndex = Math.max(0, lowerIndex - safeBuffer)
  const endIndex = Math.min(commits.length, upperIndex + 1 + safeBuffer)
  const windowCommits = commits.slice(startIndex, endIndex)

  return {
    fromResolvedHash: fromHash,
    toResolvedHash: toHash,
    commits: windowCommits.map((commit) => commitToTreeCommit(commit, refs.get(commit.sha()) ?? [])),
    // 历史列表按时间倒序（index 越小越新），选中较新的那个端点更符合「看两点之间改了什么」的预期。
    selectedCommit: commitToTreeCommit(commits[lowerIndex], refs.get(commits[lowerIndex].sha()) ?? []),
    hasMore: endIndex < commits.length,
    hasMoreBefore: startIndex > 0,
    windowStartIndex: startIndex,
    windowEndIndex: endIndex,
  }
}

function normalizeSearchKeyword(value) {
  return String(value || '').trim().toLowerCase()
}

function textIncludesKeyword(value, keyword) {
  return String(value || '').toLowerCase().includes(keyword)
}

function buildSearchSnippet(filePath, type, text) {
  const value = String(text || '').trim()
  return {
    filePath,
    type,
    text: value.length > 220 ? `${value.slice(0, 220)}…` : value,
  }
}

function normalizeSearchRefs(refs) {
  return Array.isArray(refs)
    ? refs.map((ref) => String(ref || '').replace(/^HEAD ->\s*/, '').trim()).filter(Boolean)
    : []
}

function commitMatchesSearchDate(commit, dateFrom, dateTo) {
  const date = commit.date || ''
  if (dateFrom && date < dateFrom) return false
  if (dateTo && date > `${dateTo} 23:59`) return false
  return true
}

function commitSearchMetaFields(commit, keyword, field) {
  const matchedFields = []
  const refs = normalizeSearchRefs(commit.refs).join(', ')
  const checks = [
    ['message', '提交信息', commit.subject],
    ['sha', '提交 SHA', `${commit.hash} ${commit.shortHash}`],
    ['branch', '分支', refs],
    ['author', '用户', commit.author],
  ]

  for (const [checkField, label, value] of checks) {
    if ((field === 'all' || field === checkField) && value && textIncludesKeyword(value, keyword)) {
      matchedFields.push(label)
    }
  }

  return matchedFields
}

async function searchRemoteCommitObjects(rootPath, repo, remoteScope, maxCommits) {
  const allRemoteRefs = await referenceNames(rootPath, 'remote')
  const normalizedScope = String(remoteScope || '').trim().replace(/^remotes\//, '')
  let refNames = []

  if (normalizedScope && normalizedScope !== 'remote-all') {
    const candidates = normalizedScope.includes('/')
      ? [`refs/remotes/${normalizedScope}`]
      : [`refs/remotes/${normalizedScope}`, `refs/remotes/origin/${normalizedScope}`]
    refNames = candidates.filter((candidate) => allRemoteRefs.includes(candidate))
  } else {
    refNames = allRemoteRefs
  }

  if (!refNames.length) return []

  const walk = repo.createRevWalk()
  walk.sorting(NodeGit.Revwalk.SORT.TIME)
  let seeded = false
  for (const refName of refNames) {
    try {
      walk.pushRef(refName)
      seeded = true
    } catch {
    }
  }
  if (!seeded) return []

  try {
    return await walk.getCommits(maxCommits)
  } catch {
    return []
  }
}

function diffFilePathFromHeader(line) {
  const match = String(line || '').match(/^diff --git a\/(.*?) b\/(.*)$/)
  if (!match) return ''
  const oldPath = match[1] || ''
  const newPath = match[2] || ''
  return newPath && newPath !== '/dev/null' ? newPath : oldPath
}

function splitPatchByFile(patch) {
  const sections = []
  let currentFilePath = ''
  let currentLines = []

  for (const line of String(patch || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (currentLines.length) {
        sections.push({ filePath: currentFilePath, patch: currentLines.join('\n') })
      }
      currentFilePath = diffFilePathFromHeader(line)
      currentLines = [line]
      continue
    }
    currentLines.push(line)
  }

  if (currentLines.length) {
    sections.push({ filePath: currentFilePath, patch: currentLines.join('\n') })
  }

  return sections
}

function contentHitForPatchSection(section, keyword) {
  return String(section.patch || '')
    .split('\n')
    .find((line) => textIncludesKeyword(line, keyword)) || ''
}

function displayRefFullName(fullName) {
  if (fullName.startsWith('refs/heads/')) return fullName.slice('refs/heads/'.length)
  if (fullName.startsWith('refs/remotes/')) return fullName.slice('refs/remotes/'.length)
  if (fullName.startsWith('refs/tags/')) return `tag: ${fullName.slice('refs/tags/'.length)}`
  return fullName
}

function gitSearchDateArgs(dateFrom, dateTo) {
  const args = []
  if (dateFrom) args.push(`--since=${dateFrom} 00:00:00`)
  if (dateTo) args.push(`--until=${dateTo} 23:59:59`)
  return args
}

function safeGitSearchLimit(value, fallback, max) {
  const number = Math.floor(Number(value) || fallback)
  return Math.max(1, Math.min(max, number))
}

function gitSearchRemoteRefs(rootPath, remoteScope) {
  const allRemoteRefs = referenceNamesSync(rootPath, 'remote')
  const normalizedScope = String(remoteScope || '').trim().replace(/^remotes\//, '')
  if (normalizedScope && normalizedScope !== 'remote-all') {
    const candidates = normalizedScope.includes('/')
      ? [`refs/remotes/${normalizedScope}`]
      : [`refs/remotes/${normalizedScope}`, `refs/remotes/origin/${normalizedScope}`]
    return candidates.filter((candidate) => allRemoteRefs.includes(candidate))
  }
  return allRemoteRefs
}

function referenceNamesSync(rootPath, type) {
  const refs = type === 'remote'
    ? ['refs/remotes']
    : type === 'local'
      ? ['refs/heads']
      : ['refs/heads', 'refs/remotes', 'refs/tags']
  try {
    return gitCommand(rootPath, [
      'for-each-ref',
      '--format=%(refname)',
      ...refs,
    ])
      .split('\n')
      .map((line) => line.trim())
      .filter((name) => name && !name.endsWith('/HEAD'))
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

function refsByCommitSync(rootPath) {
  const map = new Map()
  try {
    const output = gitCommand(rootPath, [
      'for-each-ref',
      '--format=%(objectname)%1f%(refname)',
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ])
    for (const line of output.split('\n')) {
      if (!line.trim()) continue
      const [hash = '', fullName = ''] = line.split('\x1f')
      const refName = fullName.trim()
      if (!hash || !refName || refName.endsWith('/HEAD')) continue
      const list = map.get(hash) ?? []
      list.push(displayRefFullName(refName))
      map.set(hash, list)
    }
  } catch {
  }
  return map
}

function parseGitLogCommitLine(line, refs) {
  const [hash = '', short = '', author = '', date = '', subject = '', parentsText = ''] = String(line || '').split('\x1f')
  if (!hash) return null
  return {
    hash,
    shortHash: short || shortHash(hash),
    subject,
    author,
    date,
    parents: parentsText ? parentsText.split(' ').filter(Boolean) : [],
    refs: refs.get(hash) ?? [],
    graph: '*',
    graphLines: ['*'],
  }
}

async function searchRemoteCommitsByGitLog(rootPath, refNames, refs, options, maxCommits) {
  if (!refNames.length) return []
  const dateArgs = gitSearchDateArgs(
    String(options.dateFrom || '').trim(),
    String(options.dateTo || '').trim(),
  )
  const output = await gitCommandAsync(rootPath, [
    'log',
    '--date-order',
    `--max-count=${maxCommits}`,
    '--date=format-local:%Y-%m-%d %H:%M:%S',
    '--format=%H%x1f%h%x1f%an%x1f%cd%x1f%s%x1f%P',
    ...dateArgs,
    ...refNames,
  ])
  return output
    .split('\n')
    .map((line) => parseGitLogCommitLine(line, refs))
    .filter(Boolean)
}

function parseNameStatusLine(line) {
  const parts = String(line || '').split('\t')
  const status = (parts[0] || 'M').trim() || 'M'
  const filePath = status.startsWith('R') || status.startsWith('C')
    ? (parts[2] || parts[1] || '').trim()
    : (parts[1] || '').trim()
  if (!filePath) return null
  return {
    filePath,
    status: status[0] || 'M',
    additions: 0,
    deletions: 0,
  }
}

async function loadSearchCommitFilesMap(rootPath, refNames, options, maxCommits) {
  const map = new Map()
  if (!refNames.length) return map
  const dateArgs = gitSearchDateArgs(
    String(options.dateFrom || '').trim(),
    String(options.dateTo || '').trim(),
  )
  const output = await gitCommandAsync(rootPath, [
    'log',
    '--date-order',
    `--max-count=${maxCommits}`,
    '--format=%x1e%H',
    '--name-status',
    ...dateArgs,
    ...refNames,
  ])
  let currentHash = ''
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trimEnd()
    if (!line) continue
    if (line.startsWith('\x1e')) {
      currentHash = line.slice(1).trim()
      if (currentHash && !map.has(currentHash)) map.set(currentHash, [])
      continue
    }
    if (!currentHash) continue
    const file = parseNameStatusLine(line)
    if (file) map.get(currentHash)?.push(file)
  }
  return map
}

function escapeGitPickaxeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function loadContentMatchedCommitFilesMap(rootPath, refNames, options, maxCommits, keyword) {
  const map = new Map()
  if (!refNames.length || !keyword) return map
  const dateArgs = gitSearchDateArgs(
    String(options.dateFrom || '').trim(),
    String(options.dateTo || '').trim(),
  )
  const pattern = escapeGitPickaxeRegex(keyword)
  try {
    const output = await gitCommandAsync(rootPath, [
      'log',
      `-G${pattern}`,
      '--regexp-ignore-case',
      `--max-count=${maxCommits}`,
      '--format=%x1e%H',
      '--name-status',
      ...dateArgs,
      ...refNames,
    ])
    let currentHash = ''
    for (const rawLine of output.split('\n')) {
      const line = rawLine.trimEnd()
      if (!line) continue
      if (line.startsWith('\x1e')) {
        currentHash = line.slice(1).trim()
        if (currentHash && !map.has(currentHash)) map.set(currentHash, [])
        continue
      }
      if (!currentHash) continue
      const file = parseNameStatusLine(line)
      if (file) map.get(currentHash)?.push(file)
    }
  } catch {
  }
  return map
}

async function searchGitTreeCommits(rootPath, options = {}) {
  const generation = abortGeneration
  const keyword = normalizeSearchKeyword(options.query)
  const field = options.field || 'all'
  const dateFrom = String(options.dateFrom || '').trim()
  const dateTo = String(options.dateTo || '').trim()
  const limit = safeGitSearchLimit(options.limit, 120, 500)
  const maxCommits = Math.max(
    limit,
    safeGitSearchLimit(options.maxCommits, 5000, 20000),
  )
  const refNames = gitSearchRemoteRefs(rootPath, options.remoteScope)
  if (!refNames.length) return { results: [] }

  const refs = refsByCommitSync(rootPath)
  const commits = await searchRemoteCommitsByGitLog(rootPath, refNames, refs, options, maxCommits)
  if (isAborted(generation)) return { results: [] }
  const needsFileSearch = Boolean(keyword && (field === 'path' || field === 'content' || field === 'all'))
  const filesMap = needsFileSearch
    ? await loadSearchCommitFilesMap(rootPath, refNames, options, maxCommits)
    : new Map()
  if (isAborted(generation)) return { results: [] }
  const contentMatchedFilesMap = keyword && (field === 'content' || field === 'all')
    ? await loadContentMatchedCommitFilesMap(rootPath, refNames, options, maxCommits, keyword)
    : new Map()
  if (isAborted(generation)) return { results: [] }
  const results = []

  for (const commit of commits) {
    if (isAborted(generation)) return { results: [] }
    if (results.length >= limit) break
    if (!commitMatchesSearchDate(commit, dateFrom, dateTo)) continue

    const matchedFields = commitSearchMetaFields(commit, keyword, field)
    let matchedFiles = []
    const snippets = []
    const metaMatched = !keyword || matchedFields.length > 0
    const files = filesMap.get(commit.hash) ?? []

    if (keyword && !metaMatched && (field === 'path' || field === 'all')) {
      const pathMatchedFiles = files.filter((file) => textIncludesKeyword(file.filePath, keyword))
      if (pathMatchedFiles.length) {
        matchedFields.push('文件变更')
        matchedFiles = pathMatchedFiles
        for (const file of pathMatchedFiles.slice(0, 4)) {
          snippets.push(buildSearchSnippet(file.filePath, 'path', file.filePath))
        }
      }
    }

    const contentMatchedFiles = contentMatchedFilesMap.get(commit.hash) ?? []
    if (keyword && !metaMatched && (field === 'content' || field === 'all') && contentMatchedFiles.length) {
      matchedFields.push('内容')
      if (!matchedFiles.length) matchedFiles = contentMatchedFiles.slice(0, 4)
      const firstFile = matchedFiles[0]?.filePath || contentMatchedFiles[0]?.filePath || files[0]?.filePath || ''
      snippets.push(buildSearchSnippet(firstFile, 'content', keyword))
    }

    const uniqueMatchedFields = Array.from(new Set(matchedFields))
    if (keyword && !uniqueMatchedFields.length) continue
    if (field === 'path' && !uniqueMatchedFields.includes('文件变更')) continue
    if (field === 'content' && !uniqueMatchedFields.includes('内容')) continue

    results.push({
      ...commit,
      matchedFields: uniqueMatchedFields,
      matchedFiles,
      snippets,
    })
  }

  return { results }
}

/**
 * 在「完整历史」里按关键字检索 commit（两点筛查的选择器使用）。
 *
 * 与 searchGitTreeCommits 的区别：
 * - 只在全量历史（refs/heads + refs/remotes + refs/tags）里按 提交信息 / 短 hash / 作者 匹配，
 *   不做路径与内容扫描，因此可以快速扫过大范围历史。
 * - 空关键字时直接返回最新的一页，作为下拉的默认候选。
 * - 结果顺序与 history 列表一致（--date-order，新的在前），取回后可直接展示。
 * 这样用户在两点筛查弹窗里就能搜到「不在当前窗口内」的 commit，而不再局限于已加载的那一页。
 */
async function searchCommitRefs(rootPath, keyword, limit, maxCommits) {
  const generation = abortGeneration
  const needle = normalizeSearchKeyword(keyword)
  const safeLimit = safeGitSearchLimit(limit, 40, 200)
  const scanCount = Math.max(
    safeLimit,
    safeGitSearchLimit(maxCommits, 20000, 100000),
  )
  const refNames = referenceNamesSync(rootPath, 'all')
  if (!refNames.length) return { results: [] }

  const refs = refsByCommitSync(rootPath)
  const output = await gitCommandAsync(rootPath, [
    'log',
    '--date-order',
    `--max-count=${scanCount}`,
    '--date=format-local:%Y-%m-%d %H:%M:%S',
    '--format=%H%x1f%h%x1f%an%x1f%cd%x1f%s%x1f%P',
    ...refNames,
  ])
  if (isAborted(generation)) return { results: [] }

  const results = []
  for (const line of output.split('\n')) {
    if (isAborted(generation)) return { results: [] }
    const commit = parseGitLogCommitLine(line, refs)
    if (!commit) continue
    if (needle) {
      const matched =
        textIncludesKeyword(commit.subject, needle) ||
        textIncludesKeyword(commit.shortHash, needle) ||
        textIncludesKeyword(commit.hash, needle) ||
        textIncludesKeyword(commit.author, needle) ||
        textIncludesKeyword(normalizeSearchRefs(commit.refs).join(', '), needle)
      if (!matched) continue
    }
    results.push(commit)
    if (results.length >= safeLimit) break
  }

  return { results }
}

async function resolveCommit(rootPath, commitHash) {
  try {
    const repo = await openRepository(rootPath)
    const commit = await repo.getCommit(commitHash)
    const refs = await refsByCommit(rootPath)
    return commitToTreeCommit(commit, refs.get(commit.sha()) ?? [])
  } catch {
    return null
  }
}

// 把短 hash（如前 6-8 位）或完整 hash 解析成完整的 40 位 commit hash。
// nodegit 的 getCommit 不能可靠地解析缩写 hash，这里用 git rev-parse 做权威解析，
// 供「新增标记」等场景把用户输入的短 hash 归一化为完整 hash，保证历史高亮能按 commit.hash 精确匹配。
function resolveCommitHash(rootPath, commitHash) {
  const inputRef = String(commitHash || '').trim()
  if (!inputRef) return ''
  try {
    const resolved = gitCommand(rootPath, ['rev-parse', '--verify', `${inputRef}^{commit}`]).trim()
    if (resolved && /^[0-9a-f]{40}$/i.test(resolved)) return resolved
  } catch {
    return ''
  }
  return ''
}

// 返回包含某 commit 的分支名列表，按 type 区分本地 / 远端 / 全部。
function listContainingBranches(rootPath, hash, type) {
  try {
    const args =
      type === 'local'
        ? ['branch', '--contains', hash]
        : type === 'remote'
          ? ['branch', '-r', '--contains', hash]
          : ['for-each-ref', `--contains=${hash}`, '--format=%(refname:short)', 'refs/heads', 'refs/remotes']
    return gitCommandLimited(rootPath, args)
      .split('\n')
      .map((line) => line.trim().replace(/^\*\s*/, '').trim())
      .filter((name) => name)
      .filter((name) => !name.endsWith('/HEAD'))
      .map((name) => name.replace(/^remotes\//, ''))
  } catch {
    return []
  }
}

// 为一个 commit 找最接近的代表分支名。
// 优先用 git name-rev 取“最近的引用名”，它更符合“该 commit 属于哪个分支”的语义：
// 合并 commit 的第二个父提交（被合并进来的分支 tip），如果用 git branch --contains 判断，
// 会因为合并目标分支（如 dev）的历史也包含它而同时命中，按字母序还会误判成 dev。
// 而 name-rev 返回距离最近的引用名（如 dev-test），能正确识别被合并的分支。
// 仅在 name-rev 不可用时，才回退到本地/远端 --contains 列表。
function nearestBranchName(rootPath, hash) {
  try {
    const name = gitCommandLimited(rootPath, ['name-rev', '--name-only', hash]).trim()
    const cleaned = name
      ? name.split(' or ')[0].replace(/\^.*$/, '').replace(/~.*$/, '').replace(/^remotes\//, '')
      : ''
    if (cleaned) return cleaned
  } catch {
  }
  const local = listContainingBranches(rootPath, hash, 'local')
  if (local.length) return local[0]
  const remote = listContainingBranches(rootPath, hash, 'remote')
  if (remote.length) return remote[0]
  return ''
}

// 分析一个 commit：列出所属分支、是否为合并点、若为合并则分析共同祖先与两侧提交数。
async function analyzeGitTreeCommit(rootPath, commitHash) {
  const repo = await openRepository(rootPath)
  let commit
  try {
    commit = await repo.getCommit(commitHash)
  } catch {
    return null
  }

  const hash = commit.sha()
  const refs = (await refsByCommit(rootPath)).get(hash) ?? []
  const treeCommit = commitToTreeCommit(commit, refs)

  const localBranches = listContainingBranches(rootPath, hash, 'local')
  const remoteBranches = listContainingBranches(rootPath, hash, 'remote')
  const parentOids = commit.parents().map((oid) => oid.toString())

  if (parentOids.length <= 1) {
    return {
      commit: treeCommit,
      isMerge: false,
      localBranches,
      remoteBranches,
      parents: parentOids,
      mergeBaseHash: '',
      mergeBaseShortHash: '',
      mergeBaseSubject: '',
      mergeBaseBranches: [],
      parentInfo: [],
    }
  }

  const [p0, p1] = parentOids
  let mergeBaseHash = ''
  try {
    mergeBaseHash = gitCommandLimited(rootPath, ['merge-base', p0, p1]).trim()
  } catch {
    mergeBaseHash = ''
  }
  const mergeBaseCommit = mergeBaseHash ? await resolveCommit(rootPath, mergeBaseHash) : null

  const parentInfo = []
  for (const parentHash of parentOids) {
    let ahead = 0
    if (mergeBaseHash) {
      try {
        ahead =
          Number.parseInt(
            gitCommandLimited(rootPath, ['rev-list', '--count', `${mergeBaseHash}..${parentHash}`]).trim(),
            10,
          ) || 0
      } catch {
        ahead = 0
      }
    }
    parentInfo.push({
      hash: parentHash,
      shortHash: parentHash.slice(0, 7),
      branch: nearestBranchName(rootPath, parentHash),
      commitsAhead: ahead,
    })
  }

  return {
    commit: treeCommit,
    isMerge: true,
    localBranches,
    remoteBranches,
    parents: parentOids,
    mergeBaseHash: mergeBaseHash || '',
    mergeBaseShortHash: mergeBaseHash ? mergeBaseHash.slice(0, 7) : '',
    mergeBaseSubject: mergeBaseCommit?.subject || '',
    mergeBaseBranches: mergeBaseHash ? listContainingBranches(rootPath, mergeBaseHash, 'all') : [],
    parentInfo,
  }
}

function deltaStatus(status) {
  const map = {
    1: 'A',
    2: 'D',
    3: 'M',
    4: 'R',
    5: 'C',
    7: '??',
    8: 'T',
    10: 'UU',
  }
  return map[status] || 'M'
}

async function diffToFileChanges(diff) {
  try {
    await diff.findSimilar({ flags: NodeGit.Diff.FIND.RENAMES })
  } catch {
  }
  const patches = await diff.patches()
  const files = []
  for (const patch of patches) {
    const lineStats = await patch.lineStats()
    const statusCode = typeof patch.status === 'function'
      ? patch.status()
      : NodeGit.Diff.DELTA.MODIFIED
    const oldPath = patch.oldFile().path()
    const newPath = patch.newFile().path()
    files.push({
      additions: Number(lineStats.total_additions) || 0,
      deletions: Number(lineStats.total_deletions) || 0,
      filePath: statusCode === NodeGit.Diff.DELTA.DELETED ? oldPath : newPath,
      status: deltaStatus(statusCode),
    })
  }
  return files
}

async function emptyTree(repo) {
  const builder = await NodeGit.Treebuilder.create(repo, undefined)
  const oid = await builder.write()
  return repo.getTree(oid)
}

async function diffForCommit(repo, commit) {
  const tree = await commit.getTree()
  const oldTree = commit.parentcount() > 0
    ? await commit.parent(0).then((parent) => parent.getTree())
    : await emptyTree(repo)
  return NodeGit.Diff.treeToTree(repo, oldTree, tree, { flags: NodeGit.Diff.OPTION.INCLUDE_UNTRACKED })
}

async function getCommitFiles(rootPath, commitHash) {
  try {
    const repo = await openRepository(rootPath)
    const commit = await repo.getCommit(commitHash)
    const diff = await diffForCommit(repo, commit)
    return diffToFileChanges(diff)
  } catch {
    return []
  }
}

async function getAllCommitFiles(rootPath, commits) {
  const map = {}
  await Promise.all(commits.map(async (commit) => {
    if (commit.hash) map[commit.hash] = await getCommitFiles(rootPath, commit.hash)
  }))
  return map
}

async function diffToPatch(diff) {
  if (!diff || typeof diff.toBuf !== 'function') return ''
  try {
    await diff.findSimilar({ flags: NodeGit.Diff.FIND.RENAMES })
  } catch {
  }
  const buf = await diff.toBuf(NodeGit.Diff.FORMAT.PATCH)
  return buf.toString()
}

function addedFilePatch(filePath, content) {
  const normalizedPath = normalizePathspec(filePath)
  const normalizedContent = String(content ?? '').replace(/\r\n/g, '\n')
  if (!normalizedContent) return ''

  const endsWithNewline = normalizedContent.endsWith('\n')
  const lines = endsWithNewline
    ? normalizedContent.slice(0, -1).split('\n')
    : normalizedContent.split('\n')
  const bodyLines = lines.flatMap((line, index) => {
    const output = [`+${line}`]
    if (index === lines.length - 1 && !endsWithNewline) output.push('\\ No newline at end of file')
    return output
  })

  return [
    `diff --git a/${normalizedPath} b/${normalizedPath}`,
    'new file mode 100644',
    'index 0000000..0000000',
    '--- /dev/null',
    `+++ b/${normalizedPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...bodyLines,
    '',
  ].join('\n')
}

function diffStatsText(stats) {
  const files = Number(stats.filesChanged?.() ?? 0) || 0
  const insertions = Number(stats.insertions?.() ?? 0) || 0
  const deletions = Number(stats.deletions?.() ?? 0) || 0
  if (!files && !insertions && !deletions) return ''

  const parts = []
  if (files) parts.push(`${files} ${files === 1 ? 'file' : 'files'} changed`)
  if (insertions) parts.push(`${insertions} insertion${insertions === 1 ? '' : 's'}(+)`)
  if (deletions) parts.push(`${deletions} deletion${deletions === 1 ? '' : 's'}(-)`)
  return `${parts.join(', ')}\n`
}

async function getCommitFileContent(rootPath, commitHash, filePath) {
  try {
    const repo = await openRepository(rootPath)
    const commit = await repo.getCommit(commitHash)
    const entry = await commit.getEntry(filePath)
    if (!entry.isFile() && !entry.isBlob()) return ''
    const blob = await entry.getBlob()
    return blob.content().toString('utf8')
  } catch {
    return ''
  }
}

/**
 * 读取 HEAD 中某文件的内容，并显式区分「文件不在 HEAD 里」与「文件内容为空」。
 *
 * 用途：回合开始时的 baseline 快照有 MAX_SNAPSHOT_FILE_COUNT / MAX_SNAPSHOT_FILE_BYTES
 * 两道上限，超出上限的文件不会进快照。若 diff 时用 '' 兜底旧内容，就会把「已跟踪文件的
 * 部分改动」误判成「整文件新增」（表现为面板里 +行数≈文件总行数、−行数恒为 0，且撤回会
 * 把整个文件删掉）。
 *
 * 返回三态：
 * - ok=false：查询本身失败，无法判定，调用方必须放弃该文件（不能拿空内容兜底）；
 * - ok=true, exists=false：HEAD 中确实没有该路径，属于本轮新增文件，旧内容就是空；
 * - ok=true, exists=true：content 为该文件在 HEAD 中的内容。
 *
 * getCommitFileContent 无法承担这个职责——它把「文件不存在」和「读取失败」都压成 ''。
 */
async function getHeadFileContent(rootPath, filePath) {
  let repo
  try {
    repo = await openRepository(rootPath)
  } catch {
    return { ok: false, exists: false, content: '' }
  }

  try {
    const head = await repo.getHeadCommit().catch(() => null)
    if (!head) return { ok: true, exists: false, content: '' }

    let entry = null
    try {
      entry = await head.getEntry(filePath)
    } catch {
      // getEntry 对不存在的路径会抛错，这是「HEAD 里没有该文件」的正常信号。
      return { ok: true, exists: false, content: '' }
    }
    if (!entry || (!entry.isFile() && !entry.isBlob())) {
      return { ok: true, exists: false, content: '' }
    }

    const blob = await entry.getBlob()
    return { ok: true, exists: true, content: blob.content().toString('utf8') }
  } catch {
    // 内容读取等非预期失败：标记为未知，交给调用方跳过，绝不退化成「空旧内容」。
    return { ok: false, exists: false, content: '' }
  }
}

async function getCommitFilePatch(rootPath, commitHash, filePath) {
  try {
    const repo = await openRepository(rootPath)
    const commit = await repo.getCommit(commitHash)
    const tree = await commit.getTree()
    const oldTree = commit.parentcount() > 0
      ? await commit.parent(0).then((parent) => parent.getTree())
      : await emptyTree(repo)
    const diff = await NodeGit.Diff.treeToTree(repo, oldTree, tree, {
      pathspec: [filePath],
      flags: NodeGit.Diff.OPTION.INCLUDE_UNTRACKED,
    })
    return await diffToPatch(diff)
  } catch {
    return ''
  }
}

async function isBinaryWorkspaceFile(rootPath, filePath) {
  const absolutePath = isAbsolute(filePath) ? filePath : join(rootPath, filePath)
  const fd = await fs.promises.open(absolutePath, 'r').catch(() => null)
  if (!fd) return false
  try {
    const buffer = Buffer.alloc(8000)
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0)
    if (!bytesRead) return false
    return buffer.subarray(0, bytesRead).includes(0)
  } finally {
    await fd.close().catch(() => undefined)
  }
}

function cleanWorkspaceConflictPatch(patch) {
  return String(patch || '')
    .split('\n')
    .filter((line) => !/^\* Unmerged path /.test(line))
    .join('\n')
}

function workspaceConflictPatch(rootPath, normalizedPath) {
  const diffModes = ['--ours', '--theirs', '--base', '']

  for (const mode of diffModes) {
    try {
      const args = mode
        ? ['diff', mode, '--', normalizedPath]
        : ['diff', '--', normalizedPath]
      const patch = cleanWorkspaceConflictPatch(gitCommand(rootPath, args))
      if (patch.trim()) return patch
    } catch {
    }
  }

  return ''
}

async function getWorkspaceFilePatch(rootPath, filePath, isUntracked) {
  const normalizedPath = normalizePathspec(filePath)
  if (!normalizedPath) return ''

  const status = (await gitStatusPorcelain(rootPath, [normalizedPath])).stdout
  const statusLine = status
    .split('\n')
    .map((line) => line.trimEnd())
    .find(Boolean) || ''
  const statusCode = statusLine.slice(0, 2).trim().toUpperCase()
  const isConflict = statusCode.includes('U') || statusCode === 'AA' || statusCode === 'DD'

  if (await isBinaryWorkspaceFile(rootPath, normalizedPath).catch(() => false)) {
    return isConflict ? '当前冲突文件为二进制文件，无法直接预览内容' : '当前文件git无法diff'
  }

  if (isConflict) {
    return workspaceConflictPatch(rootPath, normalizedPath)
  }

  if (isUntracked) {
    const absolutePath = isAbsolute(normalizedPath) ? normalizedPath : join(rootPath, normalizedPath)
    const content = await readFile(absolutePath, 'utf8')
    return addedFilePatch(normalizedPath, content)
  }

  const repo = await openRepository(rootPath)
  const head = await repo.getHeadCommit().catch(() => null)
  const tree = head ? await head.getTree() : await emptyTree(repo)
  const diff = await NodeGit.Diff.treeToWorkdirWithIndex(repo, tree, {
    pathspec: [normalizedPath],
    flags: NodeGit.Diff.OPTION.INCLUDE_UNTRACKED,
  })
  return await diffToPatch(diff)
}

function gitSummarySection(title, body) {
  return `\n--- ${title} ---\n${body}`
}

async function buildGitWorkspaceSummary(rootPath) {
  const repo = await openRepository(rootPath)
  const status = (await gitStatusPorcelain(rootPath)).stdout
  const head = await repo.getHeadCommit().catch(() => null)
  const index = await repo.refreshIndex()
  const tree = head ? await head.getTree() : null
  const cachedDiff = await NodeGit.Diff.treeToIndex(repo, tree, index, { flags: 128 })
  const unstagedDiff = await NodeGit.Diff.indexToWorkdir(repo, index, { flags: 128 })
  const untracked = (await getStatusFiles(rootPath))
    .filter(({ code }) => code === '??')
    .map(({ file }) => file.path())
    .join('\n')
  const cachedStat = diffStatsText(await cachedDiff.getStats())
  const unstagedStat = diffStatsText(await unstagedDiff.getStats())
  const cachedPatch = await diffToPatch(cachedDiff)
  const unstagedPatch = await diffToPatch(unstagedDiff)
  return [
    status,
    gitSummarySection('staged diff stat', cachedStat),
    gitSummarySection('staged diff', cachedPatch),
    gitSummarySection('unstaged diff stat', unstagedStat),
    gitSummarySection('unstaged diff', unstagedPatch),
    gitSummarySection('untracked files', untracked ? `${untracked}\n` : ''),
  ].join('')
}

async function aheadCount(rootPath) {
  try {
    const repo = await openRepository(rootPath)
    const head = await repo.getHeadCommit()
    const branch = await repo.getCurrentBranch()
    const upstream = await NodeGit.Branch.upstream(branch)
    const upstreamCommit = await repo.getReferenceCommit(upstream)
    const walk = repo.createRevWalk()
    walk.sorting(NodeGit.Revwalk.SORT.TIME)
    walk.push(head.id())
    walk.hide(upstreamCommit.id())
    const commits = await walk.getCommits(100000)
    return commits.length
  } catch {
    return 0
  }
}

function parseRemoteUrlParts(url) {
  const raw = String(url || '').trim()
  if (!raw) return null

  try {
    const parsed = new URL(raw)
    return {
      protocol: parsed.protocol.replace(/:$/, '').toLowerCase(),
      host: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname.replace(/^\/+/, ''),
      username: parsed.username ? decodeURIComponent(parsed.username) : '',
    }
  } catch {
  }

  const scp = raw.match(/^(?<username>[^@]+)@(?<host>[^:]+):(?<path>.+)$/)
  if (scp?.groups) {
    return {
      protocol: 'ssh',
      host: scp.groups.host,
      port: '',
      path: scp.groups.path,
      username: scp.groups.username,
    }
  }

  return null
}

function credentialFromUrl(url) {
  const match = String(url).match(/^https?:\/\/([^:@/]+):([^@/]+)@/)
  if (!match) return null
  return {
    username: decodeURIComponent(match[1]),
    password: decodeURIComponent(match[2]),
  }
}

function parseMacKeychainAccount(output) {
  return String(output).match(/"acct"<blob>="([^"]+)"/)?.[1] || ''
}

function macKeychainCredential(url, username) {
  if (process.platform !== 'darwin') return null

  const parts = parseRemoteUrlParts(url)
  if (!parts?.host) return null

  let account = username || parts.username || ''
  if (!account) {
    const accountResult = spawnSync('security', ['find-internet-password', '-s', parts.host], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    account = parseMacKeychainAccount(`${accountResult.stdout || ''}${accountResult.stderr || ''}`)
  }
  if (!account) return null

  const passwordResult = spawnSync('security', ['find-internet-password', '-s', parts.host, '-a', account, '-w'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (passwordResult.status !== 0) return null

  const password = String(passwordResult.stdout || '').replace(/[\r\n]+$/, '')
  return password ? { username: account, password } : null
}

function homeDirectory() {
  return process.env.HOME || process.env.USERPROFILE || ''
}

function expandUserPath(filePath) {
  const value = String(filePath || '').trim()
  const home = homeDirectory()
  if (!value) return ''
  if (value === '~') return home || value
  if (value.startsWith('~/')) return home ? resolve(home, value.slice(2)) : value.slice(2)
  if (isAbsolute(value)) return value
  return resolve(home || process.cwd(), value)
}

// ~/.ssh 下按优先级探测可用的密钥对。
// 只认 id_rsa 会让「只配置了 ed25519 / ecdsa」的机器完全找不到密钥，
// 表现为 hasSshKeyFiles=false，只能发出空 credential，最终报
// "remote rejected authentication: Failed getting response"。
const SSH_KEY_CANDIDATES = ['id_ed25519', 'id_ecdsa', 'id_rsa', 'id_dsa']

/**
 * 返回 ~/.ssh 下第一个「私钥与公钥同时存在」的密钥对，找不到返回 null。
 * 返回的是绝对路径，可直接喂给 nodegit 的 sshKeyNew。
 */
function findFirstSshKeyPair() {
  for (const name of SSH_KEY_CANDIDATES) {
    const privateKey = expandUserPath(`~/.ssh/${name}`)
    const publicKey = expandUserPath(`~/.ssh/${name}.pub`)
    if (privateKey && publicKey && fs.existsSync(privateKey) && fs.existsSync(publicKey)) {
      return { name, privateKey, publicKey }
    }
  }
  return null
}

/**
 * 判断 ssh-agent 里当前是否真的加载了 identity。
 *
 * 只检查 SSH_AUTH_SOCK 指向的 socket 是否存在并不够：macOS 重启后 socket 仍然存在，
 * 但 agent 里已经没有任何 identity（ssh-add -l 输出 "The agent has no identities"）。
 * 此时 nodegit 的 sshKeyFromAgent 不抛异常，而是返回空凭据，直接使用会导致认证被拒。
 * `ssh-add -L` 在无 identity 时以非 0 退出，可据此准确判断。
 */
function sshAgentHasIdentities() {
  const result = spawnSync('ssh-add', ['-L'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: process.env,
  })
  return result.status === 0 && Boolean(String(result.stdout || '').trim())
}

function ensureMacSshIdentityInAgent() {
  if (process.platform !== 'darwin') return

  const sshKeyPair = findFirstSshKeyPair()
  if (!sshKeyPair) return

  // 已有 identity 时不再重复 ssh-add，避免每次 fetch / push 都去改动用户的 agent
  // （带口令的密钥还可能弹出系统输入框）。
  if (sshAgentHasIdentities()) return

  for (const args of [
    ['--apple-use-keychain', sshKeyPair.privateKey],
    ['-K', sshKeyPair.privateKey],
  ]) {
    const result = spawnSync('ssh-add', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'ignore'],
      env: process.env,
    })
    if (result.status === 0) return
  }
}

function prepareSshAuthentication(url) {
  const parts = parseRemoteUrlParts(url)
  if (parts?.protocol !== 'ssh') return

  ensureMacSshIdentityInAgent()
}

/**
 * 最近一次凭据回调失败的原因。
 * nodegit 在 credentials 回调抛错时会把错误统一包装成 "Method clone has thrown an error."，
 * 真实原因（钥匙串里没有凭据 / SSH key 不可用等）会丢失。这里把原始信息记下来，
 * 供 cloneRepository 在失败时透出，避免用户只看到一句无用的通用报错。
 */
let lastCredentialError = ''

function remoteCallbacks(rootPath, sshMode = 'agent') {
  // ssh-agent 是否可用：socket 存在「且」agent 里确实加载了 identity。
  // 只看 socket 存在是不够的——macOS 重启后 socket 仍在，但 agent 已无 identity，
  // 此时 nodegit 的 sshKeyFromAgent 不抛异常而是返回空凭据，直接使用会导致
  // "remote rejected authentication: Failed getting response"。
  const sshAgentSocket = process.env.SSH_AUTH_SOCK || ''
  const sshAgentAvailable =
    Boolean(sshAgentSocket) && fs.existsSync(sshAgentSocket) && sshAgentHasIdentities()
  // 依次探测 ~/.ssh 下真实存在的密钥对（ed25519 / ecdsa / rsa），
  // 避免只认 id_rsa 而在只有 ed25519 的机器上完全拿到不到密钥。
  const sshKeyPair = findFirstSshKeyPair()

  return {
    certificateCheck: () => 0,
    credentials: (url, username, allowedTypes) => {
      const allowed = Number(allowedTypes) || 0
      const type = NodeGit.Credential?.TYPE || NodeGit.Cred.TYPE || {}
      const wantsUserpass = !allowed || (allowed & (type.USERPASS_PLAINTEXT || 1)) !== 0
      const wantsSsh = !allowed || (allowed & (type.SSH_KEY || 2)) !== 0
      const wantsDefault = !allowed || (allowed & (type.DEFAULT || 8)) !== 0
      const wantsUsername = !allowed || (allowed & (type.USERNAME || 32)) !== 0
      const parts = parseRemoteUrlParts(url)
      const protocol = parts?.protocol || ''
      const sshUsername = username || parts?.username || 'git'

      if (wantsUserpass && (protocol === 'http' || protocol === 'https' || !protocol)) {
        const inlineCredential = credentialFromUrl(url)
        if (inlineCredential) {
          return NodeGit.Cred.userpassPlaintextNew(inlineCredential.username, inlineCredential.password)
        }

        const keychainCredential = macKeychainCredential(url, username)
        if (keychainCredential) {
          return NodeGit.Cred.userpassPlaintextNew(keychainCredential.username, keychainCredential.password)
        }
      }

      // SSH 认证：优先使用 ~/.ssh 下真实存在的密钥文件，
      // 其次才是 ssh-agent（agent 不可用时会返回空凭据，必须放在后面）。
      // 说明：密钥文件用 sshKeyMemoryNew 直接传入内容，绕过 sshKeyNew 对
      // PEM/OpenSSH 格式与加密私钥的判断差异。
      if ((protocol === 'ssh' || protocol === '') && wantsSsh) {
        if (sshKeyPair) {
          try {
            const passphrase = ''
            const publicKeyText = fs.readFileSync(sshKeyPair.publicKey, 'utf8').trim()
            const privateKeyText = fs.readFileSync(sshKeyPair.privateKey, 'utf8')
            return NodeGit.Credential.sshKeyMemoryNew(
              sshUsername,
              publicKeyText,
              privateKeyText,
              passphrase,
            )
          } catch (error) {
            lastCredentialError = errorText(error)
          }
        }

        if (sshAgentAvailable) {
          try { return NodeGit.Credential.sshKeyFromAgent(sshUsername) } catch {}
        }
      }
      if (wantsDefault) {
        try { return NodeGit.Cred.defaultNew() } catch {}
      }
      if (wantsUsername && sshUsername) {
        try {
          return NodeGit.Cred.usernameNew(sshUsername)
        } catch (error) {
          lastCredentialError = errorText(error)
        }
      }

      const credentialError = new Error('无法获取远程认证凭据，请确认 Git 凭据已保存到系统钥匙串、SSH Agent 或 Git 凭据管理器')
      lastCredentialError = credentialError.message
      throw credentialError
    },
  }
}

/**
 * 进行中的克隆任务：目标目录（realpath 归一）→ 任务信息。
 *
 * 为什么需要它：「添加项目 → 从 URL 克隆」与「拉取git仓库」都可能对同一目录发起克隆，
 * 而 worker 内多个请求是并发的（dispatchRequest 不排队），cloneRepository 的
 * 「目标目录是否为空」检查与随后的 clone 之间存在窗口期。第二个请求会在这个窗口期里
 * 看到「目录存在且为空」而越过校验，与第一个请求同时写同一个 .git，最终互删文件报
 * `failed to create locked file .../.git/objects/pack/xxx.lock: No such file or directory`。
 * 这里让同一目标目录同时只允许一个克隆在跑，后到的请求直接复用其结果。
 */
const inFlightClones = new Map()

/**
 * 目标路径的归一化 key：解析到「最深的已存在祖先」的真实路径，再把剩余部分拼回去。
 *
 * 必须这样做，否则 key 会随目录是否已创建而变化：macOS 上 /tmp 是指向 /private/tmp 的
 * 符号链接，第一次请求时目录还不存在（拿到 /tmp/...），mkdir 之后第二次请求能解析成功
 * （拿到 /private/tmp/...），两者不相等，去重就会失效——这正是并发克隆互删 .git 的原因。
 */
function cloneTargetKey(target) {
  let current = target
  const suffix = []
  for (;;) {
    try {
      const real = fs.realpathSync(current)
      return suffix.length ? join(real, ...suffix) : real
    } catch {
    }
    const parent = dirname(current)
    if (parent === current) return target
    suffix.unshift(basename(current))
    current = parent
  }
}

/**
 * 从远程地址克隆仓库到目标目录（「添加项目 → 从 URL 克隆」使用）。
 *
 * - 目标目录不存在时递归创建；已存在且非空时直接拒绝，避免污染用户已有目录。
 * - 复用与 fetch / push 相同的凭据回调（钥匙串、SSH agent、~/.ssh 密钥）。
 * - 克隆失败时清理本次产生的半成品目录，保证用户可以原地重试。
 * - 同一目标目录上的并发请求会被合并为一次克隆，避免互删 .git 导致随机失败。
 */
async function cloneRepository(remoteUrl, targetPath, options = {}) {
  const url = String(remoteUrl || '').trim()
  if (!url) throw new Error('远程仓库地址不能为空')
  const target = resolve(String(targetPath || ''))
  if (!targetPath || !String(targetPath).trim()) throw new Error('克隆目标路径不能为空')

  const targetKey = cloneTargetKey(target)

  // 同一目标目录已在克隆：复用其结果，避免两个克隆互删 .git。
  const inFlight = inFlightClones.get(targetKey)
  if (inFlight) return inFlight.promise

  const task = { promise: null }
  inFlightClones.set(targetKey, task)

  task.promise = runClone()
  try {
    return await task.promise
  } finally {
    // 只有自己还是当前登记项时才删除，避免删掉后来者的登记。
    if (inFlightClones.get(targetKey) === task) inFlightClones.delete(targetKey)
  }

  async function runClone() {
    const existedBefore = fs.existsSync(target)
    if (existedBefore) {
      if (!fs.statSync(target).isDirectory()) throw new Error(`克隆目标路径不是文件夹：${target}`)
      if (fs.readdirSync(target).length > 0) throw new Error(`克隆目标目录已存在且非空：${target}`)
    } else {
      fs.mkdirSync(target, { recursive: true })
    }

    prepareSshAuthentication(url)
    lastCredentialError = ''
    const callbacks = remoteCallbacks(target)

    try {
      await NodeGit.Clone.clone(url, target, {
        fetchOpts: { callbacks },
        checkoutOpts: { callbacks },
        ...(options.bare === true ? { bare: 1 } : {}),
      })
      // 克隆完成后顺带返回当前分支，便于主进程/渲染层展示进度结果。
      return { path: target, branch: (await currentBranch(target).catch(() => '')) || '' }
    } catch (error) {
      // nodegit 会把凭据回调里的报错压成 "Method clone has thrown an error."，
      // 用回调里记下的真实原因替换，否则用户拿到的信息完全无法定位问题。
      const rawMessage = error instanceof Error ? error.message : String(error)
      const failure = lastCredentialError && /has thrown an error/i.test(rawMessage)
        ? new Error(lastCredentialError)
        : error
      lastCredentialError = ''
      // 清理半成品，避免残留目录导致用户重试时被"目标目录非空"挡住。
      try {
        if (existedBefore) {
          for (const entry of fs.readdirSync(target)) {
            fs.rmSync(join(target, entry), { recursive: true, force: true })
          }
        } else {
          fs.rmSync(target, { recursive: true, force: true })
        }
      } catch {
      }
      throw failure
    }
  }
}

/**
 * 读取仓库 remote 地址（新增项目时自动提取 .git 内的仓库地址）。
 *
 * - 默认取 origin；origin 不存在时退回 remote 列表中的第一个。
 * - 非 Git 仓库、无 remote、git 不可用等情况一律返回空串，不抛错——
 *   调用方只关心「能不能拿到地址」，不该因为项目不是仓库而中断创建流程。
 */
function getRemoteUrl(rootPath, remoteName = 'origin') {
  const trimmedRoot = String(rootPath || '').trim()
  if (!trimmedRoot) return ''

  const readConfig = (name) => {
    const result = spawnSync('git', ['config', '--get', `remote.${name}.url`], {
      cwd: trimmedRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: gitEnv(),
    })
    if (result.status !== 0) return ''
    return String(result.stdout || '').trim()
  }

  const preferred = String(remoteName || 'origin').trim() || 'origin'
  const preferredUrl = readConfig(preferred)
  if (preferredUrl) return preferredUrl

  const listed = spawnSync('git', ['remote'], {
    cwd: trimmedRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: gitEnv(),
  })
  if (listed.status !== 0) return ''
  const firstRemote = String(listed.stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .find((name) => name !== preferred)
  return firstRemote ? readConfig(firstRemote) : ''
}

/**
 * 把「非 Git 项目」升级成 Git 仓库：就地 git init，并把 origin 指向给定地址。
 *
 * 场景：项目是普通文件夹，添加时读不到 git 地址，用户在编辑项目弹窗里点「配置git」
 * 输入远程地址后，这里负责把 .git 目录与 remote 一次性配好。
 *
 * 语义与「添加项目 / 从 URL 克隆」区分开：
 * - 不克隆、不拉取、不提交：目录里已有的文件原样保留（init 不会改动工作区）；
 * - 已经是仓库时不再 init，只把 origin 地址改成新值（幂等，用户重复点不会报错）。
 */
async function initRepositoryWithRemote(rootPath, remoteUrl) {
  const target = String(rootPath || '').trim()
  if (!target) throw new Error('项目路径不能为空')
  const url = String(remoteUrl || '').trim()
  if (!url) throw new Error('git 地址不能为空')

  if (!fs.existsSync(target)) throw new Error(`项目路径不存在：${target}`)
  if (!fs.statSync(target).isDirectory()) throw new Error(`项目路径不是文件夹：${target}`)

  // 以「是否已有 .git 元数据」为准，与 isGitRepository 的判定完全一致：
  // 父级目录是仓库时 libgit2 的 discover 也能打开，但那种情况下我们不该往父仓库里塞 remote。
  const alreadyRepo = hasGitMetadata(target)
  const repo = alreadyRepo
    ? await openRepository(target)
    : await NodeGit.Repository.init(target, 0)

  const existing = await repo.getRemote('origin').catch(() => null)
  if (existing) {
    // 已有 origin：只改 url，保留 fetch refspec 等其余配置。
    const config = await repo.config()
    await config.setString('remote.origin.url', url)
  } else {
    await NodeGit.Remote.create(repo, 'origin', url)
  }

  return {
    path: target,
    branch: (await currentBranch(target).catch(() => '')) || '',
    initialized: !alreadyRepo,
    remoteUrl: url,
  }
}

/**
 * 删除项目目录里的 git 配置：整目录移除 .git（编辑项目弹窗里的「删除git配置」）。
 *
 * 与「删除项目」区分开：只动 .git，工作区里的文件一个都不碰，项目记录 / 分组 / 会话全部保留，
 * 项目就此退回普通文件夹（之后可以重新「配置git」）。
 *
 * 两种形态分别处理，避免误删别人的仓库：
 * - .git 是目录：这是项目自己的仓库，整目录删除（历史、分支、remote、hooks 都在里面）；
 * - .git 是文件（worktree / submodule）：它只是指向别处 gitdir 的指针，而 gitdir 通常位于
 *   源仓库的 .git/worktrees 下。这里只删这个指针文件，不动 gitdir，否则会把源仓库的
 *   worktrees 登记一起删掉，导致源项目损坏。
 */
async function removeGitMetadata(rootPath) {
  const target = String(rootPath || '').trim()
  if (!target) throw new Error('项目路径不能为空')
  if (!fs.existsSync(target)) throw new Error(`项目路径不存在：${target}`)
  if (!fs.statSync(target).isDirectory()) throw new Error(`项目路径不是文件夹：${target}`)

  const gitPath = join(target, '.git')
  if (!fs.existsSync(gitPath)) {
    return { path: target, gitPath, removed: false }
  }

  const stats = fs.lstatSync(gitPath)
  if (stats.isDirectory()) {
    await fs.promises.rm(gitPath, { recursive: true, force: true, maxRetries: 3 })
    return { path: target, gitPath, removed: true }
  }

  // .git 文件：先读出它指向的 gitdir，删完指针后在源仓库里 prune 一次，
  // 清掉这条已失效的 worktree 登记（否则源仓库 `git worktree list` 会一直显示 pruned 记录）。
  const pointerGitDir = resolveGitDir(target)
  await fs.promises.rm(gitPath, { force: true })
  pruneOrphanWorktree(pointerGitDir)
  return { path: target, gitPath, removed: true }
}

/**
 * 删除 worktree 的 .git 指针后，在源仓库里执行一次 `git worktree prune`。
 *
 * 严格只在 gitdir 形如 `<源仓库>/.git/worktrees/<name>` 时才动作：
 * submodule / 自定义 core.worktree 等其它形态一律跳过，避免动到别人的仓库。
 * prune 失败（git 不可用、源仓库已被移走）静默忽略——删指针本身已经完成。
 */
function pruneOrphanWorktree(gitDir) {
  const normalized = String(gitDir || '').replace(/\\/g, '/')
  const marker = '/.git/worktrees/'
  const markerIndex = normalized.lastIndexOf(marker)
  if (markerIndex <= 0) return
  const sourceRoot = normalized.slice(0, markerIndex)
  if (!sourceRoot || !fs.existsSync(sourceRoot)) return
  try {
    spawnSync('git', ['worktree', 'prune'], {
      cwd: sourceRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'ignore'],
      env: gitEnv(),
    })
  } catch {
    // 源仓库不可用 / git 未安装：失效登记留着也不影响使用
  }
}

async function fetchRemote(rootPath, remoteName = 'origin', options = {}) {
  const shouldAbort = typeof options?.shouldAbort === 'function' ? options.shouldAbort : null
  const repo = await openRepository(rootPath)
  const remote = await repo.getRemote(remoteName)
  const originalUrl = remote.url()
  prepareSshAuthentication(originalUrl)
  const callbacks = remoteCallbacks(rootPath)
  if (shouldAbort) {
    // transferProgress 在传输期间会被高频调用，是最合适的「取消检查点」：
    // 抛出异常后 libgit2 会立刻中断本次 fetch，不再继续下载 pack。
    const baseTransferProgress = callbacks.transferProgress
    callbacks.transferProgress = (progress) => {
      if (shouldAbort()) throw createAbortError()
      return typeof baseTransferProgress === 'function' ? baseTransferProgress(progress) : undefined
    }
  }
  try {
    await remote.fetch(null, { callbacks, prune: 1 })
  } catch (error) {
    // nodegit 会把回调里的异常压成 "Method fetch has thrown an error."：
    // 这里用取消状态还原真实原因，让上层能识别出「用户主动结束」而不是普通失败。
    if (shouldAbort && shouldAbort()) throw createAbortError()
    throw error
  }
  return `Fetched ${remoteName}`
}

async function pushRefspecs(rootPath, remoteName, refspecs) {
  const repo = await openRepository(rootPath)
  const remote = await repo.getRemote(remoteName)
  const originalUrl = remote.pushurl() || remote.url()
  prepareSshAuthentication(originalUrl)
  await remote.push(refspecs, { callbacks: remoteCallbacks(rootPath) })
  return `Pushed ${refspecs.join(', ')} to ${remoteName}`
}

/**
 * 拉取远端分支到本地分支。
 *
 * 可取消：每次调用开始时记下 pullAbortGeneration，用户点「关闭」时主进程下发
 * __abortPullInFlight 让代号自增，正在跑的那次拉取会在下一个检查点（fetch 传输回调 /
 * checkout / merge 前后）以 AbortError 结束。
 * 取消不会回滚已经完成的部分（例如 pack 已下载、checkout 已切分支），
 * 与命令行 Ctrl-C 中断 pull 的语义一致。
 */
async function pullRemoteBranch(rootPath, remoteName, remoteBranch, localBranch) {
  const generation = pullAbortGeneration
  const ensureNotAborted = () => {
    if (isPullAborted(generation)) throw createAbortError()
  }

  const repo = await openRepository(rootPath)
  ensureNotAborted()
  await fetchRemote(rootPath, remoteName, { shouldAbort: () => isPullAborted(generation) })
  ensureNotAborted()

  const current = await currentBranch(rootPath)
  ensureNotAborted()
  const targetBranch = (localBranch && String(localBranch).trim()) || current
  if (!targetBranch || targetBranch === 'HEAD') {
    throw new Error('当前分支不能为空')
  }

  if (current !== targetBranch) {
    await repo.checkoutBranch(targetBranch)
    ensureNotAborted()
  }

  const upstreamBranch = `${remoteName}/${remoteBranch}`
  const signature = await defaultSignature(repo)
  ensureNotAborted()
  await repo.mergeBranches(targetBranch, upstreamBranch, signature, NodeGit.Merge.PREFERENCE.NONE)
  ensureNotAborted()
  return `Merged ${upstreamBranch} into ${targetBranch}`
}

async function defaultSignature(repo) {
  try {
    return await NodeGit.Signature.default(repo)
  } catch {
    return NodeGit.Signature.now('8-forge-ai', '8-forge-ai@local')
  }
}

async function currentCommitter(rootPath) {
  const repo = await openRepository(rootPath)
  const signature = await defaultSignature(repo)
  const name = signature.name() || ''
  const email = signature.email() || ''
  return {
    name,
    email,
    display: email || name || '提交信息',
  }
}

async function mergeBranch(rootPath, sourceRef) {
  // 丢弃合并冲突文件后，工作区可能已经没有 status 行，但旧版实现没有清理
  // MERGE_HEAD。再次 merge 前把这种“无文件改动的残留合并状态”安全终止掉。
  await abortMergeIfClean(rootPath)

  const target = await currentBranch(rootPath)
  if (!target || target === 'HEAD') {
    throw new Error('当前分支不能为空')
  }
  const ref = String(sourceRef || '').trim()
  if (!ref) throw new Error('要合并的来源不能为空')
  if (ref.startsWith('-')) throw new Error('无效的合并来源')
  const message = gitCommand(rootPath, ['merge', '--no-edit', ref])
  return { target, message: message || `Merged ${ref} into ${target}` }
}

async function restoreWorkspaceFile(rootPath, filePath) {
  const repo = await openRepository(rootPath)
  // 未跟踪文件（??，例如移动文件后生成的新路径）不在 HEAD 树中，
  // Checkout.tree 无法恢复也无从“丢弃修改”，等价于 `git clean -f`：直接删除该文件，
  // 并从工作区清理可能遗留的空目录。
  if (!await isTracked(rootPath, filePath)) {
    const absolutePath = isAbsolute(filePath) ? filePath : join(rootPath, filePath)
    await rm(absolutePath, { recursive: true, force: true }).catch(() => undefined)
    await removeEmptyDirectories(rootPath)
    return
  }

  const head = await repo.getHeadCommit().catch(() => null)
  if (!head) {
    // 空仓库（还没有任何提交）：没有可用于“恢复”的 HEAD 版本。
    // 与 `git restore <path>` 的实际行为保持一致——空操作，不取消暂存、也不动工作区文件。
    return
  }
  await NodeGit.Checkout.tree(repo, head, {
    checkoutStrategy: NodeGit.Checkout.STRATEGY.FORCE,
    paths: [filePath],
  })
  const index = await repo.refreshIndex()
  try { await index.removeByPath(filePath) } catch {}
  await index.addByPath(filePath).catch(() => undefined)
  await index.write()

  // “丢弃最后一个冲突文件”代表用户放弃本次合并，而不是完成一个空合并。
  // git 的 MERGE_HEAD 不属于工作区文件状态，必须显式执行 merge --abort 清理。
  await abortMergeIfClean(rootPath)
}

async function reverseApplyWorkspacePatch(rootPath, patch) {
  const content = String(patch || '')
  // 不能对补丁做 trim()：diff 尾部可能包含有意义的空白上下文行
  // （例如末尾的空行或 “\ No newline at end of file”），trim 会把它剥掉，
  // 导致 hunk 行数与头部 @@ 声明不一致，git 报 “corrupt patch at line N”。
  // 这里只规范化尾随换行，保留补丁内容本身。
  const normalized = content.replace(/\n+$/, '')
  if (!normalized) throw new Error('补丁内容不能为空')
  gitCommand(rootPath, ['apply', '--reverse', '--whitespace=nowarn', '-'], `${normalized}\n`)
}

async function isTracked(rootPath, filePath) {
  try {
    const repo = await openRepository(rootPath)
    const index = await repo.refreshIndex()
    return Boolean(index.getByPath(filePath))
  } catch {
    return false
  }
}

async function removeWorkspaceFile(rootPath, filePath) {
  const repo = await openRepository(rootPath)
  const absolutePath = isAbsolute(filePath) ? filePath : join(rootPath, filePath)
  if (await isTracked(rootPath, filePath)) {
    const index = await repo.refreshIndex()
    await unlink(absolutePath).catch(() => undefined)
    await index.removeByPath(filePath)
    await index.write()
    return
  }
  await rm(absolutePath, { recursive: true, force: true })
}

async function resetIndex(rootPath) {
  const repo = await openRepository(rootPath)
  // 空仓库（git init 后还没有任何提交）时 HEAD 指向的分支尚不存在，
  // getHeadCommit() 会解析为 null 而不是抛错，此处必须容忍。
  const head = await repo.getHeadCommit().catch(() => null)
  const index = await repo.refreshIndex()
  if (head) {
    const tree = await head.getTree()
    index.readTree(tree)
  } else {
    // 没有 HEAD 树可读，等价于 `git reset`：清空索引，让后续只暂存用户勾选的文件。
    index.removeAll()
  }
  await index.write()
}

// 获取当前工作树顶部目录（兼容 worktree）
function workspaceMarkedTop(rootPath) {
  // 项目 rootPath 即当前工作树的工作目录顶部，直接作为顶层目录。
  // 不使用 git rev-parse，避免直接调用 git 命令。
  return resolve(rootPath)
}

// 递归删除空目录（git clean -fd 会一并清理未被跟踪的空目录）。
async function removeEmptyDirectories(rootPath) {
  const top = workspaceMarkedTop(rootPath)
  const visit = async (directory) => {
    let entries
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue
      if (entry.isDirectory()) {
        await visit(join(directory, entry.name))
      }
    }
    await fs.promises.rmdir(directory).catch(() => undefined)
  }
  await visit(top)
}

// 等价 `git reset --hard HEAD && git clean -fd` 的 nodegit 实现：
// 1. reset --hard：把索引重置为 HEAD 树，并强制检出 HEAD 覆盖所有已跟踪文件。
// 2. clean -fd：删除工作区中未被跟踪的文件与目录（保留 .gitignore 命中的文件）。
async function discardAllWorkspaceChanges(rootPath) {
  const repo = await openRepository(rootPath)
  // 空仓库（还没有任何提交）没有 HEAD 树可读，等价于 `git reset --hard`：
  // 清空索引（所有文件退回未跟踪），再交给下面的 clean 逻辑删除工作区文件。
  const head = await repo.getHeadCommit().catch(() => null)

  // git reset --hard HEAD
  const index = await repo.refreshIndex()
  if (head) {
    const tree = await head.getTree()
    index.readTree(tree)
    await index.write()
    await NodeGit.Checkout.tree(repo, head, {
      checkoutStrategy: NodeGit.Checkout.STRATEGY.FORCE,
    })
  } else {
    index.removeAll()
    await index.write()
  }

  // git clean -fd：删除未跟踪文件 / 目录
  const statuses = await getStatusFiles(rootPath)
  const untrackedPaths = statuses
    .filter(({ code }) => code === '??')
    .map(({ file }) => file.path())
    .filter(Boolean)
  // 按路径深度排序，子路径优先删除，避免父目录被先删后无法定位子文件。
  const sorted = [...new Set(untrackedPaths)].sort((a, b) => b.split('/').length - a.split('/').length)
  for (const filePath of sorted) {
    const absolutePath = isAbsolute(filePath) ? filePath : join(rootPath, filePath)
    await rm(absolutePath, { recursive: true, force: true }).catch(() => undefined)
  }
  await removeEmptyDirectories(rootPath)

  return ok('discarded all workspace changes\n')
}

function normalizeRepoPath(rootPath, filePath) {
  const normalized = normalizePathspec(String(filePath || ''))
  if (!normalized) return ''

  const repoRoot = resolve(rootPath)
  const absolutePath = isAbsolute(normalized)
    ? resolve(normalized)
    : resolve(repoRoot, normalized)
  const relativePath = relative(repoRoot, absolutePath)
  if (!relativePath) return ''
  if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error(`文件路径不在当前 Git 仓库内：${filePath}`)
  }
  return toSlashPath(relativePath)
}

async function addPaths(rootPath, filePaths) {
  const repo = await openRepository(rootPath)
  const index = await repo.refreshIndex()
  for (const filePath of filePaths) {
    const normalizedPath = normalizeRepoPath(rootPath, filePath)
    if (!normalizedPath) continue

    const absolutePath = join(rootPath, normalizedPath)
    if (fs.existsSync(absolutePath)) {
      await index.addByPath(normalizedPath)
      continue
    }

    // 删除文件不再存在于工作区，不能调用 addByPath（NodeGit 会尝试 stat 文件）。
    // resetIndex 后索引中仍保留原文件，因此直接从索引移除即可完成删除提交。
    if (index.getByPath(normalizedPath)) {
      await index.removeByPath(normalizedPath)
    }
  }
  await index.write()
}

async function addAll(rootPath) {
  const repo = await openRepository(rootPath)
  const index = await repo.refreshIndex()
  await index.addAll()
  await index.write()
}

async function hasStagedChanges(rootPath) {
  const repo = await openRepository(rootPath)
  const index = await repo.refreshIndex()
  const head = await repo.getHeadCommit().catch(() => null)
  const tree = head ? await head.getTree() : null
  const diff = await NodeGit.Diff.treeToIndex(repo, tree, index, { flags: 128 })
  return diff.numDeltas() > 0
}

function readMergeMessage(rootPath) {
  const gitDir = resolveGitDir(rootPath)
  if (!gitDir) return ''

  const mergeMessagePath = join(gitDir, 'MERGE_MSG')
  if (!fs.existsSync(mergeMessagePath)) return ''

  try {
    return fs.readFileSync(mergeMessagePath, 'utf8')
  } catch {
    return ''
  }
}

function readMergeHeadOids(rootPath) {
  const gitDir = resolveGitDir(rootPath)
  if (!gitDir) return []

  const mergeHeadPath = join(gitDir, 'MERGE_HEAD')
  if (!fs.existsSync(mergeHeadPath)) return []

  try {
    return fs.readFileSync(mergeHeadPath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

async function abortMergeIfClean(rootPath) {
  if (!readMergeHeadOids(rootPath).length) return false

  const status = await gitStatusPorcelain(rootPath)
  if (status.exitCode !== 0) {
    throw new Error(status.stderr || 'git status failed')
  }
  if (status.stdout.trim()) return false

  gitCommand(rootPath, ['merge', '--abort'])
  return true
}

async function collectCreateCommitParents(repo, mergeHeadOids) {
  const parents = []

  try {
    // 空仓库里 getHeadCommit() 返回 null 而不是抛错，不能把 null 当作父提交传下去，
    // 否则 createCommit 内部 getCommit(null) 会报 "Oid id is required"。
    const head = await repo.getHeadCommit()
    if (head) parents.push(head)
  } catch {
  }

  for (const oid of mergeHeadOids) {
    try {
      const parent = await repo.getCommit(oid)
      if (!parents.some((item) => item.id().toString() === parent.id().toString())) {
        parents.push(parent)
      }
    } catch {
    }
  }

  return parents
}

async function createCommit(rootPath, message, amend = false) {
  const repo = await openRepository(rootPath)
  const mergeHeadOids = readMergeHeadOids(rootPath)
  if (amend && mergeHeadOids.length) {
    throw new Error('合并过程中不能修改上一次提交，请先完成当前合并提交')
  }

  const index = await repo.refreshIndex()
  const treeOid = await index.writeTree()
  const signature = await defaultSignature(repo)
  let oid
  if (amend) {
    // 空仓库没有可修改的上一次提交，`git commit --amend` 在这里也会失败，给出明确提示。
    const head = await repo.getHeadCommit().catch(() => null)
    if (!head) throw new Error('当前仓库还没有任何提交，无法修改上一次提交')
    oid = await head.amend('HEAD', signature, signature, 'utf-8', message, treeOid)
  } else {
    const parents = await collectCreateCommitParents(repo, mergeHeadOids)
    oid = await repo.createCommit('HEAD', signature, signature, message, treeOid, parents)
    if (mergeHeadOids.length) repo.stateCleanup()
  }
  return oid.toString()
}

async function shortHead(rootPath) {
  const repo = await openRepository(rootPath)
  // 空仓库没有 HEAD 提交，返回空串而不是抛错。
  const head = await repo.getHeadCommit().catch(() => null)
  return head ? shortHash(head.sha()) : ''
}

async function listStashes(rootPath) {
  const repo = await openRepository(rootPath)
  const stashes = []
  await NodeGit.Stash.foreach(repo, (index, message, oid) => {
    stashes.push({ index, hash: oid.toString(), message, ref: `stash@{${index}}` })
    return 0
  })
  return stashes
}

async function stashListPorcelain(rootPath) {
  return (await listStashes(rootPath)).map((stash) => `${stash.ref}\x1f${stash.message}`).join('\n')
}

async function stashSubject(rootPath, stashRef) {
  const index = stashIndex(stashRef)
  return (await listStashes(rootPath)).find((stash) => stash.index === index)?.message || ''
}

function stashIndex(stashRef) {
  const index = Number(stashRef.match(/^stash@\{(\d+)\}$/)?.[1] ?? NaN)
  if (!Number.isFinite(index)) throw new Error('Invalid stash reference')
  return index
}

async function stashPatch(rootPath, stashRef) {
  const repo = await openRepository(rootPath)
  const stash = (await listStashes(rootPath)).find((item) => item.index === stashIndex(stashRef))
  if (!stash) return ''
  const commit = await repo.getCommit(stash.hash)
  const stashTree = await commit.getTree()
  const baseTree = commit.parentcount() > 0
    ? await commit.parent(0).then((parent) => parent.getTree())
    : await emptyTree(repo)
  const trackedDiff = await NodeGit.Diff.treeToTree(repo, baseTree, stashTree, {
    flags: NodeGit.Diff.OPTION.INCLUDE_UNTRACKED,
  })
  const trackedPatch = await diffToPatch(trackedDiff)

  const untrackedPatch = commit.parentcount() > 2
    ? await commit.parent(2)
      .then((parent) => parent.getTree())
      .then(async (untrackedTree) => {
        const diff = await NodeGit.Diff.treeToTree(repo, await emptyTree(repo), untrackedTree, {
          flags: NodeGit.Diff.OPTION.INCLUDE_UNTRACKED,
        })
        return diffToPatch(diff)
      })
      .catch(() => '')
    : ''

  return [trackedPatch, untrackedPatch].filter((patch) => patch.trim()).join('\n')
}

async function createStash(rootPath, message, filePaths = []) {
  const paths = Array.from(new Set((filePaths || []).map((item) => normalizePathspec(String(item || ''))).filter(Boolean)))
  if (!paths.length) {
    const repo = await openRepository(rootPath)
    const signature = await defaultSignature(repo)
    const oid = await NodeGit.Stash.save(repo, signature, message, NodeGit.Stash.FLAGS.INCLUDE_UNTRACKED)
    return oid?.toString?.() || ''
  }

  const before = await listStashes(rootPath)
  gitCommand(rootPath, ['stash', 'push', '--include-untracked', '-m', message || 'cache', '--', ...paths])
  const after = await listStashes(rootPath)
  const beforeHashes = new Set(before.map((stash) => stash.hash))
  return after.find((stash) => !beforeHashes.has(stash.hash))?.hash || after[0]?.hash || ''
}

async function applyStash(rootPath, stashRef, dropAfterApply) {
  const repo = await openRepository(rootPath)
  const index = stashIndex(stashRef)
  if (dropAfterApply) await NodeGit.Stash.pop(repo, index)
  else await NodeGit.Stash.apply(repo, index)
}

async function dropStash(rootPath, stashRef) {
  const repo = await openRepository(rootPath)
  await NodeGit.Stash.drop(repo, stashIndex(stashRef))
}

function normalizeWorktreeBranchName(value) {
  return String(value || '').trim().replace(/^refs\/heads\//, '').replace(/^\/+/, '')
}

function parseWorktreeListPorcelain(output) {
  const entries = []
  let current = null

  for (const rawLine of String(output || '').split('\n')) {
    const line = rawLine.trimEnd()
    if (!line) {
      if (current?.path) entries.push(current)
      current = null
      continue
    }

    if (line.startsWith('worktree ')) {
      if (current?.path) entries.push(current)
      current = { path: line.slice('worktree '.length), branch: '' }
      continue
    }

    if (line.startsWith('branch ') && current) {
      current.branch = normalizeWorktreeBranchName(line.slice('branch '.length))
    }
  }

  if (current?.path) entries.push(current)
  return entries
}

async function worktreePathForBranch(rootPath, branch) {
  const normalizedBranch = normalizeWorktreeBranchName(branch)
  if (!normalizedBranch) return ''

  const entries = parseWorktreeListPorcelain(
    gitCommand(rootPath, ['worktree', 'list', '--porcelain']),
  )
  return entries.find((entry) => entry.branch === normalizedBranch)?.path || ''
}

async function addWorktree(rootPath, worktreePath, branch) {
  const targetPath = resolve(worktreePath)
  const normalizedBranch = String(branch || '').trim()
  if (!targetPath) throw new Error('工作树路径不能为空')
  if (!normalizedBranch) throw new Error('工作树分支不能为空')
  if (normalizedBranch.startsWith('-')) throw new Error('无效的工作树分支')
  if (fs.existsSync(targetPath) && fs.readdirSync(targetPath).length > 0) {
    throw new Error(`工作树目录已存在且非空：${targetPath}`)
  }
  return gitCommand(rootPath, ['worktree', 'add', '-b', normalizedBranch, targetPath, 'HEAD'])
}

async function removeWorktree(rootPath, worktreePath) {
  const targetPath = resolve(worktreePath)
  if (!targetPath) throw new Error('工作树路径不能为空')
  return gitCommand(rootPath, ['worktree', 'remove', targetPath])
}

async function branchExists(rootPath, branch) {
  const repo = await openRepository(rootPath)
  try {
    await NodeGit.Branch.lookup(repo, branch, NodeGit.Branch.BRANCH.LOCAL)
    return true
  } catch {
    return false
  }
}

async function remoteBranchExists(rootPath, remote, branch) {
  const branches = await listBranches(rootPath, 'remote')
  return branches.includes(`${remote}/${branch}`)
}

function canonicalWorktreePath(worktreePath) {
  const absolutePath = resolve(String(worktreePath || ''))
  try {
    return fs.realpathSync.native(absolutePath)
  } catch {
    return absolutePath
  }
}

function currentWorktreePath(rootPath) {
  try {
    return gitCommand(rootPath, ['rev-parse', '--show-toplevel']).trim() || rootPath
  } catch {
    return rootPath
  }
}

async function switchBranch(rootPath, branch, baseBranch) {
  const normalizedBranch = normalizeWorktreeBranchName(branch)
  const normalizedBaseBranch = String(baseBranch || '').trim()
  if (!normalizedBranch || normalizedBranch.startsWith('-')) throw new Error('无效的目标分支')
  if (normalizedBaseBranch.startsWith('-')) throw new Error('无效的起始分支')

  // NodeGit 的 checkoutBranch 会先更新索引和工作区，再尝试设置 HEAD。
  // 当目标分支已被其他 worktree 检出时，设置 HEAD 会失败，但前面的文件更新不会回滚，
  // 从而让原本干净的工作区出现大量伪改动。必须在任何 checkout 写操作前拦截。
  const occupiedWorktreePath = await worktreePathForBranch(rootPath, normalizedBranch)
  const activeWorktreePath = currentWorktreePath(rootPath)
  if (
    occupiedWorktreePath
    && canonicalWorktreePath(occupiedWorktreePath) !== canonicalWorktreePath(activeWorktreePath)
  ) {
    throw new Error(
      `分支 '${normalizedBranch}' 已在另一个工作树中检出：${occupiedWorktreePath}。当前工作树未做任何修改。`,
    )
  }

  // 使用原生 git switch 执行完整切换。Git 会在修改索引和工作区前完成 worktree、
  // 本地改动等安全检查，避免 NodeGit checkoutBranch 失败后留下半完成状态。
  if (await branchExists(rootPath, normalizedBranch)) {
    gitCommand(rootPath, ['switch', normalizedBranch])
    return
  }

  const args = ['switch', '-c', normalizedBranch]
  if (normalizedBaseBranch) args.push(normalizedBaseBranch)
  gitCommand(rootPath, args)
}

async function setUpstream(rootPath, branch, upstream) {
  const repo = await openRepository(rootPath)
  const ref = await NodeGit.Branch.lookup(repo, branch, NodeGit.Branch.BRANCH.LOCAL)
  await NodeGit.Branch.setUpstream(ref, upstream)
}

// 用 nodegit 获取某个本地分支的 upstream 展示名（如 origin/beta/0.5）。
// 若分支未设置 upstream 或 upstream 指向本地分支（remote="."），返回空字符串。
async function getUpstream(rootPath, branch) {
  const repo = await openRepository(rootPath)
  try {
    const ref = await NodeGit.Branch.lookup(repo, branch, NodeGit.Branch.BRANCH.LOCAL)
    const upstream = await NodeGit.Branch.upstream(ref)
    if (!upstream) return ''
    const name = upstream.name()
    if (name.startsWith('refs/remotes/')) return name.slice('refs/remotes/'.length)
    if (name.startsWith('refs/heads/')) return name.slice('refs/heads/'.length)
    return name
  } catch {
    return ''
  }
}

// 判断某个本地分支是否跟踪"远端"分支。nodegit 的 Branch.upstream 会返回 refs/remotes/...
// 的引用；若返回的引用名落在 refs/remotes/ 且 head 确实指向远端，即视为跟踪远端。
function isRemoteUpstream(upstreamRefName) {
  return Boolean(upstreamRefName && upstreamRefName.startsWith('refs/remotes/'))
}

// 用 nodegit 计算单个本地分支相对其 upstream 的 ahead/behind。
// 不再 spawn 任何 git 子进程。
async function getUpstreamDivergence(rootPath, branch) {
  const repo = await openRepository(rootPath)
  return await divergenceForBranch(repo, branch)
}

// 计算一个本地分支相对 upstream 的 ahead/behind（nodegit 实现）。
async function divergenceForBranch(repo, branch) {
  let ref
  try {
    ref = await NodeGit.Branch.lookup(repo, branch, NodeGit.Branch.BRANCH.LOCAL)
  } catch {
    return { upstream: '', ahead: 0, behind: 0 }
  }

  let upstreamRef = null
  try {
    upstreamRef = await NodeGit.Branch.upstream(ref)
  } catch {
    upstreamRef = null
  }
  if (!upstreamRef) return { upstream: '', ahead: 0, behind: 0 }

  const upstreamName = upstreamRef.name()
  // 只有 upstream 指向远端分支（refs/remotes/...）时才展示提交/拉取箭头。
  // 若 upstream 指向本地分支（remote="."）或为空，视为"未跟踪远端"：
  // 返回空 upstream 且 ahead/behind 归零，使 Git-tree 把该分支标红。
  if (!isRemoteUpstream(upstreamName)) return { upstream: '', ahead: 0, behind: 0 }

  const upstreamShort = upstreamName.startsWith('refs/remotes/')
    ? upstreamName.slice('refs/remotes/'.length)
    : upstreamName.startsWith('refs/heads/')
      ? upstreamName.slice('refs/heads/'.length)
      : upstreamName
  try {
    const headCommit = await repo.getReferenceCommit(ref.name())
    const upstreamCommit = await repo.getReferenceCommit(upstreamName)
    const graph = await NodeGit.Graph.aheadBehind(repo, headCommit.id(), upstreamCommit.id())
    const ahead = Number(graph.ahead) || 0
    const behind = Number(graph.behind) || 0
    return { upstream: upstreamShort, ahead, behind }
  } catch {
    return { upstream: upstreamShort, ahead: 0, behind: 0 }
  }
}

// 一次性计算多个本地分支的 upstream / ahead / behind。
// 批量打开仓库一次并把多个 nodegit 查询合并，避免旧实现每分支 spawn 3 个 git 子进程。
async function getAllBranchUpstreams(rootPath, branches) {
  const repo = await openRepository(rootPath)
  const list = Array.from(new Set((branches || []).map((item) => String(item || '').trim()).filter(Boolean)))
  const result = []
  for (const branch of list) {
    const divergence = await divergenceForBranch(repo, branch)
    result.push({ branch, ...divergence })
  }
  return result
}

async function renameBranch(rootPath, oldBranch, newBranch) {
  const repo = await openRepository(rootPath)
  const ref = await NodeGit.Branch.lookup(repo, oldBranch, NodeGit.Branch.BRANCH.LOCAL)
  await NodeGit.Branch.move(ref, newBranch, 0)
}

async function detachHead(rootPath) {
  const repo = await openRepository(rootPath)
  const head = await repo.getHeadCommit()
  await repo.setHeadDetached(head.id())
}

async function deleteBranch(rootPath, branch, force) {
  const repo = await openRepository(rootPath)
  const ref = await NodeGit.Branch.lookup(repo, branch, NodeGit.Branch.BRANCH.LOCAL)
  if (!force) {
    const head = await repo.getHeadCommit()
    const target = await repo.getReferenceCommit(ref)
    const base = await NodeGit.Merge.base(repo, head.id(), target.id()).catch(() => null)
    if (!base || base.toString() !== target.id().toString()) throw new Error(`The branch '${branch}' is not fully merged.`)
  }
  await NodeGit.Branch.delete(ref)
}

async function deleteRemoteBranch(rootPath, remote, branch) {
  await pushRefspecs(rootPath, remote, [`:refs/heads/${branch}`])
}

const methods = {
  isGitRepository,
  checkGitRepository,
  gitStatusPorcelain,
  listTrackedFiles,
  listChangedFiles,
  hasGitChanges,
  currentBranch,
  currentBranchResult,
  listBranchRefs,
  listBranches,
  listBranchesQuick,
  listBranchesWithBaseline,
  resolveBranchBaseline,
  getCodeReviewScope,
  getCodeReviewPreview,
  listBranchRefsResult,
  getCommitLog,
  getCommitLogRange,
  getCommitLogAroundRef,
  getCommitLogBetween,
  searchGitTreeCommits,
  searchCommitRefs,
  resolveCommit,
  resolveCommitHash,
  getCommitFiles,
  getAllCommitFiles,
  getCommitFileContent,
  getCommitFilePatch,
  getHeadFileContent,
  getWorkspaceFilePatch,
  isBinaryWorkspaceFile,
  buildGitWorkspaceSummary,
  aheadCount,
  getRemoteUrl,
  initRepositoryWithRemote,
  hasLocalGitMetadata,
  removeGitMetadata,
  fetchRemote,
  cloneRepository,
  pushRefspecs,
  pullRemoteBranch,
  mergeBranch,
  restoreWorkspaceFile,
  reverseApplyWorkspacePatch,
  isTracked,
  removeWorkspaceFile,
  resetIndex,
  discardAllWorkspaceChanges,
  addPaths,
  addAll,
  hasStagedChanges,
  currentCommitter,
  readMergeMessage,
  createCommit,
  shortHead,
  listStashes,
  stashListPorcelain,
  stashSubject,
  stashPatch,
  createStash,
  applyStash,
  dropStash,
  worktreePathForBranch,
  addWorktree,
  removeWorktree,
  branchExists,
  remoteBranchExists,
  switchBranch,
  setUpstream,
  getUpstream,
  getUpstreamDivergence,
  getAllBranchUpstreams,
  renameBranch,
  detachHead,
  deleteBranch,
  deleteRemoteBranch,
  analyzeGitTreeCommit,
  __abortInFlight: abortInFlight,
  __abortPullInFlight: abortPullInFlight,
}

function serializeError(error) {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack }
  }
  return { name: 'Error', message: String(error) }
}

async function handleRequest(request) {
  const fn = methods[request.method]
  if (!fn) throw new Error(`Unknown NodeGit method: ${request.method}`)
  return fn(...(request.args || []))
}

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

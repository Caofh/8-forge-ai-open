/**
 * Windows 版 Git worker：用 git 命令行实现与 `nodegit-worker.cjs` 相同的方法表。
 *
 * ------------------------------------------------------------------ 为什么另起一个 worker
 *
 * `nodegit-worker.cjs` 依赖 nodegit（libgit2 原生绑定），而 `@readme/nodegit@3.2.0`
 * 没有 win32 预编译产物 —— Windows 上 `require('nodegit')` 直接抛错。
 *
 * 与其在 mac 的 worker 里到处塞 `if (win32)` 分支（那份文件有 3600 行、逻辑高度耦合 libgit2
 * 的对象模型），不如**按同一套协议重写一份**：
 *
 *  - 协议完全相同：stdin 逐行 JSON `{ id, method, args }`，stdout 回 `{ id, ok, result }`；
 *  - 方法名完全相同：主进程 `nodegit-engine.ts` 一行不用改；
 *  - 返回结构完全相同：类型标注在 shared/ 里，两边都在用。
 *
 * 选择 git CLI 的理由：Windows 用户装 Git for Windows 的概率远高于自行编译 libgit2；
 * 而且 git 命令行自带凭据管理（Git Credential Manager），SSH key / HTTPS token 都由它处理，
 * 比在 nodegit 里手写 credentials 回调更省事也更可靠。
 *
 * 已知差异（可以接受，且在 UI 上都表现为"能力弱一点"而非"功能坏掉"）：
 *  - 没有 libgit2 的内存对象模型，历史遍历靠 `git log` 分页，超大仓库的"整段历史扫描"
 *    会比 libgit2 慢一点；
 *  - `getCommitLogBetween` 这类"在完整历史里定位下标"的接口只能用 `git log` 全量拿，
 *    因此设了上限（与 mac 侧 `maxScanCount = 100000` 对齐）。
 */

const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const { isAbsolute, join, resolve } = require('node:path')

const {
  runGit,
  gitText,
  gitOrThrow,
  toSlashPath,
  normalizeRelPath,
  parseStatusPorcelainZ,
} = require('./common.cjs')

/** 与 mac 侧 CODE_REVIEW_LIMITS 对齐的规模上限。 */
const CODE_REVIEW_LIMITS = {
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
}

// ===== 取消支持（与 mac 侧同语义） =====
let abortGeneration = 0
let pullAbortGeneration = 0
const runningChildren = new Set()

function isAborted(generation) {
  return generation !== abortGeneration
}

function abortInFlight() {
  abortGeneration += 1
  for (const child of runningChildren) {
    try { child.kill() } catch { /* ignore */ }
  }
  runningChildren.clear()
}

function isPullAborted(generation) {
  return generation !== pullAbortGeneration
}

function abortPullInFlight() {
  pullAbortGeneration += 1
}

function createAbortError() {
  const error = new Error('agent.errors.aborted')
  error.name = 'AbortError'
  return error
}

// ===== 与 mac 侧一致的返回包装 =====
function ok(stdout = '', stderr = '') {
  return { stdout, stderr, exitCode: 0 }
}

function fail(error) {
  const message = error instanceof Error ? error.message : String(error || '')
  return { stdout: '', stderr: message, exitCode: 1 }
}

function serializeError(error) {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack }
  }
  return { name: 'Error', message: String(error) }
}

// ===== 仓库识别 =====

/**
 * 判断目录自身是否有 .git（目录或 worktree 指针文件），不做向上 discover。
 *
 * 与 mac 侧 `hasLocalGitMetadata` 同义：父目录是仓库时不该算这个项目自己的配置。
 */
function hasLocalGitMetadata(rootPath) {
  const target = String(rootPath || '').trim()
  if (!target) return false
  const gitPath = join(target, '.git')
  try {
    return fs.existsSync(gitPath)
  } catch {
    return false
  }
}

/**
 * 是否是 git 仓库（含向上 discover）。
 *
 * 用 `rev-parse --git-dir` 而不是只看 `.git`：worktree / submodule 的 .git 是指针文件，
 * 而且父目录是仓库时也算（与 libgit2 的 discover 语义一致）。
 */
async function isGitRepository(rootPath) {
  const target = String(rootPath || '').trim()
  if (!target) return false
  const result = await runGit(target, ['rev-parse', '--git-dir'])
  return result.exitCode === 0
}

async function checkGitRepository(rootPath) {
  return (await isGitRepository(rootPath)) ? ok('true\n') : { stdout: '', stderr: '', exitCode: 1 }
}

/** 解析出 .git 目录的绝对路径（worktree 会返回真实 gitdir）。 */
async function resolveGitDir(rootPath) {
  const target = String(rootPath || '').trim()
  if (!target) return ''
  const output = await gitText(target, ['rev-parse', '--absolute-git-dir'])
  const value = output.trim()
  return value && isAbsolute(value) ? value : ''
}

// ===== 状态 / 文件列表 =====

async function statusEntries(rootPath, pathspecs) {
  const args = ['status', '--porcelain=v1', '-z', '--untracked-files=all']
  if (Array.isArray(pathspecs) && pathspecs.length) {
    args.push('--', ...pathspecs.map((item) => normalizeRelPath(item)))
  }
  const output = await gitText(rootPath, args)
  return parseStatusPorcelainZ(output)
}

/**
 * `git status --porcelain` 的文本形态（与 mac 侧 nodegit 版格式一致：`XY path`）。
 *
 * mac 侧是 `${code.padEnd(2,' ')} ${path}` —— 注意 `??` 只有两个字符，
 * padEnd(2) 后仍是 `??`，所以那一行的分隔就只有**一个**空格。这里照抄。
 */
async function gitStatusPorcelain(rootPath, pathspecs) {
  try {
    const entries = await statusEntries(rootPath, pathspecs)
    const output = entries
      .map(({ code, filePath }) => `${code.padEnd(2, ' ')} ${filePath}`)
      .join('\n')
    return ok(output ? `${output}\n` : '')
  } catch (error) {
    return fail(error)
  }
}

async function listTrackedFiles(rootPath) {
  const output = await gitText(rootPath, ['ls-files', '-z'])
  return String(output || '')
    .split('\0')
    .map((item) => normalizeRelPath(item))
    .filter(Boolean)
}

async function listChangedFiles(rootPath) {
  const entries = await statusEntries(rootPath)
  return entries.map((entry) => entry.filePath).filter(Boolean)
}

async function hasGitChanges(rootPath) {
  const status = await gitStatusPorcelain(rootPath)
  if (status.exitCode !== 0) throw new Error(status.stderr || 'git status failed')
  return Boolean(status.stdout.trim())
}

// ===== 分支 =====

/**
 * 当前分支名。
 *
 * 三种情况要与 mac 侧严格对齐：
 *  - 正常：分支短名；
 *  - detached HEAD：`HEAD`；
 *  - 空仓库（unborn）：`current`（UI 靠这个字符串判断"还没提交"）。
 */
async function currentBranch(rootPath) {
  const symbolic = await runGit(rootPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (symbolic.exitCode === 0) {
    const name = symbolic.stdout.trim()
    if (name) return name
  }
  // 不是符号引用 → 看有没有 HEAD 提交：有就是 detached，没有就是空仓库。
  const head = await runGit(rootPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  return head.exitCode === 0 ? 'HEAD' : 'current'
}

async function currentBranchResult(rootPath) {
  try {
    return ok(`${await currentBranch(rootPath)}\n`)
  } catch (error) {
    return fail(error)
  }
}

async function referenceNames(rootPath, type = 'all') {
  const refs = type === 'remote'
    ? ['refs/remotes']
    : type === 'local'
      ? ['refs/heads']
      : ['refs/heads', 'refs/remotes', 'refs/tags']
  const output = await gitText(rootPath, ['for-each-ref', '--format=%(refname)', ...refs])
  return String(output || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((name) => name && !name.endsWith('/HEAD'))
    .sort((a, b) => a.localeCompare(b))
}

function splitBranchNames(names) {
  const localBranches = []
  const remoteBranches = []
  for (const raw of names) {
    const name = String(raw || '').trim()
    if (!name) continue
    if (name.startsWith('refs/heads/')) localBranches.push(name.slice('refs/heads/'.length))
    else if (name.startsWith('refs/remotes/')) remoteBranches.push(name.slice('refs/remotes/'.length))
  }
  const sortNames = (list) => Array.from(new Set(list)).sort((a, b) => a.localeCompare(b))
  return { localBranches: sortNames(localBranches), remoteBranches: sortNames(remoteBranches) }
}

async function listBranchRefs(rootPath, type = 'all') {
  return referenceNames(rootPath, type)
}

async function listBranches(rootPath, type) {
  const prefix = type === 'local' ? 'refs/heads/' : 'refs/remotes/'
  return (await referenceNames(rootPath, type)).map((name) => name.replace(prefix, ''))
}

async function listBranchesQuick(rootPath) {
  const current = await currentBranch(rootPath)
  const refs = await referenceNames(rootPath, 'all')
  const { localBranches, remoteBranches } = splitBranchNames(refs)
  return { current, branches: remoteBranches, localBranches }
}

async function listBranchesWithBaseline(rootPath) {
  const quick = await listBranchesQuick(rootPath)
  let baseline = ''
  try {
    baseline = await resolveBranchBaseline(rootPath, quick.current || 'current')
  } catch {
    baseline = ''
  }
  return { ...quick, baseline }
}

/**
 * 推断某个分支的"派生来源"基线。
 *
 * 与 mac 侧的算法对齐：在「源分支 tip 的祖先分支」里挑一个，
 * 优先 trunk（master / main / develop），其次距离最近（behind 最小）。
 *
 * mac 侧用 `%(ahead-behind:<src>)` 原子（Git ≥ 2.41）一次算完所有候选；
 * 这里也用同一个原子，git 版本不够时退回逐个 `rev-list --count`。
 */
async function resolveBranchBaseline(rootPath, sourceBranch) {
  const source = String(sourceBranch || '').trim()
  if (!source || source === 'current' || source === 'HEAD') return ''

  const refs = await referenceNames(rootPath, 'all')
  if (!refs.length) return ''

  // 1. 找「源分支 tip 的祖先」分支（含源分支自己）。
  //
  // 优先用 Git ≥ 2.41 的 `%(ahead-behind:<src>)` 原子（一次遍历算完所有候选的距离）。
  // 老版本 git 会直接报 `unknown field name` 且整条命令失败，因此**必须**有兜底：
  // 退回只取 refname，再逐个 `rev-list --count` 计算距离。
  let candidates = []
  const atomicOutput = await runGit(rootPath, [
    'for-each-ref',
    `--merged=${source}`,
    `--format=%(refname)%00%(objectname)%00%(ahead-behind:${source})`,
    'refs/heads',
    'refs/remotes',
  ])

  if (atomicOutput.exitCode === 0) {
    candidates = String(atomicOutput.stdout || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [refName = '', hash = '', aheadBehind = ''] = line.split('\0')
        const name = refName
          .replace(/^refs\/heads\//, '')
          .replace(/^refs\/remotes\//, '')
        const distanceParts = String(aheadBehind || '').trim().split(/\s+/)
        const behind = Number.parseInt(distanceParts[1] ?? '', 10)
        return { name, hash, distance: Number.isInteger(behind) ? behind : null }
      })
      .filter((item) => item.name && item.name !== source && !item.name.endsWith('/HEAD'))
  } else {
    // 兜底：老 git 不支持上面的原子，只取 refname，距离留空稍后再算。
    const basicOutput = await gitText(rootPath, [
      'for-each-ref',
      `--merged=${source}`,
      '--format=%(refname)',
      'refs/heads',
      'refs/remotes',
    ])
    candidates = String(basicOutput || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((refName) => ({
        name: refName.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\//, ''),
        hash: '',
        distance: null,
      }))
      .filter((item) => item.name && item.name !== source && !item.name.endsWith('/HEAD'))
  }

  // 原子不支持（老 git）时退回逐个计算距离。
  if (candidates.some((item) => item.distance === null)) {
    for (const candidate of candidates) {
      if (candidate.distance !== null) continue
      const behindText = await gitText(rootPath, ['rev-list', '--count', `${source}..${candidate.name}`])
      const parsed = Number.parseInt(behindText.trim(), 10)
      candidate.distance = Number.isInteger(parsed) ? parsed : 0
    }
  }

  if (!candidates.length) {
    // 没有任何祖先分支：用 merge-base 兜底（与 mac 侧「无候选返回空串」一致）。
    return ''
  }

  const isTrunk = (name) => /^(master|main|develop|development)$/.test(name.replace(/^origin\//, ''))
  const trunkCandidates = candidates.filter((item) => isTrunk(item.name))
  const pool = trunkCandidates.length ? trunkCandidates : candidates

  let best = ''
  let bestScore = Number.POSITIVE_INFINITY
  for (const candidate of pool) {
    const trunk = isTrunk(candidate.name)
    const remote = /^origin\//.test(candidate.name)
    let score = candidate.distance ?? 0
    if (trunk) score -= 1000
    if (trunk && remote) score -= 0.5
    if (!trunk && !remote) score -= 0.5
    if (score < bestScore) {
      bestScore = score
      best = candidate.name
    }
  }
  return best
}

module.exports = {
  // 供上层的 windows-worker 继续组装
  CODE_REVIEW_LIMITS,
  abortInFlight,
  abortPullInFlight,
  isAborted,
  isPullAborted,
  createAbortError,
  ok,
  fail,
  serializeError,
  runGit,
  gitText,
  gitOrThrow,
  toSlashPath,
  normalizeRelPath,
  wrapChild(child) {
    runningChildren.add(child)
  },
  hasLocalGitMetadata,
  isGitRepository,
  checkGitRepository,
  resolveGitDir,
  statusEntries,
  gitStatusPorcelain,
  listTrackedFiles,
  listChangedFiles,
  hasGitChanges,
  currentBranch,
  currentBranchResult,
  referenceNames,
  splitBranchNames,
  listBranchRefs,
  listBranches,
  listBranchesQuick,
  listBranchesWithBaseline,
  resolveBranchBaseline,
  randomUUID,
}

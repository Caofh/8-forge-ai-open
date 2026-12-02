/**
 * 写操作：暂存、提交、分支、stash、remote、worktree（Windows 版 git CLI 实现）。
 *
 * 与 mac 侧 nodegit 版的差异只在**实现手段**，不在语义：
 *  - nodegit 直接操作 libgit2 的 index / ref；这里全部换成等价 git 命令；
 *  - 失败一律抛出可读错误（含 git 原始 stderr），由上层弹窗展示。
 */

const fs = require('node:fs')
const { join } = require('node:path')

const { runGit, gitText, gitOrThrow, normalizeRelPath } = require('./common.cjs')

// ===== 暂存 =====

async function addPaths(rootPath, filePaths) {
  const list = Array.isArray(filePaths) ? filePaths.map((item) => normalizeRelPath(item)).filter(Boolean) : []
  if (!list.length) return
  // `--` 后面全部是路径，避免文件名以 `-` 开头时被当成参数。
  await gitOrThrow(rootPath, ['add', '--', ...list])
}

async function addAll(rootPath) {
  // `-A` = 工作区所有变更（含删除），与 nodegit 版 addAll 的语义一致。
  await gitOrThrow(rootPath, ['add', '-A'])
}

async function resetIndex(rootPath, filePaths) {
  const list = Array.isArray(filePaths) ? filePaths.map((item) => normalizeRelPath(item)).filter(Boolean) : []
  if (list.length) {
    await gitOrThrow(rootPath, ['reset', '--', ...list])
    return
  }
  // 没有指定文件时重置整个索引到 HEAD（unborn 仓库要处理 HEAD 不存在的情况）。
  const headCheck = await runGit(rootPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (headCheck.exitCode === 0) {
    await gitOrThrow(rootPath, ['reset'])
  } else {
    await gitOrThrow(rootPath, ['rm', '--cached', '-r', '--ignore-unmatch', '.'])
  }
}

async function hasStagedChanges(rootPath) {
  const result = await runGit(rootPath, ['diff', '--cached', '--quiet'])
  // exitCode 1 = 有差异；0 = 无差异；其它 = 出错
  return result.exitCode === 1
}

// ===== 提交 =====

async function currentCommitter(rootPath) {
  const name = (await gitText(rootPath, ['config', 'user.name'])).trim()
  const email = (await gitText(rootPath, ['config', 'user.email'])).trim()
  return {
    name,
    email,
    display: email || name || '提交信息',
  }
}

/**
 * 创建提交，返回新提交的完整 hash。
 *
 * `amend=true` 时等价 `git commit --amend`（保留原作者信息由 git 自己处理）。
 * 用户名/邮箱缺失时给出明确提示 —— 否则 git 会抛一句很长的英文模板，
 * 用户看不出该改什么。
 */
async function createCommit(rootPath, message, amend = false) {
  const committer = await currentCommitter(rootPath)
  if (!committer.name || !committer.email) {
    throw new Error('尚未配置 Git 用户名 / 邮箱，请先执行：git config --global user.name "你的名字" / git config --global user.email "你的邮箱"')
  }

  const args = ['commit', '-m', String(message ?? '')]
  if (amend) args.push('--amend')
  await gitOrThrow(rootPath, args)

  const hash = await gitText(rootPath, ['rev-parse', 'HEAD'])
  return hash.trim()
}

async function shortHead(rootPath) {
  const result = await runGit(rootPath, ['rev-parse', '--short', 'HEAD'])
  return result.exitCode === 0 ? result.stdout.trim() : ''
}

function readMergeMessage(rootPath) {
  const gitPath = join(rootPath, '.git')
  for (const candidate of [join(gitPath, 'MERGE_MSG'), join(rootPath, '.git', 'MERGE_MSG')]) {
    try {
      if (fs.existsSync(candidate)) return fs.readFileSync(candidate, 'utf8')
    } catch {
      // ignore
    }
  }
  return ''
}

// ===== 分支 =====

async function branchExists(rootPath, branch) {
  const name = String(branch || '').trim()
  if (!name) return false
  const result = await runGit(rootPath, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`])
  return result.exitCode === 0
}

async function remoteBranchExists(rootPath, remote, branch) {
  const remoteName = String(remote || 'origin').trim()
  const name = String(branch || '').trim()
  if (!name) return false
  const result = await runGit(rootPath, ['show-ref', '--verify', '--quiet', `refs/remotes/${remoteName}/${name}`])
  return result.exitCode === 0
}

/**
 * 切换分支。
 *
 * 带 `baseBranch` 时等价「从 baseBranch 切出新分支」；否则普通 switch。
 * mac 侧用 checkout + 可能的工作区保护，这里统一交给 git switch（Git ≥ 2.23），
 * 版本过老时回退 checkout。
 */
async function switchBranch(rootPath, branch, baseBranch) {
  const name = String(branch || '').trim()
  if (!name) throw new Error('分支名不能为空')
  const base = String(baseBranch || '').trim()

  if (base) {
    const exists = await branchExists(rootPath, name)
    if (!exists) {
      await gitOrThrow(rootPath, ['switch', '-c', name, base])
      return
    }
  }

  const switched = await runGit(rootPath, ['switch', name])
  if (switched.exitCode === 0) return
  // 老版本 git 没有 switch：回退 checkout。
  await gitOrThrow(rootPath, ['checkout', name])
}

async function renameBranch(rootPath, oldBranch, newBranch) {
  await gitOrThrow(rootPath, ['branch', '-m', String(oldBranch), String(newBranch)])
}

async function detachHead(rootPath) {
  await gitOrThrow(rootPath, ['checkout', '--detach'])
}

async function deleteBranch(rootPath, branch, force) {
  const args = force ? ['branch', '-D'] : ['branch', '-d']
  await gitOrThrow(rootPath, [...args, String(branch)])
}

async function deleteRemoteBranch(rootPath, remote, branch) {
  const remoteName = String(remote || 'origin').trim()
  await gitOrThrow(rootPath, ['push', remoteName, '--delete', String(branch)])
}

async function setUpstream(rootPath, branch, upstream) {
  await gitOrThrow(rootPath, [
    'branch',
    `--set-upstream-to=${String(upstream)}`,
    String(branch),
  ])
}

async function getUpstream(rootPath, branch) {
  const name = String(branch || '').trim()
  if (!name) return ''
  const result = await runGit(rootPath, [
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    `${name}@{upstream}`,
  ])
  return result.exitCode === 0 ? result.stdout.trim() : ''
}

/**
 * 某个分支相对 upstream 的 ahead / behind。
 *
 * 与 mac 侧 `divergenceForBranch` 一致：upstream 用短名（去掉 `origin/`）。
 */
async function getUpstreamDivergence(rootPath, branch) {
  const name = String(branch || '').trim()
  if (!name) return { upstream: '', ahead: 0, behind: 0 }

  const upstream = await getUpstream(rootPath, name)
  if (!upstream) return { upstream: '', ahead: 0, behind: 0 }

  const counts = await gitText(rootPath, [
    'rev-list',
    '--left-right',
    '--count',
    `${name}...${upstream}`,
  ])
  const [aheadText = '0', behindText = '0'] = String(counts || '').trim().split(/\s+/)
  return {
    upstream: upstream.replace(/^refs\/remotes\//, '').replace(/^origin\//, ''),
    ahead: Number.parseInt(aheadText, 10) || 0,
    behind: Number.parseInt(behindText, 10) || 0,
  }
}

async function getAllBranchUpstreams(rootPath, branches) {
  const list = Array.from(new Set((branches || []).map((item) => String(item || '').trim()).filter(Boolean)))
  const result = []
  for (const branch of list) {
    const divergence = await getUpstreamDivergence(rootPath, branch)
    result.push({ branch, ...divergence })
  }
  return result
}

async function aheadCount(rootPath) {
  try {
    const branch = (await gitText(rootPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    const divergence = await getUpstreamDivergence(rootPath, branch)
    return divergence.ahead
  } catch {
    return 0
  }
}

// ===== remote =====

async function getRemoteUrl(rootPath, remoteName = 'origin') {
  const name = String(remoteName || 'origin').trim()
  const result = await runGit(rootPath, ['remote', 'get-url', name])
  return result.exitCode === 0 ? result.stdout.trim() : ''
}

async function fetchRemote(rootPath, remoteName = 'origin') {
  const name = String(remoteName || 'origin').trim()
  return await gitOrThrow(rootPath, ['fetch', '--prune', name])
}

async function pushRefspecs(rootPath, remoteName, refspecs) {
  const name = String(remoteName || 'origin').trim()
  const list = Array.isArray(refspecs) ? refspecs.map((item) => String(item || '').trim()).filter(Boolean) : []
  const args = ['push', name]
  if (list.length) args.push(...list)
  return await gitOrThrow(rootPath, args)
}

/**
 * 拉取远程分支。
 *
 * 语义与 mac 侧 `pullRemoteBranch` 一致：fetch + 切到该分支 + 与 upstream 合并
 * （快进优先，冲突时保留 MERGE_MSG 供上层展示）。
 * 这里用 `git pull --no-rebase` 让 git 自己处理这组动作 —— 它内部做的正是这三步。
 */
async function pullRemoteBranch(rootPath, remoteName, branch) {
  const remote = String(remoteName || 'origin').trim()
  const name = String(branch || '').trim()
  if (!name) throw new Error('分支名不能为空')

  await gitOrThrow(rootPath, ['fetch', '--prune', remote])

  const localExists = await branchExists(rootPath, name)
  if (!localExists) {
    // 本地没有这个分支：直接以远程分支创建并切过去。
    await gitOrThrow(rootPath, ['switch', '-c', name, '--track', `${remote}/${name}`])
    return ''
  }

  await switchBranch(rootPath, name)
  return await gitOrThrow(rootPath, ['pull', '--no-rebase', remote, name])
}

/**
 * 合并分支。
 *
 * mac 侧走 libgit2 的 mergeBranches + FastForward 偏好，这里用
 * `git merge --no-edit`（默认就是 fast-forward 优先）。冲突时 git 返回非 0，
 * 但工作区留下冲突标记 —— 上层靠 `readMergeMessage` 与状态里的 UU 展示，
 * 因此这里**不抛错**，把冲突当作一种正常结果返回。
 */
async function mergeBranch(rootPath, targetBranch, upstreamBranch) {
  const target = String(targetBranch || '').trim()
  const upstream = String(upstreamBranch || '').trim()
  if (!upstream) throw new Error('要合并的分支不能为空')

  if (target) await switchBranch(rootPath, target)
  const result = await runGit(rootPath, ['merge', '--no-edit', upstream])
  if (result.exitCode === 0) return ''

  const detail = String(result.stderr || result.stdout || '').trim()
  // 冲突：保留现场，返回信息给上层（不当成异常）。
  if (/CONFLICT|Automatic merge failed/i.test(detail)) return detail
  throw new Error(detail || `git merge ${upstream} failed`)
}

// ===== 工作区恢复 =====

async function restoreWorkspaceFile(rootPath, filePath) {
  const path = normalizeRelPath(filePath)
  if (!path) return
  // 已跟踪文件恢复到 HEAD；未跟踪文件由 removeWorkspaceFile 负责。
  const tracked = await runGit(rootPath, ['ls-files', '--error-unmatch', '--', path])
  if (tracked.exitCode !== 0) return
  await gitOrThrow(rootPath, ['checkout', '--', path])
}

async function reverseApplyWorkspacePatch(rootPath, patch) {
  const text = String(patch || '')
  if (!text.trim()) return
  // 与 mac 侧同做法：把 patch 反向应用回去（等价"撤销这次 AI 改动"）。
  const result = await runGitWithStdin(rootPath, ['apply', '-R', '--whitespace=nowarn', '-'], text)
  if (result.exitCode !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim()
    throw new Error(detail || '反向应用补丁失败')
  }
}

/** 需要 stdin 的 git 调用（`git apply` 这类从标准输入读 patch 的命令）。 */
function runGitWithStdin(cwd, args, input) {
  const { spawn } = require('node:child_process')
  const { gitExecutable, gitEnv } = require('./common.cjs')
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const child = spawn(gitExecutable(), args, {
      cwd,
      env: gitEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      resolve({ stdout: '', stderr: String(error?.message || error), exitCode: -1 })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      resolve({ stdout, stderr, exitCode: typeof code === 'number' ? code : -1 })
    })
    try {
      child.stdin.end(input)
    } catch {
      // ignore
    }
  })
}

async function isTracked(rootPath, filePath) {
  const path = normalizeRelPath(filePath)
  if (!path) return false
  const result = await runGit(rootPath, ['ls-files', '--error-unmatch', '--', path])
  return result.exitCode === 0
}

async function removeWorkspaceFile(rootPath, filePath) {
  const path = normalizeRelPath(filePath)
  if (!path) return
  const absolute = join(rootPath, path)
  await fs.promises.rm(absolute, { force: true, recursive: true }).catch(() => undefined)
}

async function discardAllWorkspaceChanges(rootPath) {
  const headCheck = await runGit(rootPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (headCheck.exitCode === 0) {
    await gitOrThrow(rootPath, ['reset', '--hard', 'HEAD'])
  } else {
    await gitOrThrow(rootPath, ['rm', '--cached', '-r', '--ignore-unmatch', '.'])
  }
  // 未跟踪文件 / 目录也一并清掉（与 mac 侧 `git clean -fd` 同语义）。
  await gitOrThrow(rootPath, ['clean', '-fd'])
}

// ===== stash =====

async function listStashes(rootPath) {
  const output = await gitText(rootPath, ['stash', 'list', '--format=%gd%x1f%H%x1f%s'])
  return String(output || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      const [ref = '', hash = '', message = ''] = line.split('\x1f')
      return { index, hash, message, ref }
    })
}

async function stashListPorcelain(rootPath) {
  return await gitText(rootPath, ['stash', 'list'])
}

function stashIndex(stashRef) {
  const text = String(stashRef || '').trim()
  const match = text.match(/\{(\d+)\}/)
  if (match) return Number.parseInt(match[1], 10) || 0
  const numeric = Number.parseInt(text.replace(/[^\d]/g, ''), 10)
  return Number.isInteger(numeric) ? numeric : 0
}

async function stashSubject(rootPath, stashRef) {
  const subject = await gitText(rootPath, ['log', '-1', '--format=%s', String(stashRef)])
  return subject.trim()
}

async function stashPatch(rootPath, stashRef) {
  return await gitText(rootPath, ['stash', 'show', '-p', '--include-untracked', String(stashRef)])
}

async function createStash(rootPath, message, filePaths) {
  const args = ['stash', 'push', '--include-untracked']
  const text = String(message || '').trim()
  if (text) args.push('-m', text)
  const list = Array.isArray(filePaths) ? filePaths.map((item) => normalizeRelPath(item)).filter(Boolean) : []
  if (list.length) args.push('--', ...list)

  await gitOrThrow(rootPath, args)
  const created = await gitText(rootPath, ['stash', 'list', '--format=%gd', '-1'])
  return created.trim()
}

async function applyStash(rootPath, stashRef, dropAfterApply) {
  const ref = String(stashRef || '').trim()
  if (!ref) throw new Error('stash 引用不能为空')
  if (dropAfterApply) {
    await gitOrThrow(rootPath, ['stash', 'pop', ref])
    return
  }
  await gitOrThrow(rootPath, ['stash', 'apply', ref])
}

async function dropStash(rootPath, stashRef) {
  await gitOrThrow(rootPath, ['stash', 'drop', String(stashRef)])
}

// ===== worktree =====

async function worktreePathForBranch(rootPath, branch) {
  const name = String(branch || '').trim()
  if (!name) return ''
  const output = await gitText(rootPath, ['worktree', 'list', '--porcelain'])
  const blocks = String(output || '').split('\n\n')
  for (const block of blocks) {
    const lines = block.split('\n')
    const pathLine = lines.find((line) => line.startsWith('worktree '))
    const branchLine = lines.find((line) => line.startsWith('branch '))
    if (!pathLine || !branchLine) continue
    const branchName = branchLine.slice('branch '.length).trim().replace(/^refs\/heads\//, '')
    if (branchName === name) return pathLine.slice('worktree '.length).trim()
  }
  return ''
}

async function addWorktree(rootPath, branch, targetPath) {
  const name = String(branch || '').trim()
  const target = String(targetPath || '').trim()
  if (!name || !target) throw new Error('分支名与目标路径不能为空')
  const exists = await branchExists(rootPath, name)
  if (exists) {
    await gitOrThrow(rootPath, ['worktree', 'add', target, name])
  } else {
    await gitOrThrow(rootPath, ['worktree', 'add', '-b', name, target])
  }
}

async function removeWorktree(rootPath, targetPath, force = false) {
  const target = String(targetPath || '').trim()
  if (!target) throw new Error('目标路径不能为空')
  const args = ['worktree', 'remove', target]
  if (force) args.push('--force')
  await gitOrThrow(rootPath, args)
}

// ===== 克隆 / 初始化 / 删除 git 配置 =====

async function cloneRepository(remoteUrl, targetPath) {
  const url = String(remoteUrl || '').trim()
  const target = String(targetPath || '').trim()
  if (!url || !target) throw new Error('仓库地址与目标路径不能为空')

  // `--progress` 让 stderr 有进度输出；`GIT_TERMINAL_PROMPT=0` 让缺凭据时立即失败。
  await gitOrThrow(process.cwd(), ['clone', '--progress', url, target])
  const branch = (await gitText(target, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  return { path: target, branch }
}

async function initRepositoryWithRemote(rootPath, remoteUrl) {
  const target = String(rootPath || '').trim()
  const url = String(remoteUrl || '').trim()
  if (!target) throw new Error('项目路径不能为空')

  const alreadyRepo = await isGitRepository(target)
  if (!alreadyRepo) {
    await gitOrThrow(target, ['init'])
    await gitOrThrow(target, ['config', 'core.autocrlf', 'true'])
  }

  if (url) {
    const currentRemote = await getRemoteUrl(target, 'origin')
    if (currentRemote) {
      await gitOrThrow(target, ['remote', 'set-url', 'origin', url])
    } else {
      await gitOrThrow(target, ['remote', 'add', 'origin', url])
    }
  }

  const branchName = (await gitText(target, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  return {
    path: target,
    branch: branchName && branchName !== 'HEAD' ? branchName : '',
    initialized: !alreadyRepo,
    remoteUrl: url,
  }
}

/**
 * 删除项目目录里的 git 配置（只动 .git，不碰工作区文件）。
 *
 * 与 mac 侧同语义：
 *  - `.git` 是目录 → 整目录删；
 *  - `.git` 是指针文件（worktree / submodule）→ 只删指针，不动真实 gitdir。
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
    fs.rmSync(gitPath, { recursive: true, force: true })
  } else {
    fs.rmSync(gitPath, { force: true })
  }
  return { path: target, gitPath, removed: true }
}

// ===== 需要单独引入仓库层函数（避免循环依赖，放在文件末尾） =====
const { isGitRepository } = require('./repository.cjs')

module.exports = {
  addPaths,
  addAll,
  resetIndex,
  hasStagedChanges,
  currentCommitter,
  createCommit,
  shortHead,
  readMergeMessage,
  branchExists,
  remoteBranchExists,
  switchBranch,
  renameBranch,
  detachHead,
  deleteBranch,
  deleteRemoteBranch,
  setUpstream,
  getUpstream,
  getUpstreamDivergence,
  getAllBranchUpstreams,
  aheadCount,
  getRemoteUrl,
  fetchRemote,
  pushRefspecs,
  pullRemoteBranch,
  mergeBranch,
  restoreWorkspaceFile,
  reverseApplyWorkspacePatch,
  isTracked,
  removeWorkspaceFile,
  discardAllWorkspaceChanges,
  listStashes,
  stashListPorcelain,
  stashIndex,
  stashSubject,
  stashPatch,
  createStash,
  applyStash,
  dropStash,
  worktreePathForBranch,
  addWorktree,
  removeWorktree,
  cloneRepository,
  initRepositoryWithRemote,
  removeGitMetadata,
  runGitWithStdin,
}

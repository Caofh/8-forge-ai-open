/**
 * 提交历史 / diff / 文件内容（Windows 版 git CLI 实现）。
 *
 * 这里的关键约束是**与 mac 侧 nodegit 版返回结构逐字段一致**：
 * 上层（`nodegit-engine.ts` → `service.ts` → 渲染层）完全按 `GitTreeCommit`、
 * `GitTreeFileChange` 这些结构取值，差一个字段就会渲染成空白或 `undefined`。
 */

const fs = require('node:fs')
const { isAbsolute, join } = require('node:path')

const { gitText, runGit, gitOrThrow, toSlashPath, normalizeRelPath } = require('./common.cjs')

/**
 * 仓库识别（延迟 require repository.cjs）。
 *
 * 不能在文件顶部 `require('./repository.cjs')`：repository.cjs 只在末尾引用本文件导出的
 * 东西，而这里若在顶部互相 require 会形成循环；放在函数里调用即可避免。
 */
async function isGitRepo(rootPath) {
  const { isGitRepository } = require('./repository.cjs')
  return await isGitRepository(rootPath)
}

/**
 * repository.cjs 的延迟包装。
 *
 * 原因同上：history.cjs 与 repository.cjs 互相引用，顶部 require 会拿到未完成的
 * module.exports（部分函数 undefined）。用 getter 形式在运行时取，最稳。
 */
const repository = {
  get gitStatusPorcelain() { return require('./repository.cjs').gitStatusPorcelain },
  get statusEntries() { return require('./repository.cjs').statusEntries },
}

/** mac 侧 `shortHash()` 的等价实现（7 位，与 git 默认缩写一致）。 */
function shortHash(hash) {
  return String(hash || '').trim().slice(0, 7)
}

/**
 * 提交日期格式。
 *
 * mac 侧 `commitAuthorDate()` 输出的是**作者本地时间** `YYYY-MM-DD HH:MM`（用 author 的
 * 时区偏移换算），而不是 UTC。这里用 `--date=format-local:` 让 git 按同样规则格式化，
 * 保证 UI 上显示的时间与 mac 端一致。
 */
const COMMIT_DATE_FORMAT = '--date=format-local:%Y-%m-%d %H:%M'

/** `git log` 一条记录的字段分隔符（\x1f 与 mac 侧 `parseGitLogCommitLine` 保持一致）。 */
const FIELD_SEP = '\x1f'

const LOG_FORMAT = `%H${FIELD_SEP}%h${FIELD_SEP}%an${FIELD_SEP}%cd${FIELD_SEP}%s${FIELD_SEP}%P`

/**
 * 按 commit hash 收集它出现在哪些 ref 上。
 *
 * mac 侧用 libgit2 遍历所有引用；这里用 `git for-each-ref --contains` 一次性拿到，
 * 比逐个 commit 调 `name-rev` 快得多。
 */
async function refsByCommit(rootPath, limit = 300) {
  const map = new Map()
  const output = await gitText(rootPath, [
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/heads',
    'refs/remotes',
    'refs/tags',
  ])
  const names = String(output || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((name) => name && !name.endsWith('/HEAD'))

  // 只看最近 limit 个 commit，避免在超大仓库里对每个 ref 都跑一次全历史遍历。
  const recent = await gitText(rootPath, [
    'log',
    '--all',
    '--format=%H',
    `--max-count=${limit}`,
  ])
  const recentSet = new Set(String(recent || '').split('\n').map((line) => line.trim()).filter(Boolean))
  if (!recentSet.size) return map

  for (const name of names) {
    const contains = await gitText(rootPath, ['rev-list', `--max-count=${limit}`, name])
    for (const hash of String(contains || '').split('\n')) {
      const value = hash.trim()
      if (!value || !recentSet.has(value)) continue
      const list = map.get(value)
      const short = name.replace(/^remotes\//, '')
      if (list) {
        if (!list.includes(short)) list.push(short)
      } else {
        map.set(value, [short])
      }
    }
  }
  return map
}

/** 解析一行 `git log --format=<LOG_FORMAT>`。 */
function parseLogLine(line, refs) {
  const [hash = '', short = '', author = '', date = '', subject = '', parentsText = ''] =
    String(line || '').split(FIELD_SEP)
  if (!hash) return null
  return {
    hash,
    shortHash: short || shortHash(hash),
    subject,
    author,
    // git 的 format-local 输出已经是我们想要的形态（`YYYY-MM-DD HH:MM`）。
    date,
    parents: parentsText ? parentsText.split(' ').filter(Boolean) : [],
    refs,
    graph: '*',
    graphLines: ['*'],
  }
}

/**
 * 取最近 N 条提交（与 mac 侧 `getOrderedCommits` 的排序一致：时间倒序）。
 *
 * `skipCount` 用 `--skip` 而不是自己切片：大仓库里 `--skip` 由 git 在本地遍历时跳过，
 * 不必把前面所有提交都序列化出来。
 */
async function getCommitLog(rootPath, maxCount, skipCount = 0) {
  const safeMax = Math.max(1, Math.floor(Number(maxCount) || 1))
  const safeSkip = Math.max(0, Math.floor(Number(skipCount) || 0))
  const refs = await refsByCommit(rootPath)
  const output = await gitText(rootPath, [
    'log',
    '--date-order',
    `--max-count=${safeMax}`,
    `--skip=${safeSkip}`,
    COMMIT_DATE_FORMAT,
    `--format=${LOG_FORMAT}`,
  ])
  return String(output || '')
    .split('\n')
    .map((line) => parseLogLine(line, refs.get(line.split(FIELD_SEP)[0]) ?? []))
    .filter(Boolean)
}

/** 取完整 hash 列表（用于"在历史里定位下标"这类需要全量索引的场景）。 */
async function getAllCommitHashes(rootPath, maxCount = 100000) {
  const output = await gitText(rootPath, [
    'log',
    '--date-order',
    `--max-count=${maxCount}`,
    '--format=%H',
  ])
  return String(output || '').split('\n').map((line) => line.trim()).filter(Boolean)
}

async function commitsByHash(rootPath, hashes) {
  if (!hashes.length) return new Map()
  const refs = await refsByCommit(rootPath)
  // `--no-walk` 保证按给定顺序输出，不带祖先。
  const output = await gitText(rootPath, [
    'log',
    '--no-walk',
    COMMIT_DATE_FORMAT,
    `--format=${LOG_FORMAT}`,
    ...hashes,
  ])
  const map = new Map()
  for (const line of String(output || '').split('\n')) {
    const commit = parseLogLine(line, refs.get(line.split(FIELD_SEP)[0]) ?? [])
    if (commit) map.set(commit.hash, commit)
  }
  return map
}

/**
 * `getCommitLogRange`：按下标分页。
 *
 * 需要知道「是否还有更多」，因此多取一条再截断 —— 与 mac 侧 `commits.length > start+count`
 * 的判断等价。
 */
async function getCommitLogRange(rootPath, startIndex, count) {
  const safeStart = Math.max(0, Math.floor(Number(startIndex) || 0))
  const safeCount = Math.max(1, Math.floor(Number(count) || 1))
  const commits = await getCommitLog(rootPath, safeCount + 1, safeStart)
  const windowCommits = commits.slice(0, safeCount)
  return {
    commits: windowCommits,
    hasMore: commits.length > safeCount,
    hasMoreBefore: safeStart > 0,
    windowStartIndex: safeStart,
    windowEndIndex: safeStart + windowCommits.length,
  }
}

/**
 * `getCommitLogAroundRef`：定位某条提交并取它上下文。
 *
 * mac 侧是「整段历史里找下标」，逻辑上等价于：先求该 ref 在历史中的位置，
 * 再取 `[index - before, index + after]`。这里用 `git rev-list --count` 求位置，
 * 避免把整段历史都拉进内存。
 */
async function getCommitLogAroundRef(rootPath, refName, beforeCount, afterCount) {
  const empty = {
    commits: [],
    selectedCommit: null,
    hasMore: false,
    hasMoreBefore: false,
    windowStartIndex: 0,
    windowEndIndex: 0,
  }

  const ref = String(refName || '').trim()
  if (!ref) return empty

  // 解析目标提交：支持分支名、完整 hash、以及缩写 hash（`rev-parse` 都能处理）。
  const resolved = await runGit(rootPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  if (resolved.exitCode !== 0) return empty
  const targetHash = resolved.stdout.trim()
  if (!targetHash) return empty

  // 目标提交在「当前 HEAD 历史」里的下标（0 = 最新）。
  const indexText = await gitText(rootPath, ['rev-list', '--count', `HEAD`])
  const total = Number.parseInt(indexText.trim(), 10) || 0
  if (!total) return empty

  // 目标是否在当前分支历史里？不在就返回空（与 mac 侧「找不到下标」一致）。
  const contains = await runGit(rootPath, ['merge-base', '--is-ancestor', targetHash, 'HEAD'])
  if (contains.exitCode !== 0) return empty

  const before = Math.max(0, Math.floor(Number(beforeCount) || 0))
  const after = Math.max(0, Math.floor(Number(afterCount) || 0))

  // 目标提交在 HEAD 历史里的位置 = 从目标到 HEAD 的提交数 - 1
  const aheadText = await gitText(rootPath, ['rev-list', '--count', `${targetHash}..HEAD`])
  const targetIndex = Number.parseInt(aheadText.trim(), 10) || 0

  const startIndex = Math.max(0, targetIndex - before)
  const takeCount = (targetIndex - startIndex) + after + 2
  const commits = await getCommitLog(rootPath, takeCount, startIndex)
  const selected = commits.find((commit) => commit.hash === targetHash) ?? null

  return {
    commits,
    selectedCommit: selected,
    hasMore: startIndex + commits.length < total,
    hasMoreBefore: startIndex > 0,
    windowStartIndex: startIndex,
    windowEndIndex: startIndex + commits.length,
  }
}

/**
 * `getCommitLogBetween`：两点之间（含两端点外的 buffer）。
 *
 * 与 mac 侧一致：拿到两端点在历史里的下标，取 `[min-buffer, max+buffer]`，
 * `selectedCommit` 取**较新**的那一端。
 */
async function getCommitLogBetween(rootPath, fromRef, toRef, bufferCount) {
  const empty = {
    fromResolvedHash: '',
    toResolvedHash: '',
    commits: [],
    selectedCommit: null,
    hasMore: false,
    hasMoreBefore: false,
    windowStartIndex: 0,
    windowEndIndex: 0,
  }

  const resolveRef = async (value) => {
    const ref = String(value || '').trim()
    if (!ref) return ''
    const result = await runGit(rootPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    return result.exitCode === 0 ? result.stdout.trim() : ''
  }

  const fromHash = await resolveRef(fromRef)
  const toHash = await resolveRef(toRef)
  if (!fromHash || !toHash) return { ...empty, fromResolvedHash: fromHash, toResolvedHash: toHash }

  const totalText = await gitText(rootPath, ['rev-list', '--count', 'HEAD'])
  const total = Number.parseInt(totalText.trim(), 10) || 0
  if (!total) return { ...empty, fromResolvedHash: fromHash, toResolvedHash: toHash }

  const indexOf = async (hash) => {
    const result = await runGit(rootPath, ['merge-base', '--is-ancestor', hash, 'HEAD'])
    if (result.exitCode !== 0) return -1
    const aheadText = await gitText(rootPath, ['rev-list', '--count', `${hash}..HEAD`])
    const parsed = Number.parseInt(aheadText.trim(), 10)
    return Number.isInteger(parsed) ? parsed : -1
  }

  const fromIndex = await indexOf(fromHash)
  const toIndex = await indexOf(toHash)
  if (fromIndex < 0 || toIndex < 0) {
    return { ...empty, fromResolvedHash: fromHash, toResolvedHash: toHash }
  }

  const buffer = Math.max(0, Math.floor(Number(bufferCount) || 0))
  const lowerIndex = Math.min(fromIndex, toIndex)
  const upperIndex = Math.max(fromIndex, toIndex)
  const startIndex = Math.max(0, lowerIndex - buffer)
  const takeCount = (upperIndex + 1 + buffer) - startIndex
  const commits = await getCommitLog(rootPath, takeCount, startIndex)

  // 历史倒序（index 越小越新）→ 选中较新的端点。
  const newerHash = lowerIndex === fromIndex ? fromHash : toHash
  const selected = commits.find((commit) => commit.hash === newerHash) ?? null

  return {
    fromResolvedHash: fromHash,
    toResolvedHash: toHash,
    commits,
    selectedCommit: selected,
    hasMore: startIndex + commits.length < total,
    hasMoreBefore: startIndex > 0,
    windowStartIndex: startIndex,
    windowEndIndex: startIndex + commits.length,
  }
}

/** 单条提交详情（`resolveCommit`）。 */
async function resolveCommit(rootPath, commitHash) {
  const hash = String(commitHash || '').trim()
  if (!hash) return null
  const map = await commitsByHash(rootPath, [hash])
  return map.get(hash) ?? null
}

/** 把任意 ref / 缩写 hash 解析成完整 hash（失败返回空串）。 */
async function resolveCommitHash(rootPath, commitHash) {
  const value = String(commitHash || '').trim()
  if (!value) return ''
  const result = await runGit(rootPath, ['rev-parse', '--verify', '--quiet', `${value}^{commit}`])
  return result.exitCode === 0 ? result.stdout.trim() : ''
}

/**
 * 解析 `--name-status -z` 输出。
 *
 * 格式：`<status>\0<path>\0` 或重命名时 `<R100>\0<old>\0<new>\0`。
 * 与 mac 侧 `parseNameStatusLine` 对齐：重命名取新路径，status 取首字符。
 */
function parseNameStatusZ(output) {
  const tokens = String(output || '').split('\0').filter((token) => token !== '')
  const files = []
  for (let index = 0; index < tokens.length; index += 1) {
    const status = tokens[index]
    if (!status || status.length > 4) continue
    const code = status[0]
    if (code === 'R' || code === 'C') {
      // 重命名/复制：旧路径 + 新路径
      const newPath = tokens[index + 2]
      index += 2
      if (newPath) {
        files.push({ filePath: normalizeRelPath(newPath), status: code, additions: 0, deletions: 0 })
      }
      continue
    }
    const filePath = tokens[index + 1]
    index += 1
    if (filePath) {
      files.push({ filePath: normalizeRelPath(filePath), status: code, additions: 0, deletions: 0 })
    }
  }
  return files
}

/**
 * 解析 `--numstat -z`，把每个文件的增删行数合并进 change 列表。
 *
 * 二进制文件在 numstat 里是 `-\t-\tpath`，这里保持 0（与 mac 侧的 `total_additions` 一致）。
 */
function mergeNumstat(changes, numstatOutput) {
  const tokens = String(numstatOutput || '').split('\0').filter((token) => token !== '')
  const stats = new Map()
  for (let index = 0; index < tokens.length; index += 1) {
    const item = tokens[index]
    // 形如 `12\t3\tpath`
    const tabIndex = item.indexOf('\t')
    if (tabIndex < 0) {
      // 重命名场景：`0\t0\t` + 空 + 旧路径 + 新路径（-z 下会拆成多段），跳过即可。
      continue
    }
    const parts = item.split('\t')
    if (parts.length < 3) continue
    const additions = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0
    const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0
    const filePath = normalizeRelPath(parts.slice(2).join('\t'))
    if (filePath) stats.set(filePath, { additions, deletions })
  }

  return changes.map((change) => {
    const stat = stats.get(change.filePath)
    return stat ? { ...change, additions: stat.additions, deletions: stat.deletions } : change
  })
}

/**
 * 某个提交改了哪些文件（`getCommitFiles`）。
 *
 * 用 `diff-tree` 而不是 `show`：`show` 会顺带输出整个 patch，
 * 我们只要文件名与行数，用 `--numstat --name-status` 更省。
 */
async function getCommitFiles(rootPath, commitHash) {
  const hash = String(commitHash || '').trim()
  if (!hash) return []
  const resolved = await resolveCommitHash(rootPath, hash)
  if (!resolved) return []

  const parentCheck = await runGit(rootPath, ['rev-parse', '--verify', '--quiet', `${resolved}^`])
  const base = parentCheck.exitCode === 0 ? `${resolved}^` : null

  const nameStatusArgs = base
    ? ['diff', '--name-status', '-z', '-M', base, resolved]
    : ['diff-tree', '--root', '--no-commit-id', '--name-status', '-z', '-M', resolved]
  const numstatArgs = base
    ? ['diff', '--numstat', '-z', '-M', base, resolved]
    : ['diff-tree', '--root', '--no-commit-id', '--numstat', '-z', '-M', resolved]

  const [nameStatus, numstat] = await Promise.all([
    gitText(rootPath, nameStatusArgs),
    gitText(rootPath, numstatArgs),
  ])

  return mergeNumstat(parseNameStatusZ(nameStatus), numstat)
}

/** 批量取多个提交的文件变更（`getAllCommitFiles`）。 */
async function getAllCommitFiles(rootPath, commits) {
  const map = {}
  const list = Array.isArray(commits) ? commits : []
  for (const commit of list) {
    if (!commit) continue
    const hash = typeof commit === 'string' ? commit : commit.hash
    if (!hash) continue
    map[hash] = await getCommitFiles(rootPath, hash)
  }
  return map
}

/** 某个提交里某个文件的内容（`getCommitFileContent`）。 */
async function getCommitFileContent(rootPath, commitHash, filePath) {
  try {
    const hash = await resolveCommitHash(rootPath, commitHash)
    if (!hash) return ''
    const path = normalizeRelPath(filePath)
    if (!path) return ''
    return await gitText(rootPath, ['show', `${hash}:${path}`])
  } catch {
    return ''
  }
}

/** 某个提交里某个文件的 patch（`getCommitFilePatch`）。 */
async function getCommitFilePatch(rootPath, commitHash, filePath) {
  try {
    const hash = await resolveCommitHash(rootPath, commitHash)
    if (!hash) return ''
    const path = normalizeRelPath(filePath)
    if (!path) return ''
    const parentCheck = await runGit(rootPath, ['rev-parse', '--verify', '--quiet', `${hash}^`])
    if (parentCheck.exitCode === 0) {
      return await gitText(rootPath, ['diff', `${hash}^`, hash, '--', path])
    }
    return await gitText(rootPath, ['diff-tree', '--root', '--no-commit-id', '-p', hash, '--', path])
  } catch {
    return ''
  }
}

/**
 * HEAD 里某个文件的内容（`getHeadFileContent`）。
 *
 * 返回结构与 mac 版一致：`{ ok, exists, content }`。
 * `exists=false` 是「HEAD 里没有这个文件」（新增文件），不是错误。
 */
async function getHeadFileContent(rootPath, filePath) {
  const path = normalizeRelPath(filePath)
  const exists = await isGitRepo(rootPath)
  if (!exists) return { ok: false, exists: false, content: '' }
  if (!path) return { ok: true, exists: false, content: '' }

  const headCheck = await runGit(rootPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (headCheck.exitCode !== 0) return { ok: true, exists: false, content: '' }

  const result = await runGit(rootPath, ['show', `HEAD:${path}`])
  if (result.exitCode !== 0) return { ok: true, exists: false, content: '' }
  return { ok: true, exists: true, content: result.stdout }
}

/** 工作区某文件的 patch（`getWorkspaceFilePatch`）。 */
async function getWorkspaceFilePatch(rootPath, filePath, isUntracked = false) {
  const path = normalizeRelPath(filePath)
  if (!path) return ''
  if (isUntracked) {
    // 未跟踪文件：用 `--no-index` 与 /dev/null 比对（Windows 上用 NUL 等价物由 git 自己处理）。
    const result = await runGit(rootPath, ['diff', '--no-index', '--', '/dev/null', path])
    return result.stdout || ''
  }
  // 已跟踪：同时看「暂存区 vs HEAD」与「工作区 vs 暂存区」，拼起来才是完整的"当前改动"。
  const staged = await gitText(rootPath, ['diff', '--cached', '--', path])
  const unstaged = await gitText(rootPath, ['diff', '--', path])
  return `${staged}${unstaged}`
}

/** 文件是否二进制（与 mac 侧同判据：前 8KB 里出现 0 字节）。 */
async function isBinaryWorkspaceFile(rootPath, filePath) {
  const absolutePath = isAbsolute(filePath) ? filePath : join(rootPath, filePath)
  let handle = null
  try {
    handle = await fs.promises.open(absolutePath, 'r')
    const buffer = Buffer.alloc(8000)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (!bytesRead) return false
    return buffer.subarray(0, bytesRead).includes(0)
  } catch {
    return false
  } finally {
    if (handle) await handle.close().catch(() => undefined)
  }
}

/**
 * 工作区概览（`buildGitWorkspaceSummary`）。
 *
 * 这是喂给 AI 的上下文文本，结构与 mac 侧完全一致：
 * `status` + 四段 `--- title ---` 分节，AI 侧有解析约定。
 */
async function buildGitWorkspaceSummary(rootPath) {
  const status = (await repository.gitStatusPorcelain(rootPath)).stdout

  const stagedStat = await gitText(rootPath, ['diff', '--cached', '--stat'])
  const stagedPatch = await gitText(rootPath, ['diff', '--cached'])
  const unstagedStat = await gitText(rootPath, ['diff', '--stat'])
  const unstagedPatch = await gitText(rootPath, ['diff'])

  const untracked = (await repository.statusEntries(rootPath))
    .filter((entry) => entry.code === '??')
    .map((entry) => entry.filePath)
    .join('\n')

  const section = (title, body) => `\n--- ${title} ---\n${body}`
  return [
    status,
    section('staged diff stat', stagedStat),
    section('staged diff', stagedPatch),
    section('unstaged diff stat', unstagedStat),
    section('unstaged diff', unstagedPatch),
    section('untracked files', untracked ? `${untracked}\n` : ''),
  ].join('')
}

module.exports = {
  shortHash,
  refsByCommit,
  parseLogLine,
  getCommitLog,
  getAllCommitHashes,
  commitsByHash,
  getCommitLogRange,
  getCommitLogAroundRef,
  getCommitLogBetween,
  resolveCommit,
  resolveCommitHash,
  parseNameStatusZ,
  mergeNumstat,
  getCommitFiles,
  getAllCommitFiles,
  getCommitFileContent,
  getCommitFilePatch,
  getHeadFileContent,
  getWorkspaceFilePatch,
  isBinaryWorkspaceFile,
  buildGitWorkspaceSummary,
  toSlashPath,
}

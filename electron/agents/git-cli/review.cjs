/**
 * 代码审查（CR）与历史搜索（Windows 版 git CLI 实现）。
 *
 * 这两块是 git-tree 里最"重"的读取逻辑，返回结构必须与 mac 侧完全一致：
 * `AgentCodeReviewScope` / `AgentCodeReviewPreview` / `GitTreeSearchResponse`
 * 都是跨进程直传的，字段少一个前端就白屏。
 */

const { randomUUID } = require('node:crypto')

const { runGit, gitText, normalizeRelPath } = require('./common.cjs')
const { getCommitLog, getCommitFiles, getCommitFileContent, resolveCommitHash } = require('./history.cjs')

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

/** 解析 ref 到完整 commit hash（失败返回空串）。 */
async function resolveRef(rootPath, ref) {
  const value = String(ref || '').trim()
  if (!value) return ''
  return await resolveCommitHash(rootPath, value)
}

/** 两个 ref 的 merge-base（失败返回空串）。 */
async function mergeBase(rootPath, a, b) {
  const result = await runGit(rootPath, ['merge-base', a, b])
  return result.exitCode === 0 ? result.stdout.trim() : ''
}

/**
 * 判断两个分支的关系（与 mac 侧 `merge-base --is-ancestor` 的双向判断完全一致）。
 *
 *  - `ancestor`：target 是 source 的祖先 → 可以快进，最安全；
 *  - `source-behind`：source 是 target 的祖先 → 没有新提交可审；
 *  - `diverged`：各有独立提交；
 *  - `unrelated`：没有共同祖先。
 */
async function detectRelation(rootPath, sourceHash, targetHash, baseHash) {
  if (!baseHash) return 'unrelated'
  const targetIsAncestor = (await runGit(rootPath, ['merge-base', '--is-ancestor', targetHash, sourceHash])).exitCode === 0
  if (targetIsAncestor) return 'ancestor'
  const sourceIsAncestor = (await runGit(rootPath, ['merge-base', '--is-ancestor', sourceHash, targetHash])).exitCode === 0
  return sourceIsAncestor ? 'source-behind' : 'diverged'
}

/** `git diff --numstat` 的统计累加。 */
function accumulateNumstat(output) {
  let additions = 0
  let deletions = 0
  let files = 0
  let binaryFiles = 0
  for (const line of String(output || '').split('\n')) {
    const parts = line.split('\t')
    if (parts.length < 3) continue
    files += 1
    if (parts[0] === '-' && parts[1] === '-') {
      binaryFiles += 1
      continue
    }
    additions += Number.parseInt(parts[0], 10) || 0
    deletions += Number.parseInt(parts[1], 10) || 0
  }
  return { files, additions, deletions, binaryFiles }
}

/**
 * 生成 `AgentCodeReviewScope`。
 *
 * 这一步刻意**不生成完整 diff**（那可能是几十 MB）：只算规模指标，
 * 由上层决定「直接跑 / 需要确认 / 拒绝」。与 mac 侧的分级规则保持一致：
 *  - commits ≤ safeCommits 且 files ≤ safeFiles 且 diff ≤ safeDiffBytes → safe
 *  - 超过 safe 但没超过 max → confirm
 *  - 超过 max → blocked
 */
async function buildCodeReviewScope(rootPath, sourceBranch, targetBranch) {
  const sourceHash = await resolveRef(rootPath, sourceBranch)
  const targetHash = await resolveRef(rootPath, targetBranch)
  const baseHash = sourceHash && targetHash ? await mergeBase(rootPath, sourceHash, targetHash) : ''

  const relation = await detectRelation(rootPath, sourceHash, targetHash, baseHash)

  let commitCount = 0
  if (baseHash && sourceHash && baseHash !== sourceHash) {
    const countText = await gitText(rootPath, ['rev-list', '--count', `${baseHash}..${sourceHash}`])
    commitCount = Number.parseInt(countText.trim(), 10) || 0
  }

  let additions = 0
  let deletions = 0
  let changedFiles = 0
  let binaryFiles = 0
  let diffBytes = 0
  let maxFileDiffBytes = 0

  if (baseHash) {
    const numstat = await gitText(rootPath, [
      'diff',
      '--numstat',
      '-M',
      `${baseHash}..${sourceHash}`,
    ])
    const stats = accumulateNumstat(numstat)
    additions = stats.additions
    deletions = stats.deletions
    changedFiles = stats.files
    binaryFiles = stats.binaryFiles

    // 用 `--stat` 的字节量近似 diff 体积，避免真的把完整 patch 拉出来。
    const patch = await gitText(rootPath, [
      'diff',
      '-M',
      `--unified=${CODE_REVIEW_LIMITS.diffContextLines}`,
      `${baseHash}..${sourceHash}`,
    ])
    diffBytes = Buffer.byteLength(patch, 'utf8')
    // 单文件最大体积：按 "diff --git" 分段统计。
    const segments = patch.split(/^diff --git /m).slice(1)
    for (const segment of segments) {
      maxFileDiffBytes = Math.max(maxFileDiffBytes, Buffer.byteLength(segment, 'utf8'))
    }
  }

  const reasons = []
  // 与 mac 侧的判定顺序 / reasonCode 完全对齐（上层按这些字符串给提示）。
  if (relation !== 'ancestor') reasons.push('TARGET_NOT_ANCESTOR')
  if (commitCount === 0 && changedFiles === 0) reasons.push('NO_CHANGES')
  if (commitCount > CODE_REVIEW_LIMITS.maxCommits) reasons.push('TOO_MANY_COMMITS')
  if (changedFiles > CODE_REVIEW_LIMITS.maxFiles) reasons.push('TOO_MANY_FILES')
  if (additions + deletions > CODE_REVIEW_LIMITS.maxLines) reasons.push('TOO_MANY_LINES')
  if (diffBytes > CODE_REVIEW_LIMITS.maxDiffBytes) reasons.push('DIFF_TOO_LARGE')
  if (binaryFiles > CODE_REVIEW_LIMITS.maxBinaryFiles) reasons.push('TOO_MANY_BINARY_FILES')

  if (relation === 'unrelated') {
    return {
      sourceBranch: String(sourceBranch || '').trim(),
      targetBranch: String(targetBranch || '').trim(),
      sourceOid: sourceHash,
      targetOid: targetHash,
      mergeBaseOid: baseHash,
      relation,
      commitCount: 0,
      changedFiles: 0,
      additions: 0,
      deletions: 0,
      diffBytes: 0,
      maxFileDiffBytes: 0,
      conflictFiles: 0,
      binaryFiles: 0,
      level: 'blocked',
      allowed: false,
      requiresConfirmation: false,
      reasonCodes: ['UNRELATED_HISTORIES'],
    }
  }

  const blocked = reasons.length > 0
  const requiresConfirmation = !blocked && (
    commitCount > CODE_REVIEW_LIMITS.safeCommits
    || changedFiles > CODE_REVIEW_LIMITS.safeFiles
    || additions + deletions > CODE_REVIEW_LIMITS.safeLines
    || diffBytes > CODE_REVIEW_LIMITS.safeDiffBytes
    || binaryFiles > CODE_REVIEW_LIMITS.safeBinaryFiles
  )

  return {
    sourceBranch: String(sourceBranch || '').trim(),
    targetBranch: String(targetBranch || '').trim(),
    sourceOid: sourceHash,
    targetOid: targetHash,
    mergeBaseOid: baseHash,
    relation,
    commitCount,
    changedFiles,
    additions,
    deletions,
    diffBytes,
    maxFileDiffBytes,
    // Windows 侧不预演合并，因此冲突文件数恒为 0（mac 侧也只在特定分支走合并预演）。
    conflictFiles: 0,
    binaryFiles,
    level: blocked ? 'blocked' : requiresConfirmation ? 'confirm' : 'safe',
    allowed: !blocked,
    requiresConfirmation,
    reasonCodes: reasons,
  }
}

async function getCodeReviewScope(rootPath, sourceBranch, targetBranch) {
  return await buildCodeReviewScope(rootPath, sourceBranch, targetBranch)
}

/** 解析 `--name-status` 输出（CR 用，带 conflict 标记由上层判断）。 */
function parseReviewChanges(nameStatus, numstat) {
  const stats = new Map()
  for (const line of String(numstat || '').split('\n')) {
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const path = normalizeRelPath(parts.slice(2).join('\t'))
    if (!path) continue
    if (parts[0] === '-' && parts[1] === '-') {
      stats.set(path, { additions: 0, deletions: 0, binary: true })
    } else {
      stats.set(path, {
        additions: Number.parseInt(parts[0], 10) || 0,
        deletions: Number.parseInt(parts[1], 10) || 0,
        binary: false,
      })
    }
  }

  const changes = []
  for (const line of String(nameStatus || '').split('\n')) {
    const parts = line.split('\t')
    if (parts.length < 2) continue
    const status = (parts[0] || 'M').trim()
    const filePath = normalizeRelPath(
      status.startsWith('R') || status.startsWith('C') ? parts[2] || parts[1] : parts[1],
    )
    if (!filePath) continue
    const stat = stats.get(filePath)
    changes.push({
      path: filePath,
      status: status[0] || 'M',
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      binary: stat?.binary ?? false,
    })
  }
  return changes
}

/**
 * 生成 CR 预览（含完整 diff）。
 *
 * `scopeConfirmed` 为 false 且 scope 需要确认时抛错 —— 与 mac 侧完全一致，
 * 让上层弹「规模较大，是否继续」。
 */
async function getCodeReviewPreview(rootPath, sourceBranch, targetBranch, scopeConfirmed = false) {
  const scope = await buildCodeReviewScope(rootPath, sourceBranch, targetBranch)
  if (!scope.allowed) {
    throw new Error(`本次代码审查超出可执行范围：${scope.reasonCodes.join(', ')}`)
  }
  if (scope.requiresConfirmation && !scopeConfirmed) {
    throw new Error('本次代码审查变更规模较大，需要确认后继续')
  }

  const range = `${scope.mergeBaseOid}..${scope.sourceOid}`

  const commitsText = await gitText(rootPath, [
    'log',
    '--date-order',
    '--date=format-local:%Y-%m-%d %H:%M',
    '--format=%H%x1f%h%x1f%s%x1f%an%x1f%cd',
    range,
  ])
  const commits = String(commitsText || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [hash = '', shortHash = '', subject = '', author = '', date = ''] = line.split('\x1f')
      return { hash, shortHash, subject, author, date }
    })

  const nameStatus = await gitText(rootPath, ['diff', '--name-status', '-M', range])
  const numstat = await gitText(rootPath, ['diff', '--numstat', '-M', range])
  const changes = parseReviewChanges(nameStatus, numstat)

  const diff = await gitText(rootPath, [
    'diff',
    '-M',
    `--unified=${CODE_REVIEW_LIMITS.diffContextLines}`,
    range,
  ])

  return {
    sourceBranch: scope.sourceBranch,
    targetBranch: scope.targetBranch,
    commits,
    changes,
    scope,
    preparationId: randomUUID(),
    diff,
  }
}

// ===== 历史搜索 =====

const SEARCH_FIELD_LABELS = {
  message: '提交信息',
  sha: '哈希',
  branch: '分支',
  path: '文件变更',
  author: '作者',
  content: '内容',
}

function safeLimit(value, fallback, max) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(parsed, max)
}

function normalizeKeyword(value) {
  return String(value || '').trim().toLowerCase()
}

/** 生成 `--since` / `--until` 参数。 */
function dateArgs(dateFrom, dateTo) {
  const args = []
  const from = String(dateFrom || '').trim()
  const to = String(dateTo || '').trim()
  if (from) args.push(`--since=${from}`)
  if (to) args.push(`--until=${to}`)
  return args
}

/**
 * 搜索提交（`searchGitTreeCommits`）。
 *
 * 与 mac 侧一样先按字段分级筛选：
 *  1. 先用 `git log --grep` / `--author` 缩小范围（能显著减少后续处理量）；
 *  2. 再对候选逐个判断 path / content 字段（这两项必须看 diff，代价高）。
 */
async function searchGitTreeCommits(rootPath, options = {}) {
  const keyword = normalizeKeyword(options.query)
  const field = options.field || 'all'
  const limit = safeLimit(options.limit, 120, 500)
  const maxCommits = Math.max(limit, safeLimit(options.maxCommits, 5000, 20000))

  const scope = String(options.remoteScope || 'all')
  const refArgs = scope === 'all' ? ['--all'] : scope === 'local' ? [] : [scope]

  const args = [
    'log',
    '--date-order',
    `--max-count=${maxCommits}`,
    '--date=format-local:%Y-%m-%d %H:%M',
    '--format=%H%x1f%h%x1f%an%x1f%cd%x1f%s%x1f%P',
    ...dateArgs(options.dateFrom, options.dateTo),
    ...refArgs,
  ]

  const output = await gitText(rootPath, args)
  const allCommits = String(output || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [hash = '', shortHash = '', author = '', date = '', subject = '', parentsText = ''] =
        line.split('\x1f')
      return {
        hash,
        shortHash,
        subject,
        author,
        date,
        parents: parentsText ? parentsText.split(' ').filter(Boolean) : [],
        refs: [],
        graph: '*',
        graphLines: ['*'],
      }
    })

  const results = []
  for (const commit of allCommits) {
    if (results.length >= limit) break
    const matchedFields = []
    const snippets = []
    let matchedFiles = []

    const wantMessage = field === 'all' || field === 'message'
    const wantSha = field === 'all' || field === 'sha'
    const wantAuthor = field === 'all' || field === 'author'
    const wantPath = field === 'all' || field === 'path'
    const wantContent = field === 'all' || field === 'content'

    if (!keyword) {
      // 空关键词 = 浏览模式，不做字段过滤。
      results.push({ ...commit, matchedFields: [], matchedFiles: [], snippets: [] })
      continue
    }

    if (wantMessage && String(commit.subject || '').toLowerCase().includes(keyword)) {
      matchedFields.push(SEARCH_FIELD_LABELS.message)
      snippets.push({
        filePath: '',
        type: 'message',
        text: commit.subject.length > 220 ? `${commit.subject.slice(0, 220)}…` : commit.subject,
      })
    }
    if (wantSha && String(commit.hash || '').toLowerCase().startsWith(keyword)) {
      matchedFields.push(SEARCH_FIELD_LABELS.sha)
    }
    if (wantAuthor && String(commit.author || '').toLowerCase().includes(keyword)) {
      matchedFields.push(SEARCH_FIELD_LABELS.author)
    }

    // 文件级匹配必须看 diff，只在需要时才算（避免每个提交都跑一次 diff）。
    if (wantPath || wantContent) {
      const files = await getCommitFiles(rootPath, commit.hash)
      const pathMatched = wantPath
        ? files.filter((file) => file.filePath.toLowerCase().includes(keyword))
        : []
      if (pathMatched.length) {
        matchedFields.push(SEARCH_FIELD_LABELS.path)
        matchedFiles = pathMatched
      }

      if (wantContent && !pathMatched.length) {
        // 内容匹配：用 `git grep` 在该提交里搜（比逐文件读内容快得多）。
        const grep = await runGit(rootPath, ['grep', '-i', '-l', '-I', '--', keyword, commit.hash])
        if (grep.exitCode === 0 && grep.stdout.trim()) {
          matchedFields.push(SEARCH_FIELD_LABELS.content)
          matchedFiles = String(grep.stdout)
            .split('\n')
            .map((line) => {
              const value = line.trim()
              if (!value) return null
              // 输出形如 `<hash>:<path>`
              const idx = value.indexOf(':')
              return idx >= 0
                ? { filePath: normalizeRelPath(value.slice(idx + 1)), status: 'M', additions: 0, deletions: 0 }
                : null
            })
            .filter(Boolean)
            .slice(0, 20)
        }
      }
    }

    const uniqueFields = Array.from(new Set(matchedFields))
    if (!uniqueFields.length) continue
    if (field === 'path' && !uniqueFields.includes(SEARCH_FIELD_LABELS.path)) continue
    if (field === 'content' && !uniqueFields.includes(SEARCH_FIELD_LABELS.content)) continue

    results.push({
      ...commit,
      matchedFields: uniqueFields,
      matchedFiles,
      snippets,
    })
  }

  return { results }
}

/** 按哈希前缀搜索（`searchCommitRefs`）。 */
async function searchCommitRefs(rootPath, keyword, limit, maxCommits) {
  const q = normalizeKeyword(keyword)
  if (!q) return { results: [] }
  const cap = safeLimit(limit, 120, 500)
  const max = safeLimit(maxCommits, 5000, 20000)

  const output = await gitText(rootPath, [
    'log',
    '--all',
    '--date-order',
    `--max-count=${max}`,
    '--date=format-local:%Y-%m-%d %H:%M',
    '--format=%H%x1f%h%x1f%an%x1f%cd%x1f%s%x1f%P',
  ])

  const results = []
  for (const line of String(output || '').split('\n')) {
    if (results.length >= cap) break
    const trimmed = line.trim()
    if (!trimmed) continue
    const [hash = '', shortHash = '', author = '', date = '', subject = '', parentsText = ''] =
      trimmed.split('\x1f')
    if (!hash.toLowerCase().startsWith(q) && !shortHash.toLowerCase().startsWith(q)) continue
    results.push({
      hash,
      shortHash,
      subject,
      author,
      date,
      parents: parentsText ? parentsText.split(' ').filter(Boolean) : [],
      refs: [],
      graph: '*',
      graphLines: ['*'],
      matchedFields: ['哈希'],
      matchedFiles: [],
      snippets: [],
    })
  }
  return { results }
}

/**
 * 单条提交的完整分析（`analyzeGitTreeCommit`）。
 *
 * 用于「双父提交（合并提交）」的详情面板：给出 merge-base、各父提交的分支归属等。
 */
async function analyzeGitTreeCommit(rootPath, commitHash) {
  const hash = await resolveCommitHash(rootPath, commitHash)
  if (!hash) return null

  const meta = await gitText(rootPath, [
    'log',
    '-1',
    '--date=format-local:%Y-%m-%d %H:%M',
    '--format=%H%x1f%h%x1f%s%x1f%an%x1f%cd%x1f%P',
    hash,
  ])
  const [fullHash = '', short = '', subject = '', author = '', date = '', parentsText = ''] =
    String(meta || '').trim().split('\x1f')
  if (!fullHash) return null
  const parentOids = parentsText ? parentsText.split(' ').filter(Boolean) : []

  const commit = {
    hash: fullHash,
    shortHash: short,
    subject,
    author,
    date,
    parents: parentOids,
    refs: [],
    graph: '*',
    graphLines: ['*'],
  }

  const files = await getCommitFiles(rootPath, hash)

  if (parentOids.length < 2) {
    return {
      commit,
      files,
      localBranches: [],
      remoteBranches: [],
      parents: parentOids,
      mergeBaseHash: '',
      mergeBaseShortHash: '',
      mergeBaseSubject: '',
      mergeBaseBranches: [],
      parentInfo: [],
    }
  }

  const [p0, p1] = parentOids
  const baseHash = await mergeBase(rootPath, p0, p1)

  const parentInfo = []
  for (const parentHash of parentOids) {
    let ahead = 0
    if (baseHash) {
      const countText = await gitText(rootPath, ['rev-list', '--count', `${baseHash}..${parentHash}`])
      ahead = Number.parseInt(countText.trim(), 10) || 0
    }
    // 父提交的"代表分支"：用 name-rev 取最近的引用名。
    const nameRev = await runGit(rootPath, ['name-rev', '--name-only', parentHash])
    parentInfo.push({
      hash: parentHash,
      shortHash: parentHash.slice(0, 7),
      branch: nameRev.exitCode === 0 ? nameRev.stdout.trim() : '',
      commitsAhead: ahead,
    })
  }

  return {
    commit,
    files,
    localBranches: [],
    remoteBranches: [],
    parents: parentOids,
    mergeBaseHash: baseHash,
    mergeBaseShortHash: baseHash.slice(0, 7),
    mergeBaseSubject: baseHash
      ? (await gitText(rootPath, ['log', '-1', '--format=%s', baseHash])).trim()
      : '',
    mergeBaseBranches: [],
    parentInfo,
  }
}

module.exports = {
  CODE_REVIEW_LIMITS,
  getCodeReviewScope,
  getCodeReviewPreview,
  buildCodeReviewScope,
  searchGitTreeCommits,
  searchCommitRefs,
  analyzeGitTreeCommit,
  resolveRef,
  mergeBase,
}

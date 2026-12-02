import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import type { FileChangeRecord } from '../../shared/agents/types'
import * as git from '../nodegit-engine'
import { generateUnifiedPatch, normalizeToLF } from './file-diff'

// 快照 / diff 的单文件上限与并发池：避免大项目把主线程拖死。
// > 1MB 的文件不进 baseline，也就不参与 diff（防止把 dist/binary 等大文件塞进主线程）。
const MAX_SNAPSHOT_FILE_BYTES = 1_000_000
// 单次快照最多纳入的文件数，防止超大仓库一次性读爆内存/主线程。
const MAX_SNAPSHOT_FILE_COUNT = 4_000
// 并发读取池大小。
const READ_CONCURRENCY = 32

/** 解析相对路径，确保始终落在项目根目录内（防止路径穿越）。 */
function resolveWithin(cwd: string, rel: string): string | null {
  const root = path.resolve(cwd)
  const abs = path.resolve(cwd, rel)
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) return null
  return abs
}

/** 异步读取文本文件；非文件或超过大小上限时返回 null（不进 baseline）。 */
async function readTextFileAsync(absPath: string): Promise<string | null> {
  try {
    const stat = await fsPromises.stat(absPath)
    if (!stat.isFile() || stat.size > MAX_SNAPSHOT_FILE_BYTES) return null
    return await fsPromises.readFile(absPath, 'utf-8')
  } catch {
    return null
  }
}

/** 目标路径是否为一个常规文件（不存在或不是文件时返回 false）。 */
async function fileExistsAsFile(absPath: string): Promise<boolean> {
  try {
    const stat = await fsPromises.stat(absPath)
    return stat.isFile()
  } catch {
    return false
  }
}

/** 并发读取一批文件，返回 rel -> content；超限/非文件项自动跳过。 */
async function readTextFilesConcurrently(
  entries: Array<{ rel: string; abs: string }>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  let cursor = 0
  const worker = async () => {
    while (cursor < entries.length) {
      const index = cursor
      cursor += 1
      const entry = entries[index]
      if (!entry) continue
      const content = await readTextFileAsync(entry.abs)
      if (content !== null) result.set(entry.rel, content)
    }
  }
  const workers = Array.from(
    { length: Math.min(READ_CONCURRENCY, entries.length) },
    () => worker(),
  )
  await Promise.all(workers)
  return result
}

function parsePorcelainPath(line: string): string | null {
  const trimmed = line.trimEnd()
  if (!trimmed) return null
  const body = trimmed.slice(3).trim()
  if (!body) return null
  const arrow = body.indexOf(' -> ')
  return arrow === -1 ? body : body.slice(arrow + 4).trim()
}

async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    return await git.isGitRepository(cwd)
  } catch {
    return false
  }
}

async function readGitStatusFiles(cwd: string): Promise<string[]> {
  const status = await git.gitStatusPorcelain(cwd)
  if (status.exitCode !== 0 || !status.stdout) return []
  return status.stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map(parsePorcelainPath)
    .filter((file): file is string => Boolean(file))
}

/** 解析 git status --porcelain，返回 { path, code }，code 为两个字符的状态码。 */
function parsePorcelainStatusItem(line: string): { path: string; code: string } | null {
  const trimmed = line.trimEnd()
  if (!trimmed || trimmed.length < 3) return null
  const code = trimmed.slice(0, 2)
  const body = parsePorcelainPath(trimmed)
  if (!body) return null
  return { path: body, code }
}

/**
 * 读取 git status 中处于「删除」状态的文件集合（index 或 worktree 删除）。
 * 删除文件通常由 shell 命令（rm）执行，未跟踪工具无法捕获其路径，
 * 因此在按 touchedFilePaths 过滤时必须无条件保留，否则「已编辑文件」面板会漏掉删除文件。
 */
async function readWorktreeDeletedFiles(cwd: string): Promise<Set<string>> {
  const status = await git.gitStatusPorcelain(cwd)
  if (status.exitCode !== 0 || !status.stdout) return new Set()
  const deleted = new Set<string>()
  for (const line of status.stdout.split('\n')) {
    const item = parsePorcelainStatusItem(line.trimEnd())
    if (!item) continue
    if (item.code.includes('D')) deleted.add(item.path)
  }
  return deleted
}

/**
 * 为「回合开始时快照里没有的」文件批量读取 HEAD 内容。
 *
 * 为什么需要：snapshotWorkspaceFiles 有 MAX_SNAPSHOT_FILE_COUNT（文件数）与
 * MAX_SNAPSHOT_FILE_BYTES（单文件体积）两道上限，超出上限的文件不会进快照。
 * 大仓库（tracked > 4000）下，排在 tracked 列表后段的文件必然漏拍。
 *
 * 只对快照缺失的文件发起查询（通常等于本轮的 dirty 文件数，很少），因此成本可控。
 * 返回 file -> { ok, exists, content }；调用方据此区分「本轮新增」与「读取失败」。
 */
async function readHeadContentsForMissingFiles(
  cwd: string,
  files: string[],
  baseline: Map<string, string>,
): Promise<Map<string, git.HeadFileContentResult>> {
  const result = new Map<string, git.HeadFileContentResult>()
  const missing = files.filter((file) => !baseline.has(file))
  if (!missing.length) return result

  let cursor = 0
  const worker = async () => {
    while (cursor < missing.length) {
      const index = cursor
      cursor += 1
      const file = missing[index]
      if (!file) continue
      result.set(file, await git.getHeadFileContent(cwd, file))
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(READ_CONCURRENCY, missing.length) },
    () => worker(),
  ))
  return result
}

/**
 * 解析文件在「回合开始时」的内容。
 *
 * - 快照命中：直接返回快照内容；
 * - 快照缺失但 HEAD 有该文件：用 HEAD 内容作为旧内容 —— 这是关键修复点。
 *   早期实现写的是 `baseline.get(file) ?? ''`，于是被快照上限漏掉的已跟踪文件，
 *   在回合内被修改后会被 diff 成「整文件新增」（面板 +行数≈文件总行数、−行数恒为 0，
 *   且「撤回」会直接把整个文件删掉）；
 * - 快照缺失且 HEAD 也没有：该文件本轮才新增，旧内容确实是空串；
 * - HEAD 读取失败：返回 undefined，调用方跳过该文件（宁可不显示，也不显示错误的 diff）。
 */
function oldContentFor(
  file: string,
  baseline: Map<string, string>,
  headContentByFile: Map<string, git.HeadFileContentResult>,
): string | undefined {
  const snapshot = baseline.get(file)
  if (snapshot !== undefined) return snapshot
  const head = headContentByFile.get(file)
  if (!head || !head.ok) return undefined
  return head.exists ? head.content : ''
}

export async function snapshotWorkspaceFiles(cwd: string): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  if (!cwd?.trim() || !fs.existsSync(cwd)) return files
  if (!await isGitRepo(cwd)) return files

  // 合并 tracked 与 git status 中出现的文件。
  // ✔ 重要：git status 中「有变更的 dirty 文件」必须无条件进入 baseline，不受
  //   MAX_SNAPSHOT_FILE_COUNT 上限影响——否则大仓库（tracked > 4000）下，排在后段的
  //   dirty 文件会被截断、漏拍，回合结束时被误判为「本轮全量新增」。
  const relSet = new Set<string>()
  // 先无条件纳入 dirty 文件（即使超过上限也保留）。
  for (const file of await readGitStatusFiles(cwd)) {
    if (file?.trim()) relSet.add(file.trim())
  }
  // 再把 tracked 文件填补到剩余名额；已被 dirty 纳入的不重复计数。
  const trackedFiles = await git.listTrackedFiles(cwd).catch(() => [])
  for (const file of trackedFiles) {
    if (!file?.trim()) continue
    if (relSet.has(file.trim())) continue
    if (relSet.size >= MAX_SNAPSHOT_FILE_COUNT) break
    relSet.add(file.trim())
  }

  const rels = [...relSet]
  if (!rels.length) return files

  const entries = rels
    .map((rel) => ({ rel, abs: resolveWithin(cwd, rel) }))
    .filter((entry): entry is { rel: string; abs: string } => Boolean(entry.abs))

  return readTextFilesConcurrently(entries)
}

export async function diffAgainstBaseline(
  cwd: string,
  baseline: Map<string, string>,
): Promise<FileChangeRecord[]> {
  const changes: FileChangeRecord[] = []

  const fileEntries = [...baseline.entries()]
    .map(([file, oldContent]) => {
      const abs = resolveWithin(cwd, file)
      return abs ? { file, oldContent, abs } : null
    })
    .filter((entry): entry is { file: string; oldContent: string; abs: string } => Boolean(entry))

  // 并发读取 newContent，用固定下标结果数组保证顺序稳定。
  const results: Array<FileChangeRecord | null> = new Array(fileEntries.length).fill(null)
  let cursor = 0
  const worker = async () => {
    while (cursor < fileEntries.length) {
      const index = cursor
      cursor += 1
      const entry = fileEntries[index]
      if (!entry) continue
      const newContent = await readTextFileAsync(entry.abs)
      if (newContent === null) {
        // 文件在 baseline 中存在、但现在已读不到（被删除）。生成「删除」patch，
        // 使「已编辑文件」面板能展示被删除的文件。无法读取具体原因（不存在/非文件/超限）统一按删除处理。
        if (await fileExistsAsFile(entry.abs)) continue
        const oldNorm = normalizeToLF(entry.oldContent)
        results[index] = {
          filePath: entry.file,
          patch: generateUnifiedPatch(entry.file, oldNorm, ''),
        }
        continue
      }
      const oldNorm = normalizeToLF(entry.oldContent)
      const newNorm = normalizeToLF(newContent)
      if (oldNorm === newNorm) continue
      results[index] = {
        filePath: entry.file,
        patch: generateUnifiedPatch(entry.file, oldNorm, newNorm),
      }
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(READ_CONCURRENCY, fileEntries.length) },
    () => worker(),
  ))

  for (const change of results) {
    if (change) changes.push(change)
  }
  return changes
}

export async function collectTurnFileChanges(
  cwd: string,
  baseline: Map<string, string>,
  touchedPaths?: Iterable<string>,
): Promise<FileChangeRecord[]> {
  if (!cwd?.trim() || !fs.existsSync(cwd)) return []

  const touchedPathSet = touchedPaths
    ? new Set(Array.from(touchedPaths).map((item) => item.trim()).filter(Boolean))
    : null
  const shouldIncludeFile = (file: string) => !touchedPathSet?.size || touchedPathSet.has(file)

  if (await isGitRepo(cwd)) {
    const changes: FileChangeRecord[] = []
    const seen = new Set<string>()
    // 本轮被删除的文件必须无条件纳入（删除操作无法被编辑工具捕获路径），
    // 否则「已编辑文件」面板会漏掉被删除的文件。
    const deletedFiles = await readWorktreeDeletedFiles(cwd)
    const statusFiles = (await readGitStatusFiles(cwd))
      .filter((file) => Boolean(file))
      .filter((file) => !seen.has(file) && (
        // 删除文件通常由 shell 命令（rm）触发，touchedFilePaths 捕获不到其路径，因此需要特殊处理。
        // 但必须避免跨会话污染：只有当该文件在本轮 baseline 中存在（即本会话开始时存在），
        // 才视为「本会话删除」；若本会话开始时它就已不存在（被其他会话或历史遗留删除），
        // git status 里的 D 只是历史残留，不应计入当前会话的「已编辑文件」列表。
        deletedFiles.has(file) ? baseline.has(file) : shouldIncludeFile(file)
      ))
    // readGitStatusFiles 已过滤空项，这里只做去重过滤而不改动原始数组。
    const uniqueStatusFiles: string[] = []
    for (const file of statusFiles) {
      if (seen.has(file)) continue
      seen.add(file)
      uniqueStatusFiles.push(file)
    }

    // 补充对比 baseline 中被删除的「未跟踪」文件：删除此类文件后 git status 会变干净，
    // readWorktreeDeletedFiles 无法捕获，只能通过对比本轮开始时的 baseline 快照发现——
    // baseline 里有内容、但当前文件已不存在，即为本轮被删除的新增文件。无条件纳入，
    // 避免「已编辑文件」面板漏掉被删除的文件。
    for (const [file, oldContent] of baseline) {
      if (seen.has(file)) continue
      if (oldContent === undefined) continue
      const abs = resolveWithin(cwd, file)
      if (!abs) continue
      if (await fileExistsAsFile(abs)) continue
      seen.add(file)
      uniqueStatusFiles.push(file)
    }

    // 只读取本轮 dirty 文件，顺序稳定（按 status 行序）。
    const entries = uniqueStatusFiles
      .map((file) => ({ file, abs: resolveWithin(cwd, file) }))
      .filter((entry): entry is { file: string; abs: string } => Boolean(entry.abs))

    // 快照里没有的文件（大仓库超出快照上限，或本回合新出现的路径）回落到 HEAD 内容，
    // 否则会把已跟踪文件的部分改动误判成「整文件新增」。
    const headContentByFile = await readHeadContentsForMissingFiles(
      cwd,
      entries.map((entry) => entry.file),
      baseline,
    )

    const results: Array<FileChangeRecord | null> = new Array(entries.length).fill(null)
    let cursor = 0
    const worker = async () => {
      while (cursor < entries.length) {
        const index = cursor
        cursor += 1
        const entry = entries[index]
        if (!entry) continue
        const resolvedOldContent = oldContentFor(entry.file, baseline, headContentByFile)
        // 连 HEAD 都读不到（查询失败）：放弃该文件，绝不用空内容兜底生成假 diff。
        if (resolvedOldContent === undefined) continue
        const oldNorm = normalizeToLF(resolvedOldContent)
        const newContent = await readTextFileAsync(entry.abs)
        if (newContent === null) {
          // 文件在 baseline / HEAD 中存在、但现在已读不到（被删除）。生成「删除」patch，
          // 使「已编辑文件」面板能展示被删除的文件。
          if (await fileExistsAsFile(entry.abs)) continue
          results[index] = {
            filePath: entry.file,
            patch: generateUnifiedPatch(entry.file, oldNorm, ''),
          }
          continue
        }
        const newNorm = normalizeToLF(newContent)

        // 只展示本轮对话期间产生的文件变化。
        // 如果文件在本轮开始前就已经是 dirty，但本轮没有继续修改，内容会与 baseline 一致，不能再把它算作本轮 diff。
        if (oldNorm === newNorm) continue

        results[index] = {
          filePath: entry.file,
          patch: generateUnifiedPatch(entry.file, oldNorm, newNorm),
        }
      }
    }
    await Promise.all(Array.from(
      { length: Math.min(READ_CONCURRENCY, entries.length) },
      () => worker(),
    ))

    for (const change of results) {
      if (change) changes.push(change)
    }
    return changes
  }

  const changes = await diffAgainstBaseline(cwd, baseline)
  return touchedPathSet?.size
    ? changes.filter((change) => touchedPathSet.has(change.filePath))
    : changes
}

import type { ToolRun, FileChangeRecord } from '@shared/agents/types'
import type { ProcessBlock } from '@/bridge/runtime/process-types'
import { extractDiffFilePath, extractUnifiedDiffText, fileChangeKindFromPatch, type FileChangeKind } from '@/utils/diff-stats'
import { normalizeFileChangeItems } from '@/utils/split-patch'

export interface FileChangeItem {
  id: string
  filePath: string
  patch: string
  /** 文件变更类型：新增 / 删除 / 修改。用于面板 tag 标记与撤回策略。 */
  kind?: FileChangeKind
  /**
   * 本轮 AI 工具调用真实产生的变更行内容集合（去 +/− 前缀）。
   * 用于在 DiffView 中区分「AI 修改」与「人工 / 其他」改动，
   * 避免把工作区 diff（可能混入人工编辑）里的手动改动误标为 AI。
   */
  aiChangeLines?: Set<string>
}

const FILE_CHANGE_TOOLS = new Set([
  'search_replace',
  'write_file',
  'write',
  'edit_file',
  'edit',
])

function pathFromToolInput(input: string): string | undefined {
  try {
    const parsed = JSON.parse(input) as Record<string, unknown>
    for (const key of ['path', 'file_path', 'relative_path', 'filePath']) {
      const value = parsed[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  } catch {
    // ignore
  }
  return undefined
}

function patchFromToolOutput(output: string | undefined): string | undefined {
  if (!output?.trim()) return undefined
  return extractUnifiedDiffText(output)
}

/** 归一化变更行内容：去掉 +/− 前缀，忽略行尾空白（跨 jsdiff / NodeGit 来源保持一致）。 */
function normalizeChangeContent(line: string): string {
  return line.slice(1).trim()
}

/** 从 patch 中提取所有变更行内容（+ / − 行去前缀后），作为「本轮 AI 工具真实改动」的匹配锚点。 */
function extractChangeLines(patch: string | undefined): Set<string> {
  const set = new Set<string>()
  for (const line of (patch ?? '').split('\n')) {
    // 同时提取 +（新增）与 −（删除）行内容，作为「本轮 AI 真实改动」的锚点。
    // 否则纯删除 hunk（只有 − 行、无 + 行）无法在 DiffView 中命中「AI 改」标记。
    if (line.startsWith('+') && !line.startsWith('+++')) set.add(normalizeChangeContent(line))
    else if (line.startsWith('-') && !line.startsWith('---')) set.add(normalizeChangeContent(line))
  }
  return set
}

function itemFromToolRun(run: ToolRun, index: number, prefix: string): FileChangeItem | null {
  if (!FILE_CHANGE_TOOLS.has(run.name)) return null
  const patch = patchFromToolOutput(run.output)
  if (!patch) return null
  const filePath = extractDiffFilePath(run.output, pathFromToolInput(run.input)) ?? `file-${index + 1}`
  return {
    id: `${prefix}-${index}-${filePath}`,
    filePath,
    patch,
    kind: fileChangeKindFromPatch(patch) ?? 'modified',
    // 工具自身的 patch 才是真正的「AI 改动」；工作区 diff 可能混入人工编辑，不能作为锚点。
    aiChangeLines: extractChangeLines(patch),
  }
}

export function fileChangesFromToolRuns(
  toolRuns: ToolRun[] | undefined,
  prefix = 'tool',
): FileChangeItem[] {
  if (!toolRuns?.length) return []
  const items: FileChangeItem[] = []
  for (const [index, run] of toolRuns.entries()) {
    const item = itemFromToolRun(run, index, prefix)
    if (item) items.push(item)
  }
  return items
}

export function fileChangesFromProcessBlocks(
  blocks: ProcessBlock[],
  prefix = 'live',
): FileChangeItem[] {
  const items: FileChangeItem[] = []
  let index = 0
  for (const block of blocks) {
    if (block.kind !== 'tool' || !FILE_CHANGE_TOOLS.has(block.name)) continue
    const patch = patchFromToolOutput(block.output)
    if (!patch) continue
    const filePath = extractDiffFilePath(block.output, pathFromToolInput(block.input))
      ?? `file-${index + 1}`
    items.push({
      id: block.id || `${prefix}-${index}-${filePath}`,
      filePath,
      patch,
      kind: fileChangeKindFromPatch(patch) ?? 'modified',
      // 工具自身的 patch 才是真正的「AI 改动」；工作区 diff 可能混入人工编辑，不能作为锚点。
      aiChangeLines: extractChangeLines(patch),
    })
    index += 1
  }
  return items
}

const DIFF_FENCE = /```(?:diff|patch)\s*\n([\s\S]*?)```/gi

export function fileChangesFromContent(content: string, prefix = 'md'): FileChangeItem[] {
  const items: FileChangeItem[] = []
  let match: RegExpExecArray | null
  let index = 0
  while ((match = DIFF_FENCE.exec(content)) !== null) {
    const patch = match[1]?.trim()
    if (!patch || !extractUnifiedDiffText(patch)) continue
    const filePath = extractDiffFilePath(patch) ?? `change-${index + 1}`
    items.push({
      id: `${prefix}-${index}-${filePath}`,
      filePath,
      patch,
      kind: fileChangeKindFromPatch(patch) ?? 'modified',
    })
    index += 1
  }
  return items
}

export function fileChangesFromRecords(
  records: FileChangeRecord[] | undefined,
  prefix = 'saved',
  aiChangeLinesByPath?: Map<string, Set<string>>,
): FileChangeItem[] {
  if (!records?.length) return []
  return records.map((record, index) => {
    const aiChangeLines = aiChangeLinesByPath?.get(record.filePath)
    return {
      id: `${prefix}-${index}-${record.filePath}`,
      filePath: record.filePath,
      patch: record.patch,
      kind: fileChangeKindFromPatch(record.patch) ?? 'modified',
      // 工作区 diff（record.patch）可能混入人工编辑；真正的 AI 锚点取自工具调用 patch。
      ...(aiChangeLines?.size ? { aiChangeLines } : {}),
    }
  })
}

/** 按文件聚合工具调用 patch 中的 AI 变更行锚点：filePath -> Set<变更行内容>。 */
function collectAiChangeLinesFromToolRuns(toolRuns: ToolRun[] | undefined): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  if (!toolRuns?.length) return map
  for (const run of toolRuns) {
    if (!FILE_CHANGE_TOOLS.has(run.name)) continue
    const patch = patchFromToolOutput(run.output)
    if (!patch) continue
    const filePath = extractDiffFilePath(run.output, pathFromToolInput(run.input))
      ?? extractDiffFilePath(patch)
    if (!filePath) continue
    const lines = extractChangeLines(patch)
    if (!lines.size) continue
    const existing = map.get(filePath) ?? new Set<string>()
    for (const line of lines) existing.add(line)
    map.set(filePath, existing)
  }
  return map
}

/**
 * 按文件聚合「进行中」工具块（ProcessBlock）的 AI 变更行锚点：filePath -> Set<变更行内容>。
 * 用于 live / 进行中场景：把工具块推导出的 AI 锚点合并到工作区 diff 对应的记录上，
 * 使子会话 / 主会话进行中的 diff 也能正确标记 AI 区块（与已保存消息路径保持一致）。
 */
export function collectAiChangeLinesFromProcessBlocks(
  blocks: ProcessBlock[] | undefined,
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  if (!blocks?.length) return map
  let index = 0
  for (const block of blocks) {
    if (block.kind !== 'tool' || !FILE_CHANGE_TOOLS.has(block.name)) continue
    const patch = patchFromToolOutput(block.output)
    if (!patch) continue
    const filePath = extractDiffFilePath(block.output, pathFromToolInput(block.input))
      ?? extractDiffFilePath(patch)
      ?? `file-${index + 1}`
    index += 1
    if (!filePath) continue
    const lines = extractChangeLines(patch)
    if (!lines.size) continue
    const existing = map.get(filePath) ?? new Set<string>()
    for (const line of lines) existing.add(line)
    map.set(filePath, existing)
  }
  return map
}

export function collectFileChanges(options: {
  toolRuns?: ToolRun[]
  content?: string
  fileChanges?: FileChangeRecord[]
  prefix?: string
}): FileChangeItem[] {
  const prefix = options.prefix ?? 'change'
  const aiChangeLinesByPath = collectAiChangeLinesFromToolRuns(options.toolRuns)

  // 后端 fileChanges 通常是工作区 diff（含 AI + 人工），必须挂上工具调用 patch 的 AI 锚点，
  // 否则人工编辑会被误标为 AI 改动。
  const fromRecords = fileChangesFromRecords(options.fileChanges, prefix, aiChangeLinesByPath)
  if (fromRecords.length) return normalizeFileChangeItems(fromRecords, prefix)

  const fromTools = fileChangesFromToolRuns(options.toolRuns, prefix)
  const structured = normalizeFileChangeItems(fromTools, prefix)

  if (structured.length) return structured

  const fromContent = fileChangesFromContent(options.content ?? '', prefix)
  return normalizeFileChangeItems(fromContent, prefix)
}

export function mergeFileChangeItems(...lists: FileChangeItem[][]): FileChangeItem[] {
  return normalizeFileChangeItems(lists.flat(), 'live')
}

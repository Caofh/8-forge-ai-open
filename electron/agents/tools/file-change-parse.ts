import type { FileChangeRecord, ToolRun } from '../../shared/agents/types'
import { generateUnifiedPatch } from './file-diff'

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function patchFromToolOutput(output: string): string | undefined {
  const record = parseJsonRecord(output)
  if (!record || record.ok !== true) return undefined
  for (const key of ['patch', 'diff']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

const FILE_CHANGE_TOOLS = new Set([
  'search_replace',
  'write_file',
  'write',
  'edit_file',
  'edit',
])

function filePathFromToolRun(run: ToolRun): string | undefined {
  const record = parseJsonRecord(run.output)
  const input = parseJsonRecord(run.input)
  const value = record?.relative_path
    ?? record?.path
    ?? input?.path
    ?? input?.file_path
    ?? input?.relative_path
    ?? input?.filePath
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function touchedFilePathsFromToolRuns(toolRuns: ToolRun[] | undefined): string[] {
  if (!toolRuns?.length) return []
  const paths = new Set<string>()
  for (const run of toolRuns) {
    if (!FILE_CHANGE_TOOLS.has(run.name)) continue
    const filePath = filePathFromToolRun(run)
    if (filePath) paths.add(filePath)
  }
  return [...paths]
}

export function fileChangesFromToolRuns(toolRuns: ToolRun[] | undefined): FileChangeRecord[] {
  if (!toolRuns?.length) return []
  const changes: FileChangeRecord[] = []

  for (const run of toolRuns) {
    if (!FILE_CHANGE_TOOLS.has(run.name)) continue
    const patch = patchFromToolOutput(run.output)
    if (!patch) continue
    changes.push({ filePath: filePathFromToolRun(run) ?? 'unknown', patch })
  }

  return changes
}

export function mergeFileChangeRecords(
  primary: FileChangeRecord[],
  secondary: FileChangeRecord[],
): FileChangeRecord[] {
  const map = new Map<string, FileChangeRecord>()
  for (const change of secondary) map.set(change.filePath, change)
  for (const change of primary) map.set(change.filePath, change)
  return [...map.values()]
}

export { generateUnifiedPatch }

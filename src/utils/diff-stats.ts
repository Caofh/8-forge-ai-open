export type DiffStats = {
  added: number
  removed: number
}

function textHasUnifiedDiffMarkers(text: string): boolean {
  return text
    .split('\n')
    .some((line) => /^(@@|diff --git |--- |\+\+\+ |index )/.test(line))
}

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

export function extractUnifiedDiffText(text: string | undefined): string | undefined {
  const raw = text?.trim()
  if (!raw) return undefined
  if (textHasUnifiedDiffMarkers(raw)) return raw

  const record = parseJsonRecord(raw)
  if (!record) return undefined

  for (const key of ['patch', 'diff', 'unified_diff', 'unifiedDiff']) {
    const value = record[key]
    if (typeof value !== 'string') continue
    const patch = value.trim()
    if (patch && textHasUnifiedDiffMarkers(patch)) return patch
  }

  return undefined
}

export function extractDiffFilePath(
  patch: string | undefined,
  override?: string,
): string | undefined {
  const preset = override?.trim()
  if (preset) return preset

  const record = patch ? parseJsonRecord(patch) : null
  if (record) {
    for (const key of ['relative_path', 'relativePath', 'path', 'file_path', 'filePath']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }

  const diffText = extractUnifiedDiffText(patch)
  if (!diffText) return undefined

  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      const cleaned = line.slice(4).trim().replace(/^[ab]\//, '')
      if (cleaned && cleaned !== '/dev/null') return cleaned
      continue
    }
    if (line.startsWith('diff --git ')) {
      const match = line.match(/ b\/(\S+)/)
      if (match?.[1]) return match[1]
    }
  }

  return undefined
}

export function countDiffStats(patch: string | undefined): DiffStats | null {
  const diffText = extractUnifiedDiffText(patch) ?? patch?.trim()
  if (!diffText) return null

  let added = 0
  let removed = 0
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }

  if (added === 0 && removed === 0) return null
  return { added, removed }
}

/** 文件变更类型：新增 / 删除 / 修改。 */
export type FileChangeKind = 'added' | 'deleted' | 'modified'

/**
 * 从 patch 推断文件变更类型（兼容两类来源）：
 * - jsdiff：以 `===...===` 开头，仅含 `---` / `+++` / `@@`；新增=@@ -0,0，删除=@@ +0,0。
 * - Git-tree 的 NodeGit patch：含 `new file mode` / `deleted file mode`。
 * 无法识别时返回 null，调用方可回退为「修改」。
 */
export function fileChangeKindFromPatch(patch: string | undefined): FileChangeKind | null {
  const text = extractUnifiedDiffText(patch) ?? patch?.trim()
  if (!text) return null
  if (/^new file mode\b/m.test(text)) return 'added'
  if (/^deleted file mode\b/m.test(text)) return 'deleted'

  const hunkHeaders = [...text.matchAll(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/gm)]
  if (!hunkHeaders.length) return null

  let allAdded = true
  let allDeleted = true
  for (const match of hunkHeaders) {
    const oldStart = Number(match[1])
    const newStart = Number(match[2])
    if (oldStart !== 0) allAdded = false
    if (newStart !== 0) allDeleted = false
  }
  if (allAdded) return 'added'
  if (allDeleted) return 'deleted'
  return 'modified'
}

export function sumDiffStats(patches: Array<string | undefined>): DiffStats | null {
  let added = 0
  let removed = 0
  let hasStats = false

  for (const patch of patches) {
    const stats = countDiffStats(patch)
    if (!stats) continue
    added += stats.added
    removed += stats.removed
    hasStats = true
  }

  return hasStats ? { added, removed } : null
}

const LANG_BADGES: Array<{ test: RegExp; label: string }> = [
  { test: /\.tsx?$/i, label: 'TS' },
  { test: /\.jsx?$/i, label: 'JS' },
  { test: /\.vue$/i, label: 'VUE' },
  { test: /\.json$/i, label: 'JSON' },
  { test: /\.(css|scss|less)$/i, label: 'CSS' },
  { test: /\.md$/i, label: 'MD' },
  { test: /\.py$/i, label: 'PY' },
  { test: /\.html?$/i, label: 'HTML' },
]

export function badgeForFilePath(filePath: string | null | undefined): string {
  if (!filePath) return 'TXT'
  for (const badge of LANG_BADGES) {
    if (badge.test.test(filePath)) return badge.label
  }
  return 'TXT'
}

export function fileBaseName(filePath: string | null | undefined): string | null {
  if (!filePath) return null
  const parts = filePath.split(/[/\\]/)
  return parts[parts.length - 1] ?? filePath
}

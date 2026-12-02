import { extractDiffFilePath, fileChangeKindFromPatch } from '@/utils/diff-stats'
import type { FileChangeKind } from '@/utils/diff-stats'

export interface PatchSection {
  filePath: string
  patch: string
  kind?: FileChangeKind
}

function isPatchHeaderLine(line: string): boolean {
  return line.startsWith('diff --git ')
    || line.startsWith('index ')
    || line.startsWith('--- ')
    || line.startsWith('+++ ')
}

function hunkSignature(hunkLines: string[]): string {
  // Hunk headers contain line numbers. The same edit can be reported more than once
  // with slightly different ranges after subsequent edits, so dedupe by hunk body.
  return hunkLines
    .filter((line) => !line.startsWith('@@'))
    .join('\n')
    .trim()
}

function splitPatchHeaderAndHunks(patch: string): { header: string[]; hunks: string[][] } {
  const header: string[] = []
  const hunks: string[][] = []
  let currentHunk: string[] | null = null

  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      currentHunk = [line]
      hunks.push(currentHunk)
      continue
    }

    if (currentHunk) {
      // Defensive boundary for accidentally concatenated raw patches.
      if (isPatchHeaderLine(line) && !line.startsWith('--- ') && !line.startsWith('+++ ')) {
        currentHunk = null
        if (isPatchHeaderLine(line) && !header.includes(line)) header.push(line)
        continue
      }
      currentHunk.push(line)
      continue
    }

    if (isPatchHeaderLine(line) && !header.includes(line)) header.push(line)
  }

  return { header, hunks }
}

function mergePatchBodies(patches: string[]): string {
  const uniquePatches = patches.map((patch) => patch.trim()).filter(Boolean)
  if (uniquePatches.length <= 1) return uniquePatches[0] ?? ''

  const header: string[] = []
  const hunks: string[][] = []
  const seenHunks = new Set<string>()
  let sawStructuredHunk = false

  for (const patch of uniquePatches) {
    const parsed = splitPatchHeaderAndHunks(patch)
    for (const line of parsed.header) {
      if (!header.includes(line)) header.push(line)
    }

    if (!parsed.hunks.length) continue
    sawStructuredHunk = true
    for (const hunk of parsed.hunks) {
      const signature = hunkSignature(hunk)
      if (!signature) continue
      if (seenHunks.has(signature)) continue
      seenHunks.add(signature)
      hunks.push(hunk)
    }
  }

  if (!sawStructuredHunk) {
    return [...new Set(uniquePatches)].join('\n')
  }

  return [
    ...header,
    ...hunks.flatMap((hunk) => hunk),
  ].join('\n').trim()
}

/** 将可能包含多文件的 patch 拆成按文件分组的段落 */
export function splitPatchIntoFileSections(
  patch: string,
  defaultPath?: string,
): PatchSection[] {
  const text = patch.trim()
  if (!text) return []

  if (/^===\s+.+\s+===/m.test(text)) {
    const sections: PatchSection[] = []
    const parts = text.split(/^===\s+(.+?)\s+===\s*$/m)
    for (let index = 1; index < parts.length; index += 2) {
      const filePath = parts[index]?.trim()
      const body = parts[index + 1]?.trim()
      if (filePath && body) {
        sections.push({ filePath, patch: body })
      }
    }
    if (sections.length) return sections
  }

  if (text.includes('diff --git ')) {
    const sections: PatchSection[] = []
    for (const chunk of text.split(/^diff --git /m).filter(Boolean)) {
      const full = `diff --git ${chunk}`.trim()
      const filePath = extractDiffFilePath(full) ?? defaultPath
      if (!filePath) continue
      sections.push({ filePath, patch: full })
    }
    if (sections.length) return sections
  }

  const filePath = extractDiffFilePath(text) ?? defaultPath?.trim()
  if (!filePath) return []

  return [{ filePath, patch: text }]
}

/** 拆分多文件 patch，并按路径合并同一文件的多个 hunk */
export function normalizeFileChangeItems(
  items: Array<{ id?: string; filePath: string; patch: string; kind?: FileChangeKind; aiChangeLines?: Set<string> }>,
  prefix: string,
): Array<{ id: string; filePath: string; patch: string; kind?: FileChangeKind; aiChangeLines?: Set<string> }> {
  const patchesByPath = new Map<string, string[]>()
  const aiChangeLinesByPath = new Map<string, Set<string>>()

  for (const item of items) {
    const sections = splitPatchIntoFileSections(item.patch, item.filePath)
    for (const section of sections) {
      const list = patchesByPath.get(section.filePath) ?? []
      list.push(section.patch)
      patchesByPath.set(section.filePath, list)
    }
    // 合并同一文件多条 AI 锚点（同一文件可能被多次编辑）。
    if (item.aiChangeLines?.size) {
      const existing = aiChangeLinesByPath.get(item.filePath) ?? new Set<string>()
      for (const line of item.aiChangeLines) existing.add(line)
      aiChangeLinesByPath.set(item.filePath, existing)
    }
  }

  return [...patchesByPath.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([filePath, patches], index) => {
      const patch = mergePatchBodies(patches)
      const aiChangeLines = aiChangeLinesByPath.get(filePath)
      return {
        id: `${prefix}-${index}-${filePath}`,
        filePath,
        patch,
        kind: fileChangeKindFromPatch(patch) ?? 'modified',
        ...(aiChangeLines?.size ? { aiChangeLines } : {}),
      }
    })
}

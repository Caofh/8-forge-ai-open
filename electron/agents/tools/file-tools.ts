import fs from 'node:fs'
import path from 'node:path'
import {
  countPatchStats,
  generateUnifiedPatch,
  normalizeToLF,
  stripBom,
} from './file-diff'
import type { MessageAttachment } from '../../../shared/agents/types'

function resolveWorkspacePath(workspaceRoot: string, rawPath: string): {
  absolutePath: string
  relativePath: string
} {
  const root = path.resolve(workspaceRoot)
  const absolutePath = path.resolve(root, rawPath.trim())
  const relativePath = path.relative(root, absolutePath)
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    throw new Error(`Path escapes workspace: ${rawPath}`)
  }
  return { absolutePath, relativePath: relativePath || path.basename(absolutePath) }
}

function mimeTypeForPath(filePath: string) {
  const extension = path.extname(filePath).toLowerCase()
  const types: Record<string, string> = {
    '.css': 'text/css',
    '.csv': 'text/csv',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.json': 'application/json',
    '.md': 'text/markdown',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain',
    '.ts': 'text/typescript',
    '.tsx': 'text/tsx',
    '.vue': 'text/vue',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }
  return types[extension] ?? 'application/octet-stream'
}

export function readProjectFileAttachment(workspaceRoot: string, rawPath: string): MessageAttachment {
  if (!workspaceRoot?.trim()) throw new Error('No workspace root configured for this project.')
  const { absolutePath, relativePath } = resolveWorkspacePath(workspaceRoot, rawPath)
  if (!fs.existsSync(absolutePath)) throw new Error(`File not found: ${relativePath}`)
  const stat = fs.statSync(absolutePath)
  if (!stat.isFile()) throw new Error(`Not a file: ${relativePath}`)
  const buffer = fs.readFileSync(absolutePath)
  const mimeType = mimeTypeForPath(absolutePath)
  const isText = mimeType.startsWith('text/') || ['.json', '.md', '.js', '.ts', '.tsx', '.vue'].includes(path.extname(absolutePath).toLowerCase())
  return {
    id: crypto.randomUUID(),
    kind: 'file',
    name: path.basename(relativePath),
    mimeType,
    data: buffer.toString('base64'),
    ...(isText ? { textContent: buffer.toString('utf-8') } : {}),
    // 保留原始文件路径，右侧文件解析器可据此直接交给系统浏览器打开。
    filePath: absolutePath,
    rootPath: path.resolve(workspaceRoot),
    size: stat.size,
  }
}

function formatFileChangeResult(relativePath: string, oldContent: string, newContent: string) {
  const patch = generateUnifiedPatch(relativePath, oldContent, newContent)
  const stats = countPatchStats(patch)
  return JSON.stringify({
    ok: true,
    relative_path: relativePath,
    patch,
    added_lines: stats.added,
    removed_lines: stats.removed,
  }, null, 2)
}

/** read_file 默认返回的行数。足够看到函数全貌，又不会把几千行文件一次塞进上下文。 */
const DEFAULT_READ_LIMIT = 400

/** read_file 单次最多返回的行数上限。 */
const MAX_READ_LIMIT = 2000

/** 单次返回的字符上限（约 1.6 万 tokens）。超出时按行裁剪，保证请求体可控。 */
const MAX_READ_CHARS = 60_000

/** 单行最长字符数。压缩产物的单行可能高达几十万字符，必须截断。 */
const MAX_LINE_CHARS = 2_000

/** 行号前缀宽度：按总行数动态对齐，便于模型引用 "第 N 行"。 */
function lineNumberWidth(totalLines: number) {
  return Math.max(3, String(totalLines).length)
}

function formatLineNumber(lineNumber: number, width: number) {
  return String(lineNumber).padStart(width, ' ')
}

function truncateLine(line: string) {
  if (line.length <= MAX_LINE_CHARS) return line
  const omitted = line.length - MAX_LINE_CHARS
  return `${line.slice(0, MAX_LINE_CHARS)}…[${omitted} characters omitted on this line]`
}

/**
 * 从 startIndex 开始按「行数」与「字符」双预算取窗口。
 *
 * 只按行数限流不够：压缩产物/单行日志常常一行几十万字符，400 行能塞进 60 万字符。
 * 因此这里在累积过程中同时卡字符预算，命中上限就截断当前行并结束窗口。
 */
function takeLineWindow(
  lines: string[],
  startIndex: number,
  limit: number,
): { windowLines: string[]; truncatedByChars: boolean; truncatedMidLine: boolean } {
  const windowLines: string[] = []
  let chars = 0
  const hardLimit = Math.min(startIndex + limit, lines.length)

  for (let index = startIndex; index < hardLimit; index += 1) {
    const line = lines[index]
    const remaining = MAX_READ_CHARS - chars
    if (remaining <= 0) {
      return { windowLines, truncatedByChars: true, truncatedMidLine: false }
    }
    if (line.length > remaining) {
      windowLines.push(truncateLine(line.slice(0, remaining)) + '…[rest of file omitted to keep the read window bounded]')
      return { windowLines, truncatedByChars: true, truncatedMidLine: true }
    }
    windowLines.push(line)
    chars += line.length + 1
  }

  return {
    windowLines,
    truncatedByChars: hardLimit < lines.length,
    // 窗口右边界正好落在行尾（或文件结束），说明没有「半行」被截断。
    truncatedMidLine: false,
  }
}

/**
 * 去掉「行号 + 竖线」前缀。
 *
 * read_file 返回的是带行号的视图，模型很容易把 `  12| ` 一起复制进 search_replace 的
 * old_string，导致「找不到文本」并白白多花一轮。这里在匹配失败时退一步：若 old_string
 * 的每一行都带行号前缀，就整段剥掉再重试。new_string 同样处理，避免把行号写回文件。
 */
function stripLineNumberPrefixes(text: string): string | null {
  const lines = text.split('\n')
  const bodyLines = lines.filter((line) => line.trim().length > 0)
  if (!bodyLines.length) return null
  const withPrefix = bodyLines.filter((line) => /^\s*\d+\| /.test(line))
  if (withPrefix.length !== bodyLines.length) return null
  return lines.map((line) => line.replace(/^\s*\d+\| ?/, '')).join('\n')
}

export async function readProjectFile(
  workspaceRoot: string,
  rawPath: string,
  options: { offset?: number; limit?: number } = {},
): Promise<string> {
  if (!workspaceRoot?.trim()) {
    return JSON.stringify({ ok: false, error: 'No workspace root configured for this project.' }, null, 2)
  }
  let resolved: { absolutePath: string; relativePath: string }
  try {
    resolved = resolveWorkspacePath(workspaceRoot, rawPath)
  } catch (error) {
    return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2)
  }
  const { absolutePath, relativePath } = resolved
  if (!fs.existsSync(absolutePath)) {
    return JSON.stringify({ ok: false, error: `File not found: ${relativePath}` }, null, 2)
  }
  const stat = fs.statSync(absolutePath)
  if (!stat.isFile()) {
    return JSON.stringify({ ok: false, error: `Not a file: ${relativePath}` }, null, 2)
  }
  const raw = fs.readFileSync(absolutePath, 'utf-8')
  const { text } = stripBom(raw)
  const lines = text.split('\n')
  const totalLines = lines.length

  const requestedLimit = Number.isFinite(options.limit) ? Math.floor(options.limit as number) : DEFAULT_READ_LIMIT
  const limit = Math.min(MAX_READ_LIMIT, Math.max(1, requestedLimit))
  const requestedOffset = Number.isFinite(options.offset) ? Math.floor(options.offset as number) : 1
  const offset = Math.max(1, requestedOffset)
  // offset 超出文件长度时返回空窗口而不是报错：模型据此可以判断「已经读到末尾」。
  const startIndex = Math.min(offset - 1, totalLines)
  const { windowLines, truncatedByChars, truncatedMidLine } = takeLineWindow(lines, startIndex, limit)

  const truncated = truncatedByChars
  const width = lineNumberWidth(totalLines)
  const content = windowLines
    .map((line, index) => `${formatLineNumber(startIndex + index + 1, width)}| ${line}`)
    .join('\n')

  return JSON.stringify({
    ok: true,
    relative_path: relativePath,
    size: stat.size,
    total_lines: totalLines,
    offset: startIndex + 1,
    returned_lines: windowLines.length,
    truncated,
    ...(truncated
      ? {
        // 半行被截断时 next_offset 仍指向同一行，提示模型这里读到的不是完整行。
        next_offset: startIndex + windowLines.length + (truncatedMidLine ? 0 : 1),
      }
      : {}),
    content,
  }, null, 2)
}

export async function writeProjectFile(
  workspaceRoot: string,
  rawPath: string,
  content: string,
): Promise<string> {
  if (!workspaceRoot?.trim()) {
    return JSON.stringify({ ok: false, error: 'No workspace root configured for this project.' }, null, 2)
  }
  const { absolutePath, relativePath } = resolveWorkspacePath(workspaceRoot, rawPath)
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true })

  let oldContent = ''
  if (fs.existsSync(absolutePath)) {
    const raw = fs.readFileSync(absolutePath, 'utf-8')
    oldContent = normalizeToLF(stripBom(raw).text)
  }

  const newContent = normalizeToLF(content)
  fs.writeFileSync(absolutePath, newContent, 'utf-8')
  return formatFileChangeResult(relativePath, oldContent, newContent)
}

export async function searchReplaceProjectFile(
  workspaceRoot: string,
  rawPath: string,
  oldString: string,
  newString: string,
): Promise<string> {
  if (!workspaceRoot?.trim()) {
    return JSON.stringify({ ok: false, error: 'No workspace root configured for this project.' }, null, 2)
  }
  const { absolutePath, relativePath } = resolveWorkspacePath(workspaceRoot, rawPath)
  if (!fs.existsSync(absolutePath)) {
    return JSON.stringify({ ok: false, error: `File not found: ${relativePath}` }, null, 2)
  }

  const raw = fs.readFileSync(absolutePath, 'utf-8')
  const { bom, text } = stripBom(raw)
  const oldContent = normalizeToLF(text)

  if (!oldString) {
    return JSON.stringify({ ok: false, error: 'old_string must not be empty' }, null, 2)
  }

  // read_file 返回带行号的视图，模型常把 `  12| ` 一起复制过来。
  // 先按原样匹配；失败时若整段都带行号前缀，则剥掉前缀重试（new_string 同步剥），
  // 避免因为一个展示用前缀而白白多跑一轮。
  let normalizedOld = normalizeToLF(oldString)
  let normalizedNew = normalizeToLF(newString)
  let index = oldContent.indexOf(normalizedOld)
  let strippedLineNumbers = false
  if (index === -1) {
    const strippedOld = stripLineNumberPrefixes(normalizedOld)
    const strippedNew = stripLineNumberPrefixes(normalizedNew) ?? normalizeToLF(newString).replace(/^\s*\d+\| ?/gm, '')
    if (strippedOld !== null) {
      const retryIndex = oldContent.indexOf(strippedOld)
      if (retryIndex !== -1) {
        normalizedOld = strippedOld
        normalizedNew = strippedNew
        index = retryIndex
        strippedLineNumbers = true
      }
    }
  }
  if (index === -1) {
    return JSON.stringify({
      ok: false,
      error: `Could not find old_string in ${relativePath}. The text must match exactly including whitespace. `
        + 'Tip: read_file output prefixes each line with "N| " for display only — do not include it in old_string.',
    }, null, 2)
  }

  const occurrences = oldContent.split(normalizedOld).length - 1
  if (occurrences > 1) {
    return JSON.stringify({
      ok: false,
      error: `old_string appears ${occurrences} times in ${relativePath}. Include more surrounding context to make it unique.`,
    }, null, 2)
  }

  const newContent = oldContent.slice(0, index) + normalizedNew + oldContent.slice(index + normalizedOld.length)
  if (newContent === oldContent) {
    return JSON.stringify({ ok: false, error: 'No changes made — old_string and new_string are identical.' }, null, 2)
  }

  fs.writeFileSync(absolutePath, bom + newContent, 'utf-8')
  const result = formatFileChangeResult(relativePath, oldContent, newContent)
  if (!strippedLineNumbers) return result
  return JSON.stringify({
    ...JSON.parse(result) as Record<string, unknown>,
    note: 'line-number prefixes in old_string/new_string were stripped automatically; nothing extra was written to the file.',
  }, null, 2)
}

import fs from 'node:fs'

/**
 * 文件内容缓存（按 stat 失效）。
 *
 * 背景：工具循环里 `systemPrompt()` 每一轮都会被调用一次，而它的输入来自磁盘——
 * 全局 config.json、workspace.json、每个已启用 Skill 的 SKILL.md。
 * 实测 500 轮迭代就等于 500 次 `readdirSync` + 数百次 `readFileSync`，全部同步阻塞
 * 主进程，而这些文件在一轮对话内的内容几乎不会变化。
 *
 * 失效策略：用 `mtimeMs + size + ino` 作为版本指纹。文件被本进程之外的编辑器改过时
 * mtime 会变，缓存自动失效；本进程内的写入路径会显式 `invalidateCachedFile`，
 * 避免同一毫秒内连续写入（mtime 精度不足）导致读到旧内容。
 */

interface CachedFile {
  mtimeMs: number
  size: number
  ino: number
  text: string
}

const fileCache = new Map<string, CachedFile>()

function statSignature(stat: fs.Stats) {
  return { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino }
}

/** 读取文本文件，命中缓存时直接返回上一次的内容。文件不存在或读失败时返回 null。 */
export function readTextFileCached(filePath: string): string | null {
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    fileCache.delete(filePath)
    return null
  }
  if (!stat.isFile()) {
    fileCache.delete(filePath)
    return null
  }

  const cached = fileCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
    return cached.text
  }

  try {
    const text = fs.readFileSync(filePath, 'utf-8')
    fileCache.set(filePath, { ...statSignature(stat), text })
    return text
  } catch {
    fileCache.delete(filePath)
    return null
  }
}

/**
 * 读取并解析 JSON，失败时返回 fallback。
 * JSON.parse 的开销也在缓存里省掉了：命中时直接返回上次解析出的对象引用。
 */
const jsonCache = new Map<string, { signature: string; value: unknown }>()

export function readJsonFileCached<T>(filePath: string, fallback: T): T {
  const text = readTextFileCached(filePath)
  if (text === null) {
    jsonCache.delete(filePath)
    return fallback
  }
  const stat = fileCache.get(filePath)
  const signature = stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : ''
  const cached = jsonCache.get(filePath)
  if (cached && cached.signature === signature) return cached.value as T
  try {
    const value = JSON.parse(text) as T
    jsonCache.set(filePath, { signature, value })
    return value
  } catch {
    jsonCache.delete(filePath)
    return fallback
  }
}

/** 显式失效：本进程写入文件后必须调用，绕过 mtime 精度问题。 */
export function invalidateCachedFile(filePath: string) {
  fileCache.delete(filePath)
  jsonCache.delete(filePath)
}

/** 目录的版本指纹（目录自身 mtime 在子项增删时会变）。不存在时返回 'missing'。 */
export function directorySignature(dirPath: string): string {
  try {
    const stat = fs.statSync(dirPath)
    return `${stat.mtimeMs}:${stat.ino}`
  } catch {
    return 'missing'
  }
}

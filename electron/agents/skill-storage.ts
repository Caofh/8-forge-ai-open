import fs from 'node:fs'
import path from 'node:path'
import { AgentErrors } from '../../shared/agents/errors'
import { getAgentSkillsDir } from '../app/paths'
import {
  directorySignature,
  invalidateCachedFile,
  readJsonFileCached,
  readTextFileCached,
} from './fs-cache'
import type {
  SkillCreatePayload,
  SkillDetail,
  SkillMeta,
  SkillScope,
  SkillUpdatePayload,
} from '../../shared/agents/skill-types'

const SKILL_FILE = 'SKILL.md'
const SKILL_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/
const PROJECT_SKILLS_REL = path.join('.agents', 'skills')

/**
 * 主入口路径记录的落盘位置：`<skills 根目录>/.skill-entries.json`。
 *
 * 为什么不写进 `agents/config.json`：Skill 根目录有两份（全局 `agents/skills`、
 * 项目 `.agents/skills`），同一个 skill id 可能同时存在于两边而入口路径不同；
 * 把记录放在各自根目录里，作用域天然对齐，也让项目级技能将来可以复用同一套逻辑。
 *
 * 文件名以点开头：用户打开 skills 目录时不会把它误认成一个技能目录，
 * 而 listSkills 只认目录，所以也不会被当成技能列出来。
 */
const ENTRY_MAP_FILE = '.skill-entries.json'
/** 自动探测主入口时向下搜索的最大层数：更深的目录基本不是 skill 的主入口。 */
const ENTRY_SEARCH_MAX_DEPTH = 3

export interface SkillEntryFile {
  /** 相对 skill 目录的入口路径（统一用 `/` 分隔，便于展示与持久化） */
  entryPath: string
  /** 入口文件的绝对路径 */
  absolutePath: string
}

export function isValidSkillId(id: string) {
  return SKILL_ID_PATTERN.test(id.trim())
}

export function getProjectSkillsDir(workspaceRoot: string) {
  return path.join(workspaceRoot, PROJECT_SKILLS_REL)
}

function globalSkillDir(id: string) {
  return path.join(getAgentSkillsDir(), id)
}

function skillDirInRoot(skillsRoot: string, id: string) {
  return path.join(skillsRoot, id)
}

/**
 * 把用户填的主入口路径规范化成「相对 skill 目录、用 `/` 分隔」的形式。
 *
 * 允许用户直接粘贴 `./project/deck/SKILL.md`、`project\deck\SKILL.md` 这类写法；
 * 绝对路径、含 `..` 的路径一律拒绝（否则入口可以被指到 skills 目录之外）。
 * 返回空串表示「用默认值」，由调用方回退到 SKILL.md。
 */
export function normalizeSkillEntryPath(raw?: string | null): string {
  const value = (raw ?? '').trim().replace(/\\/g, '/')
  if (!value) return ''
  if (value.startsWith('/') || /^[a-zA-Z]:\//.test(value)) return ''
  const segments = value
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.')
  if (!segments.length) return ''
  if (segments.some((segment) => segment === '..')) return ''
  return segments.join('/')
}

function isFileInsideDir(dir: string, filePath: string) {
  const resolvedDir = path.resolve(dir)
  const resolvedFile = path.resolve(filePath)
  if (resolvedFile !== resolvedDir && !resolvedFile.startsWith(`${resolvedDir}${path.sep}`)) {
    return false
  }
  try {
    return fs.statSync(resolvedFile).isFile()
  } catch {
    return false
  }
}

function entryMapPath(skillsRoot: string) {
  return path.join(skillsRoot, ENTRY_MAP_FILE)
}

/** 读取「id → 主入口相对路径」记录；文件缺失 / 损坏都当作空记录。 */
function readEntryMap(skillsRoot: string): Record<string, string> {
  const raw = readJsonFileCached<unknown>(entryMapPath(skillsRoot), {})
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') continue
    const normalized = normalizeSkillEntryPath(value)
    if (normalized) result[key] = normalized
  }
  return result
}

function writeEntryMap(skillsRoot: string, map: Record<string, string>) {
  const file = entryMapPath(skillsRoot)
  if (!Object.keys(map).length) {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      // 删不掉不影响后续读取（空记录写回后内容本来就等价）
    }
    invalidateCachedFile(file)
    return
  }
  fs.mkdirSync(skillsRoot, { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(map, null, 2)}\n`, 'utf-8')
  invalidateCachedFile(file)
}

interface DetectedEntry {
  entryPath: string | null
  /** 扫描过程中碰到的目录及其当时的时间戳指纹，用于判定缓存是否仍然有效。 */
  visited: Array<{ dir: string; signature: string }>
}

const detectedEntryCache = new Map<string, DetectedEntry>()

/**
 * 在 skill 目录里自动找一份 SKILL.md（广度优先，越浅越优先）。
 *
 * 兜底场景：用户从第三方仓库下载的 skill 可能把主入口放在 `project/deck/SKILL.md`
 * 这样的深层目录里，根目录并没有 SKILL.md。此时至少让它在列表里可见，
 * 用户再按需把主入口改成准确的路径。
 */
function detectEntryFile(dir: string): string | null {
  // listSkills 每轮都会问一次「这个目录的入口在哪」；入口不在根目录时要逐层扫，
  // 逐轮重复扫描太贵。这里缓存扫描结果，但用「扫描过的每个目录的指纹」校验，
  // 深层目录里新增文件也能让缓存失效（只看根目录 mtime 会漏掉这种情况）。
  const cached = detectedEntryCache.get(dir)
  if (cached && cached.visited.every((item) => directorySignature(item.dir) === item.signature)) {
    return cached.entryPath
  }

  const visited: DetectedEntry['visited'] = []
  const entryPath = searchEntryFile(dir, visited)
  if (detectedEntryCache.size > 256) detectedEntryCache.clear()
  detectedEntryCache.set(dir, { entryPath, visited })
  return entryPath
}

function searchEntryFile(dir: string, visited: DetectedEntry['visited']): string | null {
  const queue: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }]
  while (queue.length) {
    const current = queue.shift()!
    visited.push({ dir: current.dir, signature: directorySignature(current.dir) })
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    if (entries.some((entry) => entry.isFile() && entry.name === SKILL_FILE)) {
      const absolute = path.join(current.dir, SKILL_FILE)
      return path.relative(dir, absolute).split(path.sep).join('/')
    }
    if (current.depth >= ENTRY_SEARCH_MAX_DEPTH) continue
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      // 隐藏目录（.git 等）与依赖目录不可能放主入口，扫进去只是拖慢列表
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 })
    }
  }
  return null
}

/**
 * 解析某个 skill 的主入口文件，优先级：
 *  1. 用户配置的主入口路径（存在即用）；
 *  2. skill 目录根下的 `SKILL.md`（默认值）；
 *  3. 目录内自动搜到的那一份 `SKILL.md`。
 *
 * 三者都不存在时返回 null（等于「这个目录不是技能」），与改动前「缺 SKILL.md 就不算技能」一致。
 */
export function resolveSkillEntryFile(skillsRoot: string, id: string): SkillEntryFile | null {
  const dir = skillDirInRoot(skillsRoot, id)
  const root = skillsRoot.trim()
  if (!root) return null

  const configured = readEntryMap(root)[id]
  const candidates: string[] = []
  if (configured) candidates.push(configured)
  candidates.push(SKILL_FILE)

  const tried = new Set<string>()
  for (const candidate of candidates) {
    if (tried.has(candidate)) continue
    tried.add(candidate)
    const absolutePath = path.join(dir, candidate)
    if (isFileInsideDir(dir, absolutePath)) {
      return { entryPath: candidate, absolutePath }
    }
  }

  const detected = detectEntryFile(dir)
  if (!detected) return null
  return { entryPath: detected, absolutePath: path.join(dir, detected) }
}

/**
 * 更新一个 skill 的主入口路径。
 *
 * - 传空串 / 只传 `./` 视为「恢复默认」，即删掉这条记录、回退到根目录 SKILL.md；
 * - 只要文件不存在就报错，而不是把错误路径存下来 —— 存下来会让这个技能从列表里消失，
 *   用户反而没法再改回来。
 */
export function setSkillEntryPath(skillsRoot: string, id: string, rawEntryPath: string): SkillEntryFile {
  const root = skillsRoot.trim()
  const skillId = id.trim()
  const dir = skillDirInRoot(root, skillId)
  if (!root || !isValidSkillId(skillId) || !fs.existsSync(dir)) {
    throw new Error(AgentErrors.SKILL_NOT_FOUND)
  }

  const map = readEntryMap(root)
  const trimmedRaw = (rawEntryPath ?? '').trim()
  const normalized = normalizeSkillEntryPath(trimmedRaw)
  if (!normalized) {
    // 填了内容却规范化成空串 = 非法路径（绝对路径 / 含 `..`），不能当成「恢复默认」静默吞掉
    if (trimmedRaw) throw new Error(`${AgentErrors.SKILL_ENTRY_NOT_FOUND}:${trimmedRaw}`)
    if (skillId in map) {
      delete map[skillId]
      writeEntryMap(root, map)
    }
    const fallback = resolveSkillEntryFile(root, skillId)
    if (!fallback) throw new Error(`${AgentErrors.SKILL_ENTRY_NOT_FOUND}:${SKILL_FILE}`)
    return fallback
  }

  if (!isFileInsideDir(dir, path.join(dir, normalized))) {
    throw new Error(`${AgentErrors.SKILL_ENTRY_NOT_FOUND}:${normalized}`)
  }

  // 改成根目录 SKILL.md = 与默认值相同，不必留记录（也让文件保持干净）
  if (normalized === SKILL_FILE) {
    if (skillId in map) {
      delete map[skillId]
      writeEntryMap(root, map)
    }
  } else {
    map[skillId] = normalized
    writeEntryMap(root, map)
  }
  // 目录指纹会随记录文件变化，主动清一次，免得同毫秒写入读到旧列表
  skillEntriesCache.delete(root)
  detectedEntryCache.delete(dir)
  return { entryPath: normalized, absolutePath: path.join(dir, normalized) }
}

/** 删除技能时顺手清掉它的主入口记录，避免同 id 重装后仍指向旧路径。 */
export function forgetSkillEntryPath(skillsRoot: string, id: string) {
  const root = skillsRoot.trim()
  if (!root) return
  const map = readEntryMap(root)
  if (!(id in map)) return
  delete map[id]
  writeEntryMap(root, map)
}

export function parseSkillMarkdown(content: string) {
  const trimmed = content.replace(/^\uFEFF/, '').trim()
  const match = trimmed.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/)

  if (!match) {
    return { name: '', description: '', body: trimmed }
  }

  const frontmatter = match[1]
  const body = (match[2] ?? '').trim()
  const name = frontmatter.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? ''
  const description = frontmatter.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? ''

  return { name, description, body }
}

export function serializeSkillMarkdown(name: string, description: string, body: string) {
  const safeName = name.trim() || 'untitled-skill'
  const safeDescription = description.trim() || safeName
  const trimmedBody = body.trim()
  const content = trimmedBody || `# ${safeName}\n\nWrite skill instructions here.`
  return `---\nname: ${safeName}\ndescription: ${safeDescription}\n---\n\n${content}\n`
}

function readSkillMetaInRoot(skillsRoot: string, id: string, scope?: SkillScope): SkillMeta | null {
  const entry = resolveSkillEntryFile(skillsRoot, id)
  if (!entry) return null

  try {
    // 走 stat 指纹缓存：一次工具循环最多 120 轮，每轮都会重建 system prompt，
    // 而 SKILL.md 在同一轮对话里几乎不会变。
    const content = readTextFileCached(entry.absolutePath)
    if (content === null) return null
    const parsed = parseSkillMarkdown(content)
    return {
      id,
      name: parsed.name.trim() || id,
      description: parsed.description.trim(),
      scope,
      entryPath: entry.entryPath,
    }
  } catch {
    return null
  }
}

/**
 * 目录项缓存：只缓存 readdir 的结果（目录 mtime 变化即失效）。
 *
 * 注意**不能**连 SkillMeta 一起缓存：编辑某个 SKILL.md 不会改变其父目录的 mtime，
 * 那样会让「改完 skill 描述但目录列表没刷新」的脏数据一直生效。这里只省掉
 * readdirSync，元信息仍由 readTextFileCached 逐文件按 stat 校验，正确性不受影响。
 */
const skillEntriesCache = new Map<string, { signature: string; entries: string[] }>()

function listSkillEntryNames(skillsRoot: string): string[] {
  const signature = directorySignature(skillsRoot)
  const cached = skillEntriesCache.get(skillsRoot)
  if (cached && cached.signature === signature) return cached.entries

  const entries = fs.readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
  skillEntriesCache.set(skillsRoot, { signature, entries })
  return entries
}

function listSkillsInRoot(skillsRoot: string, scope?: SkillScope): SkillMeta[] {
  if (!fs.existsSync(skillsRoot)) {
    skillEntriesCache.delete(skillsRoot)
    return []
  }

  return listSkillEntryNames(skillsRoot)
    .map((name) => readSkillMetaInRoot(skillsRoot, name, scope))
    .filter((skill): skill is SkillMeta => skill !== null)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
}

function getSkillInRoot(skillsRoot: string, id: string, scope?: SkillScope): SkillDetail | null {
  const entry = resolveSkillEntryFile(skillsRoot, id)
  if (!entry) return null

  const content = readTextFileCached(entry.absolutePath)
  if (content === null) return null
  const parsed = parseSkillMarkdown(content)
  return {
    id,
    name: parsed.name.trim() || id,
    description: parsed.description.trim(),
    content,
    scope,
    entryPath: entry.entryPath,
  }
}

export function listSkills(): SkillMeta[] {
  return listSkillsInRoot(getAgentSkillsDir(), 'global')
}

export function listProjectSkills(workspaceRoot: string): SkillMeta[] {
  const root = workspaceRoot.trim()
  if (!root) return []
  return listSkillsInRoot(getProjectSkillsDir(root), 'project')
}

export function getSkill(id: string): SkillDetail | null {
  return getSkillInRoot(getAgentSkillsDir(), id, 'global')
}

export function getProjectSkill(workspaceRoot: string, id: string): SkillDetail | null {
  const root = workspaceRoot.trim()
  if (!root) return null
  return getSkillInRoot(getProjectSkillsDir(root), id, 'project')
}

/** 全局 skill 的主入口路径设置（渲染层「主入口」输入框保存时走这里）。 */
export function updateSkillEntryPath(id: string, entryPath: string): SkillDetail {
  const skillId = id.trim()
  setSkillEntryPath(getAgentSkillsDir(), skillId, entryPath)
  const detail = getSkill(skillId)
  if (!detail) throw new Error(AgentErrors.SKILL_NOT_FOUND)
  return detail
}

export function createSkill(payload: SkillCreatePayload): SkillDetail {
  const id = payload.id.trim()
  if (!isValidSkillId(id)) {
    throw new Error(AgentErrors.SKILL_ID_INVALID)
  }
  if (fs.existsSync(globalSkillDir(id))) {
    throw new Error(AgentErrors.SKILL_ALREADY_EXISTS)
  }

  const name = payload.name.trim() || id
  const description = payload.description.trim() || name
  const body = payload.content?.trim() ?? `# ${name}\n\nWrite skill instructions here.`
  const content = serializeSkillMarkdown(name, description, body)

  fs.mkdirSync(globalSkillDir(id), { recursive: true })
  const file = path.join(globalSkillDir(id), SKILL_FILE)
  fs.writeFileSync(file, content, 'utf-8')
  invalidateCachedFile(file)

  return { id, name, description, content, scope: 'global', entryPath: SKILL_FILE }
}

/**
 * 保存技能内容：写回它当前生效的主入口文件（不一定是根目录 SKILL.md）。
 *
 * 第三方 skill 的主入口可能在子目录里，如果这里固定写 SKILL.md，
 * 界面上看到的内容与实际生效的文件就会分裂成两份。
 */
export function updateSkill(payload: SkillUpdatePayload): SkillDetail {
  const id = payload.id.trim()
  const entry = resolveSkillEntryFile(getAgentSkillsDir(), id)
  if (!entry) {
    throw new Error(AgentErrors.SKILL_NOT_FOUND)
  }

  const name = payload.name.trim() || id
  const description = payload.description.trim()
  const parsed = parseSkillMarkdown(payload.content)
  const body = parsed.body || payload.content.trim()
  const content = serializeSkillMarkdown(name, description, body)

  fs.writeFileSync(entry.absolutePath, content, 'utf-8')
  invalidateCachedFile(entry.absolutePath)
  return { id, name, description, content, scope: 'global', entryPath: entry.entryPath }
}

export function deleteSkill(id: string) {
  const dir = globalSkillDir(id)
  if (!fs.existsSync(dir)) {
    throw new Error(AgentErrors.SKILL_NOT_FOUND)
  }
  fs.rmSync(dir, { recursive: true, force: true })
  invalidateCachedFile(path.join(dir, SKILL_FILE))
  forgetSkillEntryPath(getAgentSkillsDir(), id)
}

/**
 * 删除项目级 Skill：只动项目自己的 `.agents/skills/<id>` 目录。
 *
 * 与全局删除分离的原因：项目目录可能由用户手工维护、甚至被 git 跟踪，
 * 这里必须严格限定在项目根下的 skills 目录内，不能误删到全局目录。
 */
export function deleteProjectSkill(workspaceRoot: string, id: string) {
  const root = workspaceRoot.trim()
  if (!root) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
  // 目录名来自渲染层，必须校验：否则 `../../..` 之类的 id 会把删除操作带出 skills 目录
  if (!isValidSkillId(id)) throw new Error(AgentErrors.SKILL_NOT_FOUND)

  const dir = path.join(getProjectSkillsDir(root), id)
  if (!fs.existsSync(dir)) {
    throw new Error(AgentErrors.SKILL_NOT_FOUND)
  }
  fs.rmSync(dir, { recursive: true, force: true })
  invalidateCachedFile(path.join(dir, SKILL_FILE))
  forgetSkillEntryPath(getProjectSkillsDir(root), id)
  // 目录级缓存以 mtime 判定失效，删目录本身会改变 mtime，但仍主动清一次，避免同毫秒内的残留
  skillEntriesCache.delete(getProjectSkillsDir(root))
}

export function getSkillsDirPath() {
  return getAgentSkillsDir()
}

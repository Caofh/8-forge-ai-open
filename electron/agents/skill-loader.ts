import fs from 'node:fs'
import path from 'node:path'
import { loadAgentConfig } from './storage'
import { listProjects } from './project-storage'
import {
  getProjectSkillsDir,
  getProjectSkill,
  getSkill,
  getSkillsDirPath,
  listProjectSkills,
  listSkills,
  parseSkillMarkdown,
  resolveSkillEntryFile,
} from './skill-storage'
import type { SkillPromptSlice } from '../../shared/agents/skill-types'
import { directorySignature } from './fs-cache'

/**
 * 模型看到的 `Path:` 必须指向**真正生效的主入口文件**。
 *
 * 第三方 skill 的 SKILL.md 可能在子目录里（用户也可以在设置里改这个路径），
 * 如果这里还硬拼 `<id>/SKILL.md`，模型按目录去读会读不到文件。
 * 入口解析失败（目录已消失等）时退回默认路径，保持与改动前一致的兜底行为。
 */
function skillPath(scope: SkillPromptSlice['scope'], id: string, workspaceRoot?: string) {
  if (scope === 'project' && workspaceRoot?.trim()) {
    const root = getProjectSkillsDir(workspaceRoot.trim())
    return resolveSkillEntryFile(root, id)?.absolutePath ?? path.join(root, id, 'SKILL.md')
  }
  const root = getSkillsDirPath()
  return resolveSkillEntryFile(root, id)?.absolutePath ?? path.join(root, id, 'SKILL.md')
}

function detailToSlice(
  id: string,
  name: string,
  description: string,
  content: string,
  scope: SkillPromptSlice['scope'],
  workspaceRoot?: string,
): SkillPromptSlice {
  const parsed = parseSkillMarkdown(content)
  return {
    id,
    scope,
    path: skillPath(scope, id, workspaceRoot),
    name: parsed.name.trim() || name,
    description: parsed.description.trim() || description,
    body: parsed.body.trim() || content.trim(),
  }
}

function metaToSlice(
  id: string,
  name: string,
  description: string,
  scope: SkillPromptSlice['scope'],
  workspaceRoot?: string,
): SkillPromptSlice {
  return {
    id,
    scope,
    path: skillPath(scope, id, workspaceRoot),
    name: name.trim() || id,
    description: description.trim(),
    body: '',
  }
}

function loadGlobalEnabledSkillSlices(): SkillPromptSlice[] {
  const config = loadAgentConfig()
  const enabledIds = config.enabledSkillIds ?? []
  if (!enabledIds.length) return []

  const knownIds = new Set(listSkills().map((skill) => skill.id))
  const slices: SkillPromptSlice[] = []

  for (const id of enabledIds) {
    if (!knownIds.has(id)) continue
    const skill = getSkill(id)
    if (!skill) continue
    slices.push(detailToSlice(skill.id, skill.name, skill.description, skill.content, 'global'))
  }

  return slices
}

function resolveProjectByRoot(workspaceRoot: string) {
  const root = workspaceRoot.trim()
  if (!root) return null
  const resolved = path.resolve(root)
  return getProjectByRoot(resolved)
}

function getProjectByRoot(resolvedRoot: string) {
  return listProjects().find((project) => {
    if (!project.rootPath?.trim()) return false
    return path.resolve(project.rootPath) === resolvedRoot
  }) ?? null
}

function loadProjectSkillSlices(workspaceRoot: string): SkillPromptSlice[] {
  const root = workspaceRoot.trim()
  if (!root) return []

  const project = resolveProjectByRoot(root)
  const enabledIds = project?.enabledSkillIds ?? []
  if (!enabledIds.length) return []

  const knownIds = new Set(listProjectSkills(root).map((skill) => skill.id))
  const slices: SkillPromptSlice[] = []

  for (const id of enabledIds) {
    if (!knownIds.has(id)) continue
    const skill = getProjectSkill(root, id)
    if (!skill) continue
    slices.push(detailToSlice(skill.id, skill.name, skill.description, skill.content, 'project', root))
  }

  return slices
}

/**
 * 结果 memo：把「catalog / 命中的切片」按输入指纹缓存。
 *
 * skill-loader 的产物会被拼成 system prompt 的一段，而 system prompt 每轮都要重建。
 * 底层文件读取已由 skill-storage + fs-cache 做了 stat 缓存，这里再省掉一层
 * 「遍历 + 组装字符串」的开销。指纹包含：工作区根、启用 id 列表、技能目录指纹。
 */
/** 单个文件的 stat 指纹（不存在时 'missing'）。用于判定 SKILL.md 内容是否变化。 */
function fileSignature(filePath: string): string {
  try {
    const stat = fs.statSync(filePath)
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return 'missing'
  }
}

/**
 * 结果 memo 的指纹。
 *
 * 必须包含每个 SKILL.md 的 stat 指纹：目录 mtime 在「编辑文件内容」时不会变，
 * 只用目录指纹会让改完 skill 正文后的缓存一直不失效。这里每轮最多做 N 次 stat
 * （N = 启用的 skill 数），相比原来的「readdir + 全量读文件 + 解析」仍是数量级下降。
 */
function catalogFingerprint(workspaceRoot: string | undefined, enabledIds: string[]): string {
  const root = workspaceRoot?.trim() ?? ''
  const globalDir = getSkillsDirPath()
  const projectDir = root ? getProjectSkillsDir(root) : ''
  const fileSignatures: string[] = []
  for (const rawId of enabledIds) {
    if (!rawId || rawId === '::') continue
    const id = rawId.trim()
    if (!id) continue
    // 入口文件不一定是根目录 SKILL.md（主入口可配置），指纹必须指向真正生效的那个文件。
    const globalFile = resolveSkillEntryFile(globalDir, id)?.absolutePath
      ?? path.join(globalDir, id, 'SKILL.md')
    const projectFile = projectDir
      ? (resolveSkillEntryFile(projectDir, id)?.absolutePath ?? path.join(projectDir, id, 'SKILL.md'))
      : ''
    fileSignatures.push(
      `g:${id}:${fileSignature(globalFile)}`,
      projectFile ? `p:${id}:${fileSignature(projectFile)}` : '',
    )
  }
  return [
    root,
    enabledIds.join(','),
    directorySignature(globalDir),
    projectDir ? directorySignature(projectDir) : 'no-project',
    fileSignatures.join('|'),
  ].join('#')
}

/** 目录 mtime 变了就重建；同一轮对话内命中缓存，只做一次 std::stat。 */
const catalogSliceCache = new Map<string, { fingerprint: string; slices: SkillPromptSlice[] }>()
const enabledSliceCache = new Map<string, { fingerprint: string; slices: SkillPromptSlice[] }>()

function rememberSlices(
  cache: Map<string, { fingerprint: string; slices: SkillPromptSlice[] }>,
  cacheKey: string,
  fingerprint: string,
  slices: SkillPromptSlice[],
) {
  // 只保留最近的少量条目，避免随「工作区切换」无限增长。
  if (cache.size > 24) cache.clear()
  cache.set(cacheKey, { fingerprint, slices })
  return slices
}

export function loadEnabledSkillSlices(workspaceRoot?: string): SkillPromptSlice[] {
  const root = workspaceRoot?.trim() ?? ''
  const enabledIds = loadEnabledSkillIds(root)
  const cacheKey = `slices::${root}`
  const fingerprint = catalogFingerprint(workspaceRoot, enabledIds)
  const cached = enabledSliceCache.get(cacheKey)
  if (cached && cached.fingerprint === fingerprint) return cached.slices

  const projectSlices = loadProjectSkillSlices(root)
  const projectIds = new Set(projectSlices.map((slice) => slice.id))
  const globalSlices = loadGlobalEnabledSkillSlices().filter((slice) => !projectIds.has(slice.id))
  return rememberSlices(enabledSliceCache, cacheKey, fingerprint, [...projectSlices, ...globalSlices])
}

/** 当前生效的启用 Skill id（项目级 + 全局），用于计算缓存指纹。 */
function loadEnabledSkillIds(workspaceRoot: string): string[] {
  const project = workspaceRoot ? resolveProjectByRoot(workspaceRoot) : null
  const projectIds = project?.enabledSkillIds ?? []
  const globalIds = loadAgentConfig().enabledSkillIds ?? []
  return [...projectIds, '::', ...globalIds]
}

function loadGlobalEnabledSkillCatalog(): SkillPromptSlice[] {
  const config = loadAgentConfig()
  const enabledIds = config.enabledSkillIds ?? []
  if (!enabledIds.length) return []

  const skillsById = new Map(listSkills().map((skill) => [skill.id, skill]))
  return enabledIds
    .map((id) => skillsById.get(id))
    .filter((skill): skill is NonNullable<typeof skill> => Boolean(skill))
    .map((skill) => metaToSlice(skill.id, skill.name, skill.description, 'global'))
}

function loadProjectSkillCatalog(workspaceRoot: string): SkillPromptSlice[] {
  const root = workspaceRoot.trim()
  if (!root) return []

  const project = resolveProjectByRoot(root)
  const enabledIds = project?.enabledSkillIds ?? []
  if (!enabledIds.length) return []

  const skillsById = new Map(listProjectSkills(root).map((skill) => [skill.id, skill]))
  return enabledIds
    .map((id) => skillsById.get(id))
    .filter((skill): skill is NonNullable<typeof skill> => Boolean(skill))
    .map((skill) => metaToSlice(skill.id, skill.name, skill.description, 'project', root))
}

/**
 * 加载当前启用 Skill 的轻量目录：只包含 id/name/description/path，不包含正文。
 * 这部分每轮都传给模型，帮助模型知道有哪些 Skill 以及需要时可读取的本地路径。
 */
export function loadEnabledSkillCatalog(workspaceRoot?: string): SkillPromptSlice[] {
  const root = workspaceRoot?.trim() ?? ''
  const enabledIds = loadEnabledSkillIds(root)
  const cacheKey = `catalog::${root}`
  const fingerprint = catalogFingerprint(workspaceRoot, enabledIds)
  const cached = catalogSliceCache.get(cacheKey)
  if (cached && cached.fingerprint === fingerprint) return cached.slices

  const projectSlices = loadProjectSkillCatalog(root)
  const projectIds = new Set(projectSlices.map((slice) => slice.id))
  const globalSlices = loadGlobalEnabledSkillCatalog().filter((slice) => !projectIds.has(slice.id))
  return rememberSlices(catalogSliceCache, cacheKey, fingerprint, [...projectSlices, ...globalSlices])
}

function normalizeForMatch(text: string) {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

function extractQuotedTriggers(text: string): string[] {
  const triggers: string[] = []
  for (const match of text.matchAll(/[「“\"]([^」”\"]{2,40})[」”\"]/g)) {
    triggers.push(match[1])
  }
  return triggers
}

function extractListTriggers(text: string): string[] {
  const triggers: string[] = []
  const section = text.match(/(?:触发关键字|触发词|匹配规则|关键字)[\s\S]{0,800}/)
  if (!section) return triggers

  for (const line of section[0].split(/\r?\n/)) {
    const item = line.match(/^\s*[-*]\s+(.+)$/)?.[1]?.trim()
    if (!item) continue
    const cleaned = item.replace(/[`*_]/g, '').trim()
    if (cleaned.length >= 2 && cleaned.length <= 40) triggers.push(cleaned)
  }

  return triggers
}

function extractNameParts(skill: SkillPromptSlice): string[] {
  return [skill.id, skill.name]
    .flatMap((value) => value.split(/[-_\s/]+/))
    .map((value) => value.trim())
    .filter((value) => value.length >= 3)
}

function skillMatchesInput(skill: SkillPromptSlice, input: string): boolean {
  const normalizedInput = normalizeForMatch(input)
  if (!normalizedInput) return false

  const candidates = new Set<string>()
  candidates.add(skill.id)
  candidates.add(skill.name)
  for (const part of extractNameParts(skill)) candidates.add(part)
  for (const trigger of extractQuotedTriggers(skill.description)) candidates.add(trigger)
  for (const trigger of extractQuotedTriggers(skill.body)) candidates.add(trigger)
  for (const trigger of extractListTriggers(skill.body)) candidates.add(trigger)

  for (const candidate of candidates) {
    const normalized = normalizeForMatch(candidate)
    if (normalized.length < 2) continue
    if (normalizedInput.includes(normalized)) return true
  }

  return false
}

/**
 * 只加载与当前用户输入匹配的 Skill 全量内容，避免每轮请求把所有启用 Skill 的正文都塞进 system prompt。
 * 匹配依据：skill id/name、description/body 里的中文引号触发词，以及“触发关键字”等列表项。
 */
export function loadRelevantSkillSlices(workspaceRoot: string | undefined, inputText: string): SkillPromptSlice[] {
  const allSlices = loadEnabledSkillSlices(workspaceRoot)
  if (!allSlices.length) return []

  return allSlices.filter((skill) => skillMatchesInput(skill, inputText))
}

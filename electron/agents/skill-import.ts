import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { BrowserWindow, dialog } from 'electron'
import type { WebContents } from 'electron'
import { AgentErrors } from '../../shared/agents/errors'
import { getAgentSkillsDir } from '../app/paths'
import { invalidateCachedFile } from './fs-cache'
import { loadAgentConfig, saveAgentConfig } from './storage'
import { forgetSkillMarketVersion } from './skill-market'
import { isValidSkillId, parseSkillMarkdown, forgetSkillEntryPath, setSkillEntryPath } from './skill-storage'
import {
  detectSingleTopDirectory,
  extractZipEntries,
  findSkillEntryName,
  readZipEntries,
  stripCommonSkillRoot,
} from './zip-extract'
import type {
  SkillImportResult,
  SkillMeta,
  SkillPackagePreview,
  SkillScope,
} from '../../shared/agents/skill-types'

/**
 * 「导入本地 Skill 压缩包」。
 *
 * 与插件市场的在线安装（skill-market.ts）用的是同一套 zip 读取 / 解包逻辑，
 * 差别只在包从哪来：那边是下载线上地址，这边是用户从电脑里选的本地 zip。
 *
 * 落盘策略与在线安装保持一致 —— 先解到 `skills/.import-xxxx` 临时目录，校验 SKILL.md 存在后
 * 再整体 rename 成正式目录：解包 / 校验失败时正式目录完全没被碰过，不会留下半个技能。
 */

const SKILL_FILE = 'SKILL.md'
/** 临时目录前缀以点开头，listSkills 只认目录且跳过点开头的项，因此不会被当成技能 */
const TEMP_DIR_PREFIX = '.import-'
/** skill id 的兜底规则：小写字母、数字、连字符；其余字符一律压成连字符 */
const ID_SANITIZE_PATTERN = /[^a-z0-9]+/g
const ID_STRIP_EDGE = /^-+|-+$/g

/**
 * 导入目标：全局 skill 落在 `agents/skills`，项目 skill 落在项目的 `.agents/skills`。
 * 两者包格式、解包与校验逻辑完全一致，差别只有根目录和元信息里的 scope。
 */
export interface SkillInstallOptions {
  /** 目标 skills 根目录；缺省为全局 `agents/skills` */
  rootDir?: string
  /** 元信息里标注的作用域，缺省 global */
  scope?: SkillScope
}

function skillsRoot() {
  return getAgentSkillsDir()
}

function resolveRoot(options?: SkillInstallOptions) {
  const root = options?.rootDir?.trim()
  return root || skillsRoot()
}

function resolveScope(options?: SkillInstallOptions): SkillScope {
  return options?.scope === 'project' ? 'project' : 'global'
}

function removeDirQuietly(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // 清理失败不该掩盖真正的错误：下次导入用随机目录名，不会撞车
  }
}

/** 把任意候选串压成合法 skill id；压不出结果时返回空串。 */
function toSkillId(candidate: string): string {
  const trimmed = candidate.trim().toLowerCase()
  if (!trimmed) return ''
  if (isValidSkillId(trimmed)) return trimmed
  const sanitized = trimmed.replace(ID_SANITIZE_PATTERN, '-').replace(ID_STRIP_EDGE, '')
  return isValidSkillId(sanitized) ? sanitized : ''
}

/**
 * 推断这个压缩包对应的 skill id，优先级：
 *  1. 包内唯一顶层目录名（最常见的打包方式：`deploy-workflow/SKILL.md`）；
 *  2. 包内 `SKILL.md` frontmatter 的 `name`（能压成合法 id 时才用；中文显示名会压成空串）；
 *  3. 压缩包文件名（`deploy-workflow.zip`）。
 * 三者都推不出来才报「包无效」。
 *
 * 目录名排在最前，是为了与项目既有约定一致 —— skill 的 id 就是它在 `agents/skills` 下的
 * 目录名（插件市场安装时也是直接拿线上 id 当目录名），这样同一个包重复导入才会落到同一个目录。
 */
function resolveSkillId(entries: ReturnType<typeof readZipEntries>, zipPath: string): string {
  const fromTopDir = toSkillId(detectSingleTopDirectory(entries))
  if (fromTopDir) return fromTopDir

  const skillEntry = entries.find((entry) => !entry.directory && entry.name === SKILL_FILE)
  if (skillEntry) {
    const parsed = parseSkillMarkdown(skillEntry.data.toString('utf-8'))
    const fromName = toSkillId(parsed.name)
    if (fromName) return fromName
  }

  const fromFileName = toSkillId(path.basename(zipPath, path.extname(zipPath)))
  if (fromFileName) return fromFileName

  throw new Error(AgentErrors.SKILL_PACKAGE_INVALID)
}

/** 读取并校验一个 zip，得到「这个包会装成什么」的全部信息（不写盘）。 */
function inspectZip(zipPath: string, rootDir: string) {
  // 路径由文件选择框给出或来自上一次预览，正常不会失效；这里仍兜一层，避免把 ENOENT 原文抛到界面上。
  const stat = fs.statSync(zipPath, { throwIfNoEntry: false })
  if (!stat?.isFile()) throw new Error(AgentErrors.SKILL_PACKAGE_INVALID)

  const rawEntries = readZipEntries(fs.readFileSync(zipPath))
  const id = resolveSkillId(rawEntries, zipPath)
  const entries = stripCommonSkillRoot(rawEntries)

  // 主入口不一定在包根目录：第三方仓库的包里 SKILL.md 可能埋在子目录里，
  // 这里按 findSkillEntryName 找到那一份，装完之后写成该 skill 的主入口路径。
  const entryName = findSkillEntryName(entries)
  if (!entryName) throw new Error(AgentErrors.SKILL_PACKAGE_INVALID)
  const skillEntry = entries.find((entry) => !entry.directory && entry.name === entryName)
  if (!skillEntry) throw new Error(AgentErrors.SKILL_PACKAGE_INVALID)
  const parsed = parseSkillMarkdown(skillEntry.data.toString('utf-8'))

  return {
    id,
    entries,
    entryPath: entryName,
    parsed,
    fileCount: entries.filter((entry) => !entry.directory).length,
    fileSize: stat.size,
    replaced: fs.existsSync(path.join(rootDir, id)),
  }
}

/**
 * 预览：用户选完 zip 后，先把包里的 skill 基本信息解析出来给弹窗确认（需求里的「先展示基本信息」）。
 *
 * 这一步只读不写：包格式不对、缺 SKILL.md 都会在这里直接报错，用户不至于点了「确认」才发现包是坏的。
 */
export function previewSkillPackage(
  zipPath: string,
  options?: SkillInstallOptions,
): SkillPackagePreview {
  const scope = resolveScope(options)
  const info = inspectZip(zipPath, resolveRoot(options))
  return {
    filePath: zipPath,
    fileName: path.basename(zipPath),
    skill: {
      id: info.id,
      name: info.parsed.name.trim() || info.id,
      description: info.parsed.description.trim(),
      scope,
      entryPath: info.entryPath,
    },
    replaced: info.replaced,
    fileCount: info.fileCount,
    fileSize: info.fileSize,
  }
}

/** 解包到 `<skills>/<id>`，返回落地后的元信息。 */
function installFromZip(
  zipPath: string,
  options?: SkillInstallOptions,
): { skill: SkillMeta; replaced: boolean } {
  const root = resolveRoot(options)
  const scope = resolveScope(options)
  const info = inspectZip(zipPath, root)
  const { id, entries, replaced } = info

  const tempDir = path.join(root, `${TEMP_DIR_PREFIX}${randomUUID()}`)
  const targetDir = path.join(root, id)
  // 同 id 目录已存在 = 用户是在升级 / 覆盖这一条，此时整体替换（与插件市场「升级」同语义）

  try {
    fs.mkdirSync(tempDir, { recursive: true })
    extractZipEntries(entries, tempDir)
    const skillFile = path.join(tempDir, ...info.entryPath.split('/'))
    if (!fs.existsSync(skillFile)) throw new Error(AgentErrors.SKILL_PACKAGE_INVALID)

    removeDirQuietly(targetDir)
    fs.renameSync(tempDir, targetDir)
    invalidateCachedFile(path.join(targetDir, ...info.entryPath.split('/')))
    // 覆盖导入的目录结构可能变了，之前配置的主入口路径不再可信，先清掉。
    forgetSkillEntryPath(root, id)
    // 主入口不在根目录时，把包里那一份的相对路径记成这个 skill 的主入口（默认根 SKILL.md 时无需记录）。
    if (info.entryPath !== SKILL_FILE) {
      setSkillEntryPath(root, id, info.entryPath)
    }
  } catch (error) {
    removeDirQuietly(tempDir)
    throw error
  }

  const content = fs.readFileSync(path.join(targetDir, ...info.entryPath.split('/')), 'utf-8')
  const installed = parseSkillMarkdown(content)
  // 覆盖安装后旧版本记录已经不代表当前内容，清掉，免得界面上还显示旧版本号
  if (replaced) forgetSkillMarketVersion(id)

  return {
    skill: {
      id,
      name: installed.name.trim() || id,
      description: installed.description.trim(),
      scope,
      entryPath: info.entryPath,
    },
    replaced,
  }
}

/**
 * 导入本地 zip 包，并把它加入全局启用列表（需求里的「直接应用」）。
 *
 * 为什么要顺带写启用列表：用户手动导入一个技能的目的就是「马上能用」，
 * 让他导完再去列表里勾一次是多余的一步。这里只**追加**，不动其他技能的启用状态。
 *
 * 传了 options.rootDir（项目级导入）时就**不动**启用列表：项目启用的 id 存在项目自己身上，
 * 由界面决定要不要立刻启用，主进程不替它做决定。
 */
export function importSkillPackage(
  zipPath: string,
  options?: SkillInstallOptions,
): SkillImportResult {
  const { skill, replaced } = installFromZip(zipPath, options)

  if (resolveScope(options) === 'project') {
    return { skill, enabledSkillIds: [], replaced }
  }

  const config = loadAgentConfig()
  const current = [...(config.enabledSkillIds ?? [])]
  const enabledSkillIds = current.includes(skill.id) ? current : [...current, skill.id]
  if (enabledSkillIds.length !== current.length) {
    saveAgentConfig({ ...config, enabledSkillIds })
  }

  return { skill, enabledSkillIds, replaced }
}

/**
 * 弹系统文件选择框让用户挑一个 skill 压缩包（取消返回 null）。
 *
 * 过滤 `.zip` 但保留「全部文件」：有些系统导出的包扩展名不规范，用户仍可能想试一次，
 * 真正的格式校验在 importSkillPackage 里做，选错了会拿到明确的报错而不是静默失败。
 */
export async function pickSkillPackageFile(sender?: WebContents | null): Promise<string | null> {
  const win = sender && !sender.isDestroyed() ? BrowserWindow.fromWebContents(sender) : null
  const options: Electron.OpenDialogOptions = {
    title: '选择要导入的 Skill 压缩包',
    filters: [
      { name: 'Skill 压缩包', extensions: ['zip'] },
      { name: '全部文件', extensions: ['*'] },
    ],
    properties: ['openFile'],
  }
  const result = win
    ? await dialog.showOpenDialog(win, options)
    : await dialog.showOpenDialog(options)
  if (result.canceled || !result.filePaths[0]) return null
  return result.filePaths[0]
}

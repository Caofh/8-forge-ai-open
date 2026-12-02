import fs from 'node:fs'
import path from 'node:path'
import type {
  LowCodePage,
  LowCodePageMeta,
  LowCodeProtocol,
} from '../../shared/lowcode/types'
import { BUILTIN_PROTOCOLS } from '../../shared/lowcode/builtin-protocols'
import { createEmptyPage, DEFAULT_PAGE_STYLE } from '../../shared/lowcode/utils'
import { getAgentsDir } from '../app/paths'

/**
 * 「AI 低代码」模块的文件存储。
 *
 * 目录结构（与工作流、skills 等并列在 agents 下，随「备份全部数据」一起被覆盖）：
 *
 *   agents/lowcode/
 *     protocols/<protocolId>.json    AI 生成的模块协议（内置协议在代码里，不落盘）
 *     pages/<pageId>.json            页面整体 JSON（含 blocks / dataSources / baseData）
 *
 * 之所以不用 SQLite：页面本身就是一份 JSON（用户的核心诉求是「页面整体由 json-schema 控制」），
 * 落成文件后可以直接拖出去给别的系统、也能被 git 管理；而这里的数据量是「几十个页面」级别，
 * 文件足够。
 */

function lowCodeDir() {
  return path.join(getAgentsDir(), 'lowcode')
}

function protocolsDir() {
  const dir = path.join(lowCodeDir(), 'protocols')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function pagesDir() {
  const dir = path.join(lowCodeDir(), 'pages')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function pageFile(id: string) {
  return path.join(pagesDir(), `${id}.json`)
}

function protocolFile(id: string) {
  return path.join(protocolsDir(), `${id}.json`)
}

function readJson<T>(file: string): T | null {
  try {
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T
  } catch {
    return null
  }
}

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8')
}

function now() {
  return new Date().toISOString()
}

/**
 * 兼容旧页面：`initActions` 是后加的字段，早期落盘的页面里没有它。
 * 这里统一补齐，避免运行时到处写 `?? []`（也防止 JSON 编辑器里看到一个缺字段的页面）。
 */
function normalizePage(page: LowCodePage): LowCodePage {
  return {
    ...page,
    baseData: page.baseData ?? {},
    initActions: page.initActions ?? [],
    // 初始化代码也是后加字段：老页面没有它，统一补空串，
    // 这样 JSON 编辑器里能看到这个字段，运行时也不用到处判 undefined
    initCode: page.initCode ?? '',
    // 外链同理：老页面没有它，补空数组，JSON 编辑器里才看得到这个字段
    externalScripts: page.externalScripts ?? [],
    externalStyles: page.externalStyles ?? [],
    dataSources: page.dataSources ?? [],
    blocks: page.blocks ?? [],
    style: page.style ?? { ...DEFAULT_PAGE_STYLE },
  }
}

/* ------------------------------------------------------------- 协议 */

/** 自定义（AI 生成 / 导入）的协议，内置协议不在这里。 */
export function listCustomProtocols(): LowCodeProtocol[] {
  const dir = protocolsDir()
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => readJson<LowCodeProtocol>(path.join(dir, entry.name)))
    .filter((item): item is LowCodeProtocol => item !== null)
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** 完整协议库 = 内置 + 自定义。顺序上前者稳定，后者按名称。 */
export function listAllProtocols(): LowCodeProtocol[] {
  return [...BUILTIN_PROTOCOLS, ...listCustomProtocols()]
}

export function getProtocol(id: string): LowCodeProtocol | null {
  const builtin = BUILTIN_PROTOCOLS.find((item) => item.id === id)
  if (builtin) return builtin
  return readJson<LowCodeProtocol>(protocolFile(id))
}

export function saveProtocol(protocol: LowCodeProtocol): LowCodeProtocol {
  // 内置协议只能由代码定义，落盘一份会让「代码改了、盘上还是旧的」变得难以察觉。
  if (protocol.builtin || BUILTIN_PROTOCOLS.some((item) => item.id === protocol.id)) {
    throw new Error('内置模块不支持覆盖保存')
  }
  const next: LowCodeProtocol = {
    ...protocol,
    builtin: false,
    version: protocol.version || 1,
  }
  writeJson(protocolFile(next.id), next)
  return next
}

export function deleteProtocol(id: string) {
  if (BUILTIN_PROTOCOLS.some((item) => item.id === id)) {
    throw new Error('内置模块不可删除')
  }
  const file = protocolFile(id)
  if (!fs.existsSync(file)) return
  fs.rmSync(file, { force: true })
}

/* ------------------------------------------------------------- 页面 */

function toPageMeta(page: LowCodePage): LowCodePageMeta {
  return {
    id: page.id,
    name: page.name,
    description: page.description,
    blockCount: page.blocks?.length ?? 0,
    updatedAt: page.updatedAt,
  }
}

export function listPages(): LowCodePageMeta[] {
  return listPageDefinitions().map(toPageMeta)
}

export function listPageDefinitions(): LowCodePage[] {
  const dir = pagesDir()
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => readJson<LowCodePage>(path.join(dir, entry.name)))
    .filter((page): page is LowCodePage => page !== null)
    .map(normalizePage)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export function getPage(id: string): LowCodePage | null {
  const page = readJson<LowCodePage>(pageFile(id))
  return page ? normalizePage(page) : null
}

export function createPage(name: string): LowCodePage {
  const page = createEmptyPage(name.trim() || '未命名页面')
  savePage(page)
  return page
}

/**
 * 保存页面。
 *
 * 保留入参里的 `id` / `createdAt`（页面重命名等操作都走这条路），
 * 只刷新 `updatedAt`；`blocks` / `dataSources` / `baseData` 原样落盘 ——
 * 页面就是这些字段的完整快照，不存在「部分更新」。
 */
export function savePage(page: LowCodePage): LowCodePage {
  const trimmedName = (page.name ?? '').trim()
  if (!trimmedName) throw new Error('页面名称不能为空')
  const existing = getPage(page.id)
  const next: LowCodePage = normalizePage({
    ...page,
    name: trimmedName,
    createdAt: existing?.createdAt ?? page.createdAt ?? now(),
    updatedAt: now(),
  })
  writeJson(pageFile(next.id), next)
  return next
}

export function deletePage(id: string) {
  const file = pageFile(id)
  if (!fs.existsSync(file)) return
  fs.rmSync(file, { force: true })
}

/** 页面 JSON 的落盘目录，给「导出」提示用 */
export function getLowCodeStorageInfo() {
  return {
    dir: lowCodeDir(),
    pagesDir: pagesDir(),
    protocolsDir: protocolsDir(),
  }
}

import fs from 'node:fs'
import path from 'node:path'
import { getSharedResourcesDir } from '../app/paths'
import type {
  ProjectResourceCreatePayload,
  ProjectResourceDetail,
  ProjectResourceDownload,
  ProjectResourceMeta,
  ProjectResourceUpdatePayload,
} from '../../shared/agents/resource-types'

const MAX_EDITABLE_BYTES = 2 * 1024 * 1024
const RESOURCE_METADATA_FILE = '.resource-meta.json'
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonc', '.yaml', '.yml', '.xml', '.csv', '.tsv',
  '.html', '.htm', '.css', '.scss', '.less', '.js', '.jsx', '.ts', '.tsx', '.vue', '.svelte',
  '.py', '.java', '.go', '.rs', '.c', '.h', '.cpp', '.hpp', '.sh', '.zsh', '.fish', '.sql',
  '.env', '.ini', '.conf', '.config', '.toml', '.properties', '.log', '.svg',
])

/**
 * 项目资源按运行环境保存在应用根目录的 resources 下，并通过 projectId 子目录隔离：
 * 正式环境为 ~/8-forge-ai/resources，开发环境为 ~/8-forge-ai-dev/resources。
 * 不使用项目工作区路径，避免项目改名后产生不同资源目录。
 */
export function getProjectResourcesDir(projectId: string) {
  const normalizedProjectId = projectId.trim()
  if (!normalizedProjectId) throw new Error('项目 ID 不能为空')
  if (!/^[a-zA-Z0-9_-]+$/.test(normalizedProjectId)) throw new Error('项目 ID 无效')
  return path.join(getSharedResourcesDir(), normalizedProjectId)
}

function ensureResourcesDir(projectId: string) {
  const root = getProjectResourcesDir(projectId)
  fs.mkdirSync(root, { recursive: true })
  return root
}

function normalizeResourceName(value: string) {
  const name = path.basename(value.trim())
  if (!name || name === '.' || name === '..' || name.startsWith('.')) {
    throw new Error('资源文件名不能为空，且不能以点开头')
  }
  if (name !== value.trim() || /[\\/:*?"<>|\0]/.test(name)) {
    throw new Error('资源文件名包含无效字符')
  }
  return name
}

function resourcePath(projectId: string, name: string) {
  return path.join(getProjectResourcesDir(projectId), normalizeResourceName(name))
}

interface ProjectResourceMetadataEntry {
  description: string
  contentEditable: boolean
}

type ProjectResourceMetadata = Record<string, ProjectResourceMetadataEntry>

function metadataPath(projectId: string) {
  return path.join(getProjectResourcesDir(projectId), RESOURCE_METADATA_FILE)
}

function readResourceMetadata(projectId: string): ProjectResourceMetadata {
  const file = metadataPath(projectId)
  if (!fs.existsSync(file)) return {}
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
    return Object.fromEntries(Object.entries(parsed).flatMap(([name, value]) => {
      const description = typeof value === 'object' && value !== null
        && typeof (value as { description?: unknown }).description === 'string'
        ? (value as { description: string }).description
        : ''
      const contentEditable = Boolean(
        value && typeof value === 'object'
        && (value as { contentEditable?: unknown }).contentEditable === true,
      )
      return description || contentEditable ? [[name, { description, contentEditable }]] : []
    }))
  } catch {
    return {}
  }
}

function writeResourceMetadata(projectId: string, metadata: ProjectResourceMetadata) {
  const file = metadataPath(projectId)
  const normalized = Object.fromEntries(
    Object.entries(metadata).filter(([, value]) => value.description.trim() || value.contentEditable),
  )
  if (!Object.keys(normalized).length) {
    fs.rmSync(file, { force: true })
    return
  }
  fs.writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
}

function setResourceMetadata(
  projectId: string,
  oldName: string | null,
  name: string,
  description: string,
  contentEditable?: boolean,
) {
  const metadata = readResourceMetadata(projectId)
  const previous = oldName ? metadata[oldName] : undefined
  if (oldName && oldName !== name) delete metadata[oldName]
  const normalizedDescription = description.trim()
  const nextContentEditable = contentEditable ?? previous?.contentEditable ?? false
  if (normalizedDescription || nextContentEditable) {
    metadata[name] = { description: normalizedDescription, contentEditable: nextContentEditable }
  } else {
    delete metadata[name]
  }
  writeResourceMetadata(projectId, metadata)
}

function isEditable(name: string, size: number) {
  if (size > MAX_EDITABLE_BYTES) return false
  const extension = path.extname(name).toLowerCase()
  return TEXT_EXTENSIONS.has(extension) || !extension
}

function resourceMeta(
  filePath: string,
  metadata: ProjectResourceMetadataEntry = { description: '', contentEditable: false },
): ProjectResourceMeta {
  const stats = fs.statSync(filePath)
  const name = path.basename(filePath)
  return {
    id: name,
    name,
    description: metadata.description,
    extension: path.extname(name).replace(/^\./, '').toLowerCase(),
    size: stats.size,
    updatedAt: stats.mtime.toISOString(),
    editable: isEditable(name, stats.size),
    contentEditable: metadata.contentEditable === true,
  }
}

export function listProjectResources(projectId: string): ProjectResourceMeta[] {
  const root = ensureResourcesDir(projectId)
  const metadata = readResourceMetadata(projectId)
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
    .map((entry) => resourceMeta(path.join(root, entry.name), metadata[entry.name] ?? { description: '', contentEditable: false }))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
}

export function getProjectResource(projectId: string, id: string): ProjectResourceDetail | null {
  const file = resourcePath(projectId, id)
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null
  const metadata = readResourceMetadata(projectId)
  const meta = resourceMeta(file, metadata[path.basename(file)] ?? { description: '', contentEditable: false })
  return {
    ...meta,
    content: meta.editable ? fs.readFileSync(file, 'utf8') : null,
  }
}

function resourceMimeType(name: string) {
  const extension = path.extname(name).toLowerCase()
  const mimeTypes: Record<string, string> = {
    '.css': 'text/css',
    '.csv': 'text/csv',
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
    '.xml': 'application/xml',
    '.zip': 'application/zip',
  }
  return mimeTypes[extension] ?? 'application/octet-stream'
}

export function downloadProjectResource(projectId: string, id: string): ProjectResourceDownload | null {
  const file = resourcePath(projectId, id)
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null
  const name = path.basename(file)
  return {
    name,
    path: file,
    mimeType: resourceMimeType(name),
    data: fs.readFileSync(file).toString('base64'),
  }
}

export function copyProjectResource(projectId: string, id: string, targetDir: string): boolean {
  const source = resourcePath(projectId, id)
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
    throw new Error('项目资源不存在')
  }

  const normalizedTargetDir = targetDir.trim()
  if (!normalizedTargetDir) throw new Error('目标文件夹不能为空')
  const targetDirStat = fs.statSync(normalizedTargetDir, { throwIfNoEntry: false })
  if (!targetDirStat?.isDirectory()) throw new Error('目标文件夹不存在')

  fs.copyFileSync(source, path.join(normalizedTargetDir, path.basename(source)))
  return true
}

export function createProjectResource(
  projectId: string,
  payload: ProjectResourceCreatePayload,
): ProjectResourceDetail {
  const sourcePath = payload.sourcePath?.trim() ?? ''
  const fallbackName = sourcePath ? path.basename(sourcePath) : ''
  const name = normalizeResourceName(payload.name.trim() || fallbackName)
  const target = resourcePath(projectId, name)
  ensureResourcesDir(projectId)
  if (fs.existsSync(target)) throw new Error(`项目资源已存在：${name}`)

  if (sourcePath) {
    const stats = fs.statSync(sourcePath, { throwIfNoEntry: false })
    if (!stats?.isFile()) throw new Error('选择的资源文件不存在')
    fs.copyFileSync(sourcePath, target, fs.constants.COPYFILE_EXCL)
  } else {
    fs.writeFileSync(target, payload.content ?? '', 'utf8')
  }
  setResourceMetadata(
    projectId,
    null,
    name,
    payload.description ?? '',
    !sourcePath && ['.md', '.markdown'].includes(path.extname(name).toLowerCase()),
  )
  return getProjectResource(projectId, name)!
}

export function updateProjectResource(
  projectId: string,
  payload: ProjectResourceUpdatePayload,
): ProjectResourceDetail {
  const current = resourcePath(projectId, payload.id)
  if (!fs.existsSync(current) || !fs.statSync(current).isFile()) throw new Error('项目资源不存在')
  const name = normalizeResourceName(payload.name)
  const target = resourcePath(projectId, name)
  if (target !== current && fs.existsSync(target)) throw new Error(`项目资源已存在：${name}`)
  const existingMetadata = readResourceMetadata(projectId)[payload.id] ?? { description: '', contentEditable: false }
  const isMarkdownName = ['.md', '.markdown'].includes(path.extname(name).toLowerCase())
  if (payload.content !== undefined && !existingMetadata.contentEditable) {
    throw new Error('只有应用内新建的 Markdown 资源可以编辑内容')
  }

  if (target !== current) fs.renameSync(current, target)
  if (payload.content !== undefined) fs.writeFileSync(target, payload.content, 'utf8')
  setResourceMetadata(projectId, payload.id, name, payload.description, existingMetadata.contentEditable && isMarkdownName)
  return getProjectResource(projectId, name)!
}

export function deleteProjectResource(projectId: string, id: string) {
  const file = resourcePath(projectId, id)
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error('项目资源不存在')
  fs.rmSync(file, { force: true })
  const metadata = readResourceMetadata(projectId)
  delete metadata[id]
  writeResourceMetadata(projectId, metadata)
}

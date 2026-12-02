import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

/**
 * 极简 zip 读取 / 解包（只服务「插件市场」的 skill 压缩包）。
 *
 * 为什么不引第三方库：
 *  - 装的包是固定来源、固定结构的 skill 目录（SKILL.md + scripts/），不需要 zip64、
 *    分卷、加密、symbolic link 等能力；
 *  - 主进程走 electron-builder 打包，多引一个运行时依赖就要同步改 `files` /
 *    `asarUnpack`，一旦漏配就是「开发能装、线上装不了」；
 *  - 现有的 unzipper 只在 electron-builder 自己的依赖树里，不是本项目的直接依赖，
 *    不能当作运行时能力使用。
 *
 * 因此这里按 PKWARE 规范只读「中央目录 + 本地文件头 + deflate」这条主链路，
 * 遇到超出能力的包（zip64 / 加密 / 未知压缩算法）直接抛错，由上层给出明确提示，
 * 而不是解出半个目录。
 */

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
/** zip 结尾注释最大 65535 字节，EOCD 本身 22 字节 */
const EOCD_SEARCH_WINDOW = 0xffff + 22
/** 单个 skill 包不该这么大；上限用于挡住异常包与下载到一半的 HTML 错误页 */
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024
const MAX_ENTRY_COUNT = 5000
const MAX_TOTAL_UNCOMPRESSED_BYTES = 400 * 1024 * 1024
/** skill 目录里约定的入口文件名，用于判定包结构是否有效 */
const SKILL_FILE = 'SKILL.md'

export const ZIP_ERROR_INVALID = 'agent.errors.skillPackageInvalid'
export const ZIP_ERROR_UNSUPPORTED = 'agent.errors.skillPackageUnsupported'
export const ZIP_ERROR_TOO_LARGE = 'agent.errors.skillPackageTooLarge'

export interface ZipEntry {
  /** 包内相对路径，统一用 `/` 分隔 */
  name: string
  /** unix 权限位；压缩包未记录时为 0 */
  mode: number
  directory: boolean
  data: Buffer
}

function findEndOfCentralDirectory(buffer: Buffer) {
  const min = Math.max(0, buffer.length - EOCD_SEARCH_WINDOW)
  for (let offset = buffer.length - 22; offset >= min; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  return -1
}

/** 规范化包内路径：统一分隔符、拒绝绝对路径与 `..` 穿越。 */
function normalizeEntryName(rawName: string) {
  const unified = rawName.replace(/\\/g, '/')
  const segments = unified.split('/').filter((segment) => segment && segment !== '.')
  if (!segments.length) return ''
  if (segments.some((segment) => segment === '..')) {
    throw new Error(ZIP_ERROR_INVALID)
  }
  // 盘符 / 以 `/` 开头的绝对路径：split 后首段会是空串，已经被过滤掉，
  // 但 `C:` 这样的段仍要单独挡掉。
  if (/^[a-zA-Z]:$/.test(segments[0])) throw new Error(ZIP_ERROR_INVALID)
  return segments.join('/')
}

/**
 * 读出压缩包里所有有效条目（已解压为内存 Buffer）。
 *
 * 过滤规则与 macOS 的 `ditto` / `unzip` 保持一致：跳过 `__MACOSX/` 与
 * `._xxx` 这类 AppleDouble 元数据文件，否则解出来的 skill 目录里会多出一堆
 * 无法阅读的二进制垃圾。
 */
export function readZipEntries(buffer: Buffer): ZipEntry[] {
  if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error(ZIP_ERROR_TOO_LARGE)
  if (buffer.length < 22) throw new Error(ZIP_ERROR_INVALID)

  const eocd = findEndOfCentralDirectory(buffer)
  if (eocd < 0) throw new Error(ZIP_ERROR_INVALID)

  const entryCount = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (entryCount === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) {
    throw new Error(ZIP_ERROR_UNSUPPORTED)
  }
  if (entryCount > MAX_ENTRY_COUNT) throw new Error(ZIP_ERROR_TOO_LARGE)
  if (centralOffset + centralSize > buffer.length) throw new Error(ZIP_ERROR_INVALID)

  const entries: ZipEntry[] = []
  let totalBytes = 0
  let offset = centralOffset

  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new Error(ZIP_ERROR_INVALID)
    }

    const flags = buffer.readUInt16LE(offset + 8)
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const externalAttributes = buffer.readUInt32LE(offset + 38)
    const localOffset = buffer.readUInt32LE(offset + 42)

    const nameStart = offset + 46
    if (nameStart + nameLength > buffer.length) throw new Error(ZIP_ERROR_INVALID)
    const rawName = buffer.subarray(nameStart, nameStart + nameLength).toString('utf8')
    offset = nameStart + nameLength + extraLength + commentLength

    if (flags & 0x0001) throw new Error(ZIP_ERROR_UNSUPPORTED)
    if (compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error(ZIP_ERROR_UNSUPPORTED)
    }

    const mode = (externalAttributes >>> 16) & 0xffff
    const directory = rawName.endsWith('/') || rawName.endsWith('\\')
      || (mode & 0o170000) === 0o040000
    const name = normalizeEntryName(rawName)
    if (!name) continue
    if (name === '__MACOSX' || name.startsWith('__MACOSX/')) continue
    if (path.posix.basename(name).startsWith('._')) continue

    if (directory) {
      entries.push({ name, mode, directory: true, data: Buffer.alloc(0) })
      continue
    }

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new Error(ZIP_ERROR_INVALID)
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buffer.length) throw new Error(ZIP_ERROR_INVALID)

    const compressed = buffer.subarray(dataStart, dataEnd)
    let data: Buffer
    if (method === 0) {
      data = Buffer.from(compressed)
    } else if (method === 8) {
      data = zlib.inflateRawSync(compressed)
    } else {
      throw new Error(ZIP_ERROR_UNSUPPORTED)
    }
    // 解压后大小只在没有 data descriptor 时才可信，这里仅做上限保护。
    totalBytes += data.length
    if (totalBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) throw new Error(ZIP_ERROR_TOO_LARGE)
    if (uncompressedSize && data.length !== uncompressedSize) {
      throw new Error(ZIP_ERROR_INVALID)
    }

    entries.push({ name, mode, directory: false, data })
  }

  return entries
}

/**
 * 找到压缩包里的 skill 根目录。
 *
 * 打出来的包既可能是「SKILL.md 直接在根」，也可能是「套一层同名目录」
 * （现在线上的 feishu-send-message.zip 就是后者）。这里统一识别：所有条目共享
 * 同一个顶层目录且该目录下直接有 SKILL.md 时，剥掉这一层，让解出来的内容正好是
 * 一个 skill 目录该有的样子。找不到 SKILL.md 就当作无效包。
 *
 * 主入口允许不在根目录（第三方仓库常见 `project/deck/SKILL.md` 这种结构）：
 * 只要包内任意层级有一份 SKILL.md 就算有效包，具体那一层由 findSkillEntryName
 * 找出来，导入后写成该 skill 的主入口路径。
 */
export function stripCommonSkillRoot(entries: ZipEntry[]): ZipEntry[] {
  const hasRootSkillFile = entries.some((entry) => !entry.directory && entry.name === SKILL_FILE)
  if (hasRootSkillFile) return entries

  const files = entries.filter((entry) => !entry.directory)
  if (!files.length) throw new Error(ZIP_ERROR_INVALID)

  const firstSegments = new Set(files.map((entry) => entry.name.split('/')[0]))
  if (firstSegments.size !== 1) {
    // 顶层不止一个目录：没有可剥的公共根，是否有效交给 SKILL.md 是否存在来判定
    if (!findSkillEntryName(entries)) throw new Error(ZIP_ERROR_INVALID)
    return entries
  }
  const [prefix] = [...firstSegments]
  if (!prefix) throw new Error(ZIP_ERROR_INVALID)

  const stripped = entries
    .filter((entry) => entry.name.startsWith(`${prefix}/`))
    .map((entry) => ({ ...entry, name: entry.name.slice(prefix.length + 1) }))
    .filter((entry) => Boolean(entry.name))

  if (!findSkillEntryName(stripped)) {
    throw new Error(ZIP_ERROR_INVALID)
  }
  return stripped
}

/**
 * 在包内条目里找主入口文件，返回它相对包根目录的路径（`/` 分隔）。
 *
 * 逐层向下找、越浅越优先，与运行时 `skill-storage` 的自动探测保持同一套直觉；
 * 找不到返回空串（调用方据此判定包无效）。
 */
export function findSkillEntryName(entries: ZipEntry[]): string {
  const files = entries.filter((entry) => !entry.directory)
  const candidates = files
    .filter((entry) => entry.name.split('/').pop() === SKILL_FILE)
    .map((entry) => entry.name)
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
  return candidates[0] ?? ''
}

/**
 * 压缩包最外层如果是一个「含 SKILL.md 的目录」（SKILL.md 可以直接在它下面，
 * 也可以在它下面的任意层级），返回该目录名（用于推断 skill id）；
 * 否则返回空串（SKILL.md 直接在根、或顶层条目不止一个目录）。
 */
export function detectSingleTopDirectory(entries: ZipEntry[]): string {
  if (entries.some((entry) => !entry.directory && entry.name === SKILL_FILE)) return ''
  const files = entries.filter((entry) => !entry.directory)
  if (!files.length) return ''
  const firstSegments = new Set(files.map((entry) => entry.name.split('/')[0]))
  if (firstSegments.size !== 1) return ''
  const [prefix] = [...firstSegments]
  if (!prefix) return ''
  // 主入口可以在更深的一层（第三方仓库里常见），只要这个顶层目录内部有 SKILL.md 就算
  return entries.some((entry) => !entry.directory && entry.name.startsWith(`${prefix}/`) && entry.name.split('/').pop() === SKILL_FILE)
    ? prefix
    : ''
}

/** 把条目落到目标目录（调用方负责目标目录的创建与清理）。 */
export function extractZipEntries(entries: ZipEntry[], targetDir: string) {
  const root = path.resolve(targetDir)

  for (const entry of entries) {
    const filePath = path.resolve(root, entry.name)
    // 双保险：normalizeEntryName 已经挡过 `..`，这里再校验一次解析结果没有出目录。
    if (filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) {
      throw new Error(ZIP_ERROR_INVALID)
    }
    if (entry.directory) {
      fs.mkdirSync(filePath, { recursive: true })
      continue
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, entry.data)
    // skill 里的 scripts/*.sh 必须保留可执行位，否则装好也跑不起来。
    const permission = entry.mode & 0o777
    if (permission) {
      try {
        fs.chmodSync(filePath, permission)
      } catch {
        // chmod 失败（如 Windows / 外部卷）不应让整个安装失败
      }
    }
  }
}

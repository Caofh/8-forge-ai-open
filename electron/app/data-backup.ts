/**
 * 「备份全部数据 / 导入所有数据」的主进程编排。
 *
 * 职责划分：
 *  - 本模块：解析备份范围、弹保存/选择对话框、启动工作进程、汇总进度、落盘与替换文件；
 *  - `agents/data-backup-worker.mjs`：真实的 tar + gzip 打包与解包（独立进程，避免卡住主进程）。
 *
 * 备份范围 ＝ 应用数据目录（~/8-forge-ai，开发环境为 ~/8-forge-ai-dev）下**全部内容**，
 * 保持原有相对位置打包成一个 tar.gz，由用户自己选保存位置。仅以下内容不参与：
 *  1. sessions.sqlite 里的 `agent_session_events` 表（运行时日志）——快照只搬运
 *     agent_sessions / agent_child_sessions 两张会话表；
 *  2. sql-DB 目录下的 model-logs 库（模型调用日志，含 -wal / -shm）；
 *  3. 各 SQLite 库的 -wal / -shm：库文件本身已改为「一致性快照」（能读到 WAL 中的最新写入），
 *     再带上旧 WAL 反而会把快照改坏。
 *
 * 关于「导入」后的重启：替换 sql-DB 下的库文件时，各库的连接、以及磁盘缓存里已加载的会话，
 * 只有在应用重启后才会重新指向新文件。因此导入完成后**立即自动重启**（`app-restart.ts`），
 * 界面在这段时间保持「正在重启」蒙层；只有自动重启失败时才退回「提示用户手动重启」。
 */
import { app, BrowserWindow, dialog, type WebContents } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { getAppRootDir, isTempInstance } from './paths'
import { relaunchApp } from './app-restart'
import { agentService } from '../agents/service'
import {
  DATA_BACKUP_EXCLUDED_HINTS,
  DATA_BACKUP_FILE_EXTENSION,
  DATA_BACKUP_FORMAT_VERSION,
  DATA_BACKUP_MANIFEST_NAME,
  type DataBackupInspection,
  type DataBackupManifest,
  type DataBackupProgress,
  type DataBackupResult,
  type DataBackupScopeItem,
  type DataBackupScopeSummary,
  type DataRestoreResult,
} from '@shared/agents/data-backup'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** 备份时不参与打包的文件名前缀（模型调用日志库及其附属文件）。 */
const EXCLUDED_NAME_PREFIXES = ['model-logs']
/** SQLite 附属文件后缀：其内容已由一致性快照承载。 */
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm']
/** 应用数据根目录下不参与打包的目录（应用自身的源码仓库，不属于用户数据）。 */
const EXCLUDED_ROOT_DIRS = ['node_modules']
/** 清单条目名：解包时忽略，不参与文件替换。 */
const STAGING_META_FILE = 'entries.json'
/** 进度推送事件名。 */
const PROGRESS_CHANNEL = 'agent:data-backup-progress'
/**
 * 触发自动重启后，主进程再等一段时间才真正退出。
 *
 * 存在的意义是让「导入完成，正在重启」这层蒙层有时间渲染出来：`app.exit(0)` 会直接结束进程，
 * 退出太快用户会看到界面凭空消失，以为是闪退。
 */
const RELAUNCH_GRACE_MS = 1200

/** 备份范围条目（传给工作进程的 JSON 结构）。 */
interface BackupScopeEntry {
  name: string
  type: 'file' | 'directory' | 'symlink'
  size: number
  mode: number
  mtimeMs: number
  sourcePath?: string
  linkTarget?: string
  /** true 表示内容不走磁盘路径（由 content / base64 直接给出），不做快照 */
  skipSnapshot?: boolean
  /** 直接写入压缩包的文本内容（清单用） */
  content?: string
  /** content 的编码方式（当前只支持 base64） */
  contentEncoding?: 'base64'
}

/** 进行中的任务状态（同一时间只允许一个打包 / 解包任务）。 */
type TaskKind = 'export' | 'restore'
let runningTask: { kind: TaskKind; child: ChildProcess } | null = null

function workerPath(): string {
  // 主进程产物在 dist-electron/main 下，工作进程与其同级（打包时随 files 规则一起进 asar）。
  const candidates = [
    path.join(__dirname, 'data-backup-worker.mjs'),
    path.join(__dirname, '..', 'agents', 'data-backup-worker.mjs'),
    path.join(process.env.APP_ROOT ?? '', 'electron', 'agents', 'data-backup-worker.mjs'),
    path.join(process.env.APP_ROOT ?? '', 'dist-electron', 'agents', 'data-backup-worker.mjs'),
  ]
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  return candidates[0]
}

function appVersion(): string {
  try {
    return app.getVersion()
  } catch {
    return '0.0.0'
  }
}

function assertNotRunning(): void {
  if (runningTask) {
    throw new Error('已有备份或导入任务正在进行，请等待其完成')
  }
}

/** 备份 / 导入属于重操作：模型生成中一律拒绝，避免打包到一半数据还在变。 */
function assertAppIdle(action: string): void {
  if (agentService.hasRunningModelTask()) {
    throw new Error(`模型生成中，暂不可${action}，请等待任务完成后再试`)
  }
}

function windowForSender(sender?: WebContents | null): BrowserWindow | null {
  if (!sender || sender.isDestroyed()) return null
  return BrowserWindow.fromWebContents(sender) ?? null
}

function isExcludedName(name: string): boolean {
  if (EXCLUDED_NAME_PREFIXES.some((prefix) => name.startsWith(prefix))) return true
  if (SQLITE_SIDECAR_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true
  return false
}

/* ------------------------------ 备份范围解析 ------------------------------ */

/**
 * 递归收集应用数据目录下的全部条目（保持原有相对位置）。
 *
 * 跳过规则见文件头注释；符号链接只记链接本身（不跟随），避免把项目目录外的东西卷进来。
 */
function collectScopeEntries(rootDir: string): {
  entries: BackupScopeEntry[]
  totalBytes: number
  topLevel: DataBackupScopeItem[]
} {
  const entries: BackupScopeEntry[] = []
  const topLevel: DataBackupScopeItem[] = []
  let totalBytes = 0

  const walk = (dir: string): number => {
    let dirBytes = 0
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      console.warn('[data-backup] failed to read directory:', dir, error)
      return 0
    }

    for (const dirent of dirents) {
      const absolute = path.join(dir, dirent.name)
      const relative = path.relative(rootDir, absolute)
      if (isExcludedName(dirent.name)) continue

      let stat: fs.Stats
      try {
        stat = fs.lstatSync(absolute)
      } catch (error) {
        console.warn('[data-backup] failed to stat entry:', absolute, error)
        continue
      }

      entries.push({
        name: relative,
        type: stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'symlink' : 'file',
        size: stat.isDirectory() ? 0 : stat.size,
        mode: stat.mode & 0o777,
        mtimeMs: stat.mtimeMs,
        sourcePath: absolute,
        linkTarget: stat.isSymbolicLink() ? fs.readlinkSync(absolute) : undefined,
        skipSnapshot: !stat.isFile() && !stat.isDirectory(),
      })

      if (stat.isDirectory()) {
        dirBytes += walk(absolute)
      } else if (stat.isFile()) {
        dirBytes += stat.size
      }
    }

    return dirBytes
  }

  let dirents: fs.Dirent[] = []
  try {
    dirents = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch (error) {
    throw new Error(`无法读取应用数据目录：${rootDir}`)
  }

  for (const dirent of dirents) {
    const absolute = path.join(rootDir, dirent.name)
    if (EXCLUDED_ROOT_DIRS.includes(dirent.name)) continue
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(absolute)
    } catch {
      continue
    }
    if (stat.isDirectory()) {
      const bytes = walk(absolute)
      topLevel.push({ path: dirent.name, directory: true, bytes })
      totalBytes += bytes
    } else {
      if (isExcludedName(dirent.name)) continue
      entries.push({
        name: dirent.name,
        type: stat.isSymbolicLink() ? 'symlink' : 'file',
        size: stat.isFile() ? stat.size : 0,
        mode: stat.mode & 0o777,
        mtimeMs: stat.mtimeMs,
        sourcePath: absolute,
        linkTarget: stat.isSymbolicLink() ? fs.readlinkSync(absolute) : undefined,
        skipSnapshot: !stat.isFile(),
      })
      topLevel.push({ path: dirent.name, directory: false, bytes: stat.isFile() ? stat.size : 0 })
      totalBytes += stat.isFile() ? stat.size : 0
    }
  }

  return { entries, totalBytes, topLevel }
}

/** 备份内容速览（界面可选用的范围预览）。 */
export function getDataBackupScope(): DataBackupScopeSummary {
  const rootDir = getAppRootDir()
  const { entries, totalBytes, topLevel } = collectScopeEntries(rootDir)
  return {
    totalBytes,
    entries: entries.length,
    items: topLevel,
    excluded: [...DATA_BACKUP_EXCLUDED_HINTS],
    rootDir,
  }
}

/* ------------------------------- 工作进程调度 ------------------------------- */

/** 启动工作进程：argv[2] 为模式，argv[3] 为选项文件；进度走 fd 3。 */
function spawnWorker(
  workerMode: 'pack' | 'unpack',
  optionsPath: string,
  onMessage: (message: Record<string, unknown>) => void,
): { child: ChildProcess; done: Promise<void> } {
  const child = spawn(process.execPath, [workerPath(), workerMode, optionsPath], {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      // 用同一个 Electron 可执行文件以「纯 Node」模式运行，打包后无需依赖外部 node。
      ELECTRON_RUN_AS_NODE: '1',
    },
  })

  let stderrTail = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString()}`.slice(-4000)
  })

  let buffer = ''
  const progressStream = child.stdio[3] as NodeJS.ReadableStream | null
  progressStream?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString()
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        onMessage(JSON.parse(trimmed) as Record<string, unknown>)
      } catch {
        // 非法进度行忽略，不影响主流程
      }
    }
  })

  const done = new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(stderrTail.trim() || `备份工作进程异常退出（code=${code}）`))
    })
  })

  return { child, done }
}

/** 推送进度到渲染层（窗口已关闭时静默忽略）。 */
function emitProgress(sender: WebContents | null | undefined, payload: DataBackupProgress): void {
  if (!sender || sender.isDestroyed()) return
  try {
    sender.send(PROGRESS_CHANNEL, payload)
  } catch (error) {
    console.warn('[data-backup] failed to emit progress:', error)
  }
}

async function removeDirQuietly(target: string): Promise<void> {
  try {
    await fsp.rm(target, { recursive: true, force: true })
  } catch (error) {
    console.warn('[data-backup] failed to remove temp dir:', target, error)
  }
}

/** 校验目标卷可用空间，避免打包/解包到一半才发现磁盘不足。 */
function assertFreeSpace(dir: string, requiredBytes: number, label: string): void {
  try {
    const stats = fs.statfsSync(dir)
    const free = Number(stats.bavail) * Number(stats.bsize)
    if (free < requiredBytes) {
      const need = (requiredBytes / 1073741824).toFixed(1)
      const left = (free / 1073741824).toFixed(1)
      throw new Error(`${label}磁盘空间不足：至少需要 ${need} GB，当前可用 ${left} GB`)
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('磁盘空间不足')) throw error
    console.warn('[data-backup] failed to check free space:', error)
  }
}

async function writeJsonFile(target: string, value: unknown): Promise<void> {
  await fsp.writeFile(target, JSON.stringify(value), 'utf8')
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/* ------------------------------- 导出全部数据 ------------------------------- */

export interface ExportAllDataOptions {
  /** 用户已选定的保存路径；缺省时弹保存对话框（取消则返回 null）。 */
  filePath?: string
  sender?: WebContents | null
}

/**
 * 备份全部数据：先弹保存对话框让用户选位置，再把数据打包到该位置。
 *
 * 打包分两步（工作进程内顺序执行）：
 *  1. 对每个 SQLite 库生成「一致性快照」（会话库按保留表重建、其它库 VACUUM INTO）；
 *  2. 按目录顺序把快照与普通文件写进 tar.gz。
 * 压缩包先写到系统临时目录，收尾时再改名到用户选定路径——避免中途失败在用户目录留下半截文件。
 */
export async function exportAllData(
  options: ExportAllDataOptions = {},
): Promise<DataBackupResult | null> {
  const startedAt = Date.now()
  assertNotRunning()
  assertAppIdle('备份数据')
  if (isTempInstance()) {
    throw new Error('临时实例的数据目录是临时副本，请在主窗口中进行备份')
  }

  const sender = options.sender ?? null
  const win = windowForSender(sender)
  const rootDir = getAppRootDir()
  const defaultName = `8-forge-ai-backup-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.${DATA_BACKUP_FILE_EXTENSION}`

  let targetPath = options.filePath?.trim() ?? ''
  if (!targetPath) {
    const dialogOptions: Electron.SaveDialogOptions = {
      title: '选择备份文件保存位置',
      defaultPath: path.join(app.getPath('downloads'), defaultName),
      filters: [
        { name: '压缩备份文件', extensions: ['gz', 'tar.gz', 'tgz'] },
        { name: '全部文件', extensions: ['*'] },
      ],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    }
    const result = win
      ? await dialog.showSaveDialog(win, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)
    if (result.canceled || !result.filePath) return null
    targetPath = result.filePath
  }

  emitProgress(sender, { phase: 'preparing', percent: 0 })

  const { entries, totalBytes } = collectScopeEntries(rootDir)
  if (entries.length === 0) throw new Error('应用数据目录为空，没有可备份的内容')

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), '8-forge-backup-'))
  const snapshotDir = path.join(workDir, 'snapshots')
  const entriesPath = path.join(workDir, 'entries.json')
  const optionsPath = path.join(workDir, 'options.json')
  const archiveTempPath = path.join(workDir, `archive.${DATA_BACKUP_FILE_EXTENSION}`)

  // 打包过程会额外产生「会话快照」这份中间文件（大小接近会话数据本身），先确认临时盘放得下。
  assertFreeSpace(os.tmpdir(), totalBytes * 0.6, '备份')

  /** 写入清单条目（清单排在压缩包最前，导入前的格式校验只要解压头部即可命中）。 */
  const writeManifestEntry = (list: BackupScopeEntry[]): BackupScopeEntry => {
    const manifest: DataBackupManifest = {
      formatVersion: DATA_BACKUP_FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      appVersion: appVersion(),
      sourceRootDir: rootDir,
      entries: list.filter((entry) => !entry.name.includes('/')).map((entry) => entry.name),
      excluded: [...DATA_BACKUP_EXCLUDED_HINTS],
      uncompressedBytes: totalBytes,
      compressedBytes: 0,
    }
    const content = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8')
    return {
      name: DATA_BACKUP_MANIFEST_NAME,
      type: 'file',
      size: content.length,
      mode: 0o644,
      mtimeMs: Date.now(),
      content: content.toString('base64'),
      contentEncoding: 'base64',
      skipSnapshot: true,
    }
  }

  const manifestEntry = writeManifestEntry(entries)
  await writeJsonFile(entriesPath, [manifestEntry, ...entries])
  await writeJsonFile(optionsPath, {
    targetPath: archiveTempPath,
    entriesPath,
    snapshotDir,
    level: 6,
  })

  emitProgress(sender, { phase: 'snapshot', percent: 1, totalBytes })

  const { child, done } = spawnWorker('pack', optionsPath, (message) => {
    const type = String(message.t ?? '')
    if (type === 'prepare-start') {
      const name = String(message.name ?? '')
      const kind = String(message.kind ?? '')
      if (kind === 'sessions') {
        emitProgress(sender, { phase: 'snapshot', percent: 2, detail: 'sessions' })
      } else if (kind === 'vacuum') {
        emitProgress(sender, { phase: 'snapshot', percent: 3, detail: name })
      }
    } else if (type === 'tar-progress') {
      const doneBytes = Number(message.done ?? 0)
      const total = Number(message.total ?? 0) || totalBytes
      const ratio = total > 0 ? Math.min(1, doneBytes / total) : 0
      emitProgress(sender, {
        phase: 'compressing',
        percent: Math.max(5, Math.min(97, Math.round(5 + ratio * 92))),
        doneBytes,
        totalBytes: total,
      })
    } else if (type === 'error') {
      console.warn('[data-backup] worker reported error:', message.message)
    }
  })

  runningTask = { kind: 'export', child }

  try {
    await done
    emitProgress(sender, { phase: 'applying', percent: 98 })

    // 写到用户选定路径：跨卷 rename 会失败，退化为复制。
    await fsp.rm(targetPath, { force: true })
    try {
      await fsp.rename(archiveTempPath, targetPath)
    } catch {
      await fsp.copyFile(archiveTempPath, targetPath)
    }
    const stat = await fsp.stat(targetPath)

    emitProgress(sender, { phase: 'done', percent: 100 })
    return {
      filePath: targetPath,
      bytes: stat.size,
      uncompressedBytes: totalBytes,
      entries: entries.length,
      elapsedMs: Date.now() - startedAt,
    }
  } finally {
    runningTask = null
    await removeDirQuietly(workDir)
  }
}

/* ------------------------------- 导入所有数据 ------------------------------- */

/**
 * 读取 gzip 前若干字节并解出 tar 头部，用于「导入前」的轻量校验。
 *
 * 之所以不用完整解包来校验：几十 GB 的备份包全量解压一次要几十秒到几分钟，
 * 而 tar 的清单固定写在包的最前面，解压头部（几百字节）就足以判断来源与格式。
 */
function readArchiveHead(filePath: string, headBytes = 128 * 1024): Buffer {
  const fd = fs.openSync(filePath, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const length = Math.min(headBytes, size)
    const buffer = Buffer.alloc(length)
    fs.readSync(fd, buffer, 0, length, 0)
    return buffer
  } finally {
    fs.closeSync(fd)
  }
}

/** 解析 tar 头部（仅普通文件条目）：返回条目名与内容。 */
function parseTarHead(header: Buffer, payload: Buffer): { name: string; size: number } | null {
  if (header.length < 512) return null
  const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '')
  const sizeText = header.toString('latin1', 124, 136).replace(/\0.*$/, '').trim()
  const size = sizeText ? Number.parseInt(sizeText, 8) : 0
  if (!name || !Number.isFinite(size) || size < 0 || size > payload.length) return null
  return { name, size }
}

/** 校验所选文件是不是本功能生成的备份包，并取回清单。 */
export async function inspectDataBackup(filePath: string): Promise<DataBackupInspection> {
  const result: DataBackupInspection = { ok: false, filePath, bytes: 0 }
  let stat: fs.Stats
  try {
    stat = await fsp.stat(filePath)
  } catch {
    return { ...result, error: '所选文件不存在或无法读取' }
  }
  result.bytes = stat.size
  if (!stat.isFile()) return { ...result, error: '所选路径不是文件' }

  try {
    const head = readArchiveHead(filePath)
    if (head.length < 12 || head[0] !== 0x1f || head[1] !== 0x8b) {
      return { ...result, error: '所选文件不是 gzip 压缩包（.tar.gz）' }
    }
    // gzip 头长度取决于 FLG：FEXTRA/FNAME/FCOMMENT 会追加变长字段；本功能的包固定 10 字节。
    const flags = head[3]
    let offset = 10
    if (flags & 0x04) {
      const extraLength = head.readUInt16LE(10)
      offset = 12 + extraLength
    }
    if (flags & 0x08) offset = head.indexOf(0, offset) + 1
    if (flags & 0x10) offset = head.indexOf(0, offset) + 1
    if (flags & 0x02) offset += 2

    const inflated = zlib.inflateRawSync(head.subarray(offset), {
      finishFlush: zlib.constants.Z_SYNC_FLUSH,
    })

    let cursor = 0
    for (let guard = 0; guard < 4 && cursor + 512 <= inflated.length; guard += 1) {
      const block = inflated.subarray(cursor, cursor + 512)
      const type = block.toString('latin1', 156, 157)
      const parsed = parseTarHead(block, inflated.subarray(cursor + 512))
      if (!parsed) break

      if (type === 'x' || type === 'g') {
        cursor += 512 + Math.ceil(parsed.size / 512) * 512
        continue
      }

      if (parsed.name === DATA_BACKUP_MANIFEST_NAME) {
        const content = inflated.subarray(cursor + 512, cursor + 512 + parsed.size).toString('utf8')
        const manifest = JSON.parse(content) as DataBackupManifest
        if (manifest?.formatVersion !== DATA_BACKUP_FORMAT_VERSION) {
          return {
            ...result,
            error: `备份文件格式版本不受支持（${manifest?.formatVersion ?? '未知'}）`,
            manifest,
          }
        }
        return { ...result, ok: true, manifest }
      }
      break
    }
    return {
      ...result,
      error: `所选压缩包里没有找到 ${DATA_BACKUP_MANIFEST_NAME}，不是 8-forge-ai 的数据备份文件`,
    }
  } catch (error) {
    return {
      ...result,
      error: `备份文件解析失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** 弹文件选择对话框让用户挑备份包（取消返回 null）。 */
export async function pickDataBackupFile(sender?: WebContents | null): Promise<string | null> {
  const win = windowForSender(sender)
  const dialogOptions: Electron.OpenDialogOptions = {
    title: '选择要导入的备份文件',
    filters: [
      { name: '压缩备份文件', extensions: ['gz', 'tgz'] },
      { name: '全部文件', extensions: ['*'] },
    ],
    properties: ['openFile'],
  }
  const result = win
    ? await dialog.showOpenDialog(win, dialogOptions)
    : await dialog.showOpenDialog(dialogOptions)
  if (result.canceled || !result.filePaths[0]) return null
  return result.filePaths[0]
}

/** 解包目录里属于「元数据」而不是用户数据的文件（不参与数据替换）。 */
const STAGING_META_FILES = [STAGING_META_FILE, DATA_BACKUP_MANIFEST_NAME]

/** 解包结果里的真实顶层条目（过滤掉解包过程自身写下的元数据文件）。 */
function topLevelNamesFromStaging(stagingDir: string): string[] {
  return fs.readdirSync(stagingDir).filter((name) => !STAGING_META_FILES.includes(name))
}

/** 旧数据让位时使用的后缀前缀（恢复现场时按它识别）。 */
const PRESERVED_SUFFIX_PREFIX = '.pre-restore-'
/** 导入落盘期间写在数据目录里的进度标记（用于中断后恢复与日志排查）。 */
const RESTORE_MARKER_FILE = '.restore-in-progress.json'

interface RestoreMarker {
  suffix: string
  /** 本次要替换的顶层条目（相对数据目录） */
  names: string[]
  createdAt: string
}

/** 在数据目录上 fsync：确保「改名/新建」这些目录项真的落盘，而不是停在缓存里。 */
function syncDirectory(dir: string): void {
  let handle: number | null = null
  try {
    handle = fs.openSync(dir, 'r')
    fs.fsyncSync(handle)
  } catch (error) {
    console.warn('[data-backup] failed to fsync directory:', dir, error)
  } finally {
    if (handle !== null) {
      try {
        fs.closeSync(handle)
      } catch {
        // 忽略关闭失败
      }
    }
  }
}

/** 写入/清除「导入进行中」标记。 */
function writeRestoreMarker(rootDir: string, marker: RestoreMarker): void {
  try {
    fs.writeFileSync(path.join(rootDir, RESTORE_MARKER_FILE), JSON.stringify(marker), 'utf8')
    syncDirectory(rootDir)
  } catch (error) {
    console.warn('[data-backup] failed to write restore marker:', error)
  }
}

function clearRestoreMarkers(rootDir: string): void {
  try {
    fs.rmSync(path.join(rootDir, RESTORE_MARKER_FILE), { force: true })
  } catch (error) {
    console.warn('[data-backup] failed to clear restore marker:', error)
  }
}

/**
 * 启动时修复「导入中途退出」的现场。
 *
 * 导入的替换顺序是「先让位、后就位」，因此中断后只会有两种现场：
 *  1. 同名的新数据已就位、`<名字>.pre-restore-<时间戳>` 还在 —— 属于导入已生效的结果
 *     （只是没来得及提示用户清理），保持不动；
 *  2. 旧数据已让位、新数据还没就位 —— 数据目录里出现「有 `<名字>.pre-restore-*`、
 *     却没有 `<名字>`」，此时必须改回来，否则应用会对着空目录重建库，等于把用户数据藏起来。
 * 标记文件只用于日志定位，恢复判定一律以「目标是否存在」为准，标记丢失也不影响恢复。
 */
export function recoverInterruptedDataRestore(): void {
  const rootDir = getAppRootDir()
  let names: string[] = []
  try {
    names = fs.readdirSync(rootDir)
  } catch (error) {
    console.warn('[data-backup] failed to scan app root for interrupted restore:', error)
    return
  }

  const markerPath = path.join(rootDir, RESTORE_MARKER_FILE)
  if (fs.existsSync(markerPath)) {
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as RestoreMarker
      console.warn(
        `[data-backup] detected an interrupted import (started at ${marker.createdAt}, `
        + `${marker.names?.length ?? 0} top-level entries); restoring previous data…`,
      )
    } catch {
      console.warn('[data-backup] detected an unreadable restore marker; restoring previous data…')
    }
  }

  for (const name of names) {
    const index = name.indexOf(PRESERVED_SUFFIX_PREFIX)
    if (index <= 0) continue
    const originalName = name.slice(0, index)

    const stashed = path.join(rootDir, name)
    const target = path.join(rootDir, originalName)

    // 新数据已经就位：这次的让位目录只是「导入前的旧数据」，保留给用户清理即可。
    if (fs.existsSync(target)) continue

    try {
      fs.renameSync(stashed, target)
      syncDirectory(rootDir)
      console.warn(`[data-backup] restored data left behind by an interrupted import: ${name} -> ${originalName}`)
    } catch (error) {
      console.error('[data-backup] failed to restore data after interrupted import:', error)
    }
  }

  clearRestoreMarkers(rootDir)
}

/**
 * 导入全部数据：解包到临时目录后，用「旧数据整体让位 + 新数据就位」的方式替换。
 *
 * 关键取舍：
 *  - 解包在系统临时目录完成，全部成功后才动用户数据；中途失败一个字节都不写；
 *  - 替换前把将被覆盖的顶层条目改名成 `<名字>.pre-restore-<时间戳>`（同卷改名，秒级完成、
 *    不额外占用磁盘），失败可立刻改名还原；确认无误后由用户自行删除；
 *  - 每完成一步都在数据目录上 fsync 一次，并在「整目录已删除、旧数据尚未就位」的极短窗口
 *    留下恢复标记：万一此刻断电 / 强退，启动时 `recoverInterruptedDataRestore` 会把旧数据放回去；
 *  - 替换完成后**自动重启应用**（见文件头与 `app-restart.ts`）：库连接、git 树缓存、磁盘上的
 *    会话缓存都还指向导入前的文件，只有重启才会重新打开新数据；自动重启失败（极少数情况，
 *    例如被外部进程锁住）时把失败原因返回给界面，由用户手动重启。
 */
export async function restoreAllData(payload: {
  filePath: string
  sender?: WebContents | null
}): Promise<DataRestoreResult> {
  const startedAt = Date.now()
  assertNotRunning()
  assertAppIdle('导入数据')
  if (isTempInstance()) {
    throw new Error('临时实例的数据目录是临时副本，请在主窗口中进行导入')
  }

  const sender = payload.sender ?? null
  const rootDir = getAppRootDir()
  const inspection = await inspectDataBackup(payload.filePath)
  if (!inspection.ok || !inspection.manifest) {
    throw new Error(inspection.error || '备份文件校验失败')
  }
  const manifest = inspection.manifest

  emitProgress(sender, { phase: 'verifying', percent: 2 })

  const stagingDir = await fsp.mkdtemp(path.join(os.tmpdir(), '8-forge-restore-'))
  const optionsPath = path.join(stagingDir, 'options.json')
  await writeJsonFile(optionsPath, { archivePath: payload.filePath, stagingDir })

  // 解包需要一份与数据量相当的临时空间。
  assertFreeSpace(os.tmpdir(), manifest.uncompressedBytes * 1.1, '解包')

  let extractedFiles = 0
  let extractedBytes = 0
  /** 自动重启是否已发起；失败时由下面的 catch 改回 false 并带上原因 */
  let restartScheduled = false
  let restartError: string | undefined
  const { child, done } = spawnWorker('unpack', optionsPath, (message) => {
    const type = String(message.t ?? '')
    if (type === 'extract-progress') {
      const written = Number(message.written ?? 0)
      const ratio = manifest.uncompressedBytes > 0 ? Math.min(1, written / manifest.uncompressedBytes) : 0
      emitProgress(sender, {
        phase: 'extracting',
        percent: Math.max(3, Math.min(80, Math.round(3 + ratio * 77))),
        doneBytes: written,
        totalBytes: manifest.uncompressedBytes,
      })
    } else if (type === 'extract-entry') {
      emitProgress(sender, { phase: 'extracting', percent: 80, detail: String(message.name ?? '') })
    } else if (type === 'done') {
      extractedFiles = Number(message.files ?? 0)
      extractedBytes = Number(message.bytes ?? 0)
    }
  })

  runningTask = { kind: 'restore', child }

  try {
    await done
    emitProgress(sender, { phase: 'applying', percent: 85 })

    const stagingNames = topLevelNamesFromStaging(stagingDir)
    if (stagingNames.length === 0) throw new Error('备份包里没有可导入的数据')

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const preservedSuffix = `.pre-restore-${stamp}`
    const moved: Array<{ from: string; to: string }> = []
    const created: string[] = []

    // 落盘期间在数据目录留一个标记：万一半途断电 / 被强退，启动时能按它恢复现场。
    writeRestoreMarker(rootDir, {
      suffix: preservedSuffix,
      names: stagingNames,
      createdAt: new Date().toISOString(),
    })

    try {
      // 1. 旧数据整体让位（同卷改名，秒级完成且不额外占盘；失败立即回滚）
      for (const name of stagingNames) {
        const target = path.join(rootDir, name)
        if (!fs.existsSync(target)) continue
        const stash = `${target}${preservedSuffix}`
        await fsp.rename(target, stash)
        moved.push({ from: stash, to: target })
      }
      await syncDirectory(rootDir)

      // 2. 新数据就位（同名条目已整体让位，因此这里必然是「新建」，不会撞车）
      for (const name of stagingNames) {
        const source = path.join(stagingDir, name)
        const target = path.join(rootDir, name)
        await fsp.rename(source, target).catch(async () => {
          // 跨卷（临时目录在别的盘）时退化为复制
          await fsp.cp(source, target, { recursive: true })
          await fsp.rm(source, { recursive: true, force: true })
        })
        created.push(target)
      }
      await syncDirectory(rootDir)
      clearRestoreMarkers(rootDir)
    } catch (error) {
      // 回滚：先删掉已就位的新数据，再把旧数据搬回来
      for (const target of created) await removeDirQuietly(target)
      for (const entry of moved.reverse()) {
        await fsp.rename(entry.from, entry.to).catch((restoreError) => {
          console.error('[data-backup] failed to roll back pre-restore data:', restoreError)
        })
      }
      await syncDirectory(rootDir)
      clearRestoreMarkers(rootDir)
      throw new Error(
        `导入失败，已还原为导入前的数据：${error instanceof Error ? error.message : String(error)}`,
      )
    }

    emitProgress(sender, { phase: 'done', percent: 100 })

    // 数据已就位，但进程内的库连接 / 缓存仍指向旧文件：立即自动重启。
    // 重启成功后进程会在返回结果之前退出（界面靠上面的 `restarting` 进度事件显示「正在重启」），
    // 因此这里只在「重启本身失败」时才有机会把结果交回界面，用于提示用户手动重启。
    restartScheduled = true
    emitProgress(sender, { phase: 'restarting', percent: 100 })
    const outcome = await Promise.race([
      relaunchApp('restore').then(
        () => 'relaunched' as const,
        (error: unknown) => {
          restartError = error instanceof Error ? error.message : String(error)
          console.error('[data-backup] failed to relaunch after import:', error)
          return 'failed' as const
        },
      ),
      delay(RELAUNCH_GRACE_MS).then(() => 'pending' as const),
    ])
    if (outcome === 'failed') restartScheduled = false

    return {
      restoredFiles: extractedFiles,
      restoredBytes: extractedBytes,
      backupCreatedAt: manifest.createdAt,
      formatVersion: manifest.formatVersion,
      elapsedMs: Date.now() - startedAt,
      preservedPath: moved.length ? rootDir : '',
      preservedSuffix: moved.length ? preservedSuffix : '',
      restartScheduled,
      restartError,
    }
  } finally {
    runningTask = null
    await removeDirQuietly(stagingDir)
  }
}

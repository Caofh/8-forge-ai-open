/**
 * 「备份全部数据 / 导入所有数据」的共享契约。
 *
 * 备份范围＝应用数据目录（~/8-forge-ai）下的全部内容，**保持原有相对位置**打包成一个
 * 压缩文件（tar.gz），由用户自己选择存储位置。
 *
 * 明确不参与备份的两处（业务上属于可再生的日志／缓存）：
 *  1. sessions.sqlite 里的 `agent_session_events` 表（运行时日志：文本分片、工具调用、
 *     流水线阶段等）——只保留 agent_sessions / agent_child_sessions 两张会话表；
 *  2. sql-DB 目录下的 model-logs 库（model-logs.sqlite 及其 -wal / -shm 与历史备份文件）。
 */

/** 备份文件格式版本：导入时据此判断压缩包是否由本功能生成。 */
export const DATA_BACKUP_FORMAT_VERSION = 1

/** 压缩包内清单文件名（相对包根目录）。 */
export const DATA_BACKUP_MANIFEST_NAME = 'backup-manifest.json'

/** 备份文件扩展名（自定义保存对话框的默认后缀）。 */
export const DATA_BACKUP_FILE_EXTENSION = 'tar.gz'

/** 备份时不参与打包的条目说明（用于界面提示，与实现保持一致）。 */
export const DATA_BACKUP_EXCLUDED_HINTS = [
  '会话运行时日志（sessions.sqlite → agent_session_events 表）',
  '模型调用日志库（sql-DB → model-logs.sqlite 及 -wal / -shm）',
] as const

/** 备份范围里的一项（用于「备份全部数据」前的规模预览）。 */
export interface DataBackupScopeItem {
  /** 相对应用数据根目录的路径 */
  path: string
  /** 该项是否是目录 */
  directory: boolean
  /** 该项参与打包的字节数 */
  bytes: number
}

/** 备份规模速览。 */
export interface DataBackupScopeSummary {
  /** 参与打包的总字节数 */
  totalBytes: number
  /** 参与打包的条目数（文件 + 目录） */
  entries: number
  /** 参与打包的顶层内容（用于界面展示） */
  items: DataBackupScopeItem[]
  /** 本次不参与备份的内容说明 */
  excluded: string[]
  /** 应用数据根目录（界面展示路径） */
  rootDir: string
}

/** 备份文件里记录的清单：导入时据此校验来源与范围。 */
export interface DataBackupManifest {
  formatVersion: number
  /** 生成备份的 ISO 时间 */
  createdAt: string
  /** 生成备份的应用版本 */
  appVersion: string
  /** 打包来源的应用数据根目录（仅供展示，导入时不依赖它） */
  sourceRootDir: string
  /** 备份范围（相对根目录的顶层条目） */
  entries: string[]
  /** 不参与备份的内容说明 */
  excluded: string[]
  /** 未压缩总字节数 */
  uncompressedBytes: number
  /** 打包后的字节数（写清单时可能为 0，导入校验只作展示） */
  compressedBytes: number
}

/**
 * 备份 / 导入过程中的实时进度（主进程通过事件推给渲染层）。
 *
 * 只传结构化数据、不传成品文案：界面按 `phase` 取 i18n 文案并自行拼接字节数 / 条目名，
 * 这样中英文界面都能得到本地化提示（主进程不感知语言）。
 */
export interface DataBackupProgress {
  /** 当前阶段 */
  phase:
    | 'preparing'
    | 'snapshot'
    | 'compressing'
    | 'verifying'
    | 'extracting'
    | 'applying'
    | 'done'
    /** 导入已完成、正在自动重启应用（界面在此期间保持蒙层，避免用户重复操作） */
    | 'restarting'
  /** 0-100；无法估算时为 -1（界面显示不确定进度） */
  percent: number
  /** 已处理字节数（打包 / 解压阶段用于展示「已处理 / 总量」） */
  doneBytes?: number
  /** 需要处理的字节数（同上） */
  totalBytes?: number
  /** 当前正在处理的条目名（可选，界面据此显示「正在生成快照：xxx」） */
  detail?: string
}

/** 备份完成结果。 */
export interface DataBackupResult {
  /** 最终落盘的压缩包路径 */
  filePath: string
  /** 压缩包字节数 */
  bytes: number
  /** 未压缩总字节数 */
  uncompressedBytes: number
  /** 打包条目数 */
  entries: number
  /** 耗时（毫秒） */
  elapsedMs: number
}

/** 导入前对用户所选压缩包的校验结果（含失败原因，便于界面直接展示）。 */
export interface DataBackupInspection {
  ok: boolean
  /** 校验失败原因（ok=false 时非空） */
  error?: string
  filePath: string
  bytes: number
  manifest?: DataBackupManifest
}

/** 导入完成结果（应用需重启后才是最终状态）。 */
export interface DataRestoreResult {
  /** 写入的文件数 */
  restoredFiles: number
  /** 写入的字节数 */
  restoredBytes: number
  /** 压缩包生成时间（界面展示） */
  backupCreatedAt: string
  /** 压缩包格式版本 */
  formatVersion: number
  /** 耗时（毫秒） */
  elapsedMs: number
  /**
   * 导入时旧数据的保留位置（数据目录下，名字形如 `agents.pre-restore-2026-10-08T09-00-00`）。
   *
   * 导入采用「改名让位」而不是删除，因此即使导入后发现数据不对，也能靠这些目录把旧数据找回；
   * 确认无误后由用户自行删除。没有替换过任何条目时返回空串。
   */
  preservedPath: string
  /** 旧数据保留后缀（与 `preservedPath` 中的目录名一一对应） */
  preservedSuffix: string
  /**
   * 应用是否已开始重启（默认 true）。
   *
   * 导入完成后数据已就位，但内存中的数据库连接仍指向旧文件，因此默认立即自动重启；
   * 只有「自动重启失败」时才会带上失败原因返回 false，此时由界面提示用户手动重启。
   */
  restartScheduled: boolean
  /** 自动重启失败时的原因（`restartScheduled=false` 时非空） */
  restartError?: string
}

export function projectParentLabel(rootPath: string) {
  const normalized = rootPath.replace(/[/\\]+$/, '')
  const parts = normalized.split(/[/\\]/).filter(Boolean)
  if (parts.length >= 2) return parts[parts.length - 2]
  return parts[parts.length - 1] ?? rootPath
}

export function folderBaseName(rootPath: string) {
  const normalized = rootPath.trim().replace(/[/\\]+$/, '')
  if (!normalized) return ''
  const parts = normalized.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] ?? normalized
}

/** 去掉首尾空白与结尾的分隔符，便于比较两条路径是否等价 */
export function normalizeDirPath(value: string) {
  return value.trim().replace(/[/\\]+$/, '')
}

/** 取上一级目录；无法解析（空串 / 相对单段路径）时返回空串 */
export function parentDirPath(value: string) {
  const normalized = normalizeDirPath(value)
  const index = Math.max(
    normalized.lastIndexOf('/'),
    normalized.lastIndexOf('\\'),
  )
  if (index <= 0) return ''
  return normalized.slice(0, index)
}

/** 拼一个子目录路径（统一用 /，Windows 下也接受） */
export function joinDirPath(parent: string, child: string) {
  const base = normalizeDirPath(parent)
  const name = normalizeDirPath(child)
  if (!base) return name
  if (!name) return base
  return `${base}/${name}`
}

/** 是否绝对路径（POSIX 的 / 开头、Windows 的 C:\ 或 \\server 开头） */
export function isAbsoluteDirPath(value: string) {
  const trimmed = value.trim()
  return /^[\\/]/.test(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)
}

/**
 * 解析克隆的最终落点（含最后一级项目文件夹名）。
 *
 * - explicitPath 有值：用它作为最终路径；只填了文件夹名（相对路径）时，
 *   视为 parentDir 下的子文件夹，避免把相对路径直接交给主进程解析；
 * - explicitPath 为空：按 parentDir + fallbackName（仓库名）推导。
 */
export function resolveFinalTargetPath(
  parentDir: string,
  explicitPath: string,
  fallbackName: string,
) {
  const explicit = normalizeDirPath(explicitPath)
  const parent = normalizeDirPath(parentDir)
  if (explicit) {
    if (!isAbsoluteDirPath(explicit) && parent) return joinDirPath(parent, explicit)
    return explicit
  }
  if (!parent || !fallbackName) return parent
  return joinDirPath(parent, fallbackName)
}

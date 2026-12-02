/**
 * 路径比较与转换（渲染层唯一出处）。
 *
 * ------------------------------------------------------------------ 为什么不能只处理 `/`
 *
 * 渲染层此前多处用 `startsWith('/')` / `split('/')` / `replace(/^\/+/, '')` 处理路径。
 * 这套写法在 macOS 上没问题，但 Windows 的绝对路径是 `C:\Users\x\a.ts`：
 *
 *  - `startsWith('/')` 为 false → 绝对路径被当成「相对路径」传给编辑器，
 *    于是内置代码编辑器在项目根下找 `C:\Users\...`，必然找不到文件；
 *  - `split('/')` 切不出分隔符 → 面包屑把整条路径当成一段显示；
 *  - `replace(/^\/+/, '')` 不生效 → 拼出 `root\C:\Users\...`。
 *
 * 这里统一成「先归一化为 `/`，再比较」：调用方拿到的始终是 POSIX 风格字符串，
 * 既可直接用于显示，也可用于主进程侧的相对路径（主进程本来就把 `\` 归一成 `/`，
 * 见 `nodegit-worker.cjs` 的 `toSlashPath`）。
 */

/** 是否 Windows 风格绝对路径（`C:\x`、`\\server\share`、`//server/share`）。 */
export function isWindowsAbsolutePath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\/.test(value) || /^\/\//.test(value)
}

/** 是否绝对路径（POSIX 或 Windows 两种形态都算）。 */
export function isAbsolutePathLike(value: string): boolean {
  if (!value) return false
  return value.startsWith('/') || isWindowsAbsolutePath(value)
}

/** 把路径统一成 `/` 分隔（只做分隔符替换，不动大小写与盘符）。 */
export function toSlashPath(value: string): string {
  return String(value || '').replace(/\\/g, '/')
}

/** 去掉末尾多余的 `/`（保留根 `/` 与 `C:/` 这种最小形态）。 */
export function trimTrailingSlash(value: string): string {
  const normalized = toSlashPath(value)
  if (!normalized) return ''
  // `C:/` → `C:`（后面拼相对路径时我们自己补 `/`）；`/` 保持 `/`
  if (/^[a-zA-Z]:\/$/.test(normalized)) return normalized.slice(0, 2)
  return normalized.replace(/\/+$/, '') || (normalized.startsWith('/') ? '/' : '')
}

/** 去掉开头的 `/`（用于「绝对 → 相对」的第二步）。 */
export function stripLeadingSlash(value: string): string {
  return toSlashPath(value).replace(/^\/+/, '')
}

/**
 * 把绝对路径转成相对于 rootPath 的路径。
 *
 * 与 `path.relative` 语义一致：不在 rootPath 下面时**原样返回归一化后的绝对路径**
 * （调用方据此判断「这个文件不属于当前项目」）。
 *
 * Windows 上大小写不敏感：`C:\Proj` 与 `c:\proj\a.ts` 视为同一棵树，
 * 否则用户从聊天里复制的路径大小写稍有差异就会匹配失败。
 */
export function toRelativePath(rootPath: string, absolutePath: string): string {
  if (!absolutePath) return ''
  if (!rootPath) return toSlashPath(absolutePath)

  const normalizedPath = trimTrailingSlash(absolutePath)
  const normalizedRoot = trimTrailingSlash(rootPath)
  if (!normalizedRoot) return normalizedPath

  const caseInsensitive = isWindowsAbsolutePath(normalizedPath) || isWindowsAbsolutePath(normalizedRoot)
  const comparePath = caseInsensitive ? normalizedPath.toLowerCase() : normalizedPath
  const compareRoot = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot

  if (comparePath === compareRoot) return ''
  if (!comparePath.startsWith(`${compareRoot}/`)) return normalizedPath

  return normalizedPath.slice(normalizedRoot.length + 1)
}

/**
 * 由 rootPath + 相对路径拼出绝对路径（统一用 `/`）。
 *
 * 只在渲染层做「显示 / 传给 bridge」用；真正落到文件系统时主进程会再 `path.resolve`。
 */
export function joinPath(rootPath: string, relativePath: string): string {
  const root = trimTrailingSlash(rootPath)
  const relative = stripLeadingSlash(relativePath)
  if (!root) return relative
  if (!relative) return root
  return `${root}/${relative}`
}

/** 拆分面包屑/上跳目录用：Windows 与 POSIX 分隔符都能切。 */
export function splitPathSegments(value: string): string[] {
  return toSlashPath(value).split('/').filter(Boolean)
}

/** 取父目录（`a/b/c` → `a/b`；分隔符混用也能处理）。 */
export function parentPath(value: string): string {
  const normalized = trimTrailingSlash(value)
  if (!normalized) return ''
  const index = normalized.lastIndexOf('/')
  if (index < 0) return ''
  if (index === 0) return '/'
  const parent = normalized.slice(0, index)
  // `C:` → 还原成 `C:/`，避免调用方拼出 `C:foo`
  return /^[a-zA-Z]:$/.test(parent) ? `${parent}/` : parent
}

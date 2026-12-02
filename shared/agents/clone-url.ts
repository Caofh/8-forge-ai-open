/**
 * 远程仓库地址解析工具（主进程 / 渲染进程共用）。
 *
 * 「从 URL 克隆」需要两个信息：
 * 1. 仓库名 —— 用于推导默认项目名与克隆出的子目录名；
 * 2. 地址是否像一条可克隆的仓库地址 —— 用于在发起 clone 前给出友好提示。
 */

/** 从仓库地址中解析仓库名（去掉 .git 后缀与查询串），解析不出时返回空串。 */
export function repositoryNameFromUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/[/\\]+$/, '')
  if (!trimmed) return ''

  // scp 形态：git@github.com:group/repo.git
  const scpMatch = trimmed.match(/^[^/@\s]+@[^/:\s]+:(.+)$/)
  const pathPart = scpMatch
    ? scpMatch[1]
    : trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')

  const withoutQuery = pathPart.split(/[?#]/)[0]
  const segments = withoutQuery.split(/[/\\]/).filter(Boolean)
  const last = segments[segments.length - 1] ?? ''
  return last.replace(/\.git$/i, '').trim()
}

/**
 * 判断是否像一条可克隆的仓库地址。
 * 允许 http(s):// 、ssh:// 、git:// 、file:// 、scp 形态（git@host:path）以及本地绝对路径。
 */
export function isLikelyGitRemoteUrl(rawUrl: string): boolean {
  const value = rawUrl.trim()
  if (!value || /\s/.test(value)) return false
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true
  if (/^[^/@\s]+@[^/:\s]+:.+/.test(value)) return true
  if (value.startsWith('/') || value.startsWith('~/')) return true
  if (/^[a-z]:[\\/]/i.test(value)) return true
  return false
}

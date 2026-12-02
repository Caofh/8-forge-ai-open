import os from 'node:os'
import { createRequire } from 'node:module'
import path from 'node:path'
import type {
  AgentProjectContext,
  AgentSessionArchiveInfo,
} from '../../shared/agents/project-context'
import { getAgentsDir, getAppDirName, getAppRootDir, getSharedSessionsDbPath } from '../app/paths'
import { listProjects } from './project-storage'
import { SESSIONS_DB_FILE_NAME, getSqlDbPath } from './sql-DB/db-path'

const require = createRequire(import.meta.url)

export function resolveApplicationRoot(): string {
  const fromEnv = process.env.APP_ROOT?.trim()
  if (fromEnv) return path.resolve(fromEnv)
  return path.resolve(process.cwd())
}

/**
 * 本机会话归档库的展示位置。
 *
 * 只算路径，**不打开数据库**：仅仅为了拼一段 prompt 就去建一份空库是不可接受的
 * （`getSqlDbDir()` 只会 mkdir 目录，库文件仍由 session-db 按需创建）。
 *
 * 主目录换 `~`：与 documentStorageBlock 同一条规则，模型把这段直接粘进
 * `run_command` 就能执行，不用关心当前机器是谁的。
 *
 * 先看 `getSharedSessionsDbPath()`：独立文档窗口是临时实例，自己的 sql-DB 在系统临时
 * 目录里、是一份空库，真实会话在主实例那份（由环境变量指过来）。不先认这个覆盖，
 * 文档助手里问「本项目归档了哪些会话」就会被指到一份空库上，永远查到 0 条。
 */
function resolveSessionArchiveInfo(projectId: string): AgentSessionArchiveInfo {
  const shared = getSharedSessionsDbPath()
  const filePath = shared || getSqlDbPath(SESSIONS_DB_FILE_NAME)
  const dir = path.dirname(filePath)
  const home = os.homedir()
  const displayDir = home && dir.startsWith(`${home}${path.sep}`) ? `~${dir.slice(home.length)}` : dir
  return { displayDir, fileName: path.basename(filePath), projectId }
}

export interface AgentProjectContextOptions {
  /**
   * 不把 `workspaceRoot` 关联到任何项目：跳过 `listProjects()` 反查，于是
   * `customPrompt` / `memory` 一定为空，`shellDefaultCwd` 仍按传入值解析。
   *
   * 「问AI」小窗口用这个开关（见 service.ts 的 `ASK_WORKSPACE_ROOT`）：它的工作目录是
   * 当前用户的主目录，本来就不可能属于任何项目，靠「主目录恰好没有项目登记」来保证
   * customPrompt / memory 缺席是隐式的；显式关掉，才不会被某个 rootPath 恰好是 `~`
   * 的项目串进去。
   *
   * `sessionArchive` 与它们同源：归档按 `project_id` 分，没有项目归属时给出库路径
   * 也只能让模型全表扫描，因此同样缺席。
   */
  ignoreProject?: boolean
}

export function getAgentProjectContext(
  workspaceRoot?: string,
  options?: AgentProjectContextOptions,
): AgentProjectContext {
  const applicationRoot = resolveApplicationRoot()
  const appName = getAppDirName()
  let appVersion = 'unknown'

  try {
    const pkg = require(path.join(applicationRoot, 'package.json')) as {
      name?: string
      version?: string
      description?: string
    }
    appVersion = pkg.version ?? appVersion
  } catch {
    // package.json may be unavailable in some packaged layouts
  }

  const resolvedWorkspaceRoot = workspaceRoot?.trim() ? path.resolve(workspaceRoot) : ''
  const project = resolvedWorkspaceRoot && !options?.ignoreProject
    ? listProjects().find((item) => item.rootPath?.trim() && path.resolve(item.rootPath) === resolvedWorkspaceRoot)
    : null

  return {
    appName,
    appVersion,
    platform: process.platform,
    appDataRoot: getAppRootDir(),
    agentsConfigDir: getAgentsDir(),
    applicationRoot,
    shellDefaultCwd: workspaceRoot?.trim() || applicationRoot,
    // 只有反查到项目才给归档上下文：查询语句里的 project_id 必须是真实存在的那个，
    // 否则模型会拿空的 project_id 去查、得到「一条都没有」并据此回答用户。
    sessionArchive: project?.id ? resolveSessionArchiveInfo(project.id) : undefined,
    customPrompt: project?.customPrompt,
    memory: project?.memory,
  }
}

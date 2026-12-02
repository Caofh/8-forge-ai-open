import { DatabaseSync } from 'node:sqlite'
import { getSqlDbPath } from './db-path'

/**
 * 项目元信息 SQLite 库：存「项目 → git 地址」这一个项目自带字段。
 *
 * 语义：git 地址是**项目自身的属性**，与项目目录里的 .git 完全无关。
 * - 只在「添加项目」时注入一次（本地文件夹读一次 .git，克隆则直接采用克隆地址）；
 * - 之后不再回源 .git：把 .git 改名、删除、或把项目路径换到别处，地址一律不受影响；
 * - 唯一的例外是用户主动执行「配置git / 删除git配置」：那是显式修改项目 git 配置的
 *   操作，会写入新地址或清空该字段（清空后回到「添加项目时未获取到」）。
 * - 编辑项目弹窗只读展示。
 * 单独成库而不是写进 workspace.json，是为了把这类可选元信息与用户手工维护的
 * 工作区数据结构分开。
 */
const DB_FILENAME = 'projects.sqlite'
const TABLE_NAME = 'project_git_remotes'

let db: DatabaseSync | null = null

/** 懒初始化：模块被 import 时不打开数据库，首次读写才建库建表。 */
function getDb(): DatabaseSync {
  if (db) return db
  const database = new DatabaseSync(getSqlDbPath(DB_FILENAME))
  database.exec('PRAGMA journal_mode = WAL')
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
      project_id TEXT PRIMARY KEY,
      remote_url TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
  `)
  db = database
  return db
}

/**
 * 写入项目 git 地址。仅由「添加项目」流程调用，写入后即固定下来。
 * 空串表示该项目添加时就拿不到地址（例如添加时目录不是 Git 仓库）。
 */
export function saveProjectGitRemote(projectId: string, gitAddress: string): void {
  const id = projectId.trim()
  if (!id) return
  getDb().prepare(`
    INSERT INTO ${TABLE_NAME} (project_id, remote_url, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET
      remote_url = excluded.remote_url,
      updated_at = excluded.updated_at
  `).run(id, gitAddress.trim(), new Date().toISOString())
}

/**
 * 读取项目 git 地址。
 * 纯字段读取：库中没有记录或有记录但为空串，都返回空串，
 * 不会去读项目目录里的 .git（这是该字段与 .git 解耦的关键）。
 */
export function getProjectGitRemote(projectId: string): string {
  const id = projectId.trim()
  if (!id) return ''
  const row = getDb().prepare(`
    SELECT remote_url FROM ${TABLE_NAME} WHERE project_id = ? LIMIT 1
  `).get(id) as { remote_url?: unknown } | undefined
  if (!row) return ''
  return typeof row.remote_url === 'string' ? row.remote_url : ''
}

export function deleteProjectGitRemote(projectId: string): void {
  const id = projectId.trim()
  if (!id) return
  getDb().prepare(`DELETE FROM ${TABLE_NAME} WHERE project_id = ?`).run(id)
}

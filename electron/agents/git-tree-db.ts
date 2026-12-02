import path from 'node:path'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { getAgentsDir } from '../app/paths'
import { getSqlDbPath, migrateSqliteDatabaseFiles, removeDirIfEmpty } from './sql-DB/db-path'
import type { GitTreeProjectSummary, WorkspaceProject } from '../../shared/agents/types'

export interface GitTreeRepoBookmark {
  id: string
  projectId: string
  path: string
  displayPath: string
  name: string
  isRepo: boolean
  currentBranch: string
  lastOpened?: string
  group?: string
  avatar?: string
  slowMode: boolean
  lastTimedOutAt?: string | null
}

export interface GitTreeRepoStatusCacheEntry {
  ahead: number
  behind: number
  hasChanges: boolean
  hasStaged: boolean
  hasUnstaged: boolean
  hasRemote: boolean
  currentBranch: string
  isRepo: boolean
  computedAt: string
}

export interface GitTreeSelectionState {
  projectId: string
  repoId: string
  selectedCommitHash: string
  selectedFilePath: string
  updatedAt: string
}

export interface GitTreeCommitMark {
  id: string
  projectId: string
  commitHash: string
  color: string
  /** 备注内容，可空 */
  remark?: string
  createdAt: string
}

const DB_FILE = 'git-tree.db'
const LEGACY_DB_DIR = path.join(getAgentsDir(), 'git-tree')

function dbPath() {
  const resolvedPath = migrateSqliteDatabaseFiles(
    path.join(LEGACY_DB_DIR, DB_FILE),
    getSqlDbPath(DB_FILE),
  )
  removeDirIfEmpty(LEGACY_DB_DIR)
  return resolvedPath
}

const db = new DatabaseSync(dbPath())

db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA foreign_keys = ON')

db.exec(`
  CREATE TABLE IF NOT EXISTS git_tree_repos (
    id TEXT PRIMARY KEY,
    project_id TEXT UNIQUE NOT NULL,
    path TEXT NOT NULL,
    display_path TEXT NOT NULL,
    name TEXT NOT NULL,
    is_repo INTEGER NOT NULL DEFAULT 0,
    current_branch TEXT NOT NULL DEFAULT '',
    last_opened TEXT,
    "group" TEXT,
    avatar TEXT,
    slow_mode INTEGER NOT NULL DEFAULT 0,
    last_timed_out_at TEXT
  );

  CREATE TABLE IF NOT EXISTS git_tree_projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    avatar TEXT,
    created_at TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS git_tree_project_repos (
    project_id TEXT NOT NULL REFERENCES git_tree_projects(id) ON DELETE CASCADE,
    repo_id TEXT NOT NULL REFERENCES git_tree_repos(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, repo_id)
  );

  CREATE TABLE IF NOT EXISTS git_tree_repo_status_cache (
    repo_id TEXT PRIMARY KEY REFERENCES git_tree_repos(id) ON DELETE CASCADE,
    ahead INTEGER NOT NULL DEFAULT 0,
    behind INTEGER NOT NULL DEFAULT 0,
    has_changes INTEGER NOT NULL DEFAULT 0,
    has_staged INTEGER NOT NULL DEFAULT 0,
    has_unstaged INTEGER NOT NULL DEFAULT 0,
    has_remote INTEGER NOT NULL DEFAULT 0,
    current_branch TEXT NOT NULL DEFAULT '',
    is_repo INTEGER NOT NULL DEFAULT 0,
    computed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS git_tree_selection_state (
    project_id TEXT PRIMARY KEY REFERENCES git_tree_projects(id) ON DELETE CASCADE,
    repo_id TEXT NOT NULL REFERENCES git_tree_repos(id) ON DELETE CASCADE,
    selected_commit_hash TEXT NOT NULL DEFAULT '',
    selected_file_path TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS git_tree_commit_marks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    commit_hash TEXT NOT NULL,
    color TEXT NOT NULL,
    remark TEXT,
    created_at TEXT NOT NULL
  );
`)

function ensureColumn(table: string, column: string, ddl: string) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (!rows.some((row) => row.name === column)) db.exec(ddl)
}

ensureColumn('git_tree_repos', 'project_id', 'ALTER TABLE git_tree_repos ADD COLUMN project_id TEXT NOT NULL DEFAULT ""')
ensureColumn('git_tree_repos', 'is_repo', 'ALTER TABLE git_tree_repos ADD COLUMN is_repo INTEGER NOT NULL DEFAULT 0')
ensureColumn('git_tree_repos', 'current_branch', 'ALTER TABLE git_tree_repos ADD COLUMN current_branch TEXT NOT NULL DEFAULT ""')
ensureColumn('git_tree_repos', 'slow_mode', 'ALTER TABLE git_tree_repos ADD COLUMN slow_mode INTEGER NOT NULL DEFAULT 0')
ensureColumn('git_tree_repos', 'last_timed_out_at', 'ALTER TABLE git_tree_repos ADD COLUMN last_timed_out_at TEXT')
ensureColumn('git_tree_projects', 'position', 'ALTER TABLE git_tree_projects ADD COLUMN position INTEGER NOT NULL DEFAULT 0')
ensureColumn('git_tree_repo_status_cache', 'has_staged', 'ALTER TABLE git_tree_repo_status_cache ADD COLUMN has_staged INTEGER NOT NULL DEFAULT 0')
ensureColumn('git_tree_repo_status_cache', 'has_unstaged', 'ALTER TABLE git_tree_repo_status_cache ADD COLUMN has_unstaged INTEGER NOT NULL DEFAULT 0')
ensureColumn('git_tree_repo_status_cache', 'current_branch', 'ALTER TABLE git_tree_repo_status_cache ADD COLUMN current_branch TEXT NOT NULL DEFAULT ""')
ensureColumn('git_tree_repo_status_cache', 'is_repo', 'ALTER TABLE git_tree_repo_status_cache ADD COLUMN is_repo INTEGER NOT NULL DEFAULT 0')
ensureColumn('git_tree_commit_marks', 'remark', 'ALTER TABLE git_tree_commit_marks ADD COLUMN remark TEXT')

// 迁移：去掉 git_tree_repos.path 的唯一约束，允许同目录被多个项目引用。
// 旧库 path 列带 UNIQUE，会导致同目录不同项目同步时抛 UNIQUE constraint failed，
// 进而使整个 git-tree 列表加载中断。此处在建表后、prepared statements 前重建表并保留数据。
function migrateGitTreeRepoPathUnique(): void {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'git_tree_repos'`).get() as { sql: string } | undefined
  if (!row?.sql) return
  // 仅当旧版 DDL 的 path 列带有 UNIQUE 时才需要重建
  if (!/\bpath\s+TEXT\s+UNIQUE\b/i.test(row.sql)) return

  // 关闭外键避免 DROP 父表时触发 ON DELETE CASCADE 清空子表（状态缓存/选择状态）。
  db.exec('PRAGMA foreign_keys = OFF')
  db.exec(`
    BEGIN;
    CREATE TABLE git_tree_repos_new (
      id TEXT PRIMARY KEY,
      project_id TEXT UNIQUE NOT NULL,
      path TEXT NOT NULL,
      display_path TEXT NOT NULL,
      name TEXT NOT NULL,
      is_repo INTEGER NOT NULL DEFAULT 0,
      current_branch TEXT NOT NULL DEFAULT '',
      last_opened TEXT,
      "group" TEXT,
      avatar TEXT,
      slow_mode INTEGER NOT NULL DEFAULT 0,
      last_timed_out_at TEXT
    );
    INSERT INTO git_tree_repos_new
      SELECT id, project_id, path, display_path, name, is_repo, current_branch, last_opened, "group", avatar, slow_mode, last_timed_out_at
      FROM git_tree_repos;
    DROP TABLE git_tree_repos;
    ALTER TABLE git_tree_repos_new RENAME TO git_tree_repos;
    COMMIT;
  `)
  db.exec('PRAGMA foreign_keys = ON')
}
migrateGitTreeRepoPathUnique()

const stmtAllRepos = db.prepare(`
  SELECT id, project_id, path, display_path, name, is_repo, current_branch, last_opened, "group", avatar, slow_mode, last_timed_out_at
  FROM git_tree_repos
  ORDER BY rowid
`)
const stmtRepoById = db.prepare(`
  SELECT id, project_id, path, display_path, name, is_repo, current_branch, last_opened, "group", avatar, slow_mode, last_timed_out_at
  FROM git_tree_repos
  WHERE id = ?
`)
const stmtRepoByProjectId = db.prepare(`
  SELECT id, project_id, path, display_path, name, is_repo, current_branch, last_opened, "group", avatar, slow_mode, last_timed_out_at
  FROM git_tree_repos
  WHERE project_id = ?
`)
const stmtRepoByPath = db.prepare('SELECT id FROM git_tree_repos WHERE path = ? LIMIT 1')
const stmtUpsertRepo = db.prepare(`
  INSERT INTO git_tree_repos (id, project_id, path, display_path, name, is_repo, current_branch, last_opened, "group", avatar, slow_mode, last_timed_out_at)
  VALUES (@id, @projectId, @path, @displayPath, @name, @isRepo, @currentBranch, @lastOpened, @group, @avatar, @slowMode, @lastTimedOutAt)
  ON CONFLICT(project_id) DO UPDATE SET
    path = excluded.path,
    display_path = excluded.display_path,
    name = excluded.name,
    is_repo = excluded.is_repo,
    current_branch = excluded.current_branch,
    "group" = excluded."group",
    avatar = excluded.avatar
`)
const stmtDeleteMissingRepos = db.prepare(`
  DELETE FROM git_tree_repos
  WHERE project_id NOT IN (SELECT value FROM json_each(?))
`)
const stmtUpsertProject = db.prepare(`
  INSERT INTO git_tree_projects (id, name, avatar, created_at, position)
  VALUES (@id, @name, @avatar, @createdAt, @position)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    avatar = excluded.avatar,
    position = excluded.position
`)
const stmtDeleteMissingProjects = db.prepare(`
  DELETE FROM git_tree_projects
  WHERE id NOT IN (SELECT value FROM json_each(?))
`)
const stmtDeleteProjectRepos = db.prepare('DELETE FROM git_tree_project_repos')
const stmtInsertProjectRepo = db.prepare(`
  INSERT OR REPLACE INTO git_tree_project_repos (project_id, repo_id, position)
  VALUES (@projectId, @repoId, @position)
`)
const stmtMarkRepoOpened = db.prepare('UPDATE git_tree_repos SET last_opened = @lastOpened WHERE id = @id')
const stmtUpsertRepoStatus = db.prepare(`
  INSERT INTO git_tree_repo_status_cache (repo_id, ahead, behind, has_changes, has_staged, has_unstaged, has_remote, current_branch, is_repo, computed_at)
  VALUES (@repoId, @ahead, @behind, @hasChanges, @hasStaged, @hasUnstaged, @hasRemote, @currentBranch, @isRepo, @computedAt)
  ON CONFLICT(repo_id) DO UPDATE SET
    ahead = excluded.ahead,
    behind = excluded.behind,
    has_changes = excluded.has_changes,
    has_staged = excluded.has_staged,
    has_unstaged = excluded.has_unstaged,
    has_remote = excluded.has_remote,
    current_branch = excluded.current_branch,
    is_repo = excluded.is_repo,
    computed_at = excluded.computed_at
`)
const stmtStatusByRepoIds = db.prepare(`
  SELECT repo_id, ahead, behind, has_changes, has_staged, has_unstaged, has_remote, current_branch, is_repo, computed_at
  FROM git_tree_repo_status_cache
  WHERE repo_id IN (SELECT value FROM json_each(?))
`)
const stmtSelectionByProject = db.prepare(`
  SELECT project_id, repo_id, selected_commit_hash, selected_file_path, updated_at
  FROM git_tree_selection_state
  WHERE project_id = ?
`)
const stmtMarksByProject = db.prepare(`
  SELECT id, project_id, commit_hash, color, remark, created_at
  FROM git_tree_commit_marks
  WHERE project_id = ?
  ORDER BY created_at DESC
`)
const stmtMarkByHash = db.prepare(`
  SELECT id, project_id, commit_hash, color, remark, created_at
  FROM git_tree_commit_marks
  WHERE project_id = ? AND commit_hash = ?
`)
const stmtInsertMark = db.prepare(`
  INSERT INTO git_tree_commit_marks (id, project_id, commit_hash, color, remark, created_at)
  VALUES (@id, @projectId, @commitHash, @color, @remark, @createdAt)
`)
const stmtDeleteMark = db.prepare('DELETE FROM git_tree_commit_marks WHERE id = @id AND project_id = @projectId')

function rowToMark(row: any): GitTreeCommitMark {
  return {
    id: row.id,
    projectId: row.project_id,
    commitHash: row.commit_hash,
    color: row.color,
    remark: row.remark ?? undefined,
    createdAt: row.created_at,
  }
}

export function listGitTreeCommitMarks(projectId: string): GitTreeCommitMark[] {
  return stmtMarksByProject.all(projectId).map(rowToMark)
}

export function createGitTreeCommitMark(
  projectId: string,
  commitHash: string,
  color: string,
  remark?: string,
): GitTreeCommitMark {
  const trimmedHash = (commitHash || '').trim()
  const trimmedColor = (color || '').trim()
  const trimmedRemark = (remark || '').trim()
  if (!trimmedHash) throw new Error('Commit hash is required')
  if (!trimmedColor) throw new Error('Color is required')
  const existing = stmtMarkByHash.get(projectId, trimmedHash) as any
  if (existing) return rowToMark(existing)
  const mark: GitTreeCommitMark = {
    id: randomUUID(),
    projectId,
    commitHash: trimmedHash,
    color: trimmedColor,
    remark: trimmedRemark || null,
    createdAt: new Date().toISOString(),
  }
  stmtInsertMark.run(mark)
  return mark
}

export function deleteGitTreeCommitMark(projectId: string, id: string): void {
  stmtDeleteMark.run({ id, projectId })
}

const stmtUpsertSelection = db.prepare(`
  INSERT INTO git_tree_selection_state (project_id, repo_id, selected_commit_hash, selected_file_path, updated_at)
  VALUES (@projectId, @repoId, @selectedCommitHash, @selectedFilePath, @updatedAt)
  ON CONFLICT(project_id) DO UPDATE SET
    repo_id = excluded.repo_id,
    selected_commit_hash = excluded.selected_commit_hash,
    selected_file_path = excluded.selected_file_path,
    updated_at = excluded.updated_at
`)

function rowToRepo(row: any): GitTreeRepoBookmark {
  return {
    id: row.id,
    projectId: row.project_id,
    path: row.path,
    displayPath: row.display_path,
    name: row.name,
    isRepo: !!row.is_repo,
    currentBranch: row.current_branch ?? '',
    lastOpened: row.last_opened ?? undefined,
    group: row.group ?? undefined,
    avatar: row.avatar ?? undefined,
    slowMode: !!row.slow_mode,
    lastTimedOutAt: row.last_timed_out_at ?? null,
  }
}

function displayPath(rootPath: string) {
  // 用 os.homedir() 而不是 process.env.HOME：Windows 上没有 HOME 变量
  // （只有 USERPROFILE），读 HOME 会得到 undefined，导致 `~` 缩写永远不生效。
  // os.homedir() 在两个平台上都返回正确的用户目录。
  const home = os.homedir()
  if (home && rootPath.startsWith(`${home}${path.sep}`)) return `~${rootPath.slice(home.length)}`
  return rootPath
}

function normalizeProjectRepo(project: WorkspaceProject, position: number) {
  return {
    id: project.id,
    projectId: project.id,
    path: project.rootPath,
    displayPath: displayPath(project.rootPath),
    name: project.name || path.basename(project.rootPath),
    isRepo: 0,
    currentBranch: '',
    lastOpened: null,
    group: path.basename(path.dirname(project.rootPath)) || null,
    avatar: null,
    slowMode: 0,
    lastTimedOutAt: null,
    createdAt: project.createdAt,
    position,
  }
}

export function syncGitTreeProjects(projects: WorkspaceProject[]): GitTreeRepoBookmark[] {
  db.exec('BEGIN')
  try {
    const ids = projects.map((project) => project.id)
    const idsJson = JSON.stringify(ids)

    // 先清理旧数据再 upsert，避免同一路径的项目 ID 变更时触发 path UNIQUE 约束。
    stmtDeleteProjectRepos.run()
    if (ids.length) {
      stmtDeleteMissingProjects.run(idsJson)
      stmtDeleteMissingRepos.run(idsJson)
    } else {
      db.exec('DELETE FROM git_tree_projects')
      db.exec('DELETE FROM git_tree_repos')
    }

    projects.forEach((project, position) => {
      const row = normalizeProjectRepo(project, position)
      stmtUpsertProject.run({
        id: row.projectId,
        name: row.name,
        avatar: row.avatar,
        createdAt: row.createdAt,
        position: row.position,
      })
      stmtUpsertRepo.run({
        id: row.id,
        projectId: row.projectId,
        path: row.path,
        displayPath: row.displayPath,
        name: row.name,
        isRepo: row.isRepo,
        currentBranch: row.currentBranch,
        lastOpened: row.lastOpened,
        group: row.group,
        avatar: row.avatar,
        slowMode: row.slowMode,
        lastTimedOutAt: row.lastTimedOutAt,
      })
      stmtInsertProjectRepo.run({ projectId: row.projectId, repoId: row.id, position })
    })
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return getAllGitTreeRepos()
}

export function getAllGitTreeRepos(): GitTreeRepoBookmark[] {
  return stmtAllRepos.all().map(rowToRepo)
}

export function getGitTreeRepoById(id: string): GitTreeRepoBookmark | undefined {
  const row = stmtRepoById.get(id)
  return row ? rowToRepo(row) : undefined
}

export function getGitTreeRepoByProjectId(projectId: string): GitTreeRepoBookmark | undefined {
  const row = stmtRepoByProjectId.get(projectId)
  return row ? rowToRepo(row) : undefined
}

export function gitTreeRepoExistsByPath(repoPath: string): boolean {
  return !!stmtRepoByPath.get(repoPath)
}

export function markGitTreeRepoOpened(repoId: string): void {
  stmtMarkRepoOpened.run({ id: repoId, lastOpened: new Date().toISOString() })
}

export function getGitTreeRepoStatusSummaries(repoIds: string[]): Record<string, GitTreeRepoStatusCacheEntry> {
  if (!repoIds.length) return {}
  const rows = stmtStatusByRepoIds.all(JSON.stringify(repoIds)) as any[]
  const out: Record<string, GitTreeRepoStatusCacheEntry> = {}
  for (const row of rows) {
    out[row.repo_id] = {
      ahead: row.ahead,
      behind: row.behind,
      hasChanges: !!row.has_changes,
      hasStaged: !!row.has_staged,
      hasUnstaged: !!row.has_unstaged,
      hasRemote: !!row.has_remote,
      currentBranch: row.current_branch ?? '',
      isRepo: !!row.is_repo,
      computedAt: row.computed_at,
    }
  }
  return out
}

export function upsertGitTreeRepoStatusSummary(
  repoId: string,
  summary: {
    ahead: number
    behind: number
    hasChanges: boolean
    hasStaged: boolean
    hasUnstaged: boolean
    hasRemote: boolean
    currentBranch: string
    isRepo: boolean
  },
): void {
  stmtUpsertRepoStatus.run({
    repoId,
    ahead: summary.ahead,
    behind: summary.behind,
    hasChanges: summary.hasChanges ? 1 : 0,
    hasStaged: summary.hasStaged ? 1 : 0,
    hasUnstaged: summary.hasUnstaged ? 1 : 0,
    hasRemote: summary.hasRemote ? 1 : 0,
    currentBranch: summary.currentBranch,
    isRepo: summary.isRepo ? 1 : 0,
    computedAt: new Date().toISOString(),
  })
}

export function updateGitTreeRepoSummary(summary: GitTreeProjectSummary): void {
  const repo = getGitTreeRepoByProjectId(summary.projectId)
  if (!repo) return
  stmtUpsertRepo.run({
    id: repo.id,
    projectId: summary.projectId,
    path: summary.rootPath,
    displayPath: displayPath(summary.rootPath),
    name: summary.name,
    isRepo: summary.isRepo ? 1 : 0,
    currentBranch: summary.currentBranch,
    lastOpened: repo.lastOpened ?? null,
    group: repo.group ?? null,
    avatar: repo.avatar ?? null,
    slowMode: repo.slowMode ? 1 : 0,
    lastTimedOutAt: repo.lastTimedOutAt ?? null,
  })
  upsertGitTreeRepoStatusSummary(repo.id, {
    ahead: summary.aheadCount,
    behind: 0,
    hasChanges: summary.hasChanges,
    hasStaged: false,
    hasUnstaged: summary.hasChanges,
    hasRemote: Boolean(summary.currentBranch),
    currentBranch: summary.currentBranch,
    isRepo: summary.isRepo,
  })
}

export function getGitTreeSelectionState(projectId: string): GitTreeSelectionState | null {
  const row = stmtSelectionByProject.get(projectId) as any
  if (!row) return null
  return {
    projectId: row.project_id,
    repoId: row.repo_id,
    selectedCommitHash: row.selected_commit_hash ?? '',
    selectedFilePath: row.selected_file_path ?? '',
    updatedAt: row.updated_at,
  }
}

export function saveGitTreeSelectionState(projectId: string, selectedCommitHash: string, selectedFilePath: string): void {
  const repo = getGitTreeRepoByProjectId(projectId)
  if (!repo) return
  stmtUpsertSelection.run({
    projectId,
    repoId: repo.id,
    selectedCommitHash,
    selectedFilePath,
    updatedAt: new Date().toISOString(),
  })
}

export function getGitTreeDbPath(): string {
  return dbPath()
}

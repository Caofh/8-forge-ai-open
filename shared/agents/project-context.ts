/**
 * 本机会话归档库（sessions.sqlite）的位置。
 *
 * 会话记录不在工作区，模型的 read_file 读不到；给出库文件位置 + 归档字段 + 可直接
 * 执行的查询语句，模型才能按用户所问「查一下这个项目归档了哪些会话」真的去查，
 * 而不是凭对话历史猜。
 *
 * 路径一律由主进程按运行环境解析（线上 ~/8-forge-ai、本地开发 ~/8-forge-ai-dev），
 * 共享层只负责展示，不拼任何目录。
 */
export interface AgentSessionArchiveInfo {
  /** 展示用目录（用户主目录替换成 ~），可直接粘进终端执行 */
  displayDir: string
  /** 库文件名（sessions.sqlite） */
  fileName: string
  /** 当前项目 id：查询时用它过滤 agent_sessions.project_id */
  projectId: string
}

/** 传给大模型的非敏感项目环境信息 */
export interface AgentProjectContext {
  appName: string
  appVersion: string
  platform: string
  /** 应用数据 / 配置根目录（线上如 ~/8-forge-ai，本地/测试如 ~/8-forge-ai-dev） */
  appDataRoot: string
  /** Agent 配置目录（含 config.json，内容不入 prompt） */
  agentsConfigDir: string
  /** 当前应用安装 / 源码根目录 */
  applicationRoot: string
  /** run_command 默认工作目录 */
  shellDefaultCwd: string
  /**
   * 本机会话归档库的位置 + 当前项目 id。
   *
   * 只在「这次对话确实属于某个已登记项目」时给出：归档是**按项目**归档的，
   * 没有项目归属（问AI 窗口、工作目录没登记成项目的会话）时给出库路径也无法过滤，
   * 只有让模型全表扫描一条路 —— 这份上下文宁可不给。
   */
  sessionArchive?: AgentSessionArchiveInfo
  /** 项目级自定义 Prompt */
  customPrompt?: string
  /** 项目级长期记忆 */
  memory?: string
}

/**
 * 「会话归档」这一段提示词。
 *
 * 三件事必须一起写清楚，缺任何一条模型都会用错：
 *  1. 库文件在哪、归档标记是哪个字段（archived_at 非 NULL 即已归档）；
 *  2. 当前项目 id（否则它不知道按什么过滤，只能扫全表）；
 *  3. 只能取元数据列 —— messages_json 单行就可能是几十 MB，列一张表就会把上下文撑爆。
 *
 * 顺带强调只读：这个库归应用所有，应用正以 WAL 模式打开着，外部连接只该 SELECT。
 */
function formatSessionArchiveBlock(archive: AgentSessionArchiveInfo): string {
  // 项目 id 会进单引号里的 SQL 字面量：与 documentStorageBlock 同一处理，转义单引号。
  const projectId = archive.projectId.replace(/'/g, "''")
  return `
 - Archived sessions (this app's own conversation archive, stored in local SQLite): ${archive.displayDir}/${archive.fileName}
   - Tables: agent_sessions (main sessions), agent_child_sessions (sub-sessions, linked by session_id). Archive marker column: archived_at — a timestamp means archived, NULL means still active.
   - Current project id (matched against agent_sessions.project_id): ${archive.projectId}
   - When the user asks about 归档会话 / archived conversations / 归档记录 of this project, query that file directly instead of guessing. The listing must cover ALL archived sessions of this project by default — never append a LIMIT / "latest N" cutoff unless the user explicitly asks for only the newest ones, e.g.
     cd ${archive.displayDir} && sqlite3 -readonly ${archive.fileName} "SELECT id, title, archived_at, updated_at, message_count FROM agent_sessions WHERE project_id = '${projectId}' AND archived_at IS NOT NULL ORDER BY archived_at DESC;"
   - Archived sub-sessions live in agent_child_sessions (same archived_at marker; join to agent_sessions via session_id for the project filter).
   - Always pass sqlite3 -readonly and run SELECT only: the app owns this file and keeps it open in WAL mode, so it must never be written from the shell.
   - Select metadata columns only: messages_json can be tens of megabytes on a single row, so never select it for a listing (id / title / timestamps stay small even for hundreds of rows); read one session's content one row at a time (... WHERE id = '<session id>'), and only if the user actually needs the content. If a full listing is very long, summarise it in your reply — do not silently trim the query.`
}

export function formatProjectContextBlock(project: AgentProjectContext): string {
  const archive = project.sessionArchive
    ? formatSessionArchiveBlock(project.sessionArchive)
    : ''
  return `
 
 Project environment (paths and metadata only; API keys and other secrets are never included):
 - Application: ${project.appName} v${project.appVersion}
 - OS platform: ${project.platform}
 - App data / config root: ${project.appDataRoot}
 - Agent settings directory: ${project.agentsConfigDir} (model profiles in config.json, local only)
 - Application root: ${project.applicationRoot}
 - Current workspace root (shell cwd for this chat): ${project.shellDefaultCwd}${archive}
 
 Use these paths when helping with local files, builds, or repo tasks. Do not ask the user to paste API keys or secrets into chat.`
}

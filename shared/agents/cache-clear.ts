/**
 * 「清除缓存」模块：日志清理的结果统计与清理前速览。
 *
 * 语义（重要）：只清理「日志」，**不动**会话记录与归档记录。
 *  - 清理：模型调用日志（含 Token 用量统计、模型调用日志面板数据，同源 modelLogs 表）
 *    与运行时日志（agent_session_events：文本分片、工具调用、流水线阶段等运行过程记录）；
 *  - 保留：会话记录（agent_sessions）与子会话记录（agent_child_sessions），
 *    其中 archived_at 非空的行即「归档记录」，一律原样保留。
 */
export interface CacheClearLogsResult {
  /** 已清除的模型调用日志条数（Token 用量统计与模型调用日志共用该表数据） */
  modelLogRows: number
  /** 已清除的运行时日志条数（上界近似值，见 CacheClearLogsSummary.events） */
  events: number
  /** 清理完成后磁盘上仍保留的会话记录数量（精确值，清理后回读） */
  sessions: number
  /** 清理完成后磁盘上仍保留的子会话记录数量（精确值，清理后回读） */
  childSessions: number
  /** 保留的归档主会话数量（archived_at 非空，精确值） */
  archivedSessions: number
  /** 保留的归档子会话数量（archived_at 非空，精确值） */
  archivedChildSessions: number
  /** 本次实际释放的磁盘字节数（清理前后数据库文件占用之差，精确值） */
  reclaimedBytes: number
  /**
   * 是否走「重建库文件」路径完成清理。
   *
   * true 表示把保留表搬进新库、旧库文件整体丢弃，磁盘占用立即回收；
   * false 表示退化为原地清空（磁盘空间不足等极端情况），
   * 日志内容已清除但库文件占用不会立即缩小。
   */
  compacted: boolean
  /**
   * 磁盘是否仍在后台释放中。
   *
   * 重建路径下旧库是「改名 + 后台删除」的：接口返回时 20G 级旧库已不再占用原路径，
   * 但真实删除还在后台进行（实测 22G 约 0.1s）。为不阻塞界面，清理会先返回结果，
   * 删完后由主进程推送 `agent:cache-clear-disk-released` 更新最终释放量。
   */
  pendingDiskRelease: boolean
  /** 模型调用日志库是否需要等后台删除完成（同上，两个库各自独立） */
  pendingModelLogRelease: boolean
}

/**
 * 「清除缓存」：清理前的日志规模速览，用于确认弹窗提示。
 *
 * 计数全部走廉价查询（小表 COUNT + 事件表 MAX(rowid) + 文件 stat），
 * 即使 20G 级库也能在毫秒级返回。
 */
export interface CacheClearLogsSummary {
  /** 模型调用日志条数（精确值） */
  modelLogRows: number
  /**
   * 运行时日志条数：**上界近似值**。
   *
   * 该表可达 2000 万行以上，精确 COUNT 需要全表扫描（实测 21G 库 15s 仍未返回），
   * 因此改用 `MAX(rowid)`（B-Tree 最右页，O(log n)，实测 3ms）。
   * 事件只追加不修改，但删除会话时会按线程删除事件，所以该值是上界、可能偏大。
   */
  events: number
  /** 会被保留的会话记录数量（精确值） */
  sessions: number
  /** 会被保留的子会话记录数量（精确值） */
  childSessions: number
  /** 会被保留的归档主会话数量（精确值） */
  archivedSessions: number
  /** 会被保留的归档子会话数量（精确值） */
  archivedChildSessions: number
  /**
   * 日志所在库文件当前占用的磁盘字节数（含 WAL / SHM，精确值）。
   *
   * 注意：这是**整个库文件**的大小，其中也包含不参与清理的会话与归档正文
   * （例如清理后日志表为空、文件里只剩保留数据的场景），因此界面上表述为
   * 「库文件占用」而非「日志占用」。
   */
  logBytes: number
}

/**
 * 清理后统计「还剩多少日志占用」，用于展示后台删除是否已完成。
 *
 * 与 CacheClearLogsSummary 的区别：这里是清理后的现场（会话日志库刚被重建、
 * 模型日志库可能还在后台删除），因此模型日志条数直接读库、不额外开连接。
 */
export interface CacheClearLogsResidual {
  /** 清理后模型调用日志条数（重建/删库后应为 0） */
  modelLogRows: number
  /** 清理后运行时日志条数（应为 0） */
  events: number
  /** 清理后日志所在库文件仍占用的磁盘字节数（含 WAL / SHM，也含保留的会话与归档正文） */
  logBytes: number
  /** 磁盘是否仍在后台释放中 */
  releasing: boolean
}

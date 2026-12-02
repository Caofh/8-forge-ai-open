import fs from 'node:fs'
import path from 'node:path'
import { DOCUMENTS_DIR_ENV, getAgentsDir } from '../../app/paths'

export const SQL_DB_DIR_NAME = 'sql-DB'

export function getSqlDbDir(): string {
  const dir = path.join(getAgentsDir(), SQL_DB_DIR_NAME)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function getSqlDbPath(fileName: string): string {
  return path.join(getSqlDbDir(), fileName)
}

/** 「文档」库文件名：与其它 SQLite 库一起放在 sql-DB 目录。 */
export const DOCUMENTS_DB_FILE_NAME = 'documents.sqlite'

/**
 * 「会话」库文件名。
 *
 * 与 DOCUMENTS_DB_FILE_NAME 同一个理由提炼到这里：独立文档窗口要把读取指向
 * 主实例的这份库（见 SHARED_SESSIONS_DB_ENV），而 session-db 又用它拼自己的路径。
 * 名字只留一处，两边的指向才不会各说一套。
 */
export const SESSIONS_DB_FILE_NAME = 'sessions.sqlite'

/**
 * 「文档」库所在目录：默认与其它库一致（agents/sql-DB）。
 *
 * 只有独立文档窗口（临时实例）会通过 8_FORGE_DOCUMENTS_DIR 覆盖：临时实例的数据根
 * 目录是自己那份临时目录，必须被指回主实例的 sql-DB，两个窗口才会看到同一份文档。
 */
export function getDocumentsDbDir(): string {
  const fromEnv = (process.env[DOCUMENTS_DIR_ENV] || '').trim()
  if (!fromEnv) return getSqlDbDir()
  fs.mkdirSync(fromEnv, { recursive: true })
  return fromEnv
}

export function getDocumentsDbPath(): string {
  return path.join(getDocumentsDbDir(), DOCUMENTS_DB_FILE_NAME)
}

/**
 * 「文档」库的旧位置（迁移用）：应用数据根目录下的 documents.sqlite。
 *
 * 从「实际使用的文档库目录」（getDocumentsDbDir）上溯两级（sql-DB → agents → 根目录）推导，
 * 而不是用 getAppRootDir() / getSqlDbDir()：独立文档窗口是临时实例，它的
 * getAppRootDir() 与 getSqlDbDir() 都指向自己的临时目录，而文档库实际落在**主实例**的
 * sql-DB 下（8_FORGE_DOCUMENTS_DIR 指回主实例）。
 * 顺着「实际用的目录」反推，主实例与独立文档窗口才能对准同一个旧库（主实例根目录）。
 */
export function getLegacyDocumentsDbPath(): string {
  const appRootDir = path.dirname(path.dirname(getDocumentsDbDir()))
  return path.join(appRootDir, DOCUMENTS_DB_FILE_NAME)
}

/**
 * 「文档」库迁移结果。
 *
 * `resolvedPath` 是调用方最终应当打开的库文件：无需迁移或迁移成功时是新位置，
 * 复制失败时回退为旧位置（宁可继续用旧库，也不要另开一份空库）。
 */
export interface LegacyDocumentsMigrationResult {
  /** 本次是否真的把旧库搬到了新位置 */
  migrated: boolean
  from: string
  to: string
  resolvedPath: string
}

/**
 * 把旧位置（应用数据根目录）的「文档」库迁到 sql-DB。
 *
 * 供应用启动时调用，**不打开数据库**：升级到「文档库并入 sql-DB」的版本后，
 * 第一次启动就自动完成搬迁，用户不必先打开文档窗口，也不必手动搬文件。
 *
 * 新旧位置如何取舍全部由 migrateSqliteDatabaseFiles 决定（只此一份规则），
 * 这里只额外回答「这次是不是真的搬了」，供启动日志使用：
 *  - 旧库不存在、或新位置已有一份可用的库 → 不动，迁移未发生；
 *  - 新位置只剩一份不可用的残留（0 字节 / 半成品）而旧库有数据 → 用旧库覆盖它，
 *    否则历史文档会被永久搁在一边。
 */
export function migrateLegacyDocumentsDatabase(): LegacyDocumentsMigrationResult {
  const from = getLegacyDocumentsDbPath()
  const to = getDocumentsDbPath()
  const hadLegacy = fs.existsSync(from)
  const resolvedPath = migrateSqliteDatabaseFiles(from, to, { replaceUnusableTarget: true })
  return {
    // 旧库搬走后原文件会被删掉，因此「迁移发生过」= 本来有旧库 + 最终落在新位置 + 旧库已不在。
    migrated: hadLegacy && resolvedPath === to && !fs.existsSync(from),
    from,
    to,
    resolvedPath,
  }
}

/**
 * 生成「卸载待删除文件」用的唯一临时名。
 *
 * 删除 GB 级库文件时，同步 unlink 会阻塞等待磁盘元数据落盘（20G 实测约 0.6~1s）。
 * 标记删除时先把文件 rename 成该临时名（同目录 rename 只改元数据，微秒级），再异步删除，
 * 用户感知的清理耗时就不会被磁盘 IO 拖住。
 */
export function nextSqliteRemovalPath(basePath: string): string {
  return `${basePath}.removing-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 生成「重建库文件」用的临时名（清理日志时的新库先写到这里）。
 *
 * 与 `.removing-` 前缀刻意区分：`.removing-*` 是待删除的旧库，可以随时删；
 * `.rebuilding-*` 是正在写入的新库，只有在重建失败、确定无人再写入时才可清理。
 */
export function nextSqliteRebuildPath(basePath: string): string {
  return `${basePath}.rebuilding-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 数据库文件及其附属文件的所有后缀（主库、WAL、SHM）。
 */
const SQLITE_FILE_SUFFIXES = ['-wal', '-shm', '']

/**
 * 「清除缓存」重建库时的目标 page_size。
 *
 * 会话日志库膨胀到 20G 后页是离散分布的，重建时的写入随机度很高；实测同一份
 * 1.78GB 保留数据（249 会话 / 244 子会话）重建耗时：
 *   4096B → 6.1~9.2s（默认值，最慢）  8192B → 4.0~5.0s
 *   16384B → 2.7~4.1s（最快）        32768B → 3.0~3.1s
 * 而日常写日志（WAL 顺序追加）8KB 与 16KB 吞吐相当、64KB 明显变慢，故取 8192B：
 * 既把 20G 级库的清理压到 4~5s，又不为此牺牲日志写入速度。
 *
 * 注意：page_size 只在「新建空库」时生效，VACUUM 无法把已有库改成该值，
 * 因此只有走重建路径的清理会带上它，日常打开的旧库维持原样。
 */
export const SQLITE_REBUILD_PAGE_SIZE = 8192

/**
 * 原地收缩 SQLite 库文件：删空日志表后，让文件真正缩小。
 *
 * 场景：重建路径不可用（跨卷 rename 失败、磁盘空间不足等）时，退化为「原地清空日志表」。
 * 此时日志表已空，VACUUM 只需搬运剩下的保留数据（实测 1.19GB 库 768ms，
 * 文件从 1189MB 收缩到 4.2MB），无需额外的截断技巧。
 *
 * 必须在 DELETE 日志模式、且没有其他连接/写事务时调用（WAL 下 VACUUM 不能收缩文件）。
 */
export function compactSqliteFileInPlace(client: { exec(sql: string): void }): void {
  try {
    client.exec('PRAGMA journal_mode = DELETE')
  } catch (error) {
    console.warn('[sql-DB] failed to switch journal mode before compacting:', error)
    return
  }
  try {
    client.exec('VACUUM')
  } catch (error) {
    // 原地整理失败不影响「日志已清空」这一结果，最坏情况只是磁盘占用暂未归还。
    console.warn('[sql-DB] failed to vacuum database in place:', error)
  }
}

export function sqliteDatabaseFilePaths(basePath: string): string[] {
  return SQLITE_FILE_SUFFIXES.map((suffix) => `${basePath}${suffix}`)
}

/**
 * 删除 SQLite 主库及其 WAL / SHM 附属文件，用于「清除缓存」时真正释放磁盘占用。
 *
 * 说明：delete + VACUUM 只能回收空闲页，对已经膨胀到 GB 级的库既慢又需要额外临时空间；
 * 直接删库文件再重建是同等语义下最稳妥、最省空间的清理方式。
 *
 * 实现上先 rename 成唯一临时名，再后台删除：调用方只等一次元数据改动，不必等磁盘回收完成。
 * 删除失败（文件被占用等）时返回 false，由调用方决定是否退化成逻辑清空。
 */
export function removeSqliteDatabaseFiles(
  basePath: string,
  removalPath = nextSqliteRemovalPath(basePath),
): boolean {
  if (!moveSqliteDatabaseFilesAside(basePath, removalPath)) return false
  scheduleRemoval(removalPath)
  return true
}

/**
 * 「清除缓存」后台删除完成的监听者。
 *
 * 删库是「改名 + 后台删除」：调用方返回时磁盘占用已从原路径消失，但 20G 级文件的
 * 真实删除与空间归还仍在后台（实测 22G 约 0.1s）。主进程借此在收尾后推送一次通知，
 * 让界面把「正在后台释放」收敛为最终结果，而不用轮询。
 */
let removalCompletionListener: (() => void) | null = null

/** 注册后台删除完成监听（由 agentService 注入，用于向渲染层推送最终状态）。 */
export function onSqliteRemovalCompleted(listener: () => void): void {
  removalCompletionListener = listener
}

function notifyRemovalCompleted(): void {
  const listener = removalCompletionListener
  if (!listener) return
  setTimeout(() => {
    try {
      listener()
    } catch (error) {
      console.warn('[sql-DB] removal completion listener failed:', error)
    }
  }, 0)
}

/**
 * 丢弃数据库的 WAL / SHM 附属文件（仅在确定其内容不再需要时调用）。
 *
 * 为什么必须显式丢弃：sessions.sqlite 的 WAL 实测可达 490MB。关闭最后一个连接时，
 * SQLite 会先把 WAL 回写（checkpoint）进主库——对一个我们马上要整体丢弃的旧库来说，
 * 这是纯粹的浪费：实测 `db.close()` 因此耗时 **50.3 秒**（主库 22G、WAL 490MB），
 * 而先删掉 WAL/SHM 再关闭只需 **0ms**。
 *
 * 安全性：调用方必须已把需要保留的数据从连接中读出（例如已完成 INSERT..SELECT 并 DETACH），
 * 否则会丢数据。这里只做删除，不做任何校验。
 */
export function discardSqliteWalFiles(basePath: string): void {
  for (const suffix of ['-wal', '-shm'] as const) {
    try {
      fs.unlinkSync(`${basePath}${suffix}`)
    } catch {
      // 文件不存在即视为已丢弃。
    }
  }
}

/** 把待删除文件移动到唯一临时名：同目录 rename，不走数据拷贝，微秒级完成。 */
function moveSqliteDatabaseFilesAside(basePath: string, removalPath: string): boolean {
  let moved = true
  for (const filePath of sqliteDatabaseFilePaths(basePath)) {
    if (!fs.existsSync(filePath)) continue
    try {
      fs.renameSync(filePath, `${removalPath}${filePath.slice(basePath.length)}`)
    } catch (error) {
      // rename 失败时退回同步删除：慢一点，但要保证「清除」真的生效。
      try {
        fs.rmSync(filePath, { force: true })
      } catch (removeError) {
        moved = false
        console.warn('[sql-DB] failed to remove database file:', filePath, removeError)
      }
    }
  }
  return moved
}

/**
 * 异步删除已改名的文件，不阻塞调用方。
 *
 * 删的是本次 rename 出来的唯一临时名，且此时旧句柄已关闭、新库已占回原路径，
 * 因此即便删除失败也只会在磁盘上留下 `<库名>.removing-*` 孤儿文件，不影响功能，
 * 下次启动时由 cleanupPendingRemovals() 兜底清掉。
 */
function scheduleRemoval(removalPath: string): void {
  const tasks: Array<Promise<unknown>> = []
  for (const target of sqliteDatabaseFilePaths(removalPath)) {
    if (!fs.existsSync(target)) continue
    tasks.push(
      fs.promises.rm(target, { force: true }).catch((error) => {
        console.warn('[sql-DB] failed to remove database file in background:', target, error)
      }),
    )
  }
  if (!tasks.length) return
  const tracked = Promise.all(tasks)
  pendingRemovals.add(tracked)
  void tracked.finally(() => {
    pendingRemovals.delete(tracked)
    if (!pendingRemovals.size) notifyRemovalCompleted()
  })
}

/** 正在后台删除的批任务：全部完成后才通知「磁盘已释放」。 */
const pendingRemovals = new Set<Promise<unknown>>()

/** 当前是否仍有后台删除在进行（用于判断「是否还需要等磁盘释放」）。 */
export function hasPendingSqliteRemovals(): boolean {
  return pendingRemovals.size > 0
}

/**
 * 清理历史遗留的待删除文件（上次清理时后台删除被中断、或应用在删除完成前退出）。
 * 属于纯善后逻辑：新库已建好，这些文件不再被任何连接持有，可安全删除。
 *
 * 只清理 `.removing-*`：那是「已经确定要丢掉」的旧库；
 * `.rebuilding-*` 是可能还在写入的新库，绝不能在这里顺手删掉。
 */
export function cleanupPendingRemovals(): void {
  try {
    const dir = getSqlDbDir()
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.includes('.removing-')) continue
      const target = path.join(dir, entry)
      void fs.promises.rm(target, { force: true }).catch((error) => {
        console.warn('[sql-DB] failed to remove leftover database file:', target, error)
      })
    }
  } catch (error) {
    console.warn('[sql-DB] failed to scan leftover database files:', error)
  }
}

/**
 * 数据库「文件族」整体改名：主库 + WAL + SHM 一起搬。
 *
 * 「清除缓存」替换库文件时，旧库必须整体让位：主库与它的 WAL 一起搬到备份位置，
 * 任何一个文件搬不动都算失败，由调用方回滚。这样清理过程无论在哪一步出错，
 * 会话记录与归档记录都能原样搬回来。
 *
 * 同目录 rename 只改元数据，GB 级库也是微秒级；不做任何删除动作。
 */
function moveSqliteFamily(fromBase: string, toBase: string): boolean {
  let moved = true
  for (const filePath of sqliteDatabaseFilePaths(fromBase)) {
    if (!fs.existsSync(filePath)) continue
    const target = `${toBase}${filePath.slice(fromBase.length)}`
    try {
      fs.renameSync(filePath, target)
    } catch (error) {
      moved = false
      console.warn('[sql-DB] failed to move database file:', filePath, '->', target, error)
    }
  }
  return moved
}

/** 把旧库文件族搬到备份位置（只改名，不删除）。 */
export function stashSqliteDatabaseFamily(basePath: string, stashPath: string): boolean {
  return moveSqliteFamily(basePath, stashPath)
}

/** 把新库文件族搬到正式位置。 */
export function promoteSqliteDatabaseFamily(freshPath: string, basePath: string): boolean {
  return moveSqliteFamily(freshPath, basePath)
}

/**
 * 把备份文件族搬回正式位置（回滚用）。
 *
 * 回滚本身也必须是无损的，因此不直接删除正式位置上的文件，而是：
 *  1. 把正式位置上「没能就位 / 校验不通过的新库」改名挪到临时位置（只改名，不删除）；
 *  2. 备份搬回正式位置；
 *  3. 回滚成功后，才把第 1 步挪走的半成品交给后台删除；回滚失败则把它搬回去，
 *     保证至少还有一份可用数据留在正式路径上。
 *
 * 第 1 步必须存在：Windows 下 rename 遇到目标已存在会直接失败，不做让位就搬不回来。
 */
export function restoreSqliteDatabaseFamily(stashPath: string, basePath: string): boolean {
  const scratchPath = nextSqliteRemovalPath(basePath)
  const hasIncomplete = sqliteDatabaseFilePaths(basePath).some((filePath) => fs.existsSync(filePath))
  if (hasIncomplete && !moveSqliteFamily(basePath, scratchPath)) {
    console.warn('[sql-DB] failed to move incomplete database aside, keeping it in place')
    return false
  }

  if (!moveSqliteFamily(stashPath, basePath)) {
    console.warn('[sql-DB] failed to restore stashed database, trying to move incomplete copy back')
    if (hasIncomplete) moveSqliteFamily(scratchPath, basePath)
    return false
  }

  if (hasIncomplete) scheduleRemoval(scratchPath)
  return true
}

/** 同目录 rename 失败（被占用等）时的退化路径：整文件复制新库。 */
export function copySqliteDatabaseFamily(sourceBase: string, targetBase: string): boolean {
  let copied = true
  for (const filePath of sqliteDatabaseFilePaths(sourceBase)) {
    if (!fs.existsSync(filePath)) continue
    const target = `${targetBase}${filePath.slice(sourceBase.length)}`
    try {
      fs.copyFileSync(filePath, target)
      fs.rmSync(filePath, { force: true })
    } catch (error) {
      copied = false
      console.warn('[sql-DB] failed to copy database file into place:', filePath, '->', target, error)
    }
  }
  return copied
}

/** 新库已就位并校验通过后，把备份文件族交给后台删除。 */
export function releaseSqliteDatabaseFamily(stashPath: string): void {
  scheduleRemoval(stashPath)
}

/**
 * 把旧库的 WAL 以硬链接保留到备份位置，再删除原路径的 WAL / SHM。
 *
 * 目的是同时满足两件事：
 *  - 关闭连接前必须让原路径的 WAL 消失，否则 db.close() 会把 WAL 回写进主库
 *    （22G 主库 + 490MB WAL 实测白等 50 秒，而这些数据马上要被整体替换）；
 *  - 备份仍要带上 WAL 内容，回滚时最近写入（含刚才的会话消息）才不会丢。
 *
 * 硬链接与主库同目录、同一文件系统，不占额外磁盘空间；链接失败时退化为直接丢弃 WAL
 * （只影响「替换失败并回滚」这一极端路径下最近未 checkpoint 的写入）。
 */
export function stashSqliteWalForRollback(basePath: string, stashPath: string): void {
  const walPath = `${basePath}-wal`
  if (fs.existsSync(walPath)) {
    try {
      fs.linkSync(walPath, `${stashPath}-wal`)
    } catch (error) {
      console.warn('[sql-DB] failed to hard-link WAL for rollback:', error)
    }
  }
  discardSqliteWalFiles(basePath)
}

/**
 * 找出某个库最近一次替换留下的备份前缀（`<库名>.removing-*`）。
 *
 * 只在「主库缺失」这种异常现场使用：说明上次替换在旧库让位之后、新库就位之前中断，
 * 此时必须把备份找回来，而不是让上层新建一个空库——那等于丢掉全部会话记录。
 *
 * 只认「看起来真是 SQLite 库文件」的候选（校验文件头魔数）：同一目录里可能还躺着
 * 别的临时文件（后台删除未完成的旧库、上次重建的半成品），挑错一个就等于拿错误的库
 * 覆盖现场。魔数校验让「找不到」退化成「不处理」，而不是「用错文件」，更安全。
 */
export function findStashedSqliteFamily(basePath: string): string | null {
  const dir = path.dirname(basePath)
  const prefix = `${path.basename(basePath)}.removing-`
  let newest: { stashPath: string; mtimeMs: number } | null = null
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.startsWith(prefix)) continue
      // 同一份备份的主库 / WAL / SHM 共享前缀：去掉已知后缀后就是备份前缀。
      const suffix = SQLITE_FILE_SUFFIXES.find((item) => item && entry.endsWith(item)) ?? ''
      if (suffix) continue
      const stashPath = path.join(dir, entry)
      let mtimeMs = 0
      try {
        mtimeMs = fs.statSync(stashPath).mtimeMs
      } catch {
        continue
      }
      if (!isSqliteDatabaseFile(stashPath)) continue
      if (!newest || mtimeMs > newest.mtimeMs) newest = { stashPath, mtimeMs }
    }
  } catch (error) {
    console.warn('[sql-DB] failed to scan stashed database files:', error)
  }
  return newest?.stashPath ?? null
}

/** SQLite 主库文件头固定为 16 字节的 "SQLite format 3\0"。 */
function isSqliteDatabaseFile(filePath: string): boolean {
  let handle: number | null = null
  try {
    handle = fs.openSync(filePath, 'r')
    const header = Buffer.alloc(16)
    const read = fs.readSync(handle, header, 0, 16, 0)
    return read === 16 && header.toString('latin1') === 'SQLite format 3\u0000'
  } catch {
    return false
  } finally {
    if (handle !== null) {
      try {
        fs.closeSync(handle)
      } catch {
        // 关闭失败不影响判断结果。
      }
    }
  }
}

/**
 * 清理上次「清除缓存」中断留下的新库半成品（`<库名>.rebuilding-*`）。
 *
 * 这些临时库只在清理流程进行中才有意义：应用启动时还有它们，说明上次运行中途退出了。
 * 此时正式库一定是完好的（要么是旧库、要么是已就位的新库），可以安全丢弃，
 * 顺带把可能上 GB 的磁盘占用还回去。
 *
 * 只清理 10 分钟以前的文件，避免误删同一台机器上正在进行的重建产物。
 */
export function cleanupStaleRebuildArtifacts(): void {
  const staleBefore = Date.now() - 10 * 60 * 1000
  try {
    const dir = getSqlDbDir()
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.includes('.rebuilding-')) continue
      const target = path.join(dir, entry)
      try {
        if (fs.statSync(target).mtimeMs > staleBefore) continue
      } catch {
        continue
      }
      void fs.promises.rm(target, { force: true }).catch((error) => {
        console.warn('[sql-DB] failed to remove stale rebuilt database file:', target, error)
      })
    }
  } catch (error) {
    console.warn('[sql-DB] failed to scan stale rebuilt database files:', error)
  }
}

/** 删除重建过程留下的半成品文件（只删我们自己的临时名，绝不碰原库）。 */
export function discardSqliteRebuildArtifacts(rebuiltPath: string): void {
  for (const target of sqliteDatabaseFilePaths(rebuiltPath)) {
    try {
      fs.rmSync(target, { force: true })
    } catch (error) {
      console.warn('[sql-DB] failed to remove partial rebuilt database:', target, error)
    }
  }
}

/** 统计某个数据库及其 WAL / SHM 当前占用的字节数（不存在的文件按 0 计）。 */
export function readSqliteFileFamilyBytes(basePath: string): number {
  let total = 0
  for (const filePath of sqliteDatabaseFilePaths(basePath)) {
    try {
      total += fs.statSync(filePath).size
    } catch {
      // 文件不存在或不可读：按 0 计，不影响清理流程。
    }
  }
  return total
}

export function removeDirIfEmpty(dir: string): void {
  try {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
  } catch (error) {
    console.warn('[sql-DB] failed to remove empty legacy directory:', dir, error)
  }
}

function existingSqliteFiles(basePath: string): string[] {
  return sqliteDatabaseFilePaths(basePath).filter((filePath) => fs.existsSync(filePath))
}

/** 迁移选项。 */
export interface MigrateSqliteDatabaseOptions {
  /**
   * 新位置只剩一份**不可用**的残留（0 字节 / 半成品）时，是否用旧库把它覆盖掉。
   *
   * 适用场景：升级过程中在「会先建空库、再迁移」的旧逻辑下启动过一次，
   * 于是新位置留下 0 字节 documents.sqlite，而旧库还带着全部历史文档。
   * 默认 false：不动新位置的任何现有文件（对会话库等「新位置主库即权威」的库更安全）。
   *
   * 「不可用」以文件头魔数为准（见 isSqliteDatabaseFile）：0 字节、被截断的半成品、
   * 任意文本都算；只有真正带着 "SQLite format 3" 头的库才会被当作「已有数据」而不覆盖。
   */
  replaceUnusableTarget?: boolean
}

/**
 * 将 SQLite 主库及其 WAL/SHM 相关文件从旧路径迁移到新路径。
 * 规则：
 * - 旧文件存在但新文件不存在时，先完整复制到新目录，成功后再清理旧文件；
 * - 新路径已有可用的主库时，不覆盖，直接使用新路径；
 * - `replaceUnusableTarget` 为真且新路径主库不可用（0 字节 / 半成品）时，用旧库覆盖并清理旧文件；
 * - 迁移失败时回退使用旧主库，避免升级后误开空库；
 * - 可重复调用，适合应用启动时做平滑迁移。
 */
export function migrateSqliteDatabaseFiles(
  oldBasePath: string,
  newBasePath: string,
  options: MigrateSqliteDatabaseOptions = {},
): string {
  fs.mkdirSync(path.dirname(newBasePath), { recursive: true })
  if (!fs.existsSync(oldBasePath)) return newBasePath
  if (fs.existsSync(newBasePath)) {
    // 新位置已有一份库：正常情况直接使用它（不覆盖用户数据）。
    // 只有调用方明确要求、且这份新库其实不可用时，才继续往下走用旧库覆盖。
    if (!options.replaceUnusableTarget || isSqliteDatabaseFile(newBasePath)) return newBasePath
  }

  // 目标位置是否允许被覆盖：进入这里说明新位置或是空的，或（调用方要求时）只剩不可用残留。
  // 后者必须真的覆盖，否则复制会被「目标已存在」挡住，出现「旧库被删掉、新库还是空的」。
  const overwriteTarget = Boolean(options.replaceUnusableTarget)
  const sourceFiles = existingSqliteFiles(oldBasePath)
  try {
    for (const source of sourceFiles) {
      const target = `${newBasePath}${source.slice(oldBasePath.length)}`
      if (!overwriteTarget && fs.existsSync(target)) continue
      fs.copyFileSync(source, target)
    }
    for (const source of sourceFiles) {
      try {
        fs.unlinkSync(source)
      } catch (error) {
        console.warn('[sql-DB] copied legacy database file but failed to remove old file:', source, error)
      }
    }
    return newBasePath
  } catch (error) {
    console.warn('[sql-DB] failed to migrate legacy SQLite database, using legacy path:', oldBasePath, error)
    return fs.existsSync(oldBasePath) ? oldBasePath : newBasePath
  }
}

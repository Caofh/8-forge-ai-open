import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { getSqlDbPath } from '../agents/sql-DB/db-path'
import { getMusicFilesDir, musicFileUrlFor } from './music-files'
import {
  isUserAddedTrackKey,
  USER_FILE_TRACK_KEY_PREFIX,
  USER_URL_TRACK_KEY_PREFIX,
} from '../../shared/music/track-key'
import type {
  MyMusicAddInput,
  MyMusicAddResult,
  MyMusicOrigin,
  MyMusicRecord,
  MyMusicUpdateInput,
} from '../../shared/music/types'

/**
 * 「我的音乐」SQLite 存储。
 *
 * 位置与其它库一致：`~/8-forge-ai/agents/sql-DB/music.sqlite`
 * （开发环境 ~/8-forge-ai-dev），见 db-path.ts 的 getSqlDbPath。
 * 放在这里而不是 localStorage，是为了跟「文档 / 项目 git 地址」等本机数据同一处落盘：
 * 备份、迁移、清理都是一套逻辑，不用再为音乐单独想一份。
 *
 * 表 `my_music`：
 *   id(自增主键)、track_key(曲目业务键)、name、artist、url、
 *   origin(url|file)、origin_name(本机文件的原文件名)、created_at(加入时间)
 *
 * 为什么留一份 name / artist / url 的**副本**而不是只存 trackKey + 关联官方表：
 * 官方表里的曲子可能被下架、改名、甚至整条删掉，而用户已经把它加进「我的音乐」了 ——
 * 那时他要的仍然是「我当初加的那首歌」，而不是「一条指向已不存在的记录的引用」。
 * 存副本的代价是曲名改了不会同步（用户看到的是加入时的名字），这是有意为之。
 *
 * 两种来源（origin）落库差异：
 *  - `url`：用户手填地址，原样存；
 *  - `file`：主进程先把用户选的音频**复制**进 `<应用根目录>/music/`，
 *    再把 `forge-music://local/<文件名>` 存进 url。存协议地址而不是绝对路径，
 *    是为了「整个应用根目录搬走就能在另一台电脑继续播」（见 music-files.ts）。
 *
 * 去重按 `track_key`：同一首官方曲目点两次「应用」只会有一条。
 * 唯一索引兜底，insert 走 ON CONFLICT DO NOTHING。
 *
 * ---- 可编辑范围 ----
 *
 * 只有**用户自己手动添加**的记录（`user-url-*` / `user-file-*`，见 shared/music/track-key.ts）
 * 能编辑（updateMyMusic）；从官方推荐「应用」过来的那条是对线上表的引用，改名 / 换源
 * 会让两边脱节，因此既不给界面入口，主进程也拒绝。
 */
const DB_FILENAME = 'music.sqlite'
const TABLE_NAME = 'my_music'

let db: DatabaseSync | null = null

/** 懒初始化：模块被 import 时不打开数据库，首次读写才建库建表。 */
function getDb(): DatabaseSync {
  if (db) return db
  const database = new DatabaseSync(getSqlDbPath(DB_FILENAME))
  database.exec('PRAGMA journal_mode = WAL')
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      track_key TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      artist TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'url',
      origin_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_my_music_track_key ON ${TABLE_NAME} (track_key);
  `)
  // 老库升级：建表语句里的两列只对新建库生效，已存在的库要显式补列。
  // 默认值 'url' 正好对应升级前唯一的一种数据（都是官方曲目 / 手填地址）。
  ensureColumn(database, 'origin', "TEXT NOT NULL DEFAULT 'url'")
  ensureColumn(database, 'origin_name', "TEXT NOT NULL DEFAULT ''")
  db = database
  return db
}

/** 表里没有这一列就补上（SQLite 不支持 ADD COLUMN IF NOT EXISTS）。 */
function ensureColumn(database: DatabaseSync, column: string, definition: string) {
  const columns = database
    .prepare(`PRAGMA table_info(${TABLE_NAME})`)
    .all()
    .map((row) => String((row as { name?: unknown }).name ?? ''))
  if (columns.includes(column)) return
  database.exec(`ALTER TABLE ${TABLE_NAME} ADD COLUMN ${column} ${definition}`)
}

function toOrigin(value: unknown): MyMusicOrigin {
  return String(value ?? '') === 'file' ? 'file' : 'url'
}

function rowToRecord(row: Record<string, unknown>): MyMusicRecord {
  return {
    id: Number(row.id),
    trackKey: String(row.track_key ?? ''),
    name: String(row.name ?? ''),
    artist: String(row.artist ?? ''),
    url: String(row.url ?? ''),
    origin: toOrigin(row.origin),
    originName: String(row.origin_name ?? ''),
    createdAt: String(row.created_at ?? ''),
  }
}

/** 全部「我的音乐」，按加入时间升序（后加入的排在后面，符合「追加」的直觉）。 */
export function listMyMusic(): MyMusicRecord[] {
  return getDb()
    .prepare(`
      SELECT id, track_key, name, artist, url, origin, origin_name, created_at
      FROM ${TABLE_NAME}
      ORDER BY created_at ASC, id ASC
    `)
    .all()
    .map(rowToRecord)
}

/**
 * 加入「我的音乐」（官方曲目点「应用」走这条）。
 *
 * `trackKey` 已存在时**不改动原记录**（ON CONFLICT DO NOTHING）并返回 false：
 * 用户重复点「应用」不该把「加入时间」刷新掉，列表顺序也不该因此跳动。
 * 返回 true / false 让界面能区分「新加进来」与「本来就有」。
 */
export function addMyMusic(track: {
  trackKey: string
  name: string
  artist: string
  url: string
}): boolean {
  const trackKey = (track.trackKey || '').trim()
  const url = (track.url || '').trim()
  if (!trackKey || !url) return false
  const result = getDb()
    .prepare(`
      INSERT INTO ${TABLE_NAME} (track_key, name, artist, url, origin, origin_name, created_at)
      VALUES (?, ?, ?, ?, 'url', '', ?)
      ON CONFLICT(track_key) DO NOTHING
    `)
    .run(
      trackKey,
      (track.name || '').trim(),
      (track.artist || '').trim(),
      url,
      new Date().toISOString(),
    )
  return Number(result.changes) > 0
}

/**
 * 用户自定义新增（「我的音乐」里的「添加」）。
 *
 * 与 `addMyMusic` 分开而不是合并成一个函数：官方的「应用」语义是「把某个已有曲目
 * 建立引用」，同 key 重复就该无效；而这里用户是主动添加一首**自己的**音乐，
 * 需要给他明确的失败原因（地址为空、文件不存在、同名文件复制失败…），
 * 也要把落库后的完整记录返回给界面直接用。
 *
 * `track_key` 生成规则（决定「什么算同一首」）：
 *  - url 模式：`user-url-<地址哈希>` —— 同一地址重复添加识别为「已存在」；
 *  - file 模式：`user-file-<文件内容哈希>` —— 按**内容**而不是文件名去重。
 *
 * 文件模式为什么用内容哈希：用户完全可能把同一首歌存成 `song.mp3` 和 `song (1).mp3`
 * 再分别添加一次，按文件名去重会让它们各自复制一份到 `music/` 里（实测如此），
 * 列表里出现两行「同一首歌」，磁盘上还多一份副本。内容哈希能把这种情况收敛成一条。
 * 代价是同一首歌改名后无法再添加第二条 —— 这正是期望行为。
 */
export function addMyMusicCustom(input: MyMusicAddInput): MyMusicAddResult {
  const origin = toOrigin(input?.origin)
  const name = (input?.name || '').trim()
  const artist = (input?.artist || '').trim()

  if (!name) return fail('曲目名称不能为空')

  if (origin === 'url') {
    const url = (input?.url || '').trim()
    if (!url) return fail('音频地址不能为空')
    if (!/^https?:\/\//i.test(url) && !url.startsWith('forge-music://')) {
      return fail('音频地址需要以 http:// 或 https:// 开头')
    }
    return insertCustom({
      trackKey: `${USER_URL_TRACK_KEY_PREFIX}${hashText(url)}`,
      name,
      artist,
      url,
      origin: 'url',
      originName: '',
    })
  }

  const sourcePath = (input?.sourcePath || '').trim()
  if (!sourcePath) return fail('请选择本地音乐文件')

  // 先算内容哈希，命中已有记录时**连复制都不做**（省一次无用的文件拷贝）。
  let contentKey = ''
  try {
    contentKey = `${USER_FILE_TRACK_KEY_PREFIX}${fileContentHash(sourcePath)}`
  } catch (error) {
    return fail(describeFileError(error))
  }
  if (hasTrackKey(contentKey)) {
    return { ok: false, message: '这首已经在「我的音乐」里了', record: null }
  }

  let copied: { url: string; fileName: string }
  try {
    copied = copyMusicFileIntoApp(sourcePath)
  } catch (error) {
    return fail(describeFileError(error))
  }
  const result = insertCustom({
    trackKey: contentKey,
    name,
    artist,
    url: copied.url,
    origin: 'file',
    originName: sourcePath.split(/[/\\]/).pop() || copied.fileName,
  })
  // 入库失败（并发下别的窗口刚加过同一条）：刚复制进来的那份是多余的，删掉不留孤儿文件。
  if (!result.ok) {
    try {
      fs.rmSync(path.join(getMusicFilesDir(), copied.fileName), { force: true })
    } catch (error) {
      console.warn('[music] failed to remove duplicated copied file:', copied.fileName, error)
    }
  }
  return result
}

/** 这个 track_key 是否已被**其它**行占用（编辑时用：自己那一行不算冲突）。 */
function hasTrackKeyExcept(trackKey: string, selfId: number): boolean {
  const row = getDb()
    .prepare(`SELECT id FROM ${TABLE_NAME} WHERE track_key = ? AND id <> ? LIMIT 1`)
    .get(trackKey, selfId) as Record<string, unknown> | undefined
  return Boolean(row)
}

/**
 * 编辑一条「我的音乐」。
 *
 * 只允许编辑**用户自己手动添加**的记录（`user-url-*` / `user-file-*`）：
 * 从官方推荐「应用」过来的那一条是线上表的引用，改名 / 换源会让它和官方表脱节。
 * 界面上这类行本来就不给编辑按钮，这里再挡一道 —— 否则只要有人（调试钩子 / 将来的批量操作）
 * 传了个官方曲目的 id 进来，就能把那条记录改成任意地址，而它看起来仍然像「官方曲目」。
 *
 * 三种编辑路径，落库前都不改动任何已有文件：
 *  1. **只改文字**（名称 / 作者）：track_key、url 原样保留 ——
 *     这样「我的音乐」的排序、勾选、正在播放的高亮全都不受影响；
 *  2. **换地址**（origin=url，或从本地文件切回地址）：
 *     按新地址重算 track_key；若那条曲目原来用本地文件，副本要删掉（它已不被任何记录引用）；
 *  3. **换文件**（origin=file 且传了 sourcePath）：
 *     新文件先复制进应用目录，再把新副本写进库；成功后才删旧副本 ——
 *     顺序反过来会在「复制失败」时把用户的歌删没。
 *
 * `origin=file` 但**没传 sourcePath** 是「改名字，文件不动」的意思（见 MyMusicUpdateInput 注释）：
 * 光改个错别字不该要求用户重新选一遍文件。
 */
export function updateMyMusic(id: number, input: MyMusicUpdateInput): MyMusicAddResult {
  if (!Number.isInteger(id) || id <= 0) return fail('记录不存在')

  const current = getDb()
    .prepare(`
      SELECT id, track_key, name, artist, url, origin, origin_name, created_at
      FROM ${TABLE_NAME}
      WHERE id = ?
    `)
    .get(id) as Record<string, unknown> | undefined
  if (!current) return fail('记录不存在')
  const record = rowToRecord(current)

  if (!isUserAddedTrackKey(record.trackKey)) {
    return fail('从官方推荐加入的曲目不支持编辑，可删除后重新添加')
  }

  const name = (input?.name || '').trim()
  const artist = (input?.artist || '').trim()
  if (!name) return fail('曲目名称不能为空')

  const targetOrigin = input?.origin ? toOrigin(input.origin) : record.origin

  // ---- 路径 1：地址模式 ----------------------------------------------------
  if (targetOrigin === 'url') {
    const url = (input?.url || '').trim()
    if (!url) return fail('音频地址不能为空')
    if (!/^https?:\/\//i.test(url) && !url.startsWith('forge-music://')) {
      return fail('音频地址需要以 http:// 或 https:// 开头')
    }
    const nextKey = `${USER_URL_TRACK_KEY_PREFIX}${hashText(url)}`
    if (nextKey !== record.trackKey && hasTrackKeyExcept(nextKey, id)) {
      return fail('这个音频地址已经在「我的音乐」里了')
    }
    const result = writeRow(id, {
      trackKey: nextKey,
      name,
      artist,
      url,
      origin: 'url',
      originName: '',
    })
    // 从本地文件改成地址：刚才那份副本已经没有记录引用了，删掉（用户的原文件不动）。
    // 传新地址作为 keepUrl：用户把地址填成同一个 forge-music:// 时，别把还在用的文件删掉。
    if (result.ok && record.origin === 'file') removeCopiedFileOf(record.url, url)
    return result
  }

  // ---- 路径 2 / 3：本地文件模式 ------------------------------------------
  const sourcePath = (input?.sourcePath || '').trim()

  // 没重选文件：要么本来就用文件（只改文字），要么从地址模式切过来（缺文件，报错）。
  if (!sourcePath) {
    if (record.origin !== 'file') return fail('请选择本地音乐文件')
    const result = writeRow(id, {
      trackKey: record.trackKey,
      name,
      artist,
      url: record.url,
      origin: 'file',
      originName: record.originName,
    })
    return result
  }

  let contentKey = ''
  try {
    contentKey = `${USER_FILE_TRACK_KEY_PREFIX}${fileContentHash(sourcePath)}`
  } catch (error) {
    return fail(describeFileError(error))
  }

  // 选中的还是原来那份文件（内容哈希一致）：不必再复制一份，只更新文字。
  if (record.origin === 'file' && contentKey === record.trackKey) {
    return writeRow(id, {
      trackKey: record.trackKey,
      name,
      artist,
      url: record.url,
      origin: 'file',
      originName: record.originName,
    })
  }
  if (hasTrackKeyExcept(contentKey, id)) {
    return fail('这首已经在「我的音乐」里了')
  }

  let copied: { url: string; fileName: string }
  try {
    copied = copyMusicFileIntoApp(sourcePath)
  } catch (error) {
    return fail(describeFileError(error))
  }
  const result = writeRow(id, {
    trackKey: contentKey,
    name,
    artist,
    url: copied.url,
    origin: 'file',
    originName: sourcePath.split(/[/\\]/).pop() || copied.fileName,
  })
  if (!result.ok) {
    // 落库失败：刚复制进来这份成了孤儿，删掉（否则每次失败的编辑都留一个文件）。
    removeCopiedFileAt(copied.url)
    return result
  }
  // 换新文件成功，旧副本才删：顺序反过来会在复制/落库失败时把用户正在听的那首删没。
  if (record.origin === 'file') removeCopiedFileOf(record.url, copied.url)
  return result
}

/** 写一行（编辑用），并回读最新记录。 */
function writeRow(
  id: number,
  track: {
    trackKey: string
    name: string
    artist: string
    url: string
    origin: MyMusicOrigin
    originName: string
  },
): MyMusicAddResult {
  let changes = 0
  try {
    const result = getDb()
      .prepare(`
        UPDATE ${TABLE_NAME}
        SET track_key = ?, name = ?, artist = ?, url = ?, origin = ?, origin_name = ?
        WHERE id = ?
      `)
      .run(track.trackKey, track.name, track.artist, track.url, track.origin, track.originName, id)
    changes = Number(result.changes)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 唯一索引兜底：并发下另一个窗口刚插入了同一个 track_key（或地址）。
    // 直接回一句人能看懂的话，别把「UNIQUE constraint failed: ...」丢给界面。
    if (/UNIQUE constraint failed/i.test(message)) return fail('这首已经在「我的音乐」里了')
    return fail(message)
  }
  if (changes <= 0) return fail('记录不存在')
  const row = getDb()
    .prepare(`
      SELECT id, track_key, name, artist, url, origin, origin_name, created_at
      FROM ${TABLE_NAME}
      WHERE id = ?
    `)
    .get(id) as Record<string, unknown> | undefined
  return { ok: true, message: '', record: row ? rowToRecord(row) : null }
}

/** 删除某条记录引用的应用内文件；`keepUrl` 指向的文件不删（刚复制的同一份）。 */
function removeCopiedFileOf(url: string, keepUrl: string) {
  if (url && keepUrl && url === keepUrl) return
  removeCopiedFileAt(url)
}

/** 删除 `forge-music://local/<文件名>` 指向的文件（非本协议地址直接忽略）。 */
function removeCopiedFileAt(url: string) {
  const fileName = splitMusicFileUrl(url)
  if (!fileName) return
  try {
    fs.rmSync(path.join(getMusicFilesDir(), fileName), { force: true })
  } catch (error) {
    console.warn('[music] failed to remove replaced music file:', fileName, error)
  }
}

/** 这个 track_key 是否已在库里（用于「复制之前」就拦掉重复文件）。 */
function hasTrackKey(trackKey: string): boolean {
  const row = getDb()
    .prepare(`SELECT 1 AS hit FROM ${TABLE_NAME} WHERE track_key = ? LIMIT 1`)
    .get(trackKey) as Record<string, unknown> | undefined
  return Boolean(row)
}

/**
 * 文件内容哈希（sha256 前 16 位）。
 *
 * 只取前 16 位：这个值仅用于「去重」，不是安全边界 —— 16 位十六进制（64 bit）
 * 足以让个人曲库的碰撞概率可以忽略，又不会让 track_key 长到影响可读性。
 * 用 readFileSync 而不是流：库里的曲目都是单曲（几 MB），一次读更快更简单；
 * 真正的理由是「必须读完内容才能开始复制」，流式只会把代码变复杂。
 */
function fileContentHash(sourcePath: string): string {
  const stat = fs.statSync(sourcePath)
  if (!stat.isFile()) throw new Error('所选路径不是文件')
  return createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex').slice(0, 16)
}

/**
 * 把「文件系统异常」翻译成用户能看懂的一句话。
 *
 * 不翻译的后果：选中的文件在对话框之后被删掉 / 移走（用户在这中间清理了下载目录）
 * 时，界面会直接弹出 `ENOENT: no such file or directory, stat '/Users/.../x.mp3'` ——
 * 既看不懂，也把本机路径暴露在提示里。其余异常仍按原文返回，便于排查。
 */
function describeFileError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/ENOENT|no such file or directory/i.test(message)) return '所选文件不存在或已被移动'
  if (/EACCES|permission denied/i.test(message)) return '没有读取该文件的权限'
  if (/ENOSPC|no space left/i.test(message)) return '磁盘空间不足，无法复制该文件'
  return message
}

function fail(message: string): MyMusicAddResult {
  return { ok: false, message, record: null }
}

/** 落库并回读这一条（回读而不是拼内存对象，拿到的是真实的自增 id 与时间）。 */
function insertCustom(track: {
  trackKey: string
  name: string
  artist: string
  url: string
  origin: MyMusicOrigin
  originName: string
}): MyMusicAddResult {
  const createdAt = new Date().toISOString()
  const result = getDb()
    .prepare(`
      INSERT INTO ${TABLE_NAME} (track_key, name, artist, url, origin, origin_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track_key) DO NOTHING
    `)
    .run(
      track.trackKey,
      track.name,
      track.artist,
      track.url,
      track.origin,
      track.originName,
      createdAt,
    )
  if (Number(result.changes) <= 0) {
    return {
      ok: false,
      // 文件模式下重复添加时，刚复制进去的那份就是多余的：删掉，不留孤儿文件。
      message: '这首已经在「我的音乐」里了',
      record: null,
    }
  }
  const row = getDb()
    .prepare(`
      SELECT id, track_key, name, artist, url, origin, origin_name, created_at
      FROM ${TABLE_NAME}
      WHERE id = ?
    `)
    .get(Number(result.lastInsertRowid)) as Record<string, unknown> | undefined
  return { ok: true, message: '', record: row ? rowToRecord(row) : null }
}

/** 把本地音频复制进 `<应用根目录>/music/`，返回应用内协议地址与最终文件名。 */
function copyMusicFileIntoApp(sourcePath: string): { url: string; fileName: string } {
  const stat = fs.statSync(sourcePath)
  if (!stat.isFile()) throw new Error('所选路径不是文件')
  const dir = getMusicFilesDir()
  const baseName = sourcePath.split(/[/\\]/).pop() || 'music.mp3'
  const targetName = uniqueFileName(dir, baseName)
  const targetPath = `${dir}/${targetName}`
  fs.copyFileSync(sourcePath, targetPath)
  return { url: musicFileUrlFor(targetName), fileName: targetName }
}

/** 目标目录里已有同名文件时加序号，避免覆盖用户先前导入的另一首。 */
function uniqueFileName(dir: string, baseName: string): string {
  const dot = baseName.lastIndexOf('.')
  const stem = dot > 0 ? baseName.slice(0, dot) : baseName
  const ext = dot > 0 ? baseName.slice(dot) : ''
  let candidate = baseName
  let index = 2
  while (fs.existsSync(`${dir}/${candidate}`)) {
    candidate = `${stem}-${index}${ext}`
    index += 1
  }
  return candidate
}

/** 短哈希（djb2）：只用于生成稳定的 track_key，不用于安全用途。 */
function hashText(text: string): string {
  let hash = 5381
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0
  }
  return hash.toString(36)
}

/**
 * 按行 id 删除；返回被删掉的条数（0 表示这条已不存在）。
 *
 * 本地文件来源的记录会连带删掉 `music/` 下那份副本：那份文件是本应用复制的，
 * 用户删掉曲目后它就成了孤儿；而用户自己选的原文件始终不动（那是他的东西）。
 */
export function removeMyMusic(id: number): number {
  if (!Number.isInteger(id) || id <= 0) return 0
  const rows = collectRemovalTargets([id])
  const result = getDb().prepare(`DELETE FROM ${TABLE_NAME} WHERE id = ?`).run(id)
  scheduleFileCleanup(rows)
  return Number(result.changes)
}

/** 批量删除；返回实际删掉的条数。 */
export function removeMyMusicBatch(ids: number[]): number {
  const targets = ids.filter((id) => Number.isInteger(id) && id > 0)
  if (!targets.length) return 0
  const rows = collectRemovalTargets(targets)
  const placeholders = targets.map(() => '?').join(',')
  const result = getDb()
    .prepare(`DELETE FROM ${TABLE_NAME} WHERE id IN (${placeholders})`)
    .run(...targets)
  scheduleFileCleanup(rows)
  return Number(result.changes)
}

/** 取出待删记录里「应用内文件」的绝对路径（只认 origin=file 且地址是本应用协议）。 */
function collectRemovalTargets(ids: number[]): string[] {
  const placeholders = ids.map(() => '?').join(',')
  const rows = getDb()
    .prepare(`SELECT url, origin FROM ${TABLE_NAME} WHERE id IN (${placeholders})`)
    .all(...ids) as Array<Record<string, unknown>>
  const dir = getMusicFilesDir()
  const paths: string[] = []
  for (const row of rows) {
    if (toOrigin(row.origin) !== 'file') continue
    const fileName = splitMusicFileUrl(String(row.url ?? ''))
    if (!fileName) continue
    paths.push(`${dir}/${fileName}`)
  }
  return paths
}

/**
 * 删除副本文件（静默失败）。
 *
 * 刻意容错：文件可能被其它进程占用、也可能用户手动删过 —— 这类情况不该让
 * 「删除列表项」这个操作失败。留下的孤儿文件下一次清理由用户自行处理。
 */
function scheduleFileCleanup(paths: string[]) {
  for (const filePath of paths) {
    try {
      fs.rmSync(filePath, { force: true })
    } catch (error) {
      console.warn('[music] failed to remove copied music file:', filePath, error)
    }
  }
}

/** 从 `forge-music://local/<文件名>` 里取出文件名；不是本协议则返回空串。 */
function splitMusicFileUrl(url: string): string {
  const prefix = 'forge-music://local/'
  if (!url.startsWith(prefix)) return ''
  const fileName = decodeURIComponent(url.slice(prefix.length)).trim()
  if (!fileName || fileName.includes('/') || fileName.includes('..')) return ''
  return fileName
}

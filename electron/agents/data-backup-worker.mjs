/**
 * 数据备份 / 导入的打包与解包工作进程（以 ELECTRON_RUN_AS_NODE 方式运行）。
 *
 * 为什么单独起进程而不是在主进程里做：
 *  1. tar + gzip 与 SQLite 快照都是纯 CPU / 大量 IO 的同步工作，放在主进程会长时间独占 V8，
 *     IPC、对话框、界面全部卡住；
 *  2. 独立进程可以在后台把几十 GB 数据边读边压，主进程只负责收进度、弹对话框。
 *
 * 备份时的数据一致性（重要）：
 *  - sessions.sqlite **不直接拷文件**：本应用的会话库开着 WAL，直接拷主文件会丢掉 WAL 里
 *    最近的写入（最坏情况是最近的对话消失）。这里改用「按保留表重建一份新快照」：
 *    在建好的空库里 ATTACH 源库（只读），把 agent_sessions / agent_child_sessions 整表搬过去，
 *    `agent_session_events`（运行时日志）不参与——这正是用户要求「该表不参与备份」的落地点，
 *    同时省掉几十 GB 的空闲页与日志页。
 *  - documents.sqlite / projects.sqlite / git-tree.db / music.sqlite / data-records.sqlite / requirements.sqlite 等其它库用 `VACUUM INTO` 生成一致快照，
 *    同样能包含 WAL 中的内容；生成的快照自带完整数据，因此压缩包里不再收录对应的 -wal / -shm。
 *  - 会话库的 -wal / -shm 一并排除：快照已经是一份可独立打开的完整库文件，
 *    再带上旧 WAL 反而会把快照重新改坏。
 *  - model-logs 库（模型调用日志）整库排除。
 *
 * 导入时的落盘：只把压缩包解到 staging 目录，真正的文件替换由主进程完成（需事后重启）。
 *
 * 调用约定：
 *   argv[1] = 模式（pack | unpack）
 *   argv[2] = 选项 JSON 文件路径
 *   fd 3    = 进度通道（写 JSON 行；调用方未提供时静默忽略）
 *
 * 压缩包内所有条目都保持「应用数据根目录」下的相对位置，不做任何改名或前缀包装。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const BLOCK_SIZE = 512
const TAR_SIZE_LIMIT = 0o77777777777 // 12 位八进制可表示的最大字节（约 8GB - 1）
const PROGRESS_INTERVAL_MS = 200
const COPY_CHUNK_SIZE = 1024 * 1024
/** PAX 扩展头的合理上限（打包端只会写 path / size / linkpath，几百字节级）。 */
const MAX_PAX_BYTES = 16 * 1024 * 1024

/** 需要「VACUUM INTO 一致快照」的库（按文件名判定；sessions 走单独的重建路径）。 */
const VACUUM_SNAPSHOT_DBS = new Set([
  'documents.sqlite',
  'projects.sqlite',
  'git-tree.db',
  'music.sqlite',
  'data-records.sqlite',
  'requirements.sqlite',
])
/** 被排除的模型日志库前缀：主库、-wal / -shm 与历史备份文件都不参与备份。 */
const EXCLUDED_DB_PREFIX = 'model-logs'
/** SQLite 附属文件：其状态已由快照承载，不再单独收录。 */
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm']

const mode = process.argv[2]
const optionsPath = process.argv[3]

if (!mode || !optionsPath) {
  process.stderr.write('[data-backup] 缺少参数：需要 模式 与 选项文件\n')
  process.exit(2)
}

function readOptions() {
  return JSON.parse(fs.readFileSync(optionsPath, 'utf8'))
}

/** 通过 fd 3 上报进度（主进程未监听时静默跳过）。 */
function send(message) {
  try {
    fs.writeSync(3, `${JSON.stringify(message)}\n`)
  } catch {
    // 进度通道不可用不影响打包本身
  }
}

/** 取得内置 sqlite 模块（工作进程以 ELECTRON_RUN_AS_NODE 运行，无需 userland 依赖）。 */
async function loadSqlite() {
  if (process.getBuiltinModule) return process.getBuiltinModule('node:sqlite')
  return await import('node:sqlite')
}

function isExcludedArchiveEntry(name) {
  const base = path.basename(name)
  if (base.startsWith(EXCLUDED_DB_PREFIX)) return true
  if (SQLITE_SIDECAR_SUFFIXES.some((suffix) => base.endsWith(suffix))) return true
  return false
}

function escapeSqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/* ---------------------------------- tar ---------------------------------- */

/** 写入以 NUL 结尾的字符串字段（超长时截断，超长名称由 PAX 头承载）。 */
function writeString(buffer, value, offset, length) {
  if (!value) return
  const bytes = Buffer.from(String(value), 'utf8')
  bytes.copy(buffer, offset, 0, Math.min(bytes.length, length))
}

/** 写入八进制数字字段（长度为字段总长，含结尾 NUL 或空格）。 */
function writeOctal(buffer, value, offset, length, terminator = 0) {
  const text = Math.max(0, Math.floor(value)).toString(8)
  const digits = Math.min(text.length, length - 1)
  const padded = text.slice(text.length - digits).padStart(length - 1, '0')
  buffer.write(padded, offset, length - 1, 'latin1')
  buffer[offset + length - 1] = terminator
}

/** 把 12 字节的 size 字段填成「全 1」占位（真实值走 PAX 扩展头）。 */
function writeSizePlaceholder(header, offset, length) {
  header.fill(0x37, offset, offset + length - 1)
  header[offset + length - 1] = 0
}

/**
 * 构造一个 ustar 头。
 *
 * `prefix` 为 ustar 的目录前缀字段（用于放长路径的前半段）；`size` 超过 12 位八进制可表示
 * 范围时头里写占位最大值，真实大小通过 PAX 扩展头（path / size / linkpath）给出。
 */
function buildHeader({ name, prefix, size, mtimeSeconds, fileMode, type, linkname }) {
  const header = Buffer.alloc(BLOCK_SIZE)
  writeString(header, name, 0, 100)
  writeOctal(header, fileMode & 0o7777, 100, 8, 0)
  writeOctal(header, 0, 108, 8, 0)
  writeOctal(header, 0, 116, 8, 0)
  if (size > TAR_SIZE_LIMIT) {
    writeSizePlaceholder(header, 124, 12)
  } else {
    writeOctal(header, size, 124, 12, 0)
  }
  writeOctal(header, mtimeSeconds, 136, 12, 0)
  header.write('        ', 148, 8, 'latin1') // checksum 占位：8 个空格
  header.write(type, 156, 1, 'latin1')
  writeString(header, linkname, 157, 100)
  if (prefix) writeString(header, prefix, 345, 155)
  header.write('ustar\0', 257, 6, 'latin1')
  header.write('00', 263, 2, 'latin1')
  writeString(header, 'root', 265, 32)
  writeString(header, 'root', 297, 32)

  let checksum = 0
  for (let index = 0; index < BLOCK_SIZE; index += 1) checksum += header[index]
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'latin1')
  header[154] = 0
  header[155] = 0x20
  return header
}

/** PAX 记录体的长度前缀需要迭代若干次才能稳定（长度本身会改变总长）。 */
function paxBody(fields) {
  let out = ''
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue
    const body = ` ${key}=${value}\n`
    const bodyBytes = Buffer.byteLength(body)
    let length = bodyBytes + 1
    for (;;) {
      const next = bodyBytes + String(length).length
      if (next === length) break
      length = next
    }
    out += `${length}${body}`
  }
  return Buffer.from(out, 'utf8')
}

/**
 * 把路径拆成 ustar 的 name / prefix（字段各自有字节上限）。
 * 返回 null 表示无法拆分，需要改用 PAX 头承载完整路径。
 */
function splitTarName(entryName) {
  if (Buffer.byteLength(entryName) <= 100) return { name: entryName }
  for (let index = entryName.length - 1; index > 0; index -= 1) {
    if (entryName[index] !== '/') continue
    const prefix = entryName.slice(0, index)
    const rest = entryName.slice(index + 1)
    if (!rest) continue
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) {
      return { name: rest, prefix }
    }
  }
  return null
}

/* ------------------------------- 打包（pack） ------------------------------- */

/** 带背压与已写字节统计的 gzip 输出流。 */
function createGzipSink(targetPath, level) {
  const gzip = zlib.createGzip({ level })
  const out = fs.createWriteStream(targetPath)
  const finished = new Promise((resolve, reject) => {
    out.on('close', resolve)
    out.on('error', reject)
    gzip.on('error', reject)
  })
  gzip.pipe(out)
  return {
    async write(buffer) {
      if (!gzip.write(buffer)) {
        await new Promise((resolve) => gzip.once('drain', resolve))
      }
    },
    async finish() {
      gzip.end()
      await finished
    },
    bytesWritten() {
      return out.bytesWritten
    },
  }
}

/**
 * 会话库快照：按保留表重建一份新库，**不含** `agent_session_events`（运行时日志）。
 *
 * 与「清除缓存」里的换库同源思路，但这里是从源库读、向新库写，源库完全不动：
 *  1. 只读打开源库（能读到 WAL 中的最新写入），取出保留表及其索引的原始 DDL；
 *  2. 建新库（8192B 页、DELETE 日志）并按原 DDL 建表；
 *  3. 在新库连接上 ATTACH 源库，`INSERT INTO main.x SELECT * FROM live.x` 整表搬运。
 *
 * 返回写入的字节数；失败时抛出，由上层统一报错（不会产出半截压缩包）。
 */
async function createSessionsSnapshot(sourcePath, targetPath) {
  const sqlite = await loadSqlite()
  fs.rmSync(targetPath, { force: true })

  const source = new sqlite.DatabaseSync(sourcePath, { readOnly: true })
  try {
    source.exec('PRAGMA busy_timeout = 10000')
    const keptTables = source
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('agent_sessions', 'agent_child_sessions')`,
      )
      .all()
      .map((row) => row.name)
    if (keptTables.length === 0) throw new Error('会话库中找不到会话表，无法生成备份快照')

    const schema = source
      .prepare(
        `SELECT type, name, sql FROM sqlite_master
         WHERE sql IS NOT NULL AND tbl_name IN ('agent_sessions', 'agent_child_sessions')`,
      )
      .all()

    const fresh = new sqlite.DatabaseSync(targetPath)
    try {
      fresh.exec('PRAGMA page_size = 8192')
      fresh.exec('PRAGMA journal_mode = DELETE')
      fresh.exec('PRAGMA synchronous = OFF')
      fresh.exec('PRAGMA temp_store = MEMORY')
      fresh.exec('PRAGMA foreign_keys = OFF')
      for (const row of schema) fresh.exec(row.sql)

      fresh.exec(`ATTACH DATABASE ${escapeSqlLiteral(sourcePath)} AS live`)
      try {
        fresh.exec('BEGIN')
        for (const table of keptTables) {
          fresh.exec(`INSERT INTO main.${table} SELECT * FROM live.${table}`)
        }
        fresh.exec('COMMIT')
      } catch (error) {
        try {
          fresh.exec('ROLLBACK')
        } catch {
          // 事务可能已自动回滚：忽略
        }
        throw error
      } finally {
        fresh.exec('DETACH DATABASE live')
      }
      fresh.exec('PRAGMA synchronous = FULL')
    } finally {
      fresh.close()
    }
  } finally {
    source.close()
  }

  // 主库之外可能残留 -journal（异常退出才会出现）：快照要能独立打开，一并清掉。
  fs.rmSync(`${targetPath}-journal`, { force: true })
  return fs.statSync(targetPath).size
}

/** 其它 SQLite 库的一致快照：VACUUM INTO（自带 WAL 内容，不留附属文件）。 */
async function createVacuumSnapshot(sourcePath, targetPath) {
  const sqlite = await loadSqlite()
  fs.rmSync(targetPath, { force: true })
  let source
  try {
    source = new sqlite.DatabaseSync(sourcePath, { readOnly: true })
    source.exec('PRAGMA busy_timeout = 10000')
    source.exec(`VACUUM INTO ${escapeSqlLiteral(targetPath)}`)
  } finally {
    if (source) source.close()
  }
  fs.rmSync(`${targetPath}-journal`, { force: true })
  return fs.existsSync(targetPath) ? fs.statSync(targetPath).size : 0
}

/** 为单个条目准备「最终要写入压缩包的字节来源」，返回 { path, bytes }。 */
async function prepareSource(entry, snapshotDir, index) {
  const base = path.basename(entry.name)
  if (base === 'sessions.sqlite') {
    const target = path.join(snapshotDir, `${index}-sessions.sqlite`)
    const bytes = await createSessionsSnapshot(entry.sourcePath, target)
    return { path: target, bytes, kind: 'sessions' }
  }
  if (VACUUM_SNAPSHOT_DBS.has(base)) {
    const target = path.join(snapshotDir, `${index}-${base}`)
    const bytes = await createVacuumSnapshot(entry.sourcePath, target)
    return { path: target, bytes, kind: 'vacuum' }
  }
  return { path: entry.sourcePath, bytes: entry.size, kind: 'raw' }
}

async function runPack() {
  const options = readOptions()
  const entries = JSON.parse(fs.readFileSync(options.entriesPath, 'utf8'))
  const snapshotDir = options.snapshotDir
  fs.mkdirSync(snapshotDir, { recursive: true })

  // 进度百分比的估算分母：模型日志 / SQLite 附属文件已在上游过滤，
  // 目录本体不占字节，快照大小与源库同量级，因此这个分母足够用于「已处理 ≈ x%」。
  const estimatedTotal = entries.reduce((sum, entry) => sum + (entry.size || 0), 0)

  const sink = createGzipSink(options.targetPath, options.level ?? 6)
  let processedBytes = 0
  let actualUncompressedBytes = 0
  let lastReportAt = Date.now()
  let entriesWritten = 0
  let skipped = 0

  const report = () => {
    send({
      t: 'tar-progress',
      done: processedBytes,
      total: estimatedTotal,
      outBytes: sink.bytesWritten(),
      entries: entriesWritten,
    })
  }

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry.type === 'file' && isExcludedArchiveEntry(entry.name)) {
      skipped += 1
      continue
    }

    // 条目内容来源：内嵌内容（清单）> 磁盘快照 / 原文件。
    let prepared = {
      path: entry.sourcePath,
      bytes: entry.type === 'file' ? entry.size : 0,
      kind: entry.skipSnapshot === true ? 'raw' : null,
      content: entry.content
        ? Buffer.from(entry.content, entry.contentEncoding === 'base64' ? 'base64' : 'utf8')
        : null,
    }

    if (entry.type === 'file') {
      if (prepared.content) {
        prepared.bytes = prepared.content.length
      } else if (!prepared.kind) {
        const base = path.basename(entry.name)
        send({
          t: 'prepare-start',
          name: entry.name,
          kind: base === 'sessions.sqlite' ? 'sessions' : VACUUM_SNAPSHOT_DBS.has(base) ? 'vacuum' : 'raw',
        })
        prepared = { ...(await prepareSource(entry, snapshotDir, index)), content: null }
      }
      actualUncompressedBytes += prepared.bytes
    }

    const size = prepared.bytes
    const mtimeSeconds = Math.floor((entry.mtimeMs ?? Date.now()) / 1000)
    const pax = {}
    const split = splitTarName(entry.name)
    if (!split) pax.path = entry.name
    if (size > TAR_SIZE_LIMIT) pax.size = size
    if (entry.type === 'symlink' && Buffer.byteLength(entry.linkTarget ?? '') > 100) {
      pax.linkpath = entry.linkTarget
    }

    if (Object.keys(pax).length > 0) {
      const payload = paxBody(pax)
      await sink.write(
        buildHeader({
          name: `PaxHeaders/${index.toString(36)}`,
          size: payload.length,
          mtimeSeconds,
          fileMode: 0o644,
          type: 'x',
        }),
      )
      await sink.write(payload)
      await sink.write(Buffer.alloc((BLOCK_SIZE - (payload.length % BLOCK_SIZE)) % BLOCK_SIZE))
    }

    await sink.write(
      buildHeader({
        name: split ? split.name : entry.name.slice(0, 100),
        prefix: split?.prefix,
        size,
        mtimeSeconds,
        fileMode: entry.type === 'directory' ? 0o755 : (entry.mode ?? 0o644),
        type: entry.type === 'directory' ? '5' : entry.type === 'symlink' ? '2' : '0',
        linkname: entry.type === 'symlink' && !pax.linkpath ? entry.linkTarget : undefined,
      }),
    )

    if (entry.type === 'file' && size > 0) {
      if (prepared.content) {
        await sink.write(prepared.content)
        processedBytes += size
      } else {
        await new Promise((resolve, reject) => {
          const read = fs.createReadStream(prepared.path, { highWaterMark: COPY_CHUNK_SIZE })
          // 逐块「读一块 → 写一块 → 再读下一块」：配合 gzip 的背压，内存占用恒定在 MB 级。
          let pending = Promise.resolve()
          read.on('data', (chunk) => {
            read.pause()
            processedBytes += chunk.length
            pending = sink.write(chunk).then(() => {
              if (Date.now() - lastReportAt >= PROGRESS_INTERVAL_MS) {
                lastReportAt = Date.now()
                report()
              }
              read.resume()
            }, reject)
          })
          read.on('error', reject)
          read.on('end', () => {
            pending.then(() => resolve(), reject)
          })
        })
      }
      const padding = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE
      if (padding > 0) await sink.write(Buffer.alloc(padding))
    }

    // 快照文件已经写进压缩包，立刻删掉，避免临时目录堆积 GB 级文件。
    if (prepared.kind && prepared.kind !== 'raw') {
      fs.rmSync(prepared.path, { force: true })
    }

    entriesWritten += 1
    if (Date.now() - lastReportAt >= PROGRESS_INTERVAL_MS) {
      lastReportAt = Date.now()
      report()
    }
  }

  // tar 结束标记：两个 512 字节全零块
  await sink.write(Buffer.alloc(BLOCK_SIZE * 2))
  await sink.finish()

  fs.rmSync(snapshotDir, { recursive: true, force: true })

  send({
    t: 'done',
    filePath: options.targetPath,
    bytes: sink.bytesWritten(),
    uncompressedBytes: actualUncompressedBytes,
    entries: entriesWritten,
    skipped,
  })
}

/* ------------------------------ 解包（unpack） ------------------------------ */

/**
 * 顺序读出 gzip 解压后的字节流（tar 解析按需取块）。
 *
 * 这里**必须显式 `pause()`**：只用 `'data'` 监听器取块时流停在「流动模式」，
 * 生产端（gunzip）不受 `read(n)` 的消费速度约束。而 gzip 单块解压量可以非常大
 * （高压缩比的 HTML / JS 解出几 MB 是常态），几十 GB 的包在「读得快、写得慢」的
 * 解压阶段会不断堆积字节，最终把 `Buffer.concat` 顶成
 * `ERR_MEMORY_ALLOCATION_FAILED`（曾经导入大备份包时正是这样崩的）。
 * 改成「上一块没被解析器取走之前不读下一块」，内存占用与块大小同阶。
 */
function createTarReader(archivePath) {
  const gunzip = zlib.createGunzip()
  const source = fs.createReadStream(archivePath, { highWaterMark: COPY_CHUNK_SIZE })
  source.pipe(gunzip)

  let chunks = []
  let length = 0
  let ended = false
  let failure = null
  let wake = null

  const notify = () => {
    const resolve = wake
    wake = null
    if (resolve) resolve()
  }

  const take = (count) => {
    if (chunks.length === 1) {
      const only = chunks[0]
      const chunk = only.subarray(0, count)
      chunks = chunk.length === only.length ? [] : [only.subarray(count)]
      length -= count
      return chunk
    }
    const chunk = Buffer.allocUnsafe(count)
    let offset = 0
    while (offset < count) {
      const head = chunks[0]
      const takeBytes = Math.min(head.length, count - offset)
      head.copy(chunk, offset, 0, takeBytes)
      offset += takeBytes
      if (takeBytes === head.length) chunks.shift()
      else chunks[0] = head.subarray(takeBytes)
    }
    length -= count
    return chunk
  }

  gunzip.on('data', (chunk) => {
    chunks.push(chunk)
    length += chunk.length
    notify()
    // 背压：解析器还没把上一块取走时，先暂停 gzip 输出，避免解压数据无限堆积。
    if (length > 0) gunzip.pause()
  })
  const fail = (error) => {
    failure = error
    notify()
  }
  source.on('error', fail)
  gunzip.on('error', fail)
  gunzip.on('end', () => {
    ended = true
    notify()
  })
  // 暂停发生在 data 事件内：等解析器消耗完缓冲后由 read() 恢复；结束 / 出错时不必再恢复。
  gunzip.on('pause', () => {
    if (!ended && !failure && length === 0) gunzip.resume()
  })

  async function ensure(bytes) {
    while (!failure && !ended && length < bytes) {
      gunzip.resume()
      await new Promise((resolve) => {
        wake = resolve
      })
    }
    if (failure) throw failure
    if (length < bytes) throw new Error('压缩包不完整或已损坏')
  }

  return {
    async read(count) {
      await ensure(count)
      return take(count)
    },
  }
}

function parseOctal(buffer, offset, length) {
  const text = buffer
    .toString('latin1', offset, offset + length)
    .replace(/\0.*$/, '')
    .trim()
  if (!text) return 0
  const value = Number.parseInt(text, 8)
  return Number.isFinite(value) ? value : 0
}

function readStringField(buffer, offset, length) {
  const slice = buffer.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return slice.toString('utf8', 0, end === -1 ? slice.length : end)
}

/** 解析 PAX 扩展头：形如 `长度 key=value\n` 的重复记录。 */
function parsePax(buffer) {
  const fields = {}
  let cursor = 0
  while (cursor < buffer.length) {
    const space = buffer.indexOf(0x20, cursor)
    if (space === -1) break
    const length = Number.parseInt(buffer.toString('latin1', cursor, space), 10)
    if (!Number.isFinite(length) || length <= 0 || cursor + length > buffer.length) break
    const record = buffer.toString('utf8', space + 1, cursor + length - 1)
    const equals = record.indexOf('=')
    if (equals > 0) fields[record.slice(0, equals)] = record.slice(equals + 1)
    cursor += length
  }
  return fields
}

function isZeroBlock(block) {
  for (let index = 0; index < block.length; index += 1) {
    if (block[index] !== 0) return false
  }
  return true
}

/**
 * 归档内由本功能自己写入的元数据条目：它们不是用户数据，统计与替换都要跳过。
 * 与主进程 `STAGING_META_FILES` 保持一致。
 */
const ARCHIVE_META_ENTRIES = new Set(['entries.json', 'backup-manifest.json'])

/**
 * 把压缩包解到目标目录（防目录穿越；只落普通文件、目录与符号链接）。
 *
 * 返回整个归档的汇总（条目数 / 文件数 / 文件字节数）。这里**不保留逐条清单**：
 * 一个几十 GB 的备份包含上百万条目，把每条 { name, type, bytes } 都留在数组里，
 * 光字符串就够把工作进程的内存顶爆（同 `ERR_MEMORY_ALLOCATION_FAILED` 那条路）。
 * 替换数据只要求「顶层条目名」，而顶层名字远少于总条目，由主进程解包后自己扫目录即可。
 */
async function extractArchive(archivePath, targetDir) {
  const reader = createTarReader(archivePath)
  let fileCount = 0
  let fileBytes = 0
  let entryCount = 0
  let pendingPax = {}

  const countEntry = (relative) => {
    const normalized = relative.replace(/\/+$/, '')
    if (!normalized || ARCHIVE_META_ENTRIES.has(normalized)) return
    entryCount += 1
  }

  const countFileBytes = (relative, bytes) => {
    const normalized = relative.replace(/\/+$/, '')
    if (!normalized || ARCHIVE_META_ENTRIES.has(normalized)) return
    entryCount += 1
    fileCount += 1
    fileBytes += bytes
  }

  for (;;) {
    const block = await reader.read(BLOCK_SIZE)
    if (isZeroBlock(block)) break

    const storedChecksum = parseOctal(block, 148, 8)
    let actualChecksum = 0
    for (let index = 0; index < BLOCK_SIZE; index += 1) {
      actualChecksum += index >= 148 && index < 156 ? 0x20 : block[index]
    }
    if (storedChecksum !== actualChecksum) throw new Error('压缩包校验失败：头部校验和不匹配')

    const type = block.toString('latin1', 156, 157)
    const size = parseOctal(block, 124, 12)
    const headerName = readStringField(block, 0, 100)
    const prefix = readStringField(block, 345, 155)
    const linkname = readStringField(block, 157, 100)

    if (type === 'x' || type === 'g') {
      // PAX 扩展头由打包端生成，正常只有几百字节；这里兜一个上限，
      // 免得头部损坏时按天文数字去一次性分配内存。
      if (size > MAX_PAX_BYTES) throw new Error('压缩包校验失败：PAX 扩展头异常过大')
      const payload = await reader.read(size)
      const padding = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE
      if (padding > 0) await reader.read(padding)
      pendingPax = { ...pendingPax, ...parsePax(payload) }
      continue
    }

    const entryName = pendingPax.path ?? (prefix ? `${prefix}/${headerName}` : headerName)
    const entrySize = pendingPax.size ? Number.parseInt(pendingPax.size, 10) : size
    const entryLink = pendingPax.linkpath ?? linkname
    pendingPax = {}

    const relative = entryName.replace(/^\.\//, '').replace(/^\/+/, '')
    const targetRoot = path.resolve(targetDir)
    const absolute = path.resolve(targetRoot, relative)
    if (absolute !== targetRoot && !absolute.startsWith(`${targetRoot}${path.sep}`)) {
      throw new Error(`压缩包内路径越界：${entryName}`)
    }

    if (type === '5') {
      fs.mkdirSync(absolute, { recursive: true })
      countEntry(relative)
      continue
    }

    if (type === '2') {
      fs.mkdirSync(path.dirname(absolute), { recursive: true })
      fs.rmSync(absolute, { force: true })
      try {
        fs.symlinkSync(entryLink, absolute)
        countEntry(relative)
      } catch {
        // 符号链接建不出来（例如目标已存在）不阻断整体导入
      }
      continue
    }

    if (type !== '0' && type !== '') {
      // 非普通文件（硬链接、设备节点等）不入 staging，但必须把内容读掉才能对齐到下一个头。
      // 分块读而不是一次性读取：头里的 size 万一被损坏成天文数字，一次性分配会直接要到大内存。
      let skipped = 0
      while (skipped < entrySize) {
        const chunk = await reader.read(Math.min(entrySize - skipped, COPY_CHUNK_SIZE))
        skipped += chunk.length
      }
      const padding = (BLOCK_SIZE - (entrySize % BLOCK_SIZE)) % BLOCK_SIZE
      if (padding > 0) await reader.read(padding)
      countEntry(relative)
      continue
    }

    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const out = fs.createWriteStream(absolute)
    let remaining = entrySize
    let written = 0
    let lastReportAt = Date.now()
    while (remaining > 0) {
      const chunk = await reader.read(Math.min(remaining, COPY_CHUNK_SIZE))
      remaining -= chunk.length
      written += chunk.length
      // 写完一块就放掉引用：分块读取拿到的都是小 buf，但占用会被统计到 RSS 里，
      // 及时释放可以让解压阶段的内存占用稳定在「块大小 + 写缓冲」这个量级。
      if (!out.write(chunk)) {
        await new Promise((resolve) => out.once('drain', resolve))
      }
      if (Date.now() - lastReportAt >= PROGRESS_INTERVAL_MS) {
        lastReportAt = Date.now()
        send({ t: 'extract-progress', name: relative, written })
      }
    }
    await new Promise((resolve, reject) => {
      out.on('error', reject)
      out.end(() => resolve())
    })
    const padding = (BLOCK_SIZE - (entrySize % BLOCK_SIZE)) % BLOCK_SIZE
    if (padding > 0) await reader.read(padding)
    countFileBytes(relative, written)
    send({ t: 'extract-entry', name: relative, bytes: written })
  }

  return {
    entries: entryCount,
    files: fileCount,
    bytes: fileBytes,
  }
}

async function runUnpack() {
  const options = readOptions()
  fs.rmSync(options.stagingDir, { recursive: true, force: true })
  fs.mkdirSync(options.stagingDir, { recursive: true })
  send({ t: 'extract-start' })
  const summary = await extractArchive(options.archivePath, options.stagingDir)
  send({
    t: 'done',
    files: summary.files,
    bytes: summary.bytes,
    entries: summary.entries,
  })
}

const runner = mode === 'pack' ? runPack : mode === 'unpack' ? runUnpack : null

if (!runner) {
  process.stderr.write(`[data-backup] 未知模式：${mode}\n`)
  process.exit(2)
}

runner().then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(`[data-backup] ${mode} 失败：${error?.stack ?? error}\n`)
    send({ t: 'error', message: error?.message ? String(error.message) : String(error) })
    process.exit(1)
  },
)

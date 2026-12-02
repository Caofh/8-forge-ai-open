import fs from 'node:fs'
import path from 'node:path'
import { getAppRootDir } from '../app/paths'
import {
  MUSIC_FILE_PROTOCOL,
  MUSIC_FILE_URL_PREFIX,
} from '../../shared/music/file-types'

/**
 * 「我的音乐」本地文件区。
 *
 * 需求：用户在音乐弹窗里选一首本机音频加进「我的音乐」时，应用先把文件
 * **复制一份**进自己的数据目录，再把这个副本记录下来 ——
 * 这样只要把整个应用根目录搬走（换电脑 / 备份还原），音乐就不会丢。
 *
 * 目录：`<应用根目录>/music/`
 *   正式环境：`~/8-forge-ai/music/`
 *   开发环境：`~/8-forge-ai-dev/music/`
 *
 * 与 `markdown-images/`、`document-images/` 平级（都是根目录下的资源目录），
 * 但也因为同处根目录，**备份/导入会自动带上它** —— 这正是需求要的效果：
 * 列表在 `agents/sql-DB/music.sqlite`，文件在 `music/`，两者一起搬就完整。
 *
 * 落库不存绝对路径，而存 `forge-music://local/<文件名>`：
 * 绝对路径一旦跨机器就失效（`/Users/a/...` → `/Users/b/...`），
 * 换成应用内协议后，渲染层的 `<audio src>` 由主进程按「当前根目录 + 文件名」解析，
 * 位置怎么迁都不影响。
 */
export const MUSIC_FILES_DIR_NAME = 'music'

/** 协议名与地址前缀来自共享层（渲染层判断本地曲目也用同一份）。 */
export { MUSIC_FILE_PROTOCOL }

export function getMusicFilesDir(): string {
  const dir = path.join(getAppRootDir(), MUSIC_FILES_DIR_NAME)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 文件名 → 应用内协议地址（入库存的就是它）。 */
export function musicFileUrlFor(fileName: string): string {
  return `${MUSIC_FILE_URL_PREFIX}${encodeURIComponent(fileName)}`
}

/**
 * 应用内协议地址 → 磁盘绝对路径。
 *
 * 只接受本协议，且文件名必须是「单层文件名」（不含分隔符与 `..`）：
 * 这样即使库里的地址被改坏，也读不到 `music/` 之外的文件。
 * 不是本协议（例如用户手填的 http 地址）返回 null，由调用方原样交给播放器。
 */
export function resolveMusicFileUrl(url: string): string | null {
  if (!url.startsWith(MUSIC_FILE_URL_PREFIX)) return null
  let fileName = ''
  try {
    fileName = decodeURIComponent(url.slice(MUSIC_FILE_URL_PREFIX.length)).trim()
  } catch {
    return null
  }
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    return null
  }
  return path.join(getMusicFilesDir(), fileName)
}

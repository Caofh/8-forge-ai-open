/**
 * 「我的音乐」本地文件相关常量（主进程与渲染层共用）。
 *
 * 放共享层的原因：渲染层要用后缀白名单去弹「选择音频文件」对话框，
 * 主进程要用同一个白名单做入库校验；协议前缀则同时出现在
 * 「主进程解析请求」与「渲染层判断这是不是本地曲目」两处。
 * 任何一处单独定义，都会在改动时漏掉另一边。
 */

/** 本地音乐文件协议名（`forge-music://local/<文件名>`）。 */
export const MUSIC_FILE_PROTOCOL = 'forge-music'

/** 协议地址前缀：入库的 url 以它开头表示「这是本应用复制进来的本地文件」。 */
export const MUSIC_FILE_URL_PREFIX = `${MUSIC_FILE_PROTOCOL}://local/`

/**
 * 允许导入的音频后缀。
 *
 * 只列常见格式：多列一些没有代价（过滤器只是默认值，用户仍可手选），
 * 但这能挡住「误选了一个 .zip / .txt 塞进 music 目录」这种明显错误的操作。
 */
export const MUSIC_FILE_EXTENSIONS = [
  'mp3',
  'm4a',
  'aac',
  'wav',
  'flac',
  'ogg',
  'opus',
  'wma',
]

/** 某个地址是否指向应用内的本地音乐文件。 */
export function isLocalMusicUrl(url: string): boolean {
  return url.startsWith(MUSIC_FILE_URL_PREFIX)
}

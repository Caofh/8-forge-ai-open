/**
 * 「我的音乐」曲目业务键（`track_key`）的生成规则与判定。
 *
 * 放在共享层：主进程要按它生成 / 校验，渲染层要按它决定「这一行能不能编辑」，
 * 两处各写一份必然在某次改动后对不上（例如前缀改了，界面还在用旧前缀判断，
 * 于是用户自己添加的曲目突然没有编辑按钮了）。
 *
 * 三类键，来源不同、能力也不同：
 *  - `user-url-<地址哈希>`  —— 用户在「添加」里手填的音频地址，**可编辑**；
 *  - `user-file-<内容哈希>` —— 用户从本机选的音频文件（已复制进应用目录），**可编辑**；
 *  - 其它（如 `sigmusicart1`）—— 从「官方推荐」点「应用」加进来的引用，**不可编辑**：
 *    它代表的是线上表里的那一条，用户能改的只有「删掉」或「重新应用」，
 *    就地改名/换源会让这条记录与官方表脱节。
 */

/** 用户手填地址的键前缀 */
export const USER_URL_TRACK_KEY_PREFIX = 'user-url-'
/** 用户本地文件的键前缀（内容哈希，按内容去重） */
export const USER_FILE_TRACK_KEY_PREFIX = 'user-file-'

/**
 * 这一条是不是「用户自己手动添加」的（决定界面上是否给编辑入口）。
 *
 * 只认前缀，不去查库：渲染层拿到的 `MyMusicRecord` 里就有 `trackKey`，
 * 判一次字符串比多开一条 IPC 通道便宜得多，也不会因为查库失败而误判。
 */
export function isUserAddedTrackKey(trackKey: string): boolean {
  return (
    trackKey.startsWith(USER_URL_TRACK_KEY_PREFIX) ||
    trackKey.startsWith(USER_FILE_TRACK_KEY_PREFIX)
  )
}

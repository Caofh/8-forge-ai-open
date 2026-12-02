/**
 * 「音乐」模块的主进程 / 渲染进程共享类型。
 *
 * 曲目有两个来源：
 *  1. 官方推荐 —— 线上表 `8ForgeAi_md_music`（服务端 `8ForgeAi/music` 控制器）。
 *     主进程拉取后缓存，渲染层每次打开音乐弹窗刷新一次；
 *  2. 我的音乐 —— 本机 SQLite（agents/sql-DB/music.sqlite 的 my_music 表）。
 *
 * 两个来源最终都要变成同一种「播放列表条目」交给播放器，
 * 因此 `MusicTrack` 的 `id` 是**播放列表内唯一**的标识，而不是数据库主键：
 * 官方条目用 `trackKey`，我的音乐用 `mine-<行id>`，两栏在同一份播放列表里不会撞。
 */

/** 曲目来源 */
export type MusicTrackSource = 'official' | 'mine'

/**
 * 「我的音乐」一条记录的来源（决定 `url` 里放的是什么）。
 *
 *  - `url`：用户自己粘贴的音频地址，原样入库；
 *  - `file`：用户从本机选的音频文件。入库的是**复制到应用根目录之后**的
 *    `forge-music://local/<文件名>`，而不是用户原路径 ——
 *    迁移应用根目录（换电脑 / 备份还原）后仍然能播，这正是不存绝对路径的原因。
 */
export type MyMusicOrigin = 'url' | 'file'

/** 播放列表条目（官方推荐与我的音乐合并后的形态） */
export interface MusicTrack {
  /** 播放列表内唯一标识（官方=`trackKey`；我的音乐=`mine-<行id>`） */
  id: string
  /**
   * 曲目业务键（官方表 `track_key`）。
   * 「应用」到我的音乐时按它去重 —— 同一首歌不该在列表里出现两次。
   */
  trackKey: string
  /** 展示名称 */
  name: string
  /** 作者 / 来源，仅用于列表副标题 */
  artist: string
  /** 音频地址 */
  url: string
  /** 来源：决定它出现在哪一栏 */
  source: MusicTrackSource
}

/** 线上官方推荐曲目（接口原样字段，不含播放列表标识） */
export interface OfficialMusicTrack {
  /** 线上表主键（仅用于排查，播放不依赖它） */
  id: number
  trackKey: string
  name: string
  artist: string
  url: string
  /** 排序值（越小越靠前），接口已按它升序返回 */
  sortNum: number
}

/** 我的音乐一条记录（SQLite 表 my_music 的行） */
export interface MyMusicRecord {
  /** 行 id：播放时拼成 `mine-<id>`，删除 / 去重也认它 */
  id: number
  trackKey: string
  name: string
  artist: string
  url: string
  /** 来源：url（手填地址）/ file（本机文件，url 已是应用内协议） */
  origin: MyMusicOrigin
  /** 本地文件来源的原始文件名（仅用于排查；url 来源为空串） */
  originName: string
  createdAt: string
}

/**
 * 新增「我的音乐」的入参。
 *
 * 两种模式共用这一个结构，由 `origin` 决定主进程怎么落盘：
 *  - `url`：直接入库，不碰文件系统；
 *  - `file`：`sourcePath` 是用户选中的本地文件，主进程负责复制进
 *    `<应用根目录>/music/` 并把复制后的地址写成 `forge-music://local/<文件名>`。
 */
export interface MyMusicAddInput {
  origin: MyMusicOrigin
  name: string
  artist?: string
  /** url 模式下必填；file 模式下忽略 */
  url?: string
  /** file 模式下必填：用户选中的本地音频绝对路径 */
  sourcePath?: string
}

/** 新增结果：成功时带回落库后的完整记录（界面直接用它刷新，不必再查一次）。 */
export interface MyMusicAddResult {
  ok: boolean
  /** ok=false 时的原因（已经是 i18n key 之外的原始文案，由界面翻译/直显） */
  message: string
  record: MyMusicRecord | null
}

/**
 * 编辑「我的音乐」的入参。
 *
 * 只有「用户自己手动添加」的记录能编辑（判据在 shared/music/track-key.ts）：
 * 从官方推荐「应用」过来的那一条是对线上表某条曲目的引用，
 * 就地改名 / 换源会让它和官方表脱节，因此界面不给入口、主进程也再挡一道。
 *
 * 与 `MyMusicAddInput` 的差别只在语义：
 *  - `origin` 可以切换（url ↔ file），切了就按新来源重算 track_key 与地址；
 *  - `file` 模式下 `sourcePath` **可以留空** —— 表示「只改名字 / 作者，继续用手上这份副本」。
 *    否则用户光改个错别字也得重新选一遍文件。
 */
export interface MyMusicUpdateInput {
  /** 目标模式（不传则沿用记录原本的 origin） */
  origin?: MyMusicOrigin
  name: string
  artist?: string
  /** url 模式下必填；file 模式忽略 */
  url?: string
  /** file 模式下重选的文件绝对路径；留空表示保留原副本 */
  sourcePath?: string
}

/**
 * 官方推荐列表的加载结果。
 *
 * `source` 说明这份列表从哪来：
 *  - `online`：线上接口正常返回；
 *  - `fallback`：接口不可用 / 返回空，退回到内置的 8 首（见 default-tracks.ts）。
 *
 * 为什么要有 fallback：音乐是会话区的附加氛围，网络抖动不该让「官方推荐」整栏空掉；
 * 但界面需要知道当前是兜底数据（`message` 里带原因），否则用户会以为线上只有这几首。
 */
export interface OfficialMusicResult {
  tracks: OfficialMusicTrack[]
  source: 'online' | 'fallback'
  /** 兜底时的原因（成功时为空串） */
  message: string
}

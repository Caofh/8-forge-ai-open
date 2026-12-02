import type { OfficialMusicTrack } from './types'
import { musicFileUrl } from '../config/endpoints'

/**
 * 内置的官方推荐曲目（兜底数据）。
 *
 * 这份列表**不再**是「官方推荐」的唯一来源：正常路径是主进程去拉线上表
 * `8ForgeAi_md_music`（服务端 `8ForgeAi/music` 控制器），
 * 运营改表即可增删曲目，不用发版。
 *
 * 保留它的两个理由：
 *  1. 线上接口不通时（无网 / 接口挂了 / 迁移期间表还没建），「官方推荐」整栏不至于空着 ——
 *     音乐是会话区的附加氛围，网络抖动不该让功能看起来坏了；
 *  2. 初次注入线上表时，这 8 条就是数据源（见 服务端的建表脚本 的说明）。
 *
 * 与线上表一一对应：`trackKey` = `track_key`、`name` = `music_name`、
 * `artist` = `music_artist`、`url` = `music_url`、`sortNum` = `sort_num`。
 * 改动这里只影响兜底路径；要让所有用户看到变化，请改线上表。
 */
export const DEFAULT_OFFICIAL_MUSIC: OfficialMusicTrack[] = [
  {
    id: -1,
    trackKey: 'sigmamusicart1',
    name: '无版权轻音乐',
    artist: 'Sigmamusicart',
    url: musicFileUrl('sigmamusicart-no-copyright-music-537751.mp3'),
    sortNum: 1,
  },
  {
    id: -2,
    trackKey: 'sigmamusicart2',
    name: '绿茵足球',
    artist: 'Sigmamusicart',
    url: musicFileUrl('sigmamusicart-football-football-music-551346.mp3'),
    sortNum: 2,
  },
  {
    id: -3,
    trackKey: 'musicdream',
    name: '纪实电影',
    artist: 'Musicdream',
    url: musicFileUrl('musicdream-dramatic-cinematic-documentary-609202.mp3'),
    sortNum: 3,
  },
  {
    id: -4,
    trackKey: 'mickeyscat',
    name: '静谧时光',
    artist: 'Mickeyscat',
    url: musicFileUrl('mickeyscat-moment-of-peace-mickeyscat-554494.mp3'),
    sortNum: 4,
  },
  {
    id: -5,
    trackKey: 'lnplusmusic',
    name: '运动摇滚',
    artist: 'LN Plus Music',
    url: musicFileUrl('lnplusmusic-sport-sports-rock-music-597971.mp3'),
    sortNum: 5,
  },
  {
    id: -6,
    trackKey: 'kontraa',
    name: '水系律动',
    artist: 'Kontraa',
    url: musicFileUrl('kontraa-water-afro-pop-music-445661.mp3'),
    sortNum: 6,
  },
  {
    id: -7,
    trackKey: 'audiocopper',
    name: '暗色氛围',
    artist: 'Audiocopper',
    url: musicFileUrl('audiocopper-dark-571483.mp3'),
    sortNum: 7,
  },
  {
    id: -8,
    trackKey: 'alexguz',
    name: '放克节拍',
    artist: 'Alexguz',
    url: musicFileUrl('alexguz-funk-amp-breakbeat-upbeat-advertising-happy-cook-541097.mp3'),
    sortNum: 8,
  },
]

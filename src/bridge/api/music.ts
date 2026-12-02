import { bridgeClient } from '../client'
import type {
  MyMusicAddInput,
  MyMusicAddResult,
  MyMusicRecord,
  MyMusicUpdateInput,
  OfficialMusicResult,
} from '@shared/music/types'

export type {
  MyMusicAddInput,
  MyMusicAddResult,
  MyMusicOrigin,
  MyMusicRecord,
  MyMusicUpdateInput,
  OfficialMusicResult,
  OfficialMusicTrack,
  MusicTrack,
} from '@shared/music/types'

/** 「音乐」模块渲染层 API：官方推荐（线上）+ 我的音乐（本机 SQLite）。 */
export const musicApi = {
  /**
   * 官方推荐列表。
   *
   * 接口不通时主进程会退回内置的 8 首并通过 `source='fallback'` 说明，
   * 这里不做二次处理（既不抛错也不伪装成线上数据）。
   */
  listOfficial() {
    return bridgeClient.invoke('music:list-official')
  },

  listMine() {
    return bridgeClient.invoke('music:list-mine')
  },

  addMine(track: { trackKey: string; name: string; artist: string; url: string }) {
    return bridgeClient.invoke('music:add-mine', track)
  },

  /**
   * 自定义添加（add 弹窗提交）。
   *
   * 文件模式的「复制进应用目录」由主进程完成，这里只负责把用户选的绝对路径传过去；
   * 返回的是 `{ ok, message, record }`，界面据 `ok` 决定关闭弹窗还是就地提示原因。
   */
  addMineCustom(input: MyMusicAddInput) {
    return bridgeClient.invoke('music:add-mine-custom', input)
  },

  /**
   * 编辑一条「我的音乐」（仅限用户手动添加的曲目）。
   *
   * 与新增的区别：来源可以切换，且 file 模式下 `sourcePath` 留空表示
   * 「保留原有副本，只改名称 / 作者」。
   */
  updateMine(id: number, input: MyMusicUpdateInput) {
    return bridgeClient.invoke('music:update-mine', id, input)
  },

  removeMine(id: number) {
    return bridgeClient.invoke('music:remove-mine', id)
  },

  removeMineBatch(ids: number[]) {
    return bridgeClient.invoke('music:remove-mine-batch', ids)
  },
}

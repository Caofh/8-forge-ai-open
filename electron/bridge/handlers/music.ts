import { ipcMain } from 'electron'
import { fetchOfficialMusic } from '../../music/online-music'
import {
  addMyMusic,
  addMyMusicCustom,
  listMyMusic,
  removeMyMusic,
  removeMyMusicBatch,
  updateMyMusic,
} from '../../music/my-music-db'
import type { MyMusicAddInput, MyMusicUpdateInput } from '../../../shared/music/types'

/**
 * 「音乐」模块 IPC：官方推荐列表（线上）+ 我的音乐（本机 SQLite）。
 *
 * 两者分开取而不是合成一个接口：
 *  - 官方列表要走网络，可能慢、可能失败、会退回兜底；
 *  - 我的音乐是本地库，永远即时且必然成功。
 * 合成一个接口会让「本地明明有数据」也被网络拖住，或让本地读取被网络失败带崩 ——
 * 界面里两栏也确实是各自独立渲染的。
 */
export function registerMusicHandlers() {
  ipcMain.handle('music:list-official', () => fetchOfficialMusic())

  ipcMain.handle('music:list-mine', () => listMyMusic())

  ipcMain.handle(
    'music:add-mine',
    (_event, track: { trackKey: string; name: string; artist: string; url: string }) =>
      addMyMusic(track),
  )

  /**
   * 用户自定义添加（「我的音乐」面板里的「添加」）。
   *
   * 两种模式都收敛到主进程做，而不是让渲染层分别处理：
   *  - url 模式：校验地址后直接入库；
   *  - file 模式：把用户选中的文件复制进 `<应用根目录>/music/` 再入库。
   * 复制这件事只有主进程能做（渲染层拿不到稳定路径、也不该写应用数据目录），
   * 因此返回值带回落库记录，界面直接用，不必再查一次列表。
   */
  ipcMain.handle('music:add-mine-custom', (_event, input: MyMusicAddInput) =>
    addMyMusicCustom(input),
  )

  /**
   * 编辑「我的音乐」里用户手动添加的一条。
   *
   * 与新增一样收敛在主进程：切换来源时可能要把新文件复制进应用目录、
   * 删除旧副本，顺序还必须保证「复制成功才删旧的」。这类事渲染层做不到。
   */
  ipcMain.handle('music:update-mine', (_event, id: number, input: MyMusicUpdateInput) =>
    updateMyMusic(id, input),
  )

  ipcMain.handle('music:remove-mine', (_event, id: number) => removeMyMusic(id))

  ipcMain.handle('music:remove-mine-batch', (_event, ids: number[]) =>
    removeMyMusicBatch(Array.isArray(ids) ? ids : []),
  )
}

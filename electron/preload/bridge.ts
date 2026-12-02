import { contextBridge, ipcRenderer, webUtils } from 'electron'

/** 仅暴露通用 IPC 能力，具体业务 API 由渲染层 bridge 模块封装 */
export function exposeIpcBridge() {
  contextBridge.exposeInMainWorld('__ipc', {
    invoke(channel: string, ...args: unknown[]) {
      return ipcRenderer.invoke(channel, ...args)
    },
    on(channel: string, listener: (payload: unknown) => void) {
      const wrapped = (_event: Electron.IpcRendererEvent, payload: unknown) => listener(payload)
      ipcRenderer.on(channel, wrapped)
      return () => ipcRenderer.removeListener(channel, wrapped)
    },
  })

  // 沙箱模式下获取本地 File 对象的文件系统路径（Electron 42+ 官方 API）。
  // 无法通过 `File.path` 读取（沙箱中不可用），必须通过 preload 注入。
  // 选择通过 contextBridge 暴露函数而非通过 ipcRenderer.invoke 传递 File 对象，
  // 因为 File 对象在 IPC 序列化中会丢失 path 形态信息。
  contextBridge.exposeInMainWorld('getFilePathForFile', (file: File) => {
    return webUtils.getPathForFile(file)
  })
}

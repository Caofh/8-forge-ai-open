/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<{}, {}, any>
  export default component
}

interface Window {
  __ipc: {
    invoke(channel: string, ...args: unknown[]): Promise<unknown>
    on(channel: string, listener: (payload: unknown) => void): () => void
  }
  ipcRenderer: import('electron').IpcRenderer
  /** preload 注入：通过 Electron webUtils 获取本地 File 的绝对路径，沙箱兼容 */
  getFilePathForFile: (file: File) => string | undefined
}

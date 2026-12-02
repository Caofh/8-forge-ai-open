import type { BrowserWindow } from 'electron'
import { ipcMain } from 'electron'

export function registerDemoHandlers() {
  ipcMain.handle('bridge:ping', (_, message: string) => ({
    echo: message,
    time: new Date().toISOString(),
  }))
}

export function pushDemoMainMessage(win: BrowserWindow) {
  win.webContents.send('bridge:main-message', new Date().toISOString())
}

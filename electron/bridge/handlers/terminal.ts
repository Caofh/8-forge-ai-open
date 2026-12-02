import { app, ipcMain } from 'electron'
import type { TerminalCreateOptions } from '../../../shared/terminal/types'
import { terminalService } from '../../terminal/service'

let registeredCleanup = false

export function registerTerminalHandlers() {
  ipcMain.handle('terminal:create', (event, options: TerminalCreateOptions) => {
    return terminalService.create(options, event.sender)
  })

  ipcMain.handle('terminal:write', (_, id: string, data: string) => {
    terminalService.write(id, data)
  })

  ipcMain.handle('terminal:resize', (_, id: string, cols: number, rows: number) => {
    terminalService.resize(id, cols, rows)
  })

  ipcMain.handle('terminal:close', (_, id: string) => {
    terminalService.close(id)
  })

  if (!registeredCleanup) {
    registeredCleanup = true
    app.on('before-quit', () => terminalService.closeAll())
  }
}

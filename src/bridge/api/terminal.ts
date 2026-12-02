import { bridgeClient } from '../client'
import type { TerminalCreateOptions } from '@shared/terminal/types'

export const terminalApi = {
  create(options: TerminalCreateOptions) {
    return bridgeClient.invoke('terminal:create', { ...options })
  },

  write(id: string, data: string) {
    return bridgeClient.invoke('terminal:write', id, data)
  },

  resize(id: string, cols: number, rows: number) {
    return bridgeClient.invoke('terminal:resize', id, cols, rows)
  },

  close(id: string) {
    return bridgeClient.invoke('terminal:close', id)
  },

  onOutput(callback: (event: import('@shared/terminal/types').TerminalOutputEvent) => void) {
    return bridgeClient.on('terminal:output', callback)
  },

  onExit(callback: (event: import('@shared/terminal/types').TerminalExitEvent) => void) {
    return bridgeClient.on('terminal:exit', callback)
  },
}

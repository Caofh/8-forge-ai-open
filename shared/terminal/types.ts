export interface TerminalCreateOptions {
  cwd: string
  cols?: number
  rows?: number
}

export interface TerminalSessionInfo {
  id: string
  shellPath: string
  shellName: string
  cwd: string
  pid: number | null
}

export interface TerminalOutputEvent {
  id: string
  data: string
}

export interface TerminalExitEvent {
  id: string
  code: number | null
  signal: string | null
}

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { WebContents } from 'electron'
import * as pty from 'node-pty'
import type { IPty } from 'node-pty'
import { IS_WINDOWS } from '../app/platform'
import {
  buildTerminalEnv,
  resolveTerminalShellPath,
  terminalShellName,
  terminalStartupArgs as windowsShellArgs,
} from '../app/platform/terminal-shell'
import type {
  TerminalCreateOptions,
  TerminalSessionInfo,
} from '../../shared/terminal/types'

interface TerminalSessionRecord {
  info: TerminalSessionInfo
  process: IPty
  sender: WebContents
}

function isExecutable(shellPath: string) {
  try {
    fs.accessSync(shellPath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function normalizeCwd(cwd: string) {
  try {
    if (cwd && fs.existsSync(cwd) && fs.statSync(cwd).isDirectory()) {
      return cwd
    }
  } catch {
    // fall through to home directory
  }
  return os.homedir()
}

function defaultShellPath() {
  const userShell = os.userInfo().shell || process.env.SHELL || ''
  if (userShell && isExecutable(userShell)) return userShell
  if (isExecutable('/bin/zsh')) return '/bin/zsh'
  if (isExecutable('/bin/bash')) return '/bin/bash'
  return process.env.SHELL || '/bin/sh'
}

function shellName(shellPath: string) {
  return path.basename(shellPath) || 'shell'
}

function terminalEnv(shellPath: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }
  env.SHELL = shellPath
  env.TERM = env.TERM || 'xterm-256color'
  env.COLORTERM = env.COLORTERM || 'truecolor'
  env.TERM_PROGRAM = env.TERM_PROGRAM || 'Apple_Terminal'

  // The packaged Electron app may be launched without a UTF-8 locale, which makes
  // tools such as git escape Chinese as <E9><A2>... in the embedded terminal.
  // Prefer the user's existing locale, otherwise force a UTF-8 locale for pty.
  const utf8Locale = env.LANG && /utf-?8/i.test(env.LANG) ? env.LANG : 'zh_CN.UTF-8'
  env.LANG = utf8Locale
  env.LC_CTYPE = env.LC_CTYPE && /utf-?8/i.test(env.LC_CTYPE) ? env.LC_CTYPE : utf8Locale
  return env
}

const requireForNodePty = createRequire(import.meta.url)
let nodePtySpawnHelperChecked = false

function ensureNodePtySpawnHelperExecutable() {
  if (nodePtySpawnHelperChecked || process.platform !== 'darwin') return
  nodePtySpawnHelperChecked = true

  try {
    const utils = requireForNodePty('node-pty/lib/utils') as {
      loadNativeModule?: (name: string) => { dir?: string }
    }
    const native = utils.loadNativeModule?.('pty')
    const unixTerminalPath = requireForNodePty.resolve('node-pty/lib/unixTerminal')
    const helperDir = native?.dir
    if (!helperDir) return

    const helperPath = path.resolve(path.dirname(unixTerminalPath), helperDir, 'spawn-helper')
      .replace('app.asar', 'app.asar.unpacked')
      .replace('node_modules.asar', 'node_modules.asar.unpacked')
    if (!fs.existsSync(helperPath)) return

    const currentMode = fs.statSync(helperPath).mode
    if ((currentMode & 0o111) === 0) {
      fs.chmodSync(helperPath, currentMode | 0o755)
    }
  } catch {
    // If this best-effort repair fails, node-pty will surface the original spawn error.
  }
}

class TerminalService {
  private sessions = new Map<string, TerminalSessionRecord>()

  create(options: TerminalCreateOptions, sender: WebContents): TerminalSessionInfo {
    ensureNodePtySpawnHelperExecutable()

    // Windows：shell 选择 / 启动参数 / 环境变量三处都要分叉（见 terminal-shell.ts）。
    // macOS 完全走下面原来的三条语句，行为一行未变。
    const shellPath = IS_WINDOWS ? resolveTerminalShellPath() : defaultShellPath()
    if (!isExecutable(shellPath)) {
      throw new Error(`Shell unavailable: ${shellPath}`)
    }

    const cwd = normalizeCwd(options.cwd)
    const id = randomUUID()
    const child = pty.spawn(shellPath, IS_WINDOWS ? windowsShellArgs(shellPath) : ['-l'], {
      name: 'xterm-256color',
      cwd,
      cols: options.cols || 80,
      rows: options.rows || 24,
      env: IS_WINDOWS ? buildTerminalEnv(shellPath) : terminalEnv(shellPath),
    })

    const info: TerminalSessionInfo = {
      id,
      shellPath,
      shellName: IS_WINDOWS ? terminalShellName(shellPath) : shellName(shellPath),
      cwd,
      pid: child.pid ?? null,
    }

    this.sessions.set(id, { info, process: child, sender })

    child.onData((data) => {
      if (!sender.isDestroyed()) {
        sender.send('terminal:output', { id, data })
      }
    })

    child.onExit(({ exitCode, signal }) => {
      this.sessions.delete(id)
      if (!sender.isDestroyed()) {
        sender.send('terminal:exit', { id, code: exitCode, signal: signal ? String(signal) : null })
      }
    })

    if (!sender.isDestroyed()) {
      sender.once('destroyed', () => this.close(id))
    }

    return info
  }

  write(id: string, data: string) {
    const record = this.sessions.get(id)
    if (!record) return
    record.process.write(data)
  }

  resize(id: string, cols: number, rows: number) {
    const record = this.sessions.get(id)
    if (!record) return
    record.process.resize(Math.max(2, cols), Math.max(1, rows))
  }

  close(id: string) {
    const record = this.sessions.get(id)
    if (!record) return
    this.sessions.delete(id)
    record.process.kill('SIGHUP')
  }

  closeAll() {
    for (const id of this.sessions.keys()) {
      this.close(id)
    }
  }
}

export const terminalService = new TerminalService()

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { IS_WINDOWS } from './index'

/**
 * 内置终端（node-pty）的平台差异集中在这里。
 *
 * ------------------------------------------------------------------ 三个必须分叉的点
 *
 * 1. **shell 可执行文件**
 *    macOS 走 `os.userInfo().shell` → `/bin/zsh` → `/bin/bash` → `$SHELL`。
 *    Windows 上 `os.userInfo().shell` 恒为 `null`，`/bin/zsh` 不存在，
 *    旧实现会一路落到 `/bin/sh` 并抛 `Shell unavailable`（这是 Windows 上
 *    内置终端"必然打不开"的直接原因）。
 *
 * 2. **启动参数**
 *    macOS 传 `['-l']` 让 zsh 以登录 shell 启动（加载 `.zshrc`，从而拿到 nvm 等路径）。
 *    Windows 的 `cmd.exe` / `powershell.exe` 都不认识 `-l`，必须传空数组。
 *
 * 3. **环境变量**
 *    macOS 塞 `SHELL` / `TERM_PROGRAM=Apple_Terminal` / `LANG=zh_CN.UTF-8`。
 *    Windows 上真正起作用的是 `COMSPEC`，而 UTF-8 输出要靠代码页（`chcp 65001`）
 *    与 `PYTHONIOENCODING` 之类的变量，`LANG` 反而没人读。
 */

const WINDOWS_SHELL_CANDIDATES = [
  // PowerShell 7（现代 Windows 上体验最好：UTF-8、Unicode、PSReadLine 都开箱可用）
  { name: 'pwsh', label: 'PowerShell' },
  // Windows PowerShell 5.1（系统自带，一定存在）
  { name: 'powershell', label: 'PowerShell' },
  // 最后的兜底
  { name: 'cmd', label: 'Command Prompt' },
]

function existsOnWindows(name: string): string {
  const pathExt = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean)
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)

  for (const dir of dirs) {
    for (const ext of pathExt) {
      const candidate = path.join(dir, `${name}${ext}`)
      try {
        if (fs.existsSync(candidate)) return candidate
      } catch {
        // 忽略无权限目录
      }
    }
  }
  return ''
}

/** 内置终端要用的 shell 路径。 */
export function resolveTerminalShellPath(): string {
  if (!IS_WINDOWS) {
    const userShell = os.userInfo().shell || process.env.SHELL || ''
    if (userShell && isSpawnable(userShell)) return userShell
    if (isSpawnable('/bin/zsh')) return '/bin/zsh'
    if (isSpawnable('/bin/bash')) return '/bin/bash'
    return process.env.SHELL || '/bin/sh'
  }

  for (const candidate of WINDOWS_SHELL_CANDIDATES) {
    const resolved = existsOnWindows(candidate.name)
    if (resolved) return resolved
  }
  // cmd.exe 一定存在于 %COMSPEC%；再不行就只能交给 node-pty 报错了。
  return process.env.ComSpec || 'cmd.exe'
}

/** shell 的启动参数（`-l` 只有 POSIX shell 认识）。 */
export function terminalShellArgs(): string[] {
  return IS_WINDOWS ? [] : ['-l']
}

/** 能否真正 spawn 起来（Windows 上 X_OK 等价于「存在」，语义仍然成立）。 */
export function isSpawnable(shellPath: string): boolean {
  try {
    fs.accessSync(shellPath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** shell 展示名（`powerShell.exe` → `powerShell`，保持与 mac 侧 `basename` 同义）。 */
export function terminalShellName(shellPath: string): string {
  const base = path.basename(shellPath) || 'shell'
  if (!IS_WINDOWS) return base
  return base.replace(/\.(exe|cmd|bat)$/i, '') || base
}

/**
 * 内置终端的子进程环境。
 *
 * Windows 侧刻意**不**设置 `SHELL`：那会让一些跨平台脚本误以为自己跑在 POSIX 上。
 * 反过来要保证 `TERM`/`COLORTERM` 仍在（xterm.js 的前端渲染依赖它们决定颜色能力），
 * 并且 `chcp 65001` 由 shell 启动后自己设置——这里只负责给足环境。
 */
export function buildTerminalEnv(shellPath: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }

  env.TERM = env.TERM || 'xterm-256color'
  env.COLORTERM = env.COLORTERM || 'truecolor'

  if (IS_WINDOWS) {
    env.TERM_PROGRAM = '8-forge-ai'
    // 避免交互式 PowerShell 里 `git log` 等命令走分页器（会给 xterm 吐出大量控制字符）。
    env.GIT_PAGER = env.GIT_PAGER || 'cat'
    env.PAGER = env.PAGER || 'cat'
    if (shellPath.toLowerCase().includes('powershell') || shellPath.toLowerCase().includes('pwsh')) {
      // PowerShell 5.1 默认按系统代码页写 stdout，强制 UTF-8 才不会让中文变成 `?`。
      env.POWERSHELL_TELEMETRY_OPTOUT = '1'
      env.POWERSHELL_UPDATECHECK = 'Off'
    }
    return env
  }

  env.SHELL = shellPath
  env.TERM_PROGRAM = env.TERM_PROGRAM || 'Apple_Terminal'

  // The packaged Electron app may be launched without a UTF-8 locale, which makes
  // tools such as git escape Chinese as <E9><A2>... in the embedded terminal.
  // Prefer the user's existing locale, otherwise force a UTF-8 locale for pty.
  const utf8Locale = env.LANG && /utf-?8/i.test(env.LANG) ? env.LANG : 'zh_CN.UTF-8'
  env.LANG = utf8Locale
  env.LC_CTYPE = env.LC_CTYPE && /utf-?8/i.test(env.LC_CTYPE) ? env.LC_CTYPE : utf8Locale
  return env
}

/**
 * PowerShell 需要额外的一条启动命令，把控制台切到 UTF-8。
 *
 * cmd.exe 的 `-l` 位置放的就是这条初始化命令；不设置的话 `dir` / `git` 输出中文会是乱码。
 * 这里返回空数组表示「不需要」，调用方据此决定是否拼进 args。
 */
export function terminalStartupArgs(shellPath: string): string[] {
  if (!IS_WINDOWS) return []
  const lower = shellPath.toLowerCase()
  if (lower.includes('powershell') || lower.includes('pwsh')) {
    return [
      '-NoLogo',
      '-NoExit',
      '-Command',
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8',
    ]
  }
  if (lower.endsWith('cmd.exe') || lower.endsWith('cmd')) {
    return ['/k', 'chcp 65001 >nul']
  }
  return []
}

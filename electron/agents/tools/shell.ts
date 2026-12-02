import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import os from 'node:os'
import { AgentErrors } from '../../../shared/agents/errors'
import { isAbortError } from '../abort'
import { IS_WINDOWS } from '../../app/platform'
import { normalizeWindowsCommand } from '../../app/platform/windows-command'
import { decodeProcessOutputChunks, normalizeWindowsLineEndings } from '../../app/platform/windows-process-output'
import { openWindowsTerminal } from '../../app/platform/windows-terminal'

const MAX_OUTPUT = 24_000
const OUTPUT_HEAD_CHARS = 16_000
const OUTPUT_TAIL_CHARS = 8_000
const DEFAULT_TIMEOUT_MS = 20 * 60_000
const POSIX_PROFILE_PREFIX = 'source ~/.zshrc >/dev/null 2>&1 || true; source ~/.bash_profile >/dev/null 2>&1 || true; '
const TERMINAL_TITLE_MAX_LENGTH = 20

function resolveRunCommandShell() {
  if (process.platform !== 'win32') {
    const shell = process.env.SHELL || '/bin/zsh'
    const useZsh = shell.endsWith('/zsh') || shell === 'zsh'
    return {
      command: useZsh ? shell : '/bin/zsh',
      args: ['-lc'],
      profilePrefix: POSIX_PROFILE_PREFIX,
    }
  }

  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c'],
    profilePrefix: '',
  }
}

/**
 * 给 Windows 的 `cmd /d /s /c` 准备命令行文本。
 *
 * `cmd` 的引号规则有一个著名例外：**命令整体以 `"` 开头时**，`/s` 会剥掉最外层那一对引号。
 * 例如命令 `"C:\Program Files\x.exe" -v`：
 *   - 不加处理 → cmd 剥掉最外层，变成 `C:\Program Files\x.exe -v`（路径断成两段）
 *   - 多加一层   → `""C:\Program Files\x.exe" -v"`，cmd 剥掉最外层后正好还原
 *
 * 命令不以引号开头时保持原样，避免给普通命令（`git status`）平白加引号。
 *
 * macOS / Linux 上直接用原命令，本函数不做任何处理。
 */
function buildShellCommandText(rawCommand: string) {
  if (process.platform !== 'win32') return rawCommand
  const trimmed = rawCommand.trim()
  if (!trimmed.startsWith('"')) return trimmed
  return `"${trimmed}"`
}

/**
 * 截断命令输出：保留头部与尾部，中间折叠。
 *
 * 旧实现是「砍掉尾部、只留前 64K 字符」。这条对模型很不友好：命令的结论（测试结果、
 * 构建失败原因、git diff 的最后一个文件）基本都在尾部，模型看不到结论就会重跑同一条
 * 命令去「找回尾部」，而这正是长回合 token 爆炸的主要来源之一。
 * 这里改为头 16K + 尾 8K，并在折叠处明确写出省略了多少字符。
 */
function trimOutput(text: string) {
  if (text.length <= MAX_OUTPUT) return text
  const head = text.slice(0, OUTPUT_HEAD_CHARS)
  const tail = text.slice(-OUTPUT_TAIL_CHARS)
  const omitted = text.length - OUTPUT_HEAD_CHARS - OUTPUT_TAIL_CHARS
  return `${head}\n\n... [${omitted} characters omitted in the middle of this output] ...\n\n${tail}`
}

function killProcessTree(child: ChildProcess) {
  // Windows：`child.kill()` 只杀 cmd.exe 本身，它下面的 node / npm / git 会变成孤儿进程
  // （`run_command` 超时、用户中断、skill 安装超时都会踩到）。必须用 taskkill 杀整棵树。
  // macOS 保持原来的「负 PID 杀进程组」，一行未动。
  if (process.platform === 'win32') {
    if (!child.pid) {
      try { child.kill() } catch { /* ignore */ }
      return
    }
    try {
      // /T = 连同子进程，/F = 强制；stdio 忽略，失败不抛。
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      }).on('error', () => {
        try { child.kill() } catch { /* ignore */ }
      })
    } catch {
      try { child.kill() } catch { /* ignore */ }
    }
    return
  }

  try {
    if (child.pid) {
      process.kill(-child.pid, 'SIGTERM')
    } else {
      child.kill('SIGTERM')
    }
  } catch { /* ignore */ }
}

export async function runCommand(command: string, cwd = os.homedir(), signal?: AbortSignal) {
  const trimmed = command.trim()
  if (!trimmed) throw new Error(AgentErrors.COMMAND_EMPTY)
  if (signal?.aborted) throw new Error(AgentErrors.ABORTED)

  return new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve, reject) => {
    const shell = resolveRunCommandShell()
    /**
     * Windows：把 `pwd` / `ls` / `cat` / `which` / `clear` 这些 POSIX 惯用命令映射成
     * cmd.exe 的等价命令（见 `windows-command.ts`）。macOS 不做任何转换，`trimmed`
     * 原样进入 shell，行为与改动前完全一致。
     */
    const effectiveCommand = IS_WINDOWS ? normalizeWindowsCommand(trimmed) : trimmed
    const commandText = buildShellCommandText(`${shell.profilePrefix}${effectiveCommand}`)
    const child = spawn(shell.command, [...shell.args, commandText], {
      cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        // Windows 不设置 SHELL：那是 POSIX 的概念，写进去会让某些跨平台脚本
        // 误判自己跑在 sh 下。cmd 自己的回路是 COMSPEC，系统已经提供。
        ...(process.platform === 'win32' ? {} : { SHELL: shell.command }),
      },
    })

    /**
     * 输出先攒 Buffer、结束时整段解码。
     *
     * 不能在 `data` 回调里直接 `chunk.toString()`：
     *  1. 中文在 UTF-8 下是 3 字节，可能被切在两个 chunk 之间，逐段解必出 `�`；
     *  2. Windows 上 cmd 内建命令的本地化输出是 GBK（代码页 936），按 UTF-8 解同样
     *     是一屏 `�` —— 这正是「工作流工具节点跑 pwd 得到乱码」的根因。
     * 解码规则见 `windows-process-output.ts`（UTF-8 优先，失败回退 GB18030）；
     * macOS / Linux 上等价于原来的 `chunk.toString()`。
     */
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const onAbort = () => {
      killProcessTree(child)
      finish(() => reject(new Error(AgentErrors.ABORTED)))
    }

    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      killProcessTree(child)
      finish(() => reject(new Error(`${AgentErrors.TOOL_FAILED}:command timeout`)))
    }, DEFAULT_TIMEOUT_MS)

    child.stdout?.on('data', (chunk: Buffer) => { stdoutChunks.push(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderrChunks.push(chunk) })
    child.on('error', (err) => {
      finish(() => reject(isAbortError(err) ? new Error(AgentErrors.ABORTED) : err))
    })
    child.on('close', (code) => {
      if (signal?.aborted) {
        finish(() => reject(new Error(AgentErrors.ABORTED)))
        return
      }
      const stdout = decodeProcessOutputChunks(stdoutChunks)
      const stderr = decodeProcessOutputChunks(stderrChunks)
      /**
       * Windows 上把 CRLF 折成 LF：下游解析（工作流的 stdout/stderr 拆分、测试输出
       * 断言等）都按 LF 写的正则。macOS / Linux 走原路径，输出保持原样。
       */
      if (IS_WINDOWS) {
        finish(() => resolve({
          stdout: trimOutput(normalizeWindowsLineEndings(stdout)),
          stderr: trimOutput(normalizeWindowsLineEndings(stderr)),
          exitCode: code,
        }))
        return
      }
      finish(() => resolve({ stdout: trimOutput(stdout), stderr: trimOutput(stderr), exitCode: code }))
    })
  })
}

export function formatRunCommandResult(
  command: string,
  result: { stdout: string; stderr: string; exitCode: number | null },
) {
  const parts = [
    `command: ${command}`,
    `exit code: ${result.exitCode ?? 'unknown'}`,
    result.stdout ? `stdout:\n${result.stdout}` : '',
    result.stderr ? `stderr:\n${result.stderr}` : '',
  ].filter(Boolean)
  return parts.join('\n\n')
}

function runOsascriptDetached(script: string) {
  const child = spawn('osascript', ['-e', script], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
}

function runOsascript(script: string, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.reject(new Error(AgentErrors.ABORTED))

  return new Promise<void>((resolve, reject) => {
    const child = spawn('osascript', ['-e', script])
    let stderr = ''
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const onAbort = () => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      finish(() => reject(new Error(AgentErrors.ABORTED)))
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', (err) => finish(() => reject(err)))
    child.on('close', (code) => {
      if (signal?.aborted) {
        finish(() => reject(new Error(AgentErrors.ABORTED)))
        return
      }
      if (code === 0) finish(() => resolve())
      else finish(() => reject(new Error(stderr.trim() || `osascript exited with code ${code}`)))
    })
  })
}

export interface OpenMacTerminalOptions {
  autoClose?: boolean
  waitForClose?: boolean
  title?: string
}

function currentTerminalLocale() {
  const locale = app.getLocale().toLowerCase()
  if (locale.startsWith('zh')) return 'zh-CN'
  if (locale.startsWith('en')) return 'en'
  return locale
}

function localeText(text: { zh: string, en: string }) {
  return currentTerminalLocale().startsWith('zh') ? text.zh : text.en
}

function truncateTerminalTitle(title: string) {
  const chars = Array.from(title.trim())
  if (chars.length <= TERMINAL_TITLE_MAX_LENGTH) return chars.join('')
  return `${chars.slice(0, TERMINAL_TITLE_MAX_LENGTH - 1).join('')}…`
}

function normalizeTerminalTitle(title: string) {
  const trimmed = title.trim()
  if (!trimmed) return ''
  return truncateTerminalTitle(trimmed)
}

function inferTerminalTitleFromCommand(command: string) {
  const normalized = command.toLowerCase()

  if (!normalized) return localeText({ zh: '终端', en: 'Terminal' })
  if (/\bpwd\b/.test(normalized)) return localeText({ zh: '当前目录', en: 'Current Dir' })
  if (/\bgit\s+status\b/.test(normalized)) return localeText({ zh: 'Git状态', en: 'Git Status' })
  if (/\b(nvm\s+-v|node\s+-v|node\s+--version|npm\s+-v|pnpm\s+-v|yarn\s+-v)\b/.test(normalized)) {
    return localeText({ zh: '版本检查', en: 'Version Check' })
  }
  if (/\b(curl|wget)\b/.test(normalized) && /(install|setup|sh|bash)/.test(normalized)) {
    return localeText({ zh: '安装脚本', en: 'Install Script' })
  }
  if (/\b(open\s+-a|open\s+https?:|open\s+http:)/.test(normalized)) {
    return localeText({ zh: '打开应用', en: 'Open App' })
  }
  if (/\bgit\s+(add|commit|push|pull|fetch|checkout|switch|merge|rebase)\b/.test(normalized)) {
    return localeText({ zh: 'Git操作', en: 'Git Task' })
  }
  if (/\b(npm|pnpm|yarn)\b/.test(normalized) && /\b(install|add|i)\b/.test(normalized)) {
    return localeText({ zh: '安装依赖', en: 'Install Deps' })
  }
  if (/\b(npm|pnpm|yarn)\b/.test(normalized) && /\b(dev|start|serve)\b/.test(normalized)) {
    return localeText({ zh: '启动项目', en: 'Start Project' })
  }
  if (/\b(npm|pnpm|yarn)\s+run\s+(build|test|lint|typecheck)\b/.test(normalized)) {
    return localeText({ zh: '项目检查', en: 'Project Check' })
  }
  if (/\becho\b/.test(normalized)) return localeText({ zh: '回显输出', en: 'Echo Output' })
  return localeText({ zh: '终端任务', en: 'Terminal Task' })
}

export function buildTerminalTitle(title: string | undefined, command: string) {
  const candidate = normalizeTerminalTitle(title ?? '') || inferTerminalTitleFromCommand(command)
  return truncateTerminalTitle(candidate)
}

export async function openMacTerminal(
  command: string,
  cwd?: string,
  signal?: AbortSignal,
  options: OpenMacTerminalOptions = {},
) {
  /**
   * Windows：走独立的 Windows 实现（Git Bash 优先 → Windows Terminal → PowerShell）。
   *
   * 放在 mac 分支之前，是为了让下面的 AppleScript 链路保持一行未改。
   * 两边语义对齐：只负责把终端窗口拉起来，不等命令跑完。
   *
   * 这里**不做** `normalizeWindowsCommand` 转换：装不装 Git 都轮不到 cmd.exe，
   * Git Bash 分支里 `pwd` / `ls` / `cat` 是真正的 Unix 命令；PowerShell 回退分支里
   * 它们本身也是别名。翻译成 `cd` 反而会让 `Set-Location` 无参跳回主目录。
   */
  if (IS_WINDOWS) {
    if (signal?.aborted) throw new Error(AgentErrors.ABORTED)
    const commandText = command.trim() || 'pwd'
    const terminalTitle = buildTerminalTitle(options.title, command)
    const kind = await openWindowsTerminal({
      command: commandText,
      title: terminalTitle,
      cwd,
      autoClose: options.autoClose === true,
    })
    const appLabel = kind === 'git-bash'
      ? 'Git Bash'
      : kind === 'windows-terminal'
        ? 'Windows Terminal'
        : 'PowerShell'
    if (options.autoClose) {
      return `opened ${appLabel}, ran, and closed after completion: ${commandText}`
    }
    return `opened ${appLabel} and ran: ${commandText}`
  }

  if (process.platform !== 'darwin') {
    throw new Error(AgentErrors.TERMINAL_MAC_ONLY)
  }

  let cmd = `${POSIX_PROFILE_PREFIX}${command.trim() || 'pwd'}`
  if (cwd) {
    const escaped = cwd.replace(/'/g, "'\\''")
    cmd = `cd '${escaped}' && ${cmd}`
  }

  const terminalTitle = buildTerminalTitle(options.title, command)
  const waitForClose = options.autoClose ? options.waitForClose !== false : false
  const script = options.autoClose
    ? `tell application "Terminal"
  activate
  set theTab to do script ${JSON.stringify(`${cmd}; exit`)}
  set custom title of theTab to ${JSON.stringify(terminalTitle)}
  delay 1
  repeat while busy of theTab
    delay 0.5
  end repeat
  close (first window whose tabs contains theTab) saving no
end tell`
    : `tell application "Terminal"
  activate
  set theTab to do script ${JSON.stringify(cmd)}
  set custom title of theTab to ${JSON.stringify(terminalTitle)}
end tell`

  if (waitForClose) {
    await runOsascript(script, signal)
  } else {
    if (signal?.aborted) throw new Error(AgentErrors.ABORTED)
    runOsascriptDetached(script)
  }

  if (options.autoClose) {
    return waitForClose
      ? `opened Terminal.app, ran, and closed after completion: ${cmd}`
      : `opened Terminal.app, started command, and will close after completion without waiting: ${cmd}`
  }
  return `opened Terminal.app and ran: ${cmd}`
}

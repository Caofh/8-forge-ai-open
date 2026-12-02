import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { openGitBashTerminal } from './windows-git-bash'

/**
 * Windows 版「在外部终端里执行命令」。
 *
 * ------------------------------------------------------------------ 为什么要单独一个文件
 *
 * macOS 那条链路（`osascript` 控 Terminal.app，失败回退 `.command` + `open`）在 Windows 上
 * 一条都用不了：没有 `osascript`，没有 `open`，也没有 `.command` 关联。这里按
 * 「Git Bash 优先 → Windows Terminal → powershell 兜底」重新实现一份，macOS 侧保持原样。
 *
 * 拉起策略（按优先级排序）：
 *
 *  0. **Git Bash**（装了 Git for Windows 就走这条，实现见 `windows-git-bash.ts`）
 *     `mintty.exe --dir <cwd> --title <title> -e <git>\bin\bash.exe --login <script.sh>`
 *     与右键「Open Git Bash here」等价（内部就是 `bash --login -i`），只是多注入了一段命令。
 *     命令跑在真正的 bash 里，`&&` / `$VAR` / 管道 / 引号全部原样可用 —— 与 macOS 一致。
 *
 *  1. `wt.exe`（Windows Terminal，Win11 默认自带）—— 没装 Git 时的第一回退
 *     `wt.exe -w 0 nt -d <cwd> powershell -NoExit -Command <cmd>`
 *     `nt` = new tab；`-d` 指定起始目录。`wt` 是 UWP 别名，spawn 时必须 `shell: true`
 *     才能解析 `WindowsApps` 下的执行别名。
 *
 *  2. `powershell.exe -NoExit -Command <cmd>`（无 wt 时的兜底）
 *     直接新建一个可见的控制台窗口；`-NoExit` 保证命令跑完窗口不会立刻消失，
 *     否则用户根本看不到输出（安装类命令尤其需要）。
 *
 * 引号处理是 PowerShell 那两条分支唯一的坑：
 *  - 命令要经 `powershell -Command` 执行，因此不能套 POSIX 单引号（`'` 在 PowerShell 里只是
 *    普通字符，用在路径上不会阻止分词）；
 *  - `-Command` 后面跟的是**一整段脚本**，PowerShell 会先做一次解析，字符串里的 `"` 需要用
 *    反引号或 `""` 转义。安装命令通常本身就是 PowerShell 语句，所以这里**原样透传**，
 *    只在 `wt` 场景下把整段命令括起来，避免被 wt 自己再切一次参数。
 *  - `normalizePowerShellCommand` **只**作用于 PowerShell 分支：bash 支持 `&&`，
 *    对 Git Bash 做改写会把命令改坏。
 */

/** Windows Terminal 的执行别名（Store 应用只能通过别名拉起）。 */
const WT_ALIAS = 'wt.exe'

/** 实际把窗口拉起来的那个终端，供调用方生成提示文案。 */
export type WindowsTerminalKind = 'git-bash' | 'windows-terminal' | 'powershell'

/**
 * 把 POSIX 的 `&&` / `||` 连接符改写成 PowerShell 的可分号形式。
 *
 * 终端里跑的是 Windows PowerShell 5.1（系统自带那个），它**不支持** `&&`：
 *
 *     PS> cd C:\proj && npm run dev
 *     标记“&&”不是此版本中的有效语句分隔符。
 *
 * 而工作流示例（`open-terminal-dev`）与用户从 mac 迁移过来的写法都是
 * `cd <dir> && <cmd>`，直接透传必然失败。这里把**引号外**的 `&&` 换成 `;`，
 * 语义上等价（都是「前一条成功/失败都继续」的 PowerShell 默认行为）。
 *
 * 只在 `&&` / `||` 出现时才改写；普通命令原样返回。引号内的内容不动
 * （例如 `Write-Host "a && b"`）。
 */
export function normalizePowerShellCommand(command: string): string {
  const trimmed = command.trim()
  if (!trimmed) return command
  if (!/&&|\|\|/.test(trimmed)) return trimmed

  let output = ''
  let quote: '"' | "'" | null = null
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index]
    if (quote) {
      output += char
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      output += char
      continue
    }
    if (char === '&' && trimmed[index + 1] === '&') {
      output += ';'
      index += 1
      continue
    }
    if (char === '|' && trimmed[index + 1] === '|') {
      output += ';'
      index += 1
      continue
    }
    output += char
  }
  return output
}

/**
 * 生成「在新终端窗口执行命令」的实际 argv。
 *
 * 导出成纯函数是为了可测：引号与参数顺序是这个文件里最容易出错的地方，
 * 而真正 spawn 之后几乎没法回读到底传了什么。
 */
export function buildWindowsTerminalLaunch(payload: {
  command: string
  title?: string
  cwd: string
  useWindowsTerminal: boolean
}): { file: string; args: string[]; shell: boolean } {
  const { command, title, cwd, useWindowsTerminal } = payload

  if (useWindowsTerminal) {
    // `--title` 必须紧跟在 `nt` 后面、且在 `powershell` 之前，否则会被 powershell 当成参数。
    const args = ['-w', '0', 'nt', '-d', cwd]
    if (title) args.push('--title', title)
    args.push('powershell.exe', '-NoExit', '-Command', command)
    return { file: WT_ALIAS, args, shell: true }
  }

  // 兜底：直接开一个 PowerShell 控制台窗口（`start` 由 cmd 提供，这里用 spawn 的 detached 达到同样效果）。
  return {
    file: 'powershell.exe',
    args: ['-NoExit', '-Command', command],
    shell: false,
  }
}

/**
 * `wt.exe` 是否可用。
 *
 * 不能只看 PATH：Windows Terminal 是通过 `%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe`
 * 这个「应用执行别名」暴露的，某些机器上它不是普通文件（是 reparse point），
 * `fs.existsSync` 也会返回 true，所以这里先试 existsSync，再兜底试一次 `where wt`。
 */
export async function detectWindowsTerminal(): Promise<boolean> {
  const aliasDir = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps')
    : ''
  if (aliasDir) {
    try {
      await fs.access(path.join(aliasDir, WT_ALIAS))
      return true
    } catch {
      // 继续用 where 探测
    }
  }

  return new Promise<boolean>((resolve) => {
    const child = spawn('where', [WT_ALIAS], { stdio: 'ignore', windowsHide: true, shell: true })
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
  })
}

/**
 * 在 Windows 的可见终端里执行命令。
 *
 * 与 macOS 那边的语义保持一致：**只负责把终端拉起来**，不等命令跑完
 * （安装脚本可能要几分钟，调用方只需要知道「窗口开出来了」）。
 *
 * 返回实际使用的终端类型，调用方据此生成提示文案（不再写死「Windows Terminal」）。
 */
export async function openWindowsTerminal(payload: {
  command: string
  title?: string
  cwd?: string
  /** true = 命令跑完关窗（与 macOS 的 autoClose 语义一致）；默认 false = 窗口留着。 */
  autoClose?: boolean
}): Promise<WindowsTerminalKind> {
  const command = String(payload.command || '').trim()
  if (!command) throw new Error('终端命令不能为空')

  const title = String(payload.title || '').trim().slice(0, 40)
  const cwd = payload.cwd && payload.cwd.trim() ? payload.cwd.trim() : os.homedir()
  return launchWindowsTerminal({ command, title, cwd, autoClose: payload.autoClose === true })
}

/**
 * 只在某个目录开一个终端，不执行任何命令。
 *
 * 对应「右键 Open Git Bash here」这个动作本身，用于「用终端打开项目」这类入口。
 */
export async function openWindowsTerminalAtDirectory(payload: {
  cwd: string
  title?: string
}): Promise<WindowsTerminalKind> {
  const cwd = payload.cwd && payload.cwd.trim() ? payload.cwd.trim() : os.homedir()
  const title = String(payload.title || '').trim().slice(0, 40)
  return launchWindowsTerminal({ command: '', title, cwd, autoClose: false })
}

/** 三条策略共用的落地实现（`command` 为空 = 只开窗口）。 */
async function launchWindowsTerminal(payload: {
  command: string
  title: string
  cwd: string
  autoClose: boolean
}): Promise<WindowsTerminalKind> {
  const { command, title, cwd, autoClose } = payload

  // ① Git Bash：装了 Git for Windows 就用它，与右键「Open Git Bash here」一致。
  //    失败了（缺 git / mintty 起不来）不抛错，继续往下面的 Windows Terminal 回退。
  try {
    const opened = await openGitBashTerminal({ command, title, cwd, autoClose })
    if (opened) return 'git-bash'
  } catch (error) {
    console.warn('[open-terminal] Git Bash 方式失败，回退 Windows Terminal：', error)
  }

  const useWindowsTerminal = await detectWindowsTerminal()

  // ②③ 终端里是 PowerShell 5.1：`&&` / `||` 不是合法分隔符，先改写再拉起。
  //    没有命令时不开 powershell 子进程，直接让 wt / powershell 起默认 shell。
  const launch = command
    ? buildWindowsTerminalLaunch({
      command: normalizePowerShellCommand(command),
      title,
      cwd,
      useWindowsTerminal,
    })
    : useWindowsTerminal
      ? { file: WT_ALIAS, args: ['-w', '0', 'nt', '-d', cwd, ...(title ? ['--title', title] : [])], shell: true }
      : { file: 'powershell.exe', args: ['-NoExit'], shell: false }
  const kind: WindowsTerminalKind = useWindowsTerminal ? 'windows-terminal' : 'powershell'

  return new Promise<WindowsTerminalKind>((resolve, reject) => {
    // `detached` 让终端成为独立进程组：应用退出不会连带掐掉正在跑的安装。
    const child = spawn(launch.file, launch.args, {
      cwd,
      detached: true,
      stdio: 'ignore',
      shell: launch.shell,
      windowsHide: false,
    })
    child.once('error', reject)
    child.once('spawn', () => {
      try {
        child.unref()
      } catch {
        // unref 失败不影响「窗口已拉起」这一事实
      }
      resolve(kind)
    })
  })
}

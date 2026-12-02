import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * Windows 版「等价于右键 Open Git Bash here，并把命令注入进去」。
 *
 * ---------------------------------------------------------------- 为什么不能直接调 git-bash.exe
 *
 * `git-bash.exe` 不是普通可执行文件，而是 Git for Windows 的安装器打过的 **launcher**：
 * 它把收到的参数重新拼成
 *
 *     mintty.exe <配置> -- /usr/bin/sh -lc '"$@"' sh <args>
 *
 * 再交给 mintty。也就是说 `git-bash.exe -c "npm run dev"` 里的 `-c` 会被 `sh -lc` 吃掉，
 * 不可能稳定地把命令注进去。真正可控的传参点是 **`mintty.exe`**（Git for Windows 自带，
 * 位于 `<git>\usr\bin\mintty.exe`），它支持：
 *
 *  - `--dir <dir>`：起始目录（就是「here」）；
 *  - `--title <title>`：窗口标题（对应 mac 侧的自定义标题）；
 *  - `-e PROGRAM [ARG...]`：在终端里执行的程序。
 *
 * 因此这里的做法是「mintty + bash + 临时脚本」：
 *
 *     mintty.exe --dir <cwd> --title <title> -e <git>\bin\bash.exe --login <script.sh>
 *
 * 用临时脚本而不是 `bash -c "<命令>"`，是为了彻底绕开引号/`$`/反引号的转义问题 ——
 * 命令由模型生成，里面几乎必然带引号和变量。
 *
 * ---------------------------------------------------------------- 与 macOS 的语义对齐
 *
 * mac 侧 `open_terminal` 的默认行为是「窗口留着」，`autoClose=true` 才是「跑完就关」。
 * 这里用脚本尾部的一句 `exec bash --login -i` 实现「窗口留着」：命令跑完后脚本把
 * 自己替换成一个登录且交互的 bash，用户看到的就是一个停在目标目录的 Git Bash
 * （与右键菜单打开的完全一致）。`autoClose=true` 时不追加这句，脚本结束 mintty 随之退出。
 *
 * 刻意**不传** `-h / --hold`：`never|start|error|always` 这套取值是 mintty 3.x 才有的，
 * 老版本收到会直接报错、窗口都开不出来。mintty 的默认值本来就是「程序退出即关闭」，
 * 不传等价于 `-h never`，兼容性最好。
 */

/** 一份可用的 Git for Windows 安装。 */
export interface GitBashInstallation {
  /** 安装根目录，例如 `C:\Program Files\Git`。 */
  root: string
  /** `<root>\usr\bin\mintty.exe` */
  minttyPath: string
  /** `<root>\bin\bash.exe` */
  bashPath: string
}

/** 相对 Git 根目录的固定位置（Git for Windows 一直没变过）。 */
const MINTTY_RELATIVE = 'usr/bin/mintty.exe'
const BASH_RELATIVE = 'bin/bash.exe'

/** 临时脚本目录名（放在系统 temp 下，便于统一清理）。 */
const SCRIPT_DIR_NAME = '8-forge-ai-gitbash'
/** 临时脚本保留时长：太短会误删「还开着窗口」的脚本，太长会堆积。 */
const SCRIPT_TTL_MS = 24 * 60 * 60 * 1000

/**
 * 可能指向 Git 安装目录的环境变量。
 *
 * `CLAUDE_CODE_GIT_BASH_PATH` 是同类工具（Claude Code）用的约定名：用户机器上如果
 * 已经有这个变量，说明 Git 装在非默认位置，直接复用比在 `Program Files` 里瞎猜靠谱。
 * `GIT_BASH_PATH` 是本项目自己的约定名，优先级最高。
 */
const GIT_PATH_ENV_VARS = ['8_FORGE_GIT_BASH_PATH', 'GIT_BASH_PATH', 'CLAUDE_CODE_GIT_BASH_PATH']

/** 检测结果缓存：`undefined` = 还没探测过，`null` = 探测过但没有。 */
let cachedInstallation: GitBashInstallation | null | undefined

function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile()
  } catch {
    return false
  }
}

/**
 * 从一个 exe 路径往上找 Git 根目录。
 *
 * 不能写死「上两级」：`git.exe` 可能出现在 `<root>\cmd\`、`<root>\bin\`、`<root>\mingw64\bin\`
 * 三个位置，层级都不一样。这里统一往上爬 4 层，以「找到 `usr\bin\mintty.exe`」为准。
 */
function findRootFromExe(exePath: string): string {
  let dir = path.dirname(exePath)
  for (let depth = 0; depth < 4; depth += 1) {
    if (isFile(path.join(dir, MINTTY_RELATIVE))) return dir
    const parent = path.dirname(dir)
    if (!parent || parent === dir) break
    dir = parent
  }
  return ''
}

/** 把一个候选根目录补全成完整安装信息；不是有效安装时返回 null。 */
function installationFromRoot(root: string): GitBashInstallation | null {
  const trimmed = (root || '').trim()
  if (!trimmed) return null
  const minttyPath = path.join(trimmed, MINTTY_RELATIVE)
  const bashPath = path.join(trimmed, BASH_RELATIVE)
  if (!isFile(minttyPath) || !isFile(bashPath)) return null
  return { root: trimmed, minttyPath, bashPath }
}

/** 环境变量 + 三个常见安装位置里能直接命中的根目录。 */
function candidateRoots(): string[] {
  const roots: string[] = []

  for (const name of GIT_PATH_ENV_VARS) {
    const value = (process.env[name] || '').trim()
    // 变量可能写成根目录，也可能直接写 bash.exe / git-bash.exe 的完整路径。
    const fromExe = value ? findRootFromExe(value) : ''
    if (fromExe) roots.push(fromExe)
    if (value) roots.push(value)
  }

  const programDirs = [
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
  ]
  for (const dir of programDirs) {
    if (dir && dir.trim()) roots.push(path.join(dir.trim(), 'Git'))
  }
  // 当前用户安装（Git for Windows 安装器勾选「仅为我安装」时落在这里）。
  if (process.env.LOCALAPPDATA) {
    roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Git'))
  }

  return roots
}

/** `where git.exe` 兜底：Git 装在自定义目录、但已加入 PATH 的情况。 */
function resolveRootFromWhere(): Promise<string> {
  return new Promise<string>((resolve) => {
    let output = ''
    let child
    try {
      child = spawn('where', ['git.exe'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    } catch {
      resolve('')
      return
    }
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.once('error', () => resolve(''))
    child.once('close', () => {
      const first = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
      resolve(first ? findRootFromExe(first) : '')
    })
  })
}

/**
 * 探测本机的 Git for Windows。
 *
 * 结果会缓存：这个探测每次打开终端都要用，而结果在一次进程生命周期内不会变。
 */
export async function detectGitBash(): Promise<GitBashInstallation | null> {
  if (cachedInstallation !== undefined) return cachedInstallation

  for (const root of candidateRoots()) {
    const found = installationFromRoot(root)
    if (found) {
      cachedInstallation = found
      return found
    }
  }

  const whereRoot = await resolveRootFromWhere()
  const found = whereRoot ? installationFromRoot(whereRoot) : null
  cachedInstallation = found
  return found
}

/** 丢掉缓存（用户刚装完 Git 时调用，让它重新探测）。 */
export function resetGitBashCache(): void {
  cachedInstallation = undefined
}

/**
 * 同步版本的探测（只看环境变量与固定安装位置，不跑 `where`）。
 *
 * 用于需要同步得出结论的场合（渲染层的按钮文案）。走不到 `where` 兜底意味着
 * 「Git 装在自定义目录且没设环境变量」时这里会返回 null —— 那种情况下界面显示
 * 回退名，实际行为仍是可用的，只是文案没那么精确。
 */
export function detectGitBashSync(): GitBashInstallation | null {
  if (cachedInstallation !== undefined) return cachedInstallation
  for (const root of candidateRoots()) {
    const found = installationFromRoot(root)
    if (found) {
      cachedInstallation = found
      return found
    }
  }
  return null
}

/**
 * Windows 路径 → MSYS（Git Bash）路径：`C:\Users\a b\x` → `/c/Users/a b/x`。
 *
 * 转换不出来时返回空串，调用方自行回退：
 *  - UNC 路径（`\\server\share`）：Git Bash 映射规则不统一，交给 bash 自己处理；
 *  - 已经是 `/c/...` 形式的输入：原样返回。
 */
export function windowsPathToMsysPath(target: string): string {
  const value = String(target || '').trim()
  if (!value) return ''

  const unified = value.replace(/\\/g, '/')
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(unified)
  if (drive) {
    const rest = (drive[2] || '').replace(/\/+$/, '')
    return `/${drive[1].toLowerCase()}${rest}`
  }
  if (unified.startsWith('/') && !unified.startsWith('//')) return unified
  return ''
}

/** bash 里的单引号字面量（`'` 要写成 `'\''`）。 */
function bashSingleQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/**
 * 生成注入到 Git Bash 的临时脚本内容（纯函数，便于单测）。
 *
 * @param keepOpen true = 「窗口留着」：跑完后 `exec` 一个登录交互 shell（= mac 默认行为）
 */
export function buildGitBashScript(payload: {
  command: string
  cwd?: string
  keepOpen: boolean
}): string {
  const command = String(payload.command || '').replace(/\r\n/g, '\n').trim()
  const cwd = String(payload.cwd || '').trim()

  const lines = [
    '#!/usr/bin/bash',
    '# 由 8-forge-ai 生成：在 Git Bash 里执行下面这段命令，脚本本身可随时删除。',
  ]

  // mintty 的 `--dir` 已经把工作目录设好了，这句是兜底（--dir 在某些路径下会失败）。
  if (cwd) {
    const target = windowsPathToMsysPath(cwd) || cwd.replace(/\\/g, '/')
    lines.push(`cd ${bashSingleQuote(target)} 2>/dev/null || true`)
  }

  if (command) {
    lines.push(command)
    lines.push('')
    lines.push('__8forge_exit_code=$?')
    lines.push(`printf '\\n[8-forge-ai] command finished (exit code: %s)\\n' "$__8forge_exit_code"`)
  }

  if (payload.keepOpen) {
    // 命令跑完后进入交互式登录 shell —— 效果与右键「Open Git Bash here」完全一致。
    lines.push('exec bash --login -i')
  } else if (command) {
    lines.push('exit "$__8forge_exit_code"')
  }

  return `${lines.join('\n')}\n`
}

/**
 * 组装 mintty 的 argv（纯函数，便于单测）。
 *
 * 参数顺序有讲究：`-e` 之后的所有参数都属于「要执行的程序」，必须放在最后。
 * `--dir` 也必须在 `-e` 之前，否则会被当成 bash 的参数。
 *
 * 没有脚本时传 `-i`，就是单纯「在这个目录开一个 Git Bash」—— 与右键
 * 「Open Git Bash here」（内部即 `bash --login -i`）等价。
 */
export function buildGitBashArgs(payload: {
  cwd: string
  title?: string
  bashPath: string
  scriptPath?: string
}): string[] {
  // `--dir` 用**原生 Windows 路径**：Git for Windows 注册表里的右键菜单就是这么传的
  // （`--dir "%v"`），兼容性最好。这里不再转 MSYS 形式，少一层转换少一处风险。
  const args = ['--dir', payload.cwd]
  const title = String(payload.title || '').trim()
  if (title) args.push('--title', title)

  // `-i` / 脚本路径都是 bash 的参数，必须排在 `-e <bash>` 之后。
  args.push('-e', payload.bashPath, '--login')
  args.push(payload.scriptPath || '-i')
  return args
}

/** 清理过期的一次性脚本（跑完的窗口还开着时不能立刻删，否则 Windows 上会删不掉）。 */
async function sweepOldScripts(dir: string): Promise<void> {
  try {
    const entries = await fsp.readdir(dir)
    const now = Date.now()
    await Promise.all(entries.map(async (name) => {
      if (!name.endsWith('.sh')) return
      const full = path.join(dir, name)
      try {
        const stat = await fsp.stat(full)
        if (now - stat.mtimeMs > SCRIPT_TTL_MS) await fsp.rm(full, { force: true })
      } catch {
        // 忽略单个文件的失败
      }
    }))
  } catch {
    // 目录还不存在等情况，忽略
  }
}

async function writeScript(content: string): Promise<string> {
  const dir = path.join(os.tmpdir(), SCRIPT_DIR_NAME)
  await fsp.mkdir(dir, { recursive: true })
  await sweepOldScripts(dir)

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const fileName = `terminal-${stamp}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sh`
  const filePath = path.join(dir, fileName)
  await fsp.writeFile(filePath, content, 'utf8')
  return filePath
}

/**
 * 用 Git Bash 打开终端并注入命令。
 *
 * @returns true = 已经用 Git Bash 打开；false = 本机没有 Git for Windows，调用方继续回退。
 */
export async function openGitBashTerminal(payload: {
  command: string
  title?: string
  cwd: string
  autoClose?: boolean
}): Promise<boolean> {
  const installation = await detectGitBash()
  if (!installation) return false

  const command = String(payload.command || '').trim()
  const keepOpen = payload.autoClose !== true
  const cwd = String(payload.cwd || '').trim() || os.homedir()

  // 没有命令时不写脚本，直接开一个停在该目录的 Git Bash。
  // 有命令时必须带上脚本路径：万一转不出 MSYS 路径（UNC 盘等极端情况），退回原样
  // Windows 路径 —— bash 自己也能吃 `C:/Users/...`，总比静默丢掉命令好。
  const absoluteScript = command
    ? await writeScript(buildGitBashScript({ command, cwd, keepOpen }))
    : ''
  const scriptArg = absoluteScript
    ? (windowsPathToMsysPath(absoluteScript) || absoluteScript.replace(/\\/g, '/'))
    : ''

  const args = buildGitBashArgs({
    cwd,
    title: payload.title,
    bashPath: installation.bashPath,
    scriptPath: scriptArg,
  })

  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(installation.minttyPath, args, {
      cwd,
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false,
    })
    child.once('error', reject)
    child.once('spawn', () => {
      try {
        child.unref()
      } catch {
        // unref 失败不影响「窗口已拉起」
      }
      resolve(true)
    })
  })
}

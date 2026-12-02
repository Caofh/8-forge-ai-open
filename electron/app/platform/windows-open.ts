import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { shell } from 'electron'
import { planWindowsSpawn } from './windows-spawn'

/**
 * Windows 版「用某个应用打开路径」。
 *
 * ------------------------------------------------------------------ 为什么单独一个文件
 *
 * macOS 上这件事是 `open -a "<AppName>" <path>` 一句话的事：LaunchServices 会按应用名
 * 去找已安装的 App。Windows 没有等价机制——既没有按名字查找的统一入口，也没有
 * `open` 命令。因此这里要给每个「打开方式」写具体实现。
 *
 * 各 appId 的落地映射（与渲染层 `OpenProjectApp` / `OpenFileApp` 一一对应）：
 *
 *  | 逻辑 id     | macOS           | Windows                                   |
 *  |-------------|-----------------|-------------------------------------------|
 *  | vscode      | `code -g`       | `code.cmd` / `code -g`（PATH 上）          |
 *  | cursor      | `cursor -g`     | `cursor.cmd` / `cursor -g`                 |
 *  | finder      | `open`          | `explorer.exe <path>`（在资源管理器中定位） |
 *  | terminal    | Terminal.app    | Git Bash（mintty）/ Windows Terminal（另一文件） |
 *  | iterm       | iTerm.app       | 不支持 → 由渲染层隐藏，这里兜底到 wt        |
 *  | xcode       | Xcode.app       | 不支持 → 由渲染层隐藏，这里兜底到默认编辑器 |
 *  | sourcetree  | `stree`         | 不支持 → 由渲染层隐藏                       |
 *  | textedit    | TextEdit.app    | 记事本 `notepad.exe`                       |
 *
 * 设计原则：**渲染层负责隐藏不支持的入口，这里负责永不抛「未实现」以外的错**。
 * 也就是说即使某个入口漏了隐藏，用户点下去也应该得到一个能打开的结果或一条
 * 可读的报错，而不是 `spawn open ENOENT`。
 */

/** Windows 上各逻辑 appId 对应的可执行文件候选（按顺序探测）。 */
const WINDOWS_APP_CANDIDATES: Record<string, string[]> = {
  vscode: ['code.cmd', 'code.exe'],
  cursor: ['cursor.cmd', 'cursor.exe'],
  textedit: ['notepad.exe'],
}

/**
 * 各应用的标准安装位置（仅 Windows），用于 PATH 里找不到时兜底。
 *
 * 为什么需要：VS Code / Cursor 的安装器有个「添加到 PATH」勾选项，用户没勾就
 * 只在安装目录下留 `bin\code.cmd`，PATH 里什么都没有；另外 Electron 应用继承的是
 * 启动它那一刻的 PATH，装完软件不重启应用就看不到新条目。这两类情况下
 * `resolveOnPath` 都返回空，但程序其实装了。
 *
 * `%LOCALAPPDATA%` 那一组对应「用户级安装」（User Installer），是 VS Code 现在的默认；
 * `%ProgramFiles%` 对应「系统级安装」。
 */
const WINDOWS_APP_INSTALL_DIRS: Record<string, string[]> = {
  vscode: [
    path.join('%LOCALAPPDATA%', 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
    path.join('%PROGRAMFILES%', 'Microsoft VS Code', 'bin', 'code.cmd'),
    path.join('%PROGRAMFILES(X86)%', 'Microsoft VS Code', 'bin', 'code.cmd'),
  ],
  cursor: [
    path.join('%LOCALAPPDATA%', 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor.cmd'),
    path.join('%PROGRAMFILES%', 'Cursor', 'resources', 'app', 'bin', 'cursor.cmd'),
    path.join('%LOCALAPPDATA%', 'Programs', 'Cursor', 'resources', 'app', 'bin', 'cursor.cmd'),
  ],
}

/** 把 `%VAR%` 展开成环境变量的值；变量缺失时返回空串（该候选直接跳过）。 */
function expandEnvPlaceholders(template: string): string {
  const expanded = template.replace(/%([^%]+)%/g, (_, name: string) => process.env[name] ?? '')
  return expanded.includes('%') ? '' : expanded
}

/**
 * 在标准安装位置里找可执行文件。
 *
 * 只在 PATH 探测失败后调用，返回空串表示确实没找到。
 */
function resolveInInstallDirs(appId: string): string {
  const templates = WINDOWS_APP_INSTALL_DIRS[appId] ?? []
  for (const template of templates) {
    const candidate = expandEnvPlaceholders(template)
    if (!candidate) continue
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      // 忽略无权限目录
    }
  }
  return ''
}

/**
 * 在 PATH 里找一个可执行文件（含 `.cmd` / `.exe`）。
 *
 * 不能只靠 `fs.existsSync(name)`：Windows 的 PATH 里存的是目录，需要自己拼。
 * 同时也要考虑 `PATHEXT`（`.CMD;.EXE;.BAT`），否则会漏掉 `code.cmd` 这种。
 */
function resolveOnPath(fileName: string): string {
  const pathExt = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean)

  const hasKnownExt = pathExt.some((ext) => fileName.toLowerCase().endsWith(ext))
  const names = hasKnownExt ? [fileName] : pathExt.map((ext) => `${fileName}${ext}`)

  // 注意：Windows 的 PATH 允许条目带引号（`"C:\Program Files\Git\cmd"`，Git for Windows
  // 装完就是这么写的）。不去引号的话 `path.join` 会拼出 `"C:\...\Git\cmd\code.cmd`，
  // existsSync 必然 false，表现为「明明装了却检测不到」。
  const dirs = (process.env.PATH || '')
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      try {
        if (fs.existsSync(candidate)) return candidate
      } catch {
        // 忽略无权限目录
      }
    }
  }
  return ''
}

/**
 * 解析某个 appId 对应的可执行文件：先查 PATH，再查标准安装目录。
 *
 * 返回空串表示没找到（调用方负责给出可读报错）。
 */
function resolveAppExecutable(appId: string): string {
  const candidates = WINDOWS_APP_CANDIDATES[appId] ?? []
  for (const name of candidates) {
    const resolved = resolveOnPath(name)
    if (resolved) return resolved
  }
  return resolveInInstallDirs(appId)
}

/**
 * 拉起一个进程并等它退出（编辑器类 CLI 都是「唤起即返回」，不会真的阻塞）。
 *
 * `shell: false` + 显式 argv：路径里的空格、`&`、`^` 都不会被 cmd 二次解释。
 * `.cmd` / `.bat` 在 Windows 上无法直接 spawn（Node 会拒绝），必须经 shell 或
 * 用 `cmd.exe /c`，这里统一走 `cmd.exe /c`，避免 `shell: true` 带来的引号重排。
 */
function runDetached(file: string, args: string[], cwd?: string): Promise<void> {
  // `.cmd` / `.bat` 无法被 Node 直接 spawn，统一交给 cmd.exe。
  // 命令行必须用 `buildWindowsCmdCommandLine` 拼（最外层多包一对引号），
  // 并开 verbatim 让 Node 原样透传 —— 否则 `cmd /s /c` 会剥掉引号、
  // 把含空格的路径（`C:\Program Files\...\code.cmd`）切成两段而静默失败。
  // 见 `windows-spawn.ts` 里 `buildWindowsCmdCommandLine` 的详细说明。
  const plan = planWindowsSpawn(file, args)

  return new Promise<void>((resolve, reject) => {
    const child = spawn(plan.file, plan.args, {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: plan.windowsVerbatimArguments,
    })
    child.once('error', reject)
    child.once('spawn', () => {
      try {
        child.unref()
      } catch {
        // ignore
      }
      resolve()
    })
  })
}

/**
 * 「用外部应用打开项目/文件」的 Windows 实现。
 *
 * @param appId  渲染层逻辑 id（vscode / cursor / finder / terminal / iterm / xcode / sourcetree / textedit）
 * @param target 目标路径（目录或文件）
 */
export async function openPathWithWindowsApp(appId: string, target: string): Promise<void> {
  const targetPath = String(target || '').trim()
  if (!targetPath) throw new Error('路径不能为空')

  if (appId === 'finder') {
    // 在资源管理器里「打开所在位置」。
    //
    // 目录：直接打开。文件：用 Electron 的 `showItemInFolder`，不要自己拼
    // `explorer.exe /select,<path>` —— `/select,` 这个前缀和路径必须在**同一段**里
    // 且路径单独加引号（`/select,"C:\Program Files\x"`），交给 Node 加引号会变成
    // `"/select,C:\Program Files\x"`，explorer 会把引号当成路径的一部分而定位失败。
    // Electron 这条 API 在内部处理好了引号，跨平台语义也一致。
    let isDirectory = false
    try {
      isDirectory = fs.statSync(targetPath).isDirectory()
    } catch {
      isDirectory = false
    }
    if (isDirectory) {
      const error = await shell.openPath(targetPath)
      if (error) throw new Error(`无法打开目录：${error}`)
      return
    }
    shell.showItemInFolder(targetPath)
    return
  }

  const executable = resolveAppExecutable(appId)
  if (executable) {
    await runDetached(executable, [targetPath])
    return
  }

  // vscode / cursor 没找到：明确报错，而不是「用默认程序打开路径」——
  // 后者会把目录丢给资源管理器，用户看到的是「文件夹打开了，但编辑器没起来」，
  // 完全无法判断是哪个环节出错（这个静默兜底就是本次报障的直接原因）。
  if (appId === 'vscode' || appId === 'cursor') {
    const name = appId === 'cursor' ? 'Cursor' : 'VS Code'
    throw new Error(
      `未检测到 ${name} 的可执行文件，请确认已安装，或在 ${name} 里执行「Shell Command: Install '${appId}' command in PATH」。`,
    )
  }

  // xcode / iterm / sourcetree 在 Windows 不存在：直接交给系统默认程序，
  // 至少不会让用户点了毫无反应。渲染层已隐藏这些入口，这里只做兜底。
  const openError = await shell.openPath(targetPath)
  if (openError) throw new Error(`无法用默认程序打开：${openError}`)
}

/**
 * 「用编辑器打开文件并定位到某一行」的 Windows 实现。
 *
 * VS Code / Cursor 的 CLI 在 Windows 上同样支持 `-g <file:line>`，
 * 因此只要把可执行文件找到，参数与 macOS 完全一致。
 * 注意：这里**不能**复用 macOS 的 `shellQuote`（POSIX 单引号），
 * 因为最终 argv 是按 Windows 规则加引号的。
 */
export async function openEditorFileAtLineWindows(
  editor: 'vscode' | 'cursor',
  targetPath: string,
  line: number,
): Promise<void> {
  const executable = resolveAppExecutable(editor)
  if (!executable) {
    throw new Error(`未检测到 ${editor === 'cursor' ? 'Cursor' : 'VS Code'} 命令行工具（${editor}），请先在软件里执行「安装 code 命令」后再试。`)
  }
  const safeLine = Number.isFinite(line) && line > 0 ? Math.floor(line) : 1
  await runDetached(executable, ['-g', `${targetPath}:${safeLine}`])
}

/**
 * 「打开文件所在目录并选中它」的 Windows 实现（对应 macOS 的 `open -R`）。
 */
export async function revealInExplorer(targetPath: string): Promise<void> {
  // 与 finder 分支同理：`explorer /select,` 的引号规则很脆，交给 Electron 处理。
  shell.showItemInFolder(targetPath)
}

/**
 * 探测某个编辑器 CLI 是否可用（Windows 版），供「是否弹安装引导」判断。
 */
export function isEditorCliAvailableWindows(editor: 'vscode' | 'cursor'): boolean {
  return Boolean(resolveAppExecutable(editor))
}

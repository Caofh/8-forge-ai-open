import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, shell } from 'electron'
import type { MessageBoxOptions, WebContents } from 'electron'
import { spawn } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getAppRootDir, getDocumentImagesDir, getMarkdownImagesDir } from '../../app/paths'
import {
  INSTALL_SCRIPT_COMMAND,
  UPDATE_INFO_URL as UPDATE_INFO_ENDPOINT,
} from '../../../shared/config/endpoints'
import { IS_MAC, IS_WINDOWS, getPlatformCapabilities } from '../../app/platform'
import { openWindowsTerminal, openWindowsTerminalAtDirectory } from '../../app/platform/windows-terminal'
import { openPathWithWindowsApp, openEditorFileAtLineWindows } from '../../app/platform/windows-open'
import {
  getSystemNotificationPermission,
  openSystemNotificationSettings,
  primeSystemNotification,
  showSystemNotification,
} from '../../app/system-notification'
import { runCommand } from '../../agents/tools/shell'
import { readProjectFileAttachment } from '../../agents/tools/file-tools'
import { ensureCodeReviewGraphAvailable, uninstallCodeReviewGraph } from '../../agents/mcp-service'
import { openTempInstance } from '../../app/temp-instance'
import { openCliHistoryViewer } from '../../app/cli-history-viewer'
import { scanLocalApps, scanLocalEnvironment } from '../../app/local-environment'
import { relaunchApp } from '../../app/app-restart'
import { isTempInstance } from '../../app/paths'
import { getWindowMeta, openNewAppWindow, resetWindowToInitialSize } from '../../main/window-manager'
import type {
  AppResolvedSelectionFile,
  AppSystemNotificationPayload,
  AppSystemNotificationPermissionResult,
  AppSystemNotificationPrimePayload,
  AppSystemNotificationPrimeResult,
  AppSystemNotificationSettingsOpenResult,
  AppUpdateCheckResult,
  AppUpdateInfo,
  AppUpdateInstallProgress,
  EnvDependencyCheckProgress,
  EnvDependencyCheckResult,
  EnvDependencyItem,
  EnvDependencyKey,
} from '@shared/bridge/ipc'

type OpenProjectApp = 'vscode' | 'cursor' | 'finder' | 'terminal' | 'iterm' | 'xcode' | 'sourcetree'
type OpenFileApp = 'vscode' | 'cursor' | 'xcode' | 'textedit'

const UPDATE_INFO_URL = UPDATE_INFO_ENDPOINT
/** 自动更新走静默覆盖：`-s -- --yes` 让脚本不再交互询问。 */
const UPDATE_INSTALL_COMMAND = `${INSTALL_SCRIPT_COMMAND} -s -- --yes`
/** 重新加载用户 shell 配置（nvm / pyenv / brew shellenv 等工具路径都写在这里）。 */
const POSIX_PROFILE_RELOAD = 'source ~/.zshrc >/dev/null 2>&1 || true; source ~/.bash_profile >/dev/null 2>&1 || true'
const POSIX_PROFILE_PREFIX = `${POSIX_PROFILE_RELOAD}; `
const UPDATE_CHECK_TIMEOUT_MS = 15000
const EDITOR_PROJECT_OPEN_DELAY_MS = 650
const CODEGRAPH_INIT_COMMAND = 'npx -y @colbymchenry/codegraph init -i'
const CODEGRAPH_SYNC_COMMAND = 'npx -y @colbymchenry/codegraph sync'
const CODE_REVIEW_GRAPH_INIT_COMMAND = 'code-review-graph build'
const CODE_REVIEW_GRAPH_SYNC_COMMAND = 'code-review-graph update'
const CODEGRAPH_CANCELLED_MESSAGE = '已取消知识图谱任务'
// 同一项目同时只允许一个双图谱任务：并发执行会互相争抢 SQLite 写锁（graph.db 可达
// 数百 MB），导致任务长时间无进展。取消时按 rootPath 找到对应 AbortController。
const activeCodegraphRuns = new Map<string, AbortController>()

const PROJECT_APP_NAMES: Record<Exclude<OpenProjectApp, 'finder' | 'sourcetree'>, string> = {
  vscode: 'Visual Studio Code',
  cursor: 'Cursor',
  terminal: 'Terminal',
  iterm: 'iTerm',
  xcode: 'Xcode',
}

const FILE_APP_NAMES: Record<OpenFileApp, string> = {
  vscode: 'Visual Studio Code',
  cursor: 'Cursor',
  xcode: 'Xcode',
  textedit: 'TextEdit',
}

/** 支持「定位到指定行」的外部编辑器：这些编辑器依赖命令行 CLI（code / cursor）打开文件。 */
type EditorCliApp = 'vscode' | 'cursor'

/**
 * 外部编辑器命令行 CLI 信息：CLI 缺失时的提示文案与安装指引都以这里为准。
 *
 * - `command`：命令行可执行文件名，也是 `openEditorFileAtLine` 实际调用的命令；
 * - `shellCommand`：编辑器命令面板（⇧⌘P）里用于安装 CLI 的指令名；
 * - `docsUrl`：官方安装 / 命令行指引地址，缺失时引导用户前往。
 */
const EDITOR_CLI_INFO: Record<EditorCliApp, {
  command: string
  label: string
  shellCommand: string
  docsUrl: string
}> = {
  vscode: {
    command: 'code',
    label: 'VS Code',
    shellCommand: "Shell Command: Install 'code' command in PATH",
    docsUrl: 'https://code.visualstudio.com/docs/setup/mac',
  },
  cursor: {
    command: 'cursor',
    label: 'Cursor',
    shellCommand: "Shell Command: Install 'cursor' command in PATH",
    docsUrl: 'https://docs.cursor.com/en/get-started/installation',
  },
}

interface WindowDragPoint {
  screenX: number
  screenY: number
}

interface WindowDragState {
  windowX: number
  windowY: number
  startScreenX: number
  startScreenY: number
}

const windowDragStates = new Map<number, WindowDragState>()

function isValidWindowDragPoint(point: unknown): point is WindowDragPoint {
  if (!isRecord(point)) return false
  return Number.isFinite(point.screenX) && Number.isFinite(point.screenY)
}

function isValidWindowDragState(state: WindowDragState | undefined): state is WindowDragState {
  return Boolean(state)
    && Number.isFinite(state?.windowX)
    && Number.isFinite(state?.windowY)
    && Number.isFinite(state?.startScreenX)
    && Number.isFinite(state?.startScreenY)
}

let updateInstalling = false

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeUpdateInfo(value: unknown): AppUpdateInfo | null {
  if (!isRecord(value)) return null
  const version = stringValue(value.version)
  if (!version) return null

  return {
    version,
    description: stringValue(value.description),
    size: numberValue(value.size),
    sizeInter: numberValue(value.sizeInter),
    name: stringValue(value.name),
    nameInter: stringValue(value.nameInter),
    downloadUrl: stringValue(value.downloadUrl),
    downloadUrlInter: stringValue(value.downloadUrlInter),
    downloadUrlQiniu: stringValue(value.downloadUrlQiniu),
    downloadUrlInterQiniu: stringValue(value.downloadUrlInterQiniu),
    platform: stringValue(value.platform),
    arch: stringValue(value.arch),
  }
}

function compareVersions(left: string, right: string) {
  const leftParts = left.split(/[.-]/).map((part) => Number.parseInt(part, 10))
  const rightParts = right.split(/[.-]/).map((part) => Number.parseInt(part, 10))
  const length = Math.max(leftParts.length, rightParts.length)

  for (let index = 0; index < length; index += 1) {
    const leftValue = Number.isFinite(leftParts[index]) ? leftParts[index] : 0
    const rightValue = Number.isFinite(rightParts[index]) ? rightParts[index] : 0
    if (leftValue > rightValue) return 1
    if (leftValue < rightValue) return -1
  }

  return 0
}

async function checkForUpdate(): Promise<AppUpdateCheckResult> {
  const currentVersion = app.getVersion()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS)

  try {
    const response = await fetch(UPDATE_INFO_URL, {
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`Update check failed: HTTP ${response.status}`)
    }

    const info = normalizeUpdateInfo(await response.json())
    if (!info) {
      throw new Error('Update info is missing version')
    }

    return {
      currentVersion,
      latestVersion: info.version,
      hasUpdate: compareVersions(info.version, currentVersion) > 0,
      info,
    }
  } finally {
    clearTimeout(timeout)
  }
}

function sendUpdateInstallProgress(sender: WebContents, payload: AppUpdateInstallProgress) {
  if (sender.isDestroyed()) return
  sender.send('bridge:update-install-progress', payload)
}

function sendWindowFullScreenChanged(win: BrowserWindow) {
  if (win.webContents.isDestroyed()) return
  const isFullScreen = win.isFullScreen()
  // macOS 专属 API：Windows 上没有 traffic light 按钮可隐藏，跳过即可。
  if (IS_MAC) {
    win.setWindowButtonVisibility(isFullScreen)
  }
  win.webContents.send('bridge:window-full-screen-changed', { isFullScreen })
}

function cleanUpdateOutputLine(line: string) {
  return line.replace(ANSI_ESCAPE_RE, '').trim()
}

function parseCurlPercent(line: string) {
  if (/^%\s+Total\s+%\s+Received/i.test(line)) return undefined
  const match = line.match(/^(\d{1,3})\s+(?:\S+\s+){1,}/)
  if (!match) return undefined
  const percent = Number.parseInt(match[1], 10)
  if (!Number.isFinite(percent)) return undefined
  return Math.min(100, Math.max(0, percent))
}

function isCurlProgressFragment(line: string) {
  if (/^%\s+Total\s+%\s+Received/i.test(line)) return true
  if (/^\d{1,3}\s+(?:\S+\s+){1,}/.test(line)) return true
  if (/(?:\d+:)?\d{1,2}:\d{2}:\d{2}\s+(?:\d+:)?\d{1,2}:\d{2}:\d{2}/.test(line)) return true
  return /^(?:\d+:)?\d{1,2}:\d{2}(?::\d{2})?(?:\s+(?:\d+:)?\d{1,2}:\d{2}(?::\d{2})?)*\s+\d+(?:\.\d+)?[kKmMgGtTpP]?$/i.test(line)
}

function appendUpdateOutputLine(outputLines: string[], line: string) {
  outputLines.push(line)
  if (outputLines.length > 80) outputLines.splice(0, outputLines.length - 80)
}

function updateFailureDetails(outputLines: string[]) {
  return outputLines
    .filter((line) => !isCurlProgressFragment(line))
    .slice(-8)
    .join('\n')
}

function downloadProgressToInstallProgress(percent: number) {
  return Math.min(90, Math.max(2, Math.round(percent * 0.9)))
}

function handleUpdateOutput(sender: WebContents, chunk: Buffer, outputLines: string[]) {
  const raw = chunk.toString('utf8')
  const lines = raw.split(/[\r\n]+/).map(cleanUpdateOutputLine).filter(Boolean)
  
  for (const line of lines) {
    appendUpdateOutputLine(outputLines, line)
    const percent = parseCurlPercent(line)

    if (percent === undefined && isCurlProgressFragment(line)) continue
    sendUpdateInstallProgress(sender, {
      message: percent === undefined ? (line?.length >= 53 || line.includes('...') ? line : '') : `${percent === 0 ? '' : `正在下载... ${percent}%`}`,
      percent: percent === undefined ? undefined : downloadProgressToInstallProgress(percent),
      raw: line,
    })
  }
}

function installUpdate(sender: WebContents) {
  if (updateInstalling) {
    throw new Error('Update installation is already running')
  }
  updateInstalling = true

  return new Promise<void>((resolve, reject) => {
    const outputLines: string[] = []
    const child = spawn('/bin/zsh', ['-lc', `${POSIX_PROFILE_PREFIX}${UPDATE_INSTALL_COMMAND}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      env: {
        ...process.env,
        SHELL: '/bin/zsh',
      },
    })

    sendUpdateInstallProgress(sender, { message: '正在启动更新脚本...', percent: 1 })
    child.stdout?.on('data', (chunk: Buffer) => handleUpdateOutput(sender, chunk, outputLines))
    child.stderr?.on('data', (chunk: Buffer) => handleUpdateOutput(sender, chunk, outputLines))

    child.once('error', (error) => {
      updateInstalling = false
      sendUpdateInstallProgress(sender, { message: error.message })
      reject(error)
    })
    child.once('close', (code) => {
      updateInstalling = false
      if (code === 0) {
        sendUpdateInstallProgress(sender, { message: '更新完成', percent: 100 })
        resolve()
      } else {
        const details = updateFailureDetails(outputLines)
        const message = details
          ? `Update installation failed with exit code ${code ?? 'unknown'}\n${details}`
          : `Update installation failed with exit code ${code ?? 'unknown'}`
        sendUpdateInstallProgress(sender, { message, percent: 95 })
        reject(new Error(message))
      }
    })
  })
}

function openWithMacApp(appName: string, targetPath: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('open', ['-a', appName, targetPath], {
      stdio: 'ignore',
      detached: true,
    })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`Failed to open ${targetPath} with ${appName}`))
    })
  })
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** SourceTree 命令行工具名：Git-tree 左侧项目列表「使用 SourceTree 打开」实际调用的命令。 */
const SOURCETREE_CLI_COMMAND = 'stree'
/** 未安装 SourceTree 命令行工具时的安装教程地址（弹窗内提供入口）。 */
const SOURCETREE_CLI_GUIDE_URL = 'https://www.sourcetreeapp.com/'
const SOURCETREE_CLI_MISSING_MESSAGE = '未发现 sourcetree 命令行工具，请查看教程安装'
/** 同一操作的缺失提示去重窗口（毫秒），避免连点叠出多个弹窗。 */
const SOURCETREE_CLI_PROMPT_DEDUPE_MS = 3000

/**
 * SourceTree 命令行工具可用性缓存与提示去重。
 *
 * 只缓存「检测到」的结果：一次会话内命中即可直接放行，不必每次点右键都拉起一次登录 shell；
 * 未检测到的结果不缓存，用户照着教程装好 stree 后，下一次点击会重新校验，无需重启应用。
 */
let sourcetreeCliAvailable = false
let sourcetreeCliPromptAt = 0

/**
 * 校验 SourceTree 命令行工具是否可用（`stree -v`）。
 *
 * 与真正执行 `stree <项目路径>` 时使用同一套 shell 环境（`zsh -lc` + 用户 profile 前缀），
 * 避免出现「校验说可用、执行时又找不到命令」的不一致。
 */
async function isSourceTreeCliAvailable(): Promise<boolean> {
  if (sourcetreeCliAvailable) return true

  try {
    const result = await runCommand(`${SOURCETREE_CLI_COMMAND} -v`, os.homedir())
    if (result.exitCode !== 0) return false
  } catch (error) {
    console.warn('[sourcetree] failed to check cli:', SOURCETREE_CLI_COMMAND, error)
    return false
  }

  sourcetreeCliAvailable = true
  return true
}

/**
 * 让承载弹窗的窗口可见并置前。
 *
 * macOS 下 dialog.showMessageBox(win, …) 是以 sheet 形式挂在窗口上的：若应用窗口正被
 * 其它窗口遮挡、或应用不在前台，sheet 会跟着窗口一起藏在后面，表现为「点了却什么都没弹出来」。
 * 引导安装的弹窗必须被看见才算完成引导，因此先确保窗口可见并置前。
 */
function bringWindowToFrontBeforeDialog(win: BrowserWindow | null) {
  if (!win || win.isDestroyed()) return
  try {
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
    // 仅 focus 窗口不足以把非前台的 macOS 应用浮到最上层，这里显式把应用带到最前。
    app.focus({ steal: true })
  } catch (error) {
    // 置前失败不影响弹窗本身，继续往下走。
    console.warn('[sourcetree] failed to bring window to front:', error)
  }
}

/** 命令行工具缺失时的引导弹窗：说明原因 + 提供安装教程入口。 */
async function promptSourceTreeCliInstall(sender?: WebContents) {
  // 连续点击 / 多个入口同时触发时只提示一次，避免同一时间叠出多个弹窗。
  if (Date.now() - sourcetreeCliPromptAt < SOURCETREE_CLI_PROMPT_DEDUPE_MS) return
  sourcetreeCliPromptAt = Date.now()

  const options: MessageBoxOptions = {
    type: 'warning',
    message: SOURCETREE_CLI_MISSING_MESSAGE,
    detail: `安装教程：\n${SOURCETREE_CLI_GUIDE_URL}`,
    buttons: ['查看教程', '知道了'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  }

  const win = sender ? BrowserWindow.fromWebContents(sender) : null
  bringWindowToFrontBeforeDialog(win)
  let response = 1
  try {
    response = win && !win.isDestroyed()
      ? (await dialog.showMessageBox(win, options)).response
      : (await dialog.showMessageBox(options)).response
  } catch (error) {
    // 弹窗失败不影响主流程：调用方只是得不到「已引导安装」的反馈。
    console.warn('[sourcetree] failed to show cli prompt:', error)
    return
  }

  if (response !== 0) return
  try {
    await shell.openExternal(SOURCETREE_CLI_GUIDE_URL)
  } catch (error) {
    console.warn('[sourcetree] failed to open install guide:', SOURCETREE_CLI_GUIDE_URL, error)
  }
}

/** 用 SourceTree 打开项目目录：等价于在终端执行 `stree <项目路径>`。 */
function openWithSourceTreeCli(targetPath: string) {
  return new Promise<void>((resolve, reject) => {
    const shellPath = process.env.SHELL || '/bin/zsh'
    const command = `${POSIX_PROFILE_PREFIX}${SOURCETREE_CLI_COMMAND} ${shellQuote(targetPath)}`
    const child = spawn(shellPath, ['-lc', command], {
      cwd: os.homedir(),
      stdio: 'ignore',
      detached: true,
    })
    // stree 自身只是把仓库交给 SourceTree 后退出：这里只等「拉起成功」，不阻塞渲染层。
    child.once('spawn', () => {
      try { child.unref() } catch { /* ignore */ }
      resolve()
    })
    child.once('error', reject)
  })
}

/**
 * 「使用 SourceTree 打开」的统一入口。
 *
 * 命令行工具缺失时不再发出一条必然失败的命令，而是先弹出引导安装的提示并中断；
 * 已安装时执行 `stree <项目路径>`（项目路径即当前项目根目录）。
 */
async function openProjectWithSourceTree(rootPath: string, sender?: WebContents) {
  const targetPath = String(rootPath ?? '').trim()
  if (!targetPath) return

  const stat = await fs.stat(targetPath).catch(() => null)
  if (!stat?.isDirectory()) return

  const cliAvailable = await isSourceTreeCliAvailable()
  // 这条日志是「右键菜单 → 主进程」链路的唯一观测点：
  // 点击后终端若没有它，说明请求根本没到达主进程（渲染层未加载新代码 / 菜单被提前关闭）；
  // 有它但 available=false，则说明走的正是安装引导分支。
  console.log('[sourcetree] open project:', targetPath, '| stree available:', cliAvailable)

  if (!cliAvailable) {
    await promptSourceTreeCliInstall(sender)
    return
  }

  await openWithSourceTreeCli(targetPath)
}

/**
 * 外部编辑器命令行工具可用性缓存。
 *
 * 只缓存「检测到」的结果：一次会话内命中即可直接放行，不必每次点右键都拉起一次登录
 * shell。未检测到的结果不缓存，用户照着提示装好 CLI 后，下一次点击就会重新校验，无需重启应用。
 */
const editorCliAvailableCache = new Map<EditorCliApp, boolean>()
/** 最近一次弹出「CLI 未安装」提示的时间，用于避免同一操作链路重复弹窗。 */
const editorCliPromptAt = new Map<EditorCliApp, number>()
/** 同一编辑器的缺失提示去重窗口（毫秒）。 */
const EDITOR_CLI_PROMPT_DEDUPE_MS = 3000

/**
 * 校验外部编辑器的命令行工具（code / cursor）是否可用。
 *
 * 与真正执行打开命令时使用同一套 shell 环境（`zsh -lc` + 用户 profile 前缀），
 * 避免出现「校验说可用、执行时又找不到命令」的不一致。
 */
async function isEditorCliAvailable(app: EditorCliApp): Promise<boolean> {
  if (editorCliAvailableCache.get(app)) return true

  const { command } = EDITOR_CLI_INFO[app]
  try {
    const result = await runCommand(`command -v ${command}`, os.homedir())
    if (result.exitCode !== 0) return false
  } catch (error) {
    console.warn('[open-editor] failed to check editor cli:', command, error)
    return false
  }

  editorCliAvailableCache.set(app, true)
  return true
}

/** 命令行工具缺失时的引导弹窗：说明原因 + 给出安装步骤，并提供官方指引入口。 */
async function promptEditorCliInstall(app: EditorCliApp, sender?: WebContents) {
  // 连续点击 / 多个入口同时触发时只提示一次，避免同一时间叠出多个弹窗。
  const lastPromptAt = editorCliPromptAt.get(app) ?? 0
  if (Date.now() - lastPromptAt < EDITOR_CLI_PROMPT_DEDUPE_MS) return
  editorCliPromptAt.set(app, Date.now())

  const info = EDITOR_CLI_INFO[app]
  const detail = [
    `8-forge-ai 通过 ${info.label} 的命令行工具在编辑器里定位到具体文件与行号；未安装该工具时无法打开，因而先做一次校验。`,
    '',
    '安装步骤：',
    `1. 打开 ${info.label}；`,
    '2. 按 ⇧⌘P 打开命令面板；',
    `3. 搜索并执行「${info.shellCommand}」；`,
    '4. 回到 8-forge-ai 重新点击打开即可（无需重启应用）。',
  ].join('\n')

  const options: MessageBoxOptions = {
    type: 'warning',
    message: `未检测到 ${info.label} 命令行工具（${info.command}）`,
    detail,
    buttons: ['打开安装指引', '知道了'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  }

  const win = sender ? BrowserWindow.fromWebContents(sender) : null
  let response = 1
  try {
    response = win && !win.isDestroyed()
      ? (await dialog.showMessageBox(win, options)).response
      : (await dialog.showMessageBox(options)).response
  } catch (error) {
    // 弹窗失败不影响主流程：调用方仍会收到「未检测到命令行工具」的可读错误。
    console.warn('[open-editor] failed to show editor cli prompt:', error)
    return
  }

  if (response !== 0) return
  // 打开指引失败不阻塞主流程：命令行工具是否可用才是关键，指引只是辅助信息。
  try {
    await shell.openExternal(info.docsUrl)
  } catch (error) {
    console.warn('[open-editor] failed to open install guide:', info.docsUrl, error)
  }
}

/**
 * 外部编辑器打开文件的统一前置校验（所有「用 VS Code / Cursor 打开文件」的入口都收口到这里）。
 *
 * 命令行工具缺失时不再让它以「退出码非 0」的形式静默失败（多数调用方会 catch 掉），
 * 而是先弹出引导安装的提示，再抛出可读错误交给调用方。
 */
async function ensureEditorCliAvailable(app: EditorCliApp, sender?: WebContents) {
  if (await isEditorCliAvailable(app)) return

  const info = EDITOR_CLI_INFO[app]
  await promptEditorCliInstall(app, sender)
  throw new Error(`未检测到 ${info.label} 命令行工具（${info.command}），请先安装后再试。`)
}

async function openEditorFileAtLine(
  editor: EditorCliApp,
  targetPath: string,
  line: number,
  cwd: string,
  sender?: WebContents,
) {
  // 兜底校验：即使将来有新的调用方绕过 handler，也不会把一个必然失败的 CLI 调用发出去。
  await ensureEditorCliAvailable(editor, sender)

  const safeLine = Number.isFinite(line) && line > 0 ? Math.floor(line) : 1
  const editorCommand = EDITOR_CLI_INFO[editor].command
  const command = `${editorCommand} -g ${shellQuote(`${targetPath}:${safeLine}`)}`
  const result = await runCommand(command, cwd)

  if (result.exitCode === 0) return
  const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim()
  throw new Error(`${command} failed${detail ? `: ${detail}` : ''}`)
}

function activateMacApp(appName: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('osascript', ['-e', `tell application ${JSON.stringify(appName)} to activate`], {
      stdio: 'ignore',
    })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`Failed to activate ${appName}`))
    })
  })
}

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function activateEditorProject(appName: string, rootPath: string) {
  const rootStat = await fs.stat(rootPath).catch(() => null)
  if (!rootStat?.isDirectory()) return false

  await openWithMacApp(appName, rootPath)
  await activateMacApp(appName)
  // await delay(EDITOR_PROJECT_OPEN_DELAY_MS)
  return true
}

async function openFileWithProjectFirst(appName: string, rootPath: string, targetPath: string) {
  await activateEditorProject(appName, rootPath)
  await openWithMacApp(appName, targetPath)
}

function parseSelectionFileReference(selection: string) {
  let value = selection.trim()
  if (!value || /[\r\n]/.test(value)) return null

  const wrappers: Array<[string, string]> = [['`', '`'], ['"', '"'], ["'", "'"]]
  for (const [start, end] of wrappers) {
    if (value.startsWith(start) && value.endsWith(end)) {
      value = value.slice(start.length, -end.length).trim()
      break
    }
  }

  const lineMatch = value.match(/:(\d+)$/)
  const line = lineMatch ? Number.parseInt(lineMatch[1], 10) : undefined
  const filePath = lineMatch ? value.slice(0, -lineMatch[0].length).trim() : value
  if (!filePath) return null
  return { filePath, line }
}

async function resolveSelectionFile(rootPath: string, selection: string): Promise<AppResolvedSelectionFile | null> {
  const reference = parseSelectionFileReference(selection)
  if (!reference) return null

  const candidates = [reference.filePath]
  const normalizedRoot = rootPath.trim()
  if (normalizedRoot) candidates.push(path.resolve(normalizedRoot, reference.filePath))

  for (const candidate of [...new Set(candidates)]) {
    const stat = await fs.stat(candidate).catch(() => null)
    if (!stat?.isFile()) continue
    return {
      filePath: path.resolve(candidate),
      ...(reference.line !== undefined ? { line: reference.line } : {}),
    }
  }

  return null
}

/**
 * 通过 AppleScript 让「终端」执行命令（主方案）。
 *
 * 这条路径依赖 macOS「自动化（Apple Events）」权限：系统需要弹出
 * 「允许 8-forge-ai 控制"终端"」的授权框并得到允许。若该授权框没有出现
 * （Info.plist 缺少 NSAppleEventsUsageDescription、用户曾拒绝过、或授权记录
 * 因 ad-hoc 签名变更而失效），osascript 会直接以非 0 退出，stderr 形如
 * `Not authorized to send Apple events to Terminal. (-1743)`。
 *
 * 因此这里保留 stderr：否则调用方只能拿到一个「退出码 1」，无法定位原因。
 */
function openTerminalViaAppleScript(payload: { command: string; title?: string }) {
  const { command, title } = payload
  const escapedCommand = command.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const escapedTitle = (title || '安装任务').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const profilePrefix = POSIX_PROFILE_PREFIX.replace(/"/g, '\\"')
  const script = `tell application "Terminal"
  activate
  set theTab to do script "${profilePrefix}${escapedCommand}"
  set custom title of theTab to "${escapedTitle}"
end tell`

  return new Promise<void>((resolve, reject) => {
    const child = spawn('osascript', ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.unref()
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) {
        resolve()
        return
      }
      const detail = stderr.trim()
      reject(new Error(detail
        ? `打开 Terminal 失败（退出码 ${code ?? 'unknown'}）：${detail}`
        : `打开 Terminal 失败（退出码 ${code ?? 'unknown'}）`))
    })
  })
}

/**
 * 回退方案：把命令写成 `.command` 脚本，再用 `open -a Terminal` 交给「终端」执行。
 *
 * `open` 走 LaunchServices，不依赖「自动化」权限，因此即使 Apple Events 授权
 * 不可用（自动化权限被拒 / 授权框弹不出来），依然能拉起终端执行安装。
 */
async function openTerminalViaCommandFile(payload: { command: string; title?: string; appleScriptError?: string }) {
  const { command, title, appleScriptError } = payload
  const dir = path.join(os.tmpdir(), '8-forge-ai-terminal')
  await fs.mkdir(dir, { recursive: true })

  const safeName = (title || 'install-task')
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'install-task'
  const filePath = path.join(dir, `${safeName}.command`)

  // 与 POSIX_PROFILE_PREFIX 保持一致：先加载用户 shell 配置，保证 nvm / pyenv 等路径可用。
  const lines = [
    '#!/bin/bash',
    'cd "$HOME" 2>/dev/null || true',
    'source ~/.zshrc >/dev/null 2>&1 || true',
    'source ~/.bash_profile >/dev/null 2>&1 || true',
    `printf '\\033]0;%s\\007' ${shellQuote(title || '安装任务')}`,
    `echo ${shellQuote(`=== ${title || '安装任务'} ===`)}`,
    command,
    '',
  ]

  await fs.writeFile(filePath, lines.join('\n'), 'utf8')
  // 覆盖已存在文件时权限可能不被保留，这里显式补一次可执行位。
  await fs.chmod(filePath, 0o755)

  return new Promise<void>((resolve, reject) => {
    const child = spawn('open', ['-a', 'Terminal', filePath], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) {
        resolve()
        return
      }
      const detail = stderr.trim()
      const hint = '请在「系统设置 → 隐私与安全性 → 自动化」中允许 8-forge-ai 控制“终端”，然后重试。'
      reject(new Error([
        appleScriptError ? `AppleScript 方式失败：${appleScriptError}` : '',
        detail ? `open 方式失败：${detail}` : `open 方式失败（退出码 ${code ?? 'unknown'}）`,
        hint,
      ].filter(Boolean).join('\n')))
    })
  })
}

function openTerminalCommand(payload: { command: string; title?: string; cwd?: string }) {
  const command = typeof payload?.command === 'string' ? payload.command.trim() : ''
  if (!command) throw new Error('终端命令不能为空')

  // Windows：走独立实现（Git Bash 优先 → Windows Terminal → PowerShell 兜底）。
  // 放在 macOS 分支之前，是为了让下面那条 AppleScript / .command 链路保持一行未改。
  if (IS_WINDOWS) {
    return openWindowsTerminal({ command, title: payload?.title, cwd: payload?.cwd })
  }

  if (process.platform !== 'darwin') throw new Error('打开外部终端仅支持 macOS / Windows')

  const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, 40) : ''

  return openTerminalViaAppleScript({ command, title }).catch((error) => {
    const detail = error instanceof Error ? error.message : String(error)
    // AppleScript 失败最常见的原因就是「自动化」权限不可用（授权框没弹出），
    // 此时回退到 open + .command：不依赖自动化权限，仍能把安装跑起来。
    console.warn('[open-terminal] AppleScript 方式失败，回退 open 方式：', detail)
    return openTerminalViaCommandFile({ command, title, appleScriptError: detail })
  })
}

// ---------------------------------------------------------------------------
// 环境依赖（Node.js / NVM / Python3）检测与安装
// ---------------------------------------------------------------------------

/** 项目启动所需的最小 Node.js 版本（与 package.json engines.node 保持一致）。 */
const ENV_NODE_MIN_VERSION = '22.0.0'
/** Node.js 安装脚本 URL（与「环境·软件」面板 dev-env-list 保持一致）。 */
const ENV_NODE_INSTALL_URL = 'https://example.com/scripts/install-node.sh'
/** NVM 安装脚本 URL。 */
const ENV_NVM_INSTALL_URL = 'https://example.com/scripts/install-nvm.sh'
/** Python 最小版本要求（与「环境·软件」面板 installPython3.14.6.sh 卡片保持一致）。 */
const ENV_PYTHON_MIN_VERSION = '3.14.6'
/** Python3.14.6 安装脚本 URL（与「环境·软件」面板 installPython3.14.6.sh 卡片保持一致）。 */
const ENV_PYTHON_INSTALL_URL = 'https://example.com/scripts/install-python3.sh'
/**
 * Homebrew 安装脚本 URL：与「环境·软件」面板 dev-env-list.json 里的 Homebrew 卡片
 * （install-brew.sh）完全一致，确保两条入口装出来的是同一个 brew。
 */
const ENV_BREW_INSTALL_URL = 'https://example.com/scripts/install-brew.sh'
/**
 * Homebrew 安装命令中的交互应答：该脚本内部依次调用 cunkai/HomebrewCN 的 Homebrew.sh，
 * 其中有两处 read 等待输入（是否删除旧 brew / 选择 brew 下载源，稍后还有国内镜像源）。
 * 用户点「一键安装」时终端是自动跑命令、不会有人守在窗口前，因此这里预先喂入回车，
 * 让每处 read 都取脚本默认分支（不删旧 brew、默认源）继续往下走，避免安装停在等待输入。
 */
const ENV_BREW_INSTALL_ANSWER = '\n\n\n'

/** 用 POSIX 环境前缀 + 每条命令独立执行，兼顾 .zshrc / .bash_profile 中 nvm 等工具路径。 */
const ENV_CHECK_PREFIX = POSIX_PROFILE_PREFIX

/**
 * 构造环境校验专用的 PATH：剔除从应用进程继承来的 nvm 版本目录。
 *
 * 应用自身的 PATH 可能是「被污染」的：例如从执行过 `nvm use 20.19.2` 的终端 / IDE
 * 启动 dev 服务，或由带 nvm 环境的父进程拉起，则该进程的 PATH 里会带上
 * `/…/.nvm/versions/node/v20.19.2/bin`。这条 PATH 会被 Electron 继承，并原样传给
 * 检测用的 `zsh -lc` 子进程。
 *
 * 此时 nvm.sh 加载后执行 `nvm_auto use`，其分支逻辑是：`which node` 命中的 node
 * 位于 NVM_DIR 内时，直接 `nvm use <该版本>`，而**不会**去读 `nvm alias default`。
 * 于是「继承来的旧版本」覆盖了用户的默认版本，表现为：
 * `nvm alias default` 明明是 22.18.0，检测却始终是 20.19.2。
 *
 * 剔除这些目录后，`which node` 不再命中 NVM_DIR，nvm 会走 `nvm use default` 分支，
 * 检测结果与用户新开一个终端完全一致。
 */
function sanitizeEnvCheckPath(rawPath: string): string {
  const nvmRoots = [process.env.NVM_DIR, path.join(os.homedir(), '.nvm')]
    .filter((root): root is string => Boolean(root))
    .map((root) => root.replace(/^~(?=\/)/, os.homedir()).replace(/\/+$/, ''))

  return rawPath
    .split(':')
    .filter((dir) => {
      if (!dir) return false
      if (dir.startsWith(`${os.homedir()}/.nvm/`)) return false
      // 仅剔除 nvm 管理的 node 目录（versions/node/<version>/…、current/bin），
      // 其余路径原样保留，避免影响 nvm 之外的普通命令。
      return !nvmRoots.some((root) => (
        dir === `${root}/current/bin` || dir.startsWith(`${root}/versions/node/`)
      ))
    })
    .join(':')
}

/** 判断某个目录是否是一份可用的 nvm 安装（目录存在且含 nvm.sh）。 */
function isUsableNvmDir(dir: string): boolean {
  if (!dir) return false
  try {
    return fsSync.existsSync(dir) && fsSync.existsSync(path.join(dir, 'nvm.sh'))
  } catch {
    return false
  }
}

/**
 * 决定环境校验子进程是否沿用应用进程继承来的 NVM_DIR。
 *
 * 与 PATH 同理，NVM_DIR / NVM_BIN / NVM_INC 也会从「跑过 nvm 的终端 / IDE」继承下来，
 * 且 NVM_BIN / NVM_INC 往往指向某个**旧版本**目录（如 v20.19.2）。这些变量会让：
 *   - homebrew 的 nvm.sh 包装层跳过 `[ -z "$NVM_DIR" ]` 兜底，沿用一个可能已失效的目录；
 *   - 用户自定义目录被后续 `nvm use` 复用，产生「默认版本被旧版本覆盖」的同类问题。
 *
 * 因此默认一律不继承，交给用户 shell 配置（.zshrc / .bash_profile）里的
 * `export NVM_DIR=...` 自行解析。仅当用户确实用了非默认 nvm 目录
 * （继承值有效、而 ~/.nvm 不可用）时，才保留继承值，避免误伤自定义安装。
 */
function shouldKeepInheritedNvmDir(): boolean {
  const inherited = (process.env.NVM_DIR || '').trim()
  if (!inherited) return false
  if (!isUsableNvmDir(inherited)) return false
  return !isUsableNvmDir(path.join(os.homedir(), '.nvm'))
}

/** 构造环境校验子进程的 env：清洗 PATH，并剔除会污染检测结果的 nvm 状态变量。 */
function buildEnvCheckEnv(): NodeJS.ProcessEnv {
  // NVM_DIR / NVM_BIN / NVM_INC 由 nvm.sh 在 `nvm use` 时导出，属于「当前选中版本」的
  // 快照状态而非用户配置，一律不透传给检测子进程（除下方需保留的自定义目录场景）。
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NVM_BIN
  delete env.NVM_INC
  delete env.NVM_DIR

  env.SHELL = '/bin/zsh'
  // 剔除继承来的 nvm 版本目录，避免旧版本覆盖 `nvm alias default`：
  // 详见 sanitizeEnvCheckPath 的说明（nvm_auto use 只认 which node，不读 default 别名）。
  env.PATH = sanitizeEnvCheckPath(process.env.PATH || '')
  // 仅当用户确实使用非默认 nvm 目录（~/.nvm 不可用）时，才保留继承值。
  if (shouldKeepInheritedNvmDir()) env.NVM_DIR = process.env.NVM_DIR
  return env
}

/** 环境依赖检测结果缓存：文件过期时间（毫秒），1 天。 */
const ENV_CACHE_TTL_MS = 24 * 60 * 60 * 1000
/**
 * 缓存结构版本号：缓存结构或检测语义变更时递增，读取到版本不一致的缓存直接视为无缓存。
 * 曾把「依赖缺失」的检测结果也写入缓存，导致用户装好 Python 后 24 小时内仍判定为不满足，
 * 递增版本号可让这批历史脏缓存自动失效，无需用户手动删文件。
 */
const ENV_CACHE_VERSION = 2
/** 缓存文件名，存放于应用数据目录（~/8-forge-ai 或 ~/8-forge-ai-dev）。 */
const ENV_CACHE_FILE_NAME = 'env-dependency-check-cache.json'

interface EnvCheckCachePayload {
  version: number
  timestamp: number
  nodes: Record<EnvDependencyKey, { installed: boolean; version: string | null }>
}

function envCacheFilePath(): string {
  return path.join(getAppRootDir(), ENV_CACHE_FILE_NAME)
}

/**
 * 读取环境依赖检测缓存，若存在、版本一致且未过期则返回缓存的检测结果，否则返回 null。
 * 注意：只缓存「全部满足」的检测结果，依赖缺失的结果不会落盘，避免安装后仍读到旧版本。
 */
async function readEnvCheckCache(): Promise<EnvCheckCachePayload | null> {
  try {
    const raw = await fs.readFile(envCacheFilePath(), 'utf8')
    const value = JSON.parse(raw) as Partial<EnvCheckCachePayload>
    if (!value || value.version !== ENV_CACHE_VERSION) return null
    if (typeof value.timestamp !== 'number' || !value.nodes) return null
    if (Date.now() - value.timestamp > ENV_CACHE_TTL_MS) return null
    // 双保险：缓存里只要存在未满足的依赖项就直接作废（正常流程不会写入这种缓存）。
    // 避免任何历史/异常写法的脏缓存把「依赖不满足」持续回放给用户。
    if (!value.nodes.node?.installed || !value.nodes.nvm?.installed || !value.nodes.python3?.installed) {
      return null
    }
    return value as EnvCheckCachePayload
  } catch {
    return null
  }
}

/** 写入环境依赖检测缓存（仅在全部依赖满足时调用），供 1 天内复用，避免每次都 spawn 检测指令。 */
async function writeEnvCheckCache(nodes: EnvCheckCachePayload['nodes']): Promise<void> {
  try {
    await fs.mkdir(path.dirname(envCacheFilePath()), { recursive: true })
    const payload: EnvCheckCachePayload = { version: ENV_CACHE_VERSION, timestamp: Date.now(), nodes }
    await fs.writeFile(envCacheFilePath(), JSON.stringify(payload), 'utf8')
  } catch (error) {
    console.warn('[env-dependency-check] failed to write cache:', error)
  }
}

/** 删除环境依赖检测缓存，强制下一次检测重新 spawn 校验指令。 */
async function clearEnvCheckCache(): Promise<void> {
  try {
    await fs.rm(envCacheFilePath(), { force: true })
  } catch (error) {
    console.warn('[env-dependency-check] failed to clear cache:', error)
  }
}

function parseSemver(value: string): number[] {
  // 优先提取字符串中第一个干净的数字版本号（例如 "Python 3.9.6" -> "3.9.6"），避免被前缀/后缀文字干扰。
  const match = value.match(/\d+(?:\.\d+)*/)
  const version = match ? match[0] : value
  return version
    .replace(/^v/i, '')
    .split(/[.-]/)
    .map((part) => Number.parseInt(part, 10))
    .filter((part) => Number.isFinite(part))
}

function isAtLeastVersion(version: string, min: string) {
  const current = parseSemver(version)
  const required = parseSemver(min)
  const length = Math.max(current.length, required.length)
  for (let index = 0; index < length; index += 1) {
    const left = current[index] ?? 0
    const right = required[index] ?? 0
    if (left > right) return true
    if (left < right) return false
  }
  return true
}

function trimFirstLine(value: string) {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] ?? ''
}

/**
 * 构造 NVM 检测命令。
 *
 * homebrew 的 nvm 包装层（`/opt/homebrew/opt/nvm/nvm.sh`）末尾会无条件执行
 * `[ -e "$NVM_DIR" ] || mkdir -p "$NVM_DIR"` 并补建 nvm.sh / nvm-exec 软链。
 * 若 NVM_DIR 被继承为一个已失效的路径（目录不存在），则一次「检测」就会在用户磁盘上
 * 凭空创建出该目录 —— 检测动作不应产生写副作用。
 *
 * 因此这里先探测 `${NVM_DIR:-$HOME/.nvm}/nvm.sh` 是否存在：
 *   - 存在：正常加载；
 *   - 不存在：说明没有可用的 nvm 目录，直接跳过加载，不触发包装层的 mkdir。
 *
 * 同时先看 `command -v nvm`：用户 shell 配置已加载完 nvm 时无需重复 source。
 */
const ENV_CHECK_NVM_COMMAND = [
  'if command -v nvm >/dev/null 2>&1; then',
  '  nvm --version 2>/dev/null || true;',
  'else',
  '  __forge_nvm_dir="${NVM_DIR:-$HOME/.nvm}";',
  '  if [ -e "${__forge_nvm_dir}/nvm.sh" ]; then',
  '    . "${__forge_nvm_dir}/nvm.sh" >/dev/null 2>&1 || true;',
  '    nvm --version 2>/dev/null || true;',
  '  fi;',
  'fi',
].join('\n')

async function runEnvCheckCommand(command: string) {
  return new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve) => {
    const child = spawn('/bin/zsh', ['-lc', `${ENV_CHECK_PREFIX}${command}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // 统一的 env 构造：清洗 PATH + 剔除继承来的 nvm 状态变量，详见 buildEnvCheckEnv。
      env: buildEnvCheckEnv(),
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', () => resolve({ stdout: '', stderr: '', exitCode: 1 }))
    child.on('close', (code) => resolve({
      stdout: stdout.trim(),
      stderr: stderr.trim(),
      exitCode: code,
    }))
  })
}

async function checkNodeVersion() {
  const result = await runEnvCheckCommand('node -v 2>/dev/null || true')
  const version = trimFirstLine(result.stdout)
  if (!version) return { version: null, installed: false }
  return { version, installed: isAtLeastVersion(version, ENV_NODE_MIN_VERSION) }
}

async function checkNvmVersion() {
  const result = await runEnvCheckCommand(`${ENV_CHECK_NVM_COMMAND} 2>/dev/null || true`)
  const version = trimFirstLine(result.stdout)
  return { version: version || null, installed: Boolean(version) }
}

async function checkPythonVersion() {
  const result = await runEnvCheckCommand('python3 --version 2>/dev/null || true')
  const version = trimFirstLine(result.stdout)
  if (!version) return { version: null, installed: false }
  return { version, installed: isAtLeastVersion(version, ENV_PYTHON_MIN_VERSION) }
}

/** 环境校验进度上报（文案 + 百分比 + 当前依赖）。 */
export type EnvCheckProgressReporter = (payload: EnvDependencyCheckProgress) => void

/** 环境校验步骤：按数组顺序依次执行，便于启动蒙层逐步展示进度。 */
const ENV_CHECK_STEPS: Array<{
  key: EnvDependencyKey
  /** 展示名称，如 Node.js */
  label: string
  check: () => Promise<{ installed: boolean; version: string | null }>
}> = [
  { key: 'node', label: 'Node.js', check: checkNodeVersion },
  { key: 'nvm', label: 'NVM', check: checkNvmVersion },
  { key: 'python3', label: 'Python3', check: checkPythonVersion },
]

/** 进度条起始百分比（校验开始前保留一小段便于过渡）。 */
const ENV_CHECK_PROGRESS_START = 6
/** 进度条在校验阶段能到达的最大百分比，收尾（写缓存）时再补到 100。 */
const ENV_CHECK_PROGRESS_END = 94

/** 第 index 项（共 total 项）在校验开始 / 结束时的进度百分比。 */
function envStepPercent(index: number, total: number, finished: boolean): number {
  const ratio = (finished ? index + 1 : index) / total
  return Math.round(ENV_CHECK_PROGRESS_START + (ENV_CHECK_PROGRESS_END - ENV_CHECK_PROGRESS_START) * ratio)
}

/**
 * 环境依赖检测（可上报进度）：供启动蒙层展示「正在进行环境校验：xxx 环境校验中…」。
 * 顺序检查 Node.js → NVM → Python3，每项开始与结束时各上报一次进度。
 */
export async function checkEnvDependenciesWithProgress(
  report?: EnvCheckProgressReporter,
  options: { force?: boolean } = {},
): Promise<EnvDependencyCheckResult> {
  // 优先读取缓存：1 天内直接复用上次检测结果，避免每次都 spawn 指令（太慢）。
  // force 为 true 时（用户刚安装完依赖 / 手动刷新）跳过缓存，强制重新检测。
  const cached = options.force ? null : await readEnvCheckCache()
  if (cached) {
    report?.({ text: '正在进行环境校验：复用 1 天内的检测结果', percent: 100 })
    return buildEnvDependencyResult(cached.nodes, true)
  }

  const total = ENV_CHECK_STEPS.length
  const nodes = {} as EnvCheckCachePayload['nodes']
  for (let index = 0; index < total; index += 1) {
    const step = ENV_CHECK_STEPS[index]
    report?.({
      text: `正在进行环境校验：${step.label} 环境校验中…`,
      percent: envStepPercent(index, total, false),
      key: step.key,
    })
    // 逐项顺序校验，以便启动蒙层能展示每一项的实时进度。
    // eslint-disable-next-line no-await-in-loop
    const result = await step.check()
    nodes[step.key] = { installed: result.installed, version: result.version }
    report?.({
      text: `正在进行环境校验：${step.label} 校验完成`,
      percent: envStepPercent(index, total, true),
      key: step.key,
      done: true,
    })
  }

  // 只有「全部依赖都满足」时才写入缓存：缺失项的检测结果绝不缓存。
  // 否则用户安装完依赖（尤其 Python）后，会因缓存仍在有效期内而继续被判定为不满足，
  // 重启/刷新都无效，表现为「已经升级到最新版，但初始化依赖始终过不去」。
  if (nodes.node.installed && nodes.nvm.installed && nodes.python3.installed) {
    await writeEnvCheckCache(nodes)
  } else {
    // 顺带清掉可能存在的历史缓存，避免残留的旧成功结果覆盖本次最新判定。
    await clearEnvCheckCache()
  }
  report?.({ text: '正在进行环境校验：校验完成', percent: 100 })

  return buildEnvDependencyResult(nodes)
}

/**
 * 环境校验的实时进度订阅者（渲染层调用 checkEnvDependencies 时注册）。
 * 检测过程本身在主进程只跑一份，多个调用方共享同一批进度。
 */
const envCheckProgressSubscribers = new Set<WebContents>()
/** 已挂过 destroyed 监听的 WebContents，避免重复注册。 */
const envCheckSubscriberDestroyHooked = new WeakSet<WebContents>()
/** 同一时刻只跑一份实际检测，避免多个调用方重复 spawn 检测指令。 */
let envCheckInflight: Promise<EnvDependencyCheckResult> | null = null

function broadcastEnvCheckProgress(progress: EnvDependencyCheckProgress) {
  for (const subscriber of envCheckProgressSubscribers) {
    if (subscriber.isDestroyed()) {
      envCheckProgressSubscribers.delete(subscriber)
      continue
    }
    subscriber.send('bridge:env-dependency-check-progress', progress)
  }
}

function checkEnvDependenciesWithProgressBroadcast(
  sender: WebContents,
  options: { force?: boolean } = {},
): Promise<EnvDependencyCheckResult> {
  envCheckProgressSubscribers.add(sender)
  if (!envCheckSubscriberDestroyHooked.has(sender)) {
    envCheckSubscriberDestroyHooked.add(sender)
    sender.once('destroyed', () => envCheckProgressSubscribers.delete(sender))
  }

  if (!envCheckInflight) {
    envCheckInflight = checkEnvDependenciesWithProgress(broadcastEnvCheckProgress, options).finally(() => {
      envCheckInflight = null
    })
  } else if (options.force) {
    // 强制刷新时若已有检测在跑（可能是复用缓存的普通检测），等它结束后再重新检测一次，
    // 保证调用方拿到的是最新结果，而不是被别人触发的缓存结果。
    const pending = envCheckInflight
    envCheckInflight = pending
      .catch(() => undefined)
      .then(() => checkEnvDependenciesWithProgress(broadcastEnvCheckProgress, options))
      .finally(() => {
        envCheckInflight = null
      })
  }

  const cleanup = () => envCheckProgressSubscribers.delete(sender)
  // 先让调用方拿到结果，再取消订阅，保证最后一次进度（100%）不丢。
  return envCheckInflight.then(
    (result) => {
      cleanup()
      return result
    },
    (error) => {
      cleanup()
      throw error
    },
  )
}

/** 由缓存的检测值组装成组件所需的结果结构。 */
function buildEnvDependencyResult(
  nodes: EnvCheckCachePayload['nodes'],
  fromCache = false,
): EnvDependencyCheckResult {
  const node = nodes.node
  const nvm = nodes.nvm
  const python = nodes.python3

  // 若 Python3 不满足要求（缺失或版本 < 3.14.6），且系统已安装 code-review-graph，
  // 则立即卸载它：code-review-graph 是 Python 工具，其 venv 依赖系统 python3，
  // python3 不可用时该工具无法正常运行。避免它以损坏/失效状态停留在 MCP 列表中。
  if (!python.installed) {
    void uninstallCodeReviewGraph()
  }

  const items: EnvDependencyItem[] = [
    {
      key: 'node',
      name: 'Node.js',
      required: `v${ENV_NODE_MIN_VERSION}+`,
      installed: node.installed,
      version: node.version,
      installScriptUrl: ENV_NODE_INSTALL_URL,
    },
    {
      key: 'nvm',
      name: 'NVM',
      required: '已安装',
      installed: nvm.installed,
      version: nvm.version,
      installScriptUrl: ENV_NVM_INSTALL_URL,
    },
    {
      key: 'python3',
      name: 'Python3.14.6',
      required: `v${ENV_PYTHON_MIN_VERSION}+`,
      installed: python.installed,
      version: python.version,
      installScriptUrl: ENV_PYTHON_INSTALL_URL,
    },
  ]

  const missing = items.filter((item) => !item.installed)
  return { ok: missing.length === 0, items, missing, fromCache }
}

const ENV_INSTALL_SCRIPT_BY_KEY: Record<EnvDependencyKey, string> = {
  node: ENV_NODE_INSTALL_URL,
  nvm: ENV_NVM_INSTALL_URL,
  python3: ENV_PYTHON_INSTALL_URL,
}

/**
 * 本机是否已安装 Homebrew。
 * 除 `/opt/homebrew/bin/brew`（Apple Silicon）与 `/usr/local/bin/brew`（Intel）两个标准
 * 安装位置外，也接受 PATH 中能找到 brew —— 用户自定义前缀（如 linuxbrew 风格）也能识别。
 * 目的是尽量少地往用户机器上塞一次多余的 brew 安装。
 */
function isHomebrewInstalled(): boolean {
  const candidates = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']
  if (candidates.some((file) => {
    try {
      return fsSync.existsSync(file)
    } catch {
      return false
    }
  })) return true

  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean)
  return pathDirs.some((dir) => {
    try {
      return fsSync.existsSync(path.join(dir, 'brew'))
    } catch {
      return false
    }
  })
}

/**
 * NVM 是否可用：`~/.nvm`（手工/git 安装）或 brew 安装的 nvm。
 * 与 install-node.sh 里 load_shell_env 支持的两种加载来源保持一致。
 */
function isNvmAvailable(): boolean {
  const nvmDir = (process.env.NVM_DIR || '').trim() || path.join(os.homedir(), '.nvm')
  if (isUsableNvmDir(nvmDir)) return true
  return ['/opt/homebrew/opt/nvm', '/usr/local/opt/nvm'].some((dir) => isUsableNvmDir(dir))
}

/**
 * 本次依赖安装脚本是否必须先有 Homebrew。
 *
 * - NVM 脚本：`brew install nvm`；
 * - Python3.14.6 脚本：`brew install pyenv`（脚本开头就检查 brew，缺失直接 exit 1）；
 * - Node.js 脚本：本身不直接用 brew，但要求 NVM 已安装。NVM 两种来源都不可用时，
 *   说明这次装 Node 前必然要过 NVM，而 NVM 又要过 brew，因此同样归入「需要 brew」。
 */
function dependencyInstallNeedsBrew(key: EnvDependencyKey): boolean {
  if (key === 'nvm' || key === 'python3') return true
  return !isNvmAvailable()
}

/**
 * 构造「先装 Homebrew，再执行依赖安装脚本」的串联命令。
 *
 * 背景：NVM 与 Python3.14.6 的安装脚本都基于 Homebrew（brew install nvm / brew install pyenv），
 * 两者在缺少 Homebrew 时都会直接报错退出（「未检测到 Homebrew，请先运行 install-brew.sh」）。
 * 而 Node.js 脚本又依赖 NVM。因此当本机没有 brew 时，「一键安装」必须先补上 Homebrew，
 * 否则后续脚本必然失败。
 *
 * 命令设计：
 *   - 内层脚本用 shellQuote 单引号整体包裹，内部只出现双引号，
 *     避免与外层 `bash -c "…"` 的引号互相截断；
 *   - 每段脚本执行前都重新 source 用户 shell 配置：brew 安装脚本会把 `eval $(brew shellenv)`
 *     写进 .zprofile / .bash_profile，不重新加载的话，同一终端里的后续脚本仍然找不到 brew；
 *   - brew 安装脚本内部有两处 read 交互，用 ${ENV_BREW_INSTALL_ANSWER} 预先喂回车走默认分支；
 *   - 用 `bash -c` 包一层：即使某段脚本以非 0 退出（例如依赖缺失提前 exit 1），
 *     也不会中断整条串联命令，后续依赖安装仍会继续尝试。
 */
function buildEnvInstallCommand(key: EnvDependencyKey): string {
  const dependencyCommand = `curl -fsSL ${JSON.stringify(ENV_INSTALL_SCRIPT_BY_KEY[key])} | bash`
  if (isHomebrewInstalled() || !dependencyInstallNeedsBrew(key)) return dependencyCommand

  const brewCommand = `printf ${JSON.stringify(ENV_BREW_INSTALL_ANSWER)} | curl -fsSL ${JSON.stringify(ENV_BREW_INSTALL_URL)} | bash`
  const inner = [
    'echo "=== 未检测到 Homebrew，先安装 Homebrew ==="',
    brewCommand,
    POSIX_PROFILE_RELOAD,
    'if command -v brew >/dev/null 2>&1; then echo "=== Homebrew 就绪，继续安装依赖 ==="; else echo "警告：Homebrew 仍未就绪，依赖安装可能失败" >&2; fi',
    dependencyCommand,
  ].join('\n')
  return `bash -c ${shellQuote(inner)}`
}

async function installEnvDependency(key: EnvDependencyKey) {
  const scriptUrl = ENV_INSTALL_SCRIPT_BY_KEY[key]
  if (!scriptUrl) return { ok: false, error: `未知的依赖类型：${key}` }
  // 安装动作先清掉历史检测缓存：用户装完依赖后再次检测必须重新 spawn 校验，
  // 否则会读到安装前的旧结果，出现「已经装好但依赖校验始终不过」的问题。
  await clearEnvCheckCache()
  // NVM / Python3 依赖 Homebrew、Node.js 依赖 NVM：本机没有 brew 时先装 brew 再装依赖。
  const command = buildEnvInstallCommand(key)
  return openTerminalCommand({ command, title: `安装 ${key}` })
    .then(() => ({ ok: true }))
    .catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
}

export function registerAppHandlers() {
  ipcMain.handle('bridge:get-app-version', () => app.getVersion())

  /**
   * 平台能力快照：渲染层据此隐藏当前平台不支持的入口
   * （截图 / 划词翻译 / SourceTree / 自更新 / 环境一键安装 …）。
   *
   * 为什么不渲染层自己判断 `navigator.platform`：
   *  - 它只反映「进程跑在哪个平台」，不反映「这个平台我们实现了没有」；
   *  - 能力集合会随版本变化（比如以后 Windows 补上截图），集中在这里才好维护。
   */
  ipcMain.handle('bridge:get-platform-capabilities', () => getPlatformCapabilities())

  ipcMain.handle('bridge:check-update', () => checkForUpdate())

  ipcMain.handle('bridge:install-update', (event) => installUpdate(event.sender))

  ipcMain.handle('bridge:restart-app', () => relaunchApp())

  ipcMain.handle('bridge:show-system-notification', (event, payload: AppSystemNotificationPayload) => {
    return showSystemNotification(payload, event.sender)
  })

  ipcMain.handle('bridge:prime-system-notification', (_event, payload: AppSystemNotificationPrimePayload) => {
    return primeSystemNotification(payload)
  })

  ipcMain.handle('bridge:get-system-notification-permission', () => {
    return getSystemNotificationPermission()
  })

  ipcMain.handle('bridge:open-system-notification-settings', () => {
    return openSystemNotificationSettings()
  })

  ipcMain.handle('bridge:open-new-window', (event) => {
    openNewAppWindow(event.sender)
  })

  // 从主实例“打开新窗口”再拉起一个完全独立的临时实例（独立进程 + 独立数据目录）。
  ipcMain.handle('bridge:open-temp-instance', (_event, options?: { gitTreeOnly?: boolean; documentOnly?: boolean }) => {
    return openTempInstance({
      gitTreeOnly: Boolean(options?.gitTreeOnly),
      documentOnly: Boolean(options?.documentOnly),
    })
  })

  ipcMain.handle('bridge:is-temp-instance', () => {
    return isTempInstance()
  })

  ipcMain.handle('bridge:get-window-meta', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return getWindowMeta(win)
  })

  ipcMain.handle('bridge:open-terminal-command', (_, payload: { command: string; title?: string }) => {
    return openTerminalCommand(payload)
  })

  ipcMain.handle('bridge:open-cli-history-viewer', (_, payload?: { cwd?: string; language?: 'zh' | 'en' }) => {
    return openCliHistoryViewer(payload ?? {})
  })

  ipcMain.handle('bridge:check-env-dependencies', (event, payload?: { force?: boolean }) => {
    // 检测期间向调用方推送进度，供启动蒙层展示「xxx 环境校验中…」。
    // payload.force=true 时跳过 1 天缓存，强制重新检测（用于用户安装完依赖后刷新）。
    return checkEnvDependenciesWithProgressBroadcast(event.sender, { force: payload?.force === true })
  })

  ipcMain.handle('bridge:install-env-dependency', (_event, key: EnvDependencyKey) => {
    return installEnvDependency(key)
  })

  // 「环境-软件」面板的「本机已安装 / 本机已安装软件」两个 tab：
  // 前者扫描 nvm / node / nrm / Homebrew / 全局 Node 包，后者扫描本机 .app 列表。
  // 两者都在主进程内做 30 秒缓存，force=true 时忽略缓存（用户刚装完东西点「刷新」）。
  ipcMain.handle('bridge:scan-local-environment', (_event, payload?: { force?: boolean }) => {
    return scanLocalEnvironment({ force: payload?.force === true })
  })

  ipcMain.handle('bridge:scan-local-apps', (_event, payload?: { force?: boolean }) => {
    return scanLocalApps({ force: payload?.force === true })
  })

  ipcMain.on('bridge:window-drag-start', (event, point: unknown) => {
    if (!isValidWindowDragPoint(point)) {
      windowDragStates.delete(event.sender.id)
      return
    }

    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed() || win.isFullScreen()) return
    const [windowX, windowY] = win.getPosition()
    windowDragStates.set(event.sender.id, {
      windowX,
      windowY,
      startScreenX: point.screenX,
      startScreenY: point.screenY,
    })
  })

  ipcMain.on('bridge:window-drag-move', (event, point: unknown) => {
    if (!isValidWindowDragPoint(point)) return

    const win = BrowserWindow.fromWebContents(event.sender)
    const state = windowDragStates.get(event.sender.id)
    if (!win || win.isDestroyed() || !isValidWindowDragState(state) || win.isFullScreen()) return

    const nextX = Math.round(state.windowX + point.screenX - state.startScreenX)
    const nextY = Math.round(state.windowY + point.screenY - state.startScreenY)
    if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) return

    win.setPosition(nextX, nextY, false)
  })

  ipcMain.on('bridge:window-drag-end', (event) => {
    windowDragStates.delete(event.sender.id)
  })

  ipcMain.handle('bridge:toggle-window-full-screen', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow()
    if (!win) return false

    const nextFullScreen = !win.isFullScreen()
    win.setFullScreen(nextFullScreen)
    sendWindowFullScreenChanged(win)
    return nextFullScreen
  })

  ipcMain.handle('bridge:toggle-window-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow()
    if (!win) return false

    if (win.isMaximized()) {
      win.unmaximize()
      return false
    }

    win.maximize()
    return true
  })

  ipcMain.handle('bridge:reset-window-size', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow()
    if (!win) return false

    return resetWindowToInitialSize(win)
  })

  ipcMain.handle('bridge:minimize-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow()
    if (!win) return
    win.minimize()
  })

  ipcMain.handle('bridge:close-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow()
    if (!win) return
    win.close()
  })

  ipcMain.handle('bridge:force-close-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow()
    if (!win) return
    win.destroy()
    app.quit()
  })

  ipcMain.handle('bridge:open-external', async (_, url: string) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
      await shell.openExternal(parsed.toString())
    } catch {
      // ignore invalid URLs
    }
  })

  ipcMain.handle('bridge:open-project-path', async (event, payload: { path: string; app: OpenProjectApp }) => {
    const targetPath = payload.path.trim()
    if (!targetPath) return

    const stat = await fs.stat(targetPath)
    if (!stat.isDirectory()) return

    // Windows：`open -a` / `stree` 都不存在，统一交给 Windows 实现。
    // macOS 仍然走下面的原链路（一行未改），因此 mac 行为完全不变。
    if (IS_WINDOWS) {
      // `terminal` 是特例：`openPathWithWindowsApp` 里没有对应实现，会落到「用默认程序
      // 打开路径」= 资源管理器。这里直接开一个停在该目录的终端，与 mac 上「用 Terminal
      // 打开项目」一致；装了 Git for Windows 就是右键「Open Git Bash here」的效果。
      if (payload.app === 'terminal' || payload.app === 'iterm') {
        await openWindowsTerminalAtDirectory({ cwd: targetPath, title: path.basename(targetPath) })
        return
      }
      await openPathWithWindowsApp(payload.app, targetPath)
      return
    }

    if (payload.app === 'finder') {
      const error = await shell.openPath(targetPath)
      if (error) throw new Error(error)
      return
    }

    // SourceTree 走命令行工具（stree），与其它 app 走 `open -a` 完全不同的链路：
    // 先校验 CLI 是否可用，缺失时弹出安装引导并中断。
    if (payload.app === 'sourcetree') {
      await openProjectWithSourceTree(targetPath, event.sender)
      return
    }

    const appName = PROJECT_APP_NAMES[payload.app]
    if (!appName) return
    await openWithMacApp(appName, targetPath)
  })

  async function runProjectCodegraphCommand(
    rootPath: string,
    command: string,
    action: string,
    signal?: AbortSignal,
  ) {
    const cwd = typeof rootPath === 'string' ? rootPath.trim() : ''
    if (!cwd) throw new Error('项目路径不能为空')

    const stat = await fs.stat(cwd).catch(() => null)
    if (!stat?.isDirectory()) throw new Error('项目路径不是有效目录')

    const result = await runCommand(command, cwd, signal)
    if (result.exitCode === 0) return

    const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim()
    throw new Error(detail || `知识图谱${action}失败，退出码：${result.exitCode ?? 'unknown'}`)
  }

  async function codegraphConfigExists(rootPath: string) {
    const cwd = typeof rootPath === 'string' ? rootPath.trim() : ''
    if (!cwd) return false

    try {
      const stat = await fs.stat(path.join(cwd, '.codegraph'))
      return stat.isDirectory()
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
      throw error
    }
  }

  async function codeReviewGraphExists(rootPath: string) {
    const cwd = typeof rootPath === 'string' ? rootPath.trim() : ''
    if (!cwd) return false

    try {
      const stat = await fs.stat(path.join(cwd, '.code-review-graph'))
      return stat.isDirectory()
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
      throw error
    }
  }

  ipcMain.handle('bridge:check-project-codegraph', async (_, rootPath: string) => {
    const [codegraph, codeReviewGraph] = await Promise.all([
      codegraphConfigExists(rootPath),
      codeReviewGraphExists(rootPath),
    ])
    return { codegraph, codeReviewGraph }
  })

  // 项目路径存在性：编辑项目弹窗据此决定是否显示「拉取 git 仓库」。
  // 只做一次 stat，不碰 git，路径为空或调用异常一律按「不存在」处理，
  // 避免因为一次探测失败就让用户看不到恢复入口。
  ipcMain.handle('bridge:project-path-exists', async (_, rootPath: string) => {
    const target = String(rootPath ?? '').trim()
    if (!target) return false
    try {
      const stat = await fs.stat(target)
      return stat.isDirectory()
    } catch {
      return false
    }
  })

  /**
   * 去掉 codegraph 自动生成的 `.codegraph/.gitignore` 里的 `!.gitignore` 例外。
   *
   * codegraph init 写入的模板是「`*` 忽略一切 + `!.gitignore` 保留自身」，结果是
   * 新建项目后 `.codegraph/.gitignore` 反而会作为待提交文件出现在 Git 面板里。
   * 这里把该例外行删掉：`*` 仍然忽略整个目录，`.gitignore` 不再单独放行。
   *
   * 只处理例外行本身，注释与 `*` 原样保留；文件不存在（部分版本不生成）时静默跳过，
   * 不影响知识图谱初始化流程。
   */
  async function removeCodegraphGitignoreException(rootPath: string) {
    const gitignorePath = path.join(rootPath, '.codegraph', '.gitignore')
    let content: string

    try {
      content = await fs.readFile(gitignorePath, 'utf8')
    } catch (error) {
      // 某些版本的 codegraph 可能不会生成该文件，不影响初始化流程。
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
      throw error
    }

    const cleanedContent = content.replace(/^[ \t]*!\.gitignore[ \t]*(?:\r?\n|$)/gm, '')
    if (cleanedContent !== content) {
      await fs.writeFile(gitignorePath, cleanedContent, 'utf8')
    }
  }

  async function runBothProjectGraphCommands(
    rootPath: string,
    commands: Array<{ name: string; command: string }>,
    action: string,
    hasCodegraphConfig: boolean,
    signal?: AbortSignal,
  ) {
    const results = await Promise.allSettled(
      commands.map(async ({ name, command }) => {
        try {
          if (signal?.aborted) throw new Error(CODEGRAPH_CANCELLED_MESSAGE)
          // codegraph 不等待 Python MCP 安装；code-review-graph 仅等待自身可用后再执行。
          if (name === 'code-review-graph') await ensureCodeReviewGraphAvailable()
          // 必须等待命令真正跑完：初始化时 `.codegraph/.gitignore` 是 codegraph init 写出来的，
          // 不等它结束就去删例外行，文件可能还没生成，删除会落空。
          await runProjectCodegraphCommand(rootPath, command, action, signal)
          // 仅首次初始化（项目原本没有 .codegraph 目录）时才清理例外行：
          // codegraph init 写出的 .gitignore 里带 `!.gitignore`，会让该文件作为待提交文件
          // 出现在 Git 面板里；去掉这一行后 `*` 仍然忽略整个目录。
          if (name === 'codegraph' && !hasCodegraphConfig) {
            await removeCodegraphGitignoreException(rootPath)
          }
          return name
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          throw new Error(`${name}${action}失败：${detail}`)
        }
      }),
    )
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason instanceof Error ? result.reason.message : String(result.reason))
    if (failures.length) {
      // 用户取消时两个子任务都会以中止收尾，统一回一条「已取消」而不是拼接两条失败详情。
      if (signal?.aborted) throw new Error(CODEGRAPH_CANCELLED_MESSAGE)
      throw new Error(failures.join('\n'))
    }
  }

  ipcMain.handle('bridge:generate-project-codegraph', async (_, rootPath: string) => {
    const [hasCodegraphConfig, hasCodeReviewGraph] = await Promise.all([
      codegraphConfigExists(rootPath),
      codeReviewGraphExists(rootPath),
    ])
    if (hasCodegraphConfig && hasCodeReviewGraph) {
      throw new Error('当前项目已存在知识图谱，请点击“更新双图谱”同步最新内容，不要重复初始化。')
    }
    if (activeCodegraphRuns.has(rootPath)) {
      throw new Error('当前项目已有知识图谱任务进行中，请等待完成或取消后再试。')
    }

    const controller = new AbortController()
    activeCodegraphRuns.set(rootPath, controller)
    try {
      await runBothProjectGraphCommands(rootPath, [
        {
          name: 'codegraph',
          command: CODEGRAPH_INIT_COMMAND,
        },
        {
          name: 'code-review-graph',
          command: CODE_REVIEW_GRAPH_INIT_COMMAND,
        },
      ], '初始化', hasCodegraphConfig, controller.signal)
    } finally {
      if (activeCodegraphRuns.get(rootPath) === controller) activeCodegraphRuns.delete(rootPath)
    }
  })

  ipcMain.handle('bridge:sync-project-codegraph', async (_, rootPath: string) => {
    const hasCodegraphConfig = await codegraphConfigExists(rootPath)
    if (activeCodegraphRuns.has(rootPath)) {
      throw new Error('当前项目已有知识图谱任务进行中，请等待完成或取消后再试。')
    }

    const controller = new AbortController()
    activeCodegraphRuns.set(rootPath, controller)
    try {
      await runBothProjectGraphCommands(rootPath, [
        { name: 'codegraph', command: CODEGRAPH_SYNC_COMMAND },
        { name: 'code-review-graph', command: CODE_REVIEW_GRAPH_SYNC_COMMAND },
      ], '更新', hasCodegraphConfig, controller.signal)
    } finally {
      if (activeCodegraphRuns.get(rootPath) === controller) activeCodegraphRuns.delete(rootPath)
    }
  })

  // 取消指定项目正在进行的双知识图谱任务：中止两个子命令（进程树会被 kill）。
  // 没有进行中的任务时返回 false，不视为错误。
  ipcMain.handle('bridge:cancel-project-codegraph', async (_, rootPath: string) => {
    const controller = activeCodegraphRuns.get(rootPath)
    if (!controller) return false
    controller.abort()
    return true
  })

  ipcMain.handle('bridge:open-file-path', async (_, payload: { rootPath: string; filePath: string; app: OpenFileApp }) => {
    const filePath = payload.filePath.trim()
    if (!filePath) return

    const rootPath = payload.rootPath.trim()
    const targetPath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(rootPath || process.cwd(), filePath)

    const stat = await fs.stat(targetPath)
    if (!stat.isFile()) return

    // Windows：没有 `open -a`，按 appId 走 Windows 实现（渲染层已隐藏 xcode / iterm）。
    if (IS_WINDOWS) {
      await openPathWithWindowsApp(payload.app, targetPath)
      return
    }

    const appName = FILE_APP_NAMES[payload.app]
    if (!appName) return

    // 注意：这里用 `open -a` 直接拉起编辑器，不依赖命令行 CLI，因此不做 CLI 校验，
    // 避免用户只是「打开文件」就被拦截。依赖 CLI 定位行号的入口见 bridge:open-file-at-line。
    if ((payload.app === 'vscode' || payload.app === 'cursor') && rootPath) {
      await openFileWithProjectFirst(appName, rootPath, targetPath)
      return
    }

    await openWithMacApp(appName, targetPath)
  })

  ipcMain.handle('bridge:open-html-file', async (_, payload: { rootPath?: string; filePath?: string; name?: string }) => {
    const rootPath = payload.rootPath?.trim() || ''
    const fileReference = payload.filePath?.trim() || ''
    const fileName = payload.name?.trim() || ''

    let targetPath = ''
    let targetUrl = ''
    if (/^file:/i.test(fileReference)) {
      const parsedUrl = new URL(fileReference)
      if (parsedUrl.protocol !== 'file:') throw new Error('HTML 文件地址必须是 file:// 路径')
      targetPath = fileURLToPath(parsedUrl)
      targetUrl = parsedUrl.toString()
    } else if (fileReference) {
      targetPath = path.isAbsolute(fileReference)
        ? fileReference
        : path.resolve(rootPath || process.cwd(), fileReference)
      targetUrl = pathToFileURL(targetPath).toString()
    } else if (fileName) {
      // 兼容旧会话：旧版本只保存了附件名称，没有保存原始路径。
      // 这里只在已有文件位置中查找，不创建临时文件，也不写入 data 内容。
      const candidates = [
        path.isAbsolute(fileName) ? fileName : '',
        rootPath ? path.resolve(rootPath, fileName) : '',
        path.join(app.getPath('downloads'), path.basename(fileName)),
      ].filter(Boolean)
      const existing = await Promise.all(candidates.map(async (candidate) => {
        const stat = await fs.stat(candidate).catch(() => null)
        return stat?.isFile() ? candidate : null
      }))
      targetPath = existing.find((candidate): candidate is string => Boolean(candidate)) || ''
      if (targetPath) targetUrl = pathToFileURL(targetPath).toString()
    }

    if (!targetPath) throw new Error('HTML 文件没有可打开的本地路径')
    const sourceStat = await fs.stat(targetPath).catch(() => null)
    if (!sourceStat?.isFile()) throw new Error(`HTML 文件不存在：${targetPath}`)

    console.log('targetUrl', targetUrl, pathToFileURL(targetPath).toString())
      
    await shell.openExternal(targetUrl || pathToFileURL(targetPath).toString())
  })

  ipcMain.handle('bridge:open-file-at-line', async (event, payload: { rootPath: string; filePath: string; line: number; app: EditorCliApp }) => {
    const filePath = payload.filePath.trim()
    if (!filePath) return

    const rootPath = payload.rootPath.trim()
    const targetPath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(rootPath || process.cwd(), filePath)

    const stat = await fs.stat(targetPath)
    if (!stat.isFile()) return

    // Windows：VS Code / Cursor 的 CLI 在 Windows 上同样支持 `-g <file:line>`，
    // 但不能复用 macOS 的 POSIX 引号拼命令（会经 cmd.exe 失效），所以走独立实现。
    if (IS_WINDOWS) {
      await openEditorFileAtLineWindows(payload.app, targetPath, payload.line)
      return
    }

    // 统一收口校验：VS Code / Cursor 靠命令行 CLI（code / cursor）定位到指定行，
    // CLI 缺失时先提示用户安装，再抛出可读错误，避免调用方只拿到一句静默失败。
    // 校验放在拉起编辑器之前：缺 CLI 时不必先把编辑器窗口打开。
    await ensureEditorCliAvailable(payload.app, event.sender)

    const appName = FILE_APP_NAMES[payload.app]
    await activateEditorProject(appName, rootPath)
    await openEditorFileAtLine(
      payload.app,
      targetPath,
      payload.line,
      rootPath || path.dirname(targetPath),
      event.sender,
    )
  })

  ipcMain.handle('bridge:resolve-selection-file', async (_, payload: { rootPath: string; selection: string }) => {
    return resolveSelectionFile(payload.rootPath, payload.selection)
  })

  ipcMain.handle('bridge:reveal-file-in-finder', async (_, payload: { rootPath: string; filePath: string }) => {
    const filePath = payload.filePath.trim()
    if (!filePath) return

    const rootPath = payload.rootPath.trim()
    const targetPath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(rootPath || process.cwd(), filePath)

    const stat = await fs.stat(targetPath)
    if (!stat.isFile()) return

    const error = await shell.showItemInFolder(targetPath)
    if (error) throw new Error(error)
  })

  ipcMain.handle('bridge:reveal-in-finder', async (_, payload: { path: string }) => {
    const targetPath = (payload?.path || '').trim()
    if (!targetPath || !path.isAbsolute(targetPath)) return
    const stat = await fs.stat(targetPath).catch(() => null)
    if (!stat) return
    // 新版 Electron 的 showItemInFolder 返回 void（无失败回调），调用即完成，不做错误判定。
    shell.showItemInFolder(targetPath)
  })

  ipcMain.handle('bridge:open-local-path', async (_, payload: { path: string }) => {
    const targetPath = (payload?.path || '').trim()
    if (!targetPath || !path.isAbsolute(targetPath)) return
    const stat = await fs.stat(targetPath).catch(() => null)
    if (!stat) throw new Error('路径不存在')
    const error = await shell.openPath(targetPath)
    if (error) throw new Error(error)
  })

  /**
   * 用系统默认程序打开一个本地文件。
   *
   * 给「文档助手」的附件预览用：文档窗口没有项目侧栏的文件解析 Tab，
   * 附件又是本地文件，交给系统默认程序打开最直接（与 macOS 双击一致）。
   */
  ipcMain.handle('bridge:open-with-default-app', async (_, payload: { filePath: string }) => {
    const targetPath = payload?.filePath?.trim()
    if (!targetPath) return
    const stat = await fs.stat(targetPath).catch(() => null)
    if (!stat?.isFile()) throw new Error('文件不存在或不是普通文件')
    const error = await shell.openPath(targetPath)
    if (error) throw new Error(error)
  })

  ipcMain.handle('bridge:pick-directory', async (event, defaultPath?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const result = await dialog.showOpenDialog(win ?? undefined, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: defaultPath?.trim() || undefined,
    })
    if (result.canceled || !result.filePaths[0]) return null
    return result.filePaths[0]
  })

  ipcMain.handle(
    'bridge:pick-file',
    async (event, options?: { defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      const result = await dialog.showOpenDialog(win ?? undefined, {
        properties: ['openFile'],
        defaultPath: options?.defaultPath?.trim() || undefined,
        filters: options?.filters,
      })
      if (result.canceled || !result.filePaths[0]) return null
      return result.filePaths[0]
    },
  )

  ipcMain.handle('bridge:save-file', async (event, payload: { name: string; mimeType: string; data: string }) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const ext = payload.mimeType.split('/')[1] || 'bin'
    const defaultName = payload.name.includes('.') ? payload.name : `${payload.name}.${ext}`

    const result = await dialog.showSaveDialog(win ?? undefined, {
      defaultPath: defaultName,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    })

    if (result.canceled || !result.filePath) return false

    await fs.writeFile(result.filePath, Buffer.from(payload.data, 'base64'))
    return true
  })

  ipcMain.handle('bridge:copy-image', async (_, payload: { mimeType: string; data: string }) => {
    const buffer = Buffer.from(payload.data, 'base64')
    const image = nativeImage.createFromBuffer(buffer)
    if (image.isEmpty()) throw new Error('Image conversion failed')
    clipboard.writeImage(image)
    return true
  })

  ipcMain.handle('bridge:copy-text', async (_, text: string) => {
    clipboard.writeText(String(text ?? ''))
    return true
  })

  ipcMain.handle('bridge:save-markdown-image', async (_, payload: { name?: string; mimeType: string; data: string }) => {
    const extFromMime = payload.mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png'
    const safeBaseName = (payload.name || 'markdown-image')
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/[^a-z0-9._-]+/gi, '-')
      .replace(/^-+|-+$/g, '') || 'markdown-image'
    const filename = `${Date.now()}-${safeBaseName}.${extFromMime}`
    const dir = getMarkdownImagesDir()
    const filePath = path.join(dir, filename)
    await fs.writeFile(filePath, Buffer.from(payload.data, 'base64'))
    const urlPath = filename.split(path.sep).map(encodeURIComponent).join('/')
    const url = `forge-markdown-image://local/${urlPath}`
    return {
      path: filePath,
      url,
      markdown: `![${safeBaseName}](${url})`,
    }
  })

  /**
   * 保存「文档」正文粘贴 / 拖入的图片到 ~/document-images（开发环境 ~/8-forge-ai-dev/document-images）。
   *
   * 与 `bridge:save-markdown-image` 是同一套落盘策略（时间戳前缀 + 文件名清洗），
   * 只把根目录与 URL 协议换成文档自己的那一份，因此两边的图片不会互相覆盖，
   * 渲染层也能按协议名区分来源。
   */
  ipcMain.handle('bridge:save-document-image', async (_, payload: { name?: string; mimeType: string; data: string }) => {
    const extFromMime = payload.mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png'
    const safeBaseName = (payload.name || 'document-image')
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/[^a-z0-9._-]+/gi, '-')
      .replace(/^-+|-+$/g, '') || 'document-image'
    const filename = `${Date.now()}-${safeBaseName}.${extFromMime}`
    const dir = getDocumentImagesDir()
    const filePath = path.join(dir, filename)
    await fs.writeFile(filePath, Buffer.from(payload.data, 'base64'))
    const urlPath = filename.split(path.sep).map(encodeURIComponent).join('/')
    const url = `forge-document-image://local/${urlPath}`
    return {
      path: filePath,
      // 目录名单独回传：渲染层的提示要明确「存到哪」，而不只是「存好了」。
      dir: path.basename(dir),
      url,
      markdown: `![${safeBaseName}](${url})`,
    }
  })

  // 列出项目工作区目录（slash 命令文件选择器用），仅允许访问 rootPath 内部。
  ipcMain.handle('bridge:list-workspace-directory', async (_, payload: { rootPath: string; relativePath?: string }) => {
    const root = path.resolve(payload.rootPath?.trim() || '')
    if (!root) throw new Error('工作区根路径不能为空')
    const rawRel = payload.relativePath?.trim() || ''
    const target = path.resolve(root, rawRel)
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      throw new Error('路径超出工作区范围')
    }
    const stat = await fs.stat(target).catch(() => null)
    if (!stat) throw new Error('目录不存在')
    if (!stat.isDirectory()) throw new Error('目标不是目录')

    const entries = await fs.readdir(target, { withFileTypes: true })
    const ignored = new Set(['.git', 'node_modules', 'dist', 'dist-electron', 'release', 'coverage', '.next', '.nuxt', '.cache'])
    const items = entries
      .filter((entry) => !ignored.has(entry.name) && !entry.name.startsWith('.'))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
        return a.name.localeCompare(b.name)
      })
      .map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
        absolutePath: path.join(target, entry.name),
      }))
    return {
      rootPath: root,
      path: target,
      relativePath: target === root ? '' : path.relative(root, target),
      items,
    }
  })

  // 读取工作区内某个文件为附件（slash 命令文件选择器选中后加入输入框）。
  ipcMain.handle('bridge:read-workspace-file-attachment', async (_, payload: { rootPath: string; relativePath: string }) => {
    const root = path.resolve(payload.rootPath?.trim() || '')
    if (!root) throw new Error('工作区根路径不能为空')
    const target = path.resolve(root, payload.relativePath?.trim() || '')
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new Error('路径超出工作区范围')
    }
    return readProjectFileAttachment(root, path.relative(root, target))
  })

  // 代码编辑器读取工作区文本文件内容。
  ipcMain.handle('bridge:read-workspace-file-text', async (_, payload: { rootPath: string; relativePath: string }) => {
    const root = path.resolve(payload.rootPath?.trim() || '')
    if (!root) return { ok: false, error: '工作区根路径不能为空', content: '', relativePath: '', size: 0 }
    const target = path.resolve(root, payload.relativePath?.trim() || '')
    if (!target.startsWith(`${root}${path.sep}`)) {
      return { ok: false, error: '路径超出工作区范围', content: '', relativePath: payload.relativePath, size: 0 }
    }
    const relativePath = path.relative(root, target)
    try {
      const stat = await fs.stat(target)
      if (!stat.isFile()) return { ok: false, error: `Not a file: ${relativePath}`, content: '', relativePath, size: 0 }
      const raw = await fs.readFile(target, 'utf-8')
      const content = raw.replace(/^\uFEFF/, '')
      return { ok: true, content, relativePath, size: stat.size }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), content: '', relativePath, size: 0 }
    }
  })

  // 代码编辑器写回工作区文本文件内容。
  ipcMain.handle('bridge:write-workspace-file-text', async (_, payload: { rootPath: string; relativePath: string; content: string }) => {
    const root = path.resolve(payload.rootPath?.trim() || '')
    if (!root) return { ok: false, error: '工作区根路径不能为空', relativePath: payload.relativePath }
    const target = path.resolve(root, payload.relativePath?.trim() || '')
    if (!target.startsWith(`${root}${path.sep}`)) {
      return { ok: false, error: '路径超出工作区范围', relativePath: payload.relativePath }
    }
    const relativePath = path.relative(root, target)
    try {
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, String(payload.content ?? ''), 'utf-8')
      return { ok: true, relativePath }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), relativePath }
    }
  })
}

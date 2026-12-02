import {
  app,
  globalShortcut,
  Menu,
  net,
  protocol,
  session,
  type MenuItemConstructorOptions,
} from 'electron'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { registerBridgeHandlers } from '../bridge/register'
import { flushRendererEvents, wireRuntimeIpcPublisher } from '../agents/runtime/recorder'
import {
  ensureAppRootDir,
  getAgentsDir,
  getAppDirName,
  getCurrentTempDataDir,
  getDocumentImagesDir,
  getMarkdownImagesDir,
  getRequirementAttachmentsRootDir,
  getTempDataDir,
  isDocumentOnly,
  isGitTreeOnly,
  isProductionRuntime,
  isTempInstance,
  removeLegacyAgentLogsDir,
  sanitizeRequirementAttachmentId,
} from '../app/paths'
import { LOG_RETENTION_DAYS } from '../app/log-retention'
import { SUPPORTS_SCREENSHOT, SUPPORTS_SELECTION_TRANSLATE } from '../app/platform'
import { pruneSqliteModelLogs } from '../agents/model-log-db'
import { compactAgentDataOnStartup } from '../agents/runtime/data-compact'
import { agentService } from '../agents/service'
import { flushRuntimeEventWriter, recoverInterruptedDatabaseSwap } from '../agents/sql-DB/session-db'
import { cleanupPendingRemovals, migrateLegacyDocumentsDatabase, onSqliteRemovalCompleted } from '../agents/sql-DB/db-path'
import { recoverInterruptedDataRestore } from '../app/data-backup'
import {
  MUSIC_FILE_PROTOCOL,
  resolveMusicFileUrl,
} from '../music/music-files'
import { disposeMcpService } from '../agents/mcp-service'
import { disposeWebviewControl, getWebviewControlDiagnostics } from '../agents/tools/webview-control'
import { scheduledTaskService } from '../scheduled-tasks/service'
import {
  configureScreenshotRuntime,
  disposeScreenshotRuntime,
  isTranslateFeatureEnabled,
  SCREENSHOT_ACCELERATOR,
  SCROLL_CAPTURE_ACCELERATOR,
  SELECTION_ACCELERATOR,
  triggerScrollCapture,
  triggerScreenshotCapture,
  triggerSelectionTranslate,
} from '../screenshot/service'
import {
  createMainWindow,
  focusFirstAppWindow,
  getAllAppWindows,
  isAppQuitting,
  DOCUMENT_IMAGE_PROTOCOL,
  MARKDOWN_IMAGE_PROTOCOL,
  REQUIREMENT_ATTACHMENT_PROTOCOL,
  requestCloseAllWindows,
  setAppQuitting,
} from './window-manager'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// The built directory structure
//
// ├─┬ dist-electron
// │ ├─┬ main
// │ │ └── index.js    > Electron-Main
// │ └─┬ preload
// │   └── index.mjs   > Preload-Scripts
// ├─┬ dist
// │ └── index.html    > Electron-Renderer
//
process.env.APP_ROOT = path.join(__dirname, '../..')

export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')
export const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL

// 临时实例（从主实例“打开新窗口”新起的独立进程）使用独立临时数据目录，
// 与主实例完全隔离（SQLite、session、MCP 等互不冲突）；主实例维持原路径。
if (isTempInstance()) {
  app.setPath('userData', getTempDataDir())
} else if (!isProductionRuntime()) {
  app.setPath('userData', path.join(app.getPath('appData'), getAppDirName()))
}

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, 'public')
  : RENDERER_DIST

// Disable GPU Acceleration for Windows 7
if (process.platform === 'win32' && os.release().startsWith('6.1')) {
  app.disableHardwareAcceleration()
}

// Set application name for Windows 10+ notifications
if (process.platform === 'win32') app.setAppUserModelId(app.getName())

// 主实例保持全局单实例锁；临时实例是独立进程，必须跳过该锁，
// 否则会被主实例的 requestSingleInstanceLock 拦截并直接退出。
if (!isTempInstance() && !app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

const preload = path.join(__dirname, '../preload/index.mjs')
const indexHtml = path.join(RENDERER_DIST, 'index.html')
const loadingHtml = path.join(process.env.VITE_PUBLIC, 'loading.html')
const STARTUP_LOG_CLEANUP_DELAY_MS = 5_000

protocol.registerSchemesAsPrivileged([
  {
    scheme: MARKDOWN_IMAGE_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    scheme: DOCUMENT_IMAGE_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    /*
     * 需求附件的图片协议：`forge-requirement-attachment://local/<需求 id>/<文件名>`。
     *
     * 附件本体是磁盘上的真实文件（不存 base64 进库），图片要能 `<img src>` 直接渲染就必须
     * 有一条自己的协议；与 forge-document-image 同构，只是根目录换成
     * `requirement-attachments/` 并且**多一层需求 id**（需求之间要隔离）。
     */
    scheme: REQUIREMENT_ATTACHMENT_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    /* 「我的音乐」本地音频：`forge-music://local/<文件名>`（见 music/music-files.ts） */
    scheme: MUSIC_FILE_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      // 音频元素会带着 Range 头来取片段，`stream` 让协议响应按流式处理，
      // 拖动进度条时不会把整个文件读进内存。
      stream: true,
    },
  },
])

registerBridgeHandlers()
// 上次「导入所有数据」若在替换途中中断，先把保留的旧数据搬回来
// （必须在任何代码打开本地库之前执行，否则会对着半套数据建库）。
recoverInterruptedDataRestore()
wireRuntimeIpcPublisher()

function configureLocalMarkdownImageProtocol() {
  protocol.handle(MARKDOWN_IMAGE_PROTOCOL, (request) => {
    const requestUrl = new URL(request.url)
    const relativePath = decodeURIComponent(
      requestUrl.pathname.replace(/^\/+/, ''),
    )
    const baseDir = path.resolve(getMarkdownImagesDir())
    const filePath = path.resolve(baseDir, relativePath)
    if (filePath !== baseDir && !filePath.startsWith(`${baseDir}${path.sep}`)) {
      return new Response('Forbidden', { status: 403 })
    }
    return net.fetch(pathToFileURL(filePath).toString())
  })
}

/**
 * 文档正文图片协议（`forge-document-image://local/<文件名>`）。
 *
 * 与 `forge-markdown-image` 完全同构，只换根目录：两者都做「路径必须落在自己那一层
 * 目录内」的校验，因此 `../../` 之类的越权路径拿不到任何目录外的文件。
 */
function configureLocalDocumentImageProtocol() {
  protocol.handle(DOCUMENT_IMAGE_PROTOCOL, (request) => {
    const requestUrl = new URL(request.url)
    const relativePath = decodeURIComponent(
      requestUrl.pathname.replace(/^\/+/, ''),
    )
    const baseDir = path.resolve(getDocumentImagesDir())
    const filePath = path.resolve(baseDir, relativePath)
    if (filePath !== baseDir && !filePath.startsWith(`${baseDir}${path.sep}`)) {
      return new Response('Forbidden', { status: 403 })
    }
    return net.fetch(pathToFileURL(filePath).toString())
  })
}

/**
 * 需求附件图片协议（`forge-requirement-attachment://local/<需求 id>/<文件名>`）。
 *
 * 与上面两个图片协议同构，但多一层目录：需求 id 与文件名两段都做校验，
 * 最终文件路径必须落在 `requirement-attachments/<需求 id>/` 之内。
 *
 * 只给图片用（非图片附件渲染层不会请求这条协议），但这里不按扩展名限制 ——
 * 限制交给写入口（addRequirementAttachment 只写合法文件名），读侧保持简单。
 */
function configureLocalRequirementAttachmentProtocol() {
  protocol.handle(REQUIREMENT_ATTACHMENT_PROTOCOL, (request) => {
    const requestUrl = new URL(request.url)
    const relativePath = decodeURIComponent(
      requestUrl.pathname.replace(/^\/+/, ''),
    )
    const segments = relativePath.split('/').filter(Boolean)
    if (segments.length !== 2) return new Response('Forbidden', { status: 403 })
    const requirementId = sanitizeRequirementAttachmentId(segments[0])
    const fileName = segments[1]
    const baseDir = path.resolve(getRequirementAttachmentsRootDir(), requirementId)
    const filePath = path.resolve(baseDir, fileName)
    if (!filePath.startsWith(`${baseDir}${path.sep}`)) {
      return new Response('Forbidden', { status: 403 })
    }
    return net.fetch(pathToFileURL(filePath).toString())
  })
}

/**
 * 「我的音乐」本地音频协议（`forge-music://local/<文件名>`）。
 *
 * 与上面两个图片协议同构，差别只在于：
 *  - 根目录是 `<应用根目录>/music/`；
 *  - 参数是**文件名**而不是任意相对路径（`resolveMusicFileUrl` 只认单层文件名），
 *    因此 `../` 之类的越权写法在解析阶段就被拒掉，不需要再比对前缀；
 *  - 用户手填的 http 地址不走这里（渲染层原样用作 src），协议只服务本地副本。
 *
 * 文件不存在时返回 404 而不是抛错：这样 `<audio>` 会触发 error 事件，
 * 界面能提示「文件已丢失」，而不是让整个播放器卡住。
 */
function configureLocalMusicProtocol() {
  protocol.handle(MUSIC_FILE_PROTOCOL, (request) => {
    const filePath = resolveMusicFileUrl(request.url)
    if (!filePath) return new Response('Forbidden', { status: 403 })
    if (!fs.existsSync(filePath)) return new Response('Not found', { status: 404 })
    return net.fetch(pathToFileURL(filePath).toString(), { headers: request.headers })
  })
}

function configureRendererPermissions() {
  /**
   * 允许的权限白名单。
   *
   * `clipboard-sanitized-write` 必须放行，否则渲染层的复制按钮全部失效。
   *
   * 这条是实测出来的：
   * 截图浮层的「复制」按钮用 `navigator.clipboard.writeText()`，在生产配置下必然失败：
   *
   *   navigator.permissions.query({name:'clipboard-write'}) → denied
   *   writeText → NotAllowedError: Write permission denied.
   *   而同一时刻主进程 `clipboard.writeText` 成功
   *
   * 换成「记录被询问的权限名 + 沿用原判定」再复现一次，抓到的请求是：
   *   permission = "clipboard-sanitized-write"（走的是 request handler）
   * 只额外放行这一个权限后，同一次会话里 writeText 立刻变成 ok —— 根因确认。
   *
   * 影响面不止截图浮层：会话历史、门户页等直接用 `navigator.clipboard.writeText`
   * 的地方同样被这条一刀切拒掉（AgentPanel 之所以看起来正常，是因为它自带
   * execCommand 兜底）。
   *
   * 另外注意判定次序是「① 文档是否聚焦 → ② 权限检查」：若浮层不是 key window，
   * 报的会是 `Document is not focused`，与权限无关（见 window.ts 的焦点守卫）。
   */
  const allowedPermissions = new Set(['notifications', 'clipboard-sanitized-write'])
  session.defaultSession.setPermissionRequestHandler(
    (_webContents, permission, callback) => {
      callback(allowedPermissions.has(permission))
    },
  )
  session.defaultSession.setPermissionCheckHandler(
    (_webContents, permission) => allowedPermissions.has(permission),
  )
}

function configureApplicationMenu() {
  if (!isProductionRuntime()) return

  const currentMenu = Menu.getApplicationMenu()
  if (!currentMenu) return

  const filteredTemplate: MenuItemConstructorOptions[] = currentMenu.items
    .map((item) => {
      const submenu = item.submenu?.items
        .filter(
          (submenuItem) =>
            submenuItem.role?.toLowerCase() !== 'reload' &&
            submenuItem.role?.toLowerCase() !== 'forcereload' &&
            submenuItem.role?.toLowerCase() !== 'toggledevtools',
        )
        .map((submenuItem) => {
          if (submenuItem.type === 'separator') {
            return { type: 'separator' } as MenuItemConstructorOptions
          }
          return { role: submenuItem.role } as MenuItemConstructorOptions
        })

      return {
        label: item.label,
        submenu,
      }
    })
    .filter(
      (item): item is { label: string; submenu: MenuItemConstructorOptions[] } =>
        Boolean(item.submenu?.length),
    )

  Menu.setApplicationMenu(Menu.buildFromTemplate(filteredTemplate))
}

function runPrimaryWindowStartupTask() {
  try {
    compactAgentDataOnStartup()
  } finally {
    scheduledTaskService.start()
  }
}

/**
 * 启动时把旧位置的「文档」库搬进 agents/sql-DB（升级平滑迁移）。
 *
 * 放在 main 而不是文档模块：文档模块只在打开文档窗口时才加载，若迁移挂在那边，
 * 用户升级后不打开文档窗口就永远迁不动（旧位置一直留着那份库）；而且两个窗口同时
 * 首次打开时还有并发搬同一份文件的风险。这里是一次性的、任何一个实例启动都会执行的时机。
 *
 * 迁移本身不打开数据库，只做文件搬移 + 清理旧文件；失败只记日志，不阻塞启动
 * （打开文档库时 resolveDocumentsDbPath 还会再兜一次）。
 */
function migrateDocumentsDatabaseOnStartup() {
  try {
    const result = migrateLegacyDocumentsDatabase()
    if (result.migrated) {
      console.log(`[8-forge-ai] migrated documents database: ${result.from} -> ${result.to}`)
    }
  } catch (error) {
    console.warn('[8-forge-ai] failed to migrate legacy documents database:', error)
  }
}

function buildRendererUrl(devServerUrl: string | undefined, indexHtml: string) {
  // git-tree 独享实例：在 URL 上追加唯一参数，渲染层据此默认进入 git-tree 模块并隐藏其余模块。
  if (isGitTreeOnly()) {
    const base = devServerUrl || `file://${indexHtml}`
    const separator = base.includes('?') ? '&' : '?'
    return `${base}${separator}forge_mode=git-tree-only`
  }
  // 文档独享实例：同理，默认进入文档模块并隐藏其余模块。
  if (isDocumentOnly()) {
    const base = devServerUrl || `file://${indexHtml}`
    const separator = base.includes('?') ? '&' : '?'
    return `${base}${separator}forge_mode=document-only`
  }
  return devServerUrl || `file://${indexHtml}`
}

function openPrimaryWindow() {
  createMainWindow({
    preload,
    rendererUrl: buildRendererUrl(VITE_DEV_SERVER_URL, indexHtml),
    indexHtml,
    loadingHtml,
    publicDir: process.env.VITE_PUBLIC || RENDERER_DIST,
    // openDevTools: Boolean(VITE_DEV_SERVER_URL),
    openDevTools: false,
    startupTask: runPrimaryWindowStartupTask,
  })
}

/**
 * 注册截图全局快捷键。
 *
 * 只用「渲染层也支持的实体键 + 真实修饰键」组合：Electron 的 `globalShortcut`
 * 不接受 `Fn` 作修饰键（`'Fn'` → conversion failure），而 `'Fn+S'` 会被静默降级成
 * 裸 `S`（实测注册后 `isRegistered('S')` 为 true），等于让全系统敲 S 都触发截图。
 * 因此这里用 `⌘⇧S`，注册结果与 `isRegistered` 一致、可信。
 *
 * 注册失败（被别的应用占用）不阻塞启动：截图仍可通过 `screenshot:capture` 调用，
 * 只是少了快捷键入口，记一条日志即可。
 *
 * ── 单模块独立实例（G / D 图标拉起的那两个进程）不注册 ──────────────────
 * 见 `isTranslateFeatureEnabled` 的实测说明：`globalShortcut` 在多进程下**不互斥**，
 * 系统会把同一次 ⌘⇧S 广播给所有注册过的进程。独立 git-tree / 文档窗口注册一遍，
 * 就等于主实例按一次、两个进程各跑一次截图链路。
 * 因此这里整体跳过 —— 这两个功能只由主实例提供。
 */
function registerScreenshotShortcut() {
  // 截图链路整块依赖 macOS 专有途径（screencapture / CGEventTap / osascript），
  // Windows 上没有实现，注册这个快捷键只会让用户按下去毫无反应。
  if (!SUPPORTS_SCREENSHOT) {
    console.log('[8-forge-ai] skip screenshot shortcut: unsupported on this platform')
    return
  }
  if (!isTranslateFeatureEnabled()) {
    console.log('[8-forge-ai] skip screenshot shortcut: screenshot/selection translate disabled in this instance')
    return
  }
  try {
    const registered = globalShortcut.register(SCREENSHOT_ACCELERATOR, () => {
      void triggerScreenshotCapture()
    })
    if (!registered) {
      console.warn(`[8-forge-ai] failed to register screenshot shortcut: ${SCREENSHOT_ACCELERATOR}`)
    }
  } catch (error) {
    console.warn('[8-forge-ai] failed to register screenshot shortcut:', error)
  }
}

/**
 * 注册滚动截屏的全局快捷键（⌘⇧C）。
 *
 * 与截图快捷键同一个理由放在主进程：`globalShortcut` 只在主进程可用，而且这条链路
 * 需要在**任何应用**里都能触发（用户要截的是别的应用里的长页面）。
 *
 * 注册失败不阻塞启动：滚动截屏还有会话区那个按钮入口，只是少了快捷键这一条。
 * 单模块独立实例（G / D 图标拉起的进程）同样跳过 —— 判据与理由与截图那条一致：
 * `globalShortcut` 在多进程下不互斥，多注册一次就会一个按键跑两条链路。
 */
function registerScrollCaptureShortcut() {
  // 与截图同源（滚动截屏复用同一套捕获机制），平台不支持时无需注册。
  if (!SUPPORTS_SCREENSHOT) {
    console.log('[8-forge-ai] skip scroll capture shortcut: unsupported on this platform')
    return
  }
  if (!isTranslateFeatureEnabled()) {
    console.log('[8-forge-ai] skip scroll capture shortcut: disabled in this instance')
    return
  }
  try {
    const registered = globalShortcut.register(SCROLL_CAPTURE_ACCELERATOR, () => {
      void triggerScrollCapture()
    })
    if (!registered) {
      console.warn(`[8-forge-ai] failed to register scroll capture shortcut: ${SCROLL_CAPTURE_ACCELERATOR}`)
    }
  } catch (error) {
    console.warn('[8-forge-ai] failed to register scroll capture shortcut:', error)
  }
}

/**
 * 注册划词翻译的全局快捷键（⌥F）。
 *
 * 与截图快捷键同一个理由放在主进程：`globalShortcut` 只在主进程可用，而且它需要
 * 在**任何应用**里都生效（用户是在浏览器 / 终端 / 文档里选中文字）。
 *
 * 注册失败同样不阻塞启动：划词翻译还可以通过 `screenshot:selection` 这条 IPC 触发，
 * 只是少了快捷键这一条。⌥F 相对容易被输入法 / 别的常驻工具占用，因此这条日志要写清楚
 * 是哪个加速键没注册上。
 *
 * 单模块独立实例同样跳过，判据与理由与截图那条一致（见 `registerScreenshotShortcut`）。
 */
function registerSelectionShortcut() {
  // 划词翻译依赖 macOS 辅助功能（AX）API 读取其它应用的选中文字，平台不支持时跳过。
  if (!SUPPORTS_SELECTION_TRANSLATE) {
    console.log('[8-forge-ai] skip selection shortcut: unsupported on this platform')
    return
  }
  if (!isTranslateFeatureEnabled()) {
    console.log('[8-forge-ai] skip selection shortcut: screenshot/selection translate disabled in this instance')
    return
  }
  try {
    const registered = globalShortcut.register(SELECTION_ACCELERATOR, () => {
      void triggerSelectionTranslate()
    })
    if (!registered) {
      console.warn(`[8-forge-ai] failed to register selection shortcut: ${SELECTION_ACCELERATOR}`)
    }
  } catch (error) {
    console.warn('[8-forge-ai] failed to register selection shortcut:', error)
  }
}

function installCrashDiagnostics() {
  app.on('child-process-gone', (_event, details) => {
    console.error('[8-forge-ai] child process gone:', details)
  })

  app.on('web-contents-created', (_event, webContents) => {
    webContents.on('render-process-gone', (_renderEvent, details) => {
      console.error('[8-forge-ai] render process gone:', {
        webContentsId: webContents.id,
        details,
      })
    })
  })

  process.on('uncaughtException', (error) => {
    console.error('[8-forge-ai] uncaught exception:', error)
  })

  process.on('unhandledRejection', (reason) => {
    console.error('[8-forge-ai] unhandled rejection:', reason)
  })
}

function scheduleRuntimeHealthLog() {
  if (isProductionRuntime()) return
  setInterval(() => {
    console.info('[8-forge-ai] runtime health:', {
      memory: process.memoryUsage(),
      webview: getWebviewControlDiagnostics(),
    })
  }, 60_000)
}

function scheduleStartupLogCleanup() {
  setTimeout(() => {
    void (async () => {
      const removedSqliteRows = await pruneSqliteModelLogs(LOG_RETENTION_DAYS)
      if (removedSqliteRows > 0) {
        console.log(
          `[8-forge-ai] pruned SQLite model logs older than ${LOG_RETENTION_DAYS} days: `
          + `${removedSqliteRows} row(s)`,
        )
      }
    })().catch((error) => {
      console.warn('[8-forge-ai] failed to prune expired logs on startup:', error)
    })
  }, STARTUP_LOG_CLEANUP_DELAY_MS)
}

installCrashDiagnostics()

app.whenReady().then(() => {
  scheduleRuntimeHealthLog()
  configureApplicationMenu()
  configureRendererPermissions()
  configureLocalMarkdownImageProtocol()
  configureLocalDocumentImageProtocol()
  configureLocalRequirementAttachmentProtocol()
  configureLocalMusicProtocol()
  const appDataDir = ensureAppRootDir()
  const agentsDir = getAgentsDir()
  const removedLegacyAgentLogsDir = removeLegacyAgentLogsDir()
  // 上次「清除缓存」若在换库中途退出，这里先把现场修复（主库缺失则从备份搬回，
  // 并清理重建半成品）；必须发生在任何代码打开会话库之前。
  recoverInterruptedDatabaseSwap()
  // 上次「清除缓存」留下的待删除库文件（后台删除被中断 / 应用提前退出）在此兜底清理。
  cleanupPendingRemovals()
  // 旧版本把「文档」库放在应用数据根目录，启动时一次性搬进 agents/sql-DB（不打开库）。
  migrateDocumentsDatabaseOnStartup()
  // 「清除缓存」的后台删库收尾后，把最终释放结果回推给触发清理的窗口。
  onSqliteRemovalCompleted(() => agentService.handleCacheClearDiskReleased())
  process.env.APP_DATA_DIR = appDataDir
  console.log('[8-forge-ai] app directory:', appDataDir)
  console.log('[8-forge-ai] agents directory:', agentsDir)
  if (removedLegacyAgentLogsDir) {
    console.log('[8-forge-ai] removed legacy agents/logs directory')
  }
  openPrimaryWindow()
  scheduleStartupLogCleanup()
  // 截图链路需要 preload / index.html / dev server 三样路径，只有这里知道，
  // 注入后再注册 ⌘⇧S，两条入口（快捷键与 IPC）共用同一份运行时配置。
  configureScreenshotRuntime({
    preload,
    indexHtml,
    devServerUrl: VITE_DEV_SERVER_URL,
  })
  registerScreenshotShortcut()
  // 滚动截屏：⌘⇧C，边滚边抓帧拼长图（与 ⌘⇧S 互斥，见 service.ts 的 triggerScrollCapture）。
  registerScrollCaptureShortcut()
  // 划词翻译：⌥F 在任意应用里读取当前选中文字，拉起同款小卡片。
  registerSelectionShortcut()
})

app.on('before-quit', (event) => {
  const appWindows = getAllAppWindows()
  if (isAppQuitting() || !appWindows.length || !agentService.hasActiveRequests()) return
  event.preventDefault()
  requestCloseAllWindows()
})

app.on('will-quit', () => {
  // 全局快捷键必须显式注销：不注销时下一次启动注册会失败（旧注册还挂在系统上）。
  globalShortcut.unregisterAll()
  disposeScreenshotRuntime()
  // 进程退出前把缓冲的运行时事件强制落盘，避免流式过程中的事件丢失。
  try {
    flushRuntimeEventWriter()
  } catch (error) {
    console.warn('[8-forge-ai] failed to flush runtime events on quit:', error)
  }
  // 同时把还没到 flush 时间的增量事件下发到渲染层，避免最后一批文字滞留。
  try {
    flushRendererEvents()
  } catch (error) {
    console.warn('[8-forge-ai] failed to flush renderer events on quit:', error)
  }
  disposeWebviewControl()
  disposeMcpService()

  // 临时实例退出时清理其独立临时数据目录，主实例数据目录永不删除。
  if (isTempInstance()) {
    try {
      const tempDir = getCurrentTempDataDir()
      if (tempDir) {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    } catch (error) {
      console.warn('[8-forge-ai] failed to remove temp instance dir on quit:', error)
    }
  }
})

app.on('window-all-closed', () => {
  setAppQuitting(true)
  app.quit()
})

app.on('second-instance', () => {
  focusFirstAppWindow()
})

app.on('activate', () => {
  if (getAllAppWindows().length) {
    focusFirstAppWindow()
  } else {
    openPrimaryWindow()
  }
})

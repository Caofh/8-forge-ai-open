import {
  BrowserWindow,
  shell,
  screen,
  type BrowserWindowConstructorOptions,
} from 'electron'
import path from 'node:path'
import { pushDemoMainMessage } from '../bridge/handlers/demo'
import { agentService } from '../agents/service'
import { isTempInstance } from '../app/paths'

const LOADING_MIN_VISIBLE_MS = 1000
const MARKDOWN_IMAGE_PROTOCOL = 'forge-markdown-image'
/**
 * 文档正文图片的本地协议。
 *
 * 与 `forge-markdown-image` 分开而不是共用：两者的**根目录不同**
 * （`document-images/` vs `markdown-images/`），共用一个协议就得在 URL 里
 * 再塞一段目录名，反而给 `will-navigate` 放行判定与路径校验都增加分支。
 * 两个协议各管各的目录，语义与校验都只有一条路。
 */
const DOCUMENT_IMAGE_PROTOCOL = 'forge-document-image'
/**
 * 需求附件的图片协议（`forge-requirement-attachment://local/<需求 id>/<文件名>`）。
 *
 * 第三条图片协议，同样不合并：根目录是 `requirement-attachments/`，并且路径里
 * **多一层需求 id**（需求之间互相隔离）。合并进上面任何一个都得在 URL 里加分支，
 * 而本应用对外部导航是白名单式拦截的 —— 协议越少分支，拦截判定越好审。
 */
const REQUIREMENT_ATTACHMENT_PROTOCOL = 'forge-requirement-attachment'
const NEW_WINDOW_OFFSET = 36
/** 重置窗口尺寸时的兜底比例：取屏幕可用区域的 85% 与当前尺寸中的较大值 */
const RESET_WINDOW_WIDTH_RATIO = 0.85
const RESET_WINDOW_HEIGHT_RATIO = 0.8
/**
 * 初始窗口相对主屏可用区域留出的边距（窗口按 x=0 / y=0 贴左上角打开）。
 *
 * 横向原本留 100px，等于在大屏上白扔掉近一成的宽度 —— 应用是「左侧栏 + 主区 +
 * 右侧面板」三栏结构，宽度直接决定中间主区的可用空间，用户进应用后第一件事
 * 往往就是把窗口拉满。收到 24px 后默认窗口明显更宽（本机可用区域 1466：
 * 1366 → 1442），同时仍留一点边距，免得窗口紧贴屏幕边缘看起来像被裁掉。
 *
 * 纵向不动：高度本来就贴着屏幕，收窄只会让底部状态栏压到程序坞上。
 */
const WINDOW_SIDE_MARGIN = 100
const WINDOW_BOTTOM_MARGIN = 30
/** 窗口最小尺寸：与默认尺寸无关，只决定用户能拖到多小（1280 是渲染层响应式断点的基准） */
const MIN_WINDOW_WIDTH = 1350
const MIN_WINDOW_HEIGHT = 800

/**
 * Windows 上的最小尺寸。
 *
 * 1350×800 是按 macOS 屏幕（普遍 ≥1440×900）定的：macOS 上它只是「不许拖得太小」。
 * 但 Windows 笔记本大量还在 1366×768，`getWindowSize()` 算出来是 1266×738，
 * 再被 minWidth/minHeight 反向撑大 → 窗口比可用区域还大，底部按钮点不到。
 *
 * 所以 Windows 放宽到 1100×680（仍高于渲染层 1280 断点的实际使用场景，
 * 但不会超过 1366×768 屏幕的可用区域）。
 */
const MIN_WINDOW_WIDTH_WINDOWS = 1100
const MIN_WINDOW_HEIGHT_WINDOWS = 680

function minWindowSize() {
  return process.platform === 'win32'
    ? { width: MIN_WINDOW_WIDTH_WINDOWS, height: MIN_WINDOW_HEIGHT_WINDOWS }
    : { width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT }
}

export type CreateAppWindowOptions = {
  preload: string
  rendererUrl?: string
  indexHtml: string
  loadingHtml?: string
  publicDir: string
  openDevTools?: boolean
  showLoading?: boolean
  /**
   * Runs after the loading window is visible and before the renderer page is loaded.
   * The loading screen will not finish to 100% or reveal the main UI until this task settles.
   */
  startupTask?: () => Promise<void> | void
}

let mainWindow: BrowserWindow | null = null
let loadingWindow: BrowserWindow | null = null
let currentWindowOptions: CreateAppWindowOptions | null = null
let isQuitting = false
let nextWindowNumber = 1
const windowNumbers = new WeakMap<BrowserWindow, number>()
const loadingPaintedPromises = new WeakMap<BrowserWindow, Promise<void>>()

function sleep(ms: number = 0) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function setAppWindowOptions(options: CreateAppWindowOptions) {
  currentWindowOptions = options
}

function isReloadShortcut(input: Electron.Input) {
  const key = input.key.toLowerCase()
  return key === 'f5' || (key === 'r' && (input.meta || input.control))
}

function getWindowSize() {
  const { width: screenWidth, height: screenHeight } = screen.getPrimaryDisplay().workAreaSize

  const winWidth = screenWidth - WINDOW_SIDE_MARGIN
  const winHeight = screenHeight - WINDOW_BOTTOM_MARGIN
  const x = 0
  const y = 0

  return {
    screenWidth,
    screenHeight,
    winWidth,
    winHeight,
    x,
    y,
  }
}

/**
 * 重置窗口尺寸时的目标 bounds。
 *
 * 取「getWindowSize的值」与「当前屏幕可用区域的 85%」中更大的一个：
 * 大屏上按比例放大，小屏缩小；算完尺寸再在该屏幕的可用区域内居中。
 */
function getResetWindowBounds(targetWindow: BrowserWindow) {
  const { workArea } = screen.getDisplayMatching(targetWindow.getNormalBounds())
  const { winWidth, winHeight } = getWindowSize()

  const width = Math.max(
    Math.round(workArea.width * RESET_WINDOW_WIDTH_RATIO),
    winWidth,
  )
  const height = Math.max(
    Math.round(workArea.height * RESET_WINDOW_HEIGHT_RATIO),
    winHeight,
  )

  // 先居中，再夹回可用区域：窗口比当前屏幕还大时（比如从小屏移过来）也不会跑出屏幕。
  const x = Math.max(
    workArea.x,
    Math.round(workArea.x + (workArea.width - width) / 2),
  )
  const y = Math.max(
    workArea.y,
    Math.round(workArea.y + (workArea.height - height) / 2),
  )

  return { x, y, width, height }
}

export function resetWindowToInitialSize(targetWindow: BrowserWindow) {
  if (targetWindow.isDestroyed()) return false

  const applyInitialBounds = () => {
    if (targetWindow.isDestroyed()) return
    if (targetWindow.isMaximized()) targetWindow.unmaximize()
    if (targetWindow.isMinimized()) targetWindow.restore()
    // 尺寸在退出全屏 / 还原之后再算，避免把全屏尺寸当成「当前值」
    const { x, y, width, height } = getResetWindowBounds(targetWindow)
    targetWindow.setBounds({ x, y, width, height }, false)
    targetWindow.show()
    targetWindow.focus()
  }

  if (targetWindow.isFullScreen()) {
    targetWindow.once('leave-full-screen', applyInitialBounds)
    targetWindow.setFullScreen(false)
    return true
  }

  applyInitialBounds()
  return true
}

function createLoadingWindow(options: CreateAppWindowOptions) {
  if (!options.loadingHtml) return null
  const { winWidth, winHeight, x, y } = getWindowSize()

  loadingWindow = new BrowserWindow({
    title: '8-forge-ai',
    width: winWidth,
    height: winHeight,
    x,
    y,
    show: false,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    backgroundColor: '#faf9f6',
    webPreferences: {
      sandbox: true,
    },
  })

  const currentLoadingWindow = loadingWindow
  const loadingPaintedPromise = new Promise<void>((resolve) => {
    currentLoadingWindow.once('ready-to-show', () => {
      if (currentLoadingWindow.isDestroyed()) {
        resolve()
        return
      }

      currentLoadingWindow.show()
      void currentLoadingWindow.webContents
        .executeJavaScript(
          `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`,
        )
        .then(() => resolve())
        .catch(() => resolve())
    })
  })
  loadingPaintedPromises.set(currentLoadingWindow, loadingPaintedPromise)

  currentLoadingWindow.loadFile(options.loadingHtml).catch((error) => {
    console.error('[8-forge-ai] failed to load startup window:', error)
  })

  loadingWindow.on('closed', () => {
    loadingWindow = null
  })

  loadingWindow.on('move', () => {
    if (loadingWindow && !loadingWindow.isDestroyed()) {
      syncMainWindowPositionFromLoading(loadingWindow)
    }
  })

  return loadingWindow
}

function syncMainWindowPositionFromLoading(loadingWin: BrowserWindow) {
  if (!mainWindow || mainWindow.isDestroyed()) return

  const { x, y } = loadingWin.getBounds()
  mainWindow.setPosition(x, y, false)
}

function startTransitionAnimation(loadingWin: BrowserWindow, targetWindow: BrowserWindow) {
  if (targetWindow.isDestroyed()) return

  const { x, y } = loadingWin.getBounds()
  targetWindow.setPosition(x, y, false)
  targetWindow.show()
  let opacity = 1
  const fadeOutStep = 0.04
  const animationInterval = 16

  const fadeAnimation = setInterval(() => {
    if (loadingWin.isDestroyed()) {
      clearInterval(fadeAnimation)
      targetWindow.focus()
      return
    }

    opacity -= fadeOutStep
    if (opacity > 0) {
      loadingWin.setOpacity(Math.max(0, opacity))
      return
    }

    clearInterval(fadeAnimation)
    loadingWin.destroy()
    if (!targetWindow.isDestroyed()) targetWindow.focus()
  }, animationInterval)
}

function showWindowWhenReady(targetWindow: BrowserWindow, startedAt: number) {
  const elapsed = Date.now() - startedAt
  const delay = Math.max(0, LOADING_MIN_VISIBLE_MS - elapsed)

  setTimeout(() => {
    if (targetWindow.isDestroyed()) return

    if (targetWindow === mainWindow && loadingWindow && !loadingWindow.isDestroyed()) {
      void loadingWindow.webContents.executeJavaScript('window.completeStartupProgress?.()')
        .catch(() => undefined)
      setTimeout(() => {
        if (targetWindow.isDestroyed()) return
        if (!loadingWindow || loadingWindow.isDestroyed()) {
          targetWindow.show()
          targetWindow.focus()
          return
        }
        startTransitionAnimation(loadingWindow, targetWindow)
      }, 280)
      return
    }

    targetWindow.show()
    targetWindow.focus()
  }, delay)
}

function openRendererDevTools(targetWindow: BrowserWindow, enabled?: boolean) {
  if (!enabled || targetWindow.webContents.isDestroyed()) return
  if (targetWindow.webContents.isDevToolsOpened()) return

  try {
    setTimeout(() => {
      if (targetWindow.isDestroyed() || targetWindow.webContents.isDestroyed()) return
      targetWindow.webContents.openDevTools({
        mode: 'detach',
        activate: true,
        title: '8 Forge AI DevTools',
      })
    }, 1000)
  } catch (error) {
    console.warn('Failed to open DevTools', error)
  }
}

function sendAgentBusyCloseConfirmRequest(targetWindow: BrowserWindow) {
  if (targetWindow.webContents.isDestroyed()) return
  targetWindow.webContents.send('bridge:confirm-close-with-agent-busy')
}

function notifyFullScreenChanged(targetWindow: BrowserWindow) {
  if (targetWindow.isDestroyed() || targetWindow.webContents.isDestroyed()) return
  const isFullScreen = targetWindow.isFullScreen()
  // `setWindowButtonVisibility` 是 macOS 专属 API（d.ts 标 @platform darwin），
  // Windows 上调它没有意义。这里加平台判断，mac 行为不变。
  if (process.platform === 'darwin') {
    targetWindow.setWindowButtonVisibility(isFullScreen)
  }
  targetWindow.webContents.send('bridge:window-full-screen-changed', { isFullScreen })
}

function resolveNewWindowBounds(parentWindow?: BrowserWindow | null) {
  const parentBounds = parentWindow?.isDestroyed() ? undefined : parentWindow?.getBounds()
  if (!parentBounds) return getWindowSize()

  const display = screen.getDisplayMatching(parentBounds).workArea
  const width = parentBounds.width
  const height = parentBounds.height
  const maxX = display.x + Math.max(0, display.width - width)
  const maxY = display.y + Math.max(0, display.height - height)

  return {
    winWidth: width,
    winHeight: height,
    x: Math.min(parentBounds.x + NEW_WINDOW_OFFSET, maxX),
    y: Math.min(parentBounds.y + NEW_WINDOW_OFFSET, maxY),
  }
}

function applyCommonWindowEvents(targetWindow: BrowserWindow, options: CreateAppWindowOptions) {
  targetWindow.on('enter-full-screen', () => notifyFullScreenChanged(targetWindow))
  targetWindow.on('leave-full-screen', () => notifyFullScreenChanged(targetWindow))
  targetWindow.on('close', (event) => {
    if (isQuitting || !agentService.hasActiveRequests()) return
    event.preventDefault()
    sendAgentBusyCloseConfirmRequest(targetWindow)
  })

  targetWindow.webContents.on('did-finish-load', () => {
    pushDemoMainMessage(targetWindow)
  })

  targetWindow.webContents.on('before-input-event', (event, input) => {
    if (isReloadShortcut(input)) {
      event.preventDefault()
    }
  })

  targetWindow.webContents.on('did-attach-webview', (_event, webContents) => {
    webContents.setWindowOpenHandler(({ url, frameName }) => {
      if (url && !targetWindow.isDestroyed() && !targetWindow.webContents.isDestroyed()) {
        targetWindow.webContents.send('bridge:browser-open-new-tab', { url, frameName })
      }
      return { action: 'deny' }
    })
  })

  targetWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http:') || url.startsWith('https:')) shell.openExternal(url)
    return { action: 'deny' }
  })

  /**
   * 兜底：正文 / 助手里的外链一律不得让应用窗口导航到外站。
   *
   * 渲染层三条渲染路径（富文本、仅预览、助手消息）都已各自拦住点击，
   * 这里再兜一层是为了「漏网也不白屏」：一旦真的发生外链导航，
   * 应用会整窗跳走且没有返回入口，用户只能杀进程重开。
   *
   * 判定刻意收紧，避免误伤应用自身：
   *  - 只拦 http/https（应用自身的 file://、forge-markdown-image:// 与
   *    forge-document-image:// 不受影响）；
   *  - 与当前页面同源的目标放行，保证刷新 / 内部跳转照常工作。
   */
  targetWindow.webContents.on('will-navigate', (event, url) => {
    if (!/^https?:/i.test(url)) return
    let sameOrigin = false
    try {
      sameOrigin = new URL(url).origin === new URL(targetWindow.webContents.getURL()).origin
    } catch {
      sameOrigin = false
    }
    if (sameOrigin) return
    event.preventDefault()
    void shell.openExternal(url)
  })

  targetWindow.webContents.once('dom-ready', () => {
    openRendererDevTools(targetWindow, options.openDevTools)
  })
}

function loadRenderer(targetWindow: BrowserWindow, options: CreateAppWindowOptions) {
  if (options.rendererUrl) {
    return targetWindow.loadURL(options.rendererUrl)
  }
  return targetWindow.loadFile(options.indexHtml)
}

async function waitForLoadingWindowPainted(targetLoadingWindow = loadingWindow) {
  if (!targetLoadingWindow || targetLoadingWindow.isDestroyed()) return
  await loadingPaintedPromises.get(targetLoadingWindow)
}

async function runStartupTask(options: CreateAppWindowOptions) {
  if (!options.startupTask || options.showLoading === false) return
  await waitForLoadingWindowPainted()
  await sleep(800)
  await options.startupTask()
}

function allocateWindowNumber(targetWindow: BrowserWindow) {
  const windowNumber = nextWindowNumber
  nextWindowNumber += 1
  windowNumbers.set(targetWindow, windowNumber)
  return windowNumber
}

function getWindowNumber(targetWindow: BrowserWindow | null | undefined) {
  if (!targetWindow || targetWindow.isDestroyed()) return 0
  return windowNumbers.get(targetWindow) ?? 0
}

function createAppWindow(options: CreateAppWindowOptions, windowOptions: BrowserWindowConstructorOptions) {
  const targetWindow = new BrowserWindow({
    title: 'Main window',
    icon: path.join(options.publicDir, 'favicon.ico'),
    show: false,
    backgroundColor: '#faf9f6',
    frame: false,
    webPreferences: {
      preload: options.preload,
      webviewTag: true,
      sandbox: true,
    },
    ...windowOptions,
  })

  allocateWindowNumber(targetWindow)
  applyCommonWindowEvents(targetWindow, options)
  void (async () => {
    try {
      await runStartupTask(options)
    } catch (error) {
      console.warn('[8-forge-ai] failed to complete startup task:', error)
    }

    if (targetWindow.isDestroyed()) return
    try {
      await loadRenderer(targetWindow, options)
    } catch (error) {
      console.error('[8-forge-ai] failed to load window:', error)
    }
  })()

  return targetWindow
}

export function createMainWindow(options: CreateAppWindowOptions) {
  setAppWindowOptions(options)
  const loadingStartedAt = Date.now()
  const initialLoadingWindow = options.showLoading !== false
    ? createLoadingWindow(options)
    : null

  const createTargetWindow = () => {
    const { winWidth, winHeight, x, y } = getWindowSize()
    const minSize = minWindowSize()
    const targetWindow = createAppWindow(options, {
      width: winWidth,
      height: winHeight,
      minWidth: minSize.width,
      minHeight: minSize.height,
      x,
      y,
    })

    mainWindow = targetWindow
    targetWindow.once('ready-to-show', () => {
      showWindowWhenReady(targetWindow, loadingStartedAt)
    })
    targetWindow.on('closed', () => {
      if (mainWindow === targetWindow) mainWindow = null
    })

    return targetWindow
  }

  if (initialLoadingWindow) {
    void (async () => {
      await waitForLoadingWindowPainted(initialLoadingWindow)
      createTargetWindow()
    })()
    return null
  }

  return createTargetWindow()
}

export function openNewAppWindow(sender?: Electron.WebContents, options: CreateAppWindowOptions = currentWindowOptions!) {
  if (!options) throw new Error('App window options have not been initialized')
  const parentWindow = sender ? BrowserWindow.fromWebContents(sender) : BrowserWindow.getFocusedWindow()
  const bounds = resolveNewWindowBounds(parentWindow)
  const windowOptions = { ...options, startupTask: undefined, showLoading: false }

  const targetWindow = createAppWindow(windowOptions, {
    width: bounds.winWidth,
    height: bounds.winHeight,
    minWidth: minWindowSize().width,
    minHeight: minWindowSize().height,
    x: bounds.x,
    y: bounds.y,
  })

  targetWindow.once('ready-to-show', () => {
    targetWindow.show()
    targetWindow.focus()
  })

  return targetWindow
}

export function getMainWindow() {
  return mainWindow
}

export function getWindowMeta(targetWindow: BrowserWindow | null | undefined) {
  return {
    windowNumber: getWindowNumber(targetWindow),
    isTempInstance: isTempInstance(),
  }
}

export function getAllAppWindows() {
  return BrowserWindow.getAllWindows().filter((targetWindow) => targetWindow !== loadingWindow)
}

export function focusFirstAppWindow() {
  const [targetWindow] = getAllAppWindows()
  if (!targetWindow) return false
  if (targetWindow.isMinimized()) targetWindow.restore()
  targetWindow.focus()
  return true
}

export function requestCloseAllWindows() {
  const windows = getAllAppWindows()
  if (!windows.length) {
    isQuitting = true
    return
  }

  for (const targetWindow of windows) {
    if (targetWindow.isDestroyed()) continue
    if (isQuitting || !agentService.hasActiveRequests()) {
      isQuitting = true
      targetWindow.close()
      continue
    }
    targetWindow.show()
    targetWindow.focus()
    sendAgentBusyCloseConfirmRequest(targetWindow)
  }
}

export function setAppQuitting(value: boolean) {
  isQuitting = value
}

export function isAppQuitting() {
  return isQuitting
}

export { MARKDOWN_IMAGE_PROTOCOL, DOCUMENT_IMAGE_PROTOCOL, REQUIREMENT_ATTACHMENT_PROTOCOL }

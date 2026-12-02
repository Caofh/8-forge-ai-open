import { BrowserWindow, clipboard, dialog, nativeImage, screen } from 'electron'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getScreenshotTempDir } from '../app/paths'
import type { ScreenshotPinRequestPayload, ScreenshotPinResizePayload } from '../../shared/bridge/ipc'
import { getScreenshotRuntime, resolveScreenshotRendererUrl } from './runtime'

/**
 * 「编辑截图」——独立的大窗口编辑器，以及它带出来的「固定到屏幕」小窗。
 *
 * ── 为什么必须是另一扇窗口，而不是把面板撑大 ──────────────────────────────
 * 结果面板是 420px 宽、贴边浮起、**刻意不抢焦点**的卡片（见 window.ts 文件头）：它的
 * 全部设计都服务于「扫一眼译文，别打断我手上的活」。而编辑要在图上画东西、要打字、
 * 要一条横向工具条，两者对窗口的要求正好相反（一个不该抢焦点、一个必须拿到焦点与
 * 键盘事件）。塞进同一扇窗口，就得为「现在是哪种模式」到处加条件，最后两边都变形。
 *
 * ── 两个窗口的分工 ────────────────────────────────────────────────────────
 *   1. 编辑器（本文件主体）：Vue 渲染的 `forge_mode=screenshot-editor`，画布 + 工具条；
 *   2. 固定到屏幕（pin）：一张图铺在置顶小窗里，右上角常驻的关闭按钮 / Esc 退出。页面是一份临时
 *      HTML（见 `buildPinPage`）—— 它只需要「显示一张图 + 能拖动 + 能关掉」，为它再往
 *      渲染包里加一个模式，等于让整个 Vue 应用为一扇静态图窗口付出启动代价。
 *
 * ── 为什么临时页面都写文件再用 loadFile（而不是 data: URL）───────────────
 * 与 freeze.ts 同一个实测结论：把几 MB 的 PNG 内联进 `data:text/html,...` 会被 Chromium
 * 判成非法 URL（ERR_INVALID_URL），页面根本加载不出来。因此图片与 HTML 一起写进同一个
 * 临时目录，HTML 用**相对路径**引用它，再 `loadFile`。
 */

/** 编辑器窗口的最小尺寸（逻辑像素）。 */
const EDITOR_MIN_WIDTH = 900
const EDITOR_MIN_HEIGHT = 620
/** 编辑器窗口占工作区的上限比例（别铺满整块屏，用户还要看得见背后的东西）。 */
const EDITOR_MAX_WORKAREA_RATIO = 0.96
/**
 * 图片尺寸之外还要留出的宽 / 高（逻辑像素）：装下「标题行 + 画布留白 + 两行工具条」。
 *
 * ── 为什么从 72 / 148 提到 160 / 210 ────────────────────────────────────
 * 上一版的估算偏紧，实际表现是「一打开图就被缩到 50% 左右，工具条还挤在两行里」——
 * 用户拿到编辑器第一件事就是把窗口拉大。既然工具条已经固定两行（约 100px）、
 * 顶栏 40px、画布上下留白 32px，再加上图片四周一圈呼吸空间，按 210 预留才不至于
 * 一上来就把图缩掉一大截。
 *
 * 这个值只决定**窗口初始大小**（以及由此推出的显示比例）。算大了不会功能出错，
 * 只是窗口一开始更接近工作区上限；算小了才会让用户每次都要手动拉。
 */
const EDITOR_CHROME_WIDTH = 160
const EDITOR_CHROME_HEIGHT = 210
/**
 * 固定到屏幕小窗的临时页面标题。
 *
 * 只是一个标识（页面 `document.title`），不再有「页面就绪握手」的另一半（滚动截屏
 * 随需求一起删掉了，原来那套 `waitPageReady()` 也一并移除）；保留这个常量是为了让
 * 页面标题仍是可识别的，同时避免 `loadFile` 之后出现一段空白标题。
 */
const PAGE_READY_TITLE = 'ready'

const EDITOR_FILE_PREFIX = 'editor-'

let editorWindow: BrowserWindow | null = null
/** 固定到屏幕的小窗（可同时存在多个，因此是数组）。 */
const pinWindows = new Set<BrowserWindow>()

/**
 * 编辑器要放多大、放在哪。
 *
 * 以「截到的那张图」为基准而不是固定尺寸：图小的时候窗口跟着小（不占满屏、用户能
 * 一边看图一边看背后的东西），图大时才顶到工作区的上限。
 *
 * 图的分辨率是**物理像素**，窗口尺寸是逻辑像素，因此必须除以 scaleFactor —— 否则
 * Retina 上 1512 逻辑像素宽的截图（实际 3024 像素）会算出一个两倍于屏幕的窗口。
 */
function resolveEditorBounds(imageWidth: number, imageHeight: number, anchor?: Electron.Point) {
  const display = anchor ? screen.getDisplayNearestPoint(anchor) : screen.getPrimaryDisplay()
  const { workArea } = display
  const scale = display.scaleFactor || 1
  const maxWidth = Math.floor(workArea.width * EDITOR_MAX_WORKAREA_RATIO)
  const maxHeight = Math.floor(workArea.height * EDITOR_MAX_WORKAREA_RATIO)

  const width = Math.round(Math.min(Math.max(imageWidth / scale + EDITOR_CHROME_WIDTH, EDITOR_MIN_WIDTH), maxWidth))
  const height = Math.round(
    Math.min(Math.max(imageHeight / scale + EDITOR_CHROME_HEIGHT, EDITOR_MIN_HEIGHT), maxHeight),
  )

  return {
    width,
    height,
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
  }
}

/**
 * 把编辑器窗口显示出来。
 *
 * 与结果面板刻意不同的一点：这里**要**抢焦点（`show()` + `focus()`）。用户点「编辑截图」
 * 的意图就是「我要在这张图上动手」，键盘事件（⌘Z、打字）必须直接生效；而面板那条
 * `showInactive()` 的理由是「别打断我正在做的事」，此处不适用。
 */
function revealEditor(target: BrowserWindow): void {
  if (target.isDestroyed()) return
  /**
   * 浮在所有普通窗口之上，但用 `skipTransformProcessType` 跳过进程类型转换：
   * 那次转换会重排本应用所有窗口的层级（见 dock-guard.ts 与 freeze.ts 文件头），
   * 而编辑器只是「要盖住用户刚截的那个应用」，不需要为此冒险。
   *
   * 注意这一句**只决定「在哪些 Space 里可见」**，不改窗口层级 —— 层级由下面的
   * `setAlwaysOnTop` 负责，两者不能互相替代（上一版只调了这一句，就是编辑器被
   * 别的软件盖住的原因，见下面 `setAlwaysOnTop` 的说明）。
   */
  target.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  })
  /**
   * 置顶：`'floating'`（与「固定到屏幕」小窗、结果面板同一层）。
   *
   * ── 为什么必须有这一句 ──────────────────────────────────────────────────
   * 上一版建窗时没给 `alwaysOnTop`，这里也没补，于是编辑器的层级与主窗口一样是
   * 常规窗口层：用户点一下别的软件、或刚截的那个应用自己弹了个新窗口，编辑器就被
   * 压到后面 —— 而它是 `frame: false` 的无边框窗，既没有标题栏可点、也不会在
   * 「窗口」菜单里显眼地列出来，用户往往只能靠 ⌘Tab 切回本应用才找得到它。
   * 编辑器的语义是「我正拿着这张图在改」，它必须始终在用户眼前，否则画到一半
   * 去别的窗口对照、回来发现窗口不见了。
   *
   * ── 为什么是 'floating' 而不是 'screen-saver' ───────────────────────────
   * 编辑器要盖住的是**普通应用窗口**；`'screen-saver'`（冻结层 / 系统框选用）
   * 会连系统级弹窗一起压住（Spotlight、系统设置、通知中心）—— 用户临时要去系统
   * 面板里点一下时，编辑器让开才是对的。'floating' 正好是 Bob 这类常驻工具窗的层级。
   */
  target.setAlwaysOnTop(true, 'floating')
  target.show()
  target.focus()
}

/**
 * 让编辑器里的 ⌘Z 真正生效。
 *
 * ── 为什么非要在主进程拦一次 ─────────────────────────────────────────────
 * macOS 的菜单加速键比页面的 `keydown` **先**拿到按键：应用菜单里那几个标准 role
 * （`undo` / `redo`）都是 ⌘Z / ⇧⌘Z，只要菜单里存在这一项，按下去就会先被
 * 菜单处理掉，页面的 `window.addEventListener('keydown')` 根本收不到事件 —— 表现为
 * 「撤回按钮点了有效，但 ⌘Z 没反应」。编辑器整窗都在画图上，键盘撤回是需求里明确要求
 * 的能力（「撤回（键盘：command+z 也可以）」），不能依赖「用户先点了画布再按」这种
 * 偶然条件。
 *
 * 因此这里在窗口级 `before-input-event` 里拦下这一下：先 `preventDefault()`（`preventDefault`
 * 之后这一下就不再派发给页面，因此不会与渲染层那条 `keydown` 重复触发），再把「撤回」
 * 这个意图回推给渲染层。渲染层仍然保留自己的 `keydown` 处理：那一份在菜单里没有
 * undo 项时（dev 下用 Electron 默认菜单）才是真正生效的那条，两条路径都指向同一个
 * `undo()`。
 *
 * 只拦 ⌘Z，不拦 ⇧⌘Z：编辑器的历史栈只有单向（见 undo() 的说明），把重做拦下来再忽略
 * 掉只会更让人困惑，不如让它保持系统行为（在编辑器里本来就是无操作）。
 *
 * ── 正在输入文字时让开 ──────────────────────────────────────────────────
 * `preventDefault()` 会连文本框原生的「撤销我刚打的字」一起吃掉。编辑器在输入框获得 /
 * 失去焦点时把状态同步过来（`screenshot:editor-typing`），这里据此放行。
 */
function installUndoShortcut(target: BrowserWindow): void {
  target.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    if (editorTyping) return
    const modifier = input.meta || input.control
    const key = input.key.toLowerCase()
    if (!modifier || key !== 'z' || input.shift || input.alt) return
    event.preventDefault()
    if (target.isDestroyed() || target.webContents.isDestroyed()) return
    target.webContents.send('screenshot:editor-undo')
  })
}

/**
 * 编辑器里的文字输入框此刻是否持有焦点（由渲染层同步，见 `screenshot:editor-typing`）。
 *
 * 放在模块级而不是 `installUndoShortcut` 的闭包里：状态由 IPC handler 写、由
 * `before-input-event` 读，两处不在同一个函数作用域内。同一时刻只有一个编辑器窗口，
 * 因此一个布尔量就够。
 */
let editorTyping = false

/** 同步「编辑器是否正在输入文字」（见 ipc.ts 里那条通道的说明）。 */
export function setEditorTyping(typing: boolean): void {
  editorTyping = Boolean(typing)
}

export interface OpenEditorOptions {
  dataUrl: string
  width: number
  height: number
  /** 编辑器的落点依据（一般取截图框选结束时的光标位置）。 */
  anchor?: Electron.Point
}

/**
 * 打开（或复用）截图编辑器，并把图推过去。
 *
 * 已存在编辑器时**先关掉再开**：与面板一致 —— 用户再截一张又点编辑，应当是「换成
 * 新图」，而不是两张编辑窗口叠在一起各画各的。
 */
export function openScreenshotEditor(options: OpenEditorOptions): boolean {
  if (!options.dataUrl) return false
  const runtime = getScreenshotRuntime()
  if (!runtime) return false

  closeScreenshotEditor()

  const bounds = resolveEditorBounds(options.width, options.height, options.anchor)
  const target = new BrowserWindow({
    ...bounds,
    minWidth: EDITOR_MIN_WIDTH,
    minHeight: EDITOR_MIN_HEIGHT,
    frame: false,
    // 不透明：编辑器整块是深色画布，圆角与描边画在页面里（透明窗口在大面积上更贵）。
    transparent: false,
    backgroundColor: '#141210',
    hasShadow: true,
    resizable: true,
    minimizable: true,
    maximizable: true,
    fullscreenable: true,
    /**
     * 置顶：编辑器必须始终在用户眼前（理由见 `revealEditor` 里那段说明）。
     *
     * 建窗时就带上、而不是只等 `ready-to-show` 里那次 `setAlwaysOnTop`：
     * 窗口一旦先以常规层级被 `show()` 出来，哪怕只有一帧，也会在屏幕上闪一下
     * 「被后面窗口盖住」的样子；层级在建窗那一刻就定好则不会。两处都写是刻意的 ——
     * 建窗这次负责「一开始就是对的」，`revealEditor` 那次负责「复用 / 重新显示时再确认」。
     */
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: runtime.preload,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  editorWindow = target

  target.on('closed', () => {
    if (editorWindow === target) editorWindow = null
  })

  installUndoShortcut(target)

  target.once('ready-to-show', () => {
    if (target.isDestroyed()) return
    revealEditor(target)
    /**
     * 数据必须在页面就绪之后推：`loadURL` 之前渲染层还没挂载，订阅不存在，
     * 消息会被静默丢弃（与 window.ts 里 openScreenshotOverlay 同一条约束）。
     */
    target.webContents.send('screenshot:editor-request', {
      dataUrl: options.dataUrl,
      width: options.width,
      height: options.height,
    })
  })

  void target.loadURL(resolveScreenshotRendererUrl(runtime.devServerUrl, runtime.indexHtml, 'screenshot-editor'))
  return true
}

/** 关闭编辑器；未打开时是空操作。 */
export function closeScreenshotEditor(): void {
  editorTyping = false
  if (editorWindow && !editorWindow.isDestroyed()) editorWindow.close()
  editorWindow = null
}

export function hasScreenshotEditor(): boolean {
  return Boolean(editorWindow && !editorWindow.isDestroyed())
}

/** 判断某扇窗口是不是截图相关的小窗（供工具层排除「投递到当前焦点窗口」这类动作）。 */
export function isScreenshotEditorWindow(window: BrowserWindow | null | undefined): boolean {
  if (!window || window.isDestroyed()) return false
  return window === editorWindow || pinWindows.has(window)
}

/**
 * 关掉某扇固定到屏幕的小窗（由它的页面发起，见 ipc.ts 的 `screenshot:editor-pin-close`）。
 *
 * 参数是 webContents id 而不是窗口对象：IPC handler 只能拿到 `event.sender`，主进程侧
 * 遍历一遍 `pinWindows` 匹配即可（同时最多也就几张图）。找不到时是空操作。
 */
export function closePinnedWindow(webContentsId: number): void {
  for (const pin of pinWindows) {
    if (pin.isDestroyed()) {
      pinWindows.delete(pin)
      continue
    }
    if (pin.webContents.id === webContentsId) {
      // 用 close() 而不是 destroy()：closed 里挂着临时目录清理（见 pinScreenshotImage）。
      pin.close()
      return
    }
  }
}

/** 固定窗的缩放下限（逻辑像素）：再小就只剩下一块看不清的色块，还很难再点中角柄。 */
const PIN_MIN_SIZE = 80

/**
 * 按页面发来的拖角动作调整固定窗的大小。
 *
 * ── 为什么这里是「改窗口」而不是「改图」──────────────────────────────────
 * 固定窗的页面里图片宽高就是 100%，窗口尺寸与图片尺寸是同一件事。改图不改窗只会
 * 把图裁掉或四周留白，所以缩放的落点必须是窗口矩形本身。
 *
 * ── 锚点：拖哪个角，对角不动 ──────────────────────────────────────────────
 * 与标注缩放同一套手感（见 ScreenshotEditor.vue 的 boxFromDrag），用户不需要为
 * 「编辑器里怎么拖」和「钉住的图怎么拖」记两套规则。
 *
 * ── 等比 ──────────────────────────────────────────────────────────────────
 * 钉住的是一张图，拉伸成别的长宽比就是变形。因此取两轴里变化更大的那个比例，两边同用
 *（`Math.max` 而不是平均值：拖到极限时至少有一边严格跟手，不会两边都跟不上）。
 *
 * ── 为什么夹在工作区内 ────────────────────────────────────────────────────
 * 固定窗没有标题栏，拖大之后会盖满整块屏且**没有任何办法把它拉回来**（角柄可能被
 * 挤到屏幕外）。因此宽高与位置都夹在当前显示器的工作区内。
 */
export function resizePinnedWindow(webContentsId: number, payload: ScreenshotPinResizePayload): void {
  const pin = [...pinWindows].find((item) => !item.isDestroyed() && item.webContents.id === webContentsId)
  if (!pin) return

  const start = payload
  if (!Number.isFinite(start.width) || !Number.isFinite(start.height)) return
  if (start.width <= 0 || start.height <= 0) return

  /*
   * 指针相对「起始矩形」的偏移，按被拖的角落换算成宽高增量。
   * 拖左上角时指针往左上走 = 变宽变高，因此增量的符号要反过来。
   */
  const dx = payload.screenX - (start.corner === 'nw' || start.corner === 'sw' ? start.x : start.x + start.width)
  const dy = payload.screenY - (start.corner === 'nw' || start.corner === 'ne' ? start.y : start.y + start.height)
  const growLeft = start.corner === 'nw' || start.corner === 'sw'
  const growTop = start.corner === 'nw' || start.corner === 'ne'
  const widthDelta = growLeft ? -dx : dx
  const heightDelta = growTop ? -dy : dy

  const ratioFromWidth = (start.width + widthDelta) / start.width
  const ratioFromHeight = (start.height + heightDelta) / start.height
  /*
   * 取**偏离 1 更多的那一轴**当缩放比例，而不是取两者最大值。
   *
   * 取最大值在「放大」时看着没问题，但同样一次拖拽换个方向就是「缩小」：那时
   * 两个比例都 < 1，`Math.max` 会选更接近 1 的那个 —— 鼠标已经往回拖了一大截，
   * 图却几乎不变。按偏离量取，往哪边拖都是同一份跟手程度。
   */
  const ratio =
    Math.abs(ratioFromWidth - 1) >= Math.abs(ratioFromHeight - 1) ? ratioFromWidth : ratioFromHeight

  const display = screen.getDisplayNearestPoint({ x: Math.round(payload.screenX), y: Math.round(payload.screenY) })
  const bounds = display.workArea

  /*
   * 等比约束：先把比例夹进「不超出工作区、也不小于下限」的区间，再一次性乘出宽高。
   *
   * 上一版是「宽高各自夹一次、再取较小侧修正」，那种写法的边界情况很难读，而且
   * 触到下限时两轴会被夹成不同的比例（图被拉变形）。这里只有一个比例，
   * 因此「钉住的图永不变形」是一条结构性保证，而不是靠事后修正。
   *
   * ── 下限为什么不直接用 PIN_MIN_SIZE 除出来 ──────────────────────────────
   * 那张式子在**小图**上是反的：一张 30×20 的截图，`80 / 30 = 2.67` —— 用户往内拖
   * 一点点，图会先**放大** 2.67 倍，因为「凑够 80px 短边」比当前尺寸还大。
   * 因此下限再跟 1 取一次 `Math.min`：原图已经比下限小时，下限退化成「保持原尺寸」，
   * 拖动只能放大不能缩小 —— 这比「一拖就跳大」可预期得多。
   *
   * 内层仍是 `Math.max`（不是 min）：要求的是**两条边都不小于 80**，取两边所需比例的
   * 较大者才能同时满足；用 min 会让长边够、短边不够（400×300 会缩成 80×60）。
   */
  const maxRatio = Math.min(bounds.width / start.width, bounds.height / start.height)
  const pixelFloor = Math.max(PIN_MIN_SIZE / start.width, PIN_MIN_SIZE / start.height)
  const minRatio = Math.min(1, pixelFloor)
  const finalRatio = clampNumber(ratio, Math.min(minRatio, maxRatio), maxRatio)
  const width = Math.round(start.width * finalRatio)
  const height = Math.round(start.height * finalRatio)

  // 对角不动：拖左上角时右下角固定，依此类推。
  let x = growLeft ? start.x + start.width - width : start.x
  let y = growTop ? start.y + start.height - height : start.y
  x = Math.round(clampNumber(x, bounds.x, bounds.x + bounds.width - width))
  y = Math.round(clampNumber(y, bounds.y, bounds.y + bounds.height - height))

  pin.setBounds({ x, y, width, height })
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

/** 把 dataURL 写成 Buffer（剪贴板 / 落盘 / 里外都只认 base64 内容）。 */
function dataUrlToBuffer(dataUrl: string): Buffer | null {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  try {
    return Buffer.from(dataUrl.slice(comma + 1), 'base64')
  } catch {
    return null
  }
}

/**
 * 把编辑后的图写进系统剪贴板。
 *
 * 走 `nativeImage` + `clipboard.writeImage` 而不是渲染层的 `navigator.clipboard`：
 * 后者在 Electron 里写图片不可靠（与 src/utils/image-copy.ts 的结论一致）。
 */
export function copyEditorImage(dataUrl: string): boolean {
  const buffer = dataUrlToBuffer(dataUrl)
  if (!buffer) return false
  const image = nativeImage.createFromBuffer(buffer)
  if (image.isEmpty()) return false
  clipboard.writeImage(image)
  return true
}

/**
 * 「下载图片」：弹系统保存对话框，把合成结果落盘。
 *
 * 默认文件名带时间戳：用户一天里会存好几次截图，同名文件要么被系统自动加后缀、
 * 要么直接覆盖 —— 两种都让人分不清哪张是哪张。
 */
export async function downloadEditorImage(dataUrl: string, name?: string): Promise<string | null> {
  const buffer = dataUrlToBuffer(dataUrl)
  if (!buffer) return null
  const stamp = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  const defaultName =
    name?.trim() ||
    `screenshot-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.png`

  const options: Electron.SaveDialogOptions = {
    defaultPath: path.join(process.env.HOME ?? '', 'Downloads', defaultName),
    filters: [{ name: 'PNG', extensions: ['png'] }],
  }
  const win = BrowserWindow.getFocusedWindow() ?? editorWindow
  const result = win && !win.isDestroyed()
    ? await dialog.showSaveDialog(win, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return null
  writeFileSync(result.filePath, buffer)
  return result.filePath
}

/** 生成一份临时页面目录（图片与 HTML 同目录，HTML 用相对路径引用图片）。 */
function createTempPageDir(prefix: string): string {
  // 目录名带随机后缀：同一个前缀会被多次使用（每个 pin 窗一次），
  // 固定名字会让两轮互相覆盖（上一轮的 pin.png 覆盖这一轮的）。
  const suffix = createHash('sha1').update(`${Date.now()}${Math.random()}`).digest('hex').slice(0, 10)
  return path.join(getScreenshotTempDir(), `${prefix}${suffix}`)
}

/**
 * 「固定到屏幕」的页面。
 *
 * 交互只有四件事（多一样都是负担）：图片可拖动、四角可缩放、右上角一个**常驻**的
 * 关闭按钮、Esc 关闭（Esc 需要窗口先拿到焦点，点一下图片即可）。
 *
 * ── 为什么关闭按钮必须一直可见 ──────────────────────────────────────────
 * 上一版是 `body:hover #close { opacity: 1 }`（悬停才出现）。固定住的图往往正是拿来
 * 「对照着别处操作」的，鼠标大部分时间不在它上面 —— 想关的时候找不到按钮。因此按钮
 * 常驻，并加一层半透明底保证在任何底色上都看得见。
 *
 * ── 为什么关闭按钮点击之前不生效（以及现在的解法）──────────────────────
 * 上一版把 `-webkit-app-region: drag` 加在 body 上、只给按钮 `no-drag`。实测点击不生效：
 * draggable 区域由窗口 Server 接管鼠标，嵌在里面的 `no-drag` 子元素在 macOS 上并不总能
 * 拿回点击。现在把拖拽区收窄到**图片本身**，按钮是图片的兄弟节点（绝对定位浮在右上角），
 * 完全落在拖拽区之外，点击一定派发到页面。
 *
 * ── 四角缩放为什么也做成图片的兄弟节点 ─────────────────────────────────
 * 同一个道理：`-webkit-app-region: drag` 一旦盖住某块区域，那块区域内的鼠标就归窗口
 * Server 管。角柄必须是 img 的**兄弟**（且 `no-drag`），pointerdown 才会派发到页面 ——
 * 这正是「能用鼠标拖窗口、同时又能用角柄改尺寸」唯一稳定的写法。
 *
 * ── 为什么没有「双击关闭」────────────────────────────────────────────────
 * 双击要落在 `<img>` 上，而它整块是拖拽区 —— 那一下同样被窗口 Server 吃掉，页面的
 * dblclick 收不到。与其留一个时灵时不灵的交互，不如只保留「常驻按钮 + Esc」这两条
 * 确定的路径。
 */
function buildPinPage(imageFileName: string, locale: TempPageLocale): string {
  const texts = tempPageTexts(locale)
  /**
   * 窗口与图片严格同尺寸（`100%` × `100%`），因此拖角改窗口尺寸时图会同步放大缩小。
   *
   * 为什么不再像上一版那样「窗口比图片大 4px、图片写死像素」：那样缩放窗口时图片纹丝不动，
   * 视觉上就是「窗口变大了但图没变」，中间空出一圈透明区域 —— 需求要的「放大缩小图片」
   * 看起来完全没生效。
   */
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${PAGE_READY_TITLE}</title>
<style>
  html, body { margin: 0; height: 100%; background: transparent; overflow: hidden; }
  body { display: flex; align-items: center; justify-content: center; }
  #wrap { position: relative; width: calc(100% - 2px); height: calc(100% - 2px); }
  #img {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: 8px;
    /*
     * 拖拽区只在图片上：窗口靠它移动，而按钮 / 角柄在它之外，点击不会被窗口 Server 吞掉。
     *
     * 图片用 100% 而不是写死像素：窗口尺寸与图片尺寸是同一件事（见窗口创建处），
     * 拖角改窗口尺寸时图片必须跟着走 —— 写死像素的话，窗口变大、图还是原样，
     * 周围就空出一圈透明区域，「放大」看起来完全没生效。
     */
    -webkit-app-region: drag;
    border: 1px solid #000000;
    box-sizing: border-box;
  }
  #close {
    -webkit-app-region: no-drag;
    /*
     * 右移 20px 而不是贴着角：右上角被 ne 角柄占着（14×14），两者都贴角时会重叠，
     * 后渲染的角柄会盖住关闭按钮的左上角那一块 —— 点那一处就变成拖角缩放了。
     * 让开 20px 之后「关闭」与「拖角」是两个互不相交的热区。
     */
    position: absolute; top: 12px; right: 12px;
    width: 22px; height: 22px; padding: 0;
    border: 1px solid rgba(255, 255, 255, 0.22); border-radius: 999px;
    background: rgba(20, 18, 16, 0.78); color: #f4ece2;
    cursor: pointer;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
  }
  #close:hover { background: rgba(200, 52, 42, 0.92); border-color: rgba(255, 255, 255, 0.4); }
  /*
   * 四角角柄：常驻，**不靠 hover 才出现**。
   *
   * 需求原话是「删除按钮我期望一直存在，现在是鼠标悬浮到那里才展示」——同一条道理
   * 也适用于角柄：用户不知道图能被拖大，就不会去悬停找手柄。因此角柄默认就可见，
   * 只把不透明度做成「静止 0.72 / 悬停整图 1」：既一直在，又不至于把截图内容压得太花。
   */
  .handle {
    -webkit-app-region: no-drag;
    position: absolute;
    width: 10px; height: 10px;
    box-sizing: border-box;
    border: 1.5px solid rgba(20, 18, 16, 0.55);
    background: rgba(255, 253, 249, 0.72);
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.28);
    opacity: 0.72;
    touch-action: none;
    /*
     * 角柄必须在关闭按钮之上吗？不用 —— 两者热区已经错开（见 #close 的 right: 20px）。
     * 但角柄要压在图片之上，否则图片的 -webkit-app-region: drag 会把它盖住：
     * 同一层级里后出现的元素在上，角柄在 HTML 里排在 img 之后，这里显式给 z-index
     * 是为了不依赖标记顺序（改页面结构时不会悄悄失效）。
     */
    z-index: 1;
  }
  #wrap:hover .handle { opacity: 0; }
  .handle[data-corner="nw"] { top: -2px; left: -3px; cursor: nwse-resize; opacity: 0; }
  .handle[data-corner="ne"] { top: -2px; right: -3px; cursor: nesw-resize; opacity: 0; }
  .handle[data-corner="sw"] { bottom: -3px; left: -3px; cursor: nesw-resize; opacity: 0; }
  .handle[data-corner="se"] { bottom: -3px; right: -3px; cursor: nwse-resize; opacity: 0; }
</style>
</head>
<body>
<div id="wrap">
  <img id="img" src="./${imageFileName}" alt="" draggable="false">
  <button id="close" title="${texts.pinClose}">×</button>
  <div class="handle" data-corner="nw"></div>
  <div class="handle" data-corner="ne"></div>
  <div class="handle" data-corner="sw"></div>
  <div class="handle" data-corner="se"></div>
</div>
<script>
  /*
   * 关闭：把意图发回主进程，由它按 event.sender 找到这扇窗并销毁。
   *
   * 为什么不用 window.close()：固定窗是主进程建的普通窗口，Chromium 只允许脚本关闭
   * 自己 window.open 出来的窗口；在 sandbox 的临时页面里 window.close() 实测无效
   *（点关闭按钮没有任何反应 —— 这正是需求里「点击删除按钮无效」的原因）。
   */
  var close = function () {
    if (window.__ipc && window.__ipc.invoke) {
      window.__ipc.invoke('screenshot:editor-pin-close')
      return
    }
    window.close()
  }
  document.getElementById('close').addEventListener('click', function (e) {
    e.stopPropagation()
    close()
  })
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close() })

  /*
   * 四角缩放。
   *
   * ── 只发「被拖的角 + 指针的屏幕坐标 + 起始窗口矩形」─────────────────────
   * 尺寸怎么算由主进程负责（它才知道显示器工作区，见 editor.ts 的 resizePinnedWindow）。
   * 页面这边不自己算尺寸：页面拿不到「窗口在屏幕上的真实位置 / 系统缩放」的权威值，
   * 算出来的结果会在 Retina 或跨屏拖动后与主进程的 setBounds 打架。
   *
   * ── 为什么指针位置用 event.screenX ─────────────────────────────────────
   * 它是相对**屏幕**的坐标，与窗口自己的位置无关。因此拖动过程中窗口一边改尺寸一边
   * 挪位置，也不会让「指针 → 窗口」的换算越算越偏（用 clientX 就会：窗口一移动，
   * clientX 的基准跟着变，于是每帧都多算一次位移）。
   *
   * ── 起始矩形必须是按下那一刻的 ─────────────────────────────────────────
   * 拖到一半再用当前 bounds 当基准，等于在「上一步的结果」上继续加，
   * 几百次 pointermove 之后会积累出明显的漂移（窗口和指针分家）。
   */
  Array.prototype.forEach.call(document.querySelectorAll('.handle'), function (handle) {
    var corner = handle.getAttribute('data-corner')
    var startBounds = null
    var pointerId = null

    handle.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      startBounds = {
        x: Math.round(window.screenX),
        y: Math.round(window.screenY),
        width: Math.round(window.outerWidth),
        height: Math.round(window.outerHeight)
      }
      pointerId = e.pointerId
      if (handle.setPointerCapture) handle.setPointerCapture(pointerId)
    })

    handle.addEventListener('pointermove', function (e) {
      if (!startBounds || e.pointerId !== pointerId) return
      e.preventDefault()
      if (!(window.__ipc && window.__ipc.invoke)) return
      window.__ipc.invoke('screenshot:editor-pin-resize', {
        corner: corner,
        x: startBounds.x,
        y: startBounds.y,
        width: startBounds.width,
        height: startBounds.height,
        screenX: Math.round(e.screenX),
        screenY: Math.round(e.screenY)
      })
    })

    var end = function (e) {
      if (e && pointerId !== null && handle.releasePointerCapture) {
        try { handle.releasePointerCapture(pointerId) } catch (err) { /* 已释放 */ }
      }
      startBounds = null
      pointerId = null
    }
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  })
</script>
</body>
</html>
`
}

/**
 * 把合成结果钉在屏幕上（「固定到屏幕」）。
 *
 * 用独立小窗而不是往编辑器画布上加东西：用户点这个按钮的意图是「让这张图留在屏幕上，
 * 我要去别的窗口对照着做」—— 它必须能脱离编辑器存在，编辑器随后关掉也不受影响。
 */
export async function pinScreenshotImage(payload: ScreenshotPinRequestPayload): Promise<boolean> {
  const buffer = dataUrlToBuffer(payload.dataUrl)
  if (!buffer) return false
  // 关闭按钮的 title 是这页唯一的文案，跟着界面语言走（见 TEMP_PAGE_TEXTS）。
  const locale = resolveTempPageLocale(payload.locale)

  const dir = createTempPageDir('pin-')
  const imageName = 'pin.png'
  const pageName = 'index.html'
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, imageName), buffer)

    const cursor = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(cursor)
    const scale = display.scaleFactor || 1
    /**
     * 钉住的图按逻辑像素显示（不放大）：1 图像像素 = 1/scale 逻辑像素。
     * 屏幕装不下时按工作区的 90% 等比缩小，避免出现一扇比屏幕还大的窗口。
     */
    const imageWidth = payload.width || nativeImage.createFromBuffer(buffer).getSize().width
    const imageHeight = payload.height || nativeImage.createFromBuffer(buffer).getSize().height
    let cssWidth = imageWidth / scale
    let cssHeight = imageHeight / scale
    const maxWidth = display.workArea.width * 0.9
    const maxHeight = display.workArea.height * 0.9
    const shrink = Math.min(1, maxWidth / cssWidth, maxHeight / cssHeight)
    cssWidth *= shrink
    cssHeight *= shrink

    writeFileSync(path.join(dir, pageName), buildPinPage(imageName, locale))

    /*
     * 窗口 = 图片尺寸，**不留额外边距**（上一版是 +4）。
     *
     * 那 4px 原本是想给 CSS 的圆角阴影留位置，但 body 是 `overflow: hidden`，阴影本来就被
     * 裁掉了；而多出来的 4px 会在「拖角放大」时变成一圈透明缝隙 —— 窗口尺寸与图片尺寸
     * 一旦不是同一个值，缩放就永远看着「不跟手」。现在两者严格相等。
     *
     * 这里**不套 PIN_MIN_SIZE**：那个下限是「用户拖角时不许把图拖到看不见」的保护，
     * 而一张本来就小的截图（比如 30×20 的一小段文字）应当按原尺寸钉出来。
     * 若在这里也抬到 80×80，图会被 CSS 拉成正方形，长宽比直接坏掉。
     */
    const width = Math.max(1, Math.ceil(cssWidth))
    const height = Math.max(1, Math.ceil(cssHeight))
    const target = new BrowserWindow({
      x: Math.round(Math.min(Math.max(cursor.x - width / 2, display.workArea.x), display.workArea.x + display.workArea.width - width)),
      y: Math.round(Math.min(Math.max(cursor.y - height / 2, display.workArea.y), display.workArea.y + display.workArea.height - height)),
      width,
      height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      /**
       * `resizable` 保持 false：用户不该能拖窗口边缘改尺寸（这扇窗没有边框，
       * 尺寸完全由「钉住的图」决定）。
       *
       * 它**不会**挡住拖角缩放：主进程用的是 `setBounds()`，实测 `resizable: false`
       * 下照样生效（与 window.ts 里 resizeScreenshotPanel 的同一条结论一致 ——
       * 该开关限制的是用户手动拖边框，不是程序改尺寸）。
       */
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      alwaysOnTop: true,
      /**
       * 固定到屏幕的小窗用 `showInactive()` 出现（不抢焦点，用户正要去别的窗口对照），
       * 因此它不是 key window —— macOS 会**吞掉第一次 mouseDown**（那一下只用于激活）。
       * 表现是「钉住后第一下拖动 / 第一下点关闭按钮没反应」。与结果面板同一个坑、同一个
       * 解法：置 true，让首个点击直接派发给页面。
       */
      acceptFirstMouse: true,
      webPreferences: {
        /**
         * 这个页面需要 preload 才能把「关闭」发回主进程（见页面里 close() 的说明）。
         * 它不需要 node：sandbox + contextIsolation 保持开启，只用到 `window.__ipc.invoke`。
         */
        preload: getScreenshotRuntime()?.preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })

    pinWindows.add(target)
    target.setAlwaysOnTop(true, 'floating')
    target.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    })

    const cleanup = () => {
      pinWindows.delete(target)
      // 图片与页面都是这一扇窗口专用的临时文件，窗口关掉即可删。
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // 删不掉就留给下次截图前的清理（见 service.ts 的 clearStaleCaptureFiles）。
      }
    }
    target.on('closed', cleanup)

    await target.loadFile(path.join(dir, pageName))
    if (target.isDestroyed()) return false
    target.showInactive()
    return true
  } catch (error) {
    console.warn('[8-forge-ai] failed to pin screenshot:', error)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 同上
    }
    return false
  }
}

/**
 * 主进程拼出来的临时页面（固定到屏幕的小窗）的文案。
 *
 * 这些页面不是 Vue 渲染的，拿不到 vue-i18n，因此文案只能在这里以字面量给出。
 * 语言由渲染层在发起动作时带过来（见 `resolveTempPageLocale`），缺省跟随运行时配置，
 * 再缺省为简体中文 —— 与应用的默认语言一致。
 */
const TEMP_PAGE_TEXTS = {
  'zh-CN': {
    pinClose: '关闭',
  },
  en: {
    pinClose: 'Close',
  },
} as const

type TempPageLocale = keyof typeof TEMP_PAGE_TEXTS

/**
 * 决定临时页面用哪套文案。
 *
 * 优先级：渲染层这次调用带上来的语言 → 运行时配置里记下的语言 → 简体中文。
 * 之所以让调用方带：用户刚在设置里切了语言时，渲染层的 i18n 已经是新值，而运行时配置
 * 是启动时注入的，两者可能短暂不一致。
 */
function resolveTempPageLocale(requested?: string): TempPageLocale {
  if (requested === 'en' || requested === 'zh-CN') return requested
  const configured = getScreenshotRuntime()?.locale
  return configured === 'en' ? 'en' : 'zh-CN'
}

function tempPageTexts(locale: TempPageLocale) {
  return TEMP_PAGE_TEXTS[locale]
}

/** 应用退出 / 重开图前的收尾：所有窗口都不该留下。 */
export function disposeScreenshotEditor(): void {
  for (const pin of [...pinWindows]) {
    if (!pin.isDestroyed()) pin.destroy()
  }
  pinWindows.clear()
  if (editorWindow && !editorWindow.isDestroyed()) editorWindow.destroy()
  editorWindow = null
}

/** 临时页面的目录前缀，供 service.ts 的清理逻辑识别（与其 clearStaleCaptureFiles 配套）。 */
export const EDITOR_TEMP_PREFIXES = [EDITOR_FILE_PREFIX, 'pin-'] as const

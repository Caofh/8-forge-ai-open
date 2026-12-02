import { BrowserWindow, screen } from 'electron'
import type {
  ScreenshotRequestPayload,
  ScreenshotTaskActivityPayload,
  ScreenshotTaskProgressPayload,
  ScreenshotTaskResultPayload,
} from '../../shared/bridge/ipc'
import { resolveScreenshotRendererUrl } from './runtime'

/**
 * 截图翻译的**结果面板**窗口（小卡片，方案 B）。
 *
 * 形态：一块 420px 宽、贴边浮起的小卡片，可拖动、可 Esc 关闭；**不抢焦点**。
 *
 * ── 为什么从「整屏浮层」改成「小面板」 ────────────────────────────────────
 * 旧实现把框选与结果放在同一个铺满显示器的无边框窗口里（还要 `setSimpleFullScreen`
 * 才拿得到精确几何）。后果是框选期间整块屏被截图盖住并压暗，用户既看不到别的软件
 * 在做什么、也点不到它们；结果出来时同一扇窗口继续占满整屏 —— 也就是「按完 ⌘⇧S
 * 就看不见其他软件运行」的根因。
 *
 * 方案 B 把框选交回系统的 `screencapture -i`：系统自带的十字遮罩只在「用户正在框选」
 * 的那几秒存在，截完立刻消失，屏幕上只需要再浮出一张小卡片。别的东西照常运行。
 *
 * ── 为什么刻意不复用 createAppWindow ──────────────────────────────────
 * 那条路径会套上主窗口的最小尺寸（1280×800）、关闭确认、Agent 忙碌拦截、
 * 外链导航兜底等一整套语义；面板只要求「小、无边框、置顶、Esc 即退」。
 *
 * ── 关键细节：截图数据不能在 loadURL 之前 send ──────────────────────────
 * 那一刻渲染层还没挂载，订阅不存在，消息会被丢掉。必须等 `ready-to-show`
 * （页面已就绪）再推。
 */

/** 卡片宽度。渲染层 CSS 里的同一值写死在 `.screenshot-card` 上（两处必须一致）。 */
const PANEL_CONTENT_WIDTH = 420
/**
 * 透明留白：圆角与投影画在**窗口内部**，四周各留这么多像素。
 *
 * 为什么不用系统给透明窗口算阴影（`hasShadow: true`）：在 macOS 上那是按窗口矩形算的，
 * 结果是一圈方角阴影套在圆角卡片外面，比没有阴影更难看。留白 + CSS 投影则完全可控。
 *
 * 渲染层 `.screenshot-root` 的 padding 与此值一一对应，改一处必须改另一处。
 */
const PANEL_SHADOW_PADDING = 10
/**
 * 窗口最小高度（含上下留白）：够放「状态栏 + 一行按钮 + 一行提示 + 翻译结果标题行」。
 *
 * 为什么不是「刚好放下」的最小值：这个高度是**打开瞬间**用的，此时渲染层还没报高度，
 * 若给得太紧，卡片会先被裁掉一条再长回来（视觉上像闪了一下）。
 * 按 .screenshot-card 的 padding 0.9rem×2 + 状态栏 + 0.7rem 间距 + 按钮行（三个按钮
 * 在 388px 内容宽里占一行）+ 提示行 + 结果块（上边框 + 0.6rem 内边距 + 标题行：
 * 标题文字与 1.7rem 高的目标语言下拉同高）估出来。
 *
 * 结果区常驻「AI 翻译结果」这一行（标题 + 目标语言下拉）之后，这个值从 158 提到 200：
 * 不改的话，面板出现的第一瞬间会把结果标题行裁掉一截，随后再长回来。
 *
 * 略高于真实需要没有副作用：卡片是撑满窗口的列式布局，多出来的那点高度
 * 只是落进卡片下沿的空白，不会露出透明缝。
 */
const PANEL_MIN_HEIGHT = 200
/**
 * 窗口最大高度：结果再长也只让卡片内部滚动，不把卡片拉成一整条。
 *
 * 上限定在 560（约占常规工作区高度的一半多一点）：译文常见长度是一到几段，
 * 到 560 之前基本都能整段读完；再高就会开始压住用户正在对照的那块屏幕内容，
 * 与「小面板别挡住别的软件」这个前提相冲。
 *
 * 但 560 是**软上限**：屏幕本身就矮时（例如 800 高的工作区）560 会占掉七成屏，
 * 因此再与工作区高度取小值。两端都留出 PANEL_SCREEN_MARGIN，保证卡片仍能完整可见。
 */
const PANEL_MAX_HEIGHT = 560
/** 卡片与屏幕工作区边缘的最小距离（不贴死菜单栏 / 程序坞）。 */
const PANEL_SCREEN_MARGIN = 12
/**
 * 卡片相对「框选结束时鼠标位置」的偏移：贴在光标右下方一点，不压住刚框的那块。
 */
const PANEL_CURSOR_OFFSET = 14

let overlayWindow: BrowserWindow | null = null
/** 当前窗口高度（含上下留白）。渲染层报来卡片高度后在这里换算并夹取。 */
let panelHeight = PANEL_MIN_HEIGHT

/** 当前显示器的窗口高度上限（见 PANEL_MAX_HEIGHT）。 */
function resolveMaxHeight(workArea: Electron.Rectangle): number {
  return Math.max(PANEL_MIN_HEIGHT, Math.min(PANEL_MAX_HEIGHT, workArea.height - PANEL_SCREEN_MARGIN * 2))
}

function resolveRendererUrl(devServerUrl: string | undefined, indexHtml: string) {
  // 与编辑器共用同一份「拼 forge_mode」的实现（见 runtime.ts）：模式串写错的后果是
  // 窗口渲染成另一个功能，这种错误不该靠两个地方各写一遍来保持一致。
  return resolveScreenshotRendererUrl(devServerUrl, indexHtml, 'screenshot')
}

/**
 * 把卡片放在「框选结束时光标所在处」的右下方，并夹在当前显示器的工作区内。
 *
 * 为什么以光标为锚点而不是屏幕居中：用户刚在那块区域松开鼠标，翻译结果出现在
 * 同一片视野里，不需要转头去找；屏幕居中则会在「框选左上角」和「框选右下角」
 * 两种情形下都离得很远。越界时夹回工作区，保证卡片始终完整可见。
 */
function resolvePanelPosition(size: { width: number; height: number }, anchor: Electron.Point) {
  const workArea = screen.getDisplayNearestPoint(anchor).workArea
  const minX = workArea.x + PANEL_SCREEN_MARGIN
  const minY = workArea.y + PANEL_SCREEN_MARGIN
  const maxX = workArea.x + workArea.width - size.width - PANEL_SCREEN_MARGIN
  const maxY = workArea.y + workArea.height - size.height - PANEL_SCREEN_MARGIN

  return {
    x: Math.round(Math.min(Math.max(anchor.x + PANEL_CURSOR_OFFSET, minX), Math.max(minX, maxX))),
    y: Math.round(Math.min(Math.max(anchor.y + PANEL_CURSOR_OFFSET, minY), Math.max(minY, maxY))),
  }
}

/**
 * 结果面板要如何「被看见」。
 *
 * 这是一条**互斥**的三选一（外加权衡后的第四种「什么都不做」），因为每一种都对应
 * `setVisibleOnAllWorkspaces` 的一组参数，而那一次调用会连带决定是否做进程类型转换 ——
 * 转换正是崩溃、卡死 Space 与「主窗口层级被打散」的共同来源。参数关系见
 * `openScreenshotOverlay` 里的调用处与 dock-guard.ts 文件头。
 */
export type ScreenshotPanelPlacement =
  /**
   * 前台是别的应用，且本应用自己没有全屏窗口：浮在所有 Space、全屏之上。
   * 只有这一条需要那次进程类型转换（`DockHide()` → UIElement）。
   */
  | 'over-other-apps'
  /**
   * 前台是别的应用，但本应用自己有窗口处在 native fullscreen：同样要浮在所有 Space，
   * 但**不做**进程类型转换 —— 在全屏 Space 存在时转类型会让窗口 Server 的全屏事务错乱。
   * 代价是：若那个前台应用此刻正处在 native fullscreen，卡片可能压在它下面。
   */
  | 'over-other-apps-keep-type'
  /**
   * 本应用自己全屏、且在前台：只申请 `FullScreenAuxiliary`（加入这个全屏 Space），
   * 不加 `CanJoinAllSpaces`（不把窗口甩到别的桌面）、不转进程类型。
   */
  | 'own-fullscreen-space'
  /**
   * 本应用在前台、且不在全屏：一次都不调用，窗口层级保持原样。
   */
  | 'default'

export interface OpenScreenshotOverlayOptions {
  payload: ScreenshotRequestPayload
  /**
   * 框选结束那一刻的光标位置（全局逻辑坐标）。
   *
   * 由 `service.ts` 在 `screencapture -i` 返回的**同一瞬间**读取后传进来，而不是等
   * 页面就绪再读：页面加载要 100~300ms，那时用户早把鼠标挪走了，读到的位置会让卡片
   * 出现在一个和刚框的区域毫无关系的地方。
   */
  anchor: Electron.Point
  preload: string
  indexHtml: string
  devServerUrl?: string
  /** 面板的可见性策略（见 `ScreenshotPanelPlacement`）。 */
  placement: ScreenshotPanelPlacement
}

/**
 * 打开结果面板并把截图数据推给渲染层。
 *
 * 已存在面板时先关掉再开：连按两次快捷键应当表现为「新截图替换旧截图」，
 * 而不是两张卡片叠在一起。
 */
export function openScreenshotOverlay(options: OpenScreenshotOverlayOptions): void {
  closeScreenshotOverlay()

  panelHeight = PANEL_MIN_HEIGHT
  const size = { width: PANEL_CONTENT_WIDTH + PANEL_SHADOW_PADDING * 2, height: panelHeight }
  const position = resolvePanelPosition(size, options.anchor)

  const target = new BrowserWindow({
    x: position.x,
    y: position.y,
    width: size.width,
    height: size.height,
    frame: false,
    // 透明：卡片自己是圆角的，窗口四角不能有底色，否则圆角外会露出四个直角。
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // 卡片要能被拖到别处（拖拽区由渲染层的 -webkit-app-region 指定），因此 movable 保持默认 true。
    skipTaskbar: true,
    show: false,
    alwaysOnTop: true,
    /**
     * 面板出现时用户正在别的应用里，本应用不是前台。macOS 对非 key 窗口会**吞掉第一次
     * mouseDown**（只用于激活窗口），表现为「点复制按钮第一下没反应」。置 true 让首个
     * 点击直接派发给页面，不必先点一下「激活」。
     */
    acceptFirstMouse: true,
    webPreferences: {
      preload: options.preload,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  overlayWindow = target

  /**
   * 'floating' 而不是 'screen-saver'：
   *   - 旧浮层用 'screen-saver' 是为了压住 Spotlight / 通知中心——它要盖满整屏并接受框选，
   *     层级低了按钮就点不到；
   *   - 小卡片改成 'floating'（与 Bob 这类常驻工具窗同级）：够飘在普通窗口之上，
   *     又不会压住系统级弹窗（用户临时要用的系统面板仍然可点）。
   */
  target.setAlwaysOnTop(true, 'floating')
  /**
   * 四种「让面板被看见」的取舍（互斥，见 `ScreenshotPanelPlacement`）。
   *
   * 它们唯一的共同点是：都通过 `setVisibleOnAllWorkspaces` 的**参数组合**表达意图，而不是
   * 叠加多次调用。这一点很关键 —— 每次调用都可能触发一次进程类型转换，而转换会把
   * 本应用所有窗口重新挂靠一遍（主窗口层级被打散、在全屏 Space 里还会把窗口 Server 的
   * 全屏事务搅坏，见 dock-guard.ts 与 freeze.ts 的文件头）。
   *
   *   'over-other-apps'           加入所有 Space + 浮在其他应用全屏之上，**带**类型转换
   *                               （要盖住别的应用的全屏，这是唯一可行的办法）
   *   'over-other-apps-keep-type' 同样加入所有 Space + 浮在全屏之上，但**跳过**类型转换
   *                               （本应用自己有全屏窗口时，转换会让 Space 事务错乱）
   *   'own-fullscreen-space'      只加 `FullScreenAuxiliary`（留在本应用自己的全屏 Space），
   *                               不加入所有 Space、不转类型
   *   'default'                   一次都不调用（本应用在前台且不在全屏，层级保持原样）
   */
  switch (options.placement) {
    case 'over-other-apps':
      target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      break
    case 'over-other-apps-keep-type':
      target.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      })
      break
    case 'own-fullscreen-space':
      target.setVisibleOnAllWorkspaces(false, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      })
      break
    case 'default':
    default:
      break
  }

  target.on('closed', () => {
    if (overlayWindow === target) overlayWindow = null
  })

  target.once('ready-to-show', () => {
    if (target.isDestroyed()) return

    /**
     * `showInactive()` 而不是 `show()` + `focus()`，这里就是方案 B 的重点：
     *
     * 用户按 ⌘⇧S 的动机是「把眼前别处的文字拿来翻译」，此刻他正在别的应用里打字 /
     * 看终端 / 翻网页。旧实现为了拿 key 状态做了 `focus()` + `app.focus({ steal: true })`
     * 外加一支焦点守卫，代价是把前台应用整个切走（输入中断、光标消失、终端不再滚动）——
     * 「截个屏把我手上的活打断了」。
     *
     * `showInactive()` 只把窗口显示出来、不改前台应用。用户要操作卡片时点一下即可，
     * 首次点击由 `acceptFirstMouse` 保证不会被系统吞掉。
     * 代价是卡片在获得点击前不是 key window（拿不到键盘焦点），因此 Esc 关闭只在
     * 「用户已经点过卡片」之后生效——这与 Bob 一致，且卡片自带关闭按钮兜底。
     */
    target.showInactive()
    // 页面已就绪，渲染层的 screenshot:request 订阅此时一定存在。
    target.webContents.send('screenshot:request', options.payload)
  })

  void target.loadURL(resolveRendererUrl(options.devServerUrl, options.indexHtml))
}

/**
 * 渲染层报来「卡片需要多高」，这里换算成窗口高度并调整。
 *
 * 为什么高度要交给渲染层报：译文长度完全不可预知（一行 vs 二十行），固定高度要么
 * 留一大块空白、要么把结果截断。渲染层量「内容自然高度」最直接（见 ScreenshotOverlay.vue
 * 里 reportHeight 的说明 —— 它**不能**去量卡片自己被窗口夹住后的高度）。
 *
 * 调整时**顶部固定、向下生长**；若这样会顶出工作区底部，就整体上移，保证卡片完整可见。
 * 超过上限（PANEL_MAX_HEIGHT，或屏幕太矮时的工作区高度）的部分由卡片内部滚动。
 */
export function resizeScreenshotPanel(contentHeight: number): void {
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  if (!Number.isFinite(contentHeight) || contentHeight <= 0) return

  const bounds = overlayWindow.getBounds()
  const workArea = screen.getDisplayMatching(bounds).workArea
  const maxHeight = resolveMaxHeight(workArea)
  const next = Math.min(
    Math.max(Math.round(contentHeight) + PANEL_SHADOW_PADDING * 2, PANEL_MIN_HEIGHT),
    maxHeight,
  )
  if (next === panelHeight) return
  panelHeight = next

  const maxBottom = workArea.y + workArea.height - PANEL_SCREEN_MARGIN
  const y = bounds.y + next > maxBottom
    ? Math.max(workArea.y + PANEL_SCREEN_MARGIN, maxBottom - next)
    : bounds.y

  /**
   * 宽度显式传回当前值、不省略：`setBounds` 接收的是**完整** bounds，
   * 省掉 width 会让它按默认值走，卡片宽度就不受控了。
   *
   * `resizable: false` 不会挡住这次调整 —— 实测：
   * 该配置下 setBounds 改高度照样生效（158 → 320），它限制的是用户手动拖边框。
   */
  overlayWindow.setBounds({ x: bounds.x, y, width: bounds.width, height: next }, false)
}

/** 关闭面板；未打开时是空操作。 */
export function closeScreenshotOverlay(): void {
  // 面板关掉后缓冲区里的增量已无接收方：留着只会在下次开面板时被误发（key 里带的是旧 runId，
  // 渲染层会丢弃，但白占内存与一次无意义的 IPC）。定时器一并收掉。
  if (progressFlushTimer) {
    clearTimeout(progressFlushTimer)
    progressFlushTimer = null
  }
  pendingProgress.clear()
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.close()
  }
  overlayWindow = null
}

/**
 * 把截图任务（提取文字 / AI翻译）的结果推回面板。
 *
 * 走事件而不是让 `invoke` 直接返回：任务可能跑十几秒（视觉模型），期间用户还可能
 * 连点另一个按钮，用事件回推能让渲染层按 `task` 分别落进对应面板，不必把
 * 「哪个结果属于哪次点击」绑在 Promise 的先后顺序上。
 */
export function sendScreenshotTaskResult(payload: ScreenshotTaskResultPayload): void {
  flushScreenshotTaskProgress()
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  overlayWindow.webContents.send('screenshot:task-result', payload)
}

/**
 * 流式增量的合帧缓冲。
 *
 * 为什么不在服务层直接逐分片 send：模型的分片粒度是 token 级（实测一秒可达几十个），
 * 每个都过一次 IPC 会让面板窗口自己成为瓶颈 —— 而这条链路本来就是为了让界面更跟手。
 * 这里把 40ms 内的增量拼成一条再发：人眼在这个量级上已经分辨不出延迟，
 * IPC 次数却降了一个数量级。与「文档 AI 助手」逐条直发不同，那是因为它的消息本就更稀疏。
 */
const PROGRESS_FLUSH_INTERVAL_MS = 40
/** 待发送的增量文本，按 task 分别累积（两个任务可能同时在跑）。 */
const pendingProgress = new Map<string, string>()
let progressFlushTimer: NodeJS.Timeout | null = null

/**
 * 把缓冲区里还没发出的增量立刻推给面板。
 *
 * 两处调用：任务失败（先 flush 再报错，否则最后 40ms 的本会被丢掉）与用户点「停止」
 * （停止不走错误通道，若不补这一次，停止前的正文会留在缓冲区里 —— 而那正是用户要留下的）。
 */
export function flushScreenshotTaskProgress(): void {
  if (progressFlushTimer) {
    clearTimeout(progressFlushTimer)
    progressFlushTimer = null
  }
  if (!pendingProgress.size) return
  const batches = [...pendingProgress.entries()]
  pendingProgress.clear()
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  for (const [key, delta] of batches) {
    // key 形如 `<runId>\u0000<task>`；runId 缺省时以空串占位，与渲染层的配对口径一致。
    const separator = key.indexOf('\u0000')
    const payload: ScreenshotTaskProgressPayload = {
      runId: key.slice(0, separator) || undefined,
      task: key.slice(separator + 1) as ScreenshotTaskProgressPayload['task'],
      delta,
    }
    overlayWindow.webContents.send('screenshot:task-progress', payload)
  }
}

/**
 * 把一次流式增量推回面板（已做合帧，见 PROGRESS_FLUSH_INTERVAL_MS）。
 *
 * `runId` 与结果载荷同一套配对口径：连按两次 ⌘⇧S 时，旧流的增量必须能被渲染层丢弃，
 * 否则会在新面板里滚出上一张图的译文。
 */
export function sendScreenshotTaskProgress(payload: ScreenshotTaskProgressPayload): void {
  if (!payload.delta) return
  const key = `${payload.runId ?? ''}\u0000${payload.task}`
  pendingProgress.set(key, (pendingProgress.get(key) ?? '') + payload.delta)
  if (progressFlushTimer) return
  progressFlushTimer = setTimeout(flushScreenshotTaskProgress, PROGRESS_FLUSH_INTERVAL_MS)
}

/** 把截图任务的失败信息推回面板（渲染层据此在结果区展示错误）。 */
export function sendScreenshotTaskError(message: string): void {
  // 失败时先把缓冲区里的增量发掉：否则「最后 40ms 的内容」会随错误一起被丢弃，
  // 用户看到的是「内容停在某个字上，然后一条报错」，像是被截断了。
  flushScreenshotTaskProgress()
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  overlayWindow.webContents.send('screenshot:task-error', message)
}

export function hasScreenshotOverlay(): boolean {
  return Boolean(overlayWindow && !overlayWindow.isDestroyed())
}

/**
 * 把「问AI 正在跑哪个工具」推回面板。
 *
 * 与增量走不同的通道（而不是塞进 progress 的 delta）：那个字段是**回答正文**，
 * 渲染层会把它拼进结果并逐字演出来。工具名一旦混进去，用户就会在回答里看到
 * 「read_file」这种字样。
 */
export function sendScreenshotTaskActivity(payload: ScreenshotTaskActivityPayload): void {
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  overlayWindow.webContents.send('screenshot:task-activity', payload)
}

/**
 * 判断某个 window 是不是「截图 / 划词浮层」这张小卡片。
 *
 * ── 为什么工具层需要它（2026-10-23）────────────────────────────────────
 * 工具集在「问AI」里也与主 Agent 完全一致了，于是 `sidebar_open_terminal` /
 * `open_terminal` / `webview_*` 这条链路也会从这张卡片里被触发。而它们的实现都是
 * 「先问 `BrowserWindow.getFocusedWindow()`，把请求投给当前聚焦的窗口」——
 * 用户正对着这张卡片敲字，焦点就在卡片上，请求于是被投进卡片自己的 webContents：
 * 那边没有渲染侧的处理逻辑，`await` 一直等到 8s 超时，模型最后只得到一句
 * 「Error: timeout」。用户看到的现象就是「让它开终端，它说失败了」。
 *
 * 因此这几个工具在挑目标窗口时必须把这张卡片排除掉，让请求落到主窗口。
 */
export function isScreenshotOverlayWindow(window: BrowserWindow | null | undefined): boolean {
  if (!window || window.isDestroyed()) return false
  return window === overlayWindow
}

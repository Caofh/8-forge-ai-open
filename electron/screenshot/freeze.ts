import { BrowserWindow, screen } from 'electron'
import { execFile } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getScreenshotTempDir } from '../app/paths'

/**
 * 「冻结所有显示器画面」——按下快捷键的瞬间把每块屏定格，框选期间屏幕不再变化。
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────
 * 需求是「开始截屏时锁定当前所有显示器的屏幕帧状态，避免屏幕正在进行任务时来回移动」。
 * 而系统自带的交互式框选（`screencapture -i`）**不会冻结画面**。实测（一块每 800ms
 * 换一次底色的测试窗，在 `-i` 进行中抓同一像素）：
 *
 *   A（无 -i）           = blue
 *   B（-i 中，2.0s 后）  = magenta
 *   C（-i 中，3.5s 后）  = red
 *
 * 颜色一直跟着时间走 —— 说明用户在框选时，底下正在跑的软件照常在动（终端滚日志、
 * 页面在加载、视频在播）。框到一半目标已经移走，正是需求里要消掉的现象。
 *
 * ── 做法：先抓帧，再把帧铺回屏幕上当「冻结层」──────────────────────────
 *   1. 用 `screencapture -x -R <display.bounds>` **逐屏**抓一张 PNG
 *      （实测 3 块屏并行抓完 130~180ms）；
 *   2. 每块屏上开一个无边框窗口把这张 PNG 铺满，窗口层级 `screen-saver`、
 *      `setIgnoreMouseEvents(true)`、`showInactive()`、`focusable: false`；
 *   3. 冻结层之上再拉起系统 `-i` 做框选；截完 / 取消 / 失败后**立刻**拆掉冻结层。
 *
 * 为什么必须「先抓帧、再铺帧」而不是直接盖一层半透明遮罩：遮罩挡不住底下内容的变化，
 * 用户框到的仍然是移动中的画面（只是暗一点），解决不了问题。
 *
 * ── 为什么冻结层不会挡住系统框选 ────────────────────────────────────────
 * 实测窗口层级（`CGWindowListCopyWindowInfo`）：
 *
 *   系统 -i 的选择器窗口  level = 2147483631
 *   本模块的冻结层        level = 101        ← `setAlwaysOnTop(true, 'screen-saver')`
 *   菜单栏                level = 24
 *   程序坞                level = 20
 *
 * 冻结层远在系统选择器之下，因此十字光标与橡皮框照常绘制、照常响应鼠标；同时高于
 * 菜单栏与程序坞，冻结帧看起来是一张完整屏幕，上下边缘不会露出「活的」那一条。
 *
 * ── 为什么用「文件 + loadFile」而不是把图内联进 dataURL ──────────────────
 * 一张 2560×1440 的 PNG base64 之后有好几 MB，塞进 `loadURL('data:text/html,<img src=…>')`
 * 会被 Chromium 判成非法 URL（实测 ERR_INVALID_URL，页面根本加载不出来）。因此把 PNG
 * 与一份小 HTML 一起写进临时目录、HTML 用**相对路径**引用同目录的 PNG，再 `loadFile`。
 *
 * ── 为什么解冻必须显式 `setSimpleFullScreen(false)`（这里踩过坑）─────────
 * `setSimpleFullScreen(true)` 改的是**应用级**的演示选项，而不是某个窗口的属性。
 * Electron 的 `NativeWindowMac::SetSimpleFullScreen()`：
 *
 *   simple_fullscreen_options_ = [NSApp currentSystemPresentationOptions];   // 记下原值
 *   [NSApp setPresentationOptions:AutoHideDock | AutoHideMenuBar];           // 应用级生效
 *
 * 而 `destroy()` **不会**把它还原：`~NativeWindowMac()` 是 `= default`，析构里没有任何
 * 还原逻辑。于是「只 destroy」的写法会把 `AutoHideDock` 永久留在系统上 —— 表现就是
 * 需求里报的现象：**用过一次截屏之后，左侧程序坞再也不出现、菜单栏也不再出现**，
 * 且此后一直如此（只有下次截屏又走一遍、或手动去系统设置里拨一下 Dock 才能恢复）。
 *
 * 实测数据（`screen.getPrimaryDisplay().workArea.x` 就是「程序坞占位宽度」：本机程序坞
 * 可见时为 46，被自动隐藏时为 0，用它当判据比肉眼看更可靠）：
 *
 *   基线                                  workArea.x = 46
 *   simpleFullScreen(true) 期间           workArea.x = 0
 *   只 destroy()，之后 +1.5s / +4s        workArea.x = 0    ← 不还原（bug 的成因）
 *   只 hide() + destroy                   workArea.x = 0    ← 也不还原
 *   setSimpleFullScreen(false) 后         workArea.x = 46   ← 唯一有效的还原
 *
 * ── 多块屏时必须**倒序**解冻（同一个坑的第二次）─────────────────────────
 * `SetSimpleFullScreen()` 每次进入都会把「当时的演示选项」存进**那一扇窗口自己的**
 * `simple_fullscreen_options_`，退出时再写回 `[NSApp setPresentationOptions:]`。
 * 三块屏依次进入时，第 2、3 扇存下来的其实**已经是**被第 1 扇改过的值
 * （AutoHideDock | AutoHideMenuBar），于是「谁最后退出，谁决定最终状态」：
 *
 *   进入顺序 w1 → w2 → w3      各自存下： w1 = P（原始）  w2 = A（已被 w1 改过）  w3 = A
 *   退出 FIFO（w1→w3）          最终值 = A   ← 程序坞与菜单栏永久隐藏
 *   退出 LIFO（w3→w1）          最终值 = P   ← 恢复正常
 *
 * 实测（判据同上：程序坞常显 46 / 被自动隐藏 0；三块屏，每次都走完整的
 * 「冻结 → screencapture -i → 解冻」链路）：
 *
 *   冻结层全显示          workArea.x = 0
 *   FIFO 解冻后           workArea.x = 0    ← 程序坞不再出现（需求里报的现象）
 *   LIFO 解冻后           workArea.x = 46   ← 正常
 *
 * 所以 `thaw()` 必须按「进入 simple fullscreen 的顺序」的倒序退出。此前「正序、逆序都能还原」
 * 的结论是在单块屏上测的 —— 只有一扇窗口时谁先谁后都一样，多屏才暴露出来。
 *
 * 注意判据只能是**进入顺序**（= reveal 顺序），不能是建窗数组的顺序：多块屏的页面是并行
 * 加载的，谁先加载完谁先进数组，那个顺序本身不确定（见 `revealed` 的注释）。
 *
 * 结论：解冻 = 按**进入顺序的倒序**对每扇窗口做 `hide()` → `setSimpleFullScreen(false)`
 * → `destroy()`。三步之间的顺序不能变，窗口之间的顺序同样不能变。
 * `hide()` 在前是因为还原动作本身带 `setFrame:…animate:YES`（窗口边框会动画回缩），
 * 冻结层占满整块屏，不先藏起来会看到明显的一帧回缩动画。
 *
 * ── 本应用自己在原生全屏时：整次冻结直接不做（崩溃 / 卡死整块屏的成因）──────
 * 上面的分析说明 `setSimpleFullScreen` 改的是**应用级**的 presentation options。而本应用
 * 自己处在 native fullscreen（绿色按钮 / ⌃⌘F）时，这套选项的**所有权在 AppKit 的全屏
 * 状态机手里**：进入全屏时它保存一次原值、退出时再写回。我们再覆盖一次，状态机记下的
 * 就是「被改过的」值，退出全屏时写回的也是它 —— 菜单栏与程序坞从此停在「自动隐藏」，
 * 而窗口 Server 记录的全屏切换事务与 Space 状态也不再同步。
 *
 * 另外 `SetSimpleFullScreen()` 里 `SetStyleMask(false, NSWindowStyleMaskTitled)` 与解冻时的
 * `[window_ setStyleMask:simple_fullscreen_mask_]` 都走 `-[NSWindow setStyleMask:]`；在全屏
 * 状态的进程里做这种 visual atomic change，AppKit 会抛 `NSInternalInconsistencyException`。
 * 该异常从原生层抛出，**JS 侧 try/catch 捕不到**，进程直接被 `_crashOnException:` 带走 ——
 * 就是用户看到的「有时闪退」。实测崩溃日志（本机 2026-10-19，三次同一签名）：
 *
 *   exception: EXC_BREAKPOINT / SIGTRAP（byProc exc handler）
 *   faulting thread: CrBrowserMain
 *      -[NSApplication _crashOnException:]
 *      -[NSApplication reportException:]
 *      NSApplicationUncaughtExceptionHandler
 *        NSPerformVisuallyAtomicChange
 *          -[NSWindow setStyleMask:]
 *            Electron Framework  ← SetSimpleFullScreen
 *
 * 另一半症状「卡在全屏 Space 里、连 Spaces 都切不了」来自冻结层本身：它是 `screen-saver`
 * 层级、且（在别的应用全屏时）带 `CanJoinAllSpaces` 的窗口，一旦在本应用自己的全屏 Space
 * 里建出来，会把那个 Space 的归属搅乱，系统就切不走了。
 *
 * 所以判据很干脆：**本应用有窗口处在 native fullscreen 时，整次冻结直接跳过**
 *（`freezeAllDisplays()` 立刻返回 noop）—— 不建冻结窗口、不进 simple fullscreen、
 * 不写 presentation options。代价只是「在自己全屏时框选期间画面会动」，
 * 换来的是不闪退、Space 不被卡住；而全屏时屏幕上几乎只有本应用的静态内容，
 * 定格带来的收益本来就最小。框选（`screencapture -i`）与出图完全不受影响。
 *
 * ── 冻结帧的保真度（实测）──────────────────────────────────────────────
 * 「冻结前抓的帧」与「冻结层显示后从屏幕上再抓一次同区域」逐像素比对：
 *
 *   主屏（1512×982 @2x）选区 707200 像素 → 差异 0 个像素（max=0）
 *   三块屏整屏比对                      → maxDelta 0~1
 *
 * 也就是说冻结层不是「近似复刻」，铺回去的就是同一份像素，用户框选的坐标与最终裁出来
 * 的图像完全对得上。
 */

/** 冻结运行时目录前缀；`clearStaleFreezeDirs()` 按它清理上一次的残留。 */
const FREEZE_DIR_PREFIX = 'freeze-'
const FREEZE_FRAME_PREFIX = 'frame'
const FREEZE_PAGE_PREFIX = 'page'
/**
 * 页面把 `document.title` 改成这个值 = 帧图像已解码完成（可以显示了）。
 *
 * 为什么需要这个握手：`loadFile` 只保证 HTML 解析完，此刻 `<img>` 可能还在解码。
 * 直接 `show()` 会先闪一帧黑屏（窗口 backgroundColor 是黑的），在「按快捷键的瞬间」
 * 这种视觉敏感点上非常明显。
 */
const FREEZE_PAGE_READY_TITLE = 'ready'
/** 初值，用来区分「页面自带的标题」与「解码完成信号」。 */
const FREEZE_PAGE_PENDING_TITLE = 'pending'
/** 等页面就绪的上限：超时也照常显示（宁可先显示，也别让冻结层卡着不出现）。 */
const FREEZE_PAGE_TIMEOUT_MS = 3000
/** 系统截图命令（与 service.ts 用同一个可执行文件）。 */
const SCREENCAPTURE_BIN = '/usr/sbin/screencapture'

/** 一次冻结：已建好的窗口 + 它们共用的临时目录。 */
interface FreezeSession {
  /** 拆掉冻结层并删掉临时文件；可重复调用（幂等）。 */
  thaw: () => void
}

/** 单块屏的帧：显示器 + 落在临时目录里的 PNG 路径。 */
interface FreezeFrame {
  display: Electron.Display
  imagePath: string
}

/**
 * 冻结层页面：一张铺满窗口的帧图 + 一个「解码完成」握手。
 *
 * `width/height: 100%` 且窗口 bounds 与显示器 bounds 完全一致，因此 PNG 是按
 * 「1 逻辑像素 = 1 设备像素×scaleFactor」原样铺开的，不产生重采样。
 * 这里刻意**不用** `object-fit: contain`（会留黑边）与 `background-size: cover`（会裁切）。
 */
function buildFreezePage(imageFileName: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${FREEZE_PAGE_PENDING_TITLE}</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #000; }
  img { display: block; width: 100%; height: 100%; }
</style>
</head>
<body>
<img id="frame" src="./${imageFileName}" alt="" draggable="false">
<script>
  var frame = document.getElementById('frame')
  var markReady = function () { document.title = '${FREEZE_PAGE_READY_TITLE}' }
  if (frame.complete) markReady()
  else {
    frame.addEventListener('load', markReady)
    // 图读不出来也要放行：否则窗口一直不显示，用户会觉得「按了快捷键没反应」。
    frame.addEventListener('error', markReady)
  }
</script>
</body>
</html>
`
}

/** 抓一块屏到指定文件；失败（无文件 / 命令报错）时返回 false，由调用方跳过这块屏。 */
function captureDisplayToFile(display: Electron.Display, filePath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      SCREENCAPTURE_BIN,
      // `-R x,y,width,height` 用全局逻辑坐标指定区域（`display.bounds` 与它同一套坐标系）；
      // `-x` 不播放快门声（这一次抓帧是「顺手一拍」，更不该有声音）；
      // `-t png` 固定格式。刻意不加 `-C`（带光标）：冻结帧里不该有鼠标。
      ['-x', '-R', `${display.bounds.x},${display.bounds.y},${display.bounds.width},${display.bounds.height}`, '-t', 'png', filePath],
      (error) => {
        if (error) {
          console.warn('[8-forge-ai] failed to capture freeze frame:', display.id, error)
          resolve(false)
          return
        }
        resolve(true)
      },
    )
  })
}

/**
 * 建好一块屏的冻结窗口并**等它把帧解码完**，但**先不显示**。
 *
 * 拆成「建窗加载」与「显示」两步（后者见 revealFreezeWindow）是为了让多块屏的页面
 * 并行加载（省掉串行的 300ms×N），同时又保证 `setSimpleFullScreen` 是**逐个**调用的：
 * 它是一次窗口层级 / Spaces 的切换，几块屏同时切容易互相打架。
 */
async function createFreezeWindow(
  display: Electron.Display,
  pagePath: string,
  floatingOverOtherApps: boolean,
): Promise<BrowserWindow | null> {
  const target = new BrowserWindow({
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
    frame: false,
    // 冻结层代表「一整块屏」，四角不能有底色与投影，否则边缘会露出底下正在动的画面。
    hasShadow: false,
    backgroundColor: '#000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    // 必须允许进全屏：下面靠 `setSimpleFullScreen` 拿到与显示器完全一致的 bounds。
    fullscreenable: true,
    skipTaskbar: true,
    show: false,
    alwaysOnTop: true,
    /**
     * 不抢键盘焦点：冻结发生在「用户正在别的应用里打字」的时刻（这正是快捷键的用法），
     * 若能成为 key window，一次 ⌘⇧S 就会把用户的输入打断。与面板的 `showInactive()`
     * 是同一个理由，这里再多一道保险。
     */
    focusable: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  /**
   * 'screen-saver' 层级（实测落到 level=101）：高于菜单栏（24）与程序坞（20），
   * 低于系统 -i 的选择器（2147483631）。见文件头「为什么冻结层不会挡住系统框选」。
   */
  target.setAlwaysOnTop(true, 'screen-saver')
  /**
   * 只在**本应用不是前台**时才申请「浮在别的应用全屏之上」。
   *
   * 这一次调用不只是给窗口加一个标志位：Electron 会顺手做一次**进程级**的类型转换
   * （UIElement ↔ Foreground，见 dock-guard.ts 文件头），转换过程中应用里所有窗口
   * （包括主窗口）的层级都会被重排一遍。用户在 8-forge-ai 里按 ⌘⇧S 时，当前 Space
   * 就是本应用自己的，没有任何别的应用全屏窗口需要盖住 —— 这次转换纯属多余，
   * 代价却是主窗口被打回后面的软件之下。
   *
   * 反过来，前台是别的应用时（尤其是它正处在 native fullscreen），这次转换正是
   * 冻结层能被看见的前提，不能省。
   *
   * 取舍：前台是本应用、但某块副屏上恰好摆着别的应用的 native fullscreen 窗口时，
   * 不转换意味着那块屏的冻结帧可能被它盖住（定格效果在那一块屏上失效）。这是刻意
   * 接受的代价 —— 「按一次快捷键就把主窗口层级打散、被后面的软件盖住」是每次都会
   * 发生的常态问题，而上述组合很少见，且退化只影响冻结帧的可见性，不影响框选与出图。
   */
  if (floatingOverOtherApps) {
    target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  }

  const decoded = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, FREEZE_PAGE_TIMEOUT_MS)
    target.webContents.on('page-title-updated', (_event, title) => {
      if (title === FREEZE_PAGE_PENDING_TITLE) return
      clearTimeout(timer)
      resolve()
    })
  })

  try {
    await target.loadFile(pagePath)
    await decoded
  } catch (error) {
    console.warn('[8-forge-ai] failed to load freeze page:', display.id, error)
    if (!target.isDestroyed()) target.destroy()
    return null
  }

  if (target.isDestroyed()) return null
  return target
}

/**
 * 显示一块屏的冻结窗口。
 *
 * `setSimpleFullScreen(true)` 在显示**之前**调用，且顺序不能改（与面板窗口同一套结论，
 * 见 window.ts）：直接 `show()` 会被 macOS 的 `constrainFrameRect` 约束进 workArea，
 * 副屏（bounds 带负 y）会被挪走，冻结帧就与显示器错位。实测 simple fullscreen 后
 * `getBounds()` 与 `display.bounds` 逐字段一致（三块屏都是）。
 *
 * 本函数**只在「本应用不在 native fullscreen」时才会被调用**（见 freezeAllDisplays 的
 * 早退），因此这里不必再判一次 —— 那种情况下这一整套（含 simple fullscreen）都不能碰，
 * 见文件头「本应用自己在原生全屏时：整次冻结直接不做」。
 */
function revealFreezeWindow(target: BrowserWindow): void {
  if (target.isDestroyed()) return
  target.setSimpleFullScreen(true)
  /**
   * 让鼠标事件穿透到下面：用户此刻要操作的是系统 -i 的选择器（在更高层级），
   * 冻结层只负责「显示冻结帧」，不该参与命中测试。
   */
  target.setIgnoreMouseEvents(true)
  target.showInactive()
}

/**
 * 当前是否有本应用的窗口处在 native fullscreen（绿色按钮 / ⌃⌘F 那种）。
 *
 * 判据只看 `isFullScreen()`，不看 `isSimpleFullScreen()`：后者是我们自己在冻结层上用的
 * 那套「应用级演示选项」开关，两者在 macOS 里是两套完全不同的状态机
 * （前者 = `NSWindowStyleMaskFullScreen` + 独立 Space，后者 = `[NSApp setPresentationOptions:]`），
 * 而正是「在前者的状态里动后者」会让窗口 Server 与 AppKit 的全屏事务打架
 * （见文件头「本应用自己在原生全屏时：整次冻结直接不做」）。
 *
 * 读失败时按「不在全屏」处理：那只是回到老行为，不该因为一次查询失败就让冻结完全失效。
 */
export function isAppInNativeFullscreen(): boolean {
  try {
    return BrowserWindow.getAllWindows().some((win) => !win.isDestroyed() && win.isFullScreen())
  } catch {
    return false
  }
}

/** 静默删除临时目录（删不掉不影响功能：下次截图前还会再清一遍）。 */
function removeDirQuietly(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (error) {
    console.warn('[8-forge-ai] failed to remove freeze dir:', dir, error)
  }
}

/** 空操作：调用方无需判断「这次到底冻没冻上」。 */
function noop(): void {}

export interface FreezeOptions {
  /**
   * 冻结层是否需要「浮在别的应用全屏之上」。
   *
   * 由 service.ts 按「按下快捷键那一刻本应用是不是前台」传入，与 dock-guard 用同一个
   * 判据：不需要时连 `setVisibleOnAllWorkspaces` 都不调用，进程类型与窗口层级保持原样。
   */
  floatingOverOtherApps: boolean
}

/**
 * 冻结当前所有显示器，返回「解冻」函数。
 *
 * 调用方**必须**在 `screencapture -i` 结束（无论成功、取消还是失败）后立刻调用它：
 * 冻结层是盖在真实屏幕之上的一张静态图，多留一秒用户就多一秒看不到自己的软件在做什么。
 * 建议放在 `finally` 里（见 service.ts 的 `captureWithFrozenDisplays`）。
 *
 * 单块屏抓帧失败时**跳过那块屏**（不冻结），而不是给它盖一张黑图：
 * 「那块屏照常可见」远好于「那块屏一片黑」。
 */
export async function freezeAllDisplays(options: FreezeOptions): Promise<() => void> {
  // 冻结靠 `screencapture`，只有 macOS 有（与 isScreenshotSupported 同一个前提）。
  // 这里刻意不 import isScreenshotSupported：service.ts 会 import 本模块，反向依赖会成环。
  if (process.platform !== 'darwin') return noop
  /**
   * 本应用自己有窗口处在 native fullscreen 时，**整次冻结直接跳过**（见文件头
   * 「本应用自己在原生全屏时：整次冻结直接不做」）：这条路径上建窗口 + simple fullscreen
   * 会把 AppKit 的全屏状态机与窗口 Server 的事务搅坏，表现为闪退或卡死 Space。
   *
   * 判据在这里读而不是由调用方传：这个模块是唯一建冻结窗口的地方，判据贴在它自己的
   * 建窗之前，才不会因为调用方换了别处而漏掉。调用时冻结窗口还不存在，
   * 因此这里读到的就是「本应用原本是否全屏」，不会被自己影响。
   */
  if (isAppInNativeFullscreen()) {
    console.info('[8-forge-ai] skip display freeze: app is in native fullscreen')
    return noop
  }

  const runDir = path.join(getScreenshotTempDir(), `${FREEZE_DIR_PREFIX}${randomUUID()}`)
  /**
   * 已显示的冻结层，按**进入 simple fullscreen 的顺序**记录（不是建窗顺序）。
   * `thaw()` 必须按它的倒序退出，否则演示选项会把 AutoHideDock 留在系统上。
   */
  const revealed: BrowserWindow[] = []
  let disposed = false

  const thaw = () => {
    // 幂等：调用方可能既在 finally 里调、又在异常分支里调。
    if (disposed) return
    disposed = true
    /**
     * 倒序遍历，见文件头「多块屏时必须倒序解冻」：每扇窗口退出时写回的是它进入那一刻
     * 记下的演示选项，只有让「最后一个进入的」**最先**退出，最后写回的才是原始值。
     */
    for (const target of [...revealed].reverse()) {
      if (target.isDestroyed()) continue
      /**
       * 三步顺序不能变，见文件头「为什么解冻必须显式 setSimpleFullScreen(false)」：
       *   hide()                     —— 先藏起来，避免看到边框动画回缩
       *   setSimpleFullScreen(false) —— **唯一**能还回程序坞与菜单栏的动作，绝不可省
       *   destroy()                  —— 最后才销毁窗口
       *
       * 逐窗口兜错：某一扇窗口还原失败时，剩下的窗口必须照常还原 ——
       * 只要漏掉一扇仍处于 simple fullscreen 的窗口，程序坞与菜单栏就还是隐藏状态。
       */
      try {
        target.hide()
        target.setSimpleFullScreen(false)
        target.destroy()
      } catch (error) {
        console.warn('[8-forge-ai] failed to restore freeze window:', error)
      }
    }
    removeDirQuietly(runDir)
  }

  try {
    mkdirSync(runDir, { recursive: true })
    const displays = screen.getAllDisplays()

    // 逐屏抓帧：并行执行（实测三块屏 130~180ms 抓完），否则串行会把「按下快捷键 → 定格」
    // 这段延迟拉长到肉眼可感。
    const frames = await Promise.all(
      displays.map(async (display): Promise<FreezeFrame | null> => {
        const imagePath = path.join(runDir, `${FREEZE_FRAME_PREFIX}-${display.id}.png`)
        const captured = await captureDisplayToFile(display, imagePath)
        return captured ? { display, imagePath } : null
      }),
    )
    const validFrames = frames.filter((frame): frame is FreezeFrame => frame !== null)

    if (!validFrames.length) {
      // 一块屏都没冻上：直接放弃，不要留一个空目录与一堆半成品状态。
      thaw()
      return noop
    }

    // 页面并行加载（每块屏一份 HTML，按相对路径引用自己那张 PNG）。
    const prepared = await Promise.all(
      validFrames.map(async (frame) => {
        const pagePath = path.join(runDir, `${FREEZE_PAGE_PREFIX}-${frame.display.id}.html`)
        writeFileSync(pagePath, buildFreezePage(path.basename(frame.imagePath)), 'utf8')
        return createFreezeWindow(frame.display, pagePath, options.floatingOverOtherApps)
      }),
    )

    /**
     * 逐个显示（见 revealFreezeWindow：simple fullscreen 不宜并发）。
     *
     * **每显示一扇就记进 `revealed`**，而不是在并行建窗时 push：`prepared` 的顺序取决于
     * 各块屏页面谁先加载完，本身不确定；而解冻必须按「进入 simple fullscreen 的真实顺序」
     * 倒着来（见文件头），所以顺序只能在真正进入的那一刻记下。
     */
    for (const target of prepared) {
      if (target && !target.isDestroyed()) {
        revealFreezeWindow(target)
        revealed.push(target)
      }
    }

    if (!revealed.length) {
      thaw()
      return noop
    }
    return thaw
  } catch (error) {
    // 冻结失败不该挡住截图：调用方照常拉起 -i，只是回到「不冻结」的老行为。
    console.warn('[8-forge-ai] failed to freeze displays:', error)
    thaw()
    return noop
  }
}

/**
 * 清掉上一次截图留下的冻结临时目录。
 *
 * 正常路径下 `thaw()` 已经删过；这里兜的是「进程异常退出 / 上一次截图中途崩掉」，
 * 与 service.ts 清中转 PNG 是同一类收尾。放在 `clearStaleCaptureFiles()` 里一起调用，
 * 两个入口（快捷键与 IPC）与退出清理都能覆盖到。
 */
export function clearStaleFreezeDirs(): void {
  try {
    const dir = getScreenshotTempDir()
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(FREEZE_DIR_PREFIX)) removeDirQuietly(path.join(dir, entry))
    }
  } catch {
    // 清理失败不影响本次截图。
  }
}

export type { FreezeSession }

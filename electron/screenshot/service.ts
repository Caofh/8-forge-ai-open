import { app, BrowserWindow, dialog, nativeImage, screen, shell, systemPreferences } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getScreenshotTempDir, isSingleModuleInstance } from '../app/paths'
import { SUPPORTS_SCREENSHOT } from '../app/platform'
import { AgentErrors } from '../../shared/agents/errors'
import type { ScreenshotRequestPayload } from '../../shared/bridge/ipc'
import type { AgentScreenshotTask } from '../../shared/agents/types'
import { getMainWindow } from '../main/window-manager'
import {
  acquireDockForScreenshot,
  disposeDockGuard,
  releaseDockForScreenshot,
} from './dock-guard'
import { clearStaleFreezeDirs, freezeAllDisplays, isAppInNativeFullscreen } from './freeze'
import { clearStalePickerDirs, openPicker } from './picker'
import { clearStaleScrollDirs, finishScrollCaptureIfActive, isScrollCaptureActive, runScrollCapture } from './scroll'
import { EDITOR_TEMP_PREFIXES, disposeScreenshotEditor } from './editor'
import {
  closeScreenshotOverlay,
  openScreenshotOverlay,
  type ScreenshotPanelPlacement,
} from './window'
import {
  ensureAccessibilityPermission,
  hasAccessibilityPermission,
  promptAccessibilityPermission,
  readSelectedText,
  SELECTION_ACCELERATOR,
} from './selection'

/**
 * 截图运行时：把「按快捷键 → 冻结画面 → 系统框选 → 拉起结果面板」这条链路收在一处。
 *
 * 为什么不让 IPC handler 直接调 `screencapture`：拉起面板需要 preload 路径、
 * `index.html` 路径与 dev server 地址，这三样只有 `main/index.ts` 知道
 * （它是 `dist-electron` / `dist` 目录结构的唯一定义处）。因此由 main 在启动时
 * 调一次 `configureScreenshotRuntime` 把这三样交进来，快捷键与 IPC handler
 * 共用同一个 `triggerScreenshotCapture()`，不会出现「两条入口两套参数」。
 *
 * ── 方案 B：框选交给系统 `screencapture -i` ──────────────────────────────
 * 旧实现「先整屏截下来、再让渲染层在铺满屏幕的无边框窗口里框选」有两个后果：
 *   1. 框选期间整块屏被截图盖住并压暗，用户看不到也点不到别的软件；
 *   2. 整屏 Retina PNG（base64 后近 14MB）要先跨进程进渲染层，再被裁掉 99%。
 * 现在改成：系统自己出十字遮罩（那几秒是正常的截图交互，截完立刻消失），
 * `-i` 直接产出**选区图**，主进程只把这一小块交给面板。
 *
 * ── 冻结画面：`-i` 自己不会定格，所以由我们补上（见 freeze.ts）──────────
 * 需求：「开始截屏时，要锁定当前所有显示器的屏幕帧状态，避免屏幕正在进行任务时候
 * 来回移动」。系统 `-i` 的遮罩底下，画面照常在动（终端滚日志、页面在加载），
 * 框到一半目标就移走了。因此框选前先把每块屏的当前帧抓下来、原样铺回去当冻结层，
 * 框选结束后立刻拆掉。
 *
 * 顺序上有一处不能调换：**解冻必须在打开面板之前**。冻结层是 `screen-saver` 层级
 * （实测 level=101），而结果面板是 `floating` —— 冻结层不退，面板会直接压在它下面，
 * 用户看不到自己刚截出来的译文。因此冻结只包住 `runInteractiveCapture()` 这一段
 *（见 `captureWithFrozenDisplays`），而不是整条链路。
 *
 * ── 程序坞与菜单栏：链路期间「先借后还」（见 dock-guard.ts）────────────────
 * 截图窗口都要 `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`
 * 才能浮在别的应用全屏之上，而 Electron 内部这会触发一次进程类型转换
 *（`DockHide()` → UIElement），附件型应用按定义没有程序坞图标与菜单栏。
 * 早先这条链路上没有对应的还原，于是「用过一次截屏之后程序坞与菜单栏就再也不出现」。
 * 现在由 `acquireDockForScreenshot()` / `releaseDockForScreenshot()` 成对包住整条链路：
 * 借用发生在建窗之前，归还在 `finally`（此时面板已建好，见 `triggerScreenshotCapture`）。
 *
 * ── 但「借」只在真正需要时发生（前台时一律不动层级）──────────────────────
 * 那次进程类型转换是**进程级**的，它会把本应用所有窗口重新挂靠一遍。所以用户在自己窗口里
 * 按 ⌘⇧S（本应用是前台）时，不能做这次转换 —— 否则主窗口的层级会被打散、被后面的软件
 * 盖住，也就是需求里报的「截个图，当前应用被后面的软件覆盖了」。
 * 本应用是前台时当前 Space 就是自己的，也不存在需要盖住的其他应用全屏窗口。
 *
 * 因此整条链路上有一个统一判据 `wasActiveBeforeCapture = app.isActive()`，它同时决定：
 *   - dock-guard 是否做进程类型转换（`needsFloatingOverOtherApps`）；
 *   - 冻结层是否申请 `setVisibleOnAllWorkspaces`（FreezeOptions）；
 *   - 结果面板的可见性策略（`ScreenshotPanelPlacement`）；
 *   - 框选结束后要不要把前台还回来（restoreActivationIfNeeded）。
 * 共用同一个值，不能各读一次：冻结层一铺上，`app.isActive()` 就已经被影响了。
 *
 * ── 另一个判据：本应用自己在 native fullscreen 时，两条路都必须绕开转换类动作 ──
 * `app.isActive()` 只回答「本应用是不是前台」，回答不了「本应用是不是正独占一个全屏
 * Space」。后者由 `isAppInNativeFullscreen()`（见 freeze.ts）单独读，它把整条链路分成
 * 两种必须区别对待的情形：
 *
 *   1. 冻结层：整次跳过（`freezeAllDisplays()` 内部早退）。`setSimpleFullScreen` 改的是
 *      应用级 presentation options，而全屏时这套选项归 AppKit 的全屏状态机管；此时覆盖它
 *      会让 `-[NSWindow setStyleMask:]` 抛 `NSInternalInconsistencyException`，
 *      该异常从原生层抛出、JS 侧 try/catch 捕不到，进程直接闪退；即使不崩，也会把应用
 *      锁在那个全屏 Space 里切不出去。
 *
 *   2. 进程类型转换：同样不能做。`setVisibleOnAllWorkspaces`（DockHide → UIElement）在
 *      全屏 Space 里会让窗口 Server 的全屏事务错乱。因此这一条下也不做 dock 借用。
 *
 * 面板则走第三条路：不进「所有 Space」、不转进程类型，只申请
 * `FullScreenAuxiliary`（`placement: 'own-fullscreen-space'`），让它留在本应用自己的
 * 全屏 Space 里。
 */

/** macOS 屏幕录制权限设置页（Privacy_ScreenCapture 是唯一能直接定位到该项的锚点）。 */
const SCREEN_CAPTURE_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
/**
 * macOS 权限设置页：划词翻译取词失败时的引导出口。
 *
 * 为什么是「辅助功能」而不是「自动化」：AX 主路径直接归它管（缺它时
 * `AXUIElementCopyAttributeValue` 返回 `kAXErrorAPIDisabled` -25211）。
 * ⌘C 兜底走的是 System Events，除了「辅助功能」之外系统还会在第一次调用时
 * 单独弹一次「自动化（Apple Events）」授权框 —— 那一次由系统自己负责，
 * 它的设置页地址在不同 macOS 版本上也不稳定，因此不当成引导目标。
 */
const SELECTION_PERMISSION_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
/** 中转文件名固定，每次截图前先删旧文件，避免读到上一轮的残留图。 */
const CAPTURE_FILE_NAME = 'capture.png'
/**
 * 框选后自动执行的任务。
 *
 * 这个功能的入口是「看到一段看不懂的文字，想立刻知道意思」，所以框完就该出译文
 * （与 Bob 的形态一致）。要改成「等用户点按钮」只需把这里换成 null。
 */
const SCREENSHOT_AUTO_TASK: AgentScreenshotTask | null = 'translate'

export type { ScreenshotRuntimeOptions } from './runtime'

/**
 * 运行时配置的**唯一存放处**在 runtime.ts（叶子模块）。
 *
 * 这里保留同名 re-export：service.ts 与 editor.ts 的既有调用点都从 `./service`
 * 取它，把配置搬走后不该逼所有调用点跟着改 import 路径。真正重要的是
 * editor.ts 只依赖 runtime.ts，不会与 service.ts 形成循环依赖。
 */
export { configureScreenshotRuntime, getScreenshotRuntime } from './runtime'
import { getScreenshotRuntime } from './runtime'

/**
 * 建截图窗口需要的三样路径（从运行时配置里取）。
 *
 * 单独抽成一个函数而不是每处写三行 `runtime.preload / indexHtml / devServerUrl`：
 * 这类「一定要三样齐全」的配置被摊开后，漏一样就是运行起来才发现的空白窗口。
 */
function screenshotWindowPaths() {
  const runtime = getScreenshotRuntime()
  return {
    preload: runtime?.preload ?? '',
    indexHtml: runtime?.indexHtml ?? '',
    devServerUrl: runtime?.devServerUrl,
  }
}

/** 同一时刻只允许一次交互式截图，避免连按快捷键叠出多个系统选区。 */
let captureInFlight = false
/** 同一时刻只允许一次滚动截屏（它比普通截图跑得久，连按会开出第二套工具栏）。 */
let scrollInFlight = false

/**
 * 本次截图（最近一次成功框选出来的那一张）。
 *
 * 为什么要在主进程留一份：结果面板上的「编辑截图」按钮只需要**意图**（「编辑我刚截的这张」），
 * 不该把几 MB 的 dataURL 再从渲染层回传到主进程 —— 编辑器窗口就在主进程这边建。
 * 面板手上当然也有这张图，但两条链路各自持有一份会让「哪份是最新的」变成一个需要
 * 解释的问题；这里只留最近一次，语义唯一。
 *
 * `null` 表示此刻没有可编辑的图（划词翻译、或还没截过）。
 */
let lastCapture: { dataUrl: string; width: number; height: number; anchor: Electron.Point } | null = null

/**
 * 取「最近一次截图」。面板点「编辑截图」时由 IPC handler 读取，
 * `dataUrl` 有值时优先用它（渲染层若自己合成过一张图，以它为准）。
 */
export function getLastCapture() {
  return lastCapture
}

/** 截图仅支持 macOS：`screencapture` 是系统自带命令，Windows/Linux 无对应实现。 */
export function isScreenshotSupported(): boolean {
  // 判据收口在 electron/app/platform（渲染层通过 bridge:get-platform-capabilities 读同一份），
  // 不再各处硬编码 process.platform。
  return SUPPORTS_SCREENSHOT
}

/**
 * 「截图翻译」与「划词翻译」在当前进程里是否**允许使用**。
 *
 * ── 为什么要禁用（这是本功能的真实缺陷，不是保险丝）──────────────────────
 * 顶部 G / D 图标会拉起**独立的进程**（git-tree 独享 / 文档独享），而这两个功能
 * 依赖的 ⌘⇧S、⌥F 是 `globalShortcut` 全局注册。实测两个进程都能注册成功，
 * 且系统把同一次按键**广播给两个进程**，结果是按一次 ⌘⇧S 同时跑两条截图链路
 * （两个 `screencapture -i` 抢屏、叠两个面板），⌥F 同时取两次词。
 *
 * 更直接的矛盾：这两个功能的唯一落点是会话区的译文小卡片，而 git-tree 独享 /
 * 文档独享窗口里根本没有 AgentPanel —— 功能在那里**没有承载物**。
 *
 * 因此单模块实例整体禁用：不注册全局快捷键（见 main/index.ts），
 * 且两条 IPC 入口直接返回 null（双保险：渲染层的按钮万一还能点到，也不会生效）。
 *
 * 注意判据**不能**用 `isTempInstance()`：顶部「打开新窗口」拉起的也是临时实例，
 * 但那是一个完整的应用窗口，截图 / 划词在那里应当照常可用。
 */
export function isTranslateFeatureEnabled(): boolean {
  return !isSingleModuleInstance()
}

/**
 * 屏幕录制权限是否已授予。
 *
 * 这一步不能省，因为 `screencapture` 在**权限被拒时依然返回退出码 0**，
 * 只是悄悄截到一张纯壁纸（实测）。若只看退出码，用户会拿到一张空图，
 * 还会以为是识别失败——所以先查权限，把「没授权」这类失败挡在前面并给出引导。
 */
function hasScreenCapturePermission(): boolean {
  if (!isScreenshotSupported()) return false
  try {
    return systemPreferences.getMediaAccessStatus('screen') === 'granted'
  } catch {
    // 状态查询本身失败时不挡住截图：交给 screencapture 自己去触发系统授权弹窗。
    return true
  }
}

function captureFilePath(): string {
  return path.join(getScreenshotTempDir(), CAPTURE_FILE_NAME)
}

/**
 * 拉起**系统交互式**框选，拿到选区图。
 *
 * ── 为什么用 `-i` 而不是「整屏 `-R` 再自己裁」 ──────────────────────────
 * 见文件头：系统遮罩只在「正在框选」的几秒存在，用户其余时间照常看得到、点得到别的软件；
 * 而且一步产出选区图，省掉整屏图跨进程搬运与再裁剪。
 *
 * ── 参数为什么是这几个 ─────────────────────────────────────────────────
 *   `-i`       交互式框选（必需）
 *   `-x`       不播放快门声（静默截图，符合「不打扰当前工作」的用法）
 *   `-s`       只允许鼠标选区：默认 `-i` 时按空格会切到「窗口模式」，
 *              那会截出带阴影的整窗图，与「框一句话来翻译」的用法不符
 *   `-t png`   固定输出格式
 *
 * ── 为什么刻意**不设 timeout** ─────────────────────────────────────────
 * 这里曾经考虑过「20s 上限防呆」，但实测：
 * 被 SIGKILL 掉的交互会话会**污染后续调用**——紧接着的几次 `-i` 会在 0.3~1.7s 内
 * 「退出码 0 且不产生文件」，看起来就像「-i 不可用」。若真给个超时去杀，用户只要连着
 * 几次慢一点，功能就会自己把自己搞坏。
 * 因此「等多久」完全交给用户：不想截了按 Esc，`screencapture` 会自己退出。
 * （同样的原因，服务里不做「定时清理卡住的截图进程」这类动作。）
 *
 * ── 取消与失败的区分 ───────────────────────────────────────────────────
 * 用户按 Esc：退出码 0 且**不产生文件** → 返回 'cancelled'，静默结束。
 * 其他情况（权限、异常）：退出码非 0 或产生了空文件 → 返回 'failed'。
 * 调用方可据此决定要不要提示，而不是把「用户主动取消」也报成失败。
 */
function runInteractiveCapture(targetPath: string): Promise<'captured' | 'cancelled' | 'failed'> {
  return new Promise((resolve) => {
    execFile(
      '/usr/sbin/screencapture',
      ['-i', '-x', '-s', '-t', 'png', targetPath],
      (error) => {
        const exists = existsSync(targetPath)
        if (error) {
          // 有错误码时可能是异常。但如果文件已经写出来了，说明选区其实成功了
          // （`screencapture` 偶发在写完之后仍返回非 0），此时按成功处理。
          resolve(exists ? 'captured' : 'failed')
          return
        }
        // 退出码 0：有文件 = 正常框选完成；无文件 = 用户按 Esc 取消。
        resolve(exists ? 'captured' : 'cancelled')
      },
    )
  })
}

/** 清掉中转目录里的历史残留（上一次截图、上一次进程异常退出留下的文件）。 */
function clearStaleCaptureFiles(): void {
  try {
    const dir = getScreenshotTempDir()
    for (const entry of readdirSync(dir)) {
      if (entry.endsWith('.png')) rmSync(path.join(dir, entry), { force: true })
    }
  } catch {
    // 清理失败不影响本次截图（文件名固定，写入时会被覆盖）。
  }
  // 冻结层的临时目录（freeze-<uuid>/，里面是帧 PNG 与一份小 HTML）一并清：
  // 正常路径下 thaw() 已经删过，这里兜的是「上一次截图中途退出」。
  clearStaleFreezeDirs()
  // 选择层（悬停预选）留下的目录：正常路径下 dispose 已删，这里兜「进程异常退出」。
  clearStalePickerDirs()
  // 滚动截屏的工具栏 / 帧中转目录：正常路径下 cleanup 已删，同样兜异常退出。
  clearStaleScrollDirs()
  /**
   * 编辑器的临时目录（固定到屏幕的小窗页面）同样按前缀清。
   * 它们平时由各自的窗口在 `closed` 里删，这里兜的是「窗口还在、进程却异常退出」
   * 或「用户直接关掉应用」—— 不兜的话，这几类目录会一天天堆下去
   *（每个都含一张整屏 PNG，几百 KB 起）。
   */
  clearEditorTempDirs()
}

/**
 * 删掉编辑器相关的临时目录（按前缀识别，见 editor.ts 的 `EDITOR_TEMP_PREFIXES`）。
 *
 * 只删目录、不删文件：`editor-*` 这类前缀的条目一定是目录，而中转目录里还躺着
 * `capture.png` 这些文件，不能按「名字不以 png 结尾」一刀切。
 */
function clearEditorTempDirs(): void {
  try {
    const dir = getScreenshotTempDir()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (!EDITOR_TEMP_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue
      rmSync(path.join(dir, entry.name), { recursive: true, force: true })
    }
  } catch {
    // 同上：清不掉不影响功能，下一次截图还会再试。
  }
}

/**
 * 新的选择层链路：悬停预选 + 单击即截 + 可拖框。
 *
 * 与 `captureWithFrozenDisplays` 的关系是「二选一」，不是叠加：
 * picker 自己会抓帧（它需要一张静态帧来画高亮），因此**不能**再套一层冻结层 ——
 * 那样会变成两套整屏窗口抢层级，且多抓一轮帧。
 *
 * 三种结果：
 *   - `captured`：用户选了，图已经裁好（原始像素的 PNG buffer）；
 *   - `cancelled`：用户按 Esc / 关掉；
 *   - `unavailable`：选择层打不开（本应用在全屏、抓帧全失败等），调用方应退回系统 `-i`。
 *
 * ── 为什么一定要「还回前台」 ────────────────────────────────────────────
 * 选择层必须 `focusable: true`（要收鼠标与键盘），因此它会从用户原来的应用那里抢走前台。
 * 截完之后若不还，用户就停在「8-forge-ai 的窗口没了、前台却还是它」的状态 ——
 * 与系统 `-i` 结束时那个「菜单栏变成别的应用」是同一类问题，用同一个函数收尾。
 */
async function captureWithPicker(
  wasActiveBeforeCapture: boolean,
  locale?: 'zh-CN' | 'en',
): Promise<
  | { kind: 'captured'; png: Buffer; width: number; height: number }
  | { kind: 'cancelled' }
  | { kind: 'unavailable' }
> {
  let session: Awaited<ReturnType<typeof openPicker>> = null
  try {
    session = await openPicker({
      locale,
      // 与冻结层同一判据：本应用是前台时，当前 Space 里没有需要盖住的别的应用全屏窗口。
      floatingOverOtherApps: !wasActiveBeforeCapture,
      /**
       * 选择层要窃取焦点，因此「原本不是前台」时必须在拆掉它之后把前台还回去。
       * 这个判据与 `floatingOverOtherApps` 恒为互补，但语义不同（见 openPicker 的说明）。
       */
      callerWasActive: wasActiveBeforeCapture,
    })
    if (!session) return { kind: 'unavailable' }
    const result = await session.result
    if (!result) return { kind: 'cancelled' }
    return { kind: 'captured', png: result.png, width: result.width, height: result.height }
  } catch (error) {
    console.warn('[8-forge-ai] picker capture failed:', error)
    return { kind: 'unavailable' }
  } finally {
    /**
     * 无论哪条出口都要拆掉选择层（`dispose` 幂等）。
     * 也无论成败都要把前台还回去：picker 一定抢过焦点。
     */
    if (session) await session.dispose()
    restoreActivationIfNeeded(wasActiveBeforeCapture)
  }
}

/**
 * 在「所有显示器已冻结」的状态下做交互式框选。
 *
 * 这是需求「开始截屏时锁定当前所有显示器的屏幕帧状态」的落点：`freezeAllDisplays()`
 * 先抓帧、铺满每块屏，返回的 `thaw` 负责拆掉冻结层并删临时文件。
 *
 * 注意这条路径现在只是**退路**：主路径是 `captureWithPicker`（自绘选择层，带悬停预选）。
 * 只有选择层打不开时才会走这里。
 *
 * ── 为什么 thaw 放在 finally 里 ─────────────────────────────────────────
 * 冻结层是盖在真实屏幕之上的一张静态图，多留一秒用户就多一秒看不到自己的软件在做什么。
 * 三条出口（截到图 / 用户 Esc / 命令失败）都必须解冻，`finally` 是唯一不会漏的写法。
 *
 * ── 为什么冻结失败也照常往下走 ─────────────────────────────────────────
 * `freezeAllDisplays()` 出错时返回 `noop`（并在内部 warn），因此这里不需要 try/catch：
 * 冻结只是「让框选期间画面别乱动」的体验增强，不是截图的前置条件 ——
 * 抓不到帧（权限、多屏异常）时退回旧行为（画面会动，但照样能截），
 * 这比「因为冻结失败而整个截图不可用」合理得多。
 */
async function captureWithFrozenDisplays(
  targetPath: string,
  wasActiveBeforeCapture: boolean,
) {
  /**
   * `floatingOverOtherApps` 与 `wasActiveBeforeCapture` 恰好互为反面：本应用是前台时，
   * 当前 Space 里没有需要盖住的别的应用全屏窗口，冻结层也就不需要那份「浮在别的应用
   * 全屏之上」的能力（见 dock-guard.ts 与 freeze.ts 的说明）。
   *
   * 「本应用自己在 native fullscreen 时整次冻结跳过」不在这里判：那属于冻结模块自己的
   * 安全前提（见 freeze.ts 的 `freezeAllDisplays`），贴着建窗处判不会漏。
   */
  const thaw = await freezeAllDisplays({
    floatingOverOtherApps: !wasActiveBeforeCapture,
  })
  try {
    return await runInteractiveCapture(targetPath)
  } finally {
    thaw()
    restoreActivationIfNeeded(wasActiveBeforeCapture)
  }
}

/**
 * 把「截图开始前本应用是前台」这个状态还回去。
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────
 * 系统 `-i` 的框选会话结束时，macOS 会把前台交还给**别的**应用：实测
 * `app.isActive()` 由 true 变 false、`lsappinfo front` 变成另一个应用，于是菜单栏也跟着
 * 变成那个应用的。表现就是需求里报的现象：**截完屏左上角不再是 8-forge-ai，必须手动点一下
 * 应用才回来**（点一下 = 把它重新激活）。
 *
 * ── 为什么必须带 steal ──────────────────────────────────────────────────
 * 挨个实测过（先让 Finder 抢走前台，再逐个调用）：
 *
 *   win.focus()               无效
 *   app.focus()               无效  ← `activateIgnoringOtherApps:NO`，非前台应用无法自我激活
 *   app.focus({ steal: true }) 有效 ← 唯一能把前台要回来的写法
 *
 * Electron 文档也提示 steal 要少用（它会把用户从当前应用里拽出来）——这里之所以正当，
 * 是因为我们只是**还回**被这次截图挤掉的原有状态，而判据（`wasActiveBeforeCapture`）
 * 决定了「原本不是前台时绝不会调用它」。
 *
 * ── 为什么只在「原本就是前台」时才还 ────────────────────────────────────
 * 这条链路整体刻意不抢前台：冻结层 `focusable: false` + `showInactive()`，面板也是
 * `showInactive()`（见 window.ts）。用户在别的应用里按 ⌘⇧S 时不该被切走，所以那种情况下
 * 这里什么都不做 —— 前台仍留在用户原来的应用上，这才是他想要的。
 */
function restoreActivationIfNeeded(wasActiveBeforeCapture: boolean): void {
  if (!wasActiveBeforeCapture) return
  // 已经被系统还回来了就不用再动它（少一次不必要的激活动作）。
  if (app.isActive()) return
  try {
    app.focus({ steal: true })
  } catch (error) {
    // 还不回来只是菜单栏归属不对，不影响截图与译文，不往上抛。
    console.warn('[8-forge-ai] failed to restore app activation after screenshot:', error)
  }
}

/**
 * 把「截图开始前处在本应用最前面的那扇窗口」重新提到前面。
 *
 * ── 为什么光「还回前台」不够 ────────────────────────────────────────────
 * 前台归属与窗口 z 序是两件事。截图链路期间冻结层会把每块屏铺满一次（`screen-saver` 层级），
 * 系统 `-i` 又会在它上面开一层选择器；这一串窗口的建立与拆除在 macOS 上会重排应用的窗口
 * 顺序。结果是 `app.isActive()` 已经回到 true（菜单栏是本应用的），但主窗口仍压在别的窗口
 * 后面 —— 用户看到的就是需求里那句「当前应用层级马上被后面的软件覆盖了」。
 *
 * `moveTop()` 正是「只动 z 序、不动别的」的那一个动作（内部是 `orderFront:`，
 * 不改激活状态、不改进程类型、不改窗口的 level），因此比再套一次 `focus()` /
 * `setAlwaysOnTop` 之类的动作更贴合这里要的效果。
 *
 * 只在 `wasActiveBeforeCapture` 为 true 时调用（与还回前台同一个判据）：原本前台是别的
 * 应用时，我们不该把本应用的窗口提到用户眼前。
 */
function restoreForegroundWindowIfNeeded(
  targetWindow: BrowserWindow | null,
): void {
  if (!targetWindow || targetWindow.isDestroyed()) return
  if (targetWindow.isMinimized()) return
  /**
   * 全屏窗口**不做**这一步：它独占一个 Space，本来就在最前，不存在「被后面的软件盖住」；
   * 而 `moveTop()`（`orderFront:`）作用在正在全屏的窗口上，会让它与那个 Space 的归属重新
   * 协商一遍 —— 用户报的「卡在全屏这了」就发生在这一串重协商里（见 window.ts 里
   * `ScreenshotPanelPlacement` 的说明）。
   */
  if (targetWindow.isFullScreen()) return
  try {
    targetWindow.moveTop()
  } catch (error) {
    // 提不上来只是观感问题（用户点一下就能拿回焦点），不往上抛。
    console.warn('[8-forge-ai] failed to restore foreground window after screenshot:', error)
  }
}

/**
 * 拉起系统框选并把选出的图交给结果面板。
 *
 * 返回值只是给「由渲染层按钮触发」这条入口用的回执（取消时为 null）；
 * 由快捷键触发的路径不需要它，但两条路径共用同一份实现，避免行为分叉。
 */
export async function triggerScreenshotCapture(): Promise<ScreenshotRequestPayload | null> {
  if (!isScreenshotSupported() || !getScreenshotRuntime()) return null
  /**
   * 单模块独立实例（git-tree 独享 / 文档独享）里不提供截图翻译（见 `isTranslateFeatureEnabled`）。
   *
   * 这条闸门与 main/index.ts 里「不注册全局快捷键」是成对的：那条防的是**快捷键入口**
   * （同一个 ⌘⇧S 会被系统广播给所有注册过的进程），这条防的是 **IPC 入口**
   * （渲染层按钮 / 别处调用）。两处都拦，才不会有任何一条路把功能带进这两类窗口。
   */
  if (!isTranslateFeatureEnabled()) {
    console.warn('[8-forge-ai] screenshot translate disabled in single-module instance')
    return null
  }
  // 与滚动截屏互斥：两条链路都要独占屏幕（选择层 / 冻结层都是整屏窗口）。
  if (captureInFlight || scrollInFlight || isScrollCaptureActive()) return null
  if (!hasScreenCapturePermission()) {
    await promptScreenCapturePermission()
    return null
  }

  captureInFlight = true
  const targetPath = captureFilePath()
  /**
   * 记下「按下快捷键那一刻，本应用是不是前台」。必须在**冻结之前**读：
   * 冻结层一铺上（以及系统的 `-i` 一开），这个值就已经被影响了。
   *
   * 这一个状态同时决定两件事，两者必须是同一个值：
   *   1. 是否需要「浮在别的应用全屏之上」的能力（`needsFloatingOverOtherApps`）；
   *   2. 框选结束后要不要把前台还回来（见 restoreActivationIfNeeded）。
   */
  const wasActiveBeforeCapture = app.isActive()
  /**
   * 本应用是否有窗口正处在 native fullscreen（绿色按钮 / ⌃⌘F）。
   *
   * 这个状态决定两件事，都必须拿到：
   *   1. 冻结层要不要整体跳过（见 freeze.ts，`setSimpleFullScreen` 在全屏中会把状态机
   *      搅坏：闪退，或卡在全屏 Space 里切不出去）；
   *   2. 还要不要做进程类型转换（`setVisibleOnAllWorkspaces` → `DockHide()` → UIElement）。
   *      在全屏 Space 里做这种转换同样会让窗口 Server 的全屏事务错乱。
   *
   * 同样必须在**建任何窗口之前**读：冻结层与面板都是本应用的窗口，一旦建出来，
   * 这个判据就会被自己影响。
   */
  const appsOwnFullscreen = isAppInNativeFullscreen()
  /**
   * 结果面板的可见性策略（见 window.ts 的 `ScreenshotPanelPlacement`）。
   *
   * 这一处不直接散写两个布尔，是因为「浮在别的应用之上」与「留在本应用的全屏 Space 里」
   * 是**互斥**的两类意图，各自又对应一组不同的 `setVisibleOnAllWorkspaces` 参数；
   * 把它拍成一个值，`dock-guard` 的借用判据与面板的行为就不会各说各话。
   *
   * 唯一的「带进程类型转换」情形是 `'over-other-apps'`：只有它真的需要盖住**别的应用**
   * 的 native fullscreen 窗口。本应用自己有全屏窗口时（`appsOwnFullscreen`）一律跳过转换 ——
   * 那是闪退 / 卡死 Space 的直接原因。
   */
  const panelPlacement: ScreenshotPanelPlacement = !wasActiveBeforeCapture
    ? (appsOwnFullscreen ? 'over-other-apps-keep-type' : 'over-other-apps')
    : (appsOwnFullscreen ? 'own-fullscreen-space' : 'default')
  /**
   * 同时记下「那一刻处在本应用最前面的窗口」。截图链路（冻结层铺满、系统 `-i` 的选择器、
   * 层级的建立与拆除）结束后，前台归属可能已经还回来、但窗口 z 序没有 —— 见
   * `restoreForegroundWindowIfNeeded`。这里先记下，`finally` 里按它归位。
   *
   * 只有在原本就是前台时才有意义（判据与 `restoreActivationIfNeeded` 一致）；
   * 读不到 focused window 时退回主窗口，避免这一层自我保护因为一个查询失败而失效。
   */
  const foregroundWindow = wasActiveBeforeCapture
    ? (BrowserWindow.getFocusedWindow() ?? getMainWindow())
    : null
  try {
    clearStaleCaptureFiles()
    /**
     * 借用程序坞与菜单栏（见 dock-guard.ts）。
     *
     * 位置必须在**建冻结层之前**：这次进程类型转换决定了随后创建的窗口能否浮在别的应用
     * 全屏之上。归还点则要等到结果面板窗口也建好之后（见下面的 finally）——
     * 实测：若归还早于面板创建，面板会被全屏应用盖住。
     *
     * 只有 `'over-other-apps'` 才借。另外两条「不借」的情形各有原因：
     *   - 本应用是前台（用户在 8-forge-ai 里按 ⌘⇧S）：当前 Space 就是自己的，
     *     转类型只会把原有窗口重排一遍，表现为「截一次图，主窗口层级掉了、被后面的软件盖住」；
     *   - 本应用自己有窗口在 native fullscreen：在全屏 Space 存在时转类型会让窗口 Server
     *     的全屏事务错乱（闪退 / 卡死 Space，见 freeze.ts 文件头）。
     */
    acquireDockForScreenshot({
      // 只有 'over-other-apps' 才真的需要那次进程类型转换（它是唯一会 `DockHide()` 的
      // 路径）。本应用自己有全屏窗口时一律不借 —— 在全屏 Space 存在时转类型会让窗口
      // Server 的全屏事务错乱（见 freeze.ts 与 window.ts 的说明）。
      needsFloatingOverOtherApps: panelPlacement === 'over-other-apps',
    })
    // 先试自绘选择层（悬停预选 + 单击即截 + 可拖框，见 picker.ts）。
    const picked = await captureWithPicker(wasActiveBeforeCapture, getScreenshotRuntime()?.locale)
    if (picked.kind === 'cancelled') return null
    if (picked.kind === 'captured') {
      const image = nativeImage.createFromBuffer(picked.png)
      if (image.isEmpty()) throw new Error(AgentErrors.SCREENSHOT_FAILED)
      const { width, height } = image.getSize()
      const runId = randomUUID()
      const payload: ScreenshotRequestPayload = {
        dataUrl: image.toDataURL(),
        width,
        height,
        runId,
        autoRun: SCREENSHOT_AUTO_TASK,
      }
      /**
       * 面板位置以「选择结束那一刻的光标」为准。
       *
       * 必须在这里立刻读：面板加载要 100~300ms，那时用户早把鼠标挪走了，
       * 读到的位置会与刚选的区域毫无关系（与系统 `-i` 那条路径同一个理由）。
       */
      const anchor = readCursorPoint()
      lastCapture = { dataUrl: payload.dataUrl, width, height, anchor }
      openScreenshotOverlay({
        payload,
        anchor,
        ...screenshotWindowPaths(),
        placement: panelPlacement,
      })
      return payload
    }
    /**
     * 选择层打不开（本应用自己在 native fullscreen、或抓帧全失败）：退回系统 `-i`。
     * 这条退路必须保留 —— 它是「本应用有全屏窗口」这一情形的唯一可用路径。
     */
    console.info('[8-forge-ai] picker unavailable, falling back to screencapture -i')
    // 退路：先冻结所有显示器，再让系统框选（见 captureWithFrozenDisplays）。
    const outcome = await captureWithFrozenDisplays(targetPath, wasActiveBeforeCapture)
    // 用户按 Esc：静默结束，不算失败（这是最常用的一条「我改主意了」的路径）。
    if (outcome === 'cancelled') return null
    // 退出码 0 但没文件、或有错误码又没文件：真失败。
    if (outcome === 'failed' || !existsSync(targetPath)) throw new Error(AgentErrors.SCREENSHOT_FAILED)

    // 用 nativeImage 读图：既拿到真实像素尺寸，又能直接产出 dataURL，
    // 省掉「手工 base64 + 手工解析 PNG 头」两段易错的样板代码。
    const image = nativeImage.createFromPath(targetPath)
    if (image.isEmpty()) throw new Error(AgentErrors.SCREENSHOT_FAILED)
    const { width, height } = image.getSize()

    const runId = randomUUID()
    const payload: ScreenshotRequestPayload = {
      dataUrl: image.toDataURL(),
      width,
      height,
      runId,
      autoRun: SCREENSHOT_AUTO_TASK,
    }

    // 面板出现的位置以「框选结束时鼠标所在处」为准。
    // 必须在 screencapture 返回的同一瞬间读：面板加载要 100~300ms，
    // 那时用户早把鼠标挪走了，读到的位置会与刚框的区域毫无关系。
    const anchor = readCursorPoint()

    /**
     * 记下这一张留给编辑器（见 `lastCapture` 的说明）。位置必须在 `openScreenshotOverlay`
     * **之前**：面板一旦显示，用户就可能立刻点「编辑截图」，那条 IPC 会读这个值。
     */
    lastCapture = { dataUrl: payload.dataUrl, width, height, anchor }

    openScreenshotOverlay({
      payload,
      anchor,
      ...screenshotWindowPaths(),
      // 面板的可见性策略由上面那一个值统一决定：只有 'over-other-apps' 会做进程类型
      // 转换，'over-other-apps-keep-type' / 'own-fullscreen-space' 都跳过它，
      // 'default' 一次都不调用（见 window.ts 的 ScreenshotPanelPlacement）。
      placement: panelPlacement,
    })
    return payload
  } catch (error) {
    console.warn('[8-forge-ai] screenshot failed:', error)
    return null
  } finally {
    captureInFlight = false
    /**
     * 归还程序坞与菜单栏（与上面的 `acquireDockForScreenshot()` 配对）。
     *
     * 放在 `finally` 里是为了覆盖三条出口（截到图 / 用户 Esc / 失败）——
     * 漏掉任何一条都会把程序坞与菜单栏永久留在「缺失」状态，也就是需求里报的现象。
     *
     * 放在这里（而不是 `captureWithFrozenDisplays` 的 finally）是因为结果面板要在冻结层
     * 拆掉之后才建：`openScreenshotOverlay()` 是同步建窗，因此执行到这里时面板窗口
     * 一定已经存在（实测「窗口创建后立刻归还」同样保持了「浮在全屏之上」的能力）。
     */
    releaseDockForScreenshot()
    /**
     * 把「截图前正在用的那扇窗口」重新提到最前（见 `restoreForegroundWindowIfNeeded`）。
     *
     * 必须放在 `releaseDockForScreenshot()` **之后**：进程类型转回 Regular 同样是一次
     * 全应用窗口的重新挂靠，先提后转会被这次转换覆盖掉，等于白做。
     */
    restoreForegroundWindowIfNeeded(foregroundWindow)
    // 图已经变成 dataURL 进了内存，中转文件不必留。
    try {
      rmSync(targetPath, { force: true })
    } catch {
      // 删不掉也无所谓：下次截图前还会再清一遍。
    }
  }
}

/**
 * 滚动截屏（长截图）的入口。
 *
 * 与 `triggerScreenshotCapture()` 是**并列**的两条链路，而不是给它加一个参数：
 * 两者的产物、窗口、结束条件都不同（一个是译文小卡片，一个是拼好的长图 + 编辑器），
 * 且滚动截屏跑的时间从几秒到几十秒都有 —— 塞进同一条链路会让「截图」这个函数同时
 * 需要知道「用户滚了几屏」。
 *
 * 共用的部分仍然共用：屏幕录制权限检查、程序坞借用、选择层（见 scroll.ts 的文件头）。
 *
 * 返回 `true` 表示产出了长图（已进剪贴板并打开编辑器），`false` 表示用户取消 / 失败。
 */
export async function triggerScrollCapture(): Promise<boolean> {
  if (!isScreenshotSupported() || !getScreenshotRuntime()) return false
  if (!isTranslateFeatureEnabled()) {
    console.warn('[8-forge-ai] scroll capture disabled in single-module instance')
    return false
  }
  /**
   * 已经在跑 → 这次按键当作「完成」。
   *
   * 交互上的取舍：⌘⇧C 是同一个键，用户滚完之后手还在键盘上，再按一次就出图，
   * 比把鼠标挪过去点「完成」快得多，也和系统截图（⌘⇧5 再按一次收起）的习惯一致。
   * 注意必须放在下面的互斥判断**之前**，否则连按第二下会被当成「重复触发」吞掉。
   *
   * 返回 `false` 而不是 `true`：长图是**第一次调用**那边异步产出并打开编辑器的，
   * 这次调用本身什么都没产出。返回 true 会让渲染层误报「长图已生成」，
   * 而那时图还在拼。
   */
  if (finishScrollCaptureIfActive()) return false
  /**
   * 与普通截图互斥（双向）：同一时刻只允许一条截图链路。
   * 两条链路都要独占屏幕（选择层 / 冻结层都是整屏窗口），叠在一起会互相遮挡。
   */
  if (captureInFlight || scrollInFlight || isScrollCaptureActive()) return false

  if (!hasScreenCapturePermission()) {
    await promptScreenCapturePermission()
    return false
  }

  scrollInFlight = true
  /**
   * 判据与普通截图完全一致（见 `triggerScreenshotCapture` 里那段说明）：
   * 必须在建任何窗口之前读，这两个值决定选择层要不要浮在别的应用全屏之上、
   * 以及截完之后前台该还给谁。
   */
  const wasActiveBeforeCapture = app.isActive()
  const foregroundWindow = wasActiveBeforeCapture
    ? (BrowserWindow.getFocusedWindow() ?? getMainWindow())
    : null
  /** 工具栏的落点依据：选区确认后光标就在那块区域旁边。 */
  const anchor = readCursorPoint()
  try {
    clearStaleCaptureFiles()
    acquireDockForScreenshot({
      // 与普通截图同一判据：只有「原本不是前台」才需要那次进程类型转换。
      needsFloatingOverOtherApps: !wasActiveBeforeCapture,
    })
    return await runScrollCapture({
      locale: getScreenshotRuntime()?.locale,
      floatingOverOtherApps: !wasActiveBeforeCapture,
      callerWasActive: wasActiveBeforeCapture,
      anchor,
    })
  } catch (error) {
    console.warn('[8-forge-ai] scroll capture failed:', error)
    return false
  } finally {
    scrollInFlight = false
    releaseDockForScreenshot()
    restoreForegroundWindowIfNeeded(foregroundWindow)
  }
}

/**
 * 读光标位置（全局逻辑坐标）。
 *
 * 单独包一层是为了给「多屏 + 权限异常」留退路：读不到时退回屏幕中心，
 * 至少让面板出现在一块看得见的地方，而不是因为一个装饰性定位失败就整条链路中断。
 */
function readCursorPoint(): Electron.Point {
  try {
    const point = screen.getCursorScreenPoint()
    if (Number.isFinite(point.x) && Number.isFinite(point.y)) return point
  } catch (error) {
    console.warn('[8-forge-ai] failed to read cursor point:', error)
  }
  const { bounds } = screen.getPrimaryDisplay()
  return { x: bounds.x + Math.round(bounds.width / 2), y: bounds.y + Math.round(bounds.height / 2) }
}

/** 未授权时的引导：说明原因 + 直达系统设置里的「屏幕录制」一项。 */
async function promptScreenCapturePermission(): Promise<void> {
  const mainWindow = getMainWindow()
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['打开系统设置', '取消'],
    defaultId: 0,
    cancelId: 1,
    message: '需要「屏幕录制」权限才能截图',
    detail: '请在 系统设置 → 隐私与安全性 → 屏幕录制 中勾选 8-forge-ai，然后重新按快捷键截图。',
  }

  let response = 1
  try {
    response = mainWindow && !mainWindow.isDestroyed()
      ? (await dialog.showMessageBox(mainWindow, options)).response
      : (await dialog.showMessageBox(options)).response
  } catch (error) {
    console.warn('[8-forge-ai] failed to show screen permission dialog:', error)
    return
  }

  if (response === 0) openScreenCaptureSettings()
}

/** 打开系统的「屏幕录制」权限设置页。 */
export function openScreenCaptureSettings(): void {
  if (!isScreenshotSupported()) return
  void shell.openExternal(SCREEN_CAPTURE_SETTINGS_URL).catch((error) => {
    console.warn('[8-forge-ai] failed to open screen capture settings:', error)
  })
}

/**
 * 打开系统的权限设置页（划词翻译的取词依赖「辅助功能」）。
 *
 * 为什么锚点定在「辅助功能」而不是「自动化」：AX 那条主路径直接归「辅助功能」管
 * （缺它时 `AXUIElementCopyAttributeValue` 返回 `kAXErrorAPIDisabled` -25211）。
 * 而 ⌘C 兜底那条实际走的是 System Events，除了「辅助功能」之外系统还会在**第一次**调用时
 * 单独弹一次「自动化（Apple Events）」授权框 —— 那个框是一次性的、由系统自己弹出，
 * 且 `Privacy_Automation` 这个锚点在不同 macOS 版本上地址并不稳定（有时只打开隐私总页）。
 * 因此引导落点选「辅助功能」这个必然相关的页面，用户在那边勾选之后，兜底路径若还缺
 * 自动化授权，系统会用自己的弹框补上。
 */
export function openSelectionPermissionSettings(): void {
  if (!isScreenshotSupported()) return
  void shell.openExternal(SELECTION_PERMISSION_SETTINGS_URL).catch((error) => {
    console.warn('[8-forge-ai] failed to open selection permission settings:', error)
  })
}

/** 关闭浮层（Esc、关闭按钮、跑完任务后自行收尾都走这里）。 */
export function closeScreenshot(): void {
  closeScreenshotOverlay()
}

/**
 * 供快捷键注册使用的加速键。
 *
 * 这里刻意**不用 `Fn+S`**：Electron 的 `globalShortcut` 不接受 `Fn` 作修饰键
 * （`'Fn'` 会报 conversion failure），而 `'Fn+S'` 会被静默降级成裸 `S`——
 * 实测注册后 `isRegistered('S')` 为 true，等于让全系统敲 S 都触发截图。
 * `⌘⇧S` 与 Electron 的加速键语法一一对应，注册结果可信。
 */
export const SCREENSHOT_ACCELERATOR = 'CommandOrControl+Shift+S'

/**
 * 滚动截屏的加速键（⌘⇧C）。
 *
 * 与 ⌘⇧S 一样是「真实修饰键 + 实体键」的组合，理由见上面那段说明。
 * 选 C 是因为它对应 capture / 长截图这一族操作，与 ⌘⇧S（shot）不冲突，
 * 也不会撞上系统自带的 ⌘⇧4 / ⌘⇧5（那两个保留给系统截图）。
 */
export const SCROLL_CAPTURE_ACCELERATOR = 'CommandOrControl+Shift+C'

/** 划词翻译的加速键（⌥F，见 selection.ts 的说明）。 */
export { SELECTION_ACCELERATOR }

/** 同一时刻只允许一次划词取词，避免连按 ⌥F 叠出多个面板。 */
let selectionInFlight = false
/** 已经弹过一次「辅助功能」授权引导；再弹第二次只会变成骚扰。 */
let accessibilityPrompted = false

/**
 * 划词翻译：读当前选中文字 → 打开与小卡片同款的翻译面板。
 *
 * ── 为什么与截图共用一个面板 ────────────────────────────────────────────
 * 两者对这个面板的需求完全一致：420px 小卡片、不抢焦点、目标语言下拉、流式打字机、
 * 复制结果。差别只在「发给模型的是图还是文字」，因此用同一个 `ScreenshotRequestPayload`，
 * 靠 `source` 字段区分（见 shared/bridge/ipc.ts）。
 *
 * ── 为什么要「先取词、再决定开不开面板」 ────────────────────────────────
 * 取词失败时（没选中 / 没授权）仍然要开面板：快捷键没有任何可见反馈的话，
 * 用户无法区分「快捷键没注册上」和「我没选中文字」。面板里显示具体原因与下一步怎么做。
 *
 * ── 为什么程序坞借用与截图同判据 ────────────────────────────────────────
 * 截图链路的 dock 借用是为了让冻结层与面板浮在**别的应用的全屏窗口**之上。
 * 划词翻译同样是在别的应用前台时触发、目标一致，因此判据与截图那条完全一致
 * （见 `triggerScreenshotCapture` 里的说明）：只有「原本不是前台」才借，且本应用
 * 自己有全屏窗口时绝不借（那会让窗口 Server 的全屏事务错乱）。
 */
export async function triggerSelectionTranslate(): Promise<ScreenshotRequestPayload | null> {
  if (!isScreenshotSupported() || !getScreenshotRuntime()) return null
  // 单模块独立实例里不提供划词翻译，理由与截图那条完全相同（见 `isTranslateFeatureEnabled`）。
  if (!isTranslateFeatureEnabled()) {
    console.warn('[8-forge-ai] selection translate disabled in single-module instance')
    return null
  }
  if (selectionInFlight) return null

  selectionInFlight = true
  try {
    /**
     * 与截图链路同一套判据，并且必须在**建窗之前**读：
     * 面板一建出来，`app.isActive()` 就已经被影响了。
     */
    const wasActiveBeforeSelection = app.isActive()
    const appsOwnFullscreen = isAppInNativeFullscreen()
    const panelPlacement: ScreenshotPanelPlacement = !wasActiveBeforeSelection
      ? (appsOwnFullscreen ? 'over-other-apps-keep-type' : 'over-other-apps')
      : (appsOwnFullscreen ? 'own-fullscreen-space' : 'default')

    /**
     * 划词翻译的第一步：**先判断有没有「辅助功能」授权**，没有就别往下走。
     *
     * 为什么不是「取词失败后再看是不是权限问题」：那样用户按完 ⌥F 要等两次 osascript
     * 都跑完（约 0.2~0.7s）才知道结果是「你去开权限」，而且过程中会真的去模拟一次 ⌘C。
     * 提前判掉之后，未授权的路径是「立刻出面板 + 明确指路」，不碰剪贴板。
     *
     * `unknown`（探针答不出权限状态）不拦：交给下面的正常取词流程，由真实的系统返回值定性。
     */
    const permission = await ensureAccessibilityPermission()
    if (permission.state === 'missing') {
      console.warn('[8-forge-ai] selection translate blocked: accessibility permission missing')
      /**
       * 尽力触发一次系统授权框（只一次，见 `accessibilityPrompted`）。
       *
       * ⚠️ 但**不能依赖它**：实测 macOS 15.6.1 上「辅助功能」这个 TCC 服务不接受
       * 程序化弹框（tccd 日志：`Service kTCCServiceAccessibility does not allow
       * prompting`；调用前后三块屏逐像素比对，只有菜单栏时钟变了几个像素）。
       * 因此下面那个 `openSelectionPermissionPanel()` 才是「先提示打开授权」的**真正落点**，
       * 这里只作为旧系统版本上的额外尝试保留，不参与任何判断。
       */
      if (!accessibilityPrompted) {
        accessibilityPrompted = true
        promptAccessibilityPermission()
      }
      return openSelectionPermissionPanel(panelPlacement)
    }
    /**
     * 已经确认有权限 → 把「已弹过」的标记清掉。
     *
     * 为什么要清：ad-hoc 签名的包每重建一次 cdhash 就变，TCC 里的授权随之失效
     *（用户上一轮就踩过这个）。若标记一直为 true，新包第一次缺权限时只会出面板、
     * 不再弹系统框，用户得自己去系统设置里翻。清掉之后，下一次缺权限又是一次完整引导。
     */
    accessibilityPrompted = false

    /**
     * 把前置闸门那次 AX 读取复用掉（`permission.probe`）：它已经拿到焦点元素了，
     * 再读一次只是多花 60~90ms 的 osascript 启动。只有「预检直接通过」时没有 probe，
     * 那时才真读一次。
     */
    const selection = await readSelectedText(permission.probe)
    const text = selection.text.trim()
    /**
     * 取词失败时留一条可诊断的日志：用户反馈「按 ⌥F 没反应」时，靠它区分
     * 「没有选区」与「系统没给权限」。这里读的 `isTrustedAccessibilityClient(false)`
     * 只作为参考值（它有假阴性，见 selection.ts 的说明），真正判据是上面的读取结果。
     */
    if (!text) {
      console.warn('[8-forge-ai] selection read returned no text:', {
        failure: selection.failure,
        trustedAccessibility: hasAccessibilityPermission(),
      })
    }

    /**
     * 取词失败时的两条引导：
     *   - 没授权辅助功能：尽力触发一次系统授权框（只一次，见 `accessibilityPrompted`；
     *     实测当前系统上它不会弹，真正的提示靠面板）；
     *   - 没选中文字：不做额外动作，面板里会提示。
     *
     * 走到这里还能撞上 `no-permission`，只可能是前置闸门判成 `unknown`（探针答不出权限状态）
     * 而真实读取被系统拒了 —— 情况与闸门那条完全一样，所以引导也一样。
     */
    if (selection.failure === 'no-permission' && !accessibilityPrompted) {
      accessibilityPrompted = true
      promptAccessibilityPermission()
    }

    const payload: ScreenshotRequestPayload = {
      source: 'selection',
      // 划词链路上没有图；保留字段是为了与截图共用同一个面板组件与 IPC 契约。
      dataUrl: '',
      width: 0,
      height: 0,
      text,
      selectionFailure: text ? undefined : selection.failure,
      runId: randomUUID(),
      // 有文字才自动翻；没文字时面板只显示提示，等用户去选中后重按 ⌥F。
      autoRun: text ? SCREENSHOT_AUTO_TASK : null,
    }

    presentSelectionPanel(panelPlacement, payload)
    return payload
  } catch (error) {
    console.warn('[8-forge-ai] selection translate failed:', error)
    return null
  } finally {
    selectionInFlight = false
  }
}

/**
 * 缺「辅助功能」授权时，仍然把面板显示出来（只带失败原因，不带图也不带文字）。
 *
 * ── 为什么「没权限」也要出面板，而不是只弹系统授权框就收工 ─────────────────
 * 系统授权框点掉之后用户就没了线索：他可能点了「稍后」、也可能以为已经开好了。
 * 面板是这条链路的**唯一可见反馈** —— 它明确写着「请在 系统设置 → 隐私与安全性 →
 * 辅助功能 中勾选 8-forge-ai」，并且带一个「打开权限设置」按钮直达那一项。
 *
 * 这就是需求里「先提示打开授权」的落点：先弹系统弹框（一次），再用面板常驻提示 + 直达按钮。
 */
function openSelectionPermissionPanel(placement: ScreenshotPanelPlacement): ScreenshotRequestPayload {
  const payload: ScreenshotRequestPayload = {
    source: 'selection',
    dataUrl: '',
    width: 0,
    height: 0,
    text: '',
    selectionFailure: 'no-permission',
    runId: randomUUID(),
    // 没有输入就没有可跑的任务，面板只负责说明与指路。
    autoRun: null,
  }
  presentSelectionPanel(placement, payload)
  return payload
}

/**
 * 把划词面板显示出来（有文字、没文字、缺权限三种情形共用这一条出口）。
 *
 * ── 为什么位置锚点每次都现读 ────────────────────────────────────────────
 * 用**当前光标**：用户刚在别处选完文字，光标就在那段文字附近，与截图链路
 * 「框选结束时读光标」是同一个理由。不能在函数入口读一次就复用 —— 缺权限那条路径
 * 中间隔了一次系统授权弹窗，光标可能已经被用户挪到别处了。
 *
 * ── 程序坞借用为什么必须在 openScreenshotOverlay 之前、归还之后 ──────────
 * 与截图链路成对、同判据（见 dock-guard.ts）：只有 `'over-other-apps'` 才真的做那次
 * 进程类型转换 —— 用户在别的应用全屏里按 ⌥F 时，面板要能浮在那个全屏窗口之上；
 * 本应用自己在前台（或自己有全屏窗口）时一律不借，否则会打散主窗口层级 /
 * 让全屏 Space 事务错乱。归还得等面板窗口建出来之后（实测结论同 dock-guard.ts）。
 */
function presentSelectionPanel(
  placement: ScreenshotPanelPlacement,
  payload: ScreenshotRequestPayload,
): void {
  if (!getScreenshotRuntime()) return
  const anchor = readCursorPoint()
  acquireDockForScreenshot({ needsFloatingOverOtherApps: placement === 'over-other-apps' })
  try {
    openScreenshotOverlay({
      payload,
      anchor,
      ...screenshotWindowPaths(),
      placement,
    })
  } finally {
    // 归还点与截图链路一致：面板窗口已经建出来之后再还（见 dock-guard.ts 的实测结论）。
    releaseDockForScreenshot()
  }
}

/** 应用退出前的兜底：清掉可能残留的中转图（正常路径下已经删过）。 */
export function disposeScreenshotRuntime(): void {
  // 编辑器与它的临时窗（固定到屏幕）必须先收：它们是独立进程级窗口，
  // 应用退出时若不显式销毁，macOS 上会留下「关不掉的小窗」直到进程彻底结束。
  disposeScreenshotEditor()
  clearStaleCaptureFiles()
  // 兜「截图途中应用被退出」：进程类型是写进系统里的状态，不归位会把程序坞与菜单栏
  // 留在缺失状态（见 dock-guard.ts）。
  disposeDockGuard()
}

import { BrowserWindow, nativeImage, screen } from 'electron'
import { execFile } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getScreenshotTempDir } from '../app/paths'
import { isAppInNativeFullscreen } from './freeze'
import { getScreenshotRuntime } from './runtime'

/**
 * 「悬停预选 + 单击即截」选择层。
 *
 * ── 需求 ────────────────────────────────────────────────────────────────
 * 「鼠标在屏幕上悬浮，悬浮到整块屏幕区域 / 某个软件整块区域，直接将整个屏幕区域预选中，
 *   变个颜色，鼠标单击就马上真正选中。也可以不单击直接像现有操作一样，直接拖拽选中某个局部区域。」
 *
 * ── 为什么必须自己画这一层，不能继续用 `screencapture -i` ────────────────
 * 系统的 `-i` 有两个硬限制，正好卡死这条需求：
 *   1. 它**没有悬停预选**：不动鼠标时屏幕上什么都没有，用户得先猜「这个窗口占多大」；
 *   2. 高亮是系统自己画的，我们既改不了颜色，也没法让「单击 = 选中预选区块」。
 * 因此改成：先把每块屏抓成一张静态帧铺满全屏，再在这张图上自己画高亮框 ——
 * 鼠标停在哪，就把「那一块」预选成半透明蓝，单击即确认；拖动则走自由框选。
 *
 * ── 与 freeze.ts 的关系：沿用同一套已验证的底层做法 ──────────────────────
 * 抓帧与「拿到与显示器完全一致的窗口 bounds」这两件事在 freeze.ts 里已经解决并实测过：
 *   - 抓帧：`screencapture -x -R <display.bounds>`，按 scaleFactor 出图；
 *   - 覆盖整屏：普通 BrowserWindow 会被 macOS 的 `constrainFrameRect` 约束进 workArea
 *     （本机实测得到 `x:46,y:38`，被程序坞与菜单栏挤掉），**只有** `setSimpleFullScreen(true)`
 *     之后 `getBounds()` 才与 `display.bounds` 逐字段一致。
 * 同一个坑不重复踩，因此这里沿用完全相同的两步做法（建窗 → simpleFullScreen → show）。
 *
 * ── 为什么关窗必须「倒序 + 三步」──────────────────────────────────────────
 * `setSimpleFullScreen` 改的是**应用级** presentation options，而窗口析构时不会还原它。
 * 多块屏按 FIFO 退出会把 `AutoHideDock` 永久留在系统上（freeze.ts 文件头有逐条实测数据：
 * 程序坞可见时 `workArea.x=46`，被隐藏后变成 0）。因此清理同样是：
 * 按**进入顺序的倒序**，每扇窗口 `hide()` → `setSimpleFullScreen(false)` → `destroy()`。
 *
 * ── 为什么选择层要 `focusable: true`（与冻结层相反）──────────────────────
 * 冻结层只是一张「贴图」，绝不能成为 key window（否则按快捷键会打断用户正在打的字）。
 * 选择层则必须接管鼠标与键盘（拖框、单击、Esc），因此它**要**焦点。
 * 代价是打开选择层会把前台从用户原来的应用抢过来 —— 这是这条交互的固有代价：
 * 用户按下 ⌘⇧S 就是要截图，此时短暂的焦点转移是预期的。谁把这个焦点还回去，见 service.ts。
 */

/** 选择层运行时目录前缀；清理残留时按它识别。 */
const PICKER_DIR_PREFIX = 'picker-'
/** 帧图文件名前缀（页面用相对路径引用同目录的图）。 */
const PICKER_FRAME_PREFIX = 'frame'
/** 页面把 `document.title` 改成这个值 = 帧图已解码完成，可以显示了。 */
const PICKER_READY_TITLE = 'ready'
/** 初值，用来区分「页面自带标题」与「解码完成信号」。 */
const PICKER_PENDING_TITLE = 'pending'
/** 等页面就绪的上限：超时也照常显示（宁可先显示，也别让选择层卡着不出现）。 */
const PICKER_PAGE_TIMEOUT_MS = 3000
/** 系统截图命令（与 service.ts / freeze.ts 用同一个可执行文件）。 */
const SCREENCAPTURE_BIN = '/usr/sbin/screencapture'
/** 小于这个边长的候选窗口不参与预选（各种不可见的辅助窗口都是 0/1 像素级）。 */
const MIN_CANDIDATE_SIZE = 8

/** 选择层的界面语言（只影响提示文案）。 */
export type PickerLocale = 'zh-CN' | 'en'

/**
 * 一次预选 / 框选得到的**区域几何**（`mode: 'region'` 时才有）。
 *
 * 滚动截屏不需要「一张已经裁好的图」，它要的是「哪块屏幕的哪块矩形」—— 之后要在这块
 * 矩形上反复抓帧、往这块矩形里发滚动事件。因此这个模式下只回几何，不裁图。
 */
export interface PickerRegion {
  /** 选区所在的显示器 id。 */
  displayId: number
  /** 选区在该显示器内的逻辑像素矩形（相对该屏左上角）。 */
  rect: { x: number; y: number; width: number; height: number }
  /** 该显示器的全局 bounds（逻辑像素），与 `screencapture -R` 用的是同一套坐标。 */
  displayBounds: { x: number; y: number; width: number; height: number }
  /** 该显示器的缩放因子（物理像素 = 逻辑像素 × scaleFactor）。 */
  scaleFactor: number
}

/** 一次预选 / 框选的结果。 */
export interface PickerResult {
  /** 裁好的选区图（PNG buffer，原始像素）。`region` 模式下为空 buffer。 */
  png: Buffer
  /** 选区的像素尺寸。`region` 模式下为 0。 */
  width: number
  /** 选区的像素尺寸。`region` 模式下为 0。 */
  height: number
  /** 选区所在的显示器 id（诊断用；裁切已在本模块内完成）。 */
  displayId: number
  /** 只回几何、不裁图时（滚动截屏）带上的选区信息。 */
  region?: PickerRegion
}

/** 选择层会话。 */
export interface PickerSession {
  /**
   * 等待用户的选择。
   *
   * 用户单击 / 拖框 → 拿到裁好的图；按 Esc 或选择层被关掉 → `null`。
   * 这个 Promise 一定会有结果（不会永远挂着）：页面被销毁、窗口被关、超时都由主进程兜底。
   */
  result: Promise<PickerResult | null>
  /** 关掉选择层并删临时文件（幂等，可重复调用）。 */
  dispose: () => Promise<void>
}

/** 一条可预选候选区块（来自当前屏幕上真实的窗口几何）。 */
interface PickerCandidate {
  rect: { x: number; y: number; width: number; height: number }
  kind: 'screen' | 'window'
}

/** JXA 读回来的一个窗口矩形（全局逻辑坐标）。 */
interface WindowRect {
  x: number
  y: number
  width: number
  height: number
}

const PICKER_TEXTS = {
  'zh-CN': {
    screenshot: { hint: '单击选中整块区域 · 拖动自由框选 · Esc 取消' },
    scroll: { hint: '框选要滚动截取的区域（或单击整块窗口）· Esc 取消' },
  },
  en: {
    screenshot: { hint: 'Click to select an area · Drag for a free selection · Esc to cancel' },
    scroll: { hint: 'Select the area to scroll-capture (or click a window) · Esc to cancel' },
  },
} as const

/**
 * 选择层的用途。
 *
 * - `screenshot`（缺省）：截一张静态图，选完立刻裁出 PNG；
 * - `scroll`：滚动截屏的「先框一块区域」那一步 —— 选完不裁图，只把区域几何交回去
 *   （见 PickerRegion）。两者共用同一套预选 / 拖框交互，差别只在提示文案与出口。
 */
export type PickerMode = 'screenshot' | 'scroll'

/** 页面上报的选区：相对该显示器左上角的逻辑像素。 */
interface DesktopRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * 当前活动的会话（同一时刻只允许一个）。
 *
 * 存在的唯一原因是「页面怎么把结果交回来」：选择层页面在沙箱里，只能 `invoke` 一条 IPC，
 * 而 `invoke` 的 handler 记不到「这次是哪个会话」。因此由模块持有当前会话，
 * handler 校验 `event.sender` 属于该会话的窗口之后再落值。
 */
let activeSession: {
  windows: Set<number>
  settle: (result: PickerResult | null) => void
  /** 本次会话的用途：`scroll` 时确认选区后只回几何，不裁图。 */
  mode: PickerMode
} | null = null

/** 当前会话的帧图（displayId → 文件路径 + 缩放），供裁切时查。 */
let activeFrames: { frames: Map<number, { filePath: string; scale: number }> } | null = null

/**
 * 页面回报「选中了这块」（由 `screenshot:picker-confirm` 的 handler 调用）。
 *
 * `webContentsId` 用来确认这条消息来自选择层自己的页面：任何一扇窗口都能 invoke，
 * 不校验的话别处一调就可能替用户「确认」掉。
 */
export function confirmPickerSelection(webContentsId: number, displayId: number, rect: DesktopRect): void {
  if (!activeSession || !activeSession.windows.has(webContentsId)) return
  const { settle, mode } = activeSession
  activeSession = null
  if (mode === 'scroll') {
    settle(resolveRegion(displayId, rect))
    return
  }
  settle(cropSelection(displayId, rect))
}

/**
 * 把页面报上来的选区包装成「区域几何」（滚动截屏用）。
 *
 * 与 `cropSelection` 走同一份坐标口径，但**不裁图**：滚动截屏之后要在这块矩形上反复
 * 抓帧与发滚动事件，它需要的是几何而不是某一张静态图（见 PickerRegion 的说明）。
 * 显示器已不存在（拔掉副屏）时返回 null —— 与裁图失败同一个出口。
 */
function resolveRegion(displayId: number, rect: DesktopRect): PickerResult | null {
  const display = screen.getAllDisplays().find((item) => item.id === displayId)
  if (!display) {
    console.warn('[8-forge-ai] picker display missing:', displayId)
    return null
  }
  const size = { width: display.bounds.width, height: display.bounds.height }
  const x = Math.max(0, Math.min(Math.round(rect.x), size.width - 1))
  const y = Math.max(0, Math.min(Math.round(rect.y), size.height - 1))
  const width = Math.max(1, Math.min(Math.round(rect.width), size.width - x))
  const height = Math.max(1, Math.min(Math.round(rect.height), size.height - y))
  return {
    png: Buffer.alloc(0),
    width: 0,
    height: 0,
    displayId,
    region: {
      displayId,
      rect: { x, y, width, height },
      displayBounds: {
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
      },
      scaleFactor: display.scaleFactor || 1,
    },
  }
}

/** 页面回报「取消」（Esc / 点空 / 窗口被关）。 */
export function cancelPickerSelection(webContentsId: number): void {
  if (!activeSession || !activeSession.windows.has(webContentsId)) return
  const { settle } = activeSession
  activeSession = null
  settle(null)
}

/**
 * 从帧图上裁出选区。
 *
 * ── 坐标换算：逻辑像素 → 图像像素 ──────────────────────────────────────
 * 帧图是按 `-R <display.bounds>` 抓的，`screencapture` 会按该屏的 scaleFactor 出图
 * （实测：请求 200×100 得到 400×200 PNG）。页面报上来的是逻辑像素，因此这里乘
 * `scaleFactor` 换成图像像素。两端都用 `round`，且**用两条边分别取整再相减**，
 * 而不是「先取整宽度」—— 后者在浮点边界上会差 1 像素（例如 x=0.5,w=10.5）。
 *
 * ── 为什么裁切放在本模块 ────────────────────────────────────────────────
 * 帧图是临时文件，`dispose()` 会把目录删掉。若把文件路径交给调用方、让它稍后再裁，
 * 就会与清理逻辑抢时序。这里在交还结果之前裁完，临时目录的生死完全由本模块负责。
 */
function cropSelection(displayId: number, rect: DesktopRect): PickerResult | null {
  const frame = activeFrames?.frames.get(displayId)
  if (!frame) {
    console.warn('[8-forge-ai] picker frame missing for display:', displayId)
    return null
  }
  const image = nativeImage.createFromPath(frame.filePath)
  if (image.isEmpty()) {
    console.warn('[8-forge-ai] picker frame unreadable:', frame.filePath)
    return null
  }
  const size = image.getSize()
  const scale = frame.scale || 1
  const left = Math.round(rect.x * scale)
  const top = Math.round(rect.y * scale)
  const right = Math.round((rect.x + rect.width) * scale)
  const bottom = Math.round((rect.y + rect.height) * scale)
  // 夹进图像范围内：页面已经把选区限制在屏内，这里再兜一次越界（避免 crop 抛错）。
  const x = Math.max(0, Math.min(left, size.width - 1))
  const y = Math.max(0, Math.min(top, size.height - 1))
  const width = Math.max(1, Math.min(right - left, size.width - x))
  const height = Math.max(1, Math.min(bottom - top, size.height - y))

  const cropped = image.crop({ x, y, width, height })
  if (cropped.isEmpty()) return null
  const croppedSize = cropped.getSize()
  return {
    png: cropped.toPNG(),
    width: croppedSize.width,
    height: croppedSize.height,
    displayId,
  }
}

/**
 * 选择层页面。
 *
 * ── 坐标系：页面坐标 = 该显示器的逻辑坐标 ────────────────────────────────
 * 窗口经过 `setSimpleFullScreen(true)` 后与 `display.bounds` 逐字段一致，`<img>` 用
 * `width/height: 100%` 铺满，因此 `clientX/clientY` 直接就是「相对这块屏左上角的逻辑像素」，
 * 不需要任何换算。一旦引入 CSS transform 或留白，这个恒等式就没了 —— 所以这里刻意不加。
 *
 * ── 两种交互的分流 ──────────────────────────────────────────────────────
 * 同一个 mousedown 之后，位移是否超过 `DRAG_THRESHOLD` 决定走哪条：
 *   - 没超过（单击）→ 确认此刻的**悬停预选**区块（需求里的「单击马上真正选中」）；
 *   - 超过（拖动）→ 走自由框选（需求里的「也可以直接拖拽选中某个局部区域」）。
 *
 * ── 为什么候选区块由主进程算好再传进来 ──────────────────────────────────
 * 页面在沙箱里拿不到别的应用的窗口几何（那要 CoreGraphics）。主进程枚举一次
 * `CGWindowListCopyWindowInfo`，把属于本屏的窗口转成相对坐标传进来；页面只做
 * 「点到哪个矩形」的命中判断，不碰系统 API。
 *
 * ── `initialCursor`：为什么首帧不能只画「整块屏」─────────────────────────
 * 按下快捷键时用户的手是不动的，而预选是靠 `mousemove` 更新的 —— 也就是说在最常见的
 * 「鼠标本来就停在某个窗口上」的情形里，用户看到的是整块屏被预选，必须先抖一下鼠标
 * 才会跳到他想选的那个窗口。因此主进程把「打开那一刻的光标位置」（相对本屏）一起
 * 传进来，页面在首帧就把它当成一次悬停直接命中。
 */
function buildPickerPage(
  displayId: number,
  frameFileName: string,
  candidates: PickerCandidate[],
  screenSize: { width: number; height: number },
  locale: PickerLocale,
  initialCursor: { x: number; y: number } | null,
  mode: PickerMode,
): string {
  const texts = PICKER_TEXTS[locale][mode]
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<!-- 初值是 pending：页面把标题改成 ready 才代表帧图解码完成（见主进程的握手）。 -->
<title>${PICKER_PENDING_TITLE}</title>
<style>
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #000; }
  /* 十字光标是截图工具的共同语言，用户一看就知道「可以框」。 */
  body { cursor: crosshair; -webkit-user-select: none; user-select: none; }
  /*
   * 帧图铺满整窗。
   *
   * 刻意**不用** object-fit: contain（会留黑边）与 cover（会裁切）：窗口 bounds 与
   * display.bounds 逐字段相等，帧图也按同样的几何抓取，因此 width/height:100%
   * 就是「1:1 铺开」，不产生重采样，框选坐标与最终裁图完全对应。
   */
  #frame { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  /*
   * 预选 / 选框：只靠「框外压暗」来表达选中，框内保持原图亮度。
   *
   * 旧写法是「一层全屏 42% 黑 + 选框里再叠 16% 蓝」：框内也被压暗了两次，颜色发灰发紫，
   * 看起来不像「这块被选中了」，而像「整屏都暗了、只是这块暗法不一样」。需求要的是
   * 「悬浮到那块区域就直接预选中、变个颜色」，所以把压暗放到框的**外**侧：
   * 框内原亮度、框外 45% 黑，反差立刻出来，正是系统截图工具的手感。
   *
   * box-shadow 的巨大 spread 比「四块拼起来的遮罩」简单得多，也不需要在每次
   * 移动时重算四块矩形的宽高。spread 取 100vmax（远大于任何屏幕对角线）确保整屏覆盖；
   * 预选恰好是整屏时阴影全部落在窗口外，屏幕保持原亮度 —— 同样正确。
   *
   * 外描边用 outline 而不是 box-shadow：box-shadow 已被压暗占用，
   * 而 outline 不占布局、也能在框贴边时完整画出来。
   */
  #hl {
    position: absolute; pointer-events: none; display: none;
    box-sizing: border-box;
    box-shadow: 0 0 0 100vmax rgba(0, 0, 0, 0.45);
    /*
     * 框内那一层淡蓝：需求原话是「直接将整个屏幕区域预选中，变个颜色」。
     * 只靠「框外压暗、框内原样」虽然反差够，但框内颜色与屏幕本身一模一样，
     * 用户说不出「这块被选中了」，只能说「别处变暗了」。10% 的蓝很淡，
     * 不会影响判断内容，却让选中的那块明确带上选中色。
     */
    background: rgba(74, 168, 255, 0.10);
    outline: 2px solid #4aa8ff;
    outline-offset: -2px;
  }
  /* 尺寸标签：贴着选框左上角，显示当前选区的逻辑尺寸。 */
  #size {
    position: absolute; pointer-events: none; display: none;
    padding: 3px 7px; border-radius: 4px;
    font: 12px/1.4 -apple-system, "PingFang SC", sans-serif;
    color: #fff; background: rgba(20, 24, 30, 0.86);
    white-space: nowrap;
  }
  /* 底部提示：把三种操作一次说清，第一次用的人也知道「单击」就能选。 */
  #hint {
    position: absolute; left: 50%; bottom: 28px; transform: translateX(-50%);
    padding: 7px 14px; border-radius: 999px; pointer-events: none;
    font: 13px/1.35 -apple-system, "PingFang SC", sans-serif;
    color: rgba(255, 255, 255, 0.92); background: rgba(20, 24, 30, 0.78);
    white-space: nowrap;
  }
</style>
</head>
<body>
<img id="frame" src="./${frameFileName}" alt="" draggable="false">
<div id="hl"></div>
<div id="size"></div>
<div id="hint">${texts.hint}</div>
<script>
(function () {
  var DISPLAY_ID = ${displayId}
  var SCREEN_W = ${screenSize.width}
  var SCREEN_H = ${screenSize.height}
  /*
   * 候选区块：**按 z 序从前往后**排列（CGWindowListCopyWindowInfo 就是这个顺序），
   * 整块屏排在最后作为兜底。命中规则 = 第一个包含该点的候选，见 hitCandidate。
   */
  var CANDIDATES = ${JSON.stringify(candidates)}
  /* 打开那一刻光标在本屏的位置（相对坐标）；不在本屏时为 null。让首帧就预选到用户要看的那块。 */
  var INITIAL_CURSOR = ${JSON.stringify(initialCursor)}

  var frame = document.getElementById('frame')
  var hl = document.getElementById('hl')
  var sizeEl = document.getElementById('size')

  /* 帧图解码完成 → 通知主进程可以显示了（与冻结层同一套握手，理由见那边注释）。 */
  var markReady = function () { document.title = '${PICKER_READY_TITLE}' }
  if (frame.complete) markReady()
  else {
    frame.addEventListener('load', markReady)
    frame.addEventListener('error', markReady)
  }

  /*
   * 「按下后移动多少才算拖框」——超过它就实时画自由选框。
   * 取 4 是为了手感灵敏：一旦超过，用户看到选框开始跟着手指走，就知道自己在框选。
   */
  var DRAG_THRESHOLD = 4
  /*
   * 「框小到什么程度就不算框选，而是单击时的手抖」。
   *
   * 只有 DRAG_THRESHOLD 是不够的：单击时手总会抖两下，抖出 8×6 就被判成拖框，
   * 用户明明想选整块窗口，却截到一条 8×6 的细缝；抖动只落在单一轴上时更糟 ——
   * 高度是 0，选框直接不显示，界面像「点了没反应」。
   *
   * 判据是「**两个方向都小**」而不是「任一方向小」：后者会把有意框的细长条
   * （比如 300×8 的一条分割线）也吞掉，那是一种真实用法。见 mouseup 里的用法。
   */
  var MIN_DRAG_SIZE = 12
  var pressed = false
  var startPoint = null
  var dragging = false
  /* 结果只交一次：确认 / 取消之后，后续任何事件都不再发。 */
  var done = false

  function clampRect(r) {
    var x = Math.max(0, Math.min(r.x, SCREEN_W))
    var y = Math.max(0, Math.min(r.y, SCREEN_H))
    return {
      x: x, y: y,
      width: Math.max(0, Math.min(r.width, SCREEN_W - x)),
      height: Math.max(0, Math.min(r.height, SCREEN_H - y))
    }
  }

  function rectFromPoints(a, b) {
    return clampRect({
      x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
      width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y)
    })
  }

  function applyHighlight(r) {
    if (!r || r.width < 1 || r.height < 1) {
      hl.style.display = 'none'; sizeEl.style.display = 'none'
      return
    }
    hl.style.display = 'block'
    hl.style.left = r.x + 'px'; hl.style.top = r.y + 'px'
    hl.style.width = r.width + 'px'; hl.style.height = r.height + 'px'
    sizeEl.style.display = 'block'
    sizeEl.textContent = Math.round(r.width) + ' × ' + Math.round(r.height)
    /* 标签默认在选框左上方；贴顶时翻到框内，避免被窗口边缘裁掉。 */
    var ty = r.y - 26
    if (ty < 4) ty = r.y + 6
    sizeEl.style.left = Math.max(4, r.x) + 'px'
    sizeEl.style.top = ty + 'px'
  }

  /**
   * 命中「光标所在的那一块」。
   *
   * 规则：**按 z 序取最前面的那个**（CANDIDATES 已由主进程按 CGWindowList 的顺序排好，
   * 整块屏在最后兜底），而不是旧实现的「取面积最小的」。
   *
   * 为什么必须按 z 序：面积最小那条规则在「大窗口被小窗口压住」时是对的，但反过来就错 ——
   * 一个铺满整屏的编辑器（面积最大）上面压着一个小的浮动面板，用户把光标放在**编辑器
   * 其他部位**时，面积最小的候选恰好是那个浮动面板以外的东西……更糟的是「小窗口在
   * 后面、被大窗口盖住」时，最小面积规则会把光标下根本看不见的窗口选中。z 序是
   * 「用户眼睛看到的层次」，命中的才是他真正在指的那一块。
   */
  function hitCandidate(x, y) {
    for (var i = 0; i < CANDIDATES.length; i++) {
      var r = CANDIDATES[i].rect
      if (x < r.x || y < r.y || x > r.x + r.width || y > r.y + r.height) continue
      return r
    }
    return null
  }

  function send(channel, payload) {
    if (done) return
    done = true
    if (window.__ipc && window.__ipc.invoke) window.__ipc.invoke(channel, payload)
  }

  document.addEventListener('mousemove', function (e) {
    if (done) return
    var x = e.clientX, y = e.clientY
    if (!pressed) { applyHighlight(hitCandidate(x, y)); return }
    if (!dragging && startPoint) {
      var dx = Math.abs(x - startPoint.x), dy = Math.abs(y - startPoint.y)
      if (dx > DRAG_THRESHOLD || dy > DRAG_THRESHOLD) dragging = true
    }
    if (dragging) applyHighlight(rectFromPoints(startPoint, { x: x, y: y }))
  })

  document.addEventListener('mousedown', function (e) {
    if (done || e.button !== 0) return
    pressed = true
    dragging = false
    startPoint = { x: e.clientX, y: e.clientY }
    /* 按下瞬间先按悬停预选显示；若随后拖动会被自由框覆盖。 */
    applyHighlight(hitCandidate(e.clientX, e.clientY))
  })

  document.addEventListener('mouseup', function (e) {
    if (done || e.button !== 0 || !pressed) return
    pressed = false
    var startX = startPoint.x
    var startY = startPoint.y
    var dragRect = dragging ? rectFromPoints(startPoint, { x: e.clientX, y: e.clientY }) : null
    var wasDragging = dragging
    dragging = false
    startPoint = null
    /*
     * 拖出来的框「两个方向都小」→ 不是框选意图，而是「单击时手抖」。
     *
     * 判据用 mousedown 那个点重新命中预选区：用户按下时看到的就是那块高亮，
     * 手抖了几像素不该改变他选的东西。这一步必须在下面「无 rect 就当取消」之前，
     * 否则单轴抖动（高度 0）会走成「取消」，界面表现为点了没反应。
     *
     * 为什么要「两个都成立」而不是「任一成立」：只判任一轴小时，用户有意框的一条细长选区
     * （300×8 的分割线、一行文字）会被当成手抖退回整块窗口 —— 那是真实用法，
     * 不该被这条防抖规则吞掉。两个方向都小于 12 才确定是误触。
     */
    if (wasDragging && dragRect && dragRect.width < MIN_DRAG_SIZE && dragRect.height < MIN_DRAG_SIZE) {
      var clickRect = hitCandidate(startX, startY)
      if (clickRect && clickRect.width >= 1 && clickRect.height >= 1) {
        send('screenshot:picker-confirm', { displayId: DISPLAY_ID, rect: clickRect })
      } else {
        /* 极小概率：连整屏兜底都没命中（几何异常），静默取消，与「点空」一致。 */
        send('screenshot:picker-cancel')
      }
      return
    }
    var rect = wasDragging ? dragRect : hitCandidate(e.clientX, e.clientY)
    if (!rect || rect.width < 1 || rect.height < 1) {
      /* 单击但没命中任何候选（理论上不会：整块屏是兜底候选）。当作取消，
         而不是「截一整张空白图」—— 后者更让人困惑。 */
      if (!wasDragging) send('screenshot:picker-cancel')
      return
    }
    send('screenshot:picker-confirm', { displayId: DISPLAY_ID, rect: rect })
  })

  window.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return
    e.preventDefault()
    send('screenshot:picker-cancel')
  })

  /*
   * 首帧就要有预选，但**不能**只画整块屏：
   *
   * 预选是靠 mousemove 更新的，而按下快捷键的那一刻用户的手是不动的。若首帧只画整屏，
   * 最常见的用法（鼠标本来就停在某个窗口上）会看到「整块屏亮着」，必须抖动一下鼠标
   * 才跳到他想选的那块 —— 正是「悬浮到某块区域就预选」这条需求里最容易漏掉的一环。
   *
   * 因此用主进程传进来的「打开那一刻的光标位置」当一次悬停，直接命中；光标不在本屏
   * （多屏时另一块屏上的窗口会拿到 INITIAL_CURSOR = null）才退回整块屏。
   */
  var firstHit = INITIAL_CURSOR ? hitCandidate(INITIAL_CURSOR.x, INITIAL_CURSOR.y) : null
  applyHighlight(firstHit || { x: 0, y: 0, width: SCREEN_W, height: SCREEN_H })
})()
</script>
</body>
</html>
`
}

/**
 * 用 JXA 枚举「当前屏幕上所有 layer=0 的窗口矩形」。
 *
 * ── 为什么用 JXA 而不是原生模块 ─────────────────────────────────────────
 * 这个信息只能从 CoreGraphics 拿（`CGWindowListCopyWindowInfo`）。为它引入一个原生模块
 * 意味着多一个要跟着 Electron ABI 重建的二进制；而 osascript 是系统自带。
 * 实测一次调用约 49ms（本机 48 个窗口），只发生在按下快捷键那一刻，可以接受。
 *
 * ── 为什么必须 `ObjC.castRefToObject` ───────────────────────────────────
 * `CGWindowListCopyWindowInfo` 返回的是 CFArrayRef，JXA 不会自动桥接它
 * （直接取 `.count` 得到 undefined）。先 cast 成 NSArray 才能遍历 ——
 * 这是本模块唯一不直观的一行。
 *
 * ── 为什么只取 layer=0 ──────────────────────────────────────────────────
 * layer 0 才是「普通应用窗口」。layer 25（菜单栏 / 我们的冻结层）、20（程序坞）、
 * 以及各种系统辅助窗口都不是用户想截的「某个软件整块区域」。
 * 不筛的话，鼠标扫到菜单栏就会预选出一条细长区块，非常干扰。
 *
 * ── 为什么要筛 alpha 与尺寸 ─────────────────────────────────────────────
 * 屏幕上存在大量不可见窗口（alpha=0）和 1 像素级的辅助窗口。它们会污染命中结果
 * （面积最小者优先，正好会选中这些垃圾）。因此只保留 alpha ≥ 0.05 且两边都
 * 大于 MIN_CANDIDATE_SIZE 的窗口。
 *
 * 失败时返回空数组：选择层会退回「整块屏」这一个候选，功能仍然可用。
 */
function readWindowRects(): Promise<WindowRect[]> {
  return new Promise((resolve) => {
    const script = `
ObjC.import('Cocoa')
function run() {
  var raw = $.CGWindowListCopyWindowInfo(
    $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0)
  if (!raw) return '[]'
  var list = ObjC.castRefToObject(raw)
  var out = []
  for (var i = 0; i < list.count; i++) {
    var d = list.objectAtIndex(i)
    var layer = Number(ObjC.unwrap(d.objectForKey('kCGWindowLayer')))
    if (layer !== 0) continue
    var alphaRef = d.objectForKey('kCGWindowAlpha')
    var alpha = alphaRef ? Number(ObjC.unwrap(alphaRef)) : 1
    if (alpha < 0.05) continue
    var b = ObjC.deepUnwrap(d.objectForKey('kCGWindowBounds'))
    if (!b) continue
    var w = Number(b.Width), h = Number(b.Height)
    out.push({ x: Number(b.X), y: Number(b.Y), width: w, height: h })
  }
  return JSON.stringify(out)
}`
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 2000 }, (error, stdout) => {
      if (error) {
        console.warn('[8-forge-ai] failed to read window rects:', error)
        resolve([])
        return
      }
      try {
        const parsed = JSON.parse(stdout.trim() || '[]') as WindowRect[]
        resolve(Array.isArray(parsed) ? parsed : [])
      } catch (parseError) {
        console.warn('[8-forge-ai] failed to parse window rects:', parseError)
        resolve([])
      }
    })
  })
}

/**
 * 把「全局坐标的窗口矩形」换算成「相对某块屏的坐标」，并丢掉与本屏不相交的。
 *
 * 全局 → 相对只是一次平移；坐标系本身与 Electron 的 `screen` 完全一致
 * （实测：本机副屏 `bounds.y = -1440`，CGWindow 报回来的窗口 y 也是负值，两侧对得上）。
 */
function toDisplayCandidates(windows: WindowRect[], display: Electron.Display): PickerCandidate[] {
  const d = display.bounds
  const result: PickerCandidate[] = []
  for (const win of windows) {
    if (win.width < MIN_CANDIDATE_SIZE || win.height < MIN_CANDIDATE_SIZE) continue
    const left = Math.max(win.x, d.x)
    const top = Math.max(win.y, d.y)
    const right = Math.min(win.x + win.width, d.x + d.width)
    const bottom = Math.min(win.y + win.height, d.y + d.height)
    if (right - left < MIN_CANDIDATE_SIZE || bottom - top < MIN_CANDIDATE_SIZE) continue
    result.push({
      rect: { x: left - d.x, y: top - d.y, width: right - left, height: bottom - top },
      kind: 'window',
    })
  }
  /* 整块屏放在最后：命中规则是「按 z 序取第一个包含点的候选」，它排在最后即成为兜底
     （光标不在任何窗口上时命中整块屏 —— 对应需求里「悬浮到整个屏幕区域」的情形）。
     注意窗口顺序**不能**在这里重排：前面的条目必须保持 CGWindowList 返回的前后顺序，
     否则 hitCandidate 的 z 序语义就失效了。 */
  result.push({ rect: { x: 0, y: 0, width: d.width, height: d.height }, kind: 'screen' })
  return result
}

/**
 * 读「按下快捷键那一刻，前台是哪个应用」。
 *
 * 选择层必须 `focusable: true`（要接鼠标与键盘），这会从用户原来的应用手里抢走前台。
 * 冻结层那条老路径不需要这一步（它 `focusable: false` + `showInactive()`，从不抢焦点），
 * 因此「截完把前台还回去」这件事只在新链路上才出现 —— 见 `captureWithPicker` 的收尾。
 *
 * 失败（osascript 不可用、超时）返回 null：这时宁可不还原，也不要拿一个错的目标
 * 把用户拽到别的应用里去。
 */
export function readFrontmostApplication(): Promise<{ pid: number; bundleId: string | null } | null> {
  return new Promise((resolve) => {
    const script = `
ObjC.import('Cocoa')
function run() {
  var f = $.NSWorkspace.sharedWorkspace.frontmostApplication
  if (f.isNil()) return ''
  var bundle = f.bundleIdentifier
  return JSON.stringify({
    pid: Number(f.processIdentifier),
    bundleId: bundle.isNil() ? null : ObjC.unwrap(bundle)
  })
}`
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 2000 }, (error, stdout) => {
      if (error) {
        resolve(null)
        return
      }
      try {
        const text = stdout.trim()
        resolve(text ? (JSON.parse(text) as { pid: number; bundleId: string | null }) : null)
      } catch {
        resolve(null)
      }
    })
  })
}

/**
 * 把前台还给「截图前用户正在用的那个应用」。
 *
 * 只在原本**不是**本应用前台时调用（原本是前台的情形由 service.ts 的
 * `restoreActivationIfNeeded` 负责把本应用要回来）。
 *
 * 按 pid 找进程再 `activateWithOptions:IgnoringOtherApps`：bundleId 只在
 * 「同一应用起了多个实例」时才需要区分，正常情况 pid 更准（也避免了同名应用打架）。
 */
export function restoreFrontmostApplication(target: { pid: number; bundleId: string | null }): Promise<void> {
  return new Promise((resolve) => {
    const script = `
ObjC.import('Cocoa')
function run(argv) {
  var pid = Number(argv[0])
  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid)
  if (app.isNil()) return 'gone'
  app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps)
  return 'ok'
}`
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', script, String(target.pid)],
      { timeout: 2000 },
      (error) => {
        // 还原失败只是前台归属不对，不影响截图本身，不往上抛。
        if (error) console.warn('[8-forge-ai] failed to restore frontmost app:', error)
        resolve()
      },
    )
  })
}

/** 建好一块屏的选择层窗口并等页面就绪，但先不显示（同 freeze.ts 的两步拆法）。 */
async function createPickerWindow(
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
    // 选择层代表「一整块屏」，四角不能有底色与投影，否则边缘会露出底下活着的画面。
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
     * 选择层要接管鼠标与键盘（拖框 / 单击 / Esc），因此**必须**能成为 key window。
     * 与冻结层的 `focusable: false` 正好相反，理由见文件头。
     */
    focusable: true,
    /**
     * macOS 会吞掉非 key 窗口的第一次 mouseDown（只用于激活窗口）。选择层的第一个动作
     * 就是单击，因此必须置 true —— 否则「点一下没反应，得再点一下」。
     * 这个坑结果面板上已经踩过一次（window.ts 同名字段有实测说明）。
     */
    acceptFirstMouse: true,
    webPreferences: {
      // preload 让页面能把「确认 / 取消」发回主进程（与固定窗同一套做法）。
      preload: getScreenshotRuntime()?.preload ?? '',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  /**
   * 'screen-saver' 层级：高于菜单栏（24）与程序坞（20），与冻结层同一档次。
   * 这样选择层能以全屏尺寸覆盖整块屏，包括菜单栏那一条。
   */
  target.setAlwaysOnTop(true, 'screen-saver')
  /**
   * 只在「本应用不是前台」时才申请浮在别的应用全屏之上：这次调用会连带做一次
   * **进程级**类型转换，把本应用所有窗口的层级重排一遍（见 dock-guard.ts）。
   * 判据与冻结层 / dock-guard 完全一致，理由也一样。
   */
  if (floatingOverOtherApps) {
    target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  }

  const decoded = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, PICKER_PAGE_TIMEOUT_MS)
    target.webContents.on('page-title-updated', (_event, title) => {
      if (title === PICKER_PENDING_TITLE) return
      clearTimeout(timer)
      resolve()
    })
  })

  try {
    await target.loadFile(pagePath)
    await decoded
  } catch (error) {
    console.warn('[8-forge-ai] failed to load picker page:', display.id, error)
    if (!target.isDestroyed()) target.destroy()
    return null
  }

  if (target.isDestroyed()) return null
  return target
}

/**
 * 显示一块屏的选择层窗口。
 *
 * `setSimpleFullScreen(true)` 必须在 `show()` **之前**：直接 show 会被 macOS 的
 * `constrainFrameRect` 约束进 workArea，副屏（bounds 带负 y）会被挪走，选框就与屏幕错位。
 * 实测 simple fullscreen 之后 `getBounds()` 与 `display.bounds` 逐字段一致。
 */
function revealPickerWindow(target: BrowserWindow): void {
  if (target.isDestroyed()) return
  target.setSimpleFullScreen(true)
  target.show()
  // 拖框与 Esc 都要事件落到这扇窗口上：非 key 窗口收不到键盘事件（已实测）。
  target.focus()
  target.webContents.focus()
}

/**
 * 打开选择层。
 *
 * `null` 表示没能打开（非 macOS、或本应用自己有 native fullscreen 窗口），
 * 调用方应退回系统 `screencapture -i`。
 *
 * ── 本应用自己在 native fullscreen 时直接放弃 ───────────────────────────
 * `setSimpleFullScreen` 改的是应用级 presentation options，而这套选项的所有权在本应用
 * 处于 native fullscreen 时归 AppKit 的全屏状态机。覆盖它会让 `-[NSWindow setStyleMask:]`
 * 抛 `NSInternalInconsistencyException` —— 该异常从原生层抛出，JS 侧 try/catch 捕不到，
 * 进程直接被带走（freeze.ts 文件头有本机崩溃日志与调用栈）。
 * 因此这里与冻结层同一个闸门：这种情况不自己画，交给系统 `-i`。
 */
export async function openPicker(options: {
  locale?: PickerLocale
  /**
   * 选择层的用途（缺省 `screenshot`）。
   *
   * `scroll` 是滚动截屏的第一步：选完只回区域几何、不裁图（见 PickerMode）。
   * 交互完全一样，因此不另开一层选择层。
   */
  mode?: PickerMode
  /**
   * 是否需要「浮在别的应用全屏之上」。与冻结层 / dock-guard 同一判据
   * （按下快捷键那一刻本应用是不是前台），见 service.ts 的说明。
   */
  floatingOverOtherApps: boolean
  /**
   * 按下快捷键那一刻，本应用是不是前台。
   *
   * `floatingOverOtherApps` 恰好是它的反面，但那只是「当前 Space 有没有别的应用全屏」
   * 这一个用途。这里需要的是另一个用途：**原本不是前台时，截完要把前台还给谁**。
   * 两者虽然现在恒为互补，语义不同，所以单独传一个，而不是让调用方在
   * picker 里反推 —— 一旦将来冻结层的判据变化，反推就会静默错。
   */
  callerWasActive: boolean
}): Promise<PickerSession | null> {
  if (process.platform !== 'darwin') return null
  if (activeSession) return null
  if (isAppInNativeFullscreen()) {
    console.info('[8-forge-ai] skip custom picker: app is in native fullscreen')
    return null
  }
  /**
   * 没有 preload 就**不要**开这一层。
   *
   * 页面靠 `window.__ipc.invoke` 把选区与取消交回主进程（`__ipc` 由 preload 注入）。
   * preload 缺失时（运行时配置没注入、路径被裁）页面里的 `send()` 会静默失败 ——
   * 于是屏幕被一层盖满、点哪儿都没反应、Esc 也发不出去，只能强退应用。
   * 宁可退回系统 `-i`（`null` 的语义就是「打不开，请调用方兜底」）。
   */
  if (!getScreenshotRuntime()?.preload) {
    console.info('[8-forge-ai] skip custom picker: preload not configured')
    return null
  }

  const displays = screen.getAllDisplays()
  if (!displays.length) return null

  const mode: PickerMode = options.mode === 'scroll' ? 'scroll' : 'screenshot'
  const runDir = path.join(getScreenshotTempDir(), `${PICKER_DIR_PREFIX}${randomUUID()}`)
  const locale: PickerLocale = options.locale === 'en' ? 'en' : 'zh-CN'
  /**
   * 记下「此刻前台是哪个应用」，供 `cleanup` 在拆掉选择层之后还回去。
   *
   * 必须在这里读（`openPicker` 一进来、还没建任何窗口）：一旦创建/显示了选择层窗口，
   * 前台就变成我们自己的应用了，那时再读只会读到「8-forge-ai」。
   * 只在「原本不是本应用」时才需要它 —— 是本应用时由 service.ts 那条
   * `restoreActivationIfNeeded` 负责。
   */
  const frontmostBeforeOpen = options.callerWasActive ? null : await readFrontmostApplication()
  /** 已显示的窗口，按**进入 simple fullscreen 的顺序**记录（清理必须倒序，见文件头）。 */
  const revealed: BrowserWindow[] = []
  const frames = new Map<number, { filePath: string; scale: number }>()
  let disposed = false
  let settled = false
  let settleResolver: (result: PickerResult | null) => void = () => {}
  const result = new Promise<PickerResult | null>((resolve) => {
    settleResolver = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
  })

  const cleanup = async () => {
    if (disposed) return
    disposed = true
    /**
     * 清掉模块级的会话与帧表：`confirmPickerSelection` / `cancelPickerSelection` 都要靠它们
     * 认领消息，会话结束之后必须失效，否则同一个 webContents id 被复用时会串到下一轮。
     */
    activeSession = null
    activeFrames = null
    /**
     * 倒序遍历（见文件头「多块屏时必须倒序解冻」）：每扇窗口退出时写回的是它进入那一刻
     * 记下的演示选项，只有让「最后一个进入的」最先退出，最后写回的才是原始值。
     */
    for (const target of [...revealed].reverse()) {
      if (target.isDestroyed()) continue
      /* 三步顺序不能变：hide() 避免看到边框回缩动画，setSimpleFullScreen(false) 是
         唯一能还回程序坞与菜单栏的动作（绝不可省），destroy() 最后。 */
      try {
        target.hide()
        target.setSimpleFullScreen(false)
        target.destroy()
      } catch (error) {
        console.warn('[8-forge-ai] failed to restore picker window:', error)
      }
    }
    try {
      rmSync(runDir, { recursive: true, force: true })
    } catch {
      // 删不掉不影响功能：下次截图前会按前缀再清一遍（见 clearStalePickerDirs）。
    }
    /**
     * 把前台还给用户原来那个应用。
     *
     * 必须放在**所有窗口都拆掉之后**：还早于销毁时，那几扇整屏窗口仍是 key window，
     * 激活别的应用会把它们压到后面 —— 用户会看到「遮罩闪一下又盖回来」。
     *
     * 为什么不在 service.ts 里做：那条路径只在「本应用原本是前台」时才还原（它要
     * 保证不抢前台）。而选择层**必然**抢过前台（`focusable: true`），所以这一侧的
     * 还原责任属于 picker 自己。两者判据互补，合起来才是「截完前台回到该在的地方」。
     */
    if (frontmostBeforeOpen) await restoreFrontmostApplication(frontmostBeforeOpen)
  }

  try {
    mkdirSync(runDir, { recursive: true })

    // 逐屏抓帧（并行）。失败的那块屏直接跳过 —— 「不覆盖」远好于「盖一张黑图」。
    const captured = await Promise.all(
      displays.map(async (display) => {
        const fileName = `${PICKER_FRAME_PREFIX}-${display.id}.png`
        const filePath = path.join(runDir, fileName)
        const ok = await new Promise<boolean>((resolve) => {
          execFile(
            SCREENCAPTURE_BIN,
            // -x 不出声；-R 用全局逻辑坐标；-t png 固定格式；不带 -C（帧里不该有光标）。
            ['-x', '-R', `${display.bounds.x},${display.bounds.y},${display.bounds.width},${display.bounds.height}`, '-t', 'png', filePath],
            (error) => {
              if (error) console.warn('[8-forge-ai] failed to capture picker frame:', display.id, error)
              resolve(!error)
            },
          )
        })
        return ok ? { display, fileName, filePath } : null
      }),
    )
    const validFrames = captured.filter((frame): frame is NonNullable<typeof frame> => frame !== null)
    if (!validFrames.length) {
      await cleanup()
      return null
    }
    for (const frame of validFrames) {
      frames.set(frame.display.id, { filePath: frame.filePath, scale: frame.display.scaleFactor || 1 })
    }
    activeFrames = { frames }

    /**
     * 枚举窗口几何。
     *
     * ⚠️ 必须在**创建选择层窗口之前**：我们自己那几扇整屏窗口同样是 layer=0，
     * 一旦已经建出来，它们会以整屏尺寸排在 z 序最前面，把「窗口预选」全部遮掉。
     */
    const windows = await readWindowRects()
    /**
     * 打开那一刻的光标位置，逐屏换算成相对坐标（落在某屏之外的那块屏传 null）。
     *
     * 只读一次并复用：这是「用户按下快捷键时手停在哪」的快照，每块屏读一次没有意义，
     * 而且页面加载要 100~300ms，那时再读光标就已经被我们自己移动过了。
     */
    const cursor = screen.getCursorScreenPoint()

    const prepared = await Promise.all(
      validFrames.map(async (frame) => {
        const pagePath = path.join(runDir, `page-${frame.display.id}.html`)
        const candidates = toDisplayCandidates(windows, frame.display)
        const bounds = frame.display.bounds
        const initialCursor =
          cursor.x >= bounds.x &&
          cursor.x < bounds.x + bounds.width &&
          cursor.y >= bounds.y &&
          cursor.y < bounds.y + bounds.height
            ? { x: cursor.x - bounds.x, y: cursor.y - bounds.y }
            : null
        writeFileSync(
          pagePath,
          buildPickerPage(
            frame.display.id,
            frame.fileName,
            candidates,
            { width: frame.display.bounds.width, height: frame.display.bounds.height },
            locale,
            initialCursor,
            mode,
          ),
          'utf8',
        )
        return createPickerWindow(frame.display, pagePath, options.floatingOverOtherApps)
      }),
    )

    // 逐个显示（`setSimpleFullScreen` 不宜并发，同 freeze.ts）。
    for (const target of prepared) {
      if (!target || target.isDestroyed()) continue
      revealPickerWindow(target)
      revealed.push(target)
    }

    if (!revealed.length) {
      await cleanup()
      return null
    }

    /* 会话登记：页面回报时按 webContents id 认领。 */
    activeSession = {
      windows: new Set(revealed.map((win) => win.webContents.id)),
      settle: settleResolver,
      mode,
    }

    /* 任一扇窗口被关掉（用户点击别处导致、或系统回收）都当作取消，避免 Promise 永远挂着。 */
    for (const target of revealed) {
      target.on('closed', () => {
        settleResolver(null)
      })
    }

    return {
      result,
      dispose: async () => {
        await cleanup()
        // 让出一次事件循环，确保窗口真的开始销毁（调用方紧接着会开结果面板）。
        await new Promise((resolve) => setTimeout(resolve, 0))
      },
    }
  } catch (error) {
    console.warn('[8-forge-ai] failed to open picker:', error)
    await cleanup()
    return null
  }
}

/**
 * 清掉上一次选择层留下的临时目录（进程异常退出 / 崩溃时的兜底）。
 *
 * 与 `clearStaleFreezeDirs()` 同一类收尾，由 service.ts 的 `clearStaleCaptureFiles()` 调用。
 */
export function clearStalePickerDirs(): void {
  try {
    const dir = getScreenshotTempDir()
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith(PICKER_DIR_PREFIX)) continue
      try {
        rmSync(path.join(dir, entry), { recursive: true, force: true })
      } catch {
        // 单个目录删不掉不影响其余清理。
      }
    }
  } catch {
    // 清理失败不影响本次截图。
  }
}

import { app } from 'electron'

/**
 * 截屏链路期间「借用」程序坞与菜单栏，链路结束后原样归还。
 *
 * ── 它在掩盖什么问题 ────────────────────────────────────────────────────
 * 「用过一次截屏之后，程序坞与菜单栏就再也不出现，必须手动点一下应用才回来」。
 *
 * 根因不在我们的代码里，而在 `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`
 * 的副作用。Electron 42 的 `NativeWindowMac::SetVisibleOnAllWorkspaces()`
 * （shell/browser/native_window_mac.mm:1335）：
 *
 *   if (!skipTransformProcessType) {
 *     if (visibleOnFullScreen) {
 *       Browser::Get()->DockHide();          // ← 注意这里
 *     } else {
 *       Browser::Get()->DockShow(...);
 *     }
 *   }
 *
 * 而 `Browser::DockHide()`（shell/browser/browser_mac.mm:516）做的是**进程类型转换**，
 * 不是「某个窗口的属性」：
 *
 *   TransformProcessType(&psn, kProcessTransformToUIElementApplication);
 *
 * UIElement（附件型）应用按定义**不进程序坞、也没有菜单栏**。于是每建一扇截图窗口，
 * 整个应用就被摘掉一次；而这条链路上从来没有一处调用过对应的 `DockShow()` ——
 * 转换是单向的，程序坞与菜单栏就这么永久丢了。
 *
 * 「手动点一下应用就回来了」的成因是另一条路：点击会让 AppKit 重新激活应用，
 * 实测 `app.focus({ steal: true })` 之后 `app.isActive()` 立刻变 true（UIElement 仍可被
 * 激活），Dock 图标与菜单栏随之回来。这也解释了为什么它看起来「像是需要点一下唤醒」。
 *
 * ── 为什么不用「只加 skipTransformProcessType: true」绕过 ─────────────────
 * 因为 `DockHide()` 正是那条能力的前提，不是可选的副作用。实测（先让一个应用进入
 * native fullscreen，再建我们的窗口，抓屏取窗口中心像素）：
 *
 *   level=floating     visibleOnFullScreen=true  skip=false → RED  浮在全屏之上 ✅
 *   level=floating     visibleOnFullScreen=true  skip=true  → GREEN 被全屏应用盖住 ❌
 *   level=screen-saver visibleOnFullScreen=true  skip=true  → GREEN 被全屏应用盖住 ❌
 *   level=screen-saver visibleOnFullScreen=true  skip=false → RED  浮在全屏之上 ✅
 *
 * macOS 10.14 起不允许普通窗口浮在别的应用全屏之上，只有「自身不是 Regular 应用」才
 * 破例。所以这个转换是**用得着的**：用户在 Safari 全屏里按 ⌘⇧S 时，冻结层与结果面板
 * 能不能被看见全靠它。把它跳掉等于用一个 bug 换另一个 bug。
 *
 * ── 所以做法是「先借、用完还」────────────────────────────────────────────
 * 既然转换是必要的、又是进程级的，就由本模块把它的**生命周期**收进一个引用计数里：
 *
 *   acquire()  —— 链路开始时借用一次（转 UIElement，程序坞与菜单栏暂时让位）
 *   release()  —— 链路结束时归还一次（转回 Regular，程序坞与菜单栏立刻回来）
 *
 * 之所以要计数而不是「谁调谁还」：一次截图里冻结层与结果面板是两批窗口，且
 * 面板在冻结层拆除之后才出现；若每个窗口各自「借一次还一次」，冻结层还的时候就会
 * 把状态还回去，紧接着面板又借一次 —— 程序坞图标在一秒内闪两次。
 *
 * ── 为什么归还必须等「面板窗口已经显示出来」──────────────────────────────
 * 归还动作本身会把窗口挂靠的进程类型改回 Regular，而「能否浮在全屏之上」是在窗口
 * 创建/挂靠那一刻确定的。若在窗口显示前就归还，面板可能拿不到该能力。
 * 实测（先建窗口→归还→持续采样）：
 *
 *   归还后 +3s / +4.5s / +6.5s / +35s  窗口中心仍是 RED（浮在全屏之上）
 *   归还后再 resize（真实面板会随译文变长调高度）同样是 RED
 *
 * 也就是说窗口一旦挂上去，能力是持久的 —— 因此可以放心把归还放在「面板显示之后」，
 * 不必让程序坞一直缺席到面板关闭（那会长达十几秒）。
 *
 * ── 为什么前台时绝不转换 ─────────────────────────────────────────────────
 * 「借」这一步只在本应用**不是前台**时才有意义：用户在其他应用（尤其它正处在 native
 * fullscreen）里按 ⌘⇧S，冻结层与结果面板才有「要盖住别的应用全屏窗口」这个目标。
 *
 * 而用户在 8-forge-ai 自己窗口里按 ⌘⇧S 时，当前 Space 就是本应用的；此时再做一次
 * UIElement ↔ Foreground 的进程类型转换，等于把本应用所有窗口重新挂靠一遍 ——
 * 主窗口的层级就是这样被打散、被后面的软件盖住的（需求里报的现象）。转换再转回来
 * 也不会恢复原有 z 序，因为那不是「还原」，是又转换了一次。
 *
 * 因此判据由调用方传入（`DockBorrowOptions.needsFloatingOverOtherApps`），
 * 为 false 时本模块**一步都不做**：不读程序坞状态、不改进程类型，
 * `release()` / `dispose()` 也直接返回，绝不做「把一次没发生过的借用还回去」这种动作。
 *
 * ── 为什么释放用 `setActivationPolicy('regular')` 而不是 `app.dock.show()` ──
 * 两者实测都能还原（都是 2ms 生效，且都不会抢走前台）。选前者是因为 `DockShow()`
 * 内部有一处我们不需要的行为：当应用处于前台时，它会先把**系统 Dock** 激活一次
 * （`runningApplicationsWithBundleIdentifier:@"com.apple.dock"` 上
 * `activateWithOptions:NSApplicationActivateIgnoringOtherApps`）再转类型，
 * 随后又激活自己 —— 那正好是「用户刚截完图、正在别的应用里干活」的时刻，一次多余的
 * 前台切换就是一次视觉与输入上的打扰。`setActivationPolicy` 是直给的类型转换，
 * 不碰前台归属。
 *
 * ── 为什么不用 `app.dock.hide()` 做「借」的动作 ───────────────────────────
 * 它带 1 秒防抖（`browser_mac.mm:516` 开头有一段 deliberately 的规避：`DockShow` 之后
 * 1 秒内的 `DockHide` 直接 return）。实测间隔 0.3s 时确实被吞、1.2s 时才生效 ——
 * 于是「连按两次 ⌘⇧S」这种常见操作第二次就会借不到，窗口浮不到全屏之上。
 * 而真正决定这个能力的是**进程是否 UIElement**（见上表），
 * `setActivationPolicy('accessory')` 同样把进程转成 UIElement、也同样拿到了该能力
 * （实测：accessory 后建窗 → RED 浮在全屏之上），却没有防抖。
 */

/** 借用深度。>0 表示当前处于 UIElement，程序坞与菜单栏是「暂时让位」而非丢失。 */
let depth = 0
/**
 * 进入前程序坞是否可见。
 *
 * 只在**第一次借用**时记录：多屏冻结会借用多次，若每次都读一次「当前是否可见」，
 * 读到的会是「已经被自己借走之后」的状态（false），归还时就不知道该不该还了。
 */
let dockWasVisibleBefore = false
/**
 * 这一次借用**是否真的做了**进程类型转换。
 *
 * 与 `dockWasVisibleBefore` 分开记，是因为「不借」有两条完全不同的路径：程序坞本来就
 * 不可见（转换会白白换来一次闪动）、以及调用方明确说这次不需要转换（见下面
 * `needsFloatingOverOtherApps`）。两条路径下 `release()` 都必须直接返回 ——
 * 否则会把一次「从未发生过的借用」还成 Regular，那本身就是又一次进程类型转换，
 * 同样会把窗口层级打乱一次。
 */
let transformed = false

export interface DockBorrowOptions {
  /**
   * 这次链路是否真的需要「浮在别的应用全屏之上」的能力。
   *
   * 由调用方按面板的可见性策略决定（见 window.ts 的 `ScreenshotPanelPlacement`）：
   * 只有 `'over-other-apps'` —— 即「前台是别的应用、且本应用自己没有全屏窗口」——
   * 才需要这次转换。其余三条路径（本应用是前台；或本应用自己有全屏窗口）都不借：
   *
   *   - 本应用是前台：当前 Space 就是它自己的，没有需要盖住的全屏应用，转换只会白白
   *     重排窗口层级（见文件头「为什么前台时绝不转换」）；
   *   - 本应用自己有全屏窗口：在全屏 Space 存在时做进程类型转换会让窗口 Server 的全屏
   *     事务错乱（闪退 / 卡死 Space，见 freeze.ts 文件头）。这一条是本轮的第二个 bug，
   *     代价是「别的应用全屏里截图时卡片可能被压住」，但那条路径本身就先要避开崩溃。
   */
  needsFloatingOverOtherApps: boolean
}

/**
 * 借用一次：把进程转成 UIElement，让窗口具备「浮在别的应用全屏之上」的能力。
 * 必须在创建截图相关窗口**之前**调用。
 *
 * 不需要这份能力时（本应用本来就是前台）**什么都不做**：进程类型、程序坞、菜单栏
 * 与窗口层级一概保持原样。
 */
export function acquireDockForScreenshot(options: DockBorrowOptions): void {
  depth += 1
  if (depth > 1) return

  if (!options.needsFloatingOverOtherApps) {
    // 不借：`transformed` 保持 false，release 与 dispose 都会直接跳过。
    return
  }

  let visible = true
  try {
    visible = app.dock?.isVisible() ?? true
  } catch {
    // 查询失败时按「可见」处理：多还一次程序坞图标，远好于让它消失。
    visible = true
  }
  dockWasVisibleBefore = visible
  if (!visible) return

  transformed = true
  applyPolicy('accessory', 'acquire')
}

/**
 * 归还一次：把进程转回 Regular，程序坞与菜单栏立刻回来。
 *
 * 调用时机见文件头「为什么归还必须等面板窗口已经显示出来」：建议放在结果面板
 * 「已经显示之后」，而不是等面板关闭。
 */
export function releaseDockForScreenshot(): void {
  if (depth === 0) return
  depth -= 1
  if (depth > 0) return
  if (!transformed) return
  transformed = false
  if (!dockWasVisibleBefore) return
  dockWasVisibleBefore = false

  applyPolicy('regular', 'release')
}

/** 切换进程类型，失败只告警：截图与译文都不受影响，不该往上抛。 */
function applyPolicy(policy: 'regular' | 'accessory', phase: string): void {
  try {
    app.setActivationPolicy(policy)
  } catch (error) {
    console.warn(`[8-forge-ai] failed to ${phase} Dock for screenshot:`, error)
  }
}

/**
 * 进程退出前的兜底：把借用状态清零并确保程序坞归位。
 *
 * 正常情况下链路结束就已经归还过；这里兜的是「截图过程中应用被退出」这类路径 ——
 * 进程类型是写进系统里的状态，不带兜底就会把用户的程序坞与菜单栏留在缺失状态。
 */
export function disposeDockGuard(): void {
  if (!transformed && !dockWasVisibleBefore) {
    depth = 0
    return
  }
  depth = 0
  transformed = false
  if (!dockWasVisibleBefore) return
  dockWasVisibleBefore = false
  applyPolicy('regular', 'dispose')
}

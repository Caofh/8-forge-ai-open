import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'
import { getScreenshotTempDir } from '../../app/paths'

/**
 * 滚动限速器：把**真实滚动速率**在系统事件层压下来。
 *
 * ── 为什么必须离开 JS ────────────────────────────────────────────────────
 * 滚动截屏要求「相邻两帧必须有重叠」。手动滚动时速度由用户手指决定，一次触控板甩动能到
 * 4000~6000 px/s；抓帧节奏约 10 帧/秒，于是每帧滚过 400~600 像素 —— 对 300 高的选区
 * 就是 133%~200% 帧高，相邻两帧彻底不搭界，中间那段内容系统从没缓存过，任何拼接算法
 * 都补不回来。
 *
 * 唯一的办法是在**事件投递之前**削掉多余的滚动量，这只能在 `CGEventTap` 的回调里做，
 * 而回调需要 C 函数指针：
 *   - JS 没有系统事件拦截 API（Electron 只能观察自己窗口内的滚动）；
 *   - JXA（`osascript -l JavaScript`）里 `CGEventTapCreate` 会返回成功，但回调**永远收不到
 *     事件** —— C 函数指针无法从 JXA 传入。实测 JXA 版本 SEEN=0，原生版本 2400px→272px。
 * 所以它是一个几十行的 C 程序（`native/scroll-limiter.c`），由主进程在滚动截屏期间拉起、
 * 结束时杀掉。
 *
 * ── 二进制从哪来 ────────────────────────────────────────────────────────
 *   1. 打包后：`process.resourcesPath/scroll-limiter`（electron-builder 的 extraResources）
 *   2. 开发时：`electron/screenshot/native/scene-bin/scroll-limiter`（由
 *      `scripts/build-scroll-limiter.sh` 在打包前编译）
 *   3. 都没有 → 用系统 `cc` 从源码现编一份到临时目录并复用
 * 三条都失败 → **不中断截屏**，退回「不限速」并打一条警告。限速是提升成功率的措施，
 * 不是功能本身，不该因为它缺失让用户截不了图。
 */

/** 编译产物文件名。 */
const BIN_NAME = 'scroll-limiter'
/** 源码文件名。 */
const SOURCE_NAME = 'scroll-limiter.c'

/** 同一时刻只允许一个（本来也只允许一次滚动截屏）。 */
let running: ChildProcess | null = null

/**
 * 本文件所在目录。
 *
 * 主进程会被 vite 打包，所以「源码目录」与「运行目录」不是一回事 —— 这里只作为一个
 * 搜索起点，真正的定位靠 `findInAncestors` 逐级向上找。
 */
function moduleDir(): string {
  try {
    return path.dirname(fileURLToPath(import.meta.url))
  } catch {
    return __dirname
  }
}

/** 源码文件的位置。 */
function resolveSource(): string | null {
  const relative = path.join('electron', 'screenshot', 'native', SOURCE_NAME)
  const starts: string[] = [moduleDir(), process.cwd()]
  try {
    const root = app.getAppPath()
    if (root) starts.push(root)
  } catch {
    // 非 Electron 环境没有 app。
  }
  for (const start of starts) {
    const hit = findInAncestors(start, relative)
    if (hit) return hit
  }
  return null
}

/**
 * 用系统 `cc` 现编一份。
 *
 * 输出到截图临时目录而不是源码目录：打包后 app 在只读的 asar / 只读安装目录里，往那里写会失败。
 *
 * 走同步调用：限速器必须在首帧抓取**之前**就位，异步等待会让最初几帧没有保护 —— 而那
 * 正是用户最容易甩得最快的一下。
 */
function compileFromSource(): string | null {
  const source = resolveSource()
  if (!source) return null

  let target: string
  try {
    const outDir = path.join(getScreenshotTempDir(), 'bin')
    mkdirSync(outDir, { recursive: true })
    target = path.join(outDir, BIN_NAME)
  } catch {
    return null
  }

  /** 产物比源码新就复用 —— 否则改了 C 代码却跑着旧二进制，排查会很痛苦。 */
  try {
    if (existsSync(target) && statSync(target).mtimeMs >= statSync(source).mtimeMs) return target
  } catch {
    // 判定失败就直接重编。
  }

  try {
    const built = spawnSync(
      'cc',
      ['-O2', '-o', target, source, '-framework', 'ApplicationServices', '-framework', 'CoreFoundation'],
      { encoding: 'utf8', timeout: 30_000 },
    )
    if (built.status === 0 && existsSync(target)) return target
    console.warn('[8-forge-ai] scroll limiter build failed:', String(built.stderr ?? '').slice(0, 400))
  } catch (error) {
    console.warn('[8-forge-ai] scroll limiter build threw:', error)
  }
  return null
}

/**
 * 从某个目录开始逐级向上找「某个相对路径存在」的最近祖先。
 *
 * ── 为什么不能只用单一锚点 ──────────────────────────────────────────────
 * 主进程在不同场景下的入口目录完全不同：
 *   开发 + vite  → `dist-electron/main/`
 *   打包后        → `app.asar/`
 *   脚本 / 单测   → 随便哪个目录
 * `app.getAppPath()` 在打包后是对的，但在 `electron some-script.cjs` 里返回的是**脚本
 * 所在目录**（实测：`.../scripts`），照它拼出来的路径必然错。而 `import.meta.url`
 * 在打包后又指向 asar 内部。
 * 逐级向上找能同时覆盖这些情况，且不依赖任何一个锚点在所有场景下都正确。
 */
function findInAncestors(from: string, relative: string, depth = 6): string | null {
  let current = from
  for (let i = 0; i < depth; i += 1) {
    const candidate = path.join(current, relative)
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // 单个探测失败继续向上。
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

/** 解析可执行文件路径（找不到就尝试现编）。 */
function resolveBinary(): string | null {
  /**
   * 打包后：`extraResources` 把它放在 Resources 根目录（见 electron-builder.json）。
   * 这是最确定的一条，先查。
   */
  if (process.resourcesPath) {
    const packed = path.join(process.resourcesPath, BIN_NAME)
    try {
      if (existsSync(packed)) return packed
    } catch {
      // 继续走源码目录那条。
    }
  }

  /**
   * 开发时：`scripts/build-scroll-limiter.sh` 把产物放在 `native/scene-bin/`。
   * 从本文件所在目录、以及 `app.getAppPath()`、cwd 三个起点分别向上找 —— 任一命中即可。
   */
  const relative = path.join('electron', 'screenshot', 'native', 'scene-bin', BIN_NAME)
  const starts: string[] = [moduleDir(), process.cwd()]
  try {
    const root = app.getAppPath()
    if (root) starts.push(root)
  } catch {
    // 非 Electron 环境没有 app。
  }
  for (const start of starts) {
    const hit = findInAncestors(start, relative)
    if (hit) return hit
  }

  return compileFromSource()
}

/** 停止限速器（进程退出即撤销 tap，滚动立刻恢复正常速度）。 */
export function stopScrollLimiter(): void {
  const child = running
  running = null
  if (!child || child.killed) return
  try {
    child.stdin?.end()
    child.kill()
  } catch {
    // 已经退出 / 已被回收：无需处理。
  }
}

/**
 * 常驻注入进程此刻是否可用。
 *
 * 供页面决定「要不要上报 wheel 转发」：只有真能投递时才让遮罩/预览把滚轮报上来，
 * 否则每一滚都是一次无效 IPC。
 *
 * 注意这是**快照**：进程可能在截屏中途退出（被系统杀掉、或被 `stopScrollLimiter`
 * 收走）。那种情况下 `injectWheelViaLimiter` 会返回 0 并打日志，不会静默出错。
 */
export function hasResidentInjector(): boolean {
  const child = running
  return !!child && !child.killed
}

/**
 * 让限速器进程代我们投递一次滚轮。
 *
 * ── 为什么必须由它来投，而不是主进程自己 `CGEventPostToPid` ──────────────
 * CoreGraphics 有一条**事件抑制**机制：每投递一个 Quartz 事件，**投递方进程**会在随后
 * 一段时间里被系统丢掉用户真实的本地硬件事件（鼠标移动 / 键盘），默认 0.25 秒。
 * 它是**每个进程自己**的属性（`CGSetLocalEventsSuppressionInterval`），不是全局开关 ——
 * 实测从另一个进程读到的仍是 0.25，改不了别人的。
 *
 * 这解释了「滚一下就鼠标不跟手 1~2 秒」：
 *   - 旧实现每次注入都 fork 一个 `osascript`，那个进程带着默认的 0.25s 抑制；
 *   - 注入节拍是 100ms，**比抑制窗口还短**，于是窗口首尾重叠、永不结束；
 *   - 用户在这段时间里甩鼠标，移动事件被连续吞掉 —— 指针看着还在，但完全不动；
 *     停手后还要等最后几个窗口过期，就是那 1~2 秒。
 * 而在 source 上设 `kCGEventSourceStatePrivate` 也没用：抑制看的是投递进程，
 * 那个 source 属于一个只活 30ms 的子进程，进程一退设置就没了。
 *
 * 常驻进程（`scroll-limiter`）在启动时把自己的抑制间隔归零一次，之后所有注入都在同一个
 * 进程里、以 0 抑制投递 —— 用户怎么甩鼠标都不受影响。顺带还省掉每次 30ms 的 fork。
 *
 * 返回投递的像素数；没有可用的常驻进程时返回 0（**不降级成 osascript** —— 那正是冻结
 * 的来源，宁可这一次滚轮无效，也不能让用户整只手失去控制）。
 *
 * `pixels` 带符号，沿用 DOM 约定（正 = 向下）。
 */
export function injectWheelViaLimiter(pid: number, x: number, y: number, pixels: number): number {
  const child = running
  if (!child || child.killed || pixels === 0 || pid <= 0) return 0
  /**
   * 只为「写一行命令」失败而放弃：管道已关（进程正在退出）时 write 会抛，
   * 那说明本次注入确实发不出去，如实返回 0 让调用方知道。
   */
  try {
    child.stdin?.write(`W ${pid} ${x} ${y} ${pixels}\n`)
  } catch {
    return 0
  }
  return pixels
}

/**
 * 运行时改限速值与 burst。返回是否下发了命令。
 *
 * ── 为什么需要在运行时改 ────────────────────────────────────────────────
 * 限速值在 `spawn` 时按「帧高」定死，前提是「真实周期 = 抓帧间隔 + 固定的处理耗时」。
 * 但实测处理耗时随画布高度从 43ms 涨到 159ms（`canvasPreviewUrl` 的 JPEG 编码是主因），
 * 于是真实周期远超设计值 —— 相邻两帧之间滚过的距离从预算的 35% 帧高涨到 40~57%，
 * 重叠塌陷，拼接开始丢帧 / 错位。
 *
 * 主进程会每帧量一次处理耗时，必要时用这条命令把速率收紧回来（见 `applyRateTarget`）。
 *
 * 只写一行到常驻进程的 stdin，没有进程开销；失败时返回 false，调用方可以忽略
 * （限速值不生效只是慢不下来，不影响正确性）。
 */
export function setLimiterRate(ratePerSecond: number, burstPx: number): boolean {
  const child = running
  if (!child || child.killed) return false
  if (!(ratePerSecond > 0) || !(burstPx > 0)) return false
  try {
    child.stdin?.write(`R ${ratePerSecond.toFixed(2)} ${burstPx.toFixed(2)}\n`)
  } catch {
    return false
  }
  return true
}

/**
 * 启动限速器。返回是否成功；失败不影响截屏（只是不限制速度）。
 *
 * 会等它打印 `READY` 再返回：限速器是在 `CGEventTap` 建立之后才开始拦截的，早返回会让
 * 用户最初那几下滚动不受约束。
 */
export async function startScrollLimiter(ratePerSecond: number, burstPx: number): Promise<boolean> {
  if (running) return true
  const bin = resolveBinary()
  if (!bin) {
    console.warn('[8-forge-ai] scroll limiter unavailable; scrolling will not be rate-limited')
    return false
  }

  return new Promise<boolean>((resolve) => {
    let settled = false
    const done = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }

    let child: ChildProcess
    try {
      child = spawn(bin, [String(ratePerSecond), String(burstPx)], { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      console.warn('[8-forge-ai] scroll limiter spawn failed:', error)
      done(false)
      return
    }

    running = child

    /**
     * 子进程自己退出（例如没有辅助功能权限，`CGEventTapCreate` 返回 NULL 后退出码 2）时
     * 必须清掉 `running`：否则后续 start 都会以为「已经在跑」而直接返回 true，而实际上
     * 没有任何东西在限速。
     */
    child.once('exit', () => {
      if (running === child) running = null
      done(false)
    })
    child.once('error', (error) => {
      console.warn('[8-forge-ai] scroll limiter error:', error)
      if (running === child) running = null
      done(false)
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      /**
       * `LIMIT_OFF`：进程起来了、注入可用，但 event tap 建不起来（缺辅助功能权限）。
       *
       * 这时**不能**把它当成「限速器启动失败」：进程还活着，`injectWheelViaLimiter`
       * 照样能投递滚轮。返回值 false 只表示「没有在限速」，调用方据此跳到自己的令牌桶，
       * 而转发能力不受影响 —— 这正是把注入搬进这个进程之后多出来的约束。
       */
      if (text.includes('LIMIT_OFF')) {
        console.warn('[8-forge-ai] scroll limiter: event tap unavailable (accessibility permission?); injection still available')
        done(false)
        return
      }
      if (text.includes('READY')) done(true)
      else if (text.includes('TAP_FAILED')) {
        console.warn('[8-forge-ai] scroll limiter: event tap unavailable (accessibility permission?)')
        stopScrollLimiter()
        done(false)
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim()
      if (text) console.warn('[8-forge-ai] scroll limiter stderr:', text.slice(0, 300))
    })

    /**
     * 兜底超时：建立 tap 是同步的，正常情况几十毫秒内就有 READY。超过 2 秒说明它卡住了
     * （或权限弹窗在等用户），不能让截屏陪着等 —— 放行（不限速）继续。
     */
    setTimeout(() => done(false), 2000)
  })
}

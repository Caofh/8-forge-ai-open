import { clipboard, systemPreferences } from 'electron'
import { execFile } from 'node:child_process'

/**
 * 划词翻译的**取词**：把「用户此刻在别的应用里选中的那段文字」读出来。
 *
 * ── 三条可选路径（按副作用排序）──────────────────────────────────────────
 * 1. **辅助功能（AX）**：`AXUIElementCreateSystemWide()` → `AXFocusedUIElement`
 *    → `AXSelectedText`。不碰剪贴板、不改任何应用状态，拿到的就是当前选区原文。
 *    代价是需要「辅助功能」授权，而且不少应用（Electron 内嵌页面、PDF 阅读器、
 *    远程桌面）根本不暴露这个属性 —— 所以它不是唯一一条。
 *
 * 2. **模拟 ⌘C + 读剪贴板**（兜底）：让目标应用自己把选区复制进剪贴板，再读出来。
 *    它拿到的内容与用户手动按 ⌘C 完全一致，覆盖面最广（任何能复制的应用都行，
 *    浏览器 / 终端 / 微信 / PDF 都不例外）。代价是真的会改剪贴板 ——
 *    因此必须成对地备份与还原（见 `copySelectionViaClipboard`）。
 *
 *    ⚠️ 实测（macOS 15.6）：这条路同样归「辅助功能」管 —— 未授权时 osascript 报
 *    `1002 / 不允许发送按键`。两条路权限一致，因此顺序按「副作用小的先」排：
 *    AX 先试，它读不到才去动剪贴板。
 *
 * 3. 都不行 → 明确告诉用户「没读到」，面板里给出下一步（授权 / 先选中）。
 *
 * ── 为什么不用 Electron 的 `systemPreferences.isTrustedAccessibilityClient(true)` ──
 * 传 `true` 会立刻弹系统的「辅助功能」授权对话框。这里只在**首次按 ⌥F 且两条路都失败**
 * 时才调用它（见 service.ts 的引导逻辑）：用户还没用到这个功能就被弹权限框，
 * 是最招人烦的一类打扰。
 *
 * ── ⚠️ 兜底路径必须先等修饰键松开（这是本功能最容易踩的坑）────────────────
 * 快捷键回调是在**按下** ⌥F 的那一刻触发的 —— 此时物理 Option 键仍处于按下状态。
 * 若立刻模拟 ⌘C，系统会把这次合成按键与**当前仍按着的 Option** 合并，目标应用收到的
 * 是 ⌥⌘C：浏览器当成「打开控制台」、终端/编辑器当成别的命令，**没有任何应用会执行复制**。
 * 结果是：osascript 退出码 0（表面上「成功」），剪贴板却是空的，面板于是显示
 * 「没有读到选中的文字」——而用户明明选中了。实测复现（同一个 TextEdit 选区）：
 *
 *   Option 未按下 → 剪贴板 = 选区文字     ✅
 *   Option 按住   → 剪贴板 = 空           ❌
 *   Option 按住、脚本内等松开后再复制 → 剪贴板 = 选区文字  ✅
 *
 * 因此 `copySelectionViaClipboard()` 在送出 ⌘C 之前会先用 `CGEventSourceKeyState` 轮询键盘状态，
 * 等所有修饰键（⌘⇧⌥⌃ 左右各一）都松开，再额外等一小段稳定期。这段等待必须在
 * **同一个 osascript 进程内**完成，否则又要多付一次进程启动（60~90ms）。
 */

/** 模拟 ⌘C 的超时（含 osascript 启动 + 目标应用响应）。 */
const CLIPBOARD_COPY_TIMEOUT_MS = 2500
/** 轮询剪贴板的时间片与总预算（目标应用写剪贴板是异步的）。 */
const CLIPBOARD_POLL_INTERVAL_MS = 30
const CLIPBOARD_POLL_BUDGET_MS = 600
/**
 * AX 读取的超时。
 *
 * 这个调用本身是毫秒级的（一次跨进程属性读取），给 1.5s 纯粹是防「目标应用卡死」：
 * 无响应的应用会让 `AXUIElementCopyAttributeValue` 一直阻塞，而快捷键回调不能被它拖住
 * —— 用户按 ⌥F 的预期是「面板立刻出来」。
 */
const AX_READ_TIMEOUT_MS = 1500

/**
 * 读取失败的四种原因。
 *
 * 分开而不是统一报「失败」，是因为界面上该说的话完全不同：
 *   - `no-permission`：要引导去开「辅助功能」（用户能做点什么）；
 *   - `no-selection`：让用户先选中文字再按快捷键（用户操作问题）；
 *   - `key-held`：⌥ 一直没松开，导致根本没法安全地模拟复制（用户松手即可）；
 *   - `failed`：真正的异常，只说「没读到，请重试」。
 */
export type SelectionReadFailure = 'no-selection' | 'no-permission' | 'key-held' | 'failed'

export interface SelectionReadResult {
  /** 读到的选中文字（原样，不 trim —— 多行选区的缩进要保留给模型）。 */
  text: string
  /** 没有失败时不带该字段。 */
  failure?: SelectionReadFailure
}

/**
 * 辅助功能（AX）那一次读取的结果。
 *
 * ── 为什么不能只返回 `string | null` ────────────────────────────────────
 * 旧写法把「没选中」「没授权」「读不到属性」全都折成 `null`，于是调用方只能靠
 * `isTrustedAccessibilityClient()` 猜原因。那个查询有**假阴性**（授权刚改、进程签名与
 * 系统记录不一致时都可能读成 false），一旦猜错，用户看到的就是
 * 「请先选中文字」——而他明明选中了，真正该做的是去授权。分三态之后，
 * 「这次到底是没人给权限，还是这个应用压根不暴露选区」由**系统返回码**回答，
 * 界面上的下一步引导才不会指错方向。
 */
export type AxReadOutcome =
  /** 读到了选中文本（能读到就说明权限是通的）。 */
  | { kind: 'text'; text: string }
  /** AX 可用，但焦点元素没有选中文本（或该应用不暴露 AXSelectedText）。 */
  | { kind: 'no-selection'; trusted?: boolean }
  /** 系统拒绝：本应用没有「辅助功能」权限（kAXErrorAPIDisabled）。 */
  | { kind: 'no-permission' }
  /**
   * 这条路走不通（超时 / 无焦点元素 / 脚本异常），交给 ⌘C 兜底。
   *
   * `trusted` 是脚本内 `AXIsProcessTrusted()` 的读数，用来给「没授权」补一个判据：
   * 实测（macOS 15.6）**未授权时 AX 不一定返回 -25211**，本机读到的是
   * `kAXErrorCannotComplete`（-25204）—— 只看错误码会把「没授权」误当成「目标应用卡了」。
   * `undefined` 表示连这个读数都没拿到（脚本超时等）。
   */
  | { kind: 'unavailable'; trusted?: boolean }

/**
 * `kAXErrorAPIDisabled`（-25211）：调用方未被信任，AX API 整体不可用。
 *
 * 只认这一个错误码，不把 `kAXErrorCannotComplete`（-25204）之类的也当成权限问题 ——
 * 后者在「目标应用卡住 / 正在切前台」时同样会出现，把它误判成缺权限会让用户
 * 白白去系统设置里翻一遍。
 */
const AX_ERROR_API_DISABLED = -25211

/** 等一会儿（目标应用写剪贴板是异步的）。 */
function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 剪贴板的备份形态。
 *
 * ── 为什么不能只备份 `readText()` ───────────────────────────────────────
 * 兜底路径会先把剪贴板清空、再模拟 ⌘C。若只备份纯文本，用户原本复制的是一段带格式的
 * 富文本（网页段落、Word 片段、带链接的文字），按一次 ⌥F 之后粘贴出来就只剩光秃秃的
 * 一行字 —— 这是看得见的损失。因此把 html / rtf / 图片一并备份，还原时按原形态写回。
 *
 * 仍然还原不了的只有一类：Finder 复制的**文件引用**（`NSFilenamesPboardType`），
 * Electron 的 clipboard 不暴露这个类型。这个窗口很窄（用户恰好在按 ⌥F 前复制了文件），
 * 只能把这条限制记在这里。
 */
interface ClipboardBackup {
  text: string
  html: string
  rtf: string
  image: Electron.NativeImage
  hasImage: boolean
}

/**
 * 把当前剪贴板整体备份下来（见 `ClipboardBackup` 的说明）。
 *
 * 逐项 `read*()` 而不是 `readBuffer()`：这里的还原目标就是这几类**渲染层与目标应用都能
 * 直接粘贴**的标准类型，直接搬原始 pboard 数据虽然更完整，但 Electron 没有对外的
 * 「按类型名读写」接口，绕路反而更脆。
 */
function readClipboardBackup(): ClipboardBackup {
  const image = clipboard.readImage()
  return {
    text: clipboard.readText(),
    html: clipboard.readHTML(),
    rtf: clipboard.readRTF(),
    image,
    hasImage: !image.isEmpty(),
  }
}

/**
 * 模拟 ⌘C 之前最多等多久「修饰键松开」。
 *
 * ── 取值的依据 ──────────────────────────────────────────────────────────
 * 真实用户按 ⌥F 时，Option 通常是轻点即放：实测人手按键的持续时间为 60~150ms。
 * 给 1200ms 是为了容纳「按住不放」的少数情况（有人习惯按住修饰键再选键），
 * 同时避免在键盘卡住时把面板拖到一秒以上 —— 用户按快捷键的第一预期是「立刻有反应」。
 *
 * 等满这个上限仍然按着时**不发键**，而是返回 `key-held` 让用户松开再试
 *（原因见 `SIMULATE_COPY_SCRIPT` 的说明）。
 */
const MODIFIER_RELEASE_TIMEOUT_MS = 1200
/**
 * 模拟复制的脚本总超时。
 *
 * 要比 `MODIFIER_RELEASE_TIMEOUT_MS` 明显大：脚本内部时间 = 等修饰键（≤1.2s）
 * + System Events 响应 + osascript 启动（实测 60~90ms）。若两者接近，
 * 等待本身就会把 Node 侧的 timeout 顶爆，看起来像「复制失败」。
 */
const CLIPBOARD_COPY_SCRIPT_TIMEOUT_MS = MODIFIER_RELEASE_TIMEOUT_MS + CLIPBOARD_COPY_TIMEOUT_MS

/**
 * 模拟复制脚本里「等修饰键松开」的最小等待。
 *
 * ── 为什么除了「读到修饰键按下就等」之外还要一个固定下限 ──────────────────
 * 读键盘状态（`CGEventSourceKeyState`）依赖输入监听能力。本机实测在 8-forge-ai 的
 * 子进程里可以读到（按住 Option 时返回 `held: [58]`），但这是一条**依赖系统状态**的
 * 能力，不能假设它在每台机器、每次系统升级后都一定成立。若它读不到，等待循环会在
 * 第一轮就判定「没有修饰键按下」而直接发 ⌘C —— 又回到 ⌥⌘C 那个坑。
 *
 * 因此这里再给一个固定下限：人手从「按下 F」到「松开 Option」通常是 30~120ms
 * （实测轻点即放约 60ms），等 60ms 能覆盖绝大多数情况；它不是替代上面的精确等待，
 * 而是那条路走不通时的兜底。两者取「较大者」，正常路径上多出的这 60ms 无感
 *（面板本身开窗就要 100~300ms）。
 */
const MODIFIER_MIN_WAIT_MS = 60
/** 等待循环的步长；与最小等待、上限配合决定最长耗时。 */
const MODIFIER_POLL_STEP_MS = 10
/**
 * 读到「修饰键已松开」之后再等的稳定期。
 *
 * ── 为什么光「读到松开」还不够 ──────────────────────────────────────────
 * `CGEventSourceKeyState` 读的是**按键状态标志位**，而释放按键的事件（key-up）还要
 * 经由窗口服务器派发出去。紧贴释放事件注入 ⌘C 时，系统仍可能把刚松开的 ⌥ 合并进这次
 * 合成按键 —— 表现是「偶尔一次没读到」，属于最难排查的间歇性失败。
 * 让状态标志与事件队列对齐只需几十毫秒，代价可以忽略。
 */
const MODIFIER_SETTLE_MS = 40

/**
 * 模拟复制（⌘C）的脚本：先等修饰键全部松开，再发键。
 *
 * `CGEventSourceKeyState` 读的是**当前真实键盘状态**（含用户物理按住的修饰键），
 * 正是这里需要的：它不等价于「有没有事件正在派发」，而是「此刻这个键是不是按下」。
 * 用 `kCGEventSourceStateCombinedSessionState` 而不是 HID 状态，是为了与系统自己的
 * 判据一致（合成事件与物理事件在 combined 里统一可见，实测能读到 System Events 注入的
 * `key down option`）。
 *
 * 键码是固定值（与键盘布局无关）：55/54 = ⌘ 左右，56/60 = ⇧ 左右，
 * 58/61 = ⌥ 左右，59/62 = ⌃ 左右。
 *
 * ── 等到上限还按着时，为什么不「照样发一次 ⌘C」──────────────────────────
 * 早先的想法是「发了最多是一次多余按键」。实测这是错的：超时后发出去的组合键是
 * **⌥⌘C**，而它在不同应用里都能做成一件事 —— Finder 里是「拷贝路径」、Chrome 里
 * 是打开控制台、Xcode 里是别的命令。于是剪贴板会被写入**文件路径**这类与选区
 * 毫无关系的内容，面板里就出现一段莫名其妙的文字（比「没读到」糟得多）。
 * 因此这里宁可明确返回 `key-held`，让界面告诉用户「松开 ⌥ 再试一次」。
 */
const SIMULATE_COPY_SCRIPT = [
  'ObjC.import("Cocoa");',
  'ObjC.import("CoreGraphics");',
  '// 用 NSThread.sleepForTimeInterval 而不是忙等：忙等在反复空转循环里会把一个核占满，',
  '// 而这里最坏要等 1.2s。它是 Foundation 的类方法，比 StandardAdditions 的 delay() 更',
  '// 不依赖额外加载（实测 100ms → 106ms）。',
  'var sleep = function (seconds) { $.NSThread.sleepForTimeInterval(seconds); };',
  'var MODIFIERS = [55, 54, 56, 60, 58, 61, 59, 62];',
  `var limit = ${MODIFIER_RELEASE_TIMEOUT_MS};`,
  `var minWait = ${MODIFIER_MIN_WAIT_MS};`,
  `var step = ${MODIFIER_POLL_STEP_MS};`,
  `var settle = ${MODIFIER_SETTLE_MS};`,
  'var waited = 0;',
  'var heldWhenDone = [];',
  'while (waited < limit) {',
  '  heldWhenDone = [];',
  '  for (var i = 0; i < MODIFIERS.length; i++) {',
  '    if ($.CGEventSourceKeyState($.kCGEventSourceStateCombinedSessionState, MODIFIERS[i])) {',
  '      heldWhenDone.push(MODIFIERS[i]);',
  '    }',
  '  }',
  '  // 两个条件都满足才发键：已经过了最小等待，且读不到任何按下的修饰键。',
  '  if (heldWhenDone.length === 0 && waited >= minWait) break;',
  '  sleep(step / 1000);',
  '  waited += step;',
  '}',
  'var out = { ok: false, waited: waited, held: heldWhenDone, error: "" };',
  'if (heldWhenDone.length > 0) {',
  '  // 等满上限还在按：绝不发键（会变成 ⌥⌘C，见函数的说明）。',
  '  out.kind = "key-held";',
  '} else {',
  '  // 状态标志已归零，但释放事件可能还在派发队列里（见 MODIFIER_SETTLE_MS）。',
  '  sleep(settle / 1000);',
  '  try {',
  '    Application("System Events").keystroke("c", { using: "command down" });',
  '    out.ok = true;',
  '    out.kind = "copied";',
  '  } catch (e) {',
  '    out.error = String(e);',
  '    out.kind = "error";',
  '  }',
  '}',
  'JSON.stringify(out);',
].join('\n')

/**
 * 通过模拟 ⌘C 读选中文字，读完把剪贴板还原。
 *
 * ── 为什么必须先等修饰键松开（见文件头的实测表）──────────────────────────
 * 快捷键回调发生在「按下 ⌥F」的瞬间，此时 Option 还按着。直接发 ⌘C 会被系统合并成
 * ⌥⌘C，目标应用不会执行复制 —— 于是「osascript 退出码 0，剪贴板却是空的」。
 * 这一步是把这个功能从「永远读不到」变成「正常可用」的关键。
 *
 * ── 为什么必须先清空再复制 ──────────────────────────────────────────────
 * 不清空的话，若目标应用（或系统）没有响应这次 ⌘C，`clipboard.readText()` 读到的会是
 * **用户自己剪贴板里的旧内容**，于是「按了 ⌥F，面板里出现一段与选区毫不相干的文字」——
 * 这比明确报「没读到」糟得多。
 *
 * ── 为什么用 osascript 而不是 Electron 的 `webContents.sendInputEvent` ──
 * 后者只能把按键送进**本应用自己的** webContents，而这里的目标是当前前台的那个应用。
 * 系统级按键注入只有 AppleScript（System Events）/ CGEvent 两条路，前者是系统自带。
 *
 * ── 为什么不直接用 CGEvent 发 ⌘C（显式带 Command 标志）──────────────────
 * 实测过：即使手动 `CGEventSetFlags(..., kCGEventFlagMaskCommand)`，只要物理 Option
 * 还按着，系统仍会把 ⌥ 合并进这次按键，目标应用照样不复制 —— 所以「等松开」这一步
 * 是绕不过去的，换成 CGEvent 只是换一种同样会失败的发键方式。
 */
async function copySelectionViaClipboard(): Promise<
  { text: string } | { failure: 'no-permission' | 'no-selection' | 'key-held' }
> {
  const backup = readClipboardBackup()

  clipboard.clear()
  const outcome = await new Promise<
    | { ok: true; waited: number }
    | { ok: false; denied: boolean; keyHeld: boolean }
  >((resolve) => {
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', SIMULATE_COPY_SCRIPT],
      { timeout: CLIPBOARD_COPY_SCRIPT_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error) {
          /**
           * 缺「辅助功能」授权时这里是 `1002 / 不允许发送按键`（实测于 macOS 15.6），
           * 也可能只出现在 stderr 文本里（osascript 的退出码并不专门区分这一类）。
           * 这里单独认出来，是为了在 UI 上给出「去授权」而不是「请先选中文字」——
           * 两者对用户来说是完全不同的下一步。
           */
          const detail = `${stderr ?? ''}${error.message ?? ''}`
          const denied = /1002|not allowed to send keystrokes|不允许发送按键/i.test(detail)
          console.warn('[8-forge-ai] failed to simulate copy for selection:', detail.trim())
          resolve({ ok: false, denied, keyHeld: false })
          return
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as {
            ok?: boolean
            kind?: string
            waited?: number
            held?: number[]
            error?: string
          }
          if (parsed.ok) {
            resolve({ ok: true, waited: parsed.waited ?? 0 })
            return
          }
          /*
           * `key-held`：⌥ 一直按着，脚本为了不发 ⌥⌘C 而主动放弃了复制。
           * 这不是权限问题、也不是「没选中」，界面上要说的是「松开 ⌥ 再试」。
           */
          if (parsed.kind === 'key-held') {
            console.warn(
              `[8-forge-ai] modifier still held after ${parsed.waited ?? 0}ms, skip simulated copy:`,
              parsed.held,
            )
            resolve({ ok: false, denied: false, keyHeld: true })
            return
          }
          console.warn('[8-forge-ai] simulated copy reported failure:', parsed.error ?? '')
          resolve({ ok: false, denied: false, keyHeld: false })
        } catch {
          // 脚本被 timeout 杀掉或输出不可解析：按「发键失败」处理。
          resolve({ ok: false, denied: false, keyHeld: false })
        }
      },
    )
  })
  if (!outcome.ok) {
    restoreClipboard(backup)
    if (outcome.denied) return { failure: 'no-permission' }
    if (outcome.keyHeld) return { failure: 'key-held' }
    return { failure: 'no-selection' }
  }

  // 目标应用把内容写进剪贴板需要几毫秒到几十毫秒，这里按时间片轮询而不是死等一个定值。
  const deadline = Date.now() + CLIPBOARD_POLL_BUDGET_MS
  let text = ''
  while (Date.now() < deadline) {
    text = clipboard.readText()
    if (text) break
    await delay(CLIPBOARD_POLL_INTERVAL_MS)
  }
  restoreClipboard(backup)
  return text ? { text } : { failure: 'no-selection' }
}

/**
 * 把剪贴板还原成调用前的样子。
 *
 * ── 为什么图片优先、其次富文本、最后纯文本 ──────────────────────────────
 * 剪贴板是一个「多类型并列」的容器：一张从网页复制的图，同时带着空文本；一段网页段落
 * 则同时带 text 与 html。还原要按**最具体的那一种**写回，否则会把有格式的内容降级：
 *   - 有图 → `writeImage`（不能再额外 `writeText`，否则粘贴时优先落成文字）；
 *   - 有 html / rtf → 一起写回，保留加粗、链接、换行；
 *   - 都没有 → `writeText`（至少让纯文本原样回来）。
 */
function restoreClipboard(backup: ClipboardBackup) {
  try {
    if (backup.hasImage) {
      clipboard.writeImage(backup.image)
      return
    }
    if (backup.html || backup.rtf) {
      clipboard.write({
        text: backup.text,
        html: backup.html || undefined,
        rtf: backup.rtf || undefined,
      })
      return
    }
    clipboard.writeText(backup.text)
  } catch (error) {
    // 还原失败不影响本次取词结果，只记一条日志。
    console.warn('[8-forge-ai] failed to restore clipboard after selection read:', error)
  }
}

/**
 * 通过辅助功能（AX）读当前焦点元素的选中文本（主路径，无副作用）。
 *
 * ── 为什么用 osascript（JXA）而不是原生模块 ─────────────────────────────
 * 读 AX 需要 `ApplicationServices` 框架里的 C API。引入一个原生插件只为这几行调用，
 * 会给打包（node-gyp / 双架构 / asar）带来一整套额外负担；而 JXA 直接能 import 该框架，
 * osascript 又是系统自带。这条链路的调用频率是「用户按一次快捷键一次」，
 * 一次进程启动（实测 60~90ms）完全在可接受范围内。
 *
 * ── 脚本为什么写成「返回 JSON 字符串」 ──────────────────────────────────
 * osascript 会把最后一个表达式的值打到 stdout，而在 JXA 里直接用 `$()` 桥接出来的
 * 是 OC 对象，交给 stdout 会变成 `<AXUIElement 0x...>` 这类无用表示。这里在脚本内
 * 统一 `JSON.stringify`，主进程只负责解析。
 */
function readSelectionViaAccessibility(): Promise<AxReadOutcome> {
  /**
   * 脚本里除了「有没有读到」还要把 **AX 返回码**带出来：
   * `kAXErrorAPIDisabled`（-25211）是「本应用没被信任」的唯一可靠信号，
   * 而 `kAXErrorNoValue`（-25212）/ `kAXErrorAttributeUnsupported`（-25205）
   * 只说明「这个元素没有可选的文本」——两者对用户意味着完全不同的下一步。
   */
  const script = [
    'ObjC.import("ApplicationServices");',
    'var system = $.AXUIElementCreateSystemWide();',
    // 先读系统信任位：它是「有没有辅助功能权限」的直接答案，不依赖任何元素状态。
    'var trusted = false;',
    'try { trusted = Boolean($.AXIsProcessTrusted()); } catch (e) { trusted = false; }',
    'var result = { kind: "unavailable", error: 0, text: "", trusted: trusted };',
    'var focusedRef = Ref();',
    'var focusedErr = $.AXUIElementCopyAttributeValue(system, $("AXFocusedUIElement"), focusedRef);',
    'if (focusedErr !== 0) {',
    '  result = { kind: focusedErr === -25211 ? "no-permission" : "unavailable", error: Number(focusedErr), text: "", trusted: trusted };',
    '} else if (!focusedRef[0]) {',
    '  result = { kind: "no-selection", error: 0, text: "", trusted: trusted };',
    '} else {',
    '  var selRef = Ref();',
    '  var selErr = $.AXUIElementCopyAttributeValue(focusedRef[0], $("AXSelectedText"), selRef);',
    '  if (selErr === 0 && selRef[0]) {',
    '    var value = ObjC.unwrap(selRef[0]);',
    '    result = { kind: typeof value === "string" && value ? "text" : "no-selection", error: 0, text: typeof value === "string" ? value : "", trusted: trusted };',
    '  } else if (selErr === -25211) {',
    '    result = { kind: "no-permission", error: Number(selErr), text: "", trusted: trusted };',
    '  } else {',
    '    result = { kind: "no-selection", error: Number(selErr), text: "", trusted: trusted };',
    '  }',
    '}',
    'JSON.stringify(result);',
  ].join('\n')

  return new Promise((resolve) => {
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', script],
      { timeout: AX_READ_TIMEOUT_MS },
      (error, stdout) => {
        if (error) {
          // 超时 / 被 kill / osascript 异常：都当作「这条路走不通」。
          resolve({ kind: 'unavailable' })
          return
        }
        const body = stdout.trim()
        if (!body) {
          resolve({ kind: 'unavailable' })
          return
        }
        try {
          const parsed = JSON.parse(body) as {
            kind?: string
            error?: number
            text?: string
            trusted?: boolean
          }
          const trusted = typeof parsed.trusted === 'boolean' ? parsed.trusted : undefined
          // 脚本自己报的权限位优先：它来自系统返回码，比 `isTrustedAccessibilityClient()` 可靠。
          if (parsed.kind === 'no-permission' || parsed.error === AX_ERROR_API_DISABLED) {
            resolve({ kind: 'no-permission' })
            return
          }
          if (parsed.kind === 'text' && typeof parsed.text === 'string' && parsed.text) {
            resolve({ kind: 'text', text: parsed.text })
            return
          }
          if (parsed.kind === 'no-selection') {
            resolve({ kind: 'no-selection', trusted })
            return
          }
          resolve({ kind: 'unavailable', trusted })
        } catch {
          resolve({ kind: 'unavailable' })
        }
      },
    )
  })
}

/**
 * 是否已获得「辅助功能」授权（只查询，不弹框）。
 *
 * ── 怎么用：先查，但它不是最终判据 ──────────────────────────────────────
 * 需求要求「用之前先判断有没有权限」，所以 `triggerSelectionTranslate()` 一进来
 * 就会经由 `ensureAccessibilityPermission()` 调它。但它有**假阴性**（授权刚改、或进程签名
 * 与系统 TCC 记录不一致时都会读成 false），因此不能拿它一刀切断流程 —— 预检说「没有」时
 * 仍会让系统自己再答一次（见 `ensureAccessibilityPermission`）。
 *
 * 反过来它不会假阳性：读到 true 就一定是真授权了。
 */
export function hasAccessibilityPermission(): boolean {
  try {
    return systemPreferences.isTrustedAccessibilityClient(false)
  } catch {
    return false
  }
}

/** 「辅助功能」授权的前置判断结果（划词翻译的第一步）。 */
export type AccessibilityPermissionState = 'granted' | 'missing' | 'unknown'

/** 前置判断的完整结果：状态 + 产生这个状态的那次 AX 读取（便于复用，避免再跑一次）。 */
export interface AccessibilityPermissionCheck {
  state: AccessibilityPermissionState
  /**
   * 已执行的那次 AX 读取结果。
   *
   * 只有「主查询说 true」时才没有它 —— 那条路为了省一次进程启动，压根没读 AX。
   * 其余情况都能直接把它交给 `readSelectedText()` 复用，不重复启动 osascript。
   */
  probe?: AxReadOutcome
}

/**
 * 划词翻译的前置闸门：**先**判断有没有「辅助功能」授权，没有就别往下走。
 *
 * ── 为什么不能只 `if (!hasAccessibilityPermission()) return 'missing'` ────
 * 因为那个查询**会假阴性**：授权刚改、或进程签名与系统 TCC 记录不一致（ad-hoc 签名的包
 * 每次重建都会变 cdhash）时，它都可能读成 false —— 而用户其实刚勾过。
 * 若拿它一刀切，用户就会陷入「明明勾了、却每次都让我去授权」的死循环。
 *
 * 因此这里分两层：
 *   1. 查到 true → 直接过（这个查询不会假阳性），**不读 AX**；
 *   2. 查到 false → 让系统自己再答一次，从 AX 读取里取两条独立信号：
 *      - 能拿到焦点元素（读到文字、或读到「有焦点但没选中」）→ AX 通路是通的；
 *      - `AXIsProcessTrusted()` 返回 true → 系统明确说本进程受信任。
 *
 * ── 为什么要第三种 `unknown` ────────────────────────────────────────────
 * AX 探针有时答不出「有没有权限」（脚本超时 / 输出不可解析）。这时**不能**判成 missing
 * —— 那会让本来可用的用户被拦在门外。交给正常取词流程继续走：它会在真正遇到权限拒绝时
 * 给出 `no-permission`，一样会引导授权。
 * 所以 `missing` 只在「主查询 false **且** 系统明确否定」时才给出。
 *
 * ── 实测补充（macOS 15.6）────────────────────────────────────────────────
 * 未授权时 AX 并不一定返回 `kAXErrorAPIDisabled`（-25211）。本机读到的是
 * `kAXErrorCannotComplete`（-25204）—— 只看错误码会把「没授权」误当成「目标应用卡了」，
 * 所以必须同时读 `AXIsProcessTrusted()`，它才是「有没有权限」的直接答案。
 *
 * ── 为什么不用 ⌘C 那条路来验证 ─────────────────────────────────────────
 * 它会真的动剪贴板。前置判断必须是零副作用的，否则用户在「没授权」这个最不该被打扰的
 * 时刻，剪贴板会被清一次、再还原一次。
 */
export async function ensureAccessibilityPermission(): Promise<AccessibilityPermissionCheck> {
  if (process.platform !== 'darwin') return { state: 'missing' }
  if (hasAccessibilityPermission()) return { state: 'granted' }

  const probe = await readSelectionViaAccessibility()
  const state = decidePermission(probe)
  return { state, probe }
}

/**
 * 把一次 AX 读取结果翻译成权限状态（抽出来是因为它有一张需要逐条对照的表）。
 *
 * ── 为什么 `no-selection` 也要看 `trusted`，不能一律判 granted ────────────
 * 实测（macOS 15.6）：**未授权时 AX 并不总会返回 -25211**，本机的表现是
 * `AXFocusedUIElement` 返回 -25204、`AXSelectedText` 同样返回 -25204。若某个应用恰好
 * 让焦点元素取到了（`focusedErr === 0`）而选区读不到，结果就会是
 * `{ kind: 'no-selection', trusted: false }` —— 早先这里直接判 granted，等于把
 * 「没权限」放行到 ⌘C 兜底那条路：它会先清空剪贴板、再模拟一次注定被拒的 ⌘C
 *（实测报 1002），最后才回到 no-permission。用户虽然最终还是看到引导，
 * 但剪贴板被白动了一次，而这正是前置闸门要避免的副作用。
 *
 * 反过来不会误伤：真正已授权的用户在 `ensureAccessibilityPermission()` 的第一层
 * （主进程的 `isTrustedAccessibilityClient()`）就已经返回 granted，根本走不到这里。
 * 能走到 `decidePermission` 的前提，就是主进程那个查询说了 false。
 */
function decidePermission(probe: AxReadOutcome): AccessibilityPermissionState {
  if (probe.kind === 'text') return 'granted'
  if (probe.kind === 'no-permission') return 'missing'
  if (probe.kind === 'no-selection') {
    // 拿到焦点元素只能说明 AX 通路没被整体禁用，不能证明「有权限」—— 仍以信任位为准。
    return probe.trusted === false ? 'missing' : 'granted'
  }
  if (probe.trusted === true) return 'granted'
  if (probe.trusted === false) return 'missing'
  return 'unknown'
}

/**
 * 读取「用户此刻选中的文字」。
 *
 * 顺序：辅助功能（AX，无副作用）→ 模拟 ⌘C（兜底，会临时占用剪贴板）。
 *
 * ── 权限判断在前置闸门里，这里只管「读」 ────────────────────────────────
 * `triggerSelectionTranslate()` 会先调 `ensureAccessibilityPermission()`，那个函数
 * 已经把「`isTrustedAccessibilityClient()` 假阴性」处理掉了（查询说没有时让系统再答一次），
 * 所以这里不再重复预检。它顺带把那次 AX 读取交进来（`reuseProbe`），省掉一次 osascript 启动
 * —— 实测每次启动 60~90ms，而这条路径是用户按快捷键的必经之路。
 *
 * 真正决定「这次是没授权还是没选中」的仍然是系统返回值：
 *   - AX 返回 `kAXErrorAPIDisabled`（-25211）→ 系统在说「没授权」；
 *   - AX 返回其它错误 / 无焦点 → 不代表没权限，继续走 ⌘C 兜底；
 *   - ⌘C 报 `1002 不允许发送按键` → 这时才判定为缺权限。
 */
export async function readSelectedText(reuseProbe?: AxReadOutcome): Promise<SelectionReadResult> {
  if (process.platform !== 'darwin') {
    return { text: '', failure: 'failed' }
  }

  const viaAccessibility = reuseProbe ?? (await readSelectionViaAccessibility())
  if (viaAccessibility.kind === 'text') return { text: viaAccessibility.text }
  if (viaAccessibility.kind === 'no-permission') {
    // 系统返回码已经明确说「没授权」，⌘C 那条同样归它管（实测报 1002），不必白跑。
    return { text: '', failure: 'no-permission' }
  }

  const viaClipboard = await copySelectionViaClipboard()
  if ('text' in viaClipboard) return { text: viaClipboard.text }
  if (viaClipboard.failure === 'no-permission') return { text: '', failure: 'no-permission' }
  /*
   * ⌥ 一直按着：这条不用再往下猜「是不是没选中」—— 原因是明确的，
   * 而且用户要做的动作（松开 ⌥ 再按一次）与「先选中文字」完全不同。
   */
  if (viaClipboard.failure === 'key-held') return { text: '', failure: 'key-held' }

  /**
   * AX 明确说「有焦点元素但没有选中文本」时，⌘C 又没拿到东西 → 这就是「没选中」。
   * 反之（AX 这条路根本走不通：无焦点 / 超时），原因说不清，但仍以「先选中再试」引导
   * —— 这是用户唯一能自己试的动作，而 `failed` 那句话什么也帮不到他。
   */
  return { text: '', failure: 'no-selection' }
}

/**
 * 尽力触发系统的「辅助功能」授权对话框（只在用户第一次按 ⌥F 且确认缺权限时调用一次）。
 *
 * ── ⚠️ 它**不保证**会弹框（实测 macOS 15.6.1）────────────────────────────
 * 上层调用方把它当成「弹系统框让用户去勾选」在用，但实测这个假设不成立，必须写清楚，
 * 免得后来人以为「只要调了它，用户就会看到系统提示」：
 *
 *   1. 用一个全新 bundle id 的 Electron 包（真实安装到 ~/Applications）调用
 *      `isTrustedAccessibilityClient(true)`；
 *   2. 调用前后各截一次**全部三块屏**，逐像素对比：差异只有菜单栏时钟的 56 / 12 / 0 个像素，
 *      即完全没有新窗口出现；
 *   3. `systemPreferences.isTrustedAccessibilityClient(true)` 返回 false，
 *      `~/Library/Preferences/com.apple.universalAccessAuthWarn.plist` 也没有被创建
 *      （系统真正弹过这个提示时会写这个文件）；
 *   4. 同期的 tccd 日志里，该请求落在 `kTCCServiceAccessibility` 上，并且明确记录
 *      `Service kTCCServiceAccessibility does not allow prompting; returning Unknown`
 *      与 `AUTHREQ_RESULT: authValue=0, authReason=4`。
 *
 * 也就是说：**「辅助功能」这个 TCC 服务在当前系统上不接受程序化弹框**，系统只在应用
 * 真正调用 AX API 被拒时，由系统自己决定要不要提示。因此这个函数只能算「尽力而为」——
 * 在没有该限制的系统版本上它仍会弹框，在这里则是一个空动作。
 *
 * ── 因此界面上真正的提示落在面板上 ──────────────────────────────────────
 * 既然系统框不可依赖，「先提示打开授权」就必须由我们自己的 UI 承担：
 * `service.ts` 里缺权限时会打开面板，面板显示
 * 「划词翻译需要「辅助功能」权限。请在 系统设置 → 隐私与安全性 → 辅助功能 中勾选 …」
 * 并给出「打开权限设置」按钮直达该项（实测该 URL 能正确打开到「辅助功能」页）。
 * 这个函数只作为额外的尝试保留，返回值不参与任何判断。
 */
export function promptAccessibilityPermission(): void {
  if (process.platform !== 'darwin') return
  try {
    systemPreferences.isTrustedAccessibilityClient(true)
  } catch (error) {
    console.warn('[8-forge-ai] failed to prompt accessibility permission:', error)
  }
}

/**
 * 划词翻译的全局快捷键。
 *
 * 需求指定 `option + f`（Electron 加速键语法里 Option 写作 `Alt`）。
 * 与 ⌘⇧S 一样用「实体键 + 真实修饰键」的组合，`globalShortcut.register` 的结果可信。
 */
export const SELECTION_ACCELERATOR = 'Alt+F'

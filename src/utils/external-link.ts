/**
 * 外链统一出口。
 *
 * 文档正文（富文本 / 仅预览）与右侧助手里渲染出来的 `<a>` 一律**不走窗口内导航**：
 * 浏览器默认行为会把整个 Electron 窗口导航到外站（应用界面直接白屏且无法返回）；
 * 这里改为阻止默认行为，把链接交给主进程，由 `bridge:open-external` → `shell.openExternal`
 * 用系统默认浏览器打开。
 *
 * 判定逻辑放在 util 而非各组件内：中间编辑区有富文本、仅预览两条渲染路径，
 * 右侧助手又是一条，三处必须用同一套协议白名单与同一套「防误触」手势判定。
 */
import { bridge } from '@/bridge'

/**
 * 允许交系统浏览器打开的协议：**只认 http / https**。
 *
 * 其余协议（`mailto:`、`file:`、`javascript:` 等）返回 null，调用方据此不做拦截，
 * 保持这些链接原有的行为，避免「点了没反应」比「保持默认」更糟。
 */
export function normalizeExternalHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

/** 在系统默认浏览器中打开链接；返回是否真的发起了打开动作。 */
export function openExternalHttpUrl(value: unknown): boolean {
  const url = normalizeExternalHttpUrl(value)
  if (!url) return false
  // IPC 不可用（例如纯浏览器调试）时不要让异常冒到调用点：链接点不开也不该报错。
  void Promise.resolve(bridge.app.openExternal(url)).catch(() => {})
  return true
}

/** 判定「按下 → 抬起」是否算拖动（超过这个位移就认为用户在拖选文字）。 */
const LINK_CLICK_DRAG_THRESHOLD_PX = 4

/**
 * 链接点击拦截器。
 *
 * 直接把 `<a>` 的点击当跳转会踩到三类误触，必须逐条排除：
 *  1. **拖选**：从链接上按下、拖过多行再松开，浏览器仍会把 click 派发在链接上；
 *  2. **双击 / 三击**：这是选词、选段的手势，不该顺带打开浏览器；
 *  3. **修饰键点击**：Shift 扩选、Cmd/Ctrl 点选都属选区手势。
 *
 * 典型用法（事件委托，绑在外层容器上即可，不必逐个 anchor 绑）：
 * ```vue
 * <div ref="root" @mousedown="onLinkPointerDown" @click="onLinkClick" />
 * ```
 */
export function createExternalLinkHandlers() {
  let pressed = false
  let pressX = 0
  let pressY = 0

  function onLinkPointerDown(event: MouseEvent): void {
    if (event.button !== 0) {
      pressed = false
      return
    }
    pressed = true
    pressX = event.clientX
    pressY = event.clientY
  }

  function onLinkClick(event: MouseEvent): void {
    // 双击 / 三击：选词、选段手势，放行给浏览器。
    if (event.detail !== 1) return
    // 修饰键点击：Shift 扩选，Cmd/Ctrl/Alt 也都是选区或其它语义。
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
    // 拖选：位移超过阈值即视为拖动，不打开链接。
    if (
      pressed &&
      (Math.abs(event.clientX - pressX) > LINK_CLICK_DRAG_THRESHOLD_PX ||
        Math.abs(event.clientY - pressY) > LINK_CLICK_DRAG_THRESHOLD_PX)
    ) {
      return
    }
    pressed = false

    const target = event.target
    if (!(target instanceof Element)) return
    const anchor = target.closest('a')
    if (!anchor) return

    const href = anchor.getAttribute('href')
    if (!normalizeExternalHttpUrl(href)) return

    // 必须拦：否则整个 Electron 窗口会被导航到外站。
    event.preventDefault()
    event.stopPropagation()
    openExternalHttpUrl(href)
  }

  return { onLinkPointerDown, onLinkClick }
}

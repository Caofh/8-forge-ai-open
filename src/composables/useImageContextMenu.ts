import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'

export interface ImageContextMenuState {
  visible: boolean
  src: string
  /** 能否「放大图片」。由调用方给出（见 `UseImageContextMenuOptions.canPreview`）。 */
  canPreview: boolean
  left: number
  top: number
}

/** 菜单尺寸估算（与 Ai-agent 的 clampContextMenuPosition 常量一致）。 */
const MENU_WIDTH = 136
/**
 * 两项菜单的高度估算。
 *
 * 用「一项 = 44」这把尺子换算：单项实测 ≈ 按钮 30 + 容器内边距 11 + 边框 2，
 * 两项即 ≈ 74。估算偏小才会让菜单越过视口下沿，宁可略大。
 */
const MENU_HEIGHT = 74
const VIEWPORT_MARGIN = 8

export interface UseImageContextMenuOptions {
  /**
   * 作用域选择器：命中的图片才弹本模块的菜单（不命中就放行浏览器原生菜单）。
   *
   * 必须限定范围：AgentPanel 的右键监听同样挂在 `document` 上且**不做任何范围判定**，
   * 不限定的话 App 头部那枚 `<img class="brand-mark">` 也会弹出菜单，两边还会同时弹。
   */
  scopeSelector?: string
  /** 额外的放行选择器（命中即算在作用域内），用于 Teleport 到 body 的浮层。 */
  extraScopeSelector?: string
  /**
   * 该图片能否放大：为 false 时菜单里不出现「放大图片」。
   *
   * 拿到的是**事件命中的那个 img 元素**（不只是 src），因为「能不能放大」还取决于它
   * 此刻在不在放大弹层里 —— 见 DocumentPanel 传入的实现。
   */
  canPreview?: (src: string, img: HTMLImageElement) => boolean
}

/**
 * 图片右键菜单的状态与监听。
 *
 * 监听挂在 document 上，但**只对本模块的图片生效**：不限定范围的话，App 头部那枚
 * `<img class="brand-mark">`（以及其它模块的图片）也会弹出「复制图片」。
 * 放大预览弹层是 Teleport 到 body 的，不在作用域容器内，因此单独放行
 * `.image-preview-overlay`（弹层里的图片仍可右键复制）。
 *
 * ## 为什么监听留在 document 上、不去给每张图挂 contextmenu
 *
 * 图片来自六个入口（富文本节点视图、仅预览的 HTML、助手消息、附件缩略图、
 * 放大弹层、图片工具条），逐个挂监听既有漏点也难以维护。
 * 在 document 上监听 + `closest('img')` 是既有做法，这里只加强范围判定。
 */
export function useImageContextMenu(options: UseImageContextMenuOptions = {}): {
  menu: Ref<ImageContextMenuState>
  hide: () => void
} {
  const scopeSelector = options.scopeSelector ?? '.doc-shell'
  const extraScopeSelector = options.extraScopeSelector ?? '.image-preview-overlay'
  const menu = ref<ImageContextMenuState>({
    visible: false,
    src: '',
    canPreview: false,
    left: 0,
    top: 0,
  })

  function hide() {
    menu.value.visible = false
  }

  function clampPosition(left: number, top: number) {
    const viewportWidth = typeof window === 'undefined' ? 1200 : window.innerWidth
    const viewportHeight = typeof window === 'undefined' ? 800 : window.innerHeight
    return {
      left: Math.min(Math.max(left, VIEWPORT_MARGIN), viewportWidth - MENU_WIDTH - VIEWPORT_MARGIN),
      top: Math.min(Math.max(top, VIEWPORT_MARGIN), viewportHeight - MENU_HEIGHT - VIEWPORT_MARGIN),
    }
  }

  function inScope(img: HTMLImageElement) {
    return Boolean(img.closest(scopeSelector) || img.closest(extraScopeSelector))
  }

  function onContextMenu(event: MouseEvent) {
    const target = event.target as HTMLElement | null
    const img = target?.closest('img') as HTMLImageElement | null
    if (!img || !img.src || !inScope(img)) return
    // 富文本（TipTap）正文里的图片同样是 DOM <img>，一并拦下，避免弹系统菜单。
    event.preventDefault()
    event.stopPropagation()
    const position = clampPosition(event.clientX, event.clientY)
    menu.value = {
      visible: true,
      src: img.currentSrc || img.src,
      canPreview: options.canPreview ? options.canPreview(img.currentSrc || img.src, img) : true,
      left: position.left,
      top: position.top,
    }
  }

  function onDocumentClick(event: MouseEvent) {
    if (!menu.value.visible) return
    const target = event.target
    if (target instanceof Element && target.closest('.image-context-menu')) return
    hide()
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') hide()
  }

  onMounted(() => {
    document.addEventListener('contextmenu', onContextMenu)
    document.addEventListener('click', onDocumentClick)
    document.addEventListener('keydown', onKeydown)
  })

  onBeforeUnmount(() => {
    document.removeEventListener('contextmenu', onContextMenu)
    document.removeEventListener('click', onDocumentClick)
    document.removeEventListener('keydown', onKeydown)
  })

  return { menu, hide }
}

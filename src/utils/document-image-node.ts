/**
 * 「文档」正文配图的富文本节点（TipTap / ProseMirror）。
 *
 * 在 `@tiptap/extension-image` 之上补三件事，**其余一律继承上游**（不复制它的
 * `parseHTML` / `setImage` 命令 / 输入规则，避免与上游漂移）：
 *
 *  1. **两个可编辑属性**：`width`（px）、`align`（left / center / right）。
 *     `width` 上游本来就有（默认 null，只是没有 UI 能改它）；`align` 是本项目新增的。
 *  2. **Markdown 往返**：`{width=320 align=center}` 这套扩展语法由
 *     `document-image-markdown.ts` 统一解析 / 生成，两个方向都走它 ——
 *     语法只有一个真源，见该文件头。
 *  3. **节点视图（NodeView）**：选中后出现四角 + 左右共 6 个拖拽手柄改宽度，
 *     并按 `align` 把图片在正文栏里左 / 中 / 右摆放。
 *
 * ## 为什么宽度只存一个数、不存 height
 *
 * 见 `document-image-markdown.ts` 的「为什么没有 height」：高度是比例的函数，
 * 存下来就会在栏宽变化时把图片拉变形。这里所有手柄因此**只改宽度**，高度交给
 * 浏览器按原图比例算（`height` 属性始终为 null，且不写进 DOM 的 style）。
 *
 * ## 为什么宽度落在 `style` 上、而不是 `width` 属性
 *
 * `width="320"` 这种 HTML 属性在 `max-width: 100%` 之下不参与「按容器收缩」的计算，
 * 而内联 `style="width:320px"` 会与样式表的 `max-width: 100%` 正常叠加：
 * 栏宽够时就是 320px，栏被拖窄时自动压回容器宽度 —— 与「仅预览」那条 HTML
 * 渲染链路（`buildDocumentImageHtml` 同样写内联 style）取值完全一致，
 * 于是切模式时图片宽度不会跳。
 *
 * ## 手柄为什么在手柄自己身上监听指针事件
 *
 * 拖拽期间指针经常移出图片范围（用户习惯甩到图片外面），把 `pointermove` 挂在
 * 手柄上并 `setPointerCapture` 之后，事件仍会回到手柄 —— 不需要在 document 上
 * 挂一堆监听再在结束时逐一摘掉（少一处「卸载时漏摘监听」的漏点）。
 *
 * 另外必须**同时** `preventDefault` + `stopPropagation` 掉 `mousedown`：
 * ProseMirror 的鼠标处理挂在自己的 DOM 上，`pointerdown` 的 stopPropagation
 * 拦不住随后由浏览器兼容性派发的 `mousedown`（两者是独立事件），
 * 不拦就会在拖手柄的同时被 PM 当成「按下图片」而启动节点拖拽。
 */
import type { NodeViewRendererProps } from '@tiptap/core'
import { Image } from '@tiptap/extension-image'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { NodeSelection } from '@tiptap/pm/state'
import {
  buildDocumentImageMarkdown,
  matchDocumentImageToken,
  startDocumentImageToken,
  type DocumentImageAlign,
  type DocumentImageSyntaxAttrs,
} from './document-image-markdown'

/** 手柄方向：四角 + 左右两边。图片高度由比例决定，因此不提供上下两个边手柄。 */
export const HANDLE_DIRECTIONS = [
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
  'left',
  'right',
] as const

type HandleDirection = (typeof HANDLE_DIRECTIONS)[number]

/**
 * 图片的最小宽度（px）。
 *
 * 选 48 而不是更小：手柄是 10px 见方的命中区，图片再窄几个手柄就会挤在一起
 * 分不清谁是谁，用户也难把它拖回来。手柄的尺寸见样式表 `.doc-image-handle`。
 */
export const MIN_IMAGE_WIDTH = 48

function clampImageWidth(value: number): number {
  return Math.max(MIN_IMAGE_WIDTH, Math.round(value))
}

function normalizeAlign(value: unknown): DocumentImageAlign | null {
  return value === 'left' || value === 'center' || value === 'right' ? value : null
}

/** 从节点属性里取宽度（非法值统一按「未设置」处理）。 */
function widthFromAttrs(attrs: Record<string, unknown> | undefined): number | null {
  const raw = Number(attrs?.width)
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null
}

/**
 * 创建图片节点视图。
 *
 * 返回的 DOM 结构（`contenteditable="false"` 由 ProseMirror 自己补上，
 * 因为这是一个没有 contentDOM 的叶子节点）：
 *
 * ```html
 * <div class="doc-image-node" data-align="center">
 *   <div class="doc-image-frame">
 *     <img class="doc-image-node-img" src="…" style="width:320px">
 *     <span class="doc-image-handle" data-dir="top-left"></span>
 *     …（共 6 个）
 *   </div>
 * </div>
 * ```
 *
 * ## 为什么中间要夹一层 `doc-image-frame`
 *
 * 外层 `.doc-image-node` 是**整栏宽**的（它是 ProseMirror 的块级子节点，宽度由
 * `max-width: var(--doc-column)` 的上限决定；`display: flex` 只负责按 `align` 摆位置）。
 * 手柄与选中描边若挂在这一层上，就永远按「整栏」的四角定位：图片收窄到 360px 时
 * 右侧手柄仍停在 645px 处、描边横跨整栏 —— 这正是用户看到的「外边框不跟图片宽度走」
 * （实测：节点盒 645×252、图片 360×240，右中手柄在图片右缘外 280px）。
 *
 * `frame` 是外层 flex 容器里的**唯一 flex item**，宽度按 shrink-to-fit 收缩，
 * 于是它恒等于图片盒子（`max-width: 100%` 仍在栏窄时把图片与它一起压回）。
 * 手柄与描边落到它身上之后就天然跟着图片走，**不需要任何 JS 同步**：拖动过程中
 * 只改 `img.style.width`，frame 随之收放，手柄与描边自动跟随。
 */
function createDocumentImageNodeView({ node, getPos, editor }: NodeViewRendererProps) {
  const wrapper = document.createElement('div')
  wrapper.className = 'doc-image-node'

  const frame = document.createElement('div')
  frame.className = 'doc-image-frame'
  wrapper.appendChild(frame)

  const img = document.createElement('img')
  img.className = 'doc-image-node-img'
  img.draggable = false
  img.setAttribute('draggable', 'false')
  frame.appendChild(img)

  const handles = new Map<HandleDirection, HTMLElement>()
  for (const direction of HANDLE_DIRECTIONS) {
    const handle = document.createElement('span')
    handle.className = `doc-image-handle doc-image-handle-${direction}`
    handle.dataset.dir = direction
    handle.title = ''
    frame.appendChild(handle)
    handles.set(direction, handle)
  }

  /**
   * 节点视图持有的**最新**节点。
   *
   * 不能就地改传进来的 `node`：它是 ProseMirror 的 Node 实例，`attrs` 被改掉会让
   * 编辑器里其它持有同一实例的地方（选区、撤销栈）读到自相矛盾的状态。
   * 这里只在**本视图内部**换引用，外部一切照旧。
   */
  let currentNode: ProseMirrorNode = node

  /** 当前节点是否被选中（选中才显示手柄与描边）。 */
  let selected = false

  /**
   * 拖拽状态。
   *
   * `startWidth` 取**实际渲染宽度**而不是节点属性：图片可能因 `max-width: 100%`
   * 被容器压窄，此时节点里的 `width`（例如 900）与实际显示（例如 600）不一致，
   * 用属性当基准会让第一次轻微的拖动直接跳回 900。
   */
  let drag: {
    direction: HandleDirection
    pointerId: number
    handle: HTMLElement
    startX: number
    startY: number
    startWidth: number
    currentWidth: number
  } | null = null

  function canResize(): boolean {
    return editor.isEditable && !editor.isDestroyed
  }

  /** 把节点属性刷到 DOM 上（创建时与每次 update 都走这里，只有一处写入点）。 */
  function applyNode(next: { attrs: Record<string, unknown> }): void {
    const attrs = next.attrs
    const src = typeof attrs.src === 'string' ? attrs.src : ''
    if (img.getAttribute('src') !== src) img.setAttribute('src', src)
    const alt = typeof attrs.alt === 'string' ? attrs.alt : ''
    img.alt = alt
    const title = typeof attrs.title === 'string' ? attrs.title : ''
    if (title) img.title = title
    else img.removeAttribute('title')

    const width = widthFromAttrs(attrs)
    // 未设宽度 = 按原图尺寸显示（`max-width: 100%` 仍会在栏窄时压回），
    // 因此要**清掉**上一次留下的内联宽度 —— 只写不清，删掉宽度后图片仍是旧尺寸。
    if (width) img.style.width = `${width}px`
    else img.style.removeProperty('width')

    const align = normalizeAlign(attrs.align)
    if (align) wrapper.dataset.align = align
    else delete wrapper.dataset.align
  }

  function refreshSelectedState(): void {
    wrapper.classList.toggle('is-selected', selected && canResize())
    // 只读（预览 / AI 生成中）时手柄不可用，`pointer-events: none` 一并由这个类控制。
    wrapper.classList.toggle('is-resizable', canResize())
    for (const handle of handles.values()) handle.hidden = !(selected && canResize())
  }

  /**
   * 拖拽开始时把选区钉到这张图片上。
   *
   * 手柄按下时 ProseMirror 收不到 `mousedown`（被我们拦掉了），选区可能还停在
   * 别处 —— 不补这一步，用户拖完手柄松手时工具条不会出现（图是改了，但看不出选中）；
   * 而且 `updateAttributes` 这类按选区工作的命令也会作用到错误的位置。
   */
  function selectSelf(): void {
    const pos = typeof getPos === 'function' ? getPos() : undefined
    if (typeof pos !== 'number') return
    const { state, view } = editor
    if (state.selection instanceof NodeSelection && state.selection.from === pos) return
    try {
      view.dispatch(state.tr.setSelection(NodeSelection.create(state.doc, pos)))
    } catch {
      /* 位置已失效（节点刚被删）——拖动本身也会随即放弃 */
    }
  }

  function handlePointerDown(event: PointerEvent, direction: HandleDirection): void {
    if (event.button !== 0 || !canResize()) return
    event.preventDefault()
    event.stopPropagation()
    const handle = handles.get(direction)
    if (!handle) return
    selectSelf()
    drag = {
      direction,
      pointerId: event.pointerId,
      handle,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: img.getBoundingClientRect().width || widthFromAttrs(currentNode.attrs) || 0,
      currentWidth: 0,
    }
    drag.currentWidth = drag.startWidth
    wrapper.classList.add('is-resizing')
    // 指针捕获：拖到图片外面（甚至窗口边）也照样收到 move / up。
    handle.setPointerCapture?.(event.pointerId)
  }

  /**
   * 把指针位移换算成新的宽度。
   *
   * 横向位移为主：左右两边手柄只看 `dx`；四角取**两个方向位移的平均投影** ——
   * 只用 `dx` 的话，用户斜着往下拖而横向恰好没动时图片纹丝不动，看起来像「拖不动」；
   * 取平均则两个方向都在起作用，手感与「四角」这个形状的直觉一致。
   * 左上 / 左下手柄的横向位移取负（往左拖是变大）。
   */
  function widthForPointer(dx: number, dy: number): number {
    if (!drag) return 0
    const { direction, startWidth } = drag
    const sx = direction.includes('left') ? -1 : direction.includes('right') ? 1 : 0
    const sy = direction.includes('top') ? -1 : direction.includes('bottom') ? 1 : 0
    const weight = (sx ? 1 : 0) + (sy ? 1 : 0)
    const projected = sx * dx + sy * dy
    return clampImageWidth(startWidth + (weight ? projected / weight : 0))
  }

  function handlePointerMove(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId) return
    const width = widthForPointer(event.clientX - drag.startX, event.clientY - drag.startY)
    if (width === drag.currentWidth) return
    drag.currentWidth = width
    // 拖拽途中只改**视图**，不派发事务：每一帧都写文档会让撤销栈里塞满几十步
    // （用户按一次撤销只退回一个像素），真正的提交在松手时做一次（见 pointerup）。
    img.style.width = `${width}px`
  }

  function finishDrag(commit: boolean): void {
    const active = drag
    if (!active) return
    drag = null
    wrapper.classList.remove('is-resizing')
    active.handle.releasePointerCapture?.(active.pointerId)
    if (!commit || !canResize()) {
      // 取消（ESC / 节点已失效）：回到节点属性所描述的样子。
      applyNode(currentNode)
      return
    }
    const width = active.currentWidth
    const pos = typeof getPos === 'function' ? getPos() : undefined
    if (typeof pos !== 'number') {
      applyNode(currentNode)
      return
    }
    const { state, view } = editor
    const nodeAtPos = state.doc.nodeAt(pos)
    if (!nodeAtPos || nodeAtPos.type.name !== currentNode.type.name) {
      applyNode(currentNode)
      return
    }
    const nextWidth = widthFromAttrs(nodeAtPos.attrs)
    if (nextWidth === width) {
      applyNode(currentNode)
      return
    }
    // 只写宽度：`height` 保持 null，比例由浏览器按原图算（见文件头说明）。
    view.dispatch(
      state.tr.setNodeMarkup(pos, undefined, { ...nodeAtPos.attrs, width, height: null }),
    )
    selectSelf()
  }

  function handlePointerUp(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId) return
    finishDrag(true)
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (!drag || event.key !== 'Escape') return
    finishDrag(false)
  }

  function handlePointerCancel(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId) return
    finishDrag(false)
  }

  function handleMouseDown(event: MouseEvent): void {
    // 见文件头：`pointerdown` 的 stopPropagation 拦不住这个随后补发的兼容事件。
    if (!canResize()) return
    event.preventDefault()
    event.stopPropagation()
  }

  for (const [direction, handle] of handles) {
    handle.addEventListener('pointerdown', (event) => handlePointerDown(event, direction))
    handle.addEventListener('pointermove', handlePointerMove)
    handle.addEventListener('pointerup', handlePointerUp)
    handle.addEventListener('pointercancel', handlePointerCancel)
    handle.addEventListener('mousedown', handleMouseDown)
    handle.hidden = true
  }
  document.addEventListener('keydown', handleKeyDown)

  /**
   * 编辑器的可编辑状态变化后同步手柄。
   *
   * `editor.setEditable(false)`（切到预览 / AI 生成中会走）不会触发 `selectNode` /
   * `deselectNode`，而手柄的可用性正是由它决定 —— 少了这条，只读时手柄会**留在屏幕上**
   * 且仍能拖动（拖了也确实会写进文档）。TipTap 的 `setEditable` 会派发一次 `update`
   * 事件（见其实现），挂在这里是最省事、也最不容易漏改的一处。
   */
  const onEditorUpdate = (): void => refreshSelectedState()
  editor.on('update', onEditorUpdate)

  applyNode(currentNode)

  return {
    dom: wrapper,

    /** 属性在外部变了（撤销 / AI 应用 / 对齐按钮）→ 按新节点重画。 */
    update(next: ProseMirrorNode): boolean {
      if (next.type !== currentNode.type) return false
      currentNode = next
      // 拖拽进行中不覆盖视图：此刻 DOM 上的宽度是用户的手笔，节点属性还是旧值。
      if (!drag) applyNode(next)
      return true
    },

    selectNode(): void {
      selected = true
      refreshSelectedState()
    },

    deselectNode(): void {
      selected = false
      if (drag) finishDrag(false)
      refreshSelectedState()
    },

    destroy(): void {
      document.removeEventListener('keydown', handleKeyDown)
      editor.off('update', onEditorUpdate)
      drag = null
    },

    /**
     * 手柄造成的 DOM 变化不由 ProseMirror 同步（自己是唯一写入方）。
     * `selection` 类记录必须放行 —— 拦掉它选区就画不出来了（与默认实现同款判据）。
     */
    ignoreMutation(mutation: { type: string }): boolean {
      return mutation.type !== 'selection'
    },

    /** 手柄上的指针 / 鼠标事件与本节点视图自己处理，不让 ProseMirror 再插一脚。 */
    stopEvent(event: Event): boolean {
      const target = event.target
      return target instanceof HTMLElement && target.classList.contains('doc-image-handle')
    },
  }
}

/**
 * 文档正文的图片节点：`@tiptap/extension-image` + 宽度 / 对齐 + 可拖拽的节点视图。
 */
export const DocumentImage = Image.extend({
  name: 'image',

  addAttributes() {
    return {
      ...this.parent?.(),
      /**
       * 水平位置。
       *
       * 未设置（null）= 左对齐 —— 与「没写 align」的 Markdown 语义一致，
       * 也因此不必给属性一个 `'left'` 默认值：那样所有老文档一打开就会多出
       * `align="left"`，而它对观感没有任何影响。
       */
      align: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-align'),
        renderHTML: (attributes: Record<string, unknown>) =>
          normalizeAlign(attributes.align) ? { 'data-align': String(attributes.align) } : {},
      },
    }
  },

  /**
   * 宽度：上游的 `width` 属性是「HTML 属性」形态（`width="320"`），
   * 而正文里需要的是内联 `style`（见文件头「为什么宽度落在 style 上」）。
   * 这里把它**同时**渲染成 `style`，粘贴成 HTML / 导出 HTML 时才带着尺寸走；
   * 节点视图自己也会写 style，两者取值相同，不冲突。
   */
  renderHTML({ HTMLAttributes }: { HTMLAttributes: Record<string, unknown> }) {
    const width = widthFromAttrs(HTMLAttributes)
    const { width: _width, height: _height, ...rest } = HTMLAttributes
    const style = [typeof rest.style === 'string' ? rest.style : '', width ? `width:${width}px` : '']
      .filter(Boolean)
      .join(';')
    return ['img', { ...rest, ...(style ? { style } : {}) }]
  },

  parseHTML() {
    return [
      ...(this.parent?.() ?? []),
      {
        tag: 'img[data-align]',
        getAttrs: (element: HTMLElement) => ({
          align: normalizeAlign(element.getAttribute('data-align')),
        }),
      },
    ]
  },

  addNodeView() {
    return createDocumentImageNodeView
  },

  /**
   * 词法阶段的识别器：把 `![alt](src){width=… align=…}` 整体认领成一个令牌。
   *
   * **关键**：属性块必须在这里就和图片一起被认领，否则 marked 会把它切成
   * 「图片令牌 + 文本令牌」两段，`{width=200}` 就变成正文里的可见文字 ——
   * 已实测：漏了这一段时 `![a](b.png "标题"){width=200px align=right}` 会稳定地
   * 往返成同一串**字面量**（看起来「没坏」，其实宽度 / 对齐完全没生效）。
   *
   * 匹配逻辑与渲染链路（`markdown.ts` 的 marked 扩展）共用同一份实现，
   * 见 `document-image-markdown.ts` 文件头「为什么两处必须共用」。
   */
  markdownTokenizer: {
    name: 'image',
    level: 'inline',
    start: startDocumentImageToken,
    tokenize: (src: string) => matchDocumentImageToken(src),
  },

  /**
   * Markdown → 节点。
   *
   * 上游只取 `src` / `alt` / `title`；这里补上扩展语法里的 `width` / `align`。
   * 令牌由 `document-image-markdown.ts` 的识别器产出（两个链路共用那一份匹配），
   * 没有属性块时 `attributes` 为 undefined，行为与上游完全一致。
   */
  parseMarkdown: (token: Record<string, unknown>, helpers: { createNode: Function }) =>
    helpers.createNode('image', {
      src: token.href ?? null,
      title: token.title ?? null,
      alt: token.text ?? null,
      width: (token.attributes as DocumentImageSyntaxAttrs | undefined)?.width ?? null,
      align: (token.attributes as DocumentImageSyntaxAttrs | undefined)?.align ?? null,
    }),

  /** 节点 → Markdown：走语法模块的唯一生成点，保证与识别器完全对偶。 */
  renderMarkdown: (node: { attrs?: Record<string, unknown> }) =>
    buildDocumentImageMarkdown({
      src: typeof node.attrs?.src === 'string' ? node.attrs.src : '',
      alt: typeof node.attrs?.alt === 'string' ? node.attrs.alt : '',
      title: typeof node.attrs?.title === 'string' ? node.attrs.title : '',
      width: widthFromAttrs(node.attrs),
      align: normalizeAlign(node.attrs?.align),
    }),
})

<script setup lang="ts">
/**
 * 富文本编辑区 —— 对齐 Kun（deepseek-kun）Work 模块的 TipTap 富文本编辑器。
 *
 * 与旧实现（「一块一个 contenteditable」）的根本差别：这里是**单一 ProseMirror 文档**，
 * 所以多行拖选、⌘A 全选、跨行加粗等都由编辑器原生保证，撤销重做也交给 TipTap 的
 * UndoRedo（深度 200），不再需要在外层伪造跨块选区或自建历史栈。
 *
 * 内容流向与 Kun 一致：
 *  - 载入：Markdown --`parseDocumentMarkdown`--> JSONContent --> `new Editor({ content })`
 *  - 变更：`manager.serialize(editor.state.doc.toJSON())` --> Markdown --> 交给父级落库
 *
 * 工具条同样沿用 Kun 的极简交互：**没有常驻工具条**，只有选中文本时浮出的小面板
 * （Kun 把这套格式化入口放在 `WriteInlineAgent` 的选择浮层里）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Editor, Extension } from '@tiptap/core'
import { NodeSelection, Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import {
  auditDocumentMarkdownFidelity,
  buildDocumentRichExtensions,
  getDocumentMarkdownManager,
  parseDocumentMarkdown,
  type DocumentRichFidelity,
} from '@/utils/document-rich-extensions'
import type { DocumentImageAlign } from '@/utils/document-image-markdown'
import { openExternalHttpUrl } from '@/utils/external-link'
import { readDocumentFormatState } from '@/utils/document-format-state'
import {
  DOCUMENT_TEXT_COLORS,
  normalizeDocumentTextColor,
} from '@/utils/document-text-color'
import { useToast } from '@/composables/useToast'
import {
  clipboardHasImage,
  documentImageDirectoryLabel,
  documentImageMarkdownBlock,
  saveDocumentImagesFromClipboard,
} from '@/utils/document-images'
import {
  DOCUMENT_WRITING_PRESETS,
  type DocumentWritingPresetRequest,
} from '@/utils/document-writing-presets'
import type { DocumentSelectionQuoteRequest } from '@/utils/document-selection-quote'

const props = defineProps<{
  /** Markdown 真源 */
  value: string
  /** 只读（预览 / AI 生成中） */
  readOnly?: boolean
  /** 换文档时递增，用于强制把外部内容回灌进编辑器 */
  documentEpoch?: number
  /** 搜索关键词；空串表示不检索 */
  searchQuery?: string
  /** 当前命中序号（从 0 开始） */
  searchActiveIndex?: number
  /** 大小写敏感 */
  searchCaseSensitive?: boolean
}>()

const emit = defineEmits<{
  change: [markdown: string]
  /** 命中数变化，供外层展示「第 n / 共 m 个」 */
  'search-count': [count: number]
  /**
   * 点浮层里的预制写作提示词：把这笔指令（动作 + 选中原文）交给外层，
   * 由文档助手直接下发一轮，不在本组件里发请求。
   */
  'writing-preset': [request: DocumentWritingPresetRequest]
  /**
   * 点浮层里的「添加到 AI 会话」：把选中原文与它所在的位置交给外层，
   * 由文档助手写进输入框（**不发送**，用户接着补问题再自己发）。
   */
  'add-selection-to-chat': [request: DocumentSelectionQuoteRequest]
  /**
   * 光标在正文**首个视觉行**上按 ↑：请求把焦点交回标题框。
   *
   * 由外层执行（它才持有标题 textarea 与当前模式），本组件只负责判定边界 ——
   * 标题不是 ProseMirror 文档的一部分，编辑器无从跳过去。
   */
  'exit-to-title': []
}>()

const { t } = useI18n({ useScope: 'global' })
const { show: showToast } = useToast()

const hostRef = ref<HTMLElement | null>(null)
let editor: Editor | null = null
/** 最近一次由本编辑器发出的 Markdown，用于识别「回声」，避免光标被重置到开头。 */
let lastEmitted: string | null = null

/**
 * 门禁（防御性）：往返不幂等或丢文本的 Markdown 绝不交给富文本编辑器。
 *
 * 正常路径下父级 `DocumentEditorPane` 已经用它决定「是否挂载本组件」，
 * 这里再算一次是为了防止被直接挂载（或父级判定被绕过）时静默改写用户内容。
 * 与 Kun 的 `auditWriteMarkdownFidelity` 同策略。
 *
 * ## 为什么不是 `computed(() => audit(props.value))`
 *
 * 审计要把整篇 Markdown 走四趟全量解析 / 序列化，实测 3 万字文档单次 38.6ms。而
 * `props.value` 是**每次输入都变**的真源 —— 做成 computed 就是每敲一个字付一次 39ms。
 * 父级还有一份同样的 computed，两者叠加后实测每键一次 73~81ms 的长阻塞，
 * 这就是「写到三万字后输入很卡」。
 *
 * 这里与父级采取同一策略：打开 / 切换文档、外部整体回灌时立刻算，逐字输入时等停顿。
 * 父级是这套判定的**权威**（它同时也是决定挂载哪一侧的人），本组件只做延迟一点的复核 ——
 * 判定依据与阈值一字未改，只是不再在每次按键上重算一遍。
 */
const fidelity = ref<DocumentRichFidelity>({ eligible: true, normalized: '' })
const eligible = computed(() => fidelity.value.eligible)

/** 与父级同值：逐字输入期间不算，停下来 180ms 后复核一次。 */
const FIDELITY_SETTLE_MS = 180

let fidelityTimer: number | null = null

function cancelFidelityAudit(): void {
  if (fidelityTimer === null) return
  window.clearTimeout(fidelityTimer)
  fidelityTimer = null
}

function auditFidelityNow(): void {
  cancelFidelityAudit()
  fidelity.value = auditDocumentMarkdownFidelity(props.value)
}

function scheduleFidelityAudit(): void {
  cancelFidelityAudit()
  fidelityTimer = window.setTimeout(() => {
    fidelityTimer = null
    fidelity.value = auditDocumentMarkdownFidelity(props.value)
  }, FIDELITY_SETTLE_MS)
}

/* ------------------------------------------------------------ 选中浮层状态 */

const bubble = reactive({
  visible: false,
  /**
   * 浮层的锚点来源：
   *  - `'selection'`：选中一段文本后自动浮出（Kun 的原始交互）；
   *  - `'line'`：点行首的「+」钉住光标所在行（见 `toggleBlockHandle`）。
   *
   * 存这个字段而不是加一个布尔量，是因为下面 `updateBubble` 的取舍全由它决定：
   * 选区消失时前者该收起、后者该纹丝不动（光标是「+」的锚点，点按钮时必然无选区）。
   * 两种来源共用同一个面板 —— 需求说的「出现现有的 toolbar」就是「同一个浮层」，
   * 而不是另造一条会各自漂移的第二套工具条。
   */
  source: 'selection' as 'selection' | 'line',
  left: 0,
  top: 0,
  /** 挂在选区下方（默认挂上方），决定 transform 的锚点方向 */
  below: false,
  /** 当前选中的行内/块级格式，用于高亮按钮 */
  bold: false,
  italic: false,
  strike: false,
  code: false,
  heading: 0,
  bullet: false,
  ordered: false,
  quote: false,
  codeBlock: false,
})

/* --------------------------------------------------------- 行首「+」块手柄 */

/**
 * 光标所在行左缘那枚「+」。
 *
 * 交互与飞书云文档一致：**光标落在哪一行，哪一行左侧就出现「+」**，点它浮出工具栏
 * （即上面那个浮层，锚点换成这一行）。
 *
 * 三个刻意的取舍：
 *
 *  1. **不做 hover 追踪**（鼠标划过哪一行就显示在哪一行）。那需要在每次 `mousemove`
 *     上做一次 `posAtCoords` + 一次几何测量，长文档里连续移动鼠标就是一串布局读取；
 *     而本项目的富文本区是**单一 ProseMirror 文档**，行的 DOM 结构随段落换行而变，
 *     靠 `mousemove` 维护的「当前行」很容易与真实宿主块错开半行。光标驱动既准确
 *     又只有「光标真的动了」才计算，与需求里「光标在哪行」的表述完全一致。
 *
 *  2. **纵向取光标处的行盒**（`view.coordsAtPos`），横向取**顶层块**的左缘
 *     （`view.nodeDOM`）。前者保证「光标停在哪一行，加号就贴哪一行」—— 多行段落里
 *     光标可能在第二行，锚在块顶就对不上了；后者保证列表项、引用里的光标不会因为
 *     嵌套缩进而把加号一路推到正文里面去。
 *
 *  3. **顶层间隙上的光标（GapCursor）不显示**：此时 `$pos.depth === 0`，没有可挂的
 *     块。这类位置出现在水平线、图片两侧 —— 在那种地方摆一个「改这一行格式」的入口
 *     并没有明确的语义。
 *
 * 与 `pointerSelecting` 无关：拖选过程中光标也在动，但那时用户要的是选区的浮层，
 * 加号在按下鼠标时即收起（见 handleDOMEvents.mousedown 与 onPointerUp）。
 */
const blockHandle = reactive({
  visible: false,
  /** `+` 左边缘的视口横坐标 */
  left: 0,
  /** `+` 的视口纵向中心（CSS 用 translateY(-50%) 把按钮对齐到这一行） */
  top: 0,
})

/**
 * 浮层定位用的估算半宽。
 *
 * 与 `updateBubble` 共用：浮层可能在尚未渲染时就要定位，量真实宽度会得到 0、于是贴到
 * 屏幕左边，所以两处都按「浮层最大宽度的一半」估算居中。各写一份数字迟早漂移 ——
 * 本项目在行内代码样式上已经吃过一次这种亏，故抽成常量。
 */
const BUBBLE_ESTIMATED_HALF = 270

/**
 * 浮层与它「锚点上下边」之间那段间距（CSS 里由 `updateBubble` 写进 `bubble.top` 的 ±10）。
 *
 * 判「上方/下方放不放得下」时必须把它算进去：浮层不是贴着锚点画的，漏掉这 10px 会让
 * 刚好差几像素的位置被判成放得下，浮层随即压到选区上面。
 */
const BUBBLE_ANCHOR_GAP = 10

/**
 * 视口顶端留一点余量再认为「上方放得下」。
 *
 * 正文区顶部本来就有一条工具栏，浮层贴到 `top: 0` 会被它盖住；留出这条缝既避开工具栏，
 * 也让「翻到下方」这个动作有肉眼可见的触发阈值。
 */
const BUBBLE_TOP_MARGIN = 90

/**
 * 「放得下」判定用的浮层默认高度。
 *
 * 只在浮层**尚未或无法渲染**（`v-if` 未挂载、`offsetHeight` 量到 0）时兜底；能量到时一律
 * 用实测高度。刻意不给它留富余：估算偏大就会把「上方其实放得下」的位置误判成放不下。
 */
const BUBBLE_FALLBACK_HEIGHT = 42

/**
 * 加号中心与正文左缘的距离。
 *
 * 正文左侧的留白是 `--doc-pad-x`（`clamp(1.2rem, 6vw, 4.5rem)`，最小约 19px），
 * 加号宽 1.5rem、居中后左右各留 12px，正好落在留白里、不压到正文第一列。
 * 窗口更窄时（留白只有 19px）加号会略微与正文重叠 —— 那种宽度下正文本身也已挤到
 * 贴边，优先保证「点得到」而不是「绝不相交」。
 */
const BLOCK_HANDLE_GUTTER = 30

/** 工具条是否正被「点 +」钉在这一行上（钉住时它不随选区折成空而收起）。 */
function bubblePinnedToLine(): boolean {
  return bubble.visible && bubble.source === 'line'
}

/* ------------------------------------------------------- 图片选中态与图片工具条 */

/**
 * 被选中的图片在文档里的位置（`null` = 当前没有选中图片）。
 *
 * 为什么单独存一个字段、而不是每次去读选区：模板里要按它决定「显示格式化那一排还是
 * 图片那一排」，而 `bubble` 是一个 `reactive` 对象 —— 把位置塞进去会让每次
 * `updateBubble` 都触发一次重渲染，这里只存一个数字 + 一份对齐值即可。
 */
const selectedImage = reactive({
  /** 选中图片的文档位置；-1 表示没有 */
  pos: -1,
  align: null as DocumentImageAlign | null,
})

/** 当前是否有图片处于选中态（图片工具条与格式化浮层的分流判据）。 */
function imageSelected(): boolean {
  return selectedImage.pos >= 0
}

/**
 * 撤掉图片选中态（图片工具条随之收起，回到素材浮层的判据）。
 *
 * 必须把选区一并算进来：只有「选区确实还落在这张图片上」时才认为它仍被选中，
 * 否则单击正文别处之后工具条会继续挂在图片旁边（`selectedImage.pos` 是我们自己的
 * 记账，选区变了它不会自己清）。
 */
function clearSelectedImage(): void {
  selectedImage.pos = -1
  selectedImage.align = null
}

/** 从当前选区读出「选中的是哪张图片」（没有则清空）。 */
function refreshSelectedImage(): boolean {
  const instance = editor
  if (!instance || instance.isDestroyed) {
    clearSelectedImage()
    return false
  }
  const { selection } = instance.state
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'image') {
    clearSelectedImage()
    return false
  }
  selectedImage.pos = selection.from
  selectedImage.align = normalizeImageAlign(selection.node.attrs?.align)
  return true
}

function normalizeImageAlign(value: unknown): DocumentImageAlign | null {
  return value === 'left' || value === 'center' || value === 'right' ? value : null
}

/**
 * 把浮层按钮的高亮态刷成编辑器当前状态。
 *
 * 取值口径来自 `readDocumentFormatState` —— 该模块存在的唯一理由就是让两处按钮共用
 * 一套取值（见其文件头注释），所以这里不再就地重复一遍 `isActive` 调用。
 */
function applyBubbleFormatState(): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  const format = readDocumentFormatState((name, attrs) => instance.isActive(name, attrs))
  bubble.bold = format.bold
  bubble.italic = format.italic
  bubble.strike = format.strike
  bubble.code = format.code
  bubble.bullet = format.bullet
  bubble.ordered = format.ordered
  bubble.quote = format.quote
  bubble.codeBlock = format.codeBlock
  bubble.heading = format.heading
  /*
   * 字色单独取：`readDocumentFormatState` 只回答「是不是」，而这里要的是「哪一个颜色」。
   * 选区跨了两种颜色时 `isActive('textColor')` 为 true、`getAttributes` 给的是选区起点
   * 那一段的颜色 —— 在色板上把起点色高亮，是用户唯一能预期的答案。
   */
  activeTextColor.value = instance.isActive('textColor')
    ? normalizeDocumentTextColor(instance.getAttributes('textColor').color)
    : null
}

/**
 * 光标所在**那一行**的几何（`null` 表示当前没有可锚定的一行）。
 *
 * 纵向取**光标处**的行盒（`coordsAtPos`），而不是块的顶边：需求说的是「光标在哪行」，
 * 多行段落里光标可能停在第二行、锚在块顶就对不上了；列表项、表格单元格里的光标
 * 也只有 `coordsAtPos` 才落在它自己那一行。
 *
 * 横向取**顶层块**的左缘：列表项、引用内部的块自带缩进，若用最内层元素算，
 * 加号会随缩进一路右移，看起来不再是「行首」。
 */
function resolveCursorLine(): {
  blockRect: DOMRect
  lineTop: number
  lineBottom: number
} | null {
  const instance = editor
  if (!instance || instance.isDestroyed) return null
  const { state, view } = instance
  const { from } = state.selection
  const $from = state.doc.resolve(from)
  /*
   * `depth === 0` 是光标落在顶层空隙上的 GapCursor（点击水平线两侧等），
   * 此时没有可挂的块，`before(1)` 也会抛错 —— 直接不显示。
   */
  if ($from.depth === 0) return null
  const pos = $from.before(1)
  const dom = view.nodeDOM(pos)
  if (!(dom instanceof HTMLElement)) return null
  const blockRect = dom.getBoundingClientRect()
  /*
   * `coordsAtPos` 对水平线、图片这类原子块会抛错；兜底退回块顶往下 24px
   * （约正文首行的行盒高度），保证加号仍有个合理落点而不是跳到屏幕外。
   */
  let lineTop = blockRect.top
  let lineBottom = blockRect.top + 24
  try {
    const caret = view.coordsAtPos(from)
    lineTop = caret.top
    lineBottom = caret.bottom
  } catch {
    /* 用块顶兜底 */
  }
  return { blockRect, lineTop, lineBottom }
}

/**
 * 按当前光标行摆放加号；`resolveCursorLine()` 取不到可锚定的行时返回 null。
 *
 * 即时定位与下一帧复核**共用这一处**：两者若各写一份坐标计算，迟早漂移
 * （本项目在行内代码样式、表格样式与格式状态取值上都吃过同款亏，见各处注释）。
 *
 * 返回值把这一行的几何一并交出去，供「钉住工具条」时对齐**同一个**锚点 ——
 * 两者各自量一次的话，行高一变（例如段落刚被转成标题）就会错开几个像素。
 */
function placeBlockHandle(): { blockRect: DOMRect; lineTop: number } | null {
  const line = resolveCursorLine()
  if (!line) return null
  const { blockRect, lineTop, lineBottom } = line

  /*
   * 视口外的行不显示：`getBoundingClientRect` 对滚出去的元素照样给出（甚至是负的）坐标，
   * 不判断的话加号会被挂到窗口边缘并停在那里，看起来像「加号卡住了」。
   * 判据用**行盒**而不是块盒：一个跨屏的长段落，块盒与视口始终相交，但光标那行可能早滚出去了。
   */
  const hostRect = hostRef.value?.getBoundingClientRect()
  const viewportTop = Math.max(hostRect?.top ?? 0, 0)
  const viewportBottom = Math.min(hostRect?.bottom ?? window.innerHeight, window.innerHeight)
  if (lineBottom <= viewportTop || lineTop >= viewportBottom) return null

  let left = blockRect.left - BLOCK_HANDLE_GUTTER
  /*
   * 不能溢出到正文区之外。
   *
   * 左侧留白是 `--doc-pad-x: clamp(1.2rem, 6vw, 4.5rem)`：窗口宽时约 72px，够放下
   * 「加号 + 两侧留白」；窗口一窄（面板被拖窄、或分栏后正文只剩三四百像素）它就掉到
   * 19px 上下，`left - 30` 会算成负值 —— 加号会跑到文档树面板上，既看不出归属，
   * 点起来还会抢掉那边的点击。所以以滚动层左缘兜底：宁可压住正文左缘 2px，也不越界。
   */
  const scroller = hostRef.value?.closest('.doc-editor-body') as HTMLElement | null
  if (scroller) left = Math.max(left, scroller.getBoundingClientRect().left + 2)

  blockHandle.left = left
  blockHandle.top = (lineTop + lineBottom) / 2
  blockHandle.visible = true
  return { blockRect, lineTop }
}

/**
 * 把被「+」钉住的工具条贴到给定那一行上。
 *
 * 横向摆在正文里而不是挂在加号右上：加号贴着正文左缘，浮层若从那里展开，
 * 会正好盖住光标所在那一行的开头 —— 用户点「加粗」时看不见自己改的是哪几个字。
 * 折中成「正文左缘再右移一点」：与首字错开，又不像选区浮层那样居中到屏幕正中。
 *
 * 纵向按 `translate(-50%, -100%)` 的基准取**行顶**再让开 8px，于是浮层压在行上方。
 */
function anchorPinnedBubble(line: { blockRect: DOMRect; lineTop: number }): void {
  const half = BUBBLE_ESTIMATED_HALF
  bubble.source = 'line'
  bubble.left = Math.min(
    Math.max(line.blockRect.left + 120, half + 8),
    Math.max(half + 8, window.innerWidth - half - 8),
  )
  bubble.below = false
  bubble.top = line.lineTop - 8
}

/** 计算加号是否该出现、出现在哪。 */
function updateBlockHandle(): void {
  const instance = editor
  if (!instance || instance.isDestroyed || props.readOnly) {
    blockHandle.visible = false
    return
  }
  // 有选区时用户在做「选中 → 格式化」，那是浮层的活，不再冒出第二个入口。
  if (!instance.state.selection.empty) {
    blockHandle.visible = false
    return
  }
  /*
   * 编辑器没有焦点时不显示：点了左侧目录或右侧助手后光标已不在正文里，
   * 加号若照留就会停在原处，点它也没有意义。
   *
   * 工具条被钉住时例外 —— 那一刻用户正从加号移向浮层里的按钮，
   * 少了这条豁免，加号会在指针到达按钮之前先消失。
   */
  if (!instance.view.hasFocus() && !bubblePinnedToLine()) {
    blockHandle.visible = false
    return
  }

  const placed = placeBlockHandle()
  if (!placed) {
    /*
     * 这一行没了（例如刚插入分割线、光标落进 GapCursor）。
     * 加号收起，被它钉住的工具条也必须一起收起 —— 否则会出现一条浮在空处、
     * 不知道该改哪一行的工具条。选区浮层不在此列，它有自己的一套判据。
     */
    blockHandle.visible = false
    if (bubblePinnedToLine()) dismissBlockHandle()
    return
  }
  // 钉住时把工具条贴到**同一次测量**出来的那一行，两者不会因行高变化而分离。
  if (bubblePinnedToLine()) anchorPinnedBubble(placed)

  /*
   * 位置跟着正文重排走。
   *
   * 有几种情形会让「光标那一行」在**不移动光标**的前提下改变屏幕位置，而它们都不会
   * 触发 `onSelectionUpdate`：
   *  - 输入字符后段落折行、上方块的高度变化；
   *  - 右侧助手面板展开 / 收起 —— 正文区宽度变了，整篇重新折行。
   * 因此这里补一次下一帧的复核：等这一帧布局落定后再量一遍，位置变了就跟随。
   *
   * 复核不改变「该不该显示」的判断，只负责对齐位置。
   */
  window.requestAnimationFrame(() => {
    if (!blockHandle.visible || instance.isDestroyed || props.readOnly) return
    const settled = placeBlockHandle()
    if (!settled) return
    if (bubblePinnedToLine()) anchorPinnedBubble(settled)
  })
}

/**
 * 「点空白处收起加号与它钉住的工具条」的监听。
 *
 * 为什么需要它：加号是**光标驱动**的，而「点空白」这一步只是移动光标 ——
 * 若不收起，用户点到别处后那条工具条还会挂在原来那一行上，看起来像没点中。
 * 用捕获阶段挂在 document 上（与 `togglePresetMenu` 同一套判定方式）：加号与浮层
 * 自己都有 `@mousedown`，不排除它们的话，「点浮层里的按钮」会先把浮层收掉。
 */
let dismissBlockHandleOnOutside: ((event: MouseEvent) => void) | null = null

function detachBlockHandleOutsideClose(): void {
  if (!dismissBlockHandleOnOutside) return
  document.removeEventListener('mousedown', dismissBlockHandleOnOutside, true)
  dismissBlockHandleOnOutside = null
}

/**
 * 事件目标是否落在浮层（或行首「+」）内部。
 *
 * 判据必须用 `Element` 而不是 `HTMLElement`：浮层里的图标按钮画的是 `<svg>`，
 * 点在图标上时 `event.target` 是 `SVGPathElement` —— 它不是 `HTMLElement`
 * （SVG 元素走的是 `Element` → `SVGElement` 这条继承链），`instanceof HTMLElement`
 * 会把它判成「浮层外部」，于是 mousedown 捕获阶段就把浮层整个收起，
 * 随后的 click 落在已经消失的按钮上，命令根本不会执行。
 *
 * 表现就是：只有**带文字**的按钮（B / I / S / H1…）点得动，纯图标按钮
 * （分割线、链接、AI 快捷的箭头）一律「点了没反应」。
 */
function isInsideFloatingUi(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('.doc-bubble, .doc-block-handle'))
}

function attachBlockHandleOutsideClose(): void {
  detachBlockHandleOutsideClose()
  dismissBlockHandleOnOutside = (event: MouseEvent) => {
    if (isInsideFloatingUi(event.target)) return
    dismissBlockHandle()
  }
  document.addEventListener('mousedown', dismissBlockHandleOnOutside, true)
}

/**
 * 收起行首加号，并连带收起**由它钉住的**那条工具条（选区浮层不受影响）。
 *
 * 指针按下、正文滚动、切只读、Escape 都走这一处 —— 与 `hideBubble` 对称：
 * 一个是「收起选区浮层」，一个是「收起加号及其浮层」，两者谁都不关对方不该关的东西。
 */
function dismissBlockHandle(): void {
  detachBlockHandleOutsideClose()
  blockHandle.visible = false
  if (!bubblePinnedToLine()) return
  bubble.visible = false
  linkOpen.value = false
  closePresetMenu()
  closeColorPalette()
}

/**
 * 点行首「+」：浮出工具栏，锚点改成这一行。
 *
 * 面板是**同一个**，只换锚点 —— 于是「点 +」与「选中文字」得到的是同一套按钮、
 * 同一份高亮口径，不存在两条会各自演化的工具条（需求说的「出现现有的 toolbar」）。
 */
function toggleBlockHandle(): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  // 再点一次收起（与浮层里其它触发器的开合语义一致）。
  if (bubblePinnedToLine()) {
    dismissBlockHandle()
    return
  }
  const placed = placeBlockHandle()
  if (!placed) return
  /*
   * 关掉「AI 快捷」菜单（若它开着）。
   *
   * 该菜单的每一项都以**选中的原文**为输入，而钉住行时选区是空的；菜单触发器本身
   * 在钉住时也会被 `v-if` 摘掉，若这里不关，用户会看到一张「不知道该处理哪段文字」
   * 的菜单留在屏幕上。
   */
  closePresetMenu()
  // 此刻的高亮应当反映**这一行**的格式，而不是上一次选中的残留。
  applyBubbleFormatState()
  anchorPinnedBubble(placed)
  bubble.visible = true
  // 指针此刻停在加号上（就是它触发的），位置保持不动。
  blockHandle.visible = true
  // 浮层开着期间才需要「点空白收起」—— 没有这条，浮层会一直挂在那一行上。
  attachBlockHandleOutsideClose()
}

/**
 * 窗口尺寸变化：浮层与加号都是 `position: fixed` 的**屏幕坐标**元素，
 * 重排后原来算出的位置就不再对应正文了 —— 两个都必须重算（而不是只重算浮层，
 * 那会留下一个悬在半空、指向空行的加号）。
 */
function refreshBubblePositions(): void {
  updateBlockHandle()
  updateBubble()
}

/**
 * 指针是否正按着拖选。
 *
 * 拖选过程中 `selectionUpdate` 会连续触发，若每次都重算浮层，浮层会跟着指针一路漂移
 * （还没松手就已经在闪）。云文档的手感是「松开鼠标那一刻才出现」，所以：
 *  - 按下左键 → 立刻收起，拖选期间不重算
 *  - 松开鼠标 → 按最终选区定位并展示
 *  - 键盘选（Shift+方向键）不经过指针，`selectionUpdate` 照常即时展示
 */
let pointerSelecting = false

/** 链接输入浮层（不用原生 prompt：Electron 渲染进程已禁用）。 */
const linkOpen = ref(false)
const linkDraft = ref('')
const linkInputRef = ref<HTMLInputElement | null>(null)

/* ---------------------------------------------------- 浮层里的「AI 快捷」菜单 */

/**
 * 写作动作菜单（竖排）。
 *
 * 与链接输入一样是**浮层内部的第二层**：触发器在格式化那一排的末尾，
 * 菜单绝对定位展开在它旁边，因此开合不会改变浮层自身的高度。
 */
const presetMenuOpen = ref(false)
/**
 * 菜单展开方向：true = 向上（菜单挂在浮层上方）。
 *
 * 默认 false —— 菜单挂在浮层**下方**，「点开一个下拉」的普遍预期本就是往下展开，
 * 正文中部选中时朝屏幕上方弹会让人找不着它。
 * 只有下方**摆不下整张菜单**（见 MENU_NATURAL_HEIGHT）时才翻到上方，
 * 判据在 togglePresetMenu 里按浮层与视口的真实距离算。
 */
const presetMenuUp = ref(false)
/**
 * 展开方向那一侧的可用高度（px）→ 菜单的 max-height。
 *
 * 菜单有 8 项、自然高度 232px，两侧都可能不够：放不下的那一次也不让菜单溢出视口，
 * 而是限制高度让菜单自己滚动（CSS `overflow: auto`）——「装得下」不靠压住正文来换。
 *
 * 取值是 `Math.max(space, natural)`：只要余量够，`max-height` 就**不小于**菜单自然高度，
 * 菜单保持满高（8 项全露）；不足时由 `space` 兜住，滚动条出现。
 * 不这么写会出现一个很难发现的中间态：给 132px 时菜单被切成 4 项高、要滚动才有「评审」，
 * 而此时上方明明还有 700px 空着 —— 白留滚动条。
 */
const presetMenuSpace = ref(0)

/**
 * 菜单的**自然高度**（8 项满高，实测 232px）与锚点余量。
 *
 * 不用 `MIN_MENU_SPACE` 当「放得下」的阈值，因为它比自然高度还小：下方只剩 140px 时
 * 判据说「放得下」、于是向下展开，而菜单要 232px —— 结果被 `max-height` 截成一条缝，
 * 下面几项必须滚动才看得到，屏幕上却还空着几百像素。这种「算不上溢出、但明显没放完」
 * 的中间态最难解释，必须按自然高度判。
 */
const MENU_NATURAL_HEIGHT = 232
/** CSS 里 `.doc-bubble-menu` 的 `top: calc(100% + 0.3rem)`：菜单与浮层之间那段间隙。 */
const MENU_ANCHOR_OFFSET = 5
/** 点菜单以外的地方就收起菜单（文档级监听，见 togglePresetMenu 的说明）。 */
let closePresetMenuOnOutside: ((event: MouseEvent) => void) | null = null

/** 收起浮层（连带关掉链接输入、AI 快捷菜单与色板），指针按下、正文滚动、切只读都走这一处。 */
function hideBubble(): void {
  bubble.visible = false
  linkOpen.value = false
  closePresetMenu()
  closeColorPalette()
  // 浮层收起时图片选中态一并作废：图片工具条就挂在这个浮层里，
  // 留着旧位置会让下一次选中别的图片时先闪一帧上一张的对齐高亮。
  clearSelectedImage()
}

function closePresetMenu(): void {
  presetMenuOpen.value = false
  if (!closePresetMenuOnOutside) return
  document.removeEventListener('mousedown', closePresetMenuOnOutside, true)
  closePresetMenuOnOutside = null
}

/**
 * 开合「AI 快捷」菜单。
 *
 * 方向是**下拉优先**：默认挂在浮层下方，只有下方摆不下整张菜单时才翻到上方。
 *  - 首选下方（`spaceBelow`）：用户点「AI 快捷」的预期就是「下面弹出一张列表」，
 *    恒定向屏幕上方弹会让人以为没点中。
 *  - 下方摆不下（浮层贴着正文底部，下面顶多剩下几十上百像素）→ 翻到上方；上方也摆不下时
 *    由 `max-height` + CSS 的 `overflow: auto` 让菜单自己滚动，不让它溢出视口。
 *
 * 「摆得下」按**菜单自然高度**（232px）判，不是按 MIN_MENU_SPACE：后者只比半张菜单大一点，
 * 会放过「下方只剩 140px」这种情形 —— 菜单向下展开、随即被截成半张，用户得滚动才能看到
 * 「评审」，而此刻上方还空着几百像素。见 MENU_NATURAL_HEIGHT 的说明。
 *
 * 高度按**实际采用的那一侧**算（`space`），所以翻上去之后取的是 `spaceAbove`，
 * 不会出现「菜单在上方、却被按下方高度截断」的错配。
 */
function togglePresetMenu(): void {
  if (presetMenuOpen.value) {
    closePresetMenu()
    return
  }
  closeLink()
  closeColorPalette()
  const rect = document.querySelector<HTMLElement>('.doc-bubble')?.getBoundingClientRect()
  const viewport = window.innerHeight
  // 菜单的上下边界相对浮层还要各让出一点：下边界让 MENU_GAP（浮层与菜单之间的视觉留白），
  // 上边界让 MENU_ANCHOR_OFFSET（CSS 里 `calc(100% + 0.3rem)` 那段真实缝隙）。
  const gapBelow = MENU_GAP + MENU_ANCHOR_OFFSET
  const gapAbove = MENU_ANCHOR_OFFSET
  // 浮层上方 / 下方的可用高度；量不到浮层时退化成按视口估算。
  const spaceAbove = rect ? Math.round(rect.top - gapAbove) : Math.round(viewport * 0.8) - gapBelow
  const spaceBelow = rect ? Math.round(viewport - rect.bottom - gapBelow) : Math.round(viewport * 0.72) - gapBelow
  /*
   * 下拉优先：只有**下方连一个满高菜单都放不下**时才翻到上方。
   *
   * 判据必须是「菜单自然高度」而不是 MIN_MENU_SPACE —— 后者比自然高度还小，
   * 会把「下方只剩 140px」也判成放得下，于是菜单向下展开、随即被 max-height 截成
   * 半张列表（要滚动才够到「评审」），而屏幕上方此刻还空着七百多像素。
   * 浮层本来就贴着正文的底部，它下方那点余量多半是正文区以外、并非真能用的空间，
   * 所以判据要从严。
   */
  const fitsBelow = spaceBelow >= MENU_NATURAL_HEIGHT
  presetMenuUp.value = !fitsBelow
  const space = presetMenuUp.value ? spaceAbove : spaceBelow
  // 见 presetMenuSpace 的说明：够就满高，不够才交给滚动，不留「半张列表」的中间态。
  presetMenuSpace.value = Math.max(MIN_MENU_SPACE, Math.min(space, MENU_NATURAL_HEIGHT))
  presetMenuOpen.value = true
  /*
   * 点空白处收起。
   *
   * 用**捕获阶段**且由这里自己挂监听：浮层容器上有 `@mousedown="preventMousedown"`，
   * 它 preventDefault 的是默认行为、并不阻止冒泡，所以在浮层里按下也会传到 document ——
   * 因此判定必须按 `closest('.doc-bubble')` 排除浮层内部（否则点任意一个动作都会先收起菜单）。
   *
   * 不做 hover 关闭：菜单是「点一下动作」的用法（与图 2 的列表一致），
   * 鼠标移出就消失会让指针从触发器斜向划到菜单时菜单凭空消失。
   */
  closePresetMenuOnOutside = (event: MouseEvent) => {
    if (isInsideFloatingUi(event.target)) return
    closePresetMenu()
  }
  document.addEventListener('mousedown', closePresetMenuOnOutside, true)
}

/** 菜单在「那一侧确实放不下」时的最低高度：再挤也让 3~4 项可见，不至于只剩一条缝。 */
const MIN_MENU_SPACE = 132
/**
 * 浮层与**下方**菜单之间的视觉留白。
 *
 * 与 CSS 的 `calc(100% + 0.3rem)`（4.8px）不是同一件事：那 4.8px 是菜单的锚点缝隙，
 * 12px 是留给人眼的分隔感（两个浮层贴在一起会像一块）。上方的锚点只需 4.8px，
 * 见 MENU_ANCHOR_OFFSET。
 */
const MENU_GAP = 12

function updateBubble(): void {
  const instance = editor
  if (!instance || instance.isDestroyed || props.readOnly || pointerSelecting) {
    bubble.visible = false
    clearSelectedImage()
    return
  }
  /*
   * 工具条被「+」钉在这一行时，选区状态一概不影响它。
   *
   * 点加号后正文里通常没有选区（`updateBubble` 原本会因此把浮层收掉），
   * 用户接下来会去点浮层里的按钮 —— 那一步同样不改选区。少了这条短路，
   * 浮层会在刚弹出来的一瞬间自己消失，表现为「点了加号，工具条闪一下就没了」。
   */
  if (bubblePinnedToLine()) {
    clearSelectedImage()
    return
  }
  /*
   * 选中的是一张图片 → 换成**图片专用**那一排按钮（对齐），并收起格式化那一排。
   *
   * 需求原文是「选中图片时上面的原有 toolbar 不应该存在」：图片是原子节点，
   * 「加粗 / 斜体 / H1」这些按钮作用不到它（`toggleBold` 只会静默什么都不做），
   * 留着它们既点不动，也把用户该看到的「左 / 中 / 右」挤到一边。所以这里不是
   * 两条工具条并存，而是**同一个浮层换一套内容**（判据见模板里的 `imageSelected()`）。
   */
  if (refreshSelectedImage() && positionBubbleForImage(instance)) return
  const { state, view } = instance
  const { from, to, empty } = state.selection
  if (empty || from === to) {
    hideBubble()
    return
  }
  let rect: DOMRect
  try {
    const start = view.coordsAtPos(from)
    const end = view.coordsAtPos(to)
    rect = new DOMRect(
      Math.min(start.left, end.left),
      Math.min(start.top, end.top),
      Math.abs(end.right - start.left),
      Math.abs(end.bottom - start.top),
    )
  } catch {
    hideBubble()
    return
  }
  /*
   * 居中用的估算宽度见 BUBBLE_ESTIMATED_HALF：刻意不量真实宽度，因为此刻浮层可能
   * 还是 `v-if` 未渲染的状态，量到 0 会让居中判据失效、贴到屏幕左边；
   * 按最大宽度居中意味着窄浮层也永远在视口内（贴边几像素的偏差比「跑出屏幕」划算）。
   */
  const half = BUBBLE_ESTIMATED_HALF
  const left = Math.min(
    Math.max(rect.left + rect.width / 2, half + 8),
    Math.max(half + 8, window.innerWidth - half - 8),
  )
  // 上方优先，上方放不下才落到下方（`below` 同时决定 transform 的锚点）。
  bubble.source = 'selection'
  bubble.left = left
  placeBubbleVertically(rect.top, rect.bottom)
  applyBubbleFormatState()
}

/**
 * 定浮层「在上方还是下方」，并写入 `bubble.top` / `bubble.below`。
 *
 * 规则统一为**上方优先**：上方放得下就摆上方，只有上方溢出时才落到下方 ——
 * 文本选区与图片工具条共用这一套，两处各写一份判据迟早会演成两种手感，
 * 而它们本来就是同一个浮层。
 *
 * 判据用浮层的**实测高度**（`offsetHeight`）而不是写死的估算值：实测两排目前恰好
 * 等高（都是 37px），但这个相等是样式的巧合、不是约定，谁给其中一排加个说明文字就
 * 会破功 —— 而判错的方向恰恰是「浮层压住锚点」。
 *
 * @param anchorTop    锚点（选区 / 图片）的视口上边
 * @param anchorBottom 锚点的视口下边
 */
function placeBubbleVertically(anchorTop: number, anchorBottom: number): void {
  /*
   * 浮层尚未挂载（`v-if` 首次为真、DOM 还没更新）或量到 0 时，退回常量兜底。
   */
  const measured = document.querySelector<HTMLElement>('.doc-bubble')?.offsetHeight ?? 0
  const height = measured > 0 ? measured : BUBBLE_FALLBACK_HEIGHT
  const spaceAbove = anchorTop - BUBBLE_ANCHOR_GAP - BUBBLE_TOP_MARGIN
  const above = spaceAbove >= height
  bubble.top = above ? anchorTop - BUBBLE_ANCHOR_GAP : anchorBottom + BUBBLE_ANCHOR_GAP
  bubble.below = !above
  bubble.visible = true
}

/**
 * 把浮层摆到选中图片的**正上方**（上方放不下时落到下方）。返回是否成功定位。
 *
 * 与文本选区那一支共用同一个浮层与同一套 transform 基准（`bubble.below` 决定
 * translate 的 Y 分量），因此两套内容切换时工具条不会整体跳动。
 *
 * 横向按**图片自身**居中，而不是屏幕居中：图片被拖窄（例如 200px）时按屏幕居中
 * 会让工具条飘在离图片很远的地方，看起来像「没选中这张图」。
 */
function positionBubbleForImage(instance: Editor): boolean {
  const dom = instance.view.nodeDOM(selectedImage.pos)
  if (!(dom instanceof HTMLElement)) return false
  /*
   * 量的是**图片本体**，不是 `nodeDOM` 返回的包装层。
   *
   * 包装层（`.doc-image-node`）是 ProseMirror 的块级子节点，宽度恒等于**整栏**
   * ——按它居中等于按「栏」居中：图片拖窄到 200px 后又设成左对齐时，工具条会飘在
   * 离图片 200px 开外的栏中央，看起来像「没选中这张图」（下面那段注释要的正是
   * 「按图片自身居中」）。图片节点视图里那个等宽的 `.doc-image-frame` 才是图片的
   * 精确外框，拿它当锚点。
   */
  const target = dom.querySelector<HTMLElement>('.doc-image-frame') ?? dom
  const rect = target.getBoundingClientRect()
  if (!rect.width && !rect.height) return false
  const half = BUBBLE_ESTIMATED_HALF
  /*
   * 图片宽度可能小于浮层宽度（拖到 100px 时），此时按图片中心居中仍会把浮层推出
   * 视口左右边界 —— 与文本选区那支同样夹紧到 `[half + 8, innerWidth - half - 8]`。
   */
  const left = Math.min(
    Math.max(rect.left + rect.width / 2, half + 8),
    Math.max(half + 8, window.innerWidth - half - 8),
  )
  // 上方优先（与文本选区同一判据）：图片贴近栏顶时，上方那点空间本来就落不下浮层，
  // 这时才翻到图片下方 —— 正是需求说的「上面溢出时再放到下面」。
  bubble.source = 'selection'
  bubble.left = left
  placeBubbleVertically(rect.top, rect.bottom)
  return true
}

/**
 * 光标是否停在**整篇正文的第一视觉行**。
 *
 * 三道判定缺一不可：
 *  1. 只能是折叠光标 —— 有选区时 ↑ 是「收起选区」，不该跳走；
 *  2. `index(0) === 0`：必须在第一个顶层块里。`depth === 0` 时不可能有文本光标，直接排除；
 *  3. `endOfTextblock('up')`：ProseMirror 的原生判定，按**视觉行**算而非按段算 ——
 *     段落折行成三行时，光标在第二行按 ↑ 仍返回 false，于是继续在段内上移。
 *
 * 最后再比一次纵坐标：首块内部可能还有更靠上的兄弟块（典型是 blockquote 里的
 * 第二段），那时上面两条都会通过，只有「光标顶边 ≈ 文档第一个内容位置的顶边」
 * 这一条能拦住它。
 */
function isAtBodyTop(): boolean {
  const instance = editor
  if (!instance || instance.isDestroyed) return false
  const { view } = instance
  // 输入法组字中：↑ 是选词手势，不属于正文导航。
  if (view.composing) return false
  const { selection } = view.state
  if (!selection.empty) return false
  const { $from } = selection
  if ($from.depth === 0 || $from.index(0) !== 0) return false
  if (!view.endOfTextblock('up')) return false
  const caret = view.coordsAtPos(selection.head)
  const top = view.coordsAtPos(1)
  if (!caret || !top) return false
  const lineHeight = caret.bottom - caret.top
  return caret.top - top.top <= lineHeight * 0.5
}

const saveShortcut = Extension.create({
  name: 'documentSaveShortcut',
  addKeyboardShortcuts() {
    return {
      // 保存由父级统一负责（防抖落库），这里只阻止浏览器默认的「保存网页」。
      'Mod-s': () => true,
    }
  },
})

/**
 * 正文首个视觉行按 ↑ → 把焦点交回标题框。
 *
 * 标题不是 ProseMirror 文档的一部分（它是独立的单值字段，见 `DocumentEditorPane`），
 * 编辑器自己跳不过去，所以只判定边界并 emit，真正的焦点转移由外层做。
 *
 * 返回 true 表示已处理：必须吞掉这次 ↑，否则光标会在文首原地不动、而焦点已经走了，
 * 下次点回正文还得重新定位。
 */
const titleBridge = Extension.create({
  name: 'documentTitleBridge',
  addKeyboardShortcuts() {
    return {
      ArrowUp: () => {
        if (props.readOnly) return false
        if (!isAtBodyTop()) return false
        emit('exit-to-title')
        return true
      },
    }
  },
})

/* ------------------------------------------------------------------- 检索 */

/**
 * 富文本检索高亮。
 *
 * 与源码模式同理：ProseMirror 也是虚拟渲染，DOM 里只有视口那一小段，
 * 因此必须用 inline decoration 而不是外层遍历 DOM。
 *
 * 实现放在插件里而不是直接改编辑器内容：装饰是「视图层」的东西，
 * 不会进入文档模型，也就不会被序列化回 Markdown（否则搜索会污染正文）。
 */
const searchPluginKey = new PluginKey('documentSearchHighlight')

const searchMatches: { from: number; to: number }[] = []

/** 命中数：只在检索时上报一次，避免每次重算装饰都触发父级更新。 */
function reportSearchCount(count: number) {
  emit('search-count', count)
}

/** 在文档纯文本中找出全部命中，并换算成 ProseMirror 的位置区间。 */
function recomputeSearch(instance: Editor): number {
  searchMatches.length = 0
  const query = (props.searchQuery ?? '').trim()
  if (!query) return 0

  const { doc } = instance.state
  const caseSensitive = Boolean(props.searchCaseSensitive)
  const needle = caseSensitive ? query : query.toLowerCase()

  doc.descendants((node, pos) => {
    // 只匹配文本节点：标题、表格、代码块内部同样是文本节点，会自然被覆盖。
    if (!node.isText || !node.text) return true
    const haystack = caseSensitive ? node.text : node.text.toLowerCase()
    let index = haystack.indexOf(needle)
    while (index !== -1) {
      // pos 是文本节点起点，+index 得到命中起点。
      searchMatches.push({ from: pos + index, to: pos + index + needle.length })
      if (searchMatches.length >= 2000) return false
      index = haystack.indexOf(needle, index + needle.length)
    }
    return true
  })

  return searchMatches.length
}

/** 由当前位置区间构造装饰集合。 */
function buildSearchDecorations(doc: Editor['state']['doc']): DecorationSet {
  if (!searchMatches.length) return DecorationSet.empty
  const activeIndex = props.searchActiveIndex ?? -1
  const decorations = searchMatches
    .filter((match) => match.from < match.to && match.to <= doc.content.size)
    .map((match, index) =>
      Decoration.inline(match.from, match.to, {
        class:
          index === activeIndex
            ? 'doc-search-hit doc-search-hit-active'
            : 'doc-search-hit',
      }),
    )
  return DecorationSet.create(doc, decorations)
}

function createSearchPlugin(): Plugin {
  return new Plugin({
    key: searchPluginKey,
    state: {
      init: () => DecorationSet.empty,
      // 每次事务都按「当前检索结果 + 最新文档」重建，撤销 / 编辑后命中不会错位。
      apply(_tr, _previous, _oldState, newState) {
        return buildSearchDecorations(newState.doc)
      },
    },
    props: {
      decorations(state) {
        return searchPluginKey.getState(state) as DecorationSet
      },
    },
  })
}

/**
 * 检索高亮扩展。
 *
 * TipTap 只接受它自己的 Extension 类型，裸插件要经 `addProseMirrorPlugins` 挂进去。
 * 装饰属于「视图层」，不会进入文档模型，因此不会被序列化回 Markdown
 * （否则搜索会污染正文，这是必须避开的）。
 */
const DocumentSearchHighlight = Extension.create({
  name: 'documentSearchHighlight',

  addProseMirrorPlugins() {
    return [createSearchPlugin()]
  },
})

/** 触发装饰重算：派发一个空事务即可让插件的 apply 跑一遍。 */
function refreshSearchDecorations(scroll = false) {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  instance.view.dispatch(instance.state.tr)
  if (scroll) void Promise.resolve().then(scrollToActiveMatch)
}

/**
 * 把当前命中滚到视口中间。
 *
 * 刻意**不**改动编辑器选区：搜索框此刻持有焦点，移动选区会把它抢走，
 * 用户就没法继续敲关键词了。
 */
function scrollToActiveMatch() {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  const match = searchMatches[props.searchActiveIndex ?? -1]
  if (!match) return
  let dom: { node: Node } | null = null
  try {
    dom = instance.view.domAtPos(match.from)
  } catch {
    return
  }
  const node = dom?.node
  const element =
    node instanceof HTMLElement ? node : node?.parentElement ?? null
  element?.scrollIntoView({ block: 'center' })
}

/** 重新检索并上报命中数。 */
function runSearch(options: { scroll?: boolean } = {}) {
  const instance = editor
  if (!instance || instance.isDestroyed) {
    reportSearchCount(0)
    return
  }
  reportSearchCount(recomputeSearch(instance))
  refreshSearchDecorations(options.scroll)
}

function serialize(): string | null {
  const instance = editor
  if (!instance || instance.isDestroyed) return null
  return getDocumentMarkdownManager().serialize(instance.state.doc.toJSON())
}

/* --------------------------------------------------------- 粘贴图片落盘并插入 */

/**
 * 把剪贴板里的图片存到本地后插进正文。
 *
 * 插入内容必须先经 `parseDocumentMarkdown` 转成 JSON 再交给 `insertContent`：
 * TipTap 的 `createNodeFromContent` 对**字符串**是按 HTML 解析的（`elementFromString` +
 * DOMParser），直接塞 `![a](b)` 这种 Markdown 字符串只会得到一段字面文本，不会变成图片。
 * 走与「打开文档」同一条解析链路（同一个 MarkdownManager），插入结果才与真源口径一致。
 *
 * 只取 doc 的 children 作为内容：`insertContent` 期待的是「内容」而不是一整个文档节点。
 *
 * 存入 `~/document-images` 的图最终序列化成 `![名字](forge-document-image://local/...)`，
 * 与源码模式（CodeMirror 那条链路）产出的片段完全一致 —— 两种模式切换时不会互相改写。
 */
async function insertClipboardImages(event: ClipboardEvent): Promise<void> {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  try {
    const results = await saveDocumentImagesFromClipboard(event)
    if (!results.length) return
    // 落盘是异步的：这期间可能已经换文档 / 组件卸载，旧实例不能再写。
    if (editor !== instance || instance.isDestroyed) return
    const parsed = parseDocumentMarkdown(documentImageMarkdownBlock(results))
    const content = Array.isArray(parsed.content) ? parsed.content : []
    if (!content.length) return
    instance.chain().focus().insertContent(content).run()
    showToast(
      t('document.imageSaved', {
        count: results.length,
        path: documentImageDirectoryLabel(results),
      }),
      'success',
    )
  } catch (error) {
    showToast(t('document.imageSaveFailed', { message: messageFromError(error) }), 'error')
  }
}

/** 与 App.vue / 文档助手同一套错误文案口径。 */
function messageFromError(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error || 'Unknown error')
}

/** 按 Kun 的方式创建编辑器：content 传 JSON，而非 markdown 字符串。 */
function createEditor(): void {
  if (editor || !hostRef.value) return
  if (!eligible.value) return
  editor = new Editor({
    element: hostRef.value,
    extensions: [...buildDocumentRichExtensions(), saveShortcut, titleBridge, DocumentSearchHighlight],
    content: parseDocumentMarkdown(props.value),
    editable: !props.readOnly,
    editorProps: {
      attributes: {
        class: 'document-rich-surface',
        spellcheck: 'false',
        'data-write-editor-mode': 'rich',
      },
      handleDOMEvents: {
        /**
         * ⌘/Ctrl+V 粘贴图片。
         *
         * 这里**必须**是 `handleDOMEvents`（DOM 层）而不是 TipTap 的 `editorProps.handlePaste`：
         * ProseMirror 的 paste 处理链根本不看剪贴板里的**文件**（它只读 text/plain 与
         * text/html，见其 editHandlers.paste），截图因此在默认路径上会被整条丢掉 ——
         * 既不会插入图片，也拿不到二进制。DOM 层能直接读到 `clipboardData.items`。
         *
         * 只拦「有图片」的粘贴：纯文本 / 富文本粘贴一律返回 false 交回编辑器，
         * 否则会把正常的复制粘贴也吞掉。
         *
         * 图片先落盘成真实文件（~/document-images），再把 Markdown 图片块插到光标处；
         * 正文里存的是 `forge-document-image://` 短地址，而不是一长串 base64。
         */
        paste(_view, domEvent) {
          const event = domEvent as ClipboardEvent
          // 只读（预览 / AI 生成中）时不动正文：既不接住、也不插入。
          if (props.readOnly) return false
          if (!clipboardHasImage(event.clipboardData)) return false
          event.preventDefault()
          void insertClipboardImages(event)
          return true
        },
        mousedown(_view, domEvent) {
          const event = domEvent as MouseEvent
          if (event.button !== 0) return false
          // 按下即收起浮层，拖选期间由 onSelectionUpdate 持续压制。
          pointerSelecting = true
          hideBubble()
          dismissBlockHandle()
          window.addEventListener('mouseup', onPointerUp, true)
          window.addEventListener('blur', onPointerUp)
          return false
        },
        /**
         * Escape 收起加号与它钉住的工具条。
         *
         * 只挂 `keydown`：ProseMirror 的 `handleKeyDown` 会被键盘快捷键抢在前面，
         * 而 Escape 在本编辑器里没有任何默认行为（撤销重做走 Mod-z），
         * 用 `handleDOMEvents` 能稳定收到。
         */
        keydown(_view, domEvent) {
          const event = domEvent as KeyboardEvent
          if (event.key !== 'Escape') return false
          if (!blockHandle.visible && !bubblePinnedToLine()) return false
          dismissBlockHandle()
          return false
        },
      },
      /**
       * 正文里的外链：单击交系统默认浏览器打开。
       *
       * 用 ProseMirror 的 `handleClick` 而不是自己监听 DOM click —— 它已经替我们做完了
       * 「防误触」判定：拖选（位移超过 4px）不会走到这里，
       * 因此不会出现「拖选经过链接，松手却弹出浏览器」。
       *
       * 但**双击必须自己挡**：ProseMirror 传进来的是 mouseup 事件，其 `detail` 即点击计数。
       * 当两下间隔略超它的 500ms 判定、而 Chrome 仍算作双击时，第二下会带着 `detail=2`
       * 走到这里 —— 那是「选词」手势，不该打开链接。与 `createExternalLinkHandlers`
       * 同一套判定，保持一致。
       *
       * 这里返回 true 表示事件已被处理（阻止默认的窗口内导航）。
       * 富文本是可编辑的：单击开链接，改链接地址走选中后的浮层（⌘K）。
       */
      handleClick(view, _pos, event) {
        if (event.button !== 0) return false
        // 双击 / 三击是选词、选段手势，放行给浏览器。
        if (event.detail !== 1) return false
        const target = event.target
        if (!(target instanceof Element)) return false
        const anchor = target.closest('a')
        if (!anchor || !view.dom.contains(anchor)) return false
        // getAttribute 而非 .href：后者会把相对地址补全成 file:// 形式。
        return openExternalHttpUrl(anchor.getAttribute('href'))
      },
    },
    onUpdate({ editor: instance }) {
      let markdown: string
      try {
        markdown = getDocumentMarkdownManager().serialize(instance.state.doc.toJSON())
      } catch {
        // 序列化失败时不要把半成品写进真源（宁可这次变更不落库）。
        return
      }
      lastEmitted = markdown
      emit('change', markdown)
    },
    onSelectionUpdate() {
      // 拖选进行中：浮层等松手再出现，否则会跟着指针漂移。
      if (pointerSelecting) {
        bubble.visible = false
        return
      }
      updateBubble()
      // 光标落在哪一行，哪一行左侧就浮出加号（见 updateBlockHandle 的说明）。
      updateBlockHandle()
    },
    onBlur() {
      // 点击浮层按钮会先触发 blur，所以延后一帧再判定，避免浮层「点不到」。
      window.setTimeout(() => {
        if (isInsideFloatingUi(document.activeElement)) return
        updateBubble()
        updateBlockHandle()
      }, 0)
    },
  })
  lastEmitted = props.value
  // 首帧就把加号摆好：打开文档时光标已经在文首，不该等到用户先动一次才出现。
  void Promise.resolve().then(updateBlockHandle)
}

/** 浮层按钮统一入口：不让按钮夺走选区。 */
function preventMousedown(event: MouseEvent): void {
  event.preventDefault()
}

/**
 * 指针松开：拖选结束，按最终选区定位并展示浮层。
 *
 * 用捕获阶段监听 window —— 指针可能在编辑器外松开（拖到侧栏或窗口外），
 * 挂在编辑器上会漏掉这种情况，浮层就会一直不出现。
 */
function onPointerUp(): void {
  if (!pointerSelecting) return
  pointerSelecting = false
  window.removeEventListener('mouseup', onPointerUp, true)
  window.removeEventListener('blur', onPointerUp)
  // 等 ProseMirror 把选区提交完再定位，否则量到的是上一帧的坐标。
  window.setTimeout(() => {
    updateBubble()
    /*
     * 加号也必须在这里复位。
     *
     * 按下时刚把它收起（见 handleDOMEvents.mousedown），而 `pointerSelecting` 为真
     * 期间 `onSelectionUpdate` 是**直接返回**的 —— 少了这一句，单击正文换一行后
     * 加号再也不会出现（只有键盘移动光标才回来），而「点哪一行、哪一行出现加号」
     * 正是这个功能的主体。
     */
    updateBlockHandle()
  }, 0)
}

/**
 * 正文滚动 → 收起浮层（而不是跟着选区重算位置）。
 *
 * 浮层是 `position: fixed` 的，一旦正文滚走，它会停在原地、把下面的正文盖住，
 * 而选区早已滑出视野。这里刻意选「收起」而非「跟随滚动」：
 *  - 选区此刻仍在，用户只是划过滚轮看一眼别处，再滚回来时按 `selectionUpdate`
 *    的既有约定重新浮出即可，不会丢内容；
 *  - 跟随重算则每次滚动都要量一次选区坐标，长文档连续滚动时是一串无谓的
 *    布局读取，还会让浮层跟着闪。
 *
 * 只在「确实滚动了」时才处理：横向滚动条（代码块、宽表格）与浮层自身的滚动
 * 不算，否则用户想在浮层里上下滚一下都会被误收。
 * 浮层挂在 body 上（Teleport），窗口级捕获监听能一并覆盖到它的滚动。
 */
function onAnyScroll(event: Event) {
  if (!bubble.visible && !linkOpen.value && !blockHandle.visible) return
  if (isInsideFloatingUi(event.target)) return
  /*
   * 加号是**视口坐标**的浮标，正文一滚它就不再对应原来那一行。
   *
   * 这里同样选「收起」而不是「跟着滚重算」：光标位置其实没变，重算会把加号重新挂到
   * 「光标那一行」的**新屏幕位置**上——看起来是加号跟着正文一起滑，但一旦用户滚过
   * 光标所在的位置，它又会瞬间跳回来。收起更可解释：用户滚回来（或再点一下正文）就回来。
   */
  dismissBlockHandle()
  hideBubble()
}

function runChain(action: (chain: ReturnType<Editor['chain']>) => void): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  // 按了格式化按钮：用户这一下不是在挑写作动作，AI 快捷菜单收起。
  closePresetMenu()
  instance.commands.focus()
  action(instance.chain() as ReturnType<Editor['chain']>)
  /*
   * 工具条被「+」钉住时，`updateBubble` 会直接短路（它只服务选区浮层），
   * 于是按钮高亮没人刷新 —— 刚点下的「加粗」不会亮起来。这里补一次取值，
   * 用的是与选区浮层同一份 `readDocumentFormatState`。
   */
  if (bubblePinnedToLine()) {
    applyBubbleFormatState()
    return
  }
  updateBubble()
}

const toggleBold = () => runChain((chain) => chain.toggleBold().run())
const toggleItalic = () => runChain((chain) => chain.toggleItalic().run())
const toggleStrike = () => runChain((chain) => chain.toggleStrike().run())
const toggleCode = () => runChain((chain) => chain.toggleCode().run())
const toggleHeading = (level: 1 | 2 | 3) =>
  runChain((chain) => chain.toggleHeading({ level }).run())
const toggleBullet = () => runChain((chain) => chain.toggleBulletList().run())
const toggleOrdered = () => runChain((chain) => chain.toggleOrderedList().run())
const toggleQuote = () => runChain((chain) => chain.toggleBlockquote().run())
const toggleCodeBlock = () => runChain((chain) => chain.toggleCodeBlock().run())
const clearFormat = () => runChain((chain) => chain.unsetAllMarks().clearNodes().run())

/* ------------------------------------------------------------------ 文字颜色 */

/**
 * 色板面板是否展开。
 *
 * 色板挂在格式化那一排**下面**（正常文档流，不是绝对定位）：它比「AI 快捷」菜单朴素，
 * 就是一行色点，展开时浮层长高一行是可接受的。既然长高了，位置必须重算 ——
 * 见 `reflowBubbleForSecondLayer`。
 *
 * 三块面板（链接输入 / AI 快捷 / 色板）互斥：同时开着两张会让「我刚点的到底是哪个」
 * 变得含糊，也把浮层撑成两三行。
 */
const colorPaletteOpen = ref(false)

/**
 * 选区当前的字色（`null` = 没有颜色 / 选区里颜色不唯一）。
 *
 * 直接从 Mark 的属性读，而不是并进 `readDocumentFormatState`：
 * 那份状态是**一组布尔开关**（加粗 / 斜体 / 列表…），而颜色是「取一个值」，
 * 硬塞进布尔表会让那个模块多一个只有一处用的回调参数，反而更难读。
 */
const activeTextColor = ref<string | null>(null)

/**
 * 色板是**浮层内部的第二层**，点浮层以外的地方就该收起 —— 与 AI 快捷菜单同一套判定
 * （捕获阶段 + 排除 `.doc-bubble` 内部）。浮层容器上的 `@mousedown` 只 preventDefault
 * 默认行为、不阻止冒泡，所以点色板里的圆点也会到达 document，判定必须按 `closest` 排除。
 */
let closeColorPaletteOnOutside: ((event: MouseEvent) => void) | null = null

function closeColorPalette(): void {
  const wasOpen = colorPaletteOpen.value
  colorPaletteOpen.value = false
  if (closeColorPaletteOnOutside) {
    document.removeEventListener('mousedown', closeColorPaletteOnOutside, true)
    closeColorPaletteOnOutside = null
  }
  // 只在「确实收起过」时重排：`hideBubble` 每次都会调到这里，无条件下标一个微任务
  // 会让「收起浮层」这条最常走的路径白白多排一次队。
  if (wasOpen) reflowBubbleForSecondLayer()
}

/**
 * 色板开合后重算浮层位置。
 *
 * 浮层是「上方优先」摆的（`placeBubbleVertically` 按**实测高度**判断放不放得下）：
 * 37px 的一行按钮放得下，长出一整行色板后（约 +2rem）就未必了 ——
 * 不重算的话，靠近正文顶部选中时色板会被顶出视口。
 *
 * 放在 `nextTick` 里而不是同步调用：此刻渲染还没提交，`offsetHeight` 量的仍是旧高度；
 * 也不用微任务 —— `nextTick` 保证 DOM 已按最新状态提交，量到的一定是「带/不带色板」的
 * 真实高度。
 */
function reflowBubbleForSecondLayer(): void {
  void nextTick(() => {
    // 被「+」钉住的那条浮层由 `bubblePinnedToLine()` 管理，`updateBubble` 会直接短路，
    // 它的位置本来就跟选区无关，不需要也不能重算。
    if (!bubble.visible || bubblePinnedToLine()) return
    updateBubble()
  })
}

function toggleColorPalette(): void {
  if (colorPaletteOpen.value) {
    closeColorPalette()
    return
  }
  // 三块面板互斥（见 colorPaletteOpen 的说明）。
  closeLink()
  closePresetMenu()
  colorPaletteOpen.value = true
  closeColorPaletteOnOutside = (event: MouseEvent) => {
    if (isInsideFloatingUi(event.target)) return
    closeColorPalette()
  }
  document.addEventListener('mousedown', closeColorPaletteOnOutside, true)
  reflowBubbleForSecondLayer()
}

/**
 * 给选区上色 / 换色。
 *
 * 走 `setMark` 而不是 `toggleMark`：色板里点同一色两次应当仍是那个颜色
 * （「再点一次取消」在颜色上反直觉 —— 用户想取消时点的是「无颜色」那一项）。
 *
 * **不用 `runChain`**：它会在最后同步调一次 `updateBubble()` 重算浮层位置，
 * 而这一刻色板刚被收起、DOM 还没重排，量到的仍是「带色板」的高度 ——
 * 浮层会先按高个子判一次（可能翻到选区下方）、再被 `closeColorPalette` 排的那次
 * 重排拉回来，肉眼看到的就是「点个颜色，工具条跳一下」。
 * 位置统一交给 `reflowBubbleForSecondLayer`（渲染提交后重算）。
 */
function commitTextColor(action: (chain: ReturnType<Editor['chain']>) => void): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  closePresetMenu()
  closeColorPalette()
  instance.commands.focus()
  action(instance.chain() as ReturnType<Editor['chain']>)
  // 被「+」钉住的那条浮层不走重排（见 reflowBubbleForSecondLayer），高亮得在这里补。
  if (bubblePinnedToLine()) applyBubbleFormatState()
}

function applyTextColor(color: string): void {
  const normalized = normalizeDocumentTextColor(color)
  if (!normalized) return
  commitTextColor((chain) => chain.setMark('textColor', { color: normalized }).run())
  activeTextColor.value = normalized
}

/** 去掉选区的字色（色板最左那一项）。 */
function removeTextColor(): void {
  commitTextColor((chain) => chain.unsetMark('textColor').run())
  activeTextColor.value = null
}

/** 插入分割线：选区被替换为一条水平线（与云文档一致）。 */
const insertDivider = () => runChain((chain) => chain.setHorizontalRule().run())

/* ------------------------------------------------------------ 图片：水平位置 */

/**
 * 把选中图片的水平位置改到 `align`（左 / 中 / 右）。
 *
 * 三个按钮是**互斥**的选择，不是开关：点「中」就居中，再点一次仍是居中 ——
 * 用户在这三个里做的是一次「选一个」的判断，来回切（再点一次变回左）只会让人
 * 误以为点没生效。
 *
 * 左对齐写 `null` 而不是 `'left'`：Markdown 里「没写 align」就是左对齐，两者语义相同，
 * 但写 `'left'` 会让每一篇点过左对齐的文档都多出一段 `align=left` 的噪声
 * （见 `document-image-node.ts` 的 `align` 属性说明）。
 *
 * 与格式化那一排一样走 `setNodeMarkup` 而不是 `updateAttributes` 命令：后者按**选区**
 * 工作，而图片是原子节点、选区即节点本身，两者的结果相同，但直接按位置写更明确 ——
 * 这个位置来自 `selectedImage.pos`，正是此刻被选中的那张图。
 */
function setImageAlign(align: DocumentImageAlign): void {
  const instance = editor
  if (!instance || instance.isDestroyed || props.readOnly) return
  if (!refreshSelectedImage()) return
  const { state, view } = instance
  const node = state.doc.nodeAt(selectedImage.pos)
  if (!node || node.type.name !== 'image') return
  const next = align === 'left' ? null : align
  if (normalizeImageAlign(node.attrs?.align) === next) return
  view.dispatch(state.tr.setNodeMarkup(selectedImage.pos, undefined, { ...node.attrs, align: next }))
  // 位置改了，工具条随之对齐到图片新的位置（宽度未变，但横向中心变了）。
  updateBubble()
}

const setImageAlignLeft = () => setImageAlign('left')
const setImageAlignCenter = () => setImageAlign('center')
const setImageAlignRight = () => setImageAlign('right')

/* ------------------------------------------------- 预制写作提示词（交给助手） */

/** 浮层上的动作名与会话记录标题共用同一份 i18n 文案。 */
const writingPresets = DOCUMENT_WRITING_PRESETS

/** 会话记录里显示的提问：动作名 + 选中的原文（正文里看到的就是用户选的那段）。 */
function writingPresetRecord(presetLabel: string, selection: string): string {
  return [
    `【${presetLabel}】`,
    '',
    selection.length > 600 ? `${selection.slice(0, 600)}…` : selection,
  ].join('\n')
}

/**
 * 选区此刻**仍然有效**，所以这里直接取原文，并保留缩进（只裁掉首尾换行）：
 * 多行选中常用于代码块或列表，逐行 trim 会把结构压平。
 */
function currentSelectionText(): string {
  const instance = editor
  if (!instance || instance.isDestroyed) return ''
  const { from, to } = instance.state.selection
  if (from === to) {
    return instance.state.doc.textBetween(0, instance.state.doc.content.size, '\n', '\n').trim()
  }
  return instance.state.doc.textBetween(from, to, '\n', '\n').replace(/^\n+|\n+$/g, '')
}

function runWritingPreset(key: string): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  const preset = writingPresets.find((item) => item.key === key)
  if (!preset) return
  const selection = currentSelectionText()
  if (!selection.trim()) return
  const label = t(`document.${preset.labelKey}`)
  // 指令已交给助手，浮层收回：留着它会一直悬在正文上，且此时用户已不需要格式化。
  hideBubble()
  emit('writing-preset', {
    key,
    selection,
    prompt: preset.buildPrompt(selection),
    recordContent: writingPresetRecord(label, selection),
  })
}

/* ----------------------------------------- 添加到 AI 会话（只入输入框，不发送） */

/** 一~三级标题的层级；其它节点（含 h4+ 标题）返回 0，不参与「位置」路径。 */
function headingLevel(node: { type: { name: string }; attrs: Record<string, unknown> }): 1 | 2 | 3 | 0 {
  if (node.type.name !== 'heading') return 0
  const level = Number(node.attrs.level)
  return level === 1 || level === 2 || level === 3 ? level : 0
}

/**
 * 选段所在的小节路径：「概述 › 交互流程」（文档在选段之前没有任何一~三级标题时为空串，
 * 此时界面不显示「位置：」那一行）。
 *
 * 直接读**编辑器的文档**，而不是复用左侧大纲的 Markdown 解析结果：大纲给的是
 * 「源码行号」，而选区给的是「文档位置」，两者之间还隔着「一行 = 一个块」的假设 ——
 * 空行、列表项、块引用都会让这个假设不成立，换算出来的行号会整体偏移。
 * 文档里本来就是块级节点，`doc.resolve(from).index(0)` 拿到的就是选段所在的块，
 * 按块往回找标题既准确又不需要任何换算（围栏代码块里的 `#` 自然也不是标题节点）。
 *
 * 路径按「整条链」维护：遇到新标题就把该层级之后的全部清掉（`path.length = level - 1`），
 * 因此 h3 选段只会带出它所属的 h1、h2，不会把上一节的标题混进来。
 */
function selectionLocation(from: number): string {
  const instance = editor
  if (!instance || instance.isDestroyed) return ''
  const doc = instance.state.doc
  if (!doc.childCount) return ''
  const $pos = doc.resolve(Math.min(Math.max(from, 1), doc.content.size))
  const index = Math.min(
    Math.max($pos.depth > 0 ? $pos.index(0) : 0, 0),
    doc.childCount - 1,
  )
  const path: string[] = []
  for (let i = 0; i <= index; i += 1) {
    const child = doc.child(i)
    const level = headingLevel(child)
    if (!level) continue
    path.length = level - 1
    path[level - 1] = child.textContent
  }
  return path.filter((part) => part).join(' › ')
}

/**
 * 「添加到 AI 会话」：把选段原文 + 它所在的位置放进右侧助手的输入框。
 *
 * 刻意**不发请求**：这条是给用户自己接着提问用的（引用一段话，再问「这里为什么」
 * 「改成什么更好」）。与上面那排预制提示词（点一下即执行）是两种交互，因此
 * 分成两个事件、两套载荷，而不是在同一个动作里加开关。
 */
function addSelectionToChat(): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  const selection = currentSelectionText()
  if (!selection.trim()) return
  const { from } = instance.state.selection
  const location = selectionLocation(from)
  hideBubble()
  emit('add-selection-to-chat', { selection, location })
}

/** 行内链接：用浮层输入，避免 Electron 下不可用的原生 prompt。 */
function closeLink(): void {
  linkOpen.value = false
}

function openLink(): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  // 链接输入与 AI 快捷菜单 / 色板是同一块地方的两个用途：开一个就收起另两个。
  closePresetMenu()
  closeColorPalette()
  linkDraft.value = String(instance.getAttributes('link').href ?? '')
  linkOpen.value = true
  void Promise.resolve().then(() => linkInputRef.value?.focus())
}

function confirmLink(): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  const href = linkDraft.value.trim()
  linkOpen.value = false
  instance
    .chain()
    .focus()
    .extendMarkRange('link')
    .setLink(href ? { href } : { href: '' })
    .run()
  updateBubble()
}

function removeLink(): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  linkOpen.value = false
  instance.chain().focus().extendMarkRange('link').unsetLink().run()
  updateBubble()
}

onMounted(() => {
  createEditor()
  /*
   * 组件**全新挂载**时，若搜索条已开着且有关键词，必须补一次检索。
   *
   * `watch([eligible, value], { immediate: true })` 在 setup 期就跑了，那时
   * `hostRef` 还是 null，`createEditor()` 直接返回；而它后续只在
   * 「内容/门禁变化」时才会再触发，因此这条路径下没有任何东西去检索 ——
   * 表现是「在仅预览或源码模式里搜好词，切到富文本后计数与高亮全部消失」
   * （源码编辑器在挂载时会重建检索状态，两边行为不一致）。
   */
  if ((props.searchQuery ?? '').trim()) runSearch()
  window.addEventListener('resize', refreshBubblePositions)
  // 正文一滚就收起浮层；与主进程的滚动监听同一套判定（见 onAnyScroll）。
  window.addEventListener('scroll', onAnyScroll, true)
})

onBeforeUnmount(() => {
  cancelFidelityAudit()
  editor?.destroy()
  editor = null
  window.removeEventListener('resize', refreshBubblePositions)
  window.removeEventListener('scroll', onAnyScroll, true)
  window.removeEventListener('mouseup', onPointerUp, true)
  window.removeEventListener('blur', onPointerUp)
  closePresetMenu()
  closeColorPalette()
  detachBlockHandleOutsideClose()
})

/**
 * 门禁复核。
 *
 * 三种情况，两种时机：
 *
 *  - **外部整体回灌**（AI 应用 / 应用到文档 / 导入 / 换文档）：立刻求值。此刻只有
 *    一份新内容，没有「输入中间态」可言，而且必须马上知道该挂富文本还是源码。
 *  - **本编辑器自己的回声**（逐字输入、格式化）：延后到输入停顿再算。这正是原来
 *    每键付 39ms 的那条路径 —— 内容由 `emit('change')` 同步写进真源，模式判定晚
 *    180ms 不影响任何数据完整性（见 `auditFidelityNow` 上方说明）。
 *
 * 判定「是不是自己的回声」用 `lastEmitted`：`onUpdate` 里刚把它设成自己发出去的那份，
 * 因此回声必然严格相等。外部回灌的内容只有在与上一份完全相同时才会被当成回声 ——
 * 而那时审计结果本来也不会变（纯函数 + 同一输入）。
 */
watch(
  () => [eligible.value, props.value, props.documentEpoch] as const,
  ([isEligible, value, epoch], previous) => {
    /*
     * 换文档（周期代号变化）与外部回灌必须立刻复算；自己的回声延后。
     * 首次执行（previous 为 undefined）等价于「整体回灌」，立刻算。
     */
    const epochChanged = !previous || previous[2] !== epoch
    if (epochChanged || value !== lastEmitted) auditFidelityNow()
    else scheduleFidelityAudit()

    if (!isEligible || editor) return
    createEditor()
    // 编辑器是刚建的：如果搜索条已经开着（含关键词），补一次检索，
    // 否则「在源码模式搜完 → 修好文档切回富文本」会丢掉高亮。
    if ((props.searchQuery ?? '').trim()) runSearch()
  },
  { immediate: true },
)

watch(
  () => props.readOnly,
  (readOnly) => {
    editor?.setEditable(!readOnly)
    if (readOnly) {
      hideBubble()
      dismissBlockHandle()
    } else {
      updateBlockHandle()
    }
  },
)

/**
 * 外部内容回灌（AI 应用 / 换文档 / 打开另一篇）。
 *
 * 只回灌「不是自己刚发出去的那份」：否则每次按键都会触发一次 setContent，
 * 光标会被重置到开头，表现成「打字时反复跳到前面」。
 */
watch(
  () => [props.value, props.documentEpoch] as const,
  ([next, epoch], previous) => {
    const instance = editor
    if (!instance || instance.isDestroyed) return
    if (!eligible.value) return
    const epochChanged = previous ? previous[1] !== epoch : false
    if (!epochChanged && (next === lastEmitted || next === serialize())) return
    // 与门禁那条 watch 同理：现在拿到了新的真源，模式判定要跟着更新。
    auditFidelityNow()
    instance.commands.setContent(parseDocumentMarkdown(next))
    lastEmitted = next
    // 正文整体换掉后，之前算出的命中位置全部失效，必须重算。
    runSearch()
    /*
     * 正文整体换掉后，光标所在行也变了（`setContent` 会把光标放到文首），
     * 必须重新摆放加号 —— `setContent` 不触发 `selectionUpdate`，
     * 少了这一句，「AI 应用到文档 / 撤销到某个快照」之后加号会留在旧行上。
     */
    updateBlockHandle()
  },
)

/* --------------------------------------------------------- 搜索条件同步 */

// 关键词 / 大小写开关变化 → 重新检索，并把第一个命中带进视野。
watch(
  () => [props.searchQuery ?? '', Boolean(props.searchCaseSensitive)] as const,
  () => runSearch({ scroll: Boolean((props.searchQuery ?? '').trim()) }),
)

// 上一个 / 下一个命中 → 只重绘装饰并滚动，不重新检索。
watch(
  () => props.searchActiveIndex,
  () => refreshSearchDecorations(true),
)

/* --------------------------------------------------------------- 对外动作 */

function focus(): void {
  editor?.commands.focus()
  // 聚焦后光标会落到某个块里，加号随之出现（聚焦本身不触发 selectionUpdate）。
  updateBlockHandle()
}

/**
 * 聚焦并把光标放到**正文开头** —— 从标题框按 Enter / ↓ 进来时用。
 *
 * 与 `focus()` 的区别只在落点：`focus()` 交给编辑器决定（默认回到上次位置），
 * 而「从标题往下一行走」预期是进入正文的第一行，不是跳回上次编辑处。
 */
function focusStart(): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  instance.commands.focus('start')
  updateBlockHandle()
}

/** 整体替换（AI「应用到文档」）。 */
function setMarkdown(next: string): void {
  const instance = editor
  if (!instance || instance.isDestroyed) return
  instance.commands.setContent(parseDocumentMarkdown(next))
  lastEmitted = next
  // 与上面那条 watch 同理：`setContent` 后光标在文首，加号必须跟着复位。
  updateBlockHandle()
}

/**
 * 让父级用统一入口把 Markdown 送回编辑器，保持「真源唯一」。
 * 返回是否真的写入了（不合格 / 未创建时返回 false）。
 */
function syncFromMarkdown(next: string): boolean {
  const instance = editor
  if (!instance || instance.isDestroyed) return false
  if (next === serialize()) return true
  instance.commands.setContent(parseDocumentMarkdown(next))
  lastEmitted = next
  updateBlockHandle()
  return true
}

defineExpose({ focus, focusStart, setMarkdown, syncFromMarkdown, eligible })
</script>

<template>
  <div class="document-rich-host">
    <div v-show="eligible" ref="hostRef" class="document-rich-content" />
    <p v-if="!eligible" class="doc-empty-hint">
      这篇文档包含富文本模式无法无损表达的语法，已切换到源码编辑。
    </p>

    <!-- 选中浮层：Kun 的极简交互，没有常驻工具条 -->
    <Teleport to="body">
      <!--
        行首「+」：光标所在行的块手柄。

        与浮层挂在**同一层**（都 Teleport 到 body）而不是留在宿主内部：宿主在
        `.doc-editor-body` 这个滚动容器里，留在这里会被 `overflow-y: auto` 裁出一条边
        （加号本来就贴在正文左缘之外，正好落在裁剪线上）。挂 body 后它也是一个
        `position: fixed` 的浮标，与浮层共用同一套视口坐标，不必再算滚动量的换算。
      -->
      <button
        v-if="blockHandle.visible"
        type="button"
        class="doc-block-handle"
        data-search-ignore
        :style="{
          left: `${blockHandle.left}px`,
          top: `${blockHandle.top}px`,
        }"
        :title="t('document.blockHandleHint')"
        :aria-label="t('document.blockHandleHint')"
        :aria-expanded="bubblePinnedToLine() ? 'true' : 'false'"
        @mousedown="preventMousedown"
        @click="toggleBlockHandle"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M8 3.4v9.2M3.4 8h9.2" />
        </svg>
      </button>

      <div
        v-if="bubble.visible"
        class="doc-bubble"
        :class="{ 'is-below': bubble.below }"
        :style="{
          left: `${bubble.left}px`,
          top: `${bubble.top}px`,
        }"
        @mousedown="preventMousedown"
      >
        <!--
          图片工具条：选中图片时**替换**掉下面那一排格式化按钮。
          两排共用一个浮层（同一个 `.doc-bubble` 容器与定位），所以切换时位置不跳；
          用 `v-if` / `v-else` 而不是两个都渲染再隐藏 —— 同时存在于 DOM 里的话，
          未选中的那一排里的 `title` / `aria-*` 也会被读屏软件念出来。
        -->
        <div v-if="imageSelected()" class="doc-bubble-row">
          <button
            type="button"
            class="doc-bubble-btn"
            :class="{ active: selectedImage.align === null || selectedImage.align === 'left' }"
            :title="t('document.imageAlignLeft')"
            :aria-label="t('document.imageAlignLeft')"
            :aria-pressed="selectedImage.align === null || selectedImage.align === 'left' ? 'true' : 'false'"
            @click="setImageAlignLeft"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.6 3.4h10.8" />
              <path d="M2.6 6.9h6.4" />
              <path d="M2.6 10.4h8.8" />
            </svg>
          </button>
          <button
            type="button"
            class="doc-bubble-btn"
            :class="{ active: selectedImage.align === 'center' }"
            :title="t('document.imageAlignCenter')"
            :aria-label="t('document.imageAlignCenter')"
            :aria-pressed="selectedImage.align === 'center' ? 'true' : 'false'"
            @click="setImageAlignCenter"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.6 3.4h10.8" />
              <path d="M4.8 6.9h6.4" />
              <path d="M3.6 10.4h8.8" />
            </svg>
          </button>
          <button
            type="button"
            class="doc-bubble-btn"
            :class="{ active: selectedImage.align === 'right' }"
            :title="t('document.imageAlignRight')"
            :aria-label="t('document.imageAlignRight')"
            :aria-pressed="selectedImage.align === 'right' ? 'true' : 'false'"
            @click="setImageAlignRight"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.6 3.4h10.8" />
              <path d="M7 6.9h6.4" />
              <path d="M4.6 10.4h8.8" />
            </svg>
          </button>
        </div>

        <div v-else class="doc-bubble-row">
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.heading === 1 }" :title="t('document.toolbarH1')" @click="toggleHeading(1)"><span class="doc-bubble-glyph">H1</span></button>
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.heading === 2 }" :title="t('document.toolbarH2')" @click="toggleHeading(2)"><span class="doc-bubble-glyph">H2</span></button>
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.heading === 3 }" :title="t('document.toolbarH3')" @click="toggleHeading(3)"><span class="doc-bubble-glyph">H3</span></button>
          <span class="doc-bubble-sep"></span>
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.bold }" :title="t('document.toolbarBold')" @click="toggleBold"><span class="doc-bubble-glyph doc-bubble-glyph-bold">B</span></button>
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.italic }" :title="t('document.toolbarItalic')" @click="toggleItalic"><span class="doc-bubble-glyph doc-bubble-glyph-italic">I</span></button>
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.strike }" :title="t('document.toolbarStrike')" @click="toggleStrike"><span class="doc-bubble-glyph doc-bubble-glyph-strike">S</span></button>
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.code }" :title="t('document.toolbarCode')" @click="toggleCode"><span class="doc-bubble-glyph">&lt;/&gt;</span></button>
          <!--
            文字颜色：按钮上那枚「A」下面的横条就是**当前颜色**（无颜色时用正文色），
            所以不看色板也知道这段字是什么色。点开后色板出现在浮层里这一排的下面
            （见模板末尾），浮层随之长高一行、位置由 `reflowBubbleForSecondLayer` 重算。
          -->
          <button
            type="button"
            class="doc-bubble-btn doc-bubble-color-btn"
            :class="{ active: colorPaletteOpen }"
            :title="t('document.toolbarColor')"
            :aria-label="t('document.toolbarColor')"
            :aria-expanded="colorPaletteOpen ? 'true' : 'false'"
            @click="toggleColorPalette"
          >
            <span class="doc-bubble-glyph doc-bubble-glyph-color">A</span>
            <span
              class="doc-bubble-color-bar"
              :style="{ background: activeTextColor ?? 'currentColor' }"
            ></span>
          </button>
          <button type="button" class="doc-bubble-btn" :class="{ active: linkOpen }" :title="t('document.toolbarLink')" @click="openLink">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.4 9.6a2.4 2.4 0 0 1 0-3.4l1.8-1.8a2.4 2.4 0 0 1 3.4 3.4l-.9.9" /><path d="M9.6 6.4a2.4 2.4 0 0 1 0 3.4l-1.8 1.8a2.4 2.4 0 0 1-3.4-3.4l.9-.9" /></svg>
          </button>
          <span class="doc-bubble-sep"></span>
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.bullet }" :title="t('document.toolbarBullet')" @click="toggleBullet">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.4 4.4h7M6.4 8h7M6.4 11.6h7" /><circle cx="3.2" cy="4.4" r="1" /><circle cx="3.2" cy="8" r="1" /><circle cx="3.2" cy="11.6" r="1" /></svg>
          </button>
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.ordered }" :title="t('document.toolbarOrdered')" @click="toggleOrdered">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.4 4.4h7M6.4 8h7M6.4 11.6h7" /><path d="M2.4 3.2h1v2.4M2.4 7.2c.9-.6 1.4 0 1.4.7 0 .9-1.4 1.3-1.4 2.1h1.5M2.4 11.4h1.2c.7 0 1 .4 1 .8s-.4.8-1 .8h-.3" /></svg>
          </button>
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.quote }" :title="t('document.toolbarQuote')" @click="toggleQuote">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.6v8.8" /><path d="M6.2 5.4h7M6.2 8h7M6.2 10.6h4.4" /></svg>
          </button>
          <button type="button" class="doc-bubble-btn" :class="{ active: bubble.codeBlock }" :title="t('document.toolbarCode') + ' 块'" @click="toggleCodeBlock">
            <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.4" y="3.2" width="11.2" height="9.6" rx="1.6" /><path d="M6.4 6.6 4.8 8l1.6 1.4M9.6 6.6 11.2 8 9.6 9.4" /></svg>
          </button>
          <button type="button" class="doc-bubble-btn" :title="t('document.toolbarDivider')" @click="insertDivider">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.6 8h10.8" /><path d="M5 4.6h6M5 11.4h6" opacity="0.5" /></svg>
          </button>
          <button type="button" class="doc-bubble-btn" :title="t('document.clearFormat')" @click="clearFormat">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.6 3.4h7M10 3.4 7.6 12.6" /><path d="M2.4 6.6h4.4M4.6 6.6l-1.6 6" /></svg>
          </button>
          <span class="doc-bubble-sep"></span>
          <!--
            「AI 快捷」：写作动作的入口，**竖排菜单**的触发器（与图 2 的技能列表同构）。

            以前这一排动作是直接铺在浮层里的（8 枚胶囊横向排列），浮层因此变成两行高，
            盖在选区上方的正文就更多了。收进竖排菜单后，浮层只剩一行格式化按钮，
            动作仍是一次点击就执行 —— 只是多了一次「展开菜单」的开合。

            `v-if` 里排除「点 + 钉在行上」这一支：这排动作的输入是**选中的那段原文**
            （`currentSelectionText` 在没有选区时会退化成整篇文档），而点加号时正文里
            没有选区 —— 留着它就会出现「点一下『润色』，整篇文档被丢给助手」。
          -->
          <button
            v-if="!bubblePinnedToLine()"
            type="button"
            class="doc-bubble-quick-toggle"
            :class="{ active: presetMenuOpen }"
            :aria-expanded="presetMenuOpen ? 'true' : 'false'"
            :title="t('document.writingPresetsToggleHint')"
            @click="togglePresetMenu"
          >
            <span>{{ t('document.writingPresets') }}</span>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.4 6.4 8 10l3.6-3.6" /></svg>
          </button>
        </div>

        <!--
          写作动作菜单：**竖排**（每项一枚图标 + 动作名）。
          `is-up` 决定向上还是向下展开 —— 默认向下（满高 8 项），只有下方摆不下整张菜单时
          才在 togglePresetMenu 里翻成向上。
          `max-height` 由 togglePresetMenu 按**实际采用那一侧**的余量给：
          够就满高、不够才让菜单自己滚动。
          绝对定位：展开 / 收起不改变浮层自身尺寸，横线位置不会跟着跳。
        -->
        <div
          v-if="presetMenuOpen"
          class="doc-bubble-menu"
          :class="{ 'is-up': presetMenuUp }"
          :style="{ maxHeight: `${presetMenuSpace}px` }"
        >
          <button
            type="button"
            class="doc-bubble-menu-item"
            :title="t('document.selectionAddToChatHint')"
            @click="addSelectionToChat"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.6v8.8" /><path d="M6.2 5.4h7M6.2 8h7M6.2 10.6h4.4" /></svg>
            <span>{{ t('document.selectionAddToChat') }}</span>
          </button>
          <span class="doc-bubble-menu-sep"></span>
          <button
            v-for="preset in writingPresets"
            :key="preset.key"
            type="button"
            class="doc-bubble-menu-item"
            :title="t('document.writingPresetHint')"
            @click="runWritingPreset(preset.key)"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 2.2 9.1 4.7l2.5 1.1-2.5 1.1L8 9.4 6.9 6.9 4.4 5.8l2.5-1.1Z" />
              <path d="M11.6 10.2l.5 1.1 1.1.5-1.1.5-.5 1.1-.5-1.1-1.1-.5 1.1-.5Z" />
            </svg>
            <span>{{ t(`document.${preset.labelKey}`) }}</span>
          </button>
        </div>

        <div v-if="linkOpen" class="doc-bubble-link">
          <input
            ref="linkInputRef"
            v-model="linkDraft"
            class="doc-bubble-link-input"
            :placeholder="t('document.linkPlaceholder')"
            @keydown.enter.prevent="confirmLink"
            @keydown.esc.prevent="linkOpen = false"
          />
          <button type="button" class="doc-bubble-link-ok" @click="confirmLink">✓</button>
          <button type="button" class="doc-bubble-link-off" @click="removeLink">✕</button>
        </div>

        <!--
          色板：与链接输入同样挂在格式化那一排**下方**（浮层内第二层），
          因此按钮行本身不重排 —— 打开色板时，「加粗 / 斜体」这些按钮不会移位，
          用户的指针不会在点击前后对不上。

          「无颜色」放在最前且用斜线图标，而不是一个白色圆点：浅色圆点在白底浮层上
          几乎看不见，而「取消颜色」恰恰是最常被找的那一项。
        -->
        <div v-if="colorPaletteOpen && !imageSelected()" class="doc-bubble-color-panel">
          <button
            type="button"
            class="doc-bubble-swatch doc-bubble-swatch-none"
            :class="{ active: !activeTextColor }"
            :title="t('document.textColorNone')"
            :aria-label="t('document.textColorNone')"
            @click="removeTextColor"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13 13 3" /></svg>
          </button>
          <button
            v-for="option in DOCUMENT_TEXT_COLORS"
            :key="option.value"
            type="button"
            class="doc-bubble-swatch"
            :class="{ active: activeTextColor === option.value }"
            :style="{ '--swatch-color': option.value }"
            :title="t(`document.${option.labelKey}`)"
            :aria-label="t(`document.${option.labelKey}`)"
            :aria-pressed="activeTextColor === option.value ? 'true' : 'false'"
            @click="applyTextColor(option.value)"
          >
            <span class="doc-bubble-swatch-dot" :style="{ background: option.value }"></span>
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
/**
 * 源码编辑模式 —— 对齐 Kun（deepseek-kun）Work 模块的 CodeMirror 6 源码编辑器。
 *
 * 与 Kun 的 `buildEditorTheme('source')` 一致：等宽字体、透明背景、
 * 只在当前行显示活动行底色；正文宽度交给外层容器控制。
 *
 * **行号槽是个刻意的例外**：Kun 的源码主题把 `.cm-gutters` 整个藏掉（`display: none`），
 * 这里改为显示行号（见 `buildExtensions` 与主题里的 `.cm-gutters`）—— 源码模式是三
 * 种模式中唯一「按行阅读」的一种，行号是它与富文本 / 仅预览之间最主要的导航差异。
 *
 * 另外承载 ⌘/Ctrl+F 的检索：CodeMirror 是虚拟渲染（DOM 里只有视口那一段），
 * 所以命中高亮必须走 Decoration，而不能在外层遍历 DOM。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Compartment, EditorState, RangeSetBuilder, StateEffect, type Extension } from '@codemirror/state'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { bracketMatching, indentOnInput } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  type KeyBinding,
  lineNumbers,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view'
import { useToast } from '@/composables/useToast'
import {
  clipboardHasImage,
  documentImageDirectoryLabel,
  documentImageMarkdownBlock,
  saveDocumentImagesFromClipboard,
} from '@/utils/document-images'

const props = defineProps<{
  value: string
  readOnly?: boolean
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
   * 光标在正文**首个视觉行**上按 ↑：请求把焦点交回标题框。
   *
   * 标题不是 CodeMirror 文档的一部分（它是外层独立的单值字段），
   * 本组件只判定边界并把意图转出去。
   */
  'exit-to-title': []
}>()

const hostRef = ref<HTMLElement | null>(null)
let view: EditorView | null = null
/** 已在编辑器内的文本；用于区分「外部回灌」与「自己的回声」。 */
let current = props.value

const { t } = useI18n({ useScope: 'global' })
const { show: showToast } = useToast()

/** 只读开关用 Compartment 承载：切换时不重建文档，光标与撤销历史都保留。 */
const readOnlyCompartment = new Compartment()

/* ------------------------------------------------------------------- 检索 */

/**
 * 命中位置（文档字符偏移），按升序排列。
 *
 * 放在组件作用域而不是插件实例上：插件实例由 CodeMirror 托管，
 * 检索结果却来自外部的搜索框，两者用这份共享状态衔接最直接。
 */
let searchMatches: number[] = []

/** 命中区间的长度，用于 active 高亮的范围。 */
const activeMark = Decoration.mark({ class: 'doc-search-hit-active' })
const normalMark = Decoration.mark({ class: 'doc-search-hit' })

function findMatches(doc: string, query: string, caseSensitive: boolean): number[] {
  if (!query) return []
  const haystack = caseSensitive ? doc : doc.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()
  const positions: number[] = []
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    positions.push(index)
    if (positions.length >= 2000) break
    index = haystack.indexOf(needle, index + needle.length)
  }
  return positions
}

/**
 * 检索装饰插件。
 *
 * 命中高亮必须走 CodeMirror 的 Decoration：编辑器是虚拟渲染（DOM 里只有视口那段），
 * 在外层遍历 DOM 会漏掉绝大多数命中。
 *
 * 每次检索都 dispatch 一个 `setSearchEffect` 事务来触发重算 —— 检索结果来自外部
 * 搜索框，不经过编辑器自己的状态，没有这个信号 `update()` 不会跑。
 */
const setSearchEffect = StateEffect.define<void>()

const searchHighlighter = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet

    constructor(view: EditorView) {
      this.decorations = buildDecorations(view)
    }

    update(update: ViewUpdate) {
      const searchChanged = update.transactions.some((transaction) =>
        transaction.effects.some((effect) => effect.is(setSearchEffect)),
      )
      // 文档变化（用户继续输入）也要重算，否则命中会错位。
      if (searchChanged || update.docChanged) {
        this.decorations = buildDecorations(update.view)
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
)

function buildDecorations(editorView: EditorView): DecorationSet {
  // 必须用**去掉首尾空白**后的长度：检索也是按 trim 后的关键词做的，
  // 用原始 prop 长度会在关键词带空格时把高亮拉宽。
  const queryLength = (props.searchQuery ?? '').trim().length
  if (!searchMatches.length || !queryLength) return Decoration.none

  const docLength = editorView.state.doc.length
  const builder = new RangeSetBuilder<Decoration>()
  const activeIndex = props.searchActiveIndex ?? -1

  searchMatches.forEach((start, index) => {
    const from = Math.min(start, docLength)
    const to = Math.min(start + queryLength, docLength)
    if (from >= to) return
    builder.add(from, to, index === activeIndex ? activeMark : normalMark)
  })

  return builder.finish()
}

/** 把当前命中滚到视口中间；光标不动，避免抢走用户的编辑位置。 */
function scrollToActiveMatch(): void {
  const instance = view
  if (!instance) return
  const position = searchMatches[props.searchActiveIndex ?? -1]
  if (position === undefined) return
  instance.dispatch({
    effects: EditorView.scrollIntoView(position, { y: 'center', yMargin: 40 }),
  })
}

function rebuildSearchState(): void {
  view?.dispatch({ effects: setSearchEffect.of() })
}

/** 重新检索：按当前关键词重算命中，并上报计数。 */
function refreshSearch(options: { scroll?: boolean } = {}): void {
  const query = props.searchQuery?.trim() ?? ''
  const instance = view
  if (!instance) {
    searchMatches = []
    emit('search-count', 0)
    return
  }

  searchMatches = findMatches(instance.state.doc.toString(), query, Boolean(props.searchCaseSensitive))
  rebuildSearchState()
  emit('search-count', searchMatches.length)

  if (options.scroll) void Promise.resolve().then(scrollToActiveMatch)
}

/* ------------------------------------------------------------------- 主题 */

const theme = EditorView.theme({
  '&': {
    height: '100%',
    minWidth: '0',
    minHeight: '0',
    color: 'var(--text)',
    backgroundColor: 'transparent',
    fontFamily: "'JetBrains Mono', 'SF Mono', 'Fira Code', Consolas, monospace",
    // 字号由外层 .doc-surface 的缩放变量决定（此处不再硬编码，否则缩放无效）。
    fontSize: 'inherit',
    /*
     * 去掉聚焦时的边框。
     *
     * CodeMirror 的基础主题带了一条 `.cm-editor.cm-focused { outline: 1px dotted #212121 }`
     * （见 @codemirror/view 的 baseTheme），它权重最低、一直都在生效，所以点击正文
     * 就会浮出一圈虚线框。基础主题用的是「类 + `.cm-focused`」两段权重，单写根选择器
     * 压不住，必须同样带上状态类；另外浏览器对可聚焦容器还会画自己的 focus ring，
     * 一并用 `:focus` / `:focus-visible` 覆盖掉。
     */
    outline: 'none',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '&:focus': {
    outline: 'none',
  },
  '&:focus-visible': {
    outline: 'none',
  },
  '.cm-scroller': {
    overflow: 'auto',
    lineHeight: 1.75,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
  },
  '.cm-content': {
    minHeight: '100%',
    // padding: 'clamp(20px, 4vh, 34px) 24px 80px',
    caretColor: 'var(--text)',
    // 跟随 .doc-surface 的缩放字号（CodeMirror 需要显式继承，不会自动跟随）。
    fontSize: 'inherit',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--text)',
  },
  '.cm-selectionBackground': {
    backgroundColor: 'var(--doc-selection-bg)',
  },
  '.cm-content::selection, .cm-content *::selection': {
    backgroundColor: 'var(--doc-selection-bg)',
  },
  /*
   * 行号槽（`.cm-gutters`）。
   *
   * 与 Kun 的源码主题**相反**：那边是整块 `display: none`，这里保留行号 —— 源码模式
   * 是三种模式中唯一「按行读」的一种，对位置、看 diff、报错都指行号，藏掉之后用户
   * 只能自己数段落。
   *
   * 但基础主题给的是**通用代码编辑器**的观感，落在本站的米色纸面上有两处明显不合：
   *  - `&light .cm-gutters` 铺了一层 `#f5f5f5` 的冷灰底、右侧一条 `#ddd` 的冷灰线，
   *    在一片暖白纸面上像贴了另一张纸；这里把底色改透明、分隔线收敛到 `--border`。
   *  - 数字用 `--text-faint`：行号该有的视觉重量是「可读，但不与正文抢」。
   *
   * `fontFamily: inherit` 必须写：基础主题给 `.cm-scroller` 指定了 `monospace`，
   * 行号随之变成另一套等宽字（数字宽度与正文对不上，行号列会左右抖）。
   */
  '.cm-gutters': {
    backgroundColor: 'transparent',
    borderRight: '1px solid var(--border)',
    color: 'var(--text-faint)',
    fontFamily: 'inherit',
    // 比正文略小：行号是刻度的角色，与正文同大时会显得和正文一样重。
    fontSize: '0.82em',
  },
  /*
   * 行号与正文之间的气口。
   *
   * 基础主题是 `padding: 0 3px 0 5px`（两侧都只有几个像素），贴着分隔线读起来很挤；
   * 这里把右侧留白加大，数字与正文左缘之间才有「刻度 / 内容」的分隔感。
   * 选择器带上 `.cm-lineNumbers` 是为了压过基础主题的同名规则（同为两段权重，
   * 靠声明顺序取胜 —— 基础主题在 `Prec.lowest`，永远排在自定义主题之前）。
   */
  '.cm-gutters .cm-lineNumbers .cm-gutterElement': {
    padding: '0 0.7rem 0 0.2rem',
  },
  /*
   * 当前行的行号：与 `.cm-activeLine` 同一份底色，视觉上「行号 + 整行」是一体的。
   * 基础主题这里是 `#e2f2ff`（冷蓝），纸面上尤其突兀。
   */
  '.cm-activeLineGutter': {
    backgroundColor: 'rgba(158, 142, 122, 0.07)',
    color: 'var(--text-muted)',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(158, 142, 122, 0.07)',
  },
})

/* ------------------------------------------------------------------- 粘贴图片 */

/**
 * 把剪贴板里的图片落盘（~/document-images）后插入 Markdown 图片块。
 *
 * 与富文本模式同一条链路（`saveDocumentImagesFromClipboard`），落盘位置与生成的
 * `![name](forge-document-image://local/...)` 片段完全一致，因此两种模式来回切换时
 * 正文不会被改写。
 *
 * 插入走 CodeMirror 的 `changes` 事务而不是直接改 `props.value`：这样撤销栈、
 * 光标位置、以及「外层通过 change 事件收到新真源」这条既有通路都不受影响。
 */
async function insertClipboardImages(event: ClipboardEvent): Promise<void> {
  const instance = view
  if (!instance) return
  try {
    const results = await saveDocumentImagesFromClipboard(event)
    if (!results.length) return
    // 落盘是异步的：这期间可能已经换文档 / 组件卸载，旧视图不能再写。
    if (view !== instance) return
    const text = documentImageMarkdownBlock(results)
    const selection = instance.state.selection.main
    instance.dispatch({
      changes: { from: selection.from, to: selection.to, insert: text },
      selection: { anchor: selection.from + text.length },
    })
    instance.focus()
    showToast(
      t('document.imageSaved', {
        count: results.length,
        path: documentImageDirectoryLabel(results),
      }),
      'success',
    )
  } catch (error) {
    showToast(
      t('document.imageSaveFailed', {
        message: error instanceof Error ? error.message : String(error),
      }),
      'error',
    )
  }
}

/**
 * 光标是否在**第 1 行且位于第 1 个视觉行**。
 *
 * 必须比到视觉行：第 1 行本身可能很长（一行 Markdown 折成十来行），光标停在它的
 * 第三行按 ↑ 仍应继续往上走；只有真到最顶上才该跳回标题。
 *
 * 判据是与**文档起点**的顶边比：`coordsAtPos(0)` 天然就是首个视觉行的顶边，
 * 不必去猜内边距 / 滚动偏移。两者纵向差在半行以内即为同一视觉行。
 *
 * 不用 `moveVertically` 反推（那是「移上去之后位置没变说明到顶了」的思路）：
 * 它按 goal column 落点，即使已在首个视觉行，也可能在同一行里换到另一列，
 * 于是 `head` 变了，被误判成「还能往上走」。
 */
function isAtBodyTop(): boolean {
  const instance = view
  if (!instance) return false
  // 输入法组字中：↑ 是选词手势，不属于正文导航。
  if (instance.composing) return false
  const { state } = instance
  const range = state.selection.main
  // 有选区时 ↑ 是「收起选区」，交给默认行为。
  if (!range.empty) return false
  if (state.doc.lineAt(range.head).number !== 1) return false
  const caret = instance.coordsAtPos(range.head)
  const start = instance.coordsAtPos(0)
  if (!caret || !start) return false
  const lineHeight = caret.bottom - caret.top
  return caret.top - start.top <= lineHeight * 0.5
}

/**
 * 首个视觉行按 ↑ → 把焦点交回标题框。
 *
 * 排进 keymap **最前面**：`defaultKeymap` 里的 `ArrowUp` 是 `preventDefault: true`，
 * 放在它后面就永远收不到。返回 false 时事件继续往后面的绑定传递，正文内部的
 * 上移行为一字不变。
 */
const titleBridgeBindings: KeyBinding[] = [
  {
    key: 'ArrowUp',
    run() {
      if (props.readOnly) return false
      if (!isAtBodyTop()) return false
      emit('exit-to-title')
      return true
    },
  },
]

/**
 * 粘贴事件扩展。
 *
 * 只在「剪贴板里有图片」时接住：返回 `true` 表示已处理（CodeMirror 会 preventDefault），
 * 其余粘贴（纯文本、从别处复制的 Markdown）一律返回 `false` 放行给 CodeMirror 的默认粘贴，
 * 不改变既有的复制粘贴体验。
 *
 * 必须挂在 DOM 事件层：CodeMirror 的默认粘贴只认 `text/plain` / `text/html`，
 * 剪贴板里的**图片文件**它压根不看，⌘V 粘一张截图会被静默丢掉。
 *
 * 签名按 CodeMirror 的约定：handler 的第一个参数是事件、第二个才是视图
 * （见 `bindHandler(plugin, handler) { return (view, event) => handler.call(plugin, event, view) }`）。
 */
const documentImagePaste = EditorView.domEventHandlers({
  paste(event) {
    const clipboardEvent = event as ClipboardEvent
    // 只读（预览 / AI 生成中）时不动正文。
    if (props.readOnly) return false
    if (!clipboardHasImage(clipboardEvent.clipboardData)) return false
    clipboardEvent.preventDefault()
    void insertClipboardImages(clipboardEvent)
    return true
  },
})

function buildExtensions(readOnly: boolean): Extension[] {
  return [
    history(),
    drawSelection(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    /*
     * 行号（见文件头与主题里 `.cm-gutters` 的说明）。
     *
     * `formatNumber: String` 压掉基础主题的**位宽对齐**：它默认用本次文档的**理论最大
     * 行号**（`maxLineNumber`，9 / 99 / 999…，见 @codemirror/view 的 lineNumbers 实现）
     * 做初始占位宽度，于是 9 行的文档也要为三位数留出宽度，行号列比实际需要的宽一截。
     * 这里直接按真实行号取宽：文档多长就多宽，不再有提前占位。
     */
    lineNumbers({ formatNumber: (line) => String(line) }),
    indentOnInput(),
    bracketMatching(),
    markdown({ base: markdownLanguage, codeLanguages: languages }),
    keymap.of([...titleBridgeBindings, ...defaultKeymap, ...historyKeymap]),
    theme,
    searchHighlighter,
    // ⌘/Ctrl+V 粘贴截图 → 存入 ~/document-images 并插入 Markdown 图片块。
    documentImagePaste,
    /*
     * 长行自动换行。
     *
     * 文本换行是 CodeMirror 的一条**扩展**（`EditorView.lineWrapping`），不在主题里 ——
     * 只改 `white-space` 不够：`.cm-content` 的宽度是量出来的，不装这条扩展时它会按
     * 最长行撑开（实测 3354px），横向溢出而不是折行。Kun 同款做法：
     * `DEFAULT_WRITE_EDITOR_DISPLAY_PREFERENCES.lineWrapping = true`，由
     * `writeEditorDisplayExtensions()` 挂上同一个扩展。
     *
     * 本项目里源码模式的正文本来就是 Markdown（散文为主），刻意不做成开关：
     * 一张按行排版的表格或 ASCII 图固然会因此折行，但「溢出到看不见」比「折行」
     * 代价大得多，Kun 也是默认开启。
     */
    EditorView.lineWrapping,
    readOnlyCompartment.of([
      EditorState.readOnly.of(readOnly),
      EditorView.editable.of(!readOnly),
    ]),
  ]
}

onMounted(() => {
  if (!hostRef.value) return
  view = new EditorView({
    parent: hostRef.value,
    state: EditorState.create({
      doc: props.value,
      extensions: buildExtensions(Boolean(props.readOnly)),
    }),
    dispatch: (transaction) => {
      view?.update([transaction])
      if (!transaction.docChanged) return
      const next = transaction.state.doc.toString()
      current = next
      emit('change', next)
    },
  })
  refreshSearch()
})

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})

watch(
  () => props.value,
  (next) => {
    if (!view || next === current) return
    // 外部改写（AI 应用 / 换文档）：整体替换并保留滚动位置。
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: next },
    })
    current = next
    // 正文整体换掉后，之前记录的命中位置全部失效。
    refreshSearch()
  },
)

// 关键词 / 大小写开关变化 → 重新检索，并把第一个命中带进视野。
watch(
  () => [props.searchQuery ?? '', Boolean(props.searchCaseSensitive)] as const,
  () => refreshSearch({ scroll: true }),
)

// 上一个 / 下一个命中 → 只重绘装饰并滚动，不重新检索。
//
// 必须让装饰跟着重建：`buildDecorations` 是按 `props.searchActiveIndex` 决定
// 哪一条用 active 类名的，而 ViewPlugin 的 `update` 只在收到 `setSearchEffect`
// 或文档变化时才重建。这里若只调 `scrollToActiveMatch()`，装饰永远停留在上一次
// 重建时的 active 值 —— 实测连续跳 12 次，渲染出的命中在 5~7 条之间变化，
// 却一次都没出现 active 强调色（CodeMirror 的 `Dispatch` 会同步走 update）。
watch(
  () => props.searchActiveIndex,
  () => {
    rebuildSearchState()
    scrollToActiveMatch()
  },
)

watch(
  () => props.readOnly,
  (readOnly) => {
    view?.dispatch({
      effects: readOnlyCompartment.reconfigure([
        EditorState.readOnly.of(Boolean(readOnly)),
        EditorView.editable.of(!readOnly),
      ]),
    })
  },
)

function focus(): void {
  view?.focus()
}

/**
 * 聚焦并把光标放到**正文开头** —— 从标题框按 Enter / ↓ 进来时用。
 *
 * 与 `focus()` 的区别只在落点：`focus()` 归 CodeMirror 决定（停在原位置），
 * 而「从标题往下一行走」预期是落到正文第一行第一个字符。
 */
function focusStart(): void {
  if (!view) return
  view.dispatch({ selection: { anchor: 0 }, scrollIntoView: true })
  view.focus()
}

/**
 * 让 CodeMirror 重新测量容器并重排。
 *
 * 折行是按**量出来的**容器宽度算的（见 buildExtensions 里的 EditorView.lineWrapping），
 * 容器宽度变化时它并不会自动知道：实测把源码区从整幅改成两栏的一半宽后，
 * 正文仍保留按整幅宽度排出的旧折行，右侧直接溢出到预览栏底下。
 * 切换「同步预览」分栏、窗口缩放这类改变容器宽度的时刻，必须显式喊一次。
 */
function measure(): void {
  view?.requestMeasure()
}

/** 位置所在的**已渲染**行元素；视口外的行 CodeMirror 不生成 DOM，返回 null。 */
function renderedLineElement(position: number): HTMLElement | null {
  const instance = view
  if (!instance) return null
  try {
    const found = instance.domAtPos(position, 1)
    const node = found.node instanceof Element ? found.node : found.node.parentElement
    return node?.closest<HTMLElement>('.cm-line') ?? null
  } catch {
    return null
  }
}

/**
 * 某一行的**视口纵坐标**（window 坐标系），供左侧标题锚点定位与跳转校正。
 *
 * 两条来源，**必须优先用已渲染行的真实矩形**：
 *
 *  - 行已被渲染（大致在视口内）→ 读它的 `getBoundingClientRect()`，这是真值；
 *  - 否则 → 退回 `lineBlockAt`，那是高度映射表里的**累计估算值**。
 *
 * 为什么估算不够：映射表对视口外、且**折行**的行只能按平均行高折算，而折行行比平均
 * 行高高得多，于是估算系统性偏小、误差沿着文档累积。实测同一篇文档：
 * 长段落（大量折行）落点偏 441~562px，而「短行但行数极多」的文档误差为 0 ——
 * 说明变量是**折行**，不是视口外的行数。
 *
 * 更要紧的是：这个偏小**不会**因为「滚过去再量一次」而消失。它的来源是目标行之上
 * 那些从未进入过视口、因而从未被实测过的行；局部滚动只让目标行附近的行被实测，
 * 上方未实测的估算仍在，所以反复迭代 `lineBlockAt` 也收敛不到真值。
 * 只有改读真实 DOM 矩形才能收敛 —— 目标行一旦进入视口，它的矩形就是精确的。
 */
function lineViewportTop(line: number): number | null {
  if (!view) return null
  const clamped = Math.min(Math.max(Math.floor(line), 1), view.state.doc.lines)
  const from = view.state.doc.line(clamped).from

  const element = renderedLineElement(from)
  if (element) return element.getBoundingClientRect().top

  const block = view.lineBlockAt(from)
  return view.contentDOM.getBoundingClientRect().top + block.top
}

/* ---------------------------------------------------- 内容坐标（同步预览用） */

/**
 * 「内容坐标」：以**文档顶边**为原点、按 CodeMirror 自己的高度映射量出来的纵向位置（px）。
 * 同步预览的两栏对位全部换算到这个坐标系里，好处是：
 *
 *  - 它天然包含**折行**带来的高度变化（一个逻辑行可能高好几行），比「行号 × 行高」精确；
 *  - 它与外层滚动容器的滚动量是 1:1 的（`.cm-scroller` 在本项目布局里塌陷成内容全高，
 *    真正滚动的是外层 `.doc-editor-body`），于是「把某一栏滚到某个内容位置」只需对这个
 *    坐标做**同一个增量**，不必去猜「到底是谁在滚、滚的是哪一个盒子」。
 *
 * ## 原点必须是 `view.documentTop`，不能是 `.cm-content` 的矩形顶边
 *
 * 两层含义都必须落在同一条约定上：`contentYToLine` 用的是 `lineBlockAtHeight(contentY)`，
 * 而 `lineBlockAt(pos).top` 是**相对 `documentTop`** 的映射表偏移。于是「视口纵坐标 →
 * 内容坐标」这一步也必须以 `documentTop` 为原点，否则整条换算链上会挂一个固定偏移。
 *
 * `documentTop` 定义为 `contentDOM.getBoundingClientRect().top + viewState.paddingTop`
 * （见 @codemirror/view 的 `get documentTop`）—— 在 `.cm-content` 带内边距、或启用了
 * 视口外渲染的布局里，它并不等于 `.cm-content` 的矩形顶边；而 `.cm-content` 一旦带
 * 内边距，`min-height: 100%`（本项目的样式）就会把它撑到与宿主等高，矩形顶边随之
 * 上移到宿主顶边，与映射表原点差出整个内边距。
 *
 * 实测（本项目当前主题下两者相等，但这是
 * 「paddingTop 恰好为 0」而不是结构保证）：一旦不等，左栏的「可见区顶边对应哪一行」
 * 就会整体偏掉这一段，右栏跟着偏同样的量 —— 表现正是「滚动位置对不上、固定错位几百像素」。
 *
 * 附带一个收益：这个映射值是**精确值**，不是估算。`documentTop` 由真实矩形给出，
 * `lineBlockAt` 的偏移量在有实测值时也是实测值，所以「左栏此刻停在哪一段」不需要
 * 「先滚过去再量一次」那种迭代收敛。
 */
function contentYAtViewportY(viewportY: number): number {
  const instance = view
  if (!instance) return 0
  // 视口位置在文档顶边之上（还没滚到正文）时取 0，不返回负数。
  return Math.max(viewportY - instance.documentTop, 0)
}

/** 内容坐标 → 所在行号与行内比例（0~1）。 */
function contentYToLine(contentY: number): { line: number; fraction: number } {
  const instance = view
  if (!instance) return { line: 1, fraction: 0 }
  const total = Math.max(instance.contentHeight, 0)
  const clamped = Math.min(Math.max(contentY, 0), total)
  const block = instance.lineBlockAtHeight(clamped)
  const line = instance.state.doc.lineAt(block.from).number
  const height = block.height || 0
  const fraction = height > 0 ? Math.min(Math.max((clamped - block.top) / height, 0), 1) : 0
  return { line, fraction }
}

/** 某个逻辑行的顶边内容坐标。 */
function lineContentY(line: number): number {
  const instance = view
  if (!instance) return 0
  const clamped = Math.min(Math.max(Math.floor(line), 1), instance.state.doc.lines)
  return instance.lineBlockAt(instance.state.doc.line(clamped).from).top
}

/** 某个逻辑行的高度（含折行）。 */
function lineContentHeight(line: number): number {
  const instance = view
  if (!instance) return 0
  const clamped = Math.min(Math.max(Math.floor(line), 1), instance.state.doc.lines)
  return instance.lineBlockAt(instance.state.doc.line(clamped).from).height
}

/**
 * 某个逻辑行的**真实几何**（视口纵坐标 top + 高度），行没被渲染时返回 null。
 *
 * 与 `lineContentY` 的区别是「真值 vs 估算」：那两个读的是 CodeMirror 的高度映射，
 * 对视口外、且从未实测过的行只能按平均行高折算，累计误差实测可达 441~562px
 * （见 `lineViewportTop` 的说明）。当目标行**正在视口内**时，它的矩形是精确的 ——
 * 同步预览反向定位（右栏驱动左栏）必须优先用它，否则每次都对不准一段。
 */
function lineViewportGeometry(line: number): { top: number; height: number } | null {
  const instance = view
  if (!instance) return null
  const clamped = Math.min(Math.max(Math.floor(line), 1), instance.state.doc.lines)
  const element = renderedLineElement(instance.state.doc.line(clamped).from)
  if (!element) return null
  const rect = element.getBoundingClientRect()
  return { top: rect.top, height: rect.height }
}

/** 源码总高度（内容坐标，即折叠后的正文高度）。 */
function contentHeight(): number {
  return view?.contentHeight ?? 0
}

/**
 * 落在某个**视口纵坐标**上的已渲染行（含折行行内比例）。
 *
 * 必须走真实 DOM 矩形，而不是 `lineBlockAtHeight` 的高度映射：映射对视口外的
 * 折行行只有估算值（`lineViewportTop` 的注释里记着实测偏差 441~562px），
 * 而这里问的恰恰是「这一屏首行是第几行」—— 视口内一定有已渲染的行，
 * 取它的矩形是精确值，没有理由去用估算。
 *
 * 行号用 `posAtDOM` 反查，而不是去解析 `.cm-line` 的行号属性：CodeMirror 不保证
 * 行元素上带行号，而 `posAtDOM` 是它公开的、稳定的反查入口。
 */
function renderedLineAt(viewportY: number): { element: HTMLElement; line: number } | null {
  const instance = view
  if (!instance) return null
  const lines = instance.contentDOM.querySelectorAll<HTMLElement>('.cm-line')
  if (!lines.length) return null

  let chosen: HTMLElement | null = null
  for (const element of lines) {
    // 第一个「底边仍在该视口位置之下」的行 —— 即这一屏的首行。
    if (element.getBoundingClientRect().bottom > viewportY) {
      chosen = element
      break
    }
  }
  // 该位置在所有已渲染行之下（编辑器被撑到内容全高、下方没有更多行）→ 取最后一行，
  // 后续比例会钳到 1，等价于「停在全文末尾」，比返回 null 让调用方整条链路失效要好。
  if (!chosen) chosen = lines[lines.length - 1]

  const line = instance.state.doc.lineAt(instance.posAtDOM(chosen, 0)).number
  return { element: chosen, line }
}

/**
 * 某个视口纵坐标对应的**已渲染行**与行内比例。
 *
 * 这是同步预览「左栏此刻停在哪一段」的权威读数：调用方拿它与右栏的锚点矩形比，
 * 两侧都在视口里、都读真实矩形，所以两个方向的对位都不需要「先滚过去再量一次」
 * 那种迭代收敛。
 */
function lineAtViewportY(viewportY: number): { line: number; fraction: number } | null {
  const found = renderedLineAt(viewportY)
  if (!found) return null
  const rect = found.element.getBoundingClientRect()
  const fraction = rect.height > 0 ? Math.min(Math.max((viewportY - rect.top) / rect.height, 0), 1) : 0
  return { line: found.line, fraction }
}

/**
 * 「本次对位读到的几何是否可信」的指纹（供同步预览判断要不要重算一遍）。
 *
 * 两个分量都必须有，且各自针对一种失效模式：
 *
 *  - `height`：CodeMirror 的内容总高。它对**高度重测**最敏感 —— 视口外的行从估算值
 *    换成实测值时，这个数字立刻变化（实测《瞳渊》一次会话里 38258 → 66119）。
 *    它只反映几何、与滚动位置无关，所以不会被「用户正在滚」这件事污染。
 *
 *  - `topLine`：可见区顶边所在的**逻辑行号**，取自真实渲染行（见 `renderedLineAt`）。
 *    不用 `lineBlockAtHeight` 的结果 —— 那正是空窗期里会说谎的那份数据，
 *    拿它当指纹等于用被测对象自证。
 *
 * 两分量合成一个可比较的字符串：同步预览只要判「一致 / 不一致」，不需要数值运算。
 * 内容高度为 0（空文档）时返回 `null`，调用方按「不可判」处理。
 */
function geometryAnchor(): string | null {
  const instance = view
  if (!instance) return null
  const height = Math.round(instance.contentHeight)
  if (height <= 0) return null

  const found = renderedLineAt(instance.contentDOM.getBoundingClientRect().top)
  // 一行都没渲染出来（测量中的中间态）：只报高度，调用方仍能判「高度变没变」。
  return found ? `h${height}:l${found.line}` : `h${height}`
}

/**
 * 把光标移到某一行（点击锚点）。
 *
 * **不在这里滚动**：实测 `.cm-scroller` 在本项目的布局下并不是滚动容器
 * （`.cm-editor` 的 `height: 100%` 在 auto 高度父级里塌陷，编辑器会撑到内容全高，
 * 实际滚动发生在外层 `.doc-editor-body`）。所以滚动统一交给父级处理，
 * 这里只负责把光标放好 —— 否则两个滚动源会互相打架。
 */
function setCursor(line: number): void {
  if (!view) return
  const clamped = Math.min(Math.max(Math.floor(line), 1), view.state.doc.lines)
  view.dispatch({ selection: { anchor: view.state.doc.line(clamped).from } })
}

defineExpose({
  focus,
  focusStart,
  measure,
  lineViewportTop,
  setCursor,
  contentHeight,
  contentYAtViewportY,
  contentYToLine,
  lineContentY,
  lineContentHeight,
  lineViewportGeometry,
  lineAtViewportY,
  geometryAnchor,
})
</script>

<template>
  <div ref="hostRef" class="doc-source-host"></div>
</template>

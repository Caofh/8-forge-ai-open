<script setup lang="ts">
/**
 * 文档中间区域：标题栏 + 三种编辑模式（富文本 / 源码 / 仅预览）。
 *
 * 三个编辑器都**沿用 Kun（deepseek-kun）Work 模块的实现**：
 *  - 富文本 → TipTap（`@tiptap/core` + `@tiptap/markdown`），单一 ProseMirror 文档，
 *    多行拖选 / ⌘A / 跨行格式化全部原生可用；格式化入口是选中后的浮层，无常驻工具条；
 *  - 源码 → CodeMirror 6（`@codemirror/lang-markdown`），样式对齐 Kun 的源码主题；
 *  - 仅预览 → 项目既有 `renderMarkdown` 渲染只读结果。
 *
 * 单一真源始终是 Markdown 字符串：富文本在变更时序列化回 Markdown，源码直接编辑它，
 * 因此三种模式来回切换不会丢格式，AI 也只需要理解一份 Markdown。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { DocumentDetail, DocumentEditMode } from '@shared/documents/types'
import DocumentRichEditor from './DocumentRichEditor.vue'
import DocumentSourceEditor from './DocumentSourceEditor.vue'
import DocumentOutlineRail from './DocumentOutlineRail.vue'
import TextSearchBar from './TextSearchBar.vue'
import DocumentInfoModal from './DocumentInfoModal.vue'
import { renderMarkdown } from '@/utils/markdown'
import {
  auditDocumentMarkdownFidelity,
  type DocumentRichFidelity,
} from '@/utils/document-rich-extensions'
import { parseDocumentOutline } from '@/utils/document-outline'
import { isCaretOnLastVisualLine } from '@/utils/textarea-visual-line'
import { stripDocumentTextColorSyntax } from '@/utils/document-text-color'
import { createExternalLinkHandlers } from '@/utils/external-link'
import type { DocumentWritingPresetRequest } from '@/utils/document-writing-presets'
import type { DocumentSelectionQuoteRequest } from '@/utils/document-selection-quote'
import {
  DOC_BODY_HIGHLIGHT_NAME,
  applyTextHighlights,
  clearTextHighlights,
  collectTextMatches,
  scrollMatchIntoView,
  type TextMatch,
} from '@/utils/text-search'
import {
  anchorAtAxisValue,
  anchorAxisValue,
  blockAxisToLine,
  blockIndexOfLine,
  blockInnerFraction,
  buildSplitSyncMap,
  collectPreviewAnchors,
  sourceAtAxisValue,
  sourceAxisValue,
  type PreviewAnchor,
  type SplitSyncMap,
} from '@/utils/document-split-sync'

const props = defineProps<{
  document: DocumentDetail | null
  mode: DocumentEditMode
  saving?: boolean
  dirty?: boolean
  loading?: boolean
  saveError?: string
  /** AI 正在生成时禁止编辑，避免模型结果与人工输入互相覆盖 */
  busy?: boolean
  /** 右侧办公助手面板是否展开（由父级持有状态，这里只负责画开关） */
  assistantVisible?: boolean
  /**
   * 「修复兼容」这一轮是否正在跑（由父级持有 —— 它才拿得到助手的流式状态）。
   *
   * 只影响按钮文案与禁用态：跑的时候助手正在流式输出，禁止重复下发。
   */
  compatRepairing?: boolean
  /**
   * 当前文档已分享出去的链接（未分享过为空串）。
   *
   * 只用来决定「分享」按钮的文案（分享 / 更新分享链接），发布动作本身在父级：
   * 主进程的记账与网络请求都在那边发起，这里不直接碰 IPC。
   */
  shareUrl?: string
  /**
   * 当前文档是否已绑定到飞书云文档。
   *
   * 与 `shareUrl` 同款：只决定菜单项的文案（推送到飞书 / 更新飞书文档）。
   * 两套记账是分开的（自建服务用数字 id，飞书用字符串 token），因此这里也分成两个
   * 独立的 prop —— 用「有没有外发链接」去推「有没有飞书文档」会直接答错。
   */
  feishuBound?: boolean
}>()

const emit = defineEmits<{
  'update:content': [content: string]
  'update:mode': [mode: DocumentEditMode]
  'update:title': [title: string]
  /** 请求把当前文档导出为本地 .md 文件（落库与弹框由父级负责） */
  'export-document': []
  /** 请求开合右侧办公助手面板 */
  'toggle-assistant': []
  /**
   * 富文本选中浮层里点了预制写作提示词：原样转给父级，
   * 由它交给右侧办公助手直接下发一轮（正文侧不参与发送）。
   */
  'writing-preset': [request: DocumentWritingPresetRequest]
  /**
   * 富文本选中浮层里点了「添加到 AI 会话」：原样转给父级，
   * 由它交给右侧办公助手写进输入框（只入框、不发送）。
   */
  'add-selection-to-chat': [request: DocumentSelectionQuoteRequest]
  /**
   * 回退提示条里点了「修复兼容」：转给父级，由它交给右侧办公助手发起一轮修复
   * （正文侧只负责发现与转发，不自己跑模型 —— 与预制提示词同一条分工）。
   */
  'compat-repair': []
  /**
   * 「···」菜单里点了「分享」：转给父级 —— 它持有文档、知道有没有未落库的编辑，
   * 并且是唯一能弹 toast / 弹分享弹窗的一层。
   */
  'share-document': []
  /**
   * 「···」菜单里点了「推送到飞书」：同样转给父级。
   *
   * 与「分享」分开一个事件而不是复用一个带参数的：两者的落点、成败语义、
   * 需要的确认动作都不一样（飞书那边要先探身份、可能要先警告用户打不开），
   * 合并后父级还得再判一次，反而更难读。
   */
  'feishu-document': []
}>()

const { t } = useI18n({ useScope: 'global' })

/** Markdown 真源：由三个编辑器共同读写，父级通过 update:content 落库。 */
const markdown = ref('')

const richRef = ref<InstanceType<typeof DocumentRichEditor> | null>(null)
const sourceRef = ref<InstanceType<typeof DocumentSourceEditor> | null>(null)
const bodyRef = ref<HTMLElement | null>(null)
const searchBarRef = ref<InstanceType<typeof TextSearchBar> | null>(null)

/**
 * 富文本门禁：当前文档的 Markdown 是否适合富文本编辑。
 *
 * 不适合（含原始 HTML / 往返不幂等 / 丢文本 / 超大）时自动落到源码模式，
 * 避免富文本序列化把用户文件静默改写 —— 与 Kun 的 fidelity gate 同策略。
 *
 * 判定在**父级**做，而不是只依赖子组件上报：文件一旦不合格，富文本组件就被卸载，
 * 它的事件再也不会发出；若判定只来自那里，用户在源码模式里修好文档后也永远回不到富文本。
 * 因此这里基于真源 `markdown` 自行重算，子组件的上报只作为「打开时」的补充信号。
 *
 * ## 为什么不是 `computed(() => audit(markdown.value))`
 *
 * 审计要把整篇 Markdown 走**四趟全量解析 / 序列化**（parse → serialize → parse → serialize），
 * 实测 3 万字文档单次 38.6ms（小说体）。而 `markdown` 是
 * 「每次输入都变」的真源 —— 做成 computed 就等于**每敲一个字付一次 39ms**，
 * 父级与子级各问一次更是直接翻倍到 77ms
 * （修前实测：每键一次 73~81ms 的长阻塞）。这就是「写到三万字后，再次输入很卡」的根因。
 *
 * 但审计本身是**幂等的纯函数**，只有「这份文档还能不能留在富文本模式」这一个用途，
 * 于是把它从「每次输入」挪到「内容稳定下来之后」：
 *
 *  - 打开 / 切换文档、切换编辑模式、外部整体回灌（AI 应用 / 导入）：**立刻**求值 ——
 *    这些时刻必须马上知道该挂富文本还是源码；
 *  - 用户逐字输入：等输入停顿 `FIDELITY_SETTLE_MS` 再求值（一次连打只算一次）。
 *
 * 判定依据与阈值一字未改，改的只是**求值时机的早晚**：打字途中不再因为中间态去动模式，
 * 停顿后若真的变成不合格，退回源码模式的时机比原来晚一个停顿 —— 内容本身早已由
 * `commit` 写进真源，不会丢。
 *
 * 与 `commit` 的分工（这条容易搞反）：
 *  - `commit` 由 `onRichChange` / `onSourceChange` 调用 → 走**延后**；
 *  - 「打开文档」「外部回灌」不经过 `commit`，是各自改 `markdown.value` 的 watch，
 *    在那里显式调 `auditFidelityNow()` → 走**立刻**。
 * 因此把延迟逻辑放在 `commit` 里，而不是 `watch(markdown)`：后者会让「打开一篇含
 * HTML 的文档」也延迟 180ms，那段时间富文本会先把新内容整篇改写一遍。
 */
const fidelity = ref<DocumentRichFidelity>({ eligible: true, normalized: '' })
const richEligible = computed(() => fidelity.value.eligible)
const richFallbackReason = computed(() =>
  fidelity.value.eligible ? undefined : fidelity.value.reason,
)

/**
 * 输入停顿多久后复核门禁。
 *
 * 取 180ms：比落库防抖（`SAVE_DEBOUNCE_MS = 600`）短，所以「停下打字」后先复核实时的
 * 模式判定、再落库；又足够长，连续输入时永远不会插进来（每次按键都会把计时器推后）。
 */
const FIDELITY_SETTLE_MS = 180

let fidelityTimer: number | null = null

/** 取消尚未触发的延后复核（本身求值或卸载时调用）。 */
function cancelFidelityAudit() {
  if (fidelityTimer === null) return
  window.clearTimeout(fidelityTimer)
  fidelityTimer = null
}

/** 立刻复核门禁（打开 / 切换文档、切换模式、外部整体回灌）。 */
function auditFidelityNow() {
  cancelFidelityAudit()
  fidelity.value = auditDocumentMarkdownFidelity(markdown.value)
}

/**
 * 正文变化后**延后**复核（打字途中不打扰输入）。
 *
 * 每次变化都重置计时器，所以「连打一段话」只会在最后停下来时算一次。
 */
function scheduleFidelityAudit() {
  cancelFidelityAudit()
  fidelityTimer = window.setTimeout(() => {
    fidelityTimer = null
    fidelity.value = auditDocumentMarkdownFidelity(markdown.value)
  }, FIDELITY_SETTLE_MS)
}

/**
 * 外部回灌用的代号：自增即表示「这不是编辑器自己发出的内容」，需要整体写回编辑器。
 *
 * 必须声明在下面的 immediate watch 之前：后者在 setup 期就会执行，
 * 放到文件后部会命中暂时性死区（TDZ）。
 */
const loadedEpoch = ref(0)

/** 编辑字号缩放：对齐飞书云文档的 −/+ 字号。 */
const ZOOM_KEY = '8-forge-ai-document-zoom'
const zoom = ref(1)
const expanded = ref(true)

const previewHtml = computed(() => (markdown.value.trim() ? renderMarkdown(markdown.value) : ''))
/**
 * 正文字数：剥掉字色标记再数。
 *
 * `{color=#d64545}` 与 `{/color}` 是**语法**不是正文 —— 给一句话上色会凭空多出
 * 二十几个字符，底栏字数跟着跳，用户会以为文档内容变了。与 `parseDocumentOutline`
 * 用的同一份剥离函数（见 `document-text-color.ts`）。
 */
const charCount = computed(() =>
  stripDocumentTextColorSyntax(markdown.value).replace(/\s/g, '').length,
)

/**
 * 大纲：从 Markdown 真源解析，供左侧锚点与底部摘要共用。
 *
 * 必须走 `parseDocumentOutline` 而不是就地逐行扫 —— 围栏代码块里的 `#` 行会被
 * 误判成标题（详见该文件的说明），多出来的条目会让锚点与正文标题整体错位。
 */
const outline = computed(() => parseDocumentOutline(markdown.value))

const readOnly = computed(() => props.mode === 'preview' || Boolean(props.busy))

/** 实际生效的模式：富文本不合格时回退为源码。 */
const effectiveMode = computed<DocumentEditMode>(() =>
  props.mode === 'rich' && !richEligible.value ? 'source' : props.mode,
)

/* ------------------------------------------------------------------ 搜索 */

/**
 * 正文检索（⌘/Ctrl+F）。
 *
 * 三条渲染路径的命中来源不同，这里做分流：
 *  - 富文本 / 源码：编辑器自己算命中并回报数量。它们都是虚拟渲染（DOM 里只有视口
 *    那一段），在外层遍历 DOM 会漏掉视口外的绝大多数命中；
 *  - 仅预览：DOM 是完整的，这里用 Range 收集命中，再用 CSS Custom Highlight 上色。
 *
 * 因此 `searchCount` 有两个写入方，用 `searchRunsOnDom` 区分此刻谁负责。
 */
const searchOpen = ref(false)
const searchQuery = ref('')
const searchCaseSensitive = ref(false)
const searchActiveIndex = ref(-1)
const searchCount = ref(0)
const searchRunsOnDom = computed(() => effectiveMode.value === 'preview')

let previewMatches: TextMatch[] = []

/** 高亮注册名：集中定义在 text-search，与样式表的 `::highlight()` 选择器同名。 */
const DOC_HIGHLIGHT_NAME = DOC_BODY_HIGHLIGHT_NAME

/** 编辑器回报的命中数（仅富文本 / 源码模式生效）。 */
function onEditorSearchCount(count: number) {
  if (searchRunsOnDom.value) return
  searchCount.value = count
  searchActiveIndex.value = count ? Math.min(Math.max(searchActiveIndex.value, 0), count - 1) : -1
}

/** 清掉预览模式遗留的命中与高亮注册（离开预览模式时用）。 */
function dropPreviewSearchState() {
  previewMatches = []
  searchCount.value = 0
  searchActiveIndex.value = -1
  /*
   * 必须同时清注册表：`previewMatches` 只是本组件的记账，`CSS.highlights` 里按
   * Range 注册的条目是另一份状态。离开预览时 Range 指向的 DOM 已被 Vue 卸载，
   * 这些高亮既不会显示也不会自动消失，还永远匹配不到任何 DOM ——
   * 实测注册表残留 166 条、搜索框却显示「无结果」，两份状态对不上。
   */
  clearTextHighlights(DOC_HIGHLIGHT_NAME)
}

/** 重新收集命中并把游标拉回第一个。 */
function resetSearchCursor() {
  if (searchRunsOnDom.value) {
    previewMatches = collectTextMatches(bodyRef.value, searchQuery.value.trim(), {
      caseSensitive: searchCaseSensitive.value,
    })
    searchCount.value = previewMatches.length
    searchActiveIndex.value = searchCount.value ? 0 : -1
    /*
     * 上色必须在 `searchActiveIndex` **写定之后**。
     *
     * `applyTextHighlights` 会把 activeIndex 指向的那一条单独注册成
     * `${name}-active`（更深的强调色）。若先上色再改游标，它读到的还是上一轮的
     * 旧值 —— 首次搜索时是 -1，于是「当前命中」那层永远注册不上：
     * 正文预览里所有命中都是同一种浅黄，看不出光标在哪一条
     * （助手面板的顺序是对的，所以那边正常，两边表现不一致）。
     */
    paintPreviewHighlights()
    return
  }
  // 编辑器侧会通过 search-count 回报数量，这里先清空以免读到上一轮的数字。
  dropPreviewSearchState()
}

function paintPreviewHighlights() {
  applyTextHighlights(DOC_HIGHLIGHT_NAME, previewMatches, searchActiveIndex.value)
}

/** 上下跳转：游标循环移动，并把当前命中滚到视口中间。 */
function stepSearch(delta: number) {
  if (!searchCount.value) return
  searchActiveIndex.value = (searchActiveIndex.value + delta + searchCount.value) % searchCount.value
  if (!searchRunsOnDom.value) {
    // 编辑器侧：序号变化经 props 流回子组件，由它滚动到对应命中。
    return
  }
  paintPreviewHighlights()
  void nextTick(() => scrollMatchIntoView(bodyRef.value, previewMatches[searchActiveIndex.value]))
}

/**
 * ⌘/Ctrl+F 由父级 DocumentPanel 统一仲裁（正文与助手两处搜索只能开一个），
 * 这里只暴露开 / 关 / 聚焦三个动作。
 */
function openSearch() {
  const selection = window.getSelection()
  const selected = selection?.toString().trim() ?? ''
  if (selected && selected.length <= 100 && isSelectionInBody(selection)) {
    searchQuery.value = selected
  }
  searchOpen.value = true
  void nextTick(() => searchBarRef.value?.focus())
  resetSearchCursor()
}

/**
 * 关闭搜索并把焦点还给正文。
 *
 * 不还焦点的话，输入框随 `v-if` 一起消失后焦点会落到 body，
 * 用户接着敲字就打不进编辑器了 —— 浏览器原生查找条也是这个行为。
 * 父级在「切到助手搜索」时也会调用这里，但紧接着会把焦点交给助手输入框，故无冲突。
 */
function closeSearch() {
  searchOpen.value = false
  searchQuery.value = ''
  searchCount.value = 0
  searchActiveIndex.value = -1
  previewMatches = []
  clearTextHighlights(DOC_HIGHLIGHT_NAME)
  if (effectiveMode.value === 'rich') richRef.value?.focus()
  else if (effectiveMode.value === 'source') sourceRef.value?.focus()
}

function focusSearchInput() {
  searchBarRef.value?.focus()
}

/** 搜索是否已展开（父级据此在「再按一次 ⌘F」时只聚焦、不重开）。 */
function isSearchOpen(): boolean {
  return searchOpen.value
}

function isSelectionInBody(selection: Selection | null): boolean {
  const container = bodyRef.value
  if (!selection || !selection.rangeCount || !container) return false
  return Array.from({ length: selection.rangeCount }, (_, index) =>
    selection.getRangeAt(index),
  ).some((range) => container.contains(range.commonAncestorContainer))
}

/** 正文变化（输入 / AI 应用 / 撤销）后刷新命中，否则高亮位置会错位。 */
function refreshActiveSearch() {
  if (!searchOpen.value || !searchRunsOnDom.value) return
  resetSearchCursor()
}

/**
 * 切换编辑模式后命中来源换了一侧，需要按新模式重算一次。
 *
 * 两个方向需要**相反**的执行时机，不能用统一的 flush：
 *
 *  - 进入预览（`searchRunsOnDom` 由 false 变 true）：必须在 `post` 时机跑，
 *    因为命中要从新渲染出来的 DOM 里收集。用默认的 pre 时机，此刻读到的还是
 *    旧 DOM —— 源码模式的 CodeMirror 是虚拟渲染，DOM 里只有视口那几行，
 *    于是长文只数出视口内的几个命中（实测「源码模式搜索 → 切到仅预览」显示
 *    1/5，正确值是 1/167，且不会自愈）。
 *
 *  - 离开预览（true 变 false）：必须在默认的 pre 时机跑。post 会晚于子编辑器
 *    挂载时的 `onMounted` —— 那边已经算好并上报了命中数，这里再清一次就把
 *    正确数字清零了（实测「预览 → 富文本」显示「无结果」，而装饰其实有 167 个）。
 *    pre 时机在子组件挂载之前执行，清空后由子编辑器自己上报，两边都正确。
 */
watch(searchRunsOnDom, (now, before) => {
  if (!searchOpen.value || now === before) return
  const runsOnDom = now
  if (runsOnDom) {
    void nextTick(() => {
      if (searchRunsOnDom.value) resetSearchCursor()
    })
    return
  }
  dropPreviewSearchState()
})

/**
 * 关键词 / 大小写开关变化 → 重新收集命中。
 *
 * 富文本与源码模式由各自的编辑器 watch 自己的 `searchQuery` prop 来重算，
 * 但**仅预览模式的命中计算发生在本组件**（DOM 是完整的，走 Range 收集），
 * 所以这里必须自己监听一次。少了它，预览模式下输入关键词只会更新搜索框文字，
 * `searchCount` 永远是 0（显示「无结果」），高亮也不会出现 —— 表现是「搜索框能打字但没反应」。
 */
watch([searchQuery, searchCaseSensitive], () => {
  if (!searchOpen.value || !searchRunsOnDom.value) return
  resetSearchCursor()
})

defineExpose({
  replaceAllContent,
  appendContent,
  openSearch,
  closeSearch,
  focusSearchInput,
  isSearchOpen,
})

/* --------------------------------------------------------------- 内容流转 */

function commit(nextMarkdown: string) {
  markdown.value = nextMarkdown
  emit('update:content', nextMarkdown)
  // 逐字输入走这条路径：门禁复核延后到输入停顿（见 scheduleFidelityAudit 的说明）。
  scheduleFidelityAudit()
}

/** 富文本 → Markdown（每次编辑后触发，父级防抖落库）。 */
function onRichChange(next: string) {
  commit(next)
  refreshActiveSearch()
}

/** 源码 → Markdown。 */
function onSourceChange(next: string) {
  commit(next)
  refreshActiveSearch()
}

/**
 * 打开 / 切换文档：重置真源。
 *
 * 门禁必须**立刻**复核（`auditFidelityNow`）：换了一篇完全不同的内容，
 * 能不能留在富文本模式是这一帧就要决定的事 —— 不合格时必须马上落到源码模式，
 * 否则富文本会先把新内容整篇改写一遍。
 */
watch(() => props.document?.id, () => {
  markdown.value = props.document?.content ?? ''
  loadedEpoch.value += 1
  auditFidelityNow()
}, { immediate: true })

/**
 * 外部内容改写（AI「应用到文档」/ 保存回填）。
 *
 * 只处理「不是编辑器刚发出来的那份」：编辑器写入 → 父级回写 → 这里收到同值，
 * 若不做这个判断就会把同一个内容反复塞回编辑器，光标随之丢失。
 *
 * 走到这里的就是**外部整体替换**，门禁立刻复核 —— 与逐字输入（`commit` 里延后）区分开。
 */
watch(() => props.document?.content, (next) => {
  if (typeof next !== 'string' || next === markdown.value) return
  markdown.value = next
  loadedEpoch.value += 1
  auditFidelityNow()
})

/* --------------------------------------------------------------- 标题锚点 */

/**
 * 标题锚点轨道的数据与测量。
 *
 * 锚点轨道的工作方式：**按行号等距排布**，而不是按标题在文档中的位置。
 *
 * 为什么不用「视口对齐」（刻度画在标题当前的屏幕位置上）：
 * 那样只有**正在屏幕里**的标题才有刻度。长文档里同时只会有 1~2 个刻度，
 * 而「跳到第三节」这类需求恰恰要能点到屏幕外的标题 —— 导航功能等于没有。
 *
 * 为什么也不用「比例映射」（位置 / 文档总高 × 轨道高）：
 * 那等于把标题的**篇幅**画成了间距。一节写了两千字，它与下一节的刻度就被
 * 撑开几百像素；连续几个小标题却会挤成一团，还得再靠最小间距去补救。
 * 实测一篇 4 个标题的文档，间距是 0.4 / 88 / 132 / 210 这类毫无规律的值 ——
 * 既读不出结构，也会随正文增删而整体漂移。用户说的「把篇幅计算成间距」，
 * 指的就是这件事。
 *
 * 现在：第 n 个标题固定落在第 n 行，行距为 `OUTLINE_ROW_STEP`。
 * 刻度是**目录**而不是文档缩略图，它只需要回答「一共有几节、我在第几节」；
 * 标题多到超出轨道高度时行距自动收窄，保证一屏内始终全部可见、可点。
 *
 * 代价是刻度不再反映各节的篇幅长短 —— 这是刻意的取舍：目录的可读性优先。
 */
const outlineTicks = ref<
  Array<{
    index: number
    text: string
    level: 1 | 2 | 3
    /** 渲染用的轨道内纵坐标（px） */
    top: number
    /** 该标题在滚动容器里的目标滚动位置，点击锚点直接用它 */
    contentTop: number
    visible: boolean
  }>
>([])
/** 当前小节：最后一个已越过分界线的标题（-1 表示还在文档开头）。 */
const activeOutlineIndex = ref(-1)

const outlineRailRef = ref<HTMLElement | null>(null)

/**
 * 点击锚点后标题距容器顶边的落点偏移（px）。
 * 取小值让标题贴近顶边，同时必须明显小于 `OUTLINE_PROBE`。
 */
const OUTLINE_LAND_OFFSET = 4
/**
 * 判定「标题已越过视口顶部」的阈值（px）。
 *
 * 必须比 `OUTLINE_LAND_OFFSET` 大出一段安全余量：点击锚点后标题正好落在
 * 落点偏移处，若两者相等就是在**边界上**做浮点比较 —— 平滑滚动的最终
 * `scrollTop` 会是 5866.5 这种值，比较会随机倒向上一节，
 * 表现为「点完锚点高亮还停在上一节」。留 8px 余量即可稳定。
 */
const OUTLINE_PROBE = 12
/**
 * 相邻刻度的行距（px）—— 等距排布，与各节篇幅无关。
 *
 * 取 22 是因为刻度按钮高 `1.35rem`（21.6px）：相邻命中区刚好相接而不重叠，
 * 视觉上是一列紧凑的刻度带。这也是「从上到下紧密排布」的量化落点 ——
 * 不再有任何一处间距来自正文长度。
 */
const OUTLINE_ROW_STEP = 22
/** 轨道上下各留一点，刻度不至于贴边被裁掉。 */
const OUTLINE_PADDING = 4

/**
 * 本次测量实际使用的行距（px）。
 *
 * 需要回传给轨道组件：刻度按钮的**命中区高度**必须不超出这一行，
 * 否则相邻按钮会互相重叠，鼠标点第 3 个刻度可能命中第 2 个
 * （标题多到行距被压缩时尤其明显）。
 */
const outlineRowStep = ref(OUTLINE_ROW_STEP)

/**
 * 大纲条目 → 正文标题元素的映射，只在**内容变化**时重算一次。
 *
 * 富文本 / 预览按 DOM 标题的**文本**与大纲条目做顺序匹配，而不是按下标硬配：
 * 富文本门禁会规范化 Markdown（例如去掉 ATX 标题结尾的闭合 `#`），
 * 硬按下标会让一个多余的标题把后面全部挤偏。匹配不中时退回顺序消费。
 * 源码模式不产生元素（位置改由 CodeMirror 的行号映射算）。
 */
let headingElements: Array<HTMLElement | null> = []

function resolveHeadingElements() {
  const root = bodyRef.value?.querySelector<HTMLElement>('.doc-surface')
  if (!root) {
    headingElements = []
    return
  }
  const nodes = Array.from(root.querySelectorAll<HTMLElement>('h1, h2, h3'))
  /*
   * 标题输入框（`.doc-title-input`）是 textarea，天然不在其中，无需额外排除。
   * 仅预览模式下标题虽然是个 `<h1>`，但它由 `v-else` 渲染、不在 `.doc-surface`
   * 之内（本变量取的是 `.doc-surface` 下的标题），所以也不会被误当成正文标题。
   */
  const resolved: Array<HTMLElement | null> = []
  let cursor = 0
  for (const item of outline.value) {
    if (cursor >= nodes.length) {
      resolved.push(null)
      continue
    }
    let matched = -1
    for (let probe = cursor; probe < nodes.length; probe += 1) {
      if (nodes[probe].textContent?.trim() === item.text) {
        matched = probe
        break
      }
    }
    if (matched === -1) matched = cursor
    cursor = matched + 1
    resolved.push(nodes[matched])
  }
  headingElements = resolved
}

/**
 * 某个标题的**视口纵坐标**（window 坐标系）。
 *
 * 三条渲染路径统一用视口坐标：
 *  - 富文本 / 预览：直接读 `h1~h3` 的矩形；
 *  - 源码：CodeMirror 的 DOM 是虚拟渲染的，视口外的行没有元素，
 *    所以走它的行块高度映射（`lineBlockAt`）。
 *
 * 为什么统一成视口坐标：这样 `contentTop` 表达的就是「标题相对滚动内容顶部的位置」，
 * 三种模式（含 CodeMirror 可能出现的内部滚动）共用一套换算，
 * 不需要假设「谁在滚动」。
 *
 * 注意这里的测量结果**只用于锚点跳转与「当前小节」判定，不再决定刻度画在哪一行**
 * —— 刻度是等距目录（见上文 `measureOutline`）。
 */
function measureHeadingViewportTop(index: number): number | null {
  if (effectiveMode.value === 'source') {
    const item = outline.value[index]
    const measured = item ? sourceRef.value?.lineViewportTop(item.line) : null
    return measured ?? null
  }
  const element = headingElements[index]
  if (!element) return null
  return element.getBoundingClientRect().top
}

/**
 * 内容总高与当前滚动位置（视口坐标系下的换算基准）。
 *
 * 富文本 / 预览 / 源码三种模式实测都由外层 `.doc-editor-body` 滚动
 * （CodeMirror 的 `.cm-scroller` 在本项目布局里会塌陷成内容全高，并不滚动），
 * 所以这里统一读外层容器，不再分模式。
 *
 * 同时给出 `max`：判断「是否已滚到底」需要它 —— 文档末尾的标题无法被滚到顶部
 * （下方内容不够），必须单独处理（见 `measureOutline`）。
 */
function scrollMetrics(): { position: number; max: number } | null {
  const body = bodyRef.value
  if (!body) return null
  return {
    position: body.scrollTop,
    max: Math.max(body.scrollHeight - body.clientHeight, 0),
  }
}

/** 重算刻度与当前小节（内容、尺寸或滚动变化时调用）。 */
function measureOutline() {
  /*
   * 文档正在切换（父级 openDocument 的 await 期间）：正文区已被「加载中」替换，
   * 而 `document` / `markdown` / `outline` 三者还都是**上一篇**的值 ——
   * 此刻继续测量，等于把上一篇的刻度画到正在打开的这篇上。
   *
   * 必须在这里清空而不是只靠模板的 `v-if`：`outlineTicks` 是上一次留下的数组，
   * 轨道重新挂载的那一帧会先按旧数组画出旧刻度（表现为「切文档瞬间闪一下旧锚点」），
   * 要等这一轮 rAF 重算才会跳成新刻度。清空数据后，刻度只可能来自新文档的测量结果。
   */
  if (props.loading) {
    outlineTicks.value = []
    activeOutlineIndex.value = -1
    return
  }

  const rail = outlineRailRef.value
  if (!rail || !outline.value.length) {
    outlineTicks.value = []
    activeOutlineIndex.value = -1
    return
  }

  const railHeight = rail.clientHeight
  const usable = Math.max(railHeight - OUTLINE_PADDING * 2, 1)
  const body = bodyRef.value
  if (!body) {
    outlineTicks.value = []
    activeOutlineIndex.value = -1
    return
  }

  /*
   * 行距：等距排布，与各节篇幅完全无关。
   *
   * 默认取 `OUTLINE_ROW_STEP`；标题多到一屏放不下时按可用高度收窄
   * （`Math.min`），保证「全部标题始终可见、可点」这条不变量不被打破 ——
   * 命中区随之变矮，虽然不如默认宽敞，但比「有标题看不到、点不着」好得多。
   * 下限 6px 是防极端（几十个标题）时行距塌到 0、刻度叠成一坨。
   */
  const rowStep = Math.max(
    Math.min(OUTLINE_ROW_STEP, usable / Math.max(outline.value.length, 1)),
    6,
  )

  /*
   * 标题的「文档位置」换算：
   *   文档位置 = 视口纵坐标 - 容器顶边 + 当前滚动量
   * 这一步把三种模式统一到「相对滚动内容顶部」的坐标系，
   * 于是「当前小节」判定与锚点跳转都用同一份数字。
   *
   * 注意纵坐标 `top` 与它无关：刻度落在第几行只由大纲序号决定。
   * 位置测量仍然要做 —— 跳转需要 `contentTop`。
   */
  const bodyTop = body.getBoundingClientRect().top
  const scrollTop = body.scrollTop

  const measured: Array<{
    index: number
    text: string
    level: 1 | 2 | 3
    top: number
    contentTop: number
  }> = []

  for (let index = 0; index < outline.value.length; index += 1) {
    const viewportTop = measureHeadingViewportTop(index)
    if (viewportTop === null) continue
    const item = outline.value[index]
    const contentTop = viewportTop - bodyTop + scrollTop
    measured.push({
      index,
      text: item.text,
      level: item.level,
      top: 0,
      contentTop,
    })
  }

  /*
   * 自上而下紧密排布：第 n 个刻度落在第 n 行，行距固定为 `rowStep`。
   *
   * 起点偏移半个行距，让刻度**居中于自己的行**——否则第一个刻度的按钮
   * 有一半探出轨道上边缘（刻度靠 `translateY(-50%)` 定位在给定坐标上）。
   */
  const startTop = OUTLINE_PADDING + rowStep / 2
  for (let i = 0; i < measured.length; i += 1) {
    measured[i].top = startTop + rowStep * i
  }

  outlineRowStep.value = rowStep
  outlineTicks.value = measured.map((tick) => ({ ...tick, visible: true }))

  /* 当前小节：比较「当前滚动位置」与「各标题的文档位置」。 */
  const metrics = scrollMetrics()
  if (!metrics) {
    activeOutlineIndex.value = -1
    return
  }
  /*
   * 当前小节 = 最后一个「顶边已越过视口顶部」的标题。
   *
   * 阈值用 `OUTLINE_PROBE`（比跳转落点 `OUTLINE_LAND_OFFSET` 大 8px）：
   * 两者相等时会在边界上做浮点比较，平滑滚动的落点小数会让判定随机倒向
   * 上一节（实测过）。余量保证「跳完必然算作已越过」。
   */
  let active = -1
  if (metrics.max > 0 && metrics.position >= metrics.max - 2) {
    /*
     * 已经滚到底：文档末尾的标题**无法**被滚到容器顶部（它们下方的内容不够高），
     * 所以按「已越过顶部」判定会永远选不中最后几节 —— 表现为「滚到底、点了最后
     * 一个锚点，高亮却还停在倒数第二节」（实测过）。滚到底时直接取最后一个标题。
     */
    active = measured.length ? measured[measured.length - 1].index : -1
  } else {
    const probe = metrics.position + OUTLINE_PROBE
    for (const tick of measured) {
      if (tick.contentTop <= probe) active = tick.index
      else break
    }
    // 文档开头：还没有任何标题越过顶部，但用户显然「在第一节里」，
    // 所以退化为高亮第一节，而不是整条轨道都没有高亮。
    if (active === -1 && measured.length) active = measured[0].index
  }
  activeOutlineIndex.value = active
}

/** 等 CodeMirror 完成一次渲染/测量（它每帧在 rAF 里更新视口）。 */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
  })
}

/**
 * 点击锚点：滚动到对应标题。
 *
 * 源码模式需要**收敛**而不是一次算出：`contentTop` 对视口外的折行行只有估算值，
 * 一次性滚过去会偏几百像素（实测偏差 441~562px）。所以先瞬时跳到估算位置把目标行
 * 带进视口，此时它被真实渲染、再量就是真值，据此校正一次即可。
 * 富文本 / 预览的标题元素始终在 DOM 里，一次就准，无需校正。
 */
function scrollToOutline(outlineIndex: number) {
  const target = outlineTicks.value.find((tick) => tick.index === outlineIndex)
  const body = bodyRef.value
  if (!target || !body) return

  /*
   * 先放光标，再滚动 —— 顺序不能反。
   *
   * 源码模式把光标移到目标行后，浏览器会为了「让被聚焦的元素可见」而做一次
   * 最小滚动，把容器滚到「刚好露出该行」的位置（实测落在 5065 而非预期的目标位置），
   * 于是随后设置的滚动位置被它盖掉。先 focus / 放光标、后滚动，才能让我们的
   * 滚动意图成为最后一次写入。
   */
  const isSource = effectiveMode.value === 'source'
  if (isSource) {
    const item = outline.value[outlineIndex]
    if (item) {
      sourceRef.value?.setCursor(item.line)
      sourceRef.value?.focus()
    }
  }

  const land = (offset: number, smooth: boolean) => {
    body.scrollTo({
      top: Math.max(offset - OUTLINE_LAND_OFFSET, 0),
      behavior: smooth ? 'smooth' : 'auto',
    })
  }

  if (!isSource) {
    // 富文本 / 预览：标题矩形始终是真值，落点用 `contentTop` 即可。
    land(target.contentTop, true)
    activeOutlineIndex.value = outlineIndex
    return
  }

  // 源码：瞬时跳到估算位置 → 等一帧让目标行渲染 → 用真值校正（最多几轮）。
  land(target.contentTop, false)
  activeOutlineIndex.value = outlineIndex
  void (async () => {
    for (let pass = 0; pass < 3; pass += 1) {
      await nextFrame()
      measureOutline()
      const current = outlineTicks.value.find((tick) => tick.index === outlineIndex)
      if (!current) return
      const desired = Math.max(current.contentTop - OUTLINE_LAND_OFFSET, 0)
      if (Math.abs(desired - body.scrollTop) <= 1) return
      land(current.contentTop, false)
    }
    // 最后一次仍用平滑滚动，避免瞬移感（此时距离已很小）。
    const settled = outlineTicks.value.find((tick) => tick.index === outlineIndex)
    if (settled) land(settled.contentTop, true)
  })()
}

/**
 * 滚动 / 尺寸变化后的重算，用 rAF 节流。
 *
 * `@scroll.capture` 挂在正文容器上，能一并收到 CodeMirror 内部 `.cm-scroller`
 * 冒上来的滚动事件 —— 否则源码模式滚动时刻度会不动。
 */
let outlineFrame = 0

function scheduleOutlineMeasure() {
  if (outlineFrame) return
  outlineFrame = window.requestAnimationFrame(() => {
    outlineFrame = 0
    measureOutline()
  })
}

/** 内容 / 模式 / 文档变化：等 DOM 更新后再重解析标题映射并量位置。 */
let outlineObserver: ResizeObserver | null = null

function refreshOutline() {
  void nextTick(() => {
    resolveHeadingElements()
    scheduleOutlineMeasure()
  })
}

/* ------------------------------------------------------------------ 挂载 */

onMounted(() => {
  loadZoom()
  loadSplitPreview()
  applySplitBandHeight()
  refreshOutline()
  if (typeof ResizeObserver !== 'undefined' && bodyRef.value) {
    outlineObserver = new ResizeObserver(() => {
      applySplitBandHeight()
      scheduleOutlineMeasure()
      /*
       * 顺带把标题高度重算一次。
       *
       * 标题换成 textarea 之后，它是否折行、折几行都是**宽度**的函数；而宽度
       * 不经过任何响应式数据（窗口拉伸、两侧侧栏拖拽都只改布局），上面那条
       * `titleDraft / mode / loading` 的 watch 一条也接不到。少了这里，
       * 「把窗口拖窄 → 标题多折一行 → 第二行被裁掉」会一路跑到用户发现问题。
       *
       * 复用正文容器这个观察者而不是给标题单挂一个：它已经覆盖了全部会改变
       * 正文区宽度的场景（拖拽侧栏时正文区就是被观察的元素本身）。
       * 不额外做节流 —— 该回调里已有 rAF 节流的刻度测量，而 `syncTitleHeight`
       * 只读一次 `scrollHeight`（在已经发生的重排之后读，不再触发新的重排）。
       */
      syncTitleHeight()
    })
    outlineObserver.observe(bodyRef.value)
  }
})

onBeforeUnmount(() => {
  /* 编辑器自身的清理在其组件内部完成 */
  cancelFidelityAudit()
  clearTextHighlights(DOC_HIGHLIGHT_NAME)
  outlineObserver?.disconnect()
  outlineObserver = null
  if (outlineFrame) window.cancelAnimationFrame(outlineFrame)
  outlineFrame = 0
  if (syncSettleHandle) window.cancelAnimationFrame(syncSettleHandle)
  syncSettleHandle = 0
  cancelGeometryWatch()
  if (followGuardHandle) window.cancelAnimationFrame(followGuardHandle)
  followGuardHandle = 0
})

/**
 * 内容 / 模式 / 文档变化后重新映射并测量。
 *
 * 富文本序列化会改动 Markdown 的行（标题会渲染成 DOM 元素后才可测量），
 * 而 `markdown` 是由编辑器回写的，所以这里以它的变化为触发点。
 *
 * `loading` 也必须在监听列表里，且**两个方向都依赖它**：
 *  - 变为 true（点了左侧另一篇文档）：立刻清空刻度并卸载轨道，做到「一开切就隐藏」；
 *  - 变为 false（新文档到货）：此时轨道刚被 `v-if` 重新挂载，尺寸与标题元素都是新的，
 *    必须再量一次才能把刻度画出来。
 * 少了它，加载完成那一刻没有任何事件去触发重测 —— 表现就是「切完文档锚点一直空着」。
 */
watch([outline, effectiveMode, () => props.document?.id, () => props.loading, zoom], () => {
  /*
   * 可视区高度只有在文档加载完成后才是终值 —— 加载期间正文区被「加载中」占着，
   * `scrollHeight` 小到不会出现滚动条，此时量出来的 `clientHeight` 偏大；
   * 而右栏的高度正是照它算的，不重算就会比可视区高一截（底部内容压在状态栏后面）。
   */
  applySplitBandHeight()
  refreshOutline()
})

/* --------------------------------------------------------------- 缩放持久化 */

function loadZoom() {
  try {
    const raw = localStorage.getItem(ZOOM_KEY)
    const parsed = raw ? Number.parseFloat(raw) : Number.NaN
    if (Number.isFinite(parsed)) zoom.value = Math.min(1.6, Math.max(0.8, parsed))
  } catch {
    /* ignore */
  }
}

function persistZoom() {
  try {
    localStorage.setItem(ZOOM_KEY, String(Number(zoom.value.toFixed(2))))
  } catch {
    /* ignore */
  }
}

function adjustZoom(delta: number) {
  zoom.value = Math.min(1.6, Math.max(0.8, Number((zoom.value + delta).toFixed(2))))
  persistZoom()
}

const zoomLabel = computed(() => `${Math.round(zoom.value * 100)}%`)

/* ------------------------------------------------------- 源码模式的同步预览 */

/**
 * 「同步预览」开关：源码编辑器与渲染结果左右**均分**两栏，右栏实时渲染左侧的 Markdown。
 *
 * 两栏读的是同一份真源 `markdown`，右栏又复用「仅预览」模式的那份 `renderMarkdown`
 * 结果（`previewHtml`），所以不存在「预览与源码不一致」的可能，也不会各自漂移出
 * 两套观感。每次输入 `markdown` 变化 → `previewHtml` 重算 → 右栏立即刷新。
 *
 * 只在**源码编辑**模式生效：富文本本身就是所见即所得，仅预览则压根没有源码可对照，
 * 这两种模式再挂一栏渲染结果都没有意义（按钮也只在源码模式出现）。
 *
 * 与字号一样持久化：它表达的是「这个用户习惯怎么读文档」，不是一次性的临时动作 ——
 * 切文档 / 切模块回来还要重新点一次会很烦。
 */
const SPLIT_PREVIEW_KEY = '8-forge-ai-document-sync-preview'
const splitPreviewEnabled = ref(false)

/** 此刻是否真的分成两栏（开关 × 当前生效模式的交集）。 */
const splitPreviewActive = computed(
  () => effectiveMode.value === 'source' && splitPreviewEnabled.value,
)

function loadSplitPreview() {
  try {
    splitPreviewEnabled.value = localStorage.getItem(SPLIT_PREVIEW_KEY) === '1'
  } catch {
    /* ignore */
  }
}

function toggleSplitPreview() {
  splitPreviewEnabled.value = !splitPreviewEnabled.value
  try {
    localStorage.setItem(SPLIT_PREVIEW_KEY, splitPreviewEnabled.value ? '1' : '0')
  } catch {
    /* ignore */
  }
}

/**
 * 分栏状态变了就让源码编辑器重新测量、并重算标题锚点。
 *
 * 改动的是**容器宽度**：CodeMirror 的折行是按量出来的宽度算的，宽度只剩一半却不让它
 * 重新测量，正文会保留按整幅宽度排出的旧折行，横向溢出到预览栏底下；折行一变，
 * 行在文档里的位置也全变了，左侧标题刻度跟着失准。
 *
 * 通过 `nextTick` 等 DOM 尺寸落地后再量：watch 回调本身默认在**更新前**执行，此刻栅格还是
 * 旧的单栏宽度，量出来的折行宽度是错的。放到 `nextTick` 里而不是直接调 `refreshOutline`
 * （它内部自己再 `nextTick`）—— 两处 `nextTick` 嵌套会让测量白白晚一帧。
 */
watch(splitPreviewActive, (active) => {
  markSyncMapDirty()
  /*
   * 分栏一开，右栏的滚动位置就**不可信**了：它是新挂载的元素，`scrollTop` 从 0 起步，
   * 但那并不代表「用户在看文档开头」。此刻若让右栏驱动对位，就会把左栏拖回文首附近。
   * 见 `previewPositionTrusted` 的说明与现场取证。
   */
  previewPositionTrusted = false
  previewSettling = true
  if (!active) {
    previewSettling = false
    cancelGeometryWatch()
    /*
     * 收起分栏：把栏高/栏位这两个变量清掉。
     *
     * 不能靠「反正右栏已经卸载了」而不清：这两个变量写在分栏容器的 `style` 上，
     * 收起后容器仍在文档里，残留的 `--doc-split-band` 会被任何复用该容器的后代读到
     * （实测：收起后仍读到 `1233px`）。
     * 清理只在 `applySplitBandHeight` 的早退分支里，所以这里必须显式喊一次。
     */
    applySplitBandHeight()
    return
  }
  void nextTick(() => {
    // 右栏高度必须先落地：它是右栏「可滚动区间」的来源，没有它 scrollTop 恒为 0，
    // 后续所有对位写入都会落空（顺序不能与 measure() 对调）。
    applySplitBandHeight()
    sourceRef.value?.measure()
    refreshOutline()
    /*
     * 主动对位一次。
     *
     * 右栏是**新挂载**的，`scrollTop` 从 0 起步；而左栏可能早就停在文档中段
     * （用户读到这里才想起来开同步预览）。不主动对齐的话，右栏会停在文首，
     * 要等用户先滚一下才会「跳」过去。
     *
     * 方向必须是**左栏驱动**：左栏是用户正在读的那一栏，位置必须保持不动。
     * 反方向会出事的实测数据见 `previewPositionTrusted` 的说明。
     *
     * 等两帧是因为 `measure()` 只是请求重排（CodeMirror 在下一帧才按新宽度算折行），
     * 此刻行高映射还是旧的，立刻换算会把目标算偏。
     */
    void nextFrame().then(() => {
      if (!splitPreviewActive.value) {
        previewSettling = false
        return
      }
      syncScroll('code')
      /*
       * 交给几何看护收尾，而不是再手写一轮 `nextFrame` + `syncScroll`。
       *
       * 半宽重排会让 CodeMirror 的高度映射连着重测好几帧（视口外的行从估算值换成
       * 实测值），「重排完没有」这件事只有**按帧比指纹**才知道 —— 手写固定两轮要么
       * 早（映射还没稳）、要么浪费。看护在几何连续一帧不变时自行退出。
       */
      armGeometryWatch('code')
      /*
       * 右栏的挂载期扰动到此为止：放行「用户滚右栏 → 驱动左栏」这条路径。
       *
       * 用一个有界的等待（一帧）而不是等看护结束：看护的退出时机取决于几何何时稳定，
       * 把它与「右栏可信」绑在一起，会在极端情况下一直挡着用户滚右栏。
       */
      void nextFrame().then(() => {
        previewSettling = false
      })
    })
  })
})

/**
 * 武装一次「分栏初始对位」——把右栏从 0 位对齐到左栏此刻在读的那一段。
 *
 * 两个时机共用：开关刚打开（`splitPreviewActive` 的 watch），以及**分栏容器刚挂载**。
 * 后一个才是「切文档后自动对位」的立足点：
 *
 *  切文档 → 正文区经过 `v-if="loading"` → 分栏容器与 CodeMirror **一起被卸载重建**。
 *  此时同步预览的开关一直是 true，所以 `splitPreviewActive` 的 watch 从头到尾不会触发
 * 第二次（它的依赖值没变），初始对位也就没人再做一遍 —— 新右栏停在 `scrollTop = 0`，
 *  而左栏（新编辑器）停在文首，此后用户滚左栏虽然还能驱动右栏，但两栏的**起点**已经错开。
 *  用户的描述正是「一但切换文档，上一轮改动的逻辑就没了，不会自动对齐了」。
 *
 * 因此容器每次挂载都要重新武装一次。三个前置条件缺一不可：
 *   - 栏高已落地（`applySplitBandHeight`，否则右栏没有可滚动区间，对位是空操作）；
 *   - CodeMirror 已按新宽度重排（`measure()` + 两帧）；
 *   - 右栏的位置还没被信任（`previewPositionTrusted`），否则说明用户已经在用右栏了，
 *     这时再按左栏对齐会把用户正看的位置推走。
 */
function armSplitAlignment(): void {
  if (!splitPreviewActive.value) return
  previewPositionTrusted = false
  previewSettling = true
  markSyncMapDirty()
  void nextTick(() => {
    if (!splitPreviewActive.value) {
      previewSettling = false
      return
    }
    applySplitBandHeight()
    sourceRef.value?.measure()
    refreshOutline()
    void nextFrame().then(() => {
      if (!splitPreviewActive.value) {
        previewSettling = false
        return
      }
      syncScroll('code')
      armGeometryWatch('code')
      void nextFrame().then(() => {
        previewSettling = false
      })
    })
  })
}

/**
 * 分栏容器挂载。用 `@vue:mounted` 而不是 `onMounted`（后者只在组件首次挂载时跑一次）：
 * 容器会随文档切换被反复重建，每次重建都要把初始对位重新武装起来（见 `armSplitAlignment`）。
 */
function onSplitContainerMounted(): void {
  armSplitAlignment()
}

/** 容器卸载（切文档的加载窗口 / 切模式）：把还在跑的看护停掉，避免它对着已卸载的 DOM 空转。 */
function onSplitContainerUnmounted(): void {
  cancelGeometryWatch()
  previewSettling = false
}

/* ------------------------------------------- 同步预览：滚动对位（两栏互相跟随） */

/**
 * 同步预览的滚动对位：滚左栏（源码）或右栏（渲染），另一栏停到**内容上对应的位置**。
 *
 * ## 为什么不能按像素比例同步
 *
 * 两栏排的是同一份内容，但高度比例完全不同：源码栏是等宽字体的原始文本（带 `#`、`**`
 * 这类语法符号，按容器宽度折行），渲染栏是排好版的正文（标题更大、段落有间距、列表有
 * 缩进、代码块带内边距）。用 `scrollTop / scrollHeight` 这类比例同步，误差会沿着文档
 * **累积** —— 实测一篇小说滚到中段时，左栏在第二十三章、右栏还停在第十九章。
 *
 * ## 做法：两栏都换算到同一条「内容轴」上
 *
 *  1. 用 `@/utils/document-split-sync` 的「渲染文本长度」轴把源码块与渲染锚点对齐
 *     （为什么用长度而不是序号，见该文件的说明）；
 *  2. 各自算出「可见区顶边此刻正对着哪个内容位置」，两个轴值之差就是要补的量；
 *  3. 把差值**换算成跟随栏自己的像素**再写入 —— 像素在这两栏之间不可通约，
 *     直接把驱动栏的像素差搬过去会在段落间距上被放大。
 *
 * 位移一律落在**内容坐标**里结算（见 `DocumentSourceEditor` 的「内容坐标」一节），
 * 而不是屏幕坐标：两栏的滚动是同一帧里先后发生的，后滚那栏照着前者的旧矩形去量，
 * 会把自己刚产生的滚动量重复计一次（实测偏出去半屏）。
 */
const SYNC_DEAD_ZONE = 2

/**
 * 「编辑器可视区高度」这个 CSS 变量的名字。
 *
 * 写在脚本里（而不是只写在样式里）是因为它必须由 JS 赋值：右栏高度不能从 CSS 推算，
 * 见 `applySplitBandHeight`。
 */
const SPLIT_BAND_VAR = '--doc-split-band'

/**
 * 右栏（sticky）的 `top`：滚动层内容坐标里，它自然位置与钉住位置的共同起点。
 *
 * 必须 = 滚动层内边距 + 上下留白，这样 `scrollTop = 0` 时它就落在自然位置上，
 * 不需要先「跳」一下再钉住（细节见 `.doc-preview-pane` 的说明）。
 */
const SPLIT_BAND_TOP_VAR = '--doc-split-band-top'

/**
 * 预览栏上下各留的空白（px）。
 *
 * `SPLIT_BAND_INSET` 同时进两处：右栏高度 = 可视区高度 − 2 × INSET，以及 `top` 里的留白。
 * CSS 变量只能传数值、传不了「同时用于高度与偏移」的语义，所以这两处由 JS 一起算出来，
 * 样式里不再各自写死 —— 改这里一处即可。
 */
const SPLIT_BAND_INSET = 4
/** 右栏高度的下限：可视区极矮（窗口被压扁）时也要留出可滚动的区间。 */
const SPLIT_BAND_MIN = 120

/**
 * 「可见区高度」与「右栏钉住位置的起点」——右栏高度的**唯一真源**。
 *
 * ## 为什么是响应式数据，而不是往容器上写内联样式
 *
 * 一开始这两个值是 `split.style.setProperty(...)` 写上去的内联自定义属性。它在
 * 「分栏刚打开」时是对的，**但切文档就丢**：切文档会让正文区经过 `v-if="loading"`，
 * 分栏容器随之被卸载、再以**新节点**重建，而 nobody 会再写一次（原先的写入只发生在
 * 分栏开关的 watch 与尺寸变化时）。
 *
 * 实测（给容器打标记后切文档）：
 *
 *   分栏开启后     → tag="A"  inline="--doc-split-band-top: 30px; --doc-split-band: 1233px;"
 *   切文档 +150ms  → tag=null inline=null                       ← 换成了新节点，变量全丢
 *   稳定后         → tag=null inline=null，右栏 clientH=scrollH=9080
 *
 * 右栏高度退回 CSS 里的 `height: var(--doc-split-band, 100%)` 兜底值 → 与整篇正文等高
 * → 自身没有可滚动区间（`scrollHeight - clientHeight = 0`）→ 对位的写入是**无声的空操作**，
 * 两栏再也对不上（同时 `position: sticky` 的 top 变成 0，右栏被钉到错误位置，顶部露出
 * 大片空白，实测 `bandTop` 变成 −9330px）。
 *
 * 改成绑定之后，这两个值跟着**组件**存在：容器无论被重建几次，渲染出来的新节点都会
 * 自带正确的栏高，「切文档后自动对位」才有立足点。
 */
const splitBand = ref<{ top: number; height: number } | null>(null)

/** 交给分栏容器的行内样式（`null` 时不写任何变量，右栏退化为单栏布局）。 */
const splitBandStyle = computed(() =>
  splitPreviewActive.value && splitBand.value
    ? {
        [SPLIT_BAND_TOP_VAR]: `${splitBand.value.top}px`,
        [SPLIT_BAND_VAR]: `${splitBand.value.height}px`,
      }
    : undefined,
)

const previewPaneRef = ref<HTMLElement | null>(null)
const previewBodyRef = ref<HTMLElement | null>(null)
const splitRef = ref<HTMLElement | null>(null)

/** 渲染侧的锚点（文档顺序），与源码块同序。 */
let previewAnchors: PreviewAnchor[] = []
/** 对位地图：源码块轴 + 渲染锚点轴。 */
let syncMap = buildSplitSyncMap('', [])
/** 地图是否需要按当前这份渲染结果重建（内容一变就必须重建）。 */
let syncMapDirty = true
/** 「一次事件没追上」时的补帧计数，防止目标不可达时无限空转。 */
let syncSettleFrames = 0
let syncSettleHandle = 0
/** 「驱动栏几何变了就再对一次」的帧预算，防止映射持续漂移时无限重试。 */
const GEOMETRY_WATCH_FRAMES = 20
let geometryWatchHandle = 0
/** 剩余帧预算：每次新的驱动事件都把它充满，于是连续滚动期间看护一直活着。 */
let geometryWatchBudget = 0
/** 上一次读到的驱动栏几何指纹。 */
let geometryWatchFingerprint: unknown = null
/** 本次看护盯的是哪一栏。 */
let geometryWatchOrigin: 'code' | 'preview' = 'code'
/** 看护是否已经在跑（避免同一个 rAF 链被反复启动出两条）。 */
let geometryWatchRunning = false

/**
 * 标记地图失效。
 *
 * 内容一变，渲染出来的元素就被 Vue 整体换掉了，旧的锚点引用会指向**已脱离文档**的节点
 * （`getBoundingClientRect()` 一律返回 0），必须重建。重建是懒的：等到下一次滚动再做，
 * 打字时不会因为地图未用上而白算一遍。
 */
function markSyncMapDirty(): void {
  syncMapDirty = true
}

/** 按当前渲染结果重建地图（源码块的文本长度取自真源 `markdown`）。 */
function ensureSyncMap(): void {
  if (!syncMapDirty) return
  previewAnchors = collectPreviewAnchors(previewBodyRef.value)
  syncMap = buildSplitSyncMap(markdown.value, previewAnchors.map((anchor) => anchor.size))
  syncMapDirty = false
}

/**
 * 可见区（两栏共用的那条横向带）顶边的视口纵坐标。
 *
 * 取**右栏自身的顶边**，而不是外层分栏容器的顶边。对位要回答的是「这条屏幕线上，
 * 两栏各显示到哪一段」，而右栏被 `position: sticky` 钉在编辑器可视区顶边之后，它的
 * 顶边已经离开分栏容器的顶边 —— 继续用容器顶边，这条带子会被算到屏幕外面去，
 * 整条换算链随之整体偏移。左栏在可视区顶边之上的那段（标题输入框）本来就没有对应物，
 * 所以取右栏顶边不会丢掉任何可比对的内容。
 */
function bandTopViewportY(): number | null {
  const pane = previewPaneRef.value
  if (!pane) return null
  return pane.getBoundingClientRect().top
}

/**
 * 重算「编辑器可视区高度」并交给 CSS 变量（`--doc-split-band` / `--doc-split-band-top`）。
 *
 * 右栏的高度与它被钉住的位置都必须由 JS 给：栅格行的行高由**左栏**（CodeMirror 的整篇
 * 正文，通常长得多）决定，CSS 里的 `100%` 拿到的是行高而不是可视高度 —— 右栏于是与正文
 * 等高，自身没有可滚动区间，`pane.scrollTop` 恒为 0，对位的写入全部落空
 * （详见 `.doc-preview-pane`）。
 *
 * 只读 `clientHeight` + 一次 `getComputedStyle`，都在同一帧内完成，不会引起布局抖动。
 *
 * ## 写进响应式数据，而不是 DOM 内联属性
 *
 * 切文档会让正文区经过 `v-if="loading"`，分栏容器被卸载重建；写在新节点上的内联变量
 * 会在重建时**整批消失**（实测见 `splitBand` 的说明）。写进 `splitBand` 之后，值跟着
 * 组件走：容器重建多少次，渲染出来的节点都自带正确的栏高。
 *
 * 早退分支必须**清空**而不是「什么都不做」：`splitPreviewActive` 若为假，`splitBandStyle`
 * 本来就不会输出变量，但保留旧数值会让下一次开分栏时「先按旧文档的高度渲染一帧」。
 */
function applySplitBandHeight(): void {
  const body = bodyRef.value
  if (!splitPreviewActive.value || !body) {
    splitBand.value = null
    return
  }
  // 滚动层的内容起点（内边距顶边）：sticky 的 top 以滚动容器的内边为参照，
  // 而它的内边距顶边正好就是内容的第一行 —— 用它做基准，右栏在 scrollTop=0 时
  // 落在自然位置，滚起来之后钉在与左栏正文同一屏的顶部。
  const styles = window.getComputedStyle(body)
  const padTop = Number.parseFloat(styles.paddingTop) || 0
  const band = Math.max(body.clientHeight - SPLIT_BAND_INSET * 2, SPLIT_BAND_MIN)
  splitBand.value = {
    top: Math.round(padTop + SPLIT_BAND_INSET),
    height: Math.round(band),
  }
}

/**
 * 源码栏：可见区顶边此刻对应的内容轴值；无法换算时返回 -1。
 *
 * 顶边落在哪一行**读真实渲染行**（`lineAtViewportY`），不走 CodeMirror 的高度映射。
 * 这是「左右对不上」的第二个根因：映射对视口外的折行行只有估算值，而**大跨度滚动**
 * 恰好在它重测之前就完成了 —— 此刻映射给出的行号能偏出上百行
 * （实测：左栏第 1026 行被读成第 1180 行）。
 * 视口内一定有已渲染的行，读它的矩形是精确值，也就不需要「先滚过去再量一次」收敛。
 */
function codeAxisAtBandTop(): number {
  const source = sourceRef.value
  const bandTop = bandTopViewportY()
  if (!source || bandTop === null || !syncMap.blocks.length) return -1
  const hit = source.lineAtViewportY(bandTop)
  if (!hit) return -1
  const index = blockIndexOfLine(syncMap, hit.line)
  if (index < 0) return -1
  const inner = blockInnerFraction(syncMap.blocks[index], hit.line, hit.fraction)
  return sourceAxisValue(syncMap, index, inner)
}

/** 渲染栏：可见区顶边此刻对应的内容轴值；无法换算时返回 -1。 */
function previewAxisAtBandTop(): number {
  const pane = previewPaneRef.value
  const bandTop = bandTopViewportY()
  if (!pane || bandTop === null || !previewAnchors.length) return -1
  const paneRect = pane.getBoundingClientRect()
  const offset = bandTop - paneRect.top + pane.scrollTop
  const anchorOffset = (anchor: PreviewAnchor): number =>
    anchor.el.getBoundingClientRect().top - paneRect.top + pane.scrollTop

  // 二分：最后一个「顶边不高于可见区顶边」的锚点就是当前正在显示的那一段。
  let low = 0
  let high = previewAnchors.length - 1
  let index = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (anchorOffset(previewAnchors[mid]) <= offset) {
      index = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  if (index < 0) index = 0

  const anchor = previewAnchors[index]
  const rect = anchor.el.getBoundingClientRect()
  const fraction =
    rect.height > 0 ? Math.min(Math.max((offset - (rect.top - paneRect.top + pane.scrollTop)) / rect.height, 0), 1) : 0
  return anchorAxisValue(syncMap, index, fraction)
}

/**
 * 源码栏：把某个内容轴值滚到可见区顶边时，外层容器应有的 `scrollTop`。
 *
 * **目标行在视口内时优先读真实矩形**（`lineViewportGeometry`），不再全程走
 * CodeMirror 的高度映射。
 *
 * 映射是估算：对视口外、且从未实测过的折行行只能按平均行高折算，累计误差实测
 * 441~562px（`DocumentSourceEditor` 的 `lineViewportTop` 注释里有同一份数据）。
 * 右栏驱动时目标行通常就在左栏视口附近（误差可达一段），用估算就会「总是差一段」 ——
 * 实测：右栏滚到 70%，左栏停在「标记21-3」，
 * 而右栏是「标记21-4」。
 *
 * 行在视口外（需要跨屏跳）时仍退回映射 + `contentYAtViewportY`：那种情形下一次算不准，
 * 但几何看护会在目标行进入视口后按真实矩形再收敛一轮。
 */
function codeScrollTopForAxis(value: number): number | null {
  const body = bodyRef.value
  const source = sourceRef.value
  const bandTop = bandTopViewportY()
  if (!body || !source || bandTop === null) return null
  const { blockIndex, fraction } = sourceAtAxisValue(syncMap, value)
  const block = syncMap.blocks[blockIndex]
  if (!block) return null
  const { line, fraction: lineFraction } = blockAxisToLine(block, fraction)

  const rendered = source.lineViewportGeometry(line)
  if (rendered) {
    // 目标点在视口里的当前纵坐标 → 让它落到可见区顶边，需要滚动「它到顶边的距离」。
    const pointViewportY = rendered.top + rendered.height * lineFraction
    return body.scrollTop + (pointViewportY - bandTop)
  }

  const targetContentY = source.lineContentY(line) + source.lineContentHeight(line) * lineFraction
  const currentContentY = source.contentYAtViewportY(bandTop)
  return body.scrollTop + (targetContentY - currentContentY)
}

/** 渲染栏：把某个内容轴值滚到可见区顶边时，预览栏应有的 `scrollTop`。 */
function previewScrollTopForAxis(value: number): number | null {
  const pane = previewPaneRef.value
  const bandTop = bandTopViewportY()
  if (!pane || bandTop === null || !previewAnchors.length) return null
  const { anchorIndex, fraction } = anchorAtAxisValue(syncMap, value)
  const anchor = previewAnchors[anchorIndex]
  if (!anchor) return null
  const paneRect = pane.getBoundingClientRect()
  const rect = anchor.el.getBoundingClientRect()
  const anchorTop = rect.top - paneRect.top + pane.scrollTop
  const current = bandTop - paneRect.top + pane.scrollTop
  return pane.scrollTop + (anchorTop + rect.height * fraction - current)
}

/**
 * 我们**自己写入**某一栏之后，它还会冒出几个 scroll 事件 —— 这些事件必须忽略。
 *
 * ## 不忽略会怎样（实测的根因）
 *
 * 对位是「一栏驱动、另一栏跟随」。但程序化写 `scrollTop` 同样会派发 scroll 事件，
 * 于是跟随栏立刻被当成「用户在滚它」，反过来驱动一次 —— 方向调转，而反方向那一趟
 * 走的是 CodeMirror 的**高度估算**（`lineBlockAt` 对视口外未实测的折行行只能按平均
 * 行高折算，`DocumentSourceEditor` 的注释里自己记着实测偏 441~562px）。
 *
 * 结果是两栏并不会收敛到「用户所在的内容位置」，而是收敛到「彼此一致、但都被估算
 * 偏了一截」的**假固定点**。实测（真实滚轮 +
 * 只统计**完全可见**的行，排除了「半截行 vs 整块」造成的假误差）：
 *
 *   - 左栏甩动 4 轮后停下 2s：残差中位 **−97px**、最差 −171px，且**不再收敛**；
 *   - 拖右栏滚动条后停下 2s：残差中位 −43~−120px；
 *   - 慢速滚轮 50 次：稳定在 −59~−83px 下不来。
 *
 * 「停下 2s 还在」这一点排除了「跟手延迟」（那种误差会自行收敛到 0），
 * 也排除了纯轴算错（`块差` 恒为 0）。
 *
 * ## 为什么用「帧数」而不是时间窗口
 *
 * scroll 事件是在帧前派发、且会被合并的，与帧一一对应；按帧计数既不会因为主线程
 * 卡顿而提前失效，也不会无谓地把用户接下来的真实滚动吃掉（只有 2 帧，约 33ms）。
 */
let codeFollowGuard = 0
let previewFollowGuard = 0
let followGuardHandle = 0

/** 记下「刚写过这一栏」，让它随后 2 帧内的 scroll 事件不计入驱动。 */
function armFollowGuard(which: 'code' | 'preview'): void {
  if (which === 'code') codeFollowGuard = 2
  else previewFollowGuard = 2
  if (followGuardHandle) return
  const tick = (): void => {
    if (codeFollowGuard > 0) codeFollowGuard -= 1
    if (previewFollowGuard > 0) previewFollowGuard -= 1
    if (codeFollowGuard > 0 || previewFollowGuard > 0) {
      followGuardHandle = window.requestAnimationFrame(tick)
      return
    }
    followGuardHandle = 0
  }
  followGuardHandle = window.requestAnimationFrame(tick)
}

/**
 * 右栏的滚动位置是否已经**可信**。
 *
 * 刚挂载的右栏 `scrollTop` 恒为 0，但那并不代表「用户在看文档开头」—— 只是还没被同步过。
 * 此期间若让右栏驱动对位，换算出「内容在文首」再写回左栏，用户就会看到
 * 「一点同步预览，正文跳回前面十几节」。
 *
 * 实测（把 `scrollTop` 换成带调用栈的存取器取证）：
 * 修前那几次把左栏往回拖的写入全部来自 `onPreviewScroll` → `syncScroll('preview')`，
 * 左栏顶部段落从「标记29」跳成「标记17」；修后同一次操作不再有这类写入，左栏位置不动。
 *
 * 因此：分栏开启时置 false，**首次按左栏对齐**（即向右栏写入过位置）之后置 true。
 * 此后用户自己滚右栏就能正常驱动左栏 —— 那条路径不受影响。
 */
let previewPositionTrusted = false

/**
 * 是否处于「分栏刚开启、正在做初始对齐」的窗口内。
 *
 * 这段窗口里两栏的几何都还没稳定：右栏刚挂载（自身测量与渲染会挪动滚动位置）、
 * CodeMirror 也刚按半宽重排完。此时右栏冒出来的任何 `scroll` 事件都不能当真 ——
 * 让它驱动对位就会把左栏往回拖（实测：`syncScroll` → body 从 6580 被写回 4000）。
 *
 * 因此窗口内一律忽略右栏驱动的同步，只保留**左栏驱动**方向的初始对齐；
 * 初始对齐本身也跑两轮（见 `splitPreviewActive` 的 watch），窗口在最后一轮之后关闭。
 */
let previewSettling = false

/**
 * 由某一栏驱动一次对位。
 *
 * 目标位置是「**驱动栏**此刻的可见区顶边所对应的内容位置」，换算成跟随栏自己的像素。
 * 以驱动栏为准（而不是各让一半）：用户眼睛盯着的是他正在滚的那一栏，
 * 让它保持不动、另一栏来对齐，滚动才有「跟手」的感觉。
 */
function syncScroll(origin: 'code' | 'preview'): void {
  if (!splitPreviewActive.value) return
  ensureSyncMap()
  if (!syncMap.blocks.length || !previewAnchors.length) return

  /*
   * 靠近文档末尾时改用**底边**锚定，而不是顶边。
   *
   * 两栏的**总高度并不相等**（源码栏带语法符号、等宽字体，通常更高；实测《瞳渊》：
   * 左栏可滚动 59707px、右栏 53686px，差约 6000px）。顶边锚定的对位在文档中段是准的，
   * 但越接近末尾，右栏越早触底：左栏还能继续滚 6000px，右栏已经停在 `max` 上不动 ——
   * 于是最后这一屏多内容**根本对不上**，而且怎么滚都不会自愈（跟随栏的写入被浏览器
   * 钳制，是无声的空操作）。用户看到的正是「滚到后面，左右差了一整节」。
   *
   * 处理方式与 VS Code 的 Markdown 同步预览同源：一旦驱动栏距离底部不足一屏，
   * 就改成「让两栏**距底部的余量**相等」——末尾区域因此必然对齐，且在中段到末尾之间
   * 平滑过渡（进入这个区间的第一帧会把跟随栏一次对齐到余量相等，不会跳变）。
   */
  const driverScroll = origin === 'code' ? bodyRef.value?.scrollTop ?? 0 : previewPaneRef.value?.scrollTop ?? 0
  const driverClient = origin === 'code' ? bodyRef.value?.clientHeight ?? 0 : previewPaneRef.value?.clientHeight ?? 0
  const driverMax = origin === 'code' ? bodyScrollMax() : paneScrollMax()
  const followerClient = origin === 'code' ? previewPaneRef.value?.clientHeight ?? 0 : bodyRef.value?.clientHeight ?? 0
  const followerMax = origin === 'code' ? paneScrollMax() : bodyScrollMax()

  if (driverMax - driverScroll <= Math.max(driverClient, followerClient)) {
    const target = Math.max(followerMax - (driverMax - driverScroll), 0)
    const current = origin === 'code' ? previewPaneRef.value?.scrollTop ?? 0 : bodyRef.value?.scrollTop ?? 0
    const tailDelta = target - current
    if (Math.abs(tailDelta) < SYNC_DEAD_ZONE) {
      syncSettleFrames = 0
      return
    }
    writeFollower(origin, tailDelta)
    return
  }

  const anchorAxis = origin === 'code' ? codeAxisAtBandTop() : previewAxisAtBandTop()
  if (anchorAxis < 0) return
  const target = origin === 'code' ? previewScrollTopForAxis(anchorAxis) : codeScrollTopForAxis(anchorAxis)
  if (target === null) return

  const current =
    origin === 'code' ? previewPaneRef.value?.scrollTop ?? 0 : bodyRef.value?.scrollTop ?? 0
  const delta = target - current
  if (Math.abs(delta) < SYNC_DEAD_ZONE) {
    // 追上了：把补帧预算还回去，否则累计 8 帧之后「拖滚动条」这类大跨度操作就再也补不动。
    syncSettleFrames = 0
    return
  }

  /*
   * **一次写到位**，不再按可视高截断位移。
   *
   * 截断（原先的 `syncMaxStep`）是为了「地图异常时别一次跳到天边」，但代价是
   * 「拖滚动条 / 惯性甩动」这类一次性大跨度永远追不满：一次拖动可能要求跟随栏移动
   * 两万像素，而单次上限只有可视高的两倍，补帧预算（8 帧）也不够 ——
   * 实测右栏一次跳到 35% 后，左栏只追到 48% 就停住（应到 35%），残差 5890px。
   *
   * 现在敢一次到位，是因为**回环已被 `armFollowGuard` 封死**：写跟随栏后它冒出的
   * scroll 事件不再反向驱动，所以不存在「写一大步 → 对方反过来把我推回去」的震荡。
   * 轴值本身就落在 `[0,1]`，反算出的 `scrollTop` 必然在合法区间内（越界由浏览器钳制），
   * 不需要再用截断当保险。
   */
  const applied = writeFollower(origin, delta)

  /*
   * 写入被**钳制**时（目标超出该栏可滚动区间）才补帧：钳制让实际位移小于要求，
   * 此时继续补帧也追不上，但补帧会在下一帧重新读一次真实几何 —— 若两栏在这期间
   * 因布局变化而变得可追，就能收敛。正常路径下 `writeFollower` 一次到位，这里不触发。
   */
  if (Math.abs(delta) > Math.abs(applied) + 1) scheduleSyncSettle(origin)
}

/** 左栏（外层滚动容器）的可滚动上限。 */
function bodyScrollMax(): number {
  const body = bodyRef.value
  return body ? Math.max(body.scrollHeight - body.clientHeight, 0) : 0
}

/** 右栏的可滚动上限。 */
function paneScrollMax(): number {
  const pane = previewPaneRef.value
  return pane ? Math.max(pane.scrollHeight - pane.clientHeight, 0) : 0
}

/**
 * 把位移写进**跟随栏**，返回**实际**落下的位移量。
 *
 * 「实际」是必要的：写入可能被浏览器钳制（目标超出该栏可滚动区间，或右栏内容比左栏短
 * 而先触底），此时返回值小于 `amount`，调用方据此决定是否补帧。
 *
 * 同时挡掉它随之冒出的 scroll 事件 —— 不挡，跟随栏立刻被当成「用户在滚它」再反向驱动
 * 一次，而反方向那一趟走的是 CodeMirror 的估算高度，两栏会一起漂到假固定点
 * （见 `armFollowGuard`）。
 */
function writeFollower(origin: 'code' | 'preview', amount: number): number {
  if (origin === 'code') {
    const pane = previewPaneRef.value
    if (!pane) return 0
    const before = pane.scrollTop
    pane.scrollTop = before + amount
    // 右栏的位置从此可信：它已经表达过「左栏此刻在看哪一段」。
    previewPositionTrusted = true
    armFollowGuard('preview')
    return pane.scrollTop - before
  }
  const body = bodyRef.value
  if (!body) return 0
  const before = body.scrollTop
  body.scrollTop = before + amount
  armFollowGuard('code')
  return body.scrollTop - before
}

function scheduleSyncSettle(origin: 'code' | 'preview'): void {
  if (syncSettleFrames >= 8) return
  syncSettleFrames += 1
  if (syncSettleHandle) window.cancelAnimationFrame(syncSettleHandle)
  syncSettleHandle = window.requestAnimationFrame(() => {
    syncSettleHandle = 0
    syncScroll(origin)
  })
}

/**
 * 取「驱动栏几何」的指纹 —— 用来判断本次对位读到的内容位置是否可信。
 *
 * ## 为什么必须看护它
 *
 * 源码栏的**行位置**由 CodeMirror 的高度映射与已渲染行共同决定，而这两者都比
 * 「一次性大跳」慢：`body.scrollTop` 在同一帧里就跳过去了，CodeMirror 却要到
 * **下一帧**（`EditorView.measure` 里）才把 DOM 换成新视口的行。
 *
 * 于是「拖滚动条 / 惯性甩动 / 点大纲」这类一次性大跳会踩到一个空窗：位置已经是新的，
 * 但 `lineAtViewportY` 读到的还是**跳转前**那几行的矩形 —— 据此算出的轴值近似停在原地
 * （甚至接近 0），跟随栏被写到文首附近。
 *
 * 实测：左栏一次跳到 25%，左栏顶部已经是
 * 「标记6-5」，而右栏只被推到「标记2-2」；跳到 50% 时左栏「标记14-3」、右栏「标记8-1」。
 * 同一脚本里**右栏驱动**的三例全部对位成功 —— 因为右栏的矩形是同步更新的、不存在空窗。
 *
 * ## 指纹取什么
 *
 *  - 源码栏：`contentHeight`（对高度重测最敏感，且与滚动位置无关）+ 可见区首行的
 *    **真实渲染行号**（`lineAtViewportY`）。大跳之后这个行号会在下一帧突变，
 *    正是我们要捕捉的信号；
 *  - 预览栏：`scrollHeight`（渲染结果不变时恒定；右栏的矩形同步更新，通常不需要看护）。
 *
 * 看护期间每帧做两件事：先 `syncScroll` 一次（把跟随栏推到**此刻**的正确位置），
 * 再比指纹；连续若干帧不变化且已经收敛就退出。
 */
function driverGeometry(origin: 'code' | 'preview'): unknown {
  if (origin === 'code') {
    // 取一次 `sourceRef`：多次读 ref 可能在两者之间被卸载（切模式）而拿到不一致的读数。
    const source = sourceRef.value
    return source ? source.geometryAnchor() : null
  }
  const pane = previewPaneRef.value
  return pane ? Math.round(pane.scrollHeight) : null
}

/**
 * 启动「驱动栏几何看护」（幂等：已在跑就只续帧预算）。
 *
 * 为什么不能像原先那样「写完跟随栏后**同步**比一次指纹」：那样必然读到旧值 ——
 * 空窗期里 CodeMirror 的 DOM 还没换，同帧读两次当然是同一个数，于是永远判「没变」、
 * 永远不补帧。必须**按帧**复查，等 CodeMirror 把新视口渲染出来。
 */
function armGeometryWatch(origin: 'code' | 'preview'): void {
  geometryWatchOrigin = origin
  geometryWatchBudget = GEOMETRY_WATCH_FRAMES
  if (geometryWatchRunning) return
  geometryWatchRunning = true
  geometryWatchFingerprint = driverGeometry(origin)
  const tick = (): void => {
    geometryWatchHandle = 0
    if (!splitPreviewActive.value || geometryWatchBudget <= 0) {
      geometryWatchRunning = false
      geometryWatchBudget = 0
      geometryWatchFingerprint = null
      return
    }
    geometryWatchBudget -= 1
    const before = geometryWatchFingerprint
    // 先按**此刻**（可能已换血的）几何再对一次，再记录新指纹。
    syncScroll(geometryWatchOrigin)
    const after = driverGeometry(geometryWatchOrigin)
    geometryWatchFingerprint = after
    if (after === before) {
      // 几何与上一帧一致 → CodeMirror 已完成重测（本轮看护收工）。
      geometryWatchRunning = false
      geometryWatchBudget = 0
      geometryWatchFingerprint = null
      return
    }
    geometryWatchHandle = window.requestAnimationFrame(tick)
  }
  geometryWatchHandle = window.requestAnimationFrame(tick)
}

/** 停止看护（收起分栏 / 卸载时调用，避免遗留的 rAF 继续驱动）。 */
function cancelGeometryWatch(): void {
  if (geometryWatchHandle) window.cancelAnimationFrame(geometryWatchHandle)
  geometryWatchHandle = 0
  geometryWatchRunning = false
  geometryWatchBudget = 0
  geometryWatchFingerprint = null
}

/**
 * 正文容器滚动（源码栏与外层容器是同一个滚动源）。
 *
 * 这一个处理器同时承担两件事：重算左侧标题刻度（原先挂在模板上的
 * `scheduleOutlineMeasure`），以及在同步预览下驱动右栏对位。合并成一个入口是为了
 * 保证**两者看到的是同一次滚动**：分别挂两个监听时，Vue 会按声明顺序调用，
 * 刻度与对位读到的 `scrollTop` 可能一个在补帧前、一个在补帧后。
 *
 * 预览栏自己滚动时事件也会冒到这里（`capture` 监听），要按 `target` 区分开：
 * 那种情况由 `onPreviewScroll` 处理，两边同时算会互相打架。
 */
function onBodyScroll(event: Event): void {
  scheduleOutlineMeasure()
  if (!splitPreviewActive.value) return
  const pane = previewPaneRef.value
  if (pane && event.target instanceof Node && pane.contains(event.target)) return
  /*
   * 这一栏刚被**我们**写过（是跟随方），它冒出来的 scroll 事件不是用户意图 ——
   * 让它驱动会把刚对齐好的两栏再推走。见 `armFollowGuard`。
   */
  if (codeFollowGuard > 0) return
  syncScroll('code')
  /*
   * 续上几何看护。
   *
   * 必须在这里而不是在 `syncScroll` 里面：`syncScroll` 也会被看护自己每帧调用，
   * 在它内部续帧会把「已经收敛、准备退出」的看护重新拉活，变成永久空转。
   *
   * 放在事件入口还顺带覆盖了一个更要紧的情形：一次性大跳时，本次读数可能是**跳转前**
   * 的（旧视口），算出来的目标恰好落在死区里而提前返回 —— 那种情况下 `syncScroll`
   * 内部根本没有机会启动任何补帧，只有事件入口知道「刚刚发生了一次滚动」。
   */
  armGeometryWatch('code')
}

/**
 * 预览栏自身滚动。
 *
 * 不再过滤事件来源：右栏滚到底后，滚动会顺着滚动链传给外层容器，那边冒上来的
 * `scroll` 事件与右栏自己的事件在这里是同一件事（都是「右栏到顶/到底了，左栏接着走」），
 * 统一按「右栏驱动」处理即可。这不产生互相打架的回环 —— 驱动方在 `syncScroll` 里
 * 永远是**不动**的那一侧，只有跟随方会被写入。
 *
 * 唯一的例外是**刚挂载**的右栏：它的 `scrollTop` 还是 0，却会因为自身的测量/渲染
 * 冒出几个 scroll 事件。此时若让它驱动，就会把左栏拖回文首附近
 * （见 `previewPositionTrusted`，含实测的调用栈取证）。
 */
function onPreviewScroll(): void {
  if (!splitPreviewActive.value) return
  if (!previewPositionTrusted || previewSettling) return
  /*
   * 「正在按左栏驱动对齐、而左栏几何还没稳」期间，右栏冒出来的 scroll 事件同样不能当真。
   *
   * 这种事件的来源是**我们自己**对右栏的写入（被 `armFollowGuard` 挡掉的那条路径）：
   * 若放它反过来驱动一次，反方向那一趟读的是左栏尚未重测完的几何 —— 就是
   * `previewPositionTrusted` 注释里那次「正文跳回前面十几节」。
   *
   * 窗口由看护自己的退出条件封顶（几何连续一帧不变即收工，实测 1~2 帧）：
   * 常态滚动下只挡住约一帧，不影响用户滚右栏。
   */
  if (geometryWatchRunning && geometryWatchOrigin === 'code') return
  /* 右栏刚被我们写过（它是跟随方）→ 这不是用户在滚它。见 `armFollowGuard`。 */
  if (previewFollowGuard > 0) return
  syncScroll('preview')
  /*
   * 右栏自身几何是同步更新的（`getBoundingClientRect` 立刻反映 `scrollTop` 的变化），
   * 但**左栏的跟随写入**要等下一帧才知道有没有被折行重测改写。同理续上看护，
   * 让「右栏滚到中段、左栏差一段」这类残差收敛掉。
   */
  armGeometryWatch('preview')
}

/**
 * 渲染结果变了：地图失效。
 *
 * 以 `previewHtml` 而不是 `markdown` 为准：只有渲染结果真的变了，锚点元素才会被替换；
 * 纯空白改动（缩进、行尾空格）渲染结果按字符串比较完全相同，地图仍然有效，不必重建。
 */
watch(previewHtml, markSyncMapDirty)

/** 缩放改变字号，折行与段落高度全变 —— 尺寸随之重算（地图本身不受影响，重建一次最省心）。 */
watch(zoom, markSyncMapDirty)

/* ------------------------------------------------------ 暴露给父级（AI 应用） */

/** 整体替换正文（AI「应用到文档」）。 */
function replaceAllContent(next: string) {
  markdown.value = next
  loadedEpoch.value += 1
  auditFidelityNow()
  emit('update:content', next)
}

/** 追加到正文末尾（AI「追加到文档」）。 */
function appendContent(next: string) {
  if (!next.trim()) return
  const merged = markdown.value.trim()
    ? `${markdown.value.trimEnd()}\n\n${next.trim()}\n`
    : `${next.trim()}\n`
  replaceAllContent(merged)
}

/**
 * 仅预览模式里的外链：单击交系统默认浏览器打开。
 *
 * 预览区是 `v-html` 渲染的只读内容，`marked` 产出的 `<a>` 不带 `target`，
 * 若不管，点击会让整个应用窗口导航到外站（界面白屏且回不来）。
 *
 * 复用统一的处理函数：双击选词、拖选、Shift/Cmd 组合键都不会误触发。
 */
const { onLinkPointerDown, onLinkClick } = createExternalLinkHandlers()

/* ------------------------------------------------------------------ 模式菜单 */

const modeOptions: Array<{ value: DocumentEditMode; label: string; hint: string; icon: string }> = [
  { value: 'rich', label: 'modeRich', hint: 'modeRichHint', icon: 'text' },
  { value: 'source', label: 'modeSource', hint: 'modeSourceHint', icon: 'code' },
  { value: 'preview', label: 'modePreview', hint: 'modePreviewHint', icon: 'eye' },
]

const modeMenuOpen = ref(false)

function pickMode(mode: DocumentEditMode) {
  modeMenuOpen.value = false
  emit('update:mode', mode)
  void nextTick(() => {
    if (mode === 'rich') richRef.value?.focus()
    else if (mode === 'source') sourceRef.value?.focus()
  })
}

const currentModeMeta = computed(() =>
  modeOptions.find((option) => option.value === effectiveMode.value) ?? modeOptions[0],
)

function closestFrom(target: EventTarget | null, selector: string): Element | null {
  if (!(target instanceof Element)) return null
  return target.closest(selector)
}

function closeModeMenu(event: MouseEvent) {
  if (!closestFrom(event.target, '.doc-mode-control')) modeMenuOpen.value = false
}

watch(modeMenuOpen, (open) => {
  if (open) document.addEventListener('click', closeModeMenu)
  else document.removeEventListener('click', closeModeMenu)
})

onBeforeUnmount(() => document.removeEventListener('click', closeModeMenu))

/* -------------------------------------------------------------- 更多菜单 */

/**
 * 标题栏右侧的「···」下拉。
 *
 * 用与模式菜单同款的「点空白关闭」策略，但两者各自记账：
 * 复用同一个监听会互相干扰（关模式菜单时把更多菜单也关掉），
 * 因此各自维护一个 watch + 卸载清理（见 `closeModeMenu`）。
 *
 * 菜单里目前有「文档详情」「分享」「导出 Markdown」三项，做成下拉是为了后续加功能
 * （重命名 / 移动空间…）时不必再改标题栏布局。
 *
 * 「导出 Markdown」原先是一枚独立图标按钮（在查找与办公助手开关之间）。收进来是因为
 * 它本就是「对这篇文档做的事」之一，与同组的分享放一起更好找；释放出来的位置也让
 * 右侧工具栏（模式 / 同步预览 / 查找 / 助手）保持一行不换行。
 */
const moreMenuOpen = ref(false)
const infoModalOpen = ref(false)

type MoreMenuAction = 'info' | 'share' | 'feishu' | 'export'

function pickMoreAction(action: MoreMenuAction) {
  moreMenuOpen.value = false
  if (action === 'info') infoModalOpen.value = true
  // 分享：交给父级（它持有文档与防抖落库，并且是唯一能弹 toast 的一层）。
  if (action === 'share') emit('share-document')
  // 推送到飞书：同样交给父级 —— 那一边还要先探通道身份，动作全在主进程与父级。
  if (action === 'feishu') emit('feishu-document')
  // 导出：同样交给父级（落库 / 弹系统保存框 / toast 都在那边）。
  if (action === 'export') emit('export-document')
}

/*
 * 「推送到飞书」按钮的文案与图标。
 *
 * 与分享按钮同款：状态由父级查（主进程记账），这里只接收 `feishuBound`。
 * 已绑定时文案变成「更新飞书文档」—— 用户点之前就知道这一下会改掉云端那一篇的内容，
 * 而不是以为又生成了一篇新的。
 */
const feishuLabel = computed(() =>
  props.feishuBound ? t('document.menuFeishuUpdate') : t('document.menuFeishu'),
)

/*
 * 「分享」按钮在详情下方，文案会随「这篇是否已经分享过」变化。
 *
 * 状态由父级查（主进程记账），这里只接收：`shareUrl` 有值即已分享过，
 * 按钮文案从「分享」变成「更新分享链接」—— 用户点之前就知道这一下会改掉外发链接的内容，
 * 而不是以为又生成了一条新的。
 */
const shareLabel = computed(() =>
  props.shareUrl ? t('document.menuShareUpdate') : t('document.menuShare'),
)

/** 分享按钮的小图标：有链接时画「外链」，否则画分享箭头。 */
const shareIcon = computed(() => (props.shareUrl ? 'link' : 'share'))

function closeMoreMenu(event: MouseEvent) {
  if (!closestFrom(event.target, '.doc-more-control')) moreMenuOpen.value = false
}

watch(moreMenuOpen, (open) => {
  if (open) document.addEventListener('click', closeMoreMenu)
  else document.removeEventListener('click', closeMoreMenu)
})

onBeforeUnmount(() => document.removeEventListener('click', closeMoreMenu))

/**
 * 切文档时收起下拉与详情弹窗。
 *
 * 下拉里两项都作用于「当前这一篇」（时间 / 来源 / 外发链接），留着就是错的。
 * 详情弹窗的数据由它的父级按 `documentId` 自己 watch，这里不再重复关它 ——
 * 分享弹窗则不同：它的打开状态在父级，发布的是父级手里的那篇，因此也不在这里关。
 */
watch(
  () => props.document?.id,
  (next, previous) => {
    if (previous === next) return
    moreMenuOpen.value = false
    infoModalOpen.value = false
  },
)

/** 标题编辑：本地即时反馈，提交交给父级落库（防抖在父级做）。 */
const titleDraft = ref('')
const titleInputRef = ref<HTMLTextAreaElement | null>(null)

/** 打开 / 切换文档时把真源标题灌进草稿（AI 改名后由父级回写，走下面那条 watch）。 */
watch(() => props.document?.id, () => {
  titleDraft.value = props.document?.title ?? ''
}, { immediate: true })

/**
 * 父级回写标题（AI「改标题」/ 另一处入口改名）时同步草稿，避免界面停在旧值。
 *
 * `next === titleDraft.trim()` 时**不回写**：落库那边（`renameDocument`）会 trim，
 * 于是「用户刚敲了一个尾部空格」这种情形下回填值只差空格，却会把光标顶回开头。
 * 只差首尾空白就不动草稿 —— 真值在库里已经是 trimmed 的，界面留着用户敲的那份更跟手。
 */
watch(() => props.document?.title, (next) => {
  if (typeof next !== 'string' || next === titleDraft.value) return
  if (next === titleDraft.value.trim()) return
  titleDraft.value = next
})

/**
 * 标题框最多显示几行；超出的部分在框内滚动。
 *
 * 强制换行不能无限长：标题若贴满半屏，正文会被挤到视口外，反而更难读。
 * 三行足以放下常见的长标题（实测「OMP 接入 webhook 功能，支持第三方调用api
 * 的模型会话」在当前栏宽下正好两行），再长就交回滚动 —— 文字一个不丢。
 */
const TITLE_MAX_ROWS = 3

/**
 * 标题框按内容自增高 —— 换行后高度必须跟着长，否则第二行会被裁掉。
 *
 * ## 为什么不能纯 CSS
 *
 * 没有「textarea 高度随内容」的 CSS：`height: auto` 在 textarea 上就是它的
 * `rows` 属性值，`field-sizing: content` 目前只有 Chromium 123+ 认、且本项目
 * 还要兼容旧内核。因此沿用项目里已有做法（`ChatComposer.syncComposerHeight`）：
 * 先把高度归零让浏览器按内容重排，再读 `scrollHeight` 写回。
 *
 * `height` 与 `rows` 都不含边框，但 `box-sizing: border-box`（style.css 全局）
 * 让写回的高度包含 padding/border，所以换算里要把它加回去，否则每行会矮 2px 左右、
 * 最后一行被裁一半。
 */
/**
 * 上一次实际写进标题框的高度（px），用于判断「高度真的变了没有」。
 *
 * 只有高度变了才需要让锚点刻度重测：标题从 1 行长成 2 行会把下面所有标题整体
 * 下推一整行（~37px），而刻度的 `contentTop` 是在测量时算出来存下的，不经过任何
 * 响应式数据 —— 不重测的话，此后点锚点会稳稳地偏掉那一行的高度。
 * 反过来，同一个行数内打字高度不变，就不该白跑一遍全文标题的测量。
 */
let titleHeightApplied = -1

function syncTitleHeight() {
  const el = titleInputRef.value
  if (!el) return
  // 只读态（AI 生成中）没有输入行为，但同样要按内容撑开 —— 不区分读写。
  const styles = window.getComputedStyle(el)
  const lineHeight = Number.parseFloat(styles.lineHeight)
  const padTop = Number.parseFloat(styles.paddingTop) || 0
  const padBottom = Number.parseFloat(styles.paddingBottom) || 0
  const borderTop = Number.parseFloat(styles.borderTopWidth) || 0
  const borderBottom = Number.parseFloat(styles.borderBottomWidth) || 0
  const vertical = padTop + padBottom + borderTop + borderBottom

  el.style.height = 'auto'
  const contentHeight = el.scrollHeight
  const maxHeight = Number.isFinite(lineHeight) && lineHeight > 0
    ? lineHeight * TITLE_MAX_ROWS + vertical
    : contentHeight
  const target = Math.min(contentHeight, maxHeight)
  el.style.height = `${target}px`
  // 只有真的超出上限才出现框内滚动，正常标题不带滚动条。
  el.style.overflowY = contentHeight > maxHeight + 1 ? 'auto' : 'hidden'

  /*
   * 高度变了 → 正文标题整体位移了，锚点刻度必须重测。
   * 0.5px 的容差：同一行数下 `scrollHeight` 是整数、`target` 由它算出，
   * 理论上完全相等；留一点余量只为挡掉极端的亚像素抖动，不放过真正的换行。
   */
  if (Math.abs(target - titleHeightApplied) > 0.5) {
    titleHeightApplied = target
    refreshOutline()
  }
}

function onTitleInput(event: Event) {
  titleDraft.value = (event.target as HTMLTextAreaElement).value
  /* 输入后同步一次高度：`titleDraft` 的 watch 是异步的，而这一帧 DOM 里
     换行已经发生，直接量最跟手（也避免连打时高度一格一格地跳）。 */
  syncTitleHeight()
  emit('update:title', titleDraft.value)
}

/* ------------------------------------------------- 标题 ⇄ 正文的首尾衔接 */

/**
 * 把焦点交给正文**开头**（富文本 / 源码两套编辑器各有一个入口）。
 *
 * 返回「是否真的转移了焦点」：调用方据此决定要不要 `preventDefault` —— 正文编辑器
 * 尚未挂载时（切文档、加载中）吞掉按键会让 Enter 变成「什么都不发生」，
 * 看起来像输入框坏了。仅预览模式同理（那时也没有可编辑正文）。
 */
function focusBodyStart(): boolean {
  /*
   * 先显式把滚动容器拉回顶部。
   *
   * 不能指望编辑器自己滚：真正的滚动容器是外层 `.doc-editor-body`，源码模式下
   * CodeMirror 的 `.cm-scroller` 在本项目布局里塌陷成内容全高（见
   * `DocumentSourceEditor` 的 `contentYAtViewportY` 注释），`scrollIntoView`
   * 够不到外层；富文本那边同理。不归零就会出现「光标进了正文第一行，
   * 屏幕上却还停在原来那段」。
   */
  const toTop = () => bodyRef.value?.scrollTo({ top: 0 })
  if (effectiveMode.value === 'rich') {
    if (!richRef.value) return false
    toTop()
    richRef.value.focusStart()
    return true
  }
  if (effectiveMode.value === 'source') {
    if (!sourceRef.value) return false
    toTop()
    sourceRef.value.focusStart()
    return true
  }
  return false
}

/**
 * 标题框里按 ↓ / Enter：进正文。
 *
 * 三个前提，缺一条就放行给 textarea 的默认行为：
 *  - 只读（仅预览 / AI 生成中）时没有可编辑正文；
 *  - ↓ 带选区时是「收起选区」，交给默认行为；
 *  - ↓ 只在**最后一个视觉行**上才跳 —— 长标题会折成最多三行，第一行按 ↓
 *    必须能往下走一行，否则多行标题就没法用键盘上下移动了（判定见
 *    `isCaretOnLastVisualLine`）。Enter 没有「往下走一行」的语义，任何行都直接跳。
 */
function onTitleKeydown(event: KeyboardEvent) {
  if (readOnly.value) return
  // 输入法组字期间（中文选词）的 Enter / ↓ 属于输入法，不能拿走。
  if (event.isComposing || event.keyCode === 229) return

  if (event.key === 'Enter') {
    /*
     * 先无条件 preventDefault：标题是单值字段，**任何**情况下都不能被敲进硬换行
     * （换行只来自自动折行）—— 这是改动前 `@keydown.enter.prevent` 留下的约束。
     * 焦点转不转移是次要的：正文编辑器没就绪时宁可「回车什么也不发生」，
     * 也不能让标题里多出一个换行符。
     */
    event.preventDefault()
    focusBodyStart()
    return
  }

  if (event.key === 'ArrowDown') {
    const el = event.currentTarget as HTMLTextAreaElement | null
    if (!el) return
    if (el.selectionStart !== el.selectionEnd) return
    if (!isCaretOnLastVisualLine(el)) return
    // ↓ 不同：转不走就交给 textarea 自己处理（在单行标题里它本就不动），不需要拦截。
    if (!focusBodyStart()) return
    event.preventDefault()
  }
}

/**
 * 正文首行按 ↑ 回来：把光标放到标题**末尾**并把焦点交过去。
 *
 * 落点取末尾而不是开头：从正文往上走，用户接下来多半是接着改标题后缀
 * （`方案` → `方案（终稿）`），落在末尾不用再按 End。
 */
function onBodyExitToTitle() {
  const el = titleInputRef.value
  if (!el) return
  el.focus()
  const end = el.value.length
  el.setSelectionRange(end, end)
  /* 焦点进入时若标题框在滚动位置之外（正文滚到很下面就看不见标题了），
     `focus()` 会让最近的滚动容器自动把它带进来；这里不需要额外处理。 */
}

/**
 * 内容 / 文档 / 字号变化后重算标题高度。
 *
 * 触发源逐条都要（少一条就在某条路径上留下「第二行被裁掉」）：
 *  - `titleDraft`：输入、切文档、AI 改名、父级回写；
 *  - `document?.id`：切文档时 `<textarea>` 会被重建（`v-if` 在承载它的分支里），
 *    新节点上的行内 height 是空的 —— 必须重新量一次；
 *  - `mode`：切到「仅预览」时 textarea 被换成 `<h1 class="doc-title-text">`
 *    （走 CSS 自动换行），切回编辑态是新节点，同样要重新量；
 *  - `loading`：加载中正文区被「加载中」替换，textarea 还没挂载，
 *    此刻量到的是 `null`；变为 false 后必须补量一次；
 *  - `zoom`：**当前是防御性的** —— 标题字号写死 `1.95rem`，不随 `--doc-zoom` 缩放，
 *    所以此刻它不会真的改变行高。留着是防止将来标题接入缩放时漏掉这一处
 *    （那种情形下同一个标题可能从两行变一行）。
 *
 * 另外宽度变化（窗口 / 侧栏拖拽）**不走这个 watch**，改由 `ResizeObserver` 兜：
 * 换行是宽度的函数，窄一点就可能多折一行，而这条路径不经过任何响应式数据 ——
 * 单行 `input` 时代不存在这个问题（它压根不换行），是 textarea 带来的新失效面。
 *
 * `immediate` 是必须的：挂载时首帧若没人量，标题就停在 `rows="1"` 的高度上，
 * 出现「明明两行、只显示一行」。此处量不到元素（首帧 ref 还未绑定）也无妨 ——
 * ref 是响应式模板引用，绑定/解绑时本 watch 会自动重跑。
 *
 * 放在 `nextTick` 之后：`titleDraft` 变化到 DOM 更新之间还差一帧，此刻量到的
 * 是旧文本的 `scrollHeight`。
 */
watch([titleDraft, () => props.document?.id, () => props.mode, () => props.loading, zoom], () => {
  void nextTick(syncTitleHeight)
}, { immediate: true })

const saveStateText = computed(() => {
  if (props.saveError) return t('document.saveFailed', { message: props.saveError })
  if (props.saving) return t('document.saving')
  if (props.dirty) return t('document.unsaved')
  return t('document.saved')
})
</script>

<template>
  <section class="doc-editor">
    <!-- 极简头部：Kun 的 Work 模块同样只有文件名 + 模式 + 导出，没有成排的格式化按钮 -->
    <header class="doc-editor-head">
      <div class="doc-editor-tabs">
        <span class="doc-tab active">
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M4 2.4h5l3 3v8.2H4Z" />
            <path d="M9 2.6v3h2.9" />
          </svg>
          <span
            class="doc-tab-name"
            :class="{ 'is-untitled': !(document?.title ?? '').trim() }"
          >{{ (document?.title ?? '').trim() || t('document.untitled') }}</span>
        </span>

        <!--
          「···」更多操作：紧跟在文件名之后（左侧，而不是右侧工具栏）。
          目前只有「文档详情」一项；做成下拉是为了后续扩展（重命名 / 移动空间 /
          导出…）时不必再动标题栏布局。
        -->
        <div class="doc-more-control">
          <button
            type="button"
            class="doc-icon-action"
            :class="{ active: moreMenuOpen }"
            :title="t('document.moreActions')"
            :aria-label="t('document.moreActions')"
            :aria-expanded="moreMenuOpen ? 'true' : 'false'"
            :disabled="!document"
            @click.stop="moreMenuOpen = !moreMenuOpen"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <circle cx="3.4" cy="8" r="1.15" />
              <circle cx="8" cy="8" r="1.15" />
              <circle cx="12.6" cy="8" r="1.15" />
            </svg>
          </button>
          <Transition name="doc-menu-fade">
            <div v-if="moreMenuOpen" class="doc-more-menu">
              <button type="button" class="doc-more-item" @click="pickMoreAction('info')">
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <circle cx="8" cy="8" r="5.8" />
                  <path d="M8 7.2v3.4M8 5.3v.6" />
                </svg>
                {{ t('document.menuDocumentInfo') }}
              </button>

              <!--
                分享：紧跟在「文档详情」下面（同一组「对这篇文档做的事」）。
                有未落库的编辑也能分享 —— 父级会把用户此刻看到的内容一起推上去，
                不会出现「刚打完字，分享出去的是上一次保存的版本」。
              -->
              <button
                type="button"
                class="doc-more-item"
                :class="{ active: Boolean(shareUrl) }"
                :disabled="!document"
                :title="shareUrl ? shareUrl : t('document.menuShareHint')"
                @click="pickMoreAction('share')"
              >
                <svg v-if="shareIcon === 'link'" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M6.6 9.4a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-1 1" />
                  <path d="M9.4 6.6a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l1-1" />
                </svg>
                <svg v-else viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <circle cx="11.6" cy="4.4" r="1.9" />
                  <circle cx="4.4" cy="8" r="1.9" />
                  <circle cx="11.6" cy="11.6" r="1.9" />
                  <path d="M6.1 7.1 9.9 5.3M6.1 8.9l3.8 1.8" />
                </svg>
                {{ shareLabel }}
              </button>

              <!--
                推送到飞书云文档：与分享并列，但走的是**另一条通道**（飞书云文档，
                不是本应用的 renderMd 落地页）。放在分享下面而不是同一项里，
                因为两者的后果不同 —— 分享产出「谁都能打开的链接」，
                这条写出「一篇归属取决于身份的云文档」。
              -->
              <button
                type="button"
                class="doc-more-item"
                :class="{ active: Boolean(feishuBound) }"
                :disabled="!document"
                :title="t('document.menuFeishuHint')"
                @click="pickMoreAction('feishu')"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M8 2.2 13.4 5.4v5.2L8 13.8 2.6 10.6V5.4z" />
                  <path d="M8 8l5.4-2.6M8 8v5.8M8 8 2.6 5.4" />
                </svg>
                {{ feishuLabel }}
              </button>

              <!--
                导出 Markdown：与分享同属「把这篇文档带出去」，放在同一组末尾。
                走父级 —— 它负责先落库再弹系统保存框，并弹「已导出到 …」的 toast。
                未选中文档时禁用（父级此刻也没有可导出的内容）。
              -->
              <button
                type="button"
                class="doc-more-item"
                :disabled="!document"
                :title="t('document.exportDocument')"
                @click="pickMoreAction('export')"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M8 13.4V6.2M5.2 9 8 6.2 10.8 9" />
                  <path d="M3.2 3.6h9.6" />
                </svg>
                {{ t('document.exportDocument') }}
              </button>
            </div>
          </Transition>
        </div>
      </div>

      <div class="doc-editor-actions">
        <span class="doc-save-state" :class="{ error: Boolean(saveError) }">{{ saveStateText }}</span>

        <span class="doc-zoom">
          <button type="button" class="doc-zoom-btn" :title="t('document.zoomOut')" @click="adjustZoom(-0.05)">−</button>
          <span class="doc-zoom-value">{{ zoomLabel }}</span>
          <button type="button" class="doc-zoom-btn" :title="t('document.zoomIn')" @click="adjustZoom(0.05)">+</button>
        </span>

        <div class="doc-mode-control">
          <button
            type="button"
            class="doc-mode-btn"
            :title="t('document.editMode')"
            @click.stop="modeMenuOpen = !modeMenuOpen"
          >
            <svg v-if="currentModeMeta.icon === 'text'" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="M3.4 4.2h9.2M8 4.2v7.6M6 11.8h4" />
            </svg>
            <svg v-else-if="currentModeMeta.icon === 'code'" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="M6 4 3 8l3 4M10 4l3 4-3 4" />
            </svg>
            <svg v-else viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="M1.8 8S4.4 3.8 8 3.8 14.2 8 14.2 8 11.6 12.2 8 12.2 1.8 8 1.8 8Z" />
              <circle cx="8" cy="8" r="1.7" />
            </svg>
            <span>{{ t(`document.${currentModeMeta.label}`) }}</span>
            <svg class="doc-mode-caret" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="M4.4 6.4 8 10l3.6-3.6" />
            </svg>
          </button>
          <Transition name="doc-menu-fade">
            <div v-if="modeMenuOpen" class="doc-mode-menu">
              <button
                v-for="option in modeOptions"
                :key="option.value"
                type="button"
                class="doc-mode-item"
                :class="{ active: option.value === effectiveMode }"
                @click="pickMode(option.value)"
              >
                <svg v-if="option.icon === 'text'" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M3.4 4.2h9.2M8 4.2v7.6M6 11.8h4" />
                </svg>
                <svg v-else-if="option.icon === 'code'" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M6 4 3 8l3 4M10 4l3 4-3 4" />
                </svg>
                <svg v-else viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M1.8 8S4.4 3.8 8 3.8 14.2 8 14.2 8 11.6 12.2 8 12.2 1.8 8 1.8 8Z" />
                  <circle cx="8" cy="8" r="1.7" />
                </svg>
                <span class="doc-mode-text">
                  <strong>{{ t(`document.${option.label}`) }}</strong>
                  <small>{{ t(`document.${option.hint}`) }}</small>
                </span>
                <span v-if="option.value === effectiveMode" class="doc-mode-check">✓</span>
              </button>
            </div>
          </Transition>
        </div>

        <button
          v-if="effectiveMode === 'source'"
          type="button"
          class="doc-icon-action"
          :class="{ active: splitPreviewActive }"
          :title="t('document.syncPreview')"
          :aria-label="t('document.syncPreview')"
          :aria-pressed="splitPreviewActive ? 'true' : 'false'"
          @click="toggleSplitPreview"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <rect x="1.6" y="2.6" width="12.8" height="10.8" rx="1.4" />
            <path d="M8 2.8v10.4" />
            <path d="M3.2 5.7h2.6M3.2 8.1h2.6M10.2 5.7h2.6M10.2 8.1h1.8" />
          </svg>
        </button>

        <button
          type="button"
          class="doc-icon-action"
          :class="{ active: searchOpen }"
          :title="t('document.searchInDocument')"
          :aria-label="t('document.searchInDocument')"
          @click="searchOpen ? closeSearch() : openSearch()"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <circle cx="7.2" cy="7.2" r="4.4" />
            <path d="M10.6 10.6 14 14" />
          </svg>
        </button>

        <!--
          导出 Markdown 已移入左侧「···」下拉（与「文档详情」「分享」同组）。
          这里不再保留独立图标：它是低频的「带出文档」动作，占着工具栏会挤压
          模式 / 查找等高频控件的横向空间。
        -->

        <!--
          办公助手开关：固定在头部工具栏最右端。
          以前它是一枚浮在右下角的圆钮 —— 实测正压在助手的发送按钮上，
          且位置随视口浮动；落到头部工具栏后位置稳定、不遮挡内容。
          状态仍由父级持有（面板的开合还牵动分栏拖拽条与 ⌘F 仲裁），这里只是开关。
        -->
        <button
          type="button"
          class="doc-icon-action doc-assistant-toggle"
          :class="{ active: assistantVisible }"
          :title="t('document.assistantTitle')"
          :aria-label="t('document.assistantTitle')"
          :aria-pressed="assistantVisible ? 'true' : 'false'"
          @click="emit('toggle-assistant')"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M8 1.8 9.4 5l3.2 1.4L9.4 7.8 8 11 6.6 7.8 3.4 6.4 6.6 5Z" />
          </svg>
        </button>

        <!-- <button
          type="button"
          class="doc-icon-action"
          :title="expanded ? t('document.exitExpandEditor') : t('document.expandEditor')"
          @click="expanded = !expanded"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path v-if="!expanded" d="M6 2.6v3.4H2.6M10 13.4V10h3.4" />
            <path v-else d="M2.6 6H6V2.6M13.4 10H10v3.4" />
          </svg>
        </button> -->
      </div>
    </header>

    <!-- 富文本模式回退提示：不静默，明确告知为什么换成了源码。
         「修复兼容」是这条提示的出路：门禁只做判定，用户拿到这句话后无处可去 ——
         点这里把那处语法交给右侧办公助手改，改完回来自动复核（见 DocumentPanel）。 -->
    <div v-if="mode === 'rich' && !richEligible" class="doc-fallback-notice">
      <span class="doc-fallback-text">
        {{ t('document.richFallback') }}
        <span v-if="richFallbackReason" class="doc-fallback-why">
          {{ t(`document.richFallbackWhy.${richFallbackReason}`) }}
        </span>
      </span>
      <button
        type="button"
        class="doc-fallback-fix"
        :disabled="!document || busy || compatRepairing"
        :title="t('document.compatRepairHint')"
        @click="emit('compat-repair')"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M8 2.2 9.1 4.7l2.5 1.1-2.5 1.1L8 9.4 6.9 6.9 4.4 5.8l2.5-1.1Z" />
          <path d="M5.4 11.6h5.2M8 10.2v2.8" />
        </svg>
        {{ compatRepairing ? t('document.compatRepairRunning') : t('document.compatRepair') }}
      </button>
    </div>

    <!-- 编辑区：滚动层 + 锚点轨道 + 吸底状态栏。
         状态栏放在滚动层**之外**才能永远吸底 —— 放里面会跟着正文一起滚走。 -->
    <div class="doc-editor-main">
      <!--
        搜索条：**浮层**，不占布局。
        放在头部之下、编辑区之上的绝对定位层里，正文不会被下推、工具栏也不会被挤窄；
        它盖在正文左上角，视觉位置与用户预期（浏览器原生查找条）一致。
        之所以不放进 `.doc-editor-body`：那是滚动层，跟着滚会让搜索条飘走。
      -->
      <div v-if="searchOpen" class="doc-search-float">
        <TextSearchBar
          ref="searchBarRef"
          v-model:query="searchQuery"
          v-model:case-sensitive="searchCaseSensitive"
          :count="searchCount"
          :active-index="searchActiveIndex"
          :placeholder="t('document.searchInDocument')"
          allow-case-sensitive
          @next="stepSearch(1)"
          @prev="stepSearch(-1)"
          @close="closeSearch"
        />
      </div>

      <!-- 标题锚点轨道：绝对定位在编辑区左侧、**不参与滚动**，
           所以刻度用「相对轨道的视口偏移」表达即可，无需感知谁在滚。
           `bottom` 让出吸底状态栏的高度，否则刻度会画到状态栏底下。

           `!loading` 是「切文档期间隐藏」的开关：父级 openDocument 里
           markdown / outline 要等 IPC 回来才换成新的一篇，这段时间轨道若照常渲染，
           画的就是上一篇的刻度（与 measureOutline 的加载期短路配合，缺一不可）。 -->
      <div
        v-if="document && !loading && outline.length"
        ref="outlineRailRef"
        class="doc-outline-rail-slot"
      >
        <DocumentOutlineRail
          :ticks="outlineTicks"
          :active-index="activeOutlineIndex"
          :row-step="outlineRowStep"
          @select="scrollToOutline"
        />
      </div>

      <div
        ref="bodyRef"
        class="doc-editor-body"
        :class="{ expanded, readonly: readOnly }"
        :style="{ '--doc-zoom': zoom }"
        @scroll.capture="onBodyScroll"
      >
        <div class="doc-editor-content">
          <p v-if="loading" class="doc-empty-hint">{{ t('common.loading') }}</p>

          <template v-else-if="document">
            <!--
              标题用 textarea 而不是 input：标题经常长到超过一行（如
              「OMP 接入 webhook 功能，支持第三方调用api 的模型会话」），单行 input
              只能横向裁掉或整条滚走，后半截永远看不见。textarea 才能换行显示，
              高度由 `syncTitleHeight` 按内容自增（上限见 TITLE_MAX_ROWS）。

              `rows="1"` 是初值：真实高度必须由脚本量（不同字号 / 缩放下行高不同），
              这里只是避免未挂载完成的那一帧先按默认 2 行画出空白。
            -->
            <textarea
              v-if="mode !== 'preview'"
              ref="titleInputRef"
              class="doc-title-input"
              rows="1"
              :value="titleDraft"
              :placeholder="t('document.titlePlaceholder')"
              :readonly="readOnly"
              @input="onTitleInput"
              @keydown="onTitleKeydown"
            ></textarea>
            <!--
              回车与 ↓ 由 `onTitleKeydown` 接管：回车进正文，↓ 在最后一个视觉行上进正文。
              换行本身仍走**自动折行**（长标题按栏宽折成多行），用户敲不出硬换行 ——
              标题是单值字段，会被左侧列表、标签栏、AI 上下文等多处按「一行」使用，
              带换行的标题在那里会变成畸形。
            -->
            <!-- 标题是独立字段（不走 Markdown 真源），标记忽略以便三种模式的命中口径一致。
                 空标题只显示占位：只读态没有输入框可放 placeholder，用同一句提示顶上。 -->
            <h1
              v-else
              class="doc-title-text"
              :class="{ 'is-untitled': !titleDraft.trim() }"
              data-search-ignore
            >{{ titleDraft.trim() || t('document.untitled') }}</h1>

            <!-- 富文本：TipTap 单文档（Kun 的富文本模式）。
                 只有门禁判定合格时才挂载 —— 不合格的文档直接走下面的源码编辑器。 -->
            <DocumentRichEditor
              v-if="effectiveMode === 'rich' && richEligible"
              ref="richRef"
              class="doc-surface"
              :value="markdown"
              :read-only="readOnly"
              :document-epoch="loadedEpoch"
              :search-query="searchQuery"
              :search-active-index="searchActiveIndex"
              :search-case-sensitive="searchCaseSensitive"
              @change="onRichChange"
              @search-count="onEditorSearchCount"
              @writing-preset="emit('writing-preset', $event)"
              @add-selection-to-chat="emit('add-selection-to-chat', $event)"
              @exit-to-title="onBodyExitToTitle"
            />

            <!--
              源码编辑：CodeMirror 6（Kun 的源码模式）。
              开启「同步预览」时，这里与右栏的渲染结果左右**均分**（见 .doc-source-split）。
              `ref` 必须仍然挂在编辑器本体上：锚点跳转、分栏后的重新测量、字号重排都通过它
              调用子组件方法，挂到外面那层容器上就全失效了。

              `:style="splitBandStyle"` 与 `@vue:mounted` / `@vue:unmounted` 一起承载
              「切文档后仍自动对位」：前者让重建后的新容器自带正确的右栏高度（见 `splitBand`），
              后者在每次重建时重新武装一次初始对位（见 `armSplitAlignment`）。
            -->
            <div
              v-else-if="effectiveMode === 'source'"
              ref="splitRef"
              class="doc-source-split"
              :class="{ split: splitPreviewActive }"
              :style="splitBandStyle"
              @vue:mounted="onSplitContainerMounted"
              @vue:unmounted="onSplitContainerUnmounted"
            >
              <DocumentSourceEditor
                ref="sourceRef"
                class="doc-surface"
                :value="markdown"
                :read-only="readOnly"
                :search-query="searchQuery"
                :search-active-index="searchActiveIndex"
                :search-case-sensitive="searchCaseSensitive"
                @change="onSourceChange"
                @search-count="onEditorSearchCount"
                @exit-to-title="onBodyExitToTitle"
              />

              <!--
                同步预览：与左侧源码共用同一份 `markdown` 真源（渲染结果即上面的 `previewHtml`），
                所以输入一个字，右栏立刻跟着变，不存在「预览落后于源码」的中间态。
                外链交给系统浏览器（复用仅预览那套处理函数），避免点击后整个应用窗口导航走。
              -->
              <div
                v-if="splitPreviewActive"
                ref="previewPaneRef"
                class="doc-preview-pane doc-preview doc-surface"
                @scroll="onPreviewScroll"
                @mousedown="onLinkPointerDown"
                @click="onLinkClick"
              >
                <div v-if="previewHtml" ref="previewBodyRef" class="markdown-body" v-html="previewHtml" />
                <p v-else class="doc-empty-hint">{{ t('document.noDocumentSelectedHint') }}</p>
              </div>
            </div>

            <!-- 仅预览：渲染结果。链接交给系统浏览器，不在应用窗口内导航。 -->
            <div
              v-else
              class="doc-preview doc-surface"
              @mousedown="onLinkPointerDown"
              @click="onLinkClick"
            >
              <div v-if="previewHtml" class="markdown-body" v-html="previewHtml" />
              <p v-else class="doc-empty-hint">{{ t('document.noDocumentSelectedHint') }}</p>
            </div>
          </template>

          <div v-else class="doc-empty">
            <svg viewBox="0 0 48 48" aria-hidden="true" focusable="false">
              <path d="M12 6h17l7 7v29H12Z" />
              <path d="M29 6.6V13h6.4" />
              <path d="M18 22h12M18 28h12M18 34h7" />
            </svg>
            <strong>{{ t('document.noDocumentSelected') }}</strong>
            <p>{{ t('document.noDocumentSelectedHint') }}</p>
          </div>
        </div>
      </div>

      <!-- 底部状态栏：永远吸底，不随正文滚走 -->
      <footer v-if="document" class="doc-editor-foot" data-search-ignore>
        <span class="doc-foot-count">{{ t('document.chars', { count: charCount }) }}</span>
        <span v-if="outline.length" class="doc-foot-outline">
          {{ t('document.outline') }}：{{ outline.map((item) => item.text || '—').join(' · ') }}
        </span>
      </footer>
    </div>

    <!-- 「文档详情」弹窗（由标题栏「···」菜单打开）。挂在编辑区外层，
         弹窗自带 Teleport，因此不受本组件的滚动层与分栏裁剪影响。 -->
    <DocumentInfoModal
      :open="infoModalOpen"
      :document-id="document?.id ?? ''"
      @close="infoModalOpen = false"
    />
  </section>
</template>

<style scoped>
.doc-editor {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  background: var(--surface);
  /*
   * 正文与吸底状态栏共用的水平内边距。
   *
   * 必须共用一个变量：状态栏移出滚动层后才「永远吸底」，但同时也**失去了**
   * `.doc-editor-body` 的内边距 —— 若各自写死数值（正文 4.5rem、状态栏 0.9rem），
   * 状态栏文字就会紧贴左侧目录、与正文左缘差出 50px 以上，看起来就是「左侧错乱」。
   * 锚点轨道的横向定位也依赖它居中于正文留白，故一并由此派生。
   */
  --doc-pad-x: clamp(1.2rem, 6vw, 4.5rem);
}

.doc-editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  flex-wrap: wrap;
  padding: 0.55rem 0.9rem;
  border-bottom: 1px solid var(--border);
}

.doc-editor-tabs {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  min-width: 0;
}

.doc-tab {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  max-width: 18rem;
  padding: 0.25rem 0.55rem;
  border-radius: 0.5rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 700;
}

.doc-tab.active {
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
}

.doc-tab svg {
  width: 0.85rem;
  height: 0.85rem;
  flex: 0 0 auto;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.3;
  stroke-linejoin: round;
}

.doc-tab-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 空标题时标签栏的占位：淡一档，与左侧列表里的占位同款语义（提示，不是真值）。 */
.doc-tab-name.is-untitled {
  color: var(--text-faint);
  font-weight: 500;
}

.doc-editor-actions {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.doc-save-state {
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 600;
}

.doc-save-state.error {
  color: var(--danger);
}

.doc-zoom {
  display: inline-flex;
  align-items: center;
  gap: 0.15rem;
  padding: 0.1rem 0.25rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg-base);
}

.doc-zoom-btn {
  width: 1.2rem;
  height: 1.2rem;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  font-size: 0.85rem;
  line-height: 1;
}

.doc-zoom-btn:hover {
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

.doc-zoom-value {
  min-width: 2.6rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.doc-mode-control {
  position: relative;
}

.doc-mode-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.3rem 0.6rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.55rem;
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 700;
}

.doc-mode-btn:hover {
  color: var(--primary-hover);
}

.doc-mode-btn svg {
  width: 0.85rem;
  height: 0.85rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-mode-btn .doc-mode-caret {
  width: 0.75rem;
  height: 0.75rem;
  margin-left: 0.1rem;
  opacity: 0.7;
}

.doc-mode-menu {
  position: absolute;
  top: calc(100% + 0.35rem);
  right: 0;
  z-index: 30;
  width: 18rem;
  padding: 0.3rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.75rem;
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.doc-mode-item {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  width: 100%;
  padding: 0.45rem 0.5rem;
  border: none;
  border-radius: 0.55rem;
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
}

.doc-mode-item:hover {
  background: rgba(184, 149, 106, 0.12);
}

.doc-mode-item.active {
  background: rgba(184, 149, 106, 0.18);
  color: var(--text-heading);
}

.doc-mode-item svg {
  width: 0.95rem;
  height: 0.95rem;
  margin-top: 0.15rem;
  flex: 0 0 auto;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-mode-text {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 0.1rem;
}

.doc-mode-text strong {
  font-size: var(--text-sm);
  font-weight: 750;
}

.doc-mode-text small {
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 500;
}

.doc-mode-check {
  color: var(--primary-hover);
  font-size: var(--text-sm);
  font-weight: 800;
}

.doc-icon-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.9rem;
  height: 1.9rem;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 0.5rem;
  background: transparent;
  color: var(--text-muted);
}

.doc-icon-action:hover {
  border-color: var(--border);
  color: var(--primary-hover);
}

.doc-icon-action.active {
  border-color: var(--primary-ring);
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

.doc-icon-action:disabled {
  color: var(--text-faint);
  opacity: 0.45;
  cursor: not-allowed;
}

.doc-icon-action svg {
  width: 0.95rem;
  height: 0.95rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/*
 * 「···」的三个点画成**实心**圆：同组其它图标都是描边风格，但 1.15r 的圆描边后
 * 只剩一个空心细圈，远看就是三个模糊的环。这里只给这一枚图标单独填充。
 */
.doc-more-control .doc-icon-action svg circle {
  fill: currentColor;
  stroke: none;
}

/* 「更多」下拉与模式菜单同源：都在标题栏按钮正下方左对齐。 */
.doc-more-control {
  position: relative;
}

.doc-more-menu {
  position: absolute;
  top: calc(100% + 0.35rem);
  left: 0;
  z-index: 30;
  min-width: 11rem;
  padding: 0.3rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.75rem;
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.doc-more-item {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  width: 100%;
  padding: 0.42rem 0.5rem;
  border: none;
  border-radius: 0.55rem;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 700;
  text-align: left;
}

.doc-more-item:hover {
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

/*
 * 已分享过的那一项：左侧留一条主色竖线而不是整块高亮。
 * 它描述的是「状态」（这篇已经有外发链接），不是「当前选中」，用块状高亮会和 hover 撞色。
 */
/* .doc-more-item.active {
  color: var(--primary-hover);
  font-weight: 800;
} */

/* .doc-more-item.active::before {
  content: '';
  width: 0.16rem;
  height: 0.95rem;
  margin-left: -0.16rem;
  border-radius: 999px;
  background: var(--primary-hover);
} */

.doc-more-item:disabled {
  opacity: 0.5;
  cursor: default;
}

.doc-more-item:disabled:hover {
  background: transparent;
  color: var(--text-secondary);
}

.doc-more-item svg {
  width: 0.9rem;
  height: 0.9rem;
  flex: 0 0 auto;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-fallback-notice {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  margin: 0;
  padding: 0.4rem 0.9rem;
  border-bottom: 1px solid var(--border);
  background: rgba(199, 145, 91, 0.09);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}

.doc-fallback-text {
  min-width: 0;
}

/* 「修复兼容」：提示条右端的一枚小按钮，不抢正文的视觉重量。 */
.doc-fallback-fix {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 0.28rem;
  margin-left: auto;
  padding: 0.2rem 0.55rem;
  border: 1px solid var(--primary-ring);
  border-radius: 0.5rem;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 700;
  white-space: nowrap;
}

.doc-fallback-fix:hover {
  background: rgba(184, 149, 106, 0.24);
}

.doc-fallback-fix:disabled {
  border-color: var(--border);
  background: transparent;
  color: var(--text-faint);
  cursor: not-allowed;
}

.doc-fallback-fix svg {
  width: 0.85rem;
  height: 0.85rem;
  flex: 0 0 auto;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-fallback-why {
  margin-left: 0.35rem;
  color: var(--text-faint);
}

/* 编辑区：滚动层 + 锚点轨道 + 吸底状态栏的定位容器 */
.doc-editor-main {
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

/*
 * 搜索条浮层：**absolute 定位，不参与 flex 布局**。
 *
 * 这是刻意的选择 —— 之前它作为 `.doc-editor-actions` 的普通子项参与排版，
 * 一打开就把「已保存 / 缩放 / 规格模式 / 导出」整排挤窄甚至换行，
 * 头部高度跳一下，正文也跟着位移，看着就是「打开搜索、界面抖了一下」。
 *
 * 浮在正文左上角之后：宽度完全由搜索条自己决定，右侧工具栏纹丝不动，
 * 正文位置也不变。`z-index` 要高于锚点轨道的 2，否则左侧刻度会画在搜索条上面。
 *
 * 不放进 `.doc-editor-body` 的原因：那是滚动层，搜索条会跟着正文一起滚走。
 */
.doc-search-float {
  position: absolute;
  top: 0.7rem;
  right: 0.9rem;
  z-index: 12;
}

.doc-editor-body {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 1.6rem var(--doc-pad-x) 3rem;
}

.doc-editor-body.expanded {
  padding-bottom: 4rem;
}

/*
 * 锚点轨道：绝对定位在编辑区左侧留白里，**不参与滚动**。
 *
 * 这是刻意的选择 —— 滚动由富文本/预览的外层容器与源码模式的 CodeMirror
 * 各自负责，若让轨道跟着其中一方滚，另一方的刻度就会错位。固定轨道 +
 * 「比例映射」的刻度表达，几种滚动方式共用一套代码。
 *
 * 宽度直接用 `--doc-pad-x`：轨道就是正文左侧那条留白本身，于是刻度天然
 * 落在正文左缘之前，窗口从 760px 到 1440px 都不会侵入正文 —— 之前用独立的
 * `clamp()` 写死位置，窄窗口下留白收窄而轨道不动，刻度就压到字上了。
 *
 * `top` 避开顶部留白，`bottom` 让出吸底状态栏，否则刻度会画到它底下。
 * 刻度纵坐标由 `ticks[].top` 给出，是「相对本轨道顶边」的偏移，
 * 所以轨道自身的 `top` 一变，整列刻度的屏幕位置会跟着整体平移。
 */
.doc-outline-rail-slot {
  position: absolute;
  top: 1.2rem;
  bottom: 2.4rem;
  left: 0;
  z-index: 2;
  width: var(--doc-pad-x);
  /* 轨道整体只接收自身刻度的点击，空白区不挡住正文的鼠标操作 */
  pointer-events: none;
}

.doc-outline-rail-slot :deep(.doc-outline-tick) {
  pointer-events: auto;
}

.doc-editor-body.expanded .doc-editor-content {
  max-width: 60rem;
  margin: 0 auto;
}

/* 三种编辑模式共用的正文容器：字体随缩放变量走。 */
.doc-surface {
  font-size: calc(1rem * var(--doc-zoom, 1));
}

/*
 * 源码编辑模式的容器：默认整幅，开启「同步预览」后左右**均分**两栏。
 *
 * 宽度用 `1fr 1fr`（而不是给某一侧写死像素）：两侧都是 `min-width: 0` 的栅格子项，
 * 于是各自严格占一半，长行由 CodeMirror 的折行与预览自身的排版消化，
 * 谁也不会把另一栏挤窄。
 */
.doc-source-split {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}

.doc-source-split.split {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}

/*
 * 源码与预览之间的分界线。
 *
 * 画在预览栏的左边框上，而不是给栅格加 `gap` 再画一条独立元素：格子相邻、宽度仍严格
 * 各占一半，视觉上只有一条线，也不会因为 1px 边框把两侧的宽度推开。
 * 首个子元素此时是 CodeMirror 宿主，给它右侧留一点内边距，文字不贴线。
 */
.doc-source-split.split > .doc-source-host {
  padding-right: 1.1rem;
}

/*
 * 同步预览栏：**自成一体的滚动区**，钉在编辑器可视区上，内容在它内部滚。
 *
 * ## 为什么不能让它跟着外层容器一起滚
 *
 * 曾经的写法是「栏高 = 内容高，滚动交给外层 `.doc-editor-body`」，看着更省事，
 * 但**对位根本落不了地**：
 *
 *  1. 外层容器的 `scrollHeight` 由**左栏**（CodeMirror 的正文）决定 —— 它与右栏内容
 *     未必等高。右栏比它矮时，外层根本滚不动，`pane.scrollTop` 恒为 0：这时把右栏
 *     「滚到某个位置」的写入是**无声的空操作**（元素没有可滚动区间，赋 `scrollTop`
 *     不产生任何变化），对位直接失效。实测一篇 1.9 万字的文档，右栏渲染出来 14158px、
 *     左栏 14289px，看着只差 131px，但按内容轴换算时两栏位置差着 444~779px ——
 *     正是「让右栏滚 500px」这类被吞掉的写入累积出来的。
 *  2. 两栏共用一个滚动量，就没有「左栏停在哪、右栏该跟到哪」这件事了：一栏的滚动
 *     原样搬给另一栏，而两栏的像素在这份内容上不可通约（见 `syncScroll` 的说明）。
 *
 * 改成右栏自己滚之后，「对位」才有定义：两个独立的滚动量，按内容轴互相换算。
 *
 * ## 高度与「钉住」都由脚本给
 *
 * 高度取 `--doc-split-band`（= 左栏可视区高度减两侧留白，见 `applySplitBandHeight`），
 * 不能写 `height: 100%`：栅格行的行高由**左栏**决定（它通常长得多），`100%` 拿到的是
 * 行高而不是可视高度 —— 那正是上面第 1 条的成因。
 *
 * `position: sticky` 再把它钉住：栅格有整篇文档那么高，不钉住的话一滚它就跑出视野，
 * 右栏等于消失了。`top` 取滚动层的内容起点（`--doc-split-band-top`），这样它在
 * `scrollTop = 0` 时就落在自然位置上、不需要先「跳」一下再钉住。
 *
 * 不用 `margin` 做留白而把留白算进 `top` / `height`：sticky 的定位约束作用在边框盒上，
 * 外边距只会改变自然位置、不影响约束 —— 两者混用时，钉住前后的上下留白会不一致。
 *
 * `overflow-x: auto` 有两层作用：
 *  - 栅格子项默认 `min-width: auto`，超宽内容（整幅插图、超长不可断词）会把**列**顶宽，
 *    两栏就不再是均分的 —— 这里用 `min-width: 0` + 自身滚动把溢出收在栏内，
 *    「左右均匀两栏」这条不变量不被内容破坏；
 *  - 溢出仍然可以横向滚到，不是直接裁掉，与仅预览模式（超宽内容由外层滚动）行为一致。
 *
 * 刻意**不设** `overscroll-behavior: contain`：右栏内容比左栏短时它会先滚到底，
 * 若禁止滚动链传递，用户把指针放在右栏上继续滚就没有任何反应（得先把鼠标挪到左栏）。
 * 允许传递后，滚到底会顺延给外层容器，再由 `onBodyScroll` 把左栏带下去 ——
 * 观感是「接着滚，左栏继续走、右栏停在底部」，正是预期行为。
 */
.doc-preview-pane {
  position: sticky;
  top: var(--doc-split-band-top, 0px);
  align-self: start;
  height: var(--doc-split-band, 100%);
  min-width: 0;
  min-height: 0;
  padding-left: 1.1rem;
  border-left: 1px solid var(--border);
  overflow-x: auto;
  overflow-y: auto;
  /*
   * 隐藏滚动条（内容照旧可滚）。
   *
   * 只隐藏**外观**，不碰滚动能力：这个栏位是同步预览的右栏，它的滚动位置由
   * `syncScroll` 按内容轴写入，用户自己也能用滚轮 / 触控板 / 顺延滚动链继续滚
   * （`overflow-y: auto` 与滚动链都没动）。因此去掉这条细滚动条不会让内容够不着，
   * 只是少了一条恒亮的视觉噪声 —— 两栏并排时它正好落在正文与预览的分界线上，
   * 观感上像把界线上又叠了一根东西。
   *
   * 两条都给：`scrollbar-width` 是标准属性（Chromium 121+ / Firefox 都认），
   * `::-webkit-scrollbar` 覆盖老内核。这与项目里 `.message-anchors`
   * （MessageAnchorsNav.vue）的处理方式一致 —— 那边也是同时写两条。
   */
  scrollbar-width: none;
}

.doc-preview-pane::-webkit-scrollbar {
  /* display: none 已足够；width/height 兜住某些内核下「隐藏了但占位」的表现。 */
  display: none;
  width: 0;
  height: 0;
}

/*
 * 文档标题：**必须能换行**（见模板里用 textarea 的说明）。
 *
 * 单行 input 时代这里只有 `display: block; width: 100%`，长标题的后半截会被
 * 横向裁掉；换成 textarea 后要补齐的是「多行输入框」自己带来的三个默认值：
 *  - `resize`：textarea 默认右下角可拖拽改大小，会把自动高度算出的尺寸拖歪；
 *  - `white-space: pre-wrap`：不写的话长英文单词 / URL 不折行，照样横向溢出；
 *  - `overflow`：由 JS 按是否需要滚动切换（见 syncTitleHeight），这里只给初值。
 *
 * 高度仍由 JS 写在行内 style 上，CSS 不写死 —— 行高随字号（`--doc-zoom`）变，
 * 写死会与现实脱节。
 */
.doc-title-input {
  display: block;
  width: 100%;
  margin-bottom: 0.9rem;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-heading);
  /* 与正文/标题同一套光标对齐处理（输入框的 caret 同样取自栈首字体度量）。 */
  font-family: var(--font-doc-display);
  font-size: 1.95rem;
  font-weight: 750;
  letter-spacing: -0.02em;
  line-height: 1.3;
  /* 多行输入框：折行策略与「拖拽改尺寸」都要显式收掉。 */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  resize: none;
  overflow-y: hidden;
}

/*
 * 自增高后浏览器会给 textarea 一个「内容高度不足时要显示滚动条」的默认行为，
 * 这里只保留纵向滚动（由 syncTitleHeight 控制显隐），横向永远不许出现 ——
 * 标题已经换行了，横向滚动条意味着还有内容被藏在右边。
 */
.doc-title-input:focus {
  outline: none;
}

/*
 * 仅预览模式的标题是 `<h1>`（`textarea` 在只读渲染里没有意义），
 * 走 CSS 自动换行。取值与上面的输入框一致，两种模式标题的行盒必须对得上，
 * 否则切模式时正文会整体跳一行。
 */
.doc-title-text {
  margin: 0 0 0.9rem;
  color: var(--text-heading);
  /* 只读标题不涉及光标；保持与可编辑态同一字体，避免两种模式字形/行盒不一致。 */
  font-family: var(--font-doc-display);
  font-size: 1.95rem;
  font-weight: 750;
  letter-spacing: -0.02em;
  line-height: 1.3;
  /* 长标题在只读态同样要换行，且与可编辑态同一条折行规则。 */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* 空标题的占位：与可编辑态的 placeholder 同一档灰度，避免只读态看起来像「真有个标题」。 */
.doc-title-text.is-untitled {
  color: var(--text-faint);
}

.doc-preview {
  font-size: calc(1rem * var(--doc-zoom, 1));
}

.doc-preview :deep(.markdown-body) {
  /* 与富文本共用同一套光标对齐字体：三种模式的行盒/字形必须一致，
     否则切换模式时正文会整体跳动 2px。 */
  font-family: var(--font-doc-reading);
  color: var(--text-reading);
  /* 与富文本正文保持同一行距（原为 1.8，换无衬线后一并收紧）。 */
  line-height: 1.62;
}

.doc-preview :deep(.markdown-body h1),
.doc-preview :deep(.markdown-body h2),
.doc-preview :deep(.markdown-body h3) {
  margin: 1.1rem 0 0.5rem;
  color: var(--text-heading);
  font-family: var(--font-doc-display);
  font-weight: 750;
  letter-spacing: -0.01em;
}

.doc-preview :deep(.markdown-body p) {
  margin: 0.55rem 0;
}

/* 外链样式与助手消息保持一致（预览区此前没有 a 规则，会用浏览器默认蓝）。 */
.doc-preview :deep(.markdown-body a) {
  color: var(--text-link);
  text-decoration: none;
  cursor: pointer;
  font-weight: 650;
  border-bottom: 1px solid rgba(143, 107, 66, 0.28);
  transition: color 0.15s, border-color 0.15s;
}

.doc-preview :deep(.markdown-body a:not([href])) {
  cursor: auto;
}

.doc-preview :deep(.markdown-body a:hover) {
  color: var(--text-link-hover);
  border-bottom-color: var(--text-link-hover);
}

.doc-preview :deep(.markdown-body ul),
.doc-preview :deep(.markdown-body ol) {
  padding-left: 1.4rem;
}

.doc-preview :deep(.markdown-body blockquote) {
  margin: 0.7rem 0;
  padding-left: 0.9rem;
  border-left: 2.5px solid rgba(184, 149, 106, 0.42);
  color: var(--text-secondary);
}

/*
 * 行内代码的样式**不在这里**，与富文本共用同一份规则 —— 见文件末尾
 * 「行内代码（三种模式共用）」一节。原先这里另写了一份，两份漂移后
 * 把预览模式的行内代码变成了「白字 + 无底色」，浅色底上直接不可见。
 */

/*
 * 预览侧图片：宽度 / 对齐按正文属性还原（与富文本同一套取值）。
 *
 * 富文本那边是 flex 容器（`.doc-image-node` 的 justify-content），预览这边没有包装层 ——
 * `buildDocumentImageHtml` 直接产出一个 `<img style="width:…" data-align="…">`，
 * 因此对齐只能靠 margin 自己写出来。两处都用 `data-align` 这一个判据，
 * 取值一一对应，切模式时图片位置不会跳。
 */
.doc-preview :deep(.markdown-body img) {
  max-width: 100%;
  height: auto;
  border-radius: 10px;
}

.doc-preview :deep(.markdown-body img[data-align='center']) {
  display: block;
  margin-left: auto;
  margin-right: auto;
}

.doc-preview :deep(.markdown-body img[data-align='right']) {
  display: block;
  margin-left: auto;
  margin-right: 0;
}

.doc-preview :deep(.markdown-body pre) {
  padding: 0.85rem 1rem;
  border-radius: 0.7rem;
  background: var(--code-panel-bg);
  color: var(--code-panel-text);
  overflow-x: auto;
}

/*
 * 底部状态栏：永远吸底。
 *
 * 它是 `.doc-editor-main`（flex column）的最后一项、且 `flex-shrink: 0`，
 * 所以滚动层无论多高都被压在它上面 —— 状态栏不会随正文滚走。
 *
 * 水平内边距与正文共用 `--doc-pad-x`：状态栏在滚动层之外，拿不到滚动层的
 * 内边距，各自写死会让「字数」比正文左缘更靠左，视觉上就是左侧错乱。
 * 右侧同样收齐，让大纲文本的右边界与正文右缘对齐。
 */
.doc-editor-foot {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 0.75rem;
  padding: 0.4rem var(--doc-pad-x);
  border-top: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-faint);
  font-size: var(--text-xs);
}

/* 字数块固定宽度并右对齐分隔线，避免字数从 4 位变 5 位时把大纲整段推走 */
.doc-foot-count {
  flex: 0 0 auto;
  padding-right: 0.7rem;
  border-right: 1px solid var(--border);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.doc-foot-outline {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-empty-hint {
  margin: 1rem 0;
  color: var(--text-faint);
  font-size: var(--text-sm);
}

.doc-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  min-height: 22rem;
  color: var(--text-faint);
  text-align: center;
}

.doc-empty svg {
  width: 3.4rem;
  height: 3.4rem;
  margin-bottom: 0.5rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
  opacity: 0.6;
}

.doc-empty strong {
  color: var(--text-secondary);
  font-size: var(--text-md);
  font-weight: 750;
}

.doc-empty p {
  margin: 0;
  font-size: var(--text-sm);
}

.doc-menu-fade-enter-active,
.doc-menu-fade-leave-active {
  transition: opacity var(--transition-fast), transform var(--transition-fast);
}

.doc-menu-fade-enter-from,
.doc-menu-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
</style>

<style>
/* ---------------------------------------------------------------- 富文本样式
 *
 * 与 Kun 的 `styles/write-rich-editor.css` 一一对应：阅读栏宽 ~720px、标题层级
 * 字号与字重、引用左边框、代码块圆角与底色、任务列表、表格。变量换成项目既有的
 * 设计令牌（--text / --border / --primary …），视觉与整站一致。
 */
.doc-surface {
  /* 选区底色：跟随主题 */
  --doc-selection-bg: rgba(184, 149, 106, 0.24);
  --doc-column: 720px;
}

.document-rich-host,
.doc-source-host {
  position: relative;
  min-height: 100%;
}

/* 源码模式必须留在等宽字体上：.doc-surface 继承进来的是正文衬线字体。 */
.doc-source-host {
  font-family: 'JetBrains Mono', 'SF Mono', 'Fira Code', Consolas, monospace;
}

/* ProseMirror 根节点：Kun 的 .write-rich-editor */
.document-rich-content .ProseMirror {
  min-height: 26rem;
  padding: 0.2rem 0 5rem;
  outline: none;
  color: var(--text-reading);
  caret-color: var(--text);
  /*
   * 用 --font-doc-reading（而非 --font-reading）：栈首是「度量校正面」，
   * 让行盒的 A/D 贴合汉字字面框，使 caret 与汉字对齐。详见 src/style.css 的说明。
   * 该面不做字形，正文字形由后面的无衬线栈（DM Sans / Noto Sans SC）绘制。
   */
  font-family: var(--font-doc-reading);
  /* 继承外层 .doc-surface 的缩放字号（标题用 em，会一起缩放）。 */
  font-size: inherit;
  /* 行距收紧到 1.62：原来的 1.78 是衬线正文的行距，换成无衬线后显得过于松散。 */
  line-height: 1.62;
  word-break: break-word;
}

/* 阅读栏宽：正文左对齐，其余留白仍可点以放置光标 */
.document-rich-content .ProseMirror > * {
  max-width: var(--doc-column);
  margin-left: 0;
  margin-right: auto;
}

.document-rich-content .ProseMirror ::selection {
  background-color: var(--doc-selection-bg);
}

.document-rich-content .ProseMirror > * + * {
  margin-top: 0.6em;
}

.document-rich-content .ProseMirror > * + h1 { margin-top: 1.8em; }
.document-rich-content .ProseMirror > * + h2 { margin-top: 1.6em; }
.document-rich-content .ProseMirror > * + h3 { margin-top: 1.3em; }

.document-rich-content .ProseMirror h1 {
  font-family: var(--font-doc-display);
  font-size: 1.875em;
  font-weight: 750;
  letter-spacing: -0.02em;
  line-height: 1.25;
  color: var(--text-heading);
}

.document-rich-content .ProseMirror h2 {
  font-family: var(--font-doc-display);
  font-size: 1.5em;
  font-weight: 750;
  letter-spacing: -0.015em;
  line-height: 1.32;
  color: var(--text-heading);
}

.document-rich-content .ProseMirror h3 {
  font-family: var(--font-doc-display);
  font-size: 1.25em;
  font-weight: 750;
  line-height: 1.4;
  color: var(--text-heading);
}

.document-rich-content .ProseMirror h4 {
  font-size: 1.06em;
  font-weight: 750;
  color: var(--text-heading);
}

.document-rich-content .ProseMirror h5,
.document-rich-content .ProseMirror h6 {
  font-size: 1em;
  font-weight: 750;
  color: var(--text-secondary);
}

.document-rich-content .ProseMirror strong { font-weight: 750; }

.document-rich-content .ProseMirror a {
  color: var(--text-link);
  text-decoration: underline;
  text-underline-offset: 3px;
  cursor: pointer;
}

.document-rich-content .ProseMirror code {
  font-family: var(--font-mono);
  font-size: 0.88em;
  color: var(--code-text);
  background-color: var(--code-bg);
  border-radius: 5px;
  padding: 0.1em 0.35em;
}

.document-rich-content .ProseMirror pre {
  font-family: var(--font-mono);
  font-size: 0.88em;
  line-height: 1.6;
  background-color: #413e3e;
  color: var(--code-panel-text);
  border: 1px solid var(--code-panel-border);
  border-radius: 12px;
  padding: 0.9rem 1rem;
  overflow-x: auto;
}

.document-rich-content .ProseMirror pre code {
  background: none;
  border-radius: 0;
  padding: 0;
  font-size: inherit;
  color: inherit;
}

.document-rich-content .ProseMirror blockquote {
  border-left: 3px solid rgba(184, 149, 106, 0.5);
  color: var(--text-secondary);
  padding-left: 1em;
  margin-left: 0;
}

.document-rich-content .ProseMirror hr {
  border: none;
  border-top: 1px solid var(--border-strong);
  margin: 1.8em 0;
  width: 100%;
}

.document-rich-content .ProseMirror ul,
.document-rich-content .ProseMirror ol {
  padding-left: 1.4em;
}

.document-rich-content .ProseMirror ul:not([data-type='taskList']) { list-style: disc; }
.document-rich-content .ProseMirror ol { list-style: decimal; }

.document-rich-content .ProseMirror ul:not([data-type='taskList']) ul:not([data-type='taskList']) {
  list-style: circle;
}

.document-rich-content .ProseMirror ol ol { list-style: lower-alpha; }
.document-rich-content .ProseMirror li > p { margin: 0; }

.document-rich-content .ProseMirror ul[data-type='taskList'] {
  list-style: none;
  padding-left: 0.2em;
}

.document-rich-content .ProseMirror ul[data-type='taskList'] li {
  display: flex;
  gap: 0.55em;
  align-items: baseline;
}

.document-rich-content .ProseMirror ul[data-type='taskList'] li > label {
  flex: 0 0 auto;
  user-select: none;
}

.document-rich-content .ProseMirror ul[data-type='taskList'] li > div {
  flex: 1 1 auto;
  min-width: 0;
}

.document-rich-content .ProseMirror ul[data-type='taskList'] input[type='checkbox'] {
  accent-color: var(--primary);
}

/*
 * ============================================================ 行内代码（三种模式共用）
 *
 * 与下面的表格同一套思路：选择器里同时写「富文本」与「仅预览」两个作用域，
 * 两种模式共用一份规则，不再各自漂移。
 *
 * 漂移是怎么发生的（本次问题）：预览区曾经自己写了一份
 *
 *     .doc-preview :deep(.markdown-body code) {
 *       background: none;
 *       color: #fff;          ← 白字
 *     }
 *
 * 上一版改了底色（`background` 从 `--code-bg` 改成 `none`），却没有同步字色，
 * 于是预览模式的行内代码变成「白字 + 无底色」——浅色纸面上直接看不见，
 * 截图里 `` `8-forge-ai` `` 就是一团红框中的空白。而富文本侧一直是
 * 「深棕字 `--code-text` + 浅金底 `--code-bg`」，同一篇 Markdown 两种观感。
 *
 * 富文本那一条（见上方 `.ProseMirror code`）保留不动，视觉一像素不变；
 * 这里只把预览侧收敛到同一组取值。将来调行内代码只需改这一处。
 *
 * 不写 `color` 的继承陷阱：`code` 的 UA 默认色在深色父级下不可控，必须显式给。
 */
.doc-preview .markdown-body code,
.document-rich-content .ProseMirror code {
  font-family: var(--font-mono);
  font-size: 0.88em;
  color: var(--code-text);
  background-color: var(--code-bg);
  border-radius: 5px;
  padding: 0.1em 0.35em;
  white-space: break-spaces;
  word-break: break-word;
  overflow-wrap: anywhere;
}

/*
 * 代码块内部的 `code` 必须“裸奔”：底色与圆角都归 `pre`，
 * 否则行内那一套会在深色代码块里再垫一层浅金底、还多出一圈内边距。
 * 富文本原先已有这条，预览侧此前完全没有 —— 一并补齐。
 */
.doc-preview .markdown-body pre code,
.document-rich-content .ProseMirror pre code {
  padding: 0;
  border-radius: 0;
  background: none;
  color: inherit;
  font-size: inherit;
}

/*
 * ============================================================ 表格（三种模式共用）
 *
 * 选择器里同时写「富文本」与「仅预览」两个作用域，**必须共用同一份规则**：
 *
 * 以前只有富文本有一套表格样式，预览区则一条 table 规则都没有。用 CDP 的
 * getMatchedStylesForNode 取证，预览表格命中的全是 user-agent 默认值，于是同一篇
 * Markdown 在两种模式下观感完全不同：
 *
 *   维度              富文本              仅预览（UA 默认）
 *   table-layout      fixed              auto
 *   border-collapse   collapse           separate（border-spacing 2px）
 *   列宽              四列各 25%         内容驱动 → 内容最短的列被压到 4.3%
 *   单元格边框        1px                none
 *   表头底色          有                 无
 *   内边距            0.45em / 0.7em     1px
 *   vertical-align    top                middle
 *   字号              0.94em             1em
 *   上下外边距        0.6em              0
 *
 * 最直观的后果是 `auto` 布局把「阶段」列压到 27px，「一纹瞳」被逐字折成竖排 ——
 * 正是截图里预览模式那一列又窄又高的原因；富文本用 fixed 均分四列，没有这个现象。
 *
 * 合并成一份之后，两种模式的表格不可能再各自漂移；将来调表格样式只需改这里一处。
 */
.doc-preview .markdown-body table,
.document-rich-content .ProseMirror table {
  border-collapse: collapse;
  width: 100%;
  font-size: 0.94em;
  margin: 0.6em 0;
  /*
   * fixed 而非 auto：auto 会按内容分配列宽，短列被压到「最短词刚好放得下」，
   * 中文可以在任意两字之间断行，于是那一列被压成一字一行。fixed 按等分列宽，
   * 与富文本一致，也不受内容长短影响（表格是四栏对照表，等宽最好读）。
   */
  table-layout: fixed;
  overflow: hidden;
  /*
   * 行高必须显式钉住，不能让它继承正文。
   *
   * 正文行高在上一版收紧到 1.62（换无衬线后松紧重新定过），表格跟着一起取 1.62：
   * 表格是正文的一部分，行距应与正文同一节奏，两处取值必须同步 ——
   * 各自写死不同数值时，实测表格与单元格一个是 24.56px、一个是 24.28px，
   * 两种模式的表格高度就对不齐了。
   *
   * 写在 table 上而不是 th/td 上：`line-height` 会以**计算值**继承给单元格，
   * 所以一条声明就让表格自身与全部单元格取到同一个像素值。
   * 富文本与预览共用这一条，两侧表格几何始终一致。
   */
  line-height: 1.62;
}

.doc-preview .markdown-body th,
.doc-preview .markdown-body td,
.document-rich-content .ProseMirror th,
.document-rich-content .ProseMirror td {
  border: 1px solid var(--border-strong);
  padding: 0.45em 0.7em;
  text-align: left;
  /* 单元格一律顶对齐：同一行里四栏文字长短不一，居中会让基线互相错开。 */
  vertical-align: top;
  position: relative;
  /*
   * fixed 布局下超长不可断词会顶出单元格，而表格带 overflow:hidden，
   * 结果是内容被裁掉。富文本侧由 `.ProseMirror { word-break: break-word }` 兜住，
   * 预览侧没有这条继承，所以显式写在这里 —— 两边取值也保持完全一致。
   */
  word-break: break-word;
}

.doc-preview .markdown-body th,
.document-rich-content .ProseMirror th {
  background-color: rgba(184, 149, 106, 0.1);
  font-weight: 750;
}

/*
 * 单元格内的段落不能带外边距。
 *
 * ProseMirror 会把每个单元格的内容包一层 `<p>`，这个 `<p>` 带着浏览器默认的
 * 上下 1em 外边距（单元格字号 13.64px 时约 13.64px）。于是同内容的表格，
 * 富文本比预览高出 2×13.64 = 27.28px 每行 —— 实测表头 64.82 vs 37.54、
 * 整表 478.74 vs 369.62，只比列宽是发现不了的。
 *
 * 这不是「两种设计」，而是 UA 默认值漏进了单元格：本项目对同一类问题已有先例 ——
 * 上面 `.ProseMirror li > p { margin: 0 }` 就是在归零 ProseMirror 塞进列表项的 `<p>`。
 * 这里按同一意图补齐，让单元格的高度只由 padding 决定，两种模式随之对齐。
 *
 * 选择收敛到「紧凑」一侧（而非给预览补上 1em 外边距）：padding 0.45em 才是
 * 作者显式写下的间距意图，单元格的空白不该由 UA 默认值决定。
 */
.doc-preview .markdown-body th > p,
.doc-preview .markdown-body td > p,
.document-rich-content .ProseMirror th > p,
.document-rich-content .ProseMirror td > p {
  margin: 0;
}

.document-rich-content .ProseMirror .selectedCell::after {
  content: '';
  position: absolute;
  inset: 0;
  background: rgba(184, 149, 106, 0.18);
  pointer-events: none;
}

.document-rich-content .ProseMirror img {
  max-width: 100%;
  border-radius: 10px;
  display: block;
  margin: 0.4em 0;
}

/*
 * ============================================================ 图片节点（可拖拽改尺寸）
 *
 * 正文里的图片由 `document-image-node.ts` 的节点视图渲染成：
 *
 *   <div class="doc-image-node" data-align="center">
 *     <div class="doc-image-frame">
 *       <img class="doc-image-node-img" …>
 *       <span class="doc-image-handle" data-dir="top-left">…（共 6 个）
 *     </div>
 *   </div>
 *
 * 因为图片是 `block` 组的原子节点，最外层那个 div 就是它自己在文档流里的盒子；
 * 下面那条 `.ProseMirror > *` 的阅读栏宽限制会自动作用到它身上（它是 ProseMirror 的
 * 直接子节点），于是对齐时不需再算栏宽 —— `justify-content` 就够了。
 *
 * 但**手柄与描边不能挂在这一层**：它的宽度恒等于整栏（阅读栏宽的**上限**），
 * 图片比栏窄时描边会横跨整栏、右侧手柄飘在图片右缘外几百像素。两者都挂在内层
 * 那个等宽的 `.doc-image-frame` 上（见下面 `.doc-image-frame` 一条）。
 */
.document-rich-content .ProseMirror .doc-image-node {
  display: flex;
  /*
   * 默认（未设置 align）左对齐：与「没写 align=…」的 Markdown 语义一致，
   * 也与改动前 `img { display: block; margin-left: 0 }` 的观感完全一样。
   */
  justify-content: flex-start;
  /*
   * 图片块与上下文之间的纵向留白。
   *
   * 这份留白原先写在 `.doc-image-node-img` 的 `margin` 上，测得「frame 比图片高
   * 0.8em」之后移到这里：`margin` 会**加大 frame 的盒子**（描边因此离图片上边缘
   * 6px 悬空）；`padding` 落在 frame 之外，图片与描边始终贴着 frame 的边。
   *
   * 用 `padding` 而不是把 `margin` 挪到这一层：这一层的 margin 会与相邻块的
   * `margin-top: 0.6em`（`.ProseMirror > * + *`）合并，图后的间距会从 1.0em 缩到
   * 0.6em；`padding` 不与任何东西合并，改动前后的纵向节奏完全一致
   * （块高仍为「图片 + 0.8em」，与原先 img 的 margin 盒相同）。
   */
  padding: 0.4em 0;
  /*
   * 定位上下文不是必需的（手柄挂在等宽的 `.doc-image-frame` 上），但保留 `relative`
   * 让这一层仍是「图片块自己的坐标系」—— 将来若要在这里加东西（拖拽提示、替换按钮），
   * 不必再回头找定位基准。
   */
  position: relative;
  /*
   * 手柄是 `position: absolute` 且向外探出 `.doc-image-frame` 的边缘，这一层必须
   * 允许溢出，否则四角的手柄会在**栏的边界**被裁掉（图片比栏窄时手柄在栏内，
   * 图片贴满栏宽时手柄正好探到栏外）。
   */
  overflow: visible;
}

.document-rich-content .ProseMirror .doc-image-node[data-align='center'] {
  justify-content: center;
}

.document-rich-content .ProseMirror .doc-image-node[data-align='right'] {
  justify-content: flex-end;
}

/*
 * 节点里的图片本体：宽度由节点属性给出（内联 `style="width:320px"`），
 * `max-width: 100%` 负责在栏宽不够时按容器压回 —— 两者叠加才是「宽度可调、但永不溢出」。
 * 高度一律不写，由浏览器按原图比例算（见 document-image-markdown.ts 的说明）。
 *
 * `margin: 0` 是必须的：上面的通用规则 `.ProseMirror img { margin: 0.4em 0 }` 仍然
 * 命中这张图（它与本条是两个独立声明块），而 frame 的盒子会把这圈 margin 一起包进去
 * —— 选中描边与手柄于是比图片上下各多出 6px 的空白框。纵向留白改由
 * `.doc-image-node` 的 `padding` 提供（见那一条的说明）。
 */
.document-rich-content .ProseMirror .doc-image-node-img {
  max-width: 100%;
  height: auto;
  border-radius: 10px;
  display: block;
  margin: 0;
}

/*
 * 图片与它的「框」：`.doc-image-frame`。
 *
 * `.doc-image-node` 是**整栏宽**的（ProseMirror 的块级子节点），手柄与选中描边不能
 * 挂在它身上 —— 那样描边永远横跨整栏、手柄永远停在栏的两端（详见
 * `document-image-node.ts` 里 nodeView 的说明与实测量值）。
 *
 * `frame` 是外层 flex 容器里的**唯一 flex item**：`width: fit-content` 让它的宽度
 * 恰好等于图片盒子（`max-width: 100%` 继续在栏窄时把图片压回），于是它是图片的
 * 精确外框 —— 手柄按它的四角定位、描边画在它身上，两者都自动跟随宽度：
 * 拖拽期间只改 `img.style.width`，`frame` 随之收放，**不需要任何同步代码**。
 */
.document-rich-content .ProseMirror .doc-image-frame {
  position: relative;
  display: block;
  width: fit-content;
  /* 图片本身的圆角由 img 给；这里跟着圆角，选中描边才贴着图片的圆角走。 */
  border-radius: 10px;
  /*
   * 手柄是 `position: absolute` 且向外探出图片边缘，宿主必须允许溢出，
   * 否则四角的手柄会被裁掉一半（看起来像「只有左右两个手柄」）。
   */
  overflow: visible;
}

/*
 * 选中态描边：画在这个等宽外框上。
 *
 * 用 `box-shadow` 而不是 `outline` 是因为它跟随 `border-radius`（图片是圆角）；
 * 也不用 `outline + outline-offset`：那条线会与手柄的描边叠成双线。
 */
.document-rich-content .ProseMirror .doc-image-node.is-selected .doc-image-frame {
  box-shadow: 0 0 0 2px var(--primary);
}

/* 只读（预览 / AI 生成中）：不给任何「可拖拽」的暗示。 */
.document-rich-content .ProseMirror .doc-image-node:not(.is-resizable) .doc-image-handle {
  display: none;
}

/*
 * 缩放手柄：四角 + 左右两边，共 6 个。
 *
 * 命中区 10px 见方（与 `document-image-node.ts` 的 HANDLE_HIT_SIZE 一致），
 * 视觉上是一枚 10px 的金色圆点 —— 与项目主色统一，且在深浅底色的图片上都看得见
 * （纯白手柄压在浅色截图上会消失）。
 */
.document-rich-content .ProseMirror .doc-image-handle {
  position: absolute;
  width: 10px;
  height: 10px;
  border: 1.5px solid var(--surface);
  border-radius: 999px;
  background: var(--primary);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.28);
  /* 手柄只接指针事件，不参与文本选择 / 拖拽图片本体。 */
  cursor: pointer;
  touch-action: none;
  z-index: 2;
}

.document-rich-content .ProseMirror .doc-image-handle[data-dir='top-left'] {
  top: -5px;
  left: -5px;
  cursor: nwse-resize;
}

.document-rich-content .ProseMirror .doc-image-handle[data-dir='top-right'] {
  top: -5px;
  right: -5px;
  cursor: nesw-resize;
}

.document-rich-content .ProseMirror .doc-image-handle[data-dir='bottom-left'] {
  bottom: -5px;
  left: -5px;
  cursor: nesw-resize;
}

.document-rich-content .ProseMirror .doc-image-handle[data-dir='bottom-right'] {
  bottom: -5px;
  right: -5px;
  cursor: nwse-resize;
}

/*
 * 左右两个边手柄：纵向居中、贴边内侧，命中区比四角更高（12×22），
 * 这样「只调宽度」这件最常用的操作有更好按的目标 —— 它的纵向范围覆盖图片中段一整片，
 * 不必精确对准图片的垂直中线。
 */
.document-rich-content .ProseMirror .doc-image-handle[data-dir='left'],
.document-rich-content .ProseMirror .doc-image-handle[data-dir='right'] {
  top: 50%;
  width: 12px;
  height: 22px;
  margin-top: -11px;
  border-radius: 4px;
}

.document-rich-content .ProseMirror .doc-image-handle[data-dir='left'] {
  left: -6px;
  cursor: ew-resize;
}

.document-rich-content .ProseMirror .doc-image-handle[data-dir='right'] {
  right: -6px;
  cursor: ew-resize;
}

/* 拖拽中：整个节点不许选中文本，指针保持 resize 光标。 */
.document-rich-content .ProseMirror .doc-image-node.is-resizing {
  user-select: none;
}

/* ============================================================ 行首「+」块手柄
 *
 * 光标所在行左缘那枚加号（见 DocumentRichEditor 的 updateBlockHandle）。
 * 与浮层一样是 `position: fixed` 的屏幕坐标浮标，所以样式与它放在同一处。
 */
.doc-block-handle {
  position: fixed;
  /*
   * 79 与浮层的 80 相邻：两者同时出现时浮层压在上面。
   * 它们实际不会重叠（加号在正文左缘之外、浮层在正文之内），但同一层级里
   * 让浮层在上更符合直觉 —— 面板是主体，加号只是它的触发器。
   */
  z-index: 79;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 0.4rem;
  background: var(--surface-raised);
  color: var(--text-muted);
  /*
   * `translateY(-50%)` 把按钮对齐到**行盒的纵向中心**（left/top 给的是行中心）。
   *
   * 这条 transform 必须在下面对 hover / active 的规则里被显式顶回去：
   * 全局 `button:hover:not(:disabled)` 会把它整个换成 `translateY(-1px)`，
   * 表现为「鼠标一划过，加号向下跳半个按钮高」。同一坑在本项目已有先例 ——
   * 见 DocumentOutlineRail 里 `.doc-outline-tick` 的说明，那里是同样的问题。
   */
  transform: translateY(-50%);
  cursor: pointer;
  opacity: 0.85;
  transition:
    color var(--transition-fast),
    border-color var(--transition-fast),
    background var(--transition-fast),
    opacity var(--transition-fast);
}

/*
 * 顶回全局按钮的悬浮位移与阴影，同时给出本组件自己的 hover 观感。
 * 选择器权重必须压过 `button:hover:not(:disabled)`（类 2 个 + 元素 1 个），
 * 所以这里同样写 `:not(:disabled)` —— 省掉它会输在权重上。
 */
.doc-block-handle:hover:not(:disabled),
.doc-block-handle:focus-visible:not(:disabled) {
  transform: translateY(-50%);
  box-shadow: none;
  border-color: var(--primary-ring);
  background: var(--bg-base);
  color: var(--primary-hover);
  opacity: 1;
}

.doc-block-handle:active:not(:disabled) {
  transform: translateY(-50%);
  box-shadow: none;
  opacity: 1;
}

.doc-block-handle svg {
  width: 0.8rem;
  height: 0.8rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
}

/* ============================================================ 选中浮层工具条
 * Kun 的极简交互：无常驻工具条，只有选中文本时才浮出的格式化面板。
 */
.doc-bubble {
  position: fixed;
  z-index: 80;
  /*
   * 默认挂在选区**上方**：锚点取底边中点，translate 直接上移自身高度。
   *
   * 这是「落到下方」那一支的定位基准，不要改成 `translate(-50%, -50%)` ——
   * `.is-below` 只覆盖 Y 分量，改了基准会让下方分支整体上飘半屏。
   */
  transform: translate(-50%, -100%);
  padding: 0.3rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.7rem;
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.doc-bubble-row {
  display: flex;
  align-items: center;
  gap: 0.08rem;
}

/*
 * 落到选区下方：锚点改取顶边中点，translate 保持不位移。
 *
 * 原来只有 `transform: translate(-50%, -100%)` 一条，落到下方时仍会把整个浮层
 * 再向上抬自身高度 —— 浮层等于盖回选区上，被选中的那行字正好被压住。
 */
.doc-bubble.is-below {
  transform: translate(-50%, 0);
}

.doc-bubble-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.8rem;
  height: 1.8rem;
  padding: 0 0.28rem;
  border: 1px solid transparent;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-secondary);
}

.doc-bubble-btn:hover {
  border-color: var(--border);
  background: var(--bg-base);
  color: var(--primary-hover);
}

.doc-bubble-btn.active {
  border-color: var(--primary-ring);
  background: rgba(184, 149, 106, 0.18);
  color: var(--primary-hover);
}

.doc-bubble-btn svg {
  width: 0.95rem;
  height: 0.95rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-bubble-glyph {
  font-size: 0.76rem;
  font-weight: 800;
  letter-spacing: -0.02em;
}

.doc-bubble-glyph-bold { font-weight: 900; }
.doc-bubble-glyph-italic { font-style: italic; font-family: var(--font-display); }
.doc-bubble-glyph-strike { text-decoration: line-through; }

/* ---------------------------------------------------------- 文字颜色（按钮 + 色板）
 *
 * 按钮本身是「A + 一条颜色横条」，横条就是当前字色。
 * 之所以把颜色做成横条而不是给 A 上色：
 *  - A 上色后按钮文字会与旁边 B / I / S 的色调不一致，看起来像「另一个控件」；
 *  - 无颜色时横条退回正文色，仍是「一个完整按钮」的样子，不会出现一段空白。
 */
.doc-bubble-color-btn {
  flex-direction: column;
  gap: 0;
  padding-bottom: 0.12rem;
}

.doc-bubble-glyph-color {
  line-height: 1;
}

.doc-bubble-color-bar {
  display: block;
  width: 0.85rem;
  height: 0.16rem;
  margin-top: 0.06rem;
  border-radius: 999px;
}

/*
 * 色板：浮层内第二层，与链接输入同一套排布（一条分隔线 + 一行）。
 *
 * 11 个色点约 17.8rem，正常宽度下正好一行；`max-width` 只是兜住「浮层被窗口挤窄」
 * 那种情况 —— 那时宁可换成两行，也不要让色点被裁掉半颗。
 */
.doc-bubble-color-panel {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.22rem;
  margin-top: 0.3rem;
  padding-top: 0.3rem;
  border-top: 1px solid var(--border);
  max-width: 18rem;
}

.doc-bubble-swatch {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.42rem;
  height: 1.42rem;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 0.38rem;
  background: transparent;
  color: var(--text-muted);
  /* 全局 `button` 自带一级凸起阴影，一排色点各自带阴影会显得脏。 */
  box-shadow: none;
}

.doc-bubble-swatch:hover:not(:disabled) {
  /* 全局 `button:hover` 会带位移与阴影（`.doc-bubble-swatch` 只有一个类，权重压不过它），
     这里显式顶回：一排小圆点如果在悬停时各自抬起 1px，看起来是「在抖」。 */
  transform: none;
  box-shadow: none;
  border-color: var(--border);
  background: var(--bg-base);
}

/*
 * 当前颜色：描边用色本身（`--swatch-color` 由模板写进 style），
 * 并在外圈留 2px 间隙 —— 与「黑 / 深蓝」这类深色圆点在浅色底上也看得出选中。
 */
.doc-bubble-swatch.active {
  border-color: var(--swatch-color, var(--primary-ring));
  box-shadow: inset 0 0 0 1px var(--surface-raised);
  background: var(--bg-base);
}

.doc-bubble-swatch-dot {
  width: 0.86rem;
  height: 0.86rem;
  border-radius: 999px;
}

/* 「无颜色」：一根斜线，不用白圆点（白圆点在白底浮层上等于隐形）。 */
.doc-bubble-swatch-none svg {
  width: 0.9rem;
  height: 0.9rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
}

.doc-bubble-swatch-none.active {
  border-color: var(--primary-ring);
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

.doc-bubble-sep {
  width: 1px;
  height: 1.1rem;
  margin: 0 0.25rem;
  background: var(--border);
}

.doc-bubble-link {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  margin-top: 0.3rem;
  padding-top: 0.3rem;
  border-top: 1px solid var(--border);
}

.doc-bubble-link-input {
  flex: 1;
  min-width: 12rem;
  padding: 0.22rem 0.4rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.4rem;
  background: var(--bg-base);
  color: var(--text);
  font-size: var(--text-xs);
}

.doc-bubble-link-input:focus {
  outline: none;
  border-color: var(--primary-ring);
}

.doc-bubble-link-ok,
.doc-bubble-link-off {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.4rem;
  height: 1.4rem;
  padding: 0;
  border: none;
  border-radius: 0.35rem;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
}

.doc-bubble-link-ok:hover {
  background: rgba(184, 149, 106, 0.18);
  color: var(--primary-hover);
}

.doc-bubble-link-off:hover {
  background: rgba(199, 91, 91, 0.14);
  color: var(--danger);
}

/* ============================================================ 选中浮层：AI 快捷菜单
 *
 * 写作动作收进竖排菜单（与图 2 的技能列表同构）：触发器留在格式化那一排末尾，
 * 菜单绝对定位展开在浮层旁边 —— 浮层自身始终保持一行高，不再盖住更多正文。
 */
.doc-bubble-quick-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  height: 1.8rem;
  padding: 0 0.42rem;
  border: 1px solid transparent;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
  white-space: nowrap;
}

.doc-bubble-quick-toggle:hover,
.doc-bubble-quick-toggle.active {
  border-color: var(--border);
  background: var(--bg-base);
  color: var(--primary-hover);
}

.doc-bubble-quick-toggle.active {
  border-color: var(--primary-ring);
  background: rgba(184, 149, 106, 0.16);
}

.doc-bubble-quick-toggle svg {
  width: 0.7rem;
  height: 0.7rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-bubble-menu {
  position: absolute;
  top: calc(100% + 0.3rem);
  right: 0.3rem;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 0.06rem;
  min-width: 9.5rem;
  padding: 0.28rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.6rem;
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
  /*
   * 放不下时自己滚动，而不是翻方向压到选区上（方向见 DocumentRichEditor 的
   * togglePresetMenu）。`overflow: auto` 只在这时生效：菜单不满高度就没有滚动条。
   *
   * 只在上方但**下方空间不足**时出现 —— 判据是「下方够不够摆一个满高菜单（232px）」：
   * 够就向下满高，不够才翻到上方（同样尽量满高）。因此正常阅读时菜单是完整的 8 项，
   * 不会出现「明明上方空着、菜单却被截成 4 项」的中间态。
   */
  overflow: auto;
  overscroll-behavior: contain;
}

/*
 * 向上展开：只有浮层贴近视口底部、下方摆不下整张菜单时才翻到上面
 * （判据见 DocumentRichEditor 的 togglePresetMenu）。默认是向下 —— 点「AI 快捷」
 * 就该在浮层下面弹出一张完整的列表。
 */
.doc-bubble-menu.is-up {
  top: auto;
  bottom: calc(100% + 0.3rem);
}

.doc-bubble-menu-item {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  width: 100%;
  padding: 0.3rem 0.4rem;
  border: none;
  border-radius: 0.42rem;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 650;
  text-align: left;
  white-space: nowrap;
}

.doc-bubble-menu-item:hover {
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
}

.doc-bubble-menu-item svg {
  flex: 0 0 auto;
  width: 0.85rem;
  height: 0.85rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.3;
  stroke-linecap: round;
  stroke-linejoin: round;
  opacity: 0.85;
}

/*
 * 「添加到 AI 会话」与写作动作之间的一条细分隔线。
 * 两者性质不同：前者只把引用放进输入框（不发送），后者点一下即执行一轮。
 */
.doc-bubble-menu-sep {
  height: 1px;
  margin: 0.16rem 0.3rem;
  background: var(--border);
}
</style>

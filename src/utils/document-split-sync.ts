/**
 * 同步预览的「对位地图」：把源码里的**行**与渲染结果里的**锚点**放到同一条轴上。
 *
 * ## 要解决的问题
 *
 * 源码编辑开启「同步预览」后左右两栏各自滚动，用户滚动任意一栏时，另一栏必须停在
 * **内容上对应的位置**，而不是相同的像素偏移 —— 同一段 Markdown，源码那一栏是等宽字体的
 * 原始文本（带语法符号、按容器宽度折行），右栏是渲染后的排版（标题更大、段落有间距、
 * 列表有缩进）。两边的「高度/字符」比例完全不同，直接按 `scrollTop / scrollHeight`
 * 同步会越滚越偏：实测一篇小说滚到中段时，左栏停在第二十三章，右栏还停在第十九章。
 *
 * ## 为什么不用「行号 ↔ 元素序号」直接配对
 *
 * 最朴素的做法是「源码第 n 段 ↔ 渲染第 n 个 <p>」，但两边的**块数并不相等**：
 *
 *  - 源码侧：`---`（hr）、链接定义（def）、空行、原始 HTML 都不产生渲染块；
 *  - 渲染侧：`<table>`、`<pre>`、`<blockquote>` 内部还有一层结构，一段源码可能对应
 *    多个元素，而 `<li>` 里嵌套的 `<ul>` 又是独立的一块。
 *
 * 一旦某一处多出/少掉一个块，之后**全部错位**，且越往后偏得越多。
 *
 * ## 现在这条轴：按「渲染文本长度」累计
 *
 * 两侧都用同一把尺子量：**这一段在渲染结果里有多少个可见字符**（空白全部剔除）。
 *
 *  - 源码侧：从 `marked.lexer` 的块级 token 里取内联 token 的文本，把语法符号
 *    （`**`、`[text](url)` 的 url、`#`、``` ```）全部排除，只留会被渲染出来的字符；
 *  - 渲染侧：取锚点元素自身的 `textContent`（嵌套列表 / 表格 / 代码块内部不算，
 *    因为它们各自是独立锚点，算了就重复计数）。
 *
 * 两边的累计值各自归一化到 `[0,1]`，于是「轴值相同 = 内容位置相同」。
 *
 * 这条轴的三个好处：
 *
 *  1. **永远单调、无空洞**：即使某一侧多出或少掉一块，也只是局部比例略偏，
 *     不会像序号配对那样从此整体错位（偏差被限制在邻近的几段之内）；
 *  2. **空块自然归位**：`---`、图片、原始 HTML 两侧权重都是 0，落在轴上就是同一个点，
 *     它们占掉的高度由相邻两块的插值自然让出 —— 不需要为它们写任何特例；
 *  3. **块内可以继续插值**：轴值给出「在哪一块、块内几成」，块内的像素位置再用
 *     两栏各自的真实高度折算（源码用 CodeMirror 的行块高度，渲染用锚点的矩形高度）。
 *
 * 因此这里只需要两个纯函数产物：源码块表（行区间 + 文本长度）与轴值换算。
 * DOM 锚点的收集也在本文件（`collectPreviewAnchors`），因为两侧的判定规则必须对称 ——
 * 分开写迟早会漂移成两套口径。
 */
import { marked } from 'marked'

/* --------------------------------------------------------------- 源码侧 */

/** 源码里的一段可对位内容（标题 / 段落 / 列表项 / 代码块 / 表格 …）。 */
export interface SyncSourceBlock {
  /** 起始行号（1 起，含） */
  fromLine: number
  /** 结束行号（1 起，含） */
  toLine: number
  /** 渲染后的可见文本长度（已剔除空白与 Markdown 语法符号） */
  size: number
  /**
   * 渲染后的可见文本（原样保留空白）。
   *
   * 对位数学只用 `size`，这一字段是留给**核对**用的：当两栏看起来没对齐时，
   * 直接把它与渲染侧锚点的 `textContent` 比一比，就能立刻判断是「地图算错」还是
   * 「两侧块数本来就不同」。把 `text` 与渲染侧锚点的 `textContent` 比一比就是这个用途。
   */
  text: string
}

/** marked 的 token 结构在不同类型下字段不同，这里只声明用到的那几个。 */
interface LooseToken {
  type: string
  raw?: string
  text?: string
  tokens?: LooseToken[]
  items?: LooseToken[]
  /** 表格：表头单元格 */
  header?: LooseToken[]
  /** 表格：数据行 × 单元格 */
  rows?: LooseToken[][]
}

/**
 * 与 `@/utils/markdown` 渲染时一致的解析选项。
 *
 * 必须显式传，不能依赖模块级的 `marked.setOptions`：本文件只做词法分析，
 * 不保证 `markdown.ts` 已经先被求值过。选项不一致（尤其 `breaks`）会让
 * `\n` 的处置与渲染结果不同，行区间随之失准。
 */
const LEX_OPTIONS = { gfm: true, breaks: true } as const

/** 逐行的起始偏移，用于把 token 的字符偏移换算成行号（二分查找）。 */
function sourceLineStarts(text: string): number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

/** 字符偏移 → 行号（1 起）。 */
function lineAtOffset(starts: number[], offset: number): number {
  let low = 0
  let high = starts.length - 1
  const target = Math.max(offset, 0)
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (starts[mid] <= target) low = mid
    else high = mid - 1
  }
  return low + 1
}

function stripWhitespace(text: string): string {
  return text.replace(/\s+/g, '')
}

function rawOf(token: LooseToken | null | undefined): string {
  return typeof token?.raw === 'string' ? token.raw : ''
}

/**
 * 一段内联内容的**渲染文本**（与渲染出来的 `textContent` 同口径）。
 *
 * 递归到最里层取 `text`：这样 `**粗体**` 得到「粗体」、`[文字](https://…)` 得到「文字」——
 * 语法符号与 URL 都不算。图片与任务列表勾选框渲染后不产生文本（`<img>` / `<input>`）；
 * `<br>` 在渲染里是换行（不计字符）。
 */
function inlineText(token: LooseToken | null | undefined): string {
  if (!token) return ''
  const type = token.type
  if (type === 'image' || type === 'checkbox' || type === 'html' || type === 'br') return ''
  if (Array.isArray(token.tokens) && token.tokens.length) {
    return token.tokens.map((child) => inlineText(child)).join('')
  }
  return typeof token.text === 'string' ? token.text : ''
}

/** 表格：所有单元格文本之和（与渲染侧把整张表当一个锚点的口径一致）。 */
function tableText(token: LooseToken): string {
  const parts: string[] = []
  for (const cell of token.header ?? []) parts.push(inlineText(cell))
  for (const row of token.rows ?? []) {
    for (const cell of row) parts.push(inlineText(cell))
  }
  return parts.join('')
}

function pushBlock(
  blocks: SyncSourceBlock[],
  starts: number[],
  from: number,
  raw: string,
  text: string,
): void {
  if (!raw) return
  const end = from + Math.max(raw.length - 1, 0)
  blocks.push({
    fromLine: lineAtOffset(starts, from),
    toLine: lineAtOffset(starts, end),
    size: stripWhitespace(text).length,
    text,
  })
}

/**
 * 容器（引用 / 列表 / 列表项）内部的子块。
 *
 * 子 token 的 `raw` 是**相对内容**（不含 `> ` / `- ` 这类前缀），不能直接拿它当文档偏移。
 * 因此在父 raw 里顺序查找它的位置：找不到时（marked 会对未定义的引用式链接做等长掩码，
 * 少数情况下 raw 与源文不完全一致）退回「紧接上一个子块之后」，方向仍然单调。
 */
function descend(
  children: LooseToken[] | undefined,
  from: number,
  raw: string,
  starts: number[],
  blocks: SyncSourceBlock[],
): void {
  let cursor = 0
  for (const child of children ?? []) {
    const childRaw = rawOf(child)
    if (!childRaw) continue
    let index = raw.indexOf(childRaw, cursor)
    if (index < 0) index = cursor
    cursor = index + childRaw.length
    collectToken(child, from + index, childRaw, starts, blocks)
  }
}

function collectToken(
  token: LooseToken,
  from: number,
  raw: string,
  starts: number[],
  blocks: SyncSourceBlock[],
): void {
  switch (token.type) {
    case 'heading':
    case 'paragraph':
    case 'text':
      pushBlock(blocks, starts, from, raw, inlineText(token))
      return
    case 'code':
      // 代码块渲染成 `<pre>`，其文本就是 token.text（不含围栏）。
      pushBlock(blocks, starts, from, raw, String(token.text ?? ''))
      return
    case 'table':
      pushBlock(blocks, starts, from, raw, tableText(token))
      return
    case 'blockquote':
      descend(token.tokens, from, raw, starts, blocks)
      return
    case 'list':
      descend(token.items, from, raw, starts, blocks)
      return
    case 'list_item':
      descend(token.tokens, from, raw, starts, blocks)
      return
    // space / def / hr / html：不产生可对位的渲染文本，留给相邻块之间的插值让位。
    default:
      return
  }
}

/**
 * 解析源码块表（文档顺序）。
 *
 * 偏移的算法：顶层 token 的 `raw` 在源文里**首尾相接、总长等于源文长度**
 * （已有实测断言），因此顺序累加 `raw.length` 即可得到每块的精确起点；
 * 容器内部再按上面的 `descend` 逐层折算。
 */
export function parseSourceBlocks(markdown: string): SyncSourceBlock[] {
  const blocks: SyncSourceBlock[] = []
  if (!markdown) return blocks
  const starts = sourceLineStarts(markdown)
  let tokens: LooseToken[]
  try {
    tokens = marked.lexer(markdown, LEX_OPTIONS) as unknown as LooseToken[]
  } catch {
    return blocks
  }
  let offset = 0
  for (const token of tokens) {
    const raw = rawOf(token)
    const from = offset
    offset += raw.length
    collectToken(token, from, raw, starts, blocks)
  }
  return blocks
}

/* --------------------------------------------------------------- 渲染侧 */

/** 渲染结果里的一个锚点：一段可与源码块对位的可见内容。 */
export interface PreviewAnchor {
  el: HTMLElement
  /** 该锚点自身的渲染文本长度（不含嵌套列表 / 表格 / 代码块的内部文本）。 */
  size: number
}

/** 列表容器：其 `li` 各自成锚点（与源码的列表项一一对应）。 */
const LIST_TAGS = new Set(['ul', 'ol'])
/** 整段独占一个锚点的标签。 */
const LEAF_TAGS = new Set(['p', 'table', 'pre', 'figure'])
/**
 * 统计锚点自身文本时要跳过的子树。
 *
 * 列表 / 表格 / 代码块各有自己的锚点（或子锚点），从父级里再算一遍就是重复计数；
 * script / style 不产生可见文本。
 */
const OPAQUE_TAGS = new Set(['ul', 'ol', 'table', 'pre', 'script', 'style'])
/** 完全不承载文本、也不参与对位的标签。 */
const IGNORED_TAGS = new Set(['hr', 'script', 'style', 'template', 'svg', 'canvas', 'video', 'audio', 'iframe'])
/** 通用容器：自身没有块级子元素时当作一段文本锚点，否则继续下钻。 */
const GENERIC_TAGS = new Set(['div', 'section', 'article', 'main', 'aside', 'header', 'footer', 'details', 'summary'])

const HEADING_RE = /^h[1-6]$/

function directTextSize(el: Element): number {
  let size = 0
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        size += stripWhitespace(child.nodeValue ?? '').length
        continue
      }
      if (child.nodeType !== 1) continue
      const tag = (child as Element).tagName.toLowerCase()
      if (OPAQUE_TAGS.has(tag) || IGNORED_TAGS.has(tag)) continue
      walk(child)
    }
  }
  walk(el)
  return size
}

function hasBlockChild(el: Element): boolean {
  return Array.from(el.children).some((child) => {
    const tag = child.tagName.toLowerCase()
    return (
      LIST_TAGS.has(tag) ||
      LEAF_TAGS.has(tag) ||
      GENERIC_TAGS.has(tag) ||
      tag === 'blockquote' ||
      HEADING_RE.test(tag)
    )
  })
}

function pushAnchor(el: Element, anchors: PreviewAnchor[]): void {
  const size = directTextSize(el)
  // 空段落 / 纯装饰容器：轴上权重为 0，收进来只会让矩形测量多一层噪声。
  if (size <= 0 && !el.querySelector('img, video, table, pre')) return
  anchors.push({ el: el as HTMLElement, size })
}

function walkBlocks(parent: Element, anchors: PreviewAnchor[]): void {
  for (const child of Array.from(parent.children)) {
    const tag = child.tagName.toLowerCase()
    if (IGNORED_TAGS.has(tag)) continue
    if (LIST_TAGS.has(tag)) {
      walkList(child, anchors)
      continue
    }
    // 引用内部仍是块（通常是 `<p>`），继续下钻而不是整块当一个锚点：
    // 一个引用里可以有好几段，整块对位会让段内位置全部丢失。
    if (tag === 'blockquote') {
      walkBlocks(child, anchors)
      continue
    }
    if (LEAF_TAGS.has(tag) || HEADING_RE.test(tag)) {
      pushAnchor(child, anchors)
      continue
    }
    if (GENERIC_TAGS.has(tag)) {
      if (hasBlockChild(child)) walkBlocks(child, anchors)
      else pushAnchor(child, anchors)
      continue
    }
    // 行内元素直接出现在块级位置（少见）：当一段文本处理。
    pushAnchor(child, anchors)
  }
}

function walkList(list: Element, anchors: PreviewAnchor[]): void {
  for (const item of Array.from(list.children)) {
    if (item.tagName.toLowerCase() !== 'li') {
      walkBlocks(item, anchors)
      continue
    }
    pushAnchor(item, anchors)
    // 嵌套列表是独立的锚点序列（源码里也是独立的列表项），且要排在外层项之后。
    for (const child of Array.from(item.children)) {
      if (LIST_TAGS.has(child.tagName.toLowerCase())) walkList(child, anchors)
    }
  }
}

/** 收集渲染结果里的锚点（文档顺序）。 */
export function collectPreviewAnchors(root: HTMLElement | null | undefined): PreviewAnchor[] {
  const anchors: PreviewAnchor[] = []
  if (!root) return anchors
  walkBlocks(root, anchors)
  return anchors
}

/* ----------------------------------------------------------------- 轴 */

/** 两侧共用的对位地图。 */
export interface SplitSyncMap {
  /** 源码块（文档顺序） */
  blocks: SyncSourceBlock[]
  /** 源码轴：`blocks` 的归一化累计文本长度，长度 = blocks.length + 1 */
  sourceCum: number[]
  /** 渲染轴：锚点的归一化累计文本长度，长度 = anchorSizes.length + 1 */
  anchorCum: number[]
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(Math.max(value, 0), 1)
}

function normalizeCum(sizes: number[]): number[] {
  const cum = [0]
  let total = 0
  for (const size of sizes) {
    total += Math.max(size, 0)
    cum.push(total)
  }
  if (total > 0) return cum.map((value) => value / total)
  // 退化（空文档 / 全图片 / 全是无文本文本块的极端情况）：按数量均分，
  // 至少保证轴单调可用，而不是让后续所有换算除以 0。
  const count = Math.max(sizes.length, 1)
  return sizes.map((_, index) => index / count).concat(1)
}

/**
 * 建立对位地图。
 *
 * `anchorSizes` 由 `collectPreviewAnchors` 的产物给出，两者必须在**同一次渲染结果**上采集
 * —— 换了内容却拿旧 size 建图，轴上比例会与实际排版脱节。
 */
export function buildSplitSyncMap(markdown: string, anchorSizes: number[]): SplitSyncMap {
  const blocks = parseSourceBlocks(markdown)
  return {
    blocks,
    sourceCum: normalizeCum(blocks.map((block) => block.size)),
    anchorCum: normalizeCum(anchorSizes),
  }
}

/** 最后一个 `cum[i] <= value` 的序号（`cum` 单调不减）。 */
function floorIndex(cum: number[], value: number): number {
  let low = 0
  let high = cum.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (cum[mid] <= value) low = mid
    else high = mid - 1
  }
  return low
}

/** 源码块序号 + 块内比例 → 轴值。 */
export function sourceAxisValue(
  map: SplitSyncMap,
  blockIndex: number,
  fraction: number,
): number {
  const { blocks, sourceCum } = map
  if (!blocks.length) return 0
  const index = Math.min(Math.max(blockIndex, 0), blocks.length - 1)
  const low = sourceCum[index] ?? 0
  const high = sourceCum[index + 1] ?? low
  return low + (high - low) * clamp01(fraction)
}

/** 轴值 → 源码块序号 + 块内比例。 */
export function sourceAtAxisValue(
  map: SplitSyncMap,
  value: number,
): { blockIndex: number; fraction: number } {
  const { blocks, sourceCum } = map
  if (!blocks.length) return { blockIndex: -1, fraction: 0 }
  const raw = floorIndex(sourceCum, clamp01(value))
  const index = Math.min(Math.max(raw, 0), blocks.length - 1)
  const low = sourceCum[index] ?? 0
  const high = sourceCum[index + 1] ?? low
  const span = high - low
  return { blockIndex: index, fraction: span > 0 ? clamp01((clamp01(value) - low) / span) : 0 }
}

/** 锚点序号 + 锚点内比例 → 轴值。 */
export function anchorAxisValue(
  map: SplitSyncMap,
  anchorIndex: number,
  fraction: number,
): number {
  const { anchorCum } = map
  const count = Math.max(anchorCum.length - 1, 0)
  if (!count) return 0
  const index = Math.min(Math.max(anchorIndex, 0), count - 1)
  const low = anchorCum[index] ?? 0
  const high = anchorCum[index + 1] ?? low
  return low + (high - low) * clamp01(fraction)
}

/** 轴值 → 锚点序号 + 锚点内比例。 */
export function anchorAtAxisValue(
  map: SplitSyncMap,
  value: number,
): { anchorIndex: number; fraction: number } {
  const { anchorCum } = map
  const count = Math.max(anchorCum.length - 1, 0)
  if (!count) return { anchorIndex: -1, fraction: 0 }
  const raw = floorIndex(anchorCum, clamp01(value))
  const index = Math.min(Math.max(raw, 0), count - 1)
  const low = anchorCum[index] ?? 0
  const high = anchorCum[index + 1] ?? low
  const span = high - low
  return {
    anchorIndex: index,
    fraction: span > 0 ? clamp01((clamp01(value) - low) / span) : 0,
  }
}

/** 块内比例：行号 + 行内比例 → 该块轴区间内的比例（0~1）。 */
export function blockInnerFraction(
  block: SyncSourceBlock,
  line: number,
  lineFraction: number,
): number {
  const span = Math.max(block.toLine - block.fromLine + 1, 1)
  const offset = Math.min(Math.max(line - block.fromLine, 0), span - 1)
  return clamp01((offset + clamp01(lineFraction)) / span)
}

/**
 * `blockInnerFraction` 的逆：块轴比例 → 行号 + 行内比例。
 *
 * 两个函数必须成对使用（一侧正着算、另一侧反着算），否则会引入系统性偏移：
 * 源码 → 预览时如果按行号取整、预览 → 源码时又按比例展开，来回滚一次就会累积误差。
 */
export function blockAxisToLine(
  block: SyncSourceBlock,
  fraction: number,
): { line: number; fraction: number } {
  const span = Math.max(block.toLine - block.fromLine + 1, 1)
  const scaled = clamp01(fraction) * span
  const offset = Math.min(Math.floor(scaled), span - 1)
  return { line: block.fromLine + offset, fraction: clamp01(scaled - offset) }
}

/**
 * 行号 → 它所在的源码块。
 *
 * 行落在两块的间隙里（空行、`---`、链接定义行）时归到**前一块**：
 * 这些行在渲染结果里没有对应内容，归到前一块等于「停在上一段末尾」，
 * 比跳到下一段开头更贴近用户看到的东西。
 */
export function blockIndexOfLine(map: SplitSyncMap, line: number): number {
  const { blocks } = map
  if (!blocks.length) return -1
  const last = blocks.length - 1
  if (line <= blocks[0].fromLine) return 0
  if (line >= blocks[last].toLine) return last
  let low = 0
  let high = last
  while (low <= high) {
    const mid = (low + high) >> 1
    const block = blocks[mid]
    if (line < block.fromLine) high = mid - 1
    else if (line > block.toLine) low = mid + 1
    else return mid
  }
  return Math.min(Math.max(high, 0), last)
}

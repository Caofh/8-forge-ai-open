/**
 * 文案搜索的共享工具层。
 *
 * 文档模块有三条彼此独立的内容渲染路径，命中高亮的实现方式必须分开：
 *
 *  - 富文本（TipTap / ProseMirror）→ 用 ProseMirror 的 inline decoration（见 DocumentRichEditor）
 *  - 源码（CodeMirror 6）→ 用 CodeMirror 的 Decoration.mark（见 DocumentSourceEditor）
 *  - 仅预览 / 助手消息（`v-html` 渲染的普通 DOM）→ 本文件
 *
 * 前两者是虚拟渲染，DOM 里只有当前视口那一小段文本节点，直接遍历 DOM 会漏掉大量命中，
 * 所以必须走各自编辑器的装饰机制。后两者是完整 DOM，用 CSS Custom Highlight API 高亮
 * 最合适 —— 它只渲染、不改结构，因此不会干扰 Vue 对 `v-html` 内容的更新。
 */

/**
 * CSS Custom Highlight 的注册名。
 *
 * 这两个名字**必须原样出现在全局样式表 `src/style.css` 的 `::highlight()` 选择器里**，
 * 否则高亮会「注册成功但不显示任何颜色」—— CSS Custom Highlight API 没有浏览器
 * 默认样式，名字对不上就是零像素，而且不抛任何错、控制台也无提示。
 *
 * 因此名字只在这里定义一处：调用方从本模块 import，样式表里引同样的字面量，
 * 避免「代码写一个名、CSS 写另一个名」这种静默失效再次发生。
 *
 * 两个名字必须互不相同 —— `CSS.highlights` 是文档级注册表，
 * 正文与助手面板同时在页面上时同名会互相顶掉。
 */
export const DOC_BODY_HIGHLIGHT_NAME = 'doc-body-search'
export const ASSISTANT_SEARCH_HIGHLIGHT_NAME = 'doc-assistant-search'

/** 命中区间在宿主文本里的位置，供「第 n / 共 m 个」与上下跳转使用。 */
export interface TextMatch {
  range: Range
  node: Text
  start: number
  end: number
}

export interface CollectTextOptions {
  /** 大小写敏感，默认不敏感 */
  caseSensitive?: boolean
  /** 参与匹配的宿主节点：命中跨出该集合时直接跳过，避免误高亮侧栏等外部内容 */
  scopes?: (Node | null | undefined)[]
}

/** 命中数量上限：极端情况下（例如搜索单个字母）不至于把窗口拖死。 */
const MAX_MATCHES = 2000

function isElement(node: Node | null | undefined): node is Element {
  return Boolean(node) && node!.nodeType === Node.ELEMENT_NODE
}

/** 文本节点是否处在被排除的子树里（脚本、样式、输入框自身等）。 */
function inSkippedSubtree(node: Text): boolean {
  const parent = node.parentElement
  if (!parent) return true
  return Boolean(parent.closest('script, style, noscript, textarea, input, [data-search-ignore]'))
}

/** 某个文本节点是否落在允许的范围内（调用方指定 scopes 时生效）。 */
function inScopes(node: Text, scopes: (Node | null | undefined)[]): boolean {
  return scopes.some((scope) => {
    if (!scope) return false
    if (scope === node || scope.contains(node)) return true
    if (!isElement(scope)) return false
    // 阴影根下的节点用 contains 判断不到，这里再兜一层宿主关系。
    const root = node.getRootNode()
    return root instanceof ShadowRoot && scope.contains(root.host)
  })
}

/**
 * 在 `root` 下收集 `query` 的全部命中区间。
 *
 * 逐个文本节点匹配：跨节点的命中（例如一个词被 `<strong>` 拆成两段）不会被识别，
 * 这对「搜索当前文档可见文字」这一用途足够，也避免了拼接大字符串带来的性能问题。
 */
export function collectTextMatches(
  root: HTMLElement | null,
  query: string,
  options: CollectTextOptions = {},
): TextMatch[] {
  if (!root || !query) return []

  const needle = options.caseSensitive ? query : query.toLowerCase()
  const scopes = options.scopes ?? []
  const matches: TextMatch[] = []

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const text = node as Text
      if (!text.data) return NodeFilter.FILTER_REJECT
      if (inSkippedSubtree(text)) return NodeFilter.FILTER_REJECT
      if (scopes.length && !inScopes(text, scopes)) return NodeFilter.FILTER_REJECT
      return NodeFilter.FILTER_ACCEPT
    },
  })

  let node = walker.nextNode() as Text | null
  while (node) {
    const haystack = options.caseSensitive ? node.data : node.data.toLowerCase()
    let index = haystack.indexOf(needle)
    while (index !== -1) {
      const range = document.createRange()
      range.setStart(node, index)
      range.setEnd(node, index + needle.length)
      matches.push({ range, node, start: index, end: index + needle.length })
      if (matches.length >= MAX_MATCHES) return matches
      index = haystack.indexOf(needle, index + needle.length)
    }
    node = walker.nextNode() as Text | null
  }

  return matches
}

/** 只统计命中数，不构造 Range（用于「共 m 个」的轻量计数）。 */
export function countTextMatches(
  root: HTMLElement | null,
  query: string,
  options: CollectTextOptions = {},
): number {
  return collectTextMatches(root, query, options).length
}

/**
 * 是否具备 CSS Custom Highlight API。
 *
 * Electron 内置的 Chromium 早已支持；这里保留判断是为了在能力缺失时优雅降级为
 * 「只跳转、不高亮」，而不是抛错让搜索框整个不可用。
 */
export function supportsHighlightApi(): boolean {
  return typeof Highlight !== 'undefined' && Boolean(window.CSS?.highlights)
}

/**
 * 注册命中高亮。
 *
 * `name` 必须在同一文档内唯一 —— `CSS.highlights` 是文档级注册表，
 * 正文与助手面板同时在页面上时用不同名字才不会互相顶掉。
 *
 * 当前命中单独注册成 `${name}-active`，靠后面的注册覆盖前面的同区间着色：
 * 两者范围重叠时，后注册的那条生效。
 */
export function applyTextHighlights(
  name: string,
  matches: TextMatch[],
  activeIndex = -1,
): void {
  if (!supportsHighlightApi()) return

  const registry = CSS.highlights
  const normal: Range[] = []
  matches.forEach((match, index) => {
    if (index !== activeIndex) normal.push(match.range)
  })

  if (activeIndex >= 0 && matches[activeIndex]) {
    registry.set(`${name}-active`, new Highlight(matches[activeIndex].range))
  } else {
    registry.delete(`${name}-active`)
  }

  if (normal.length) registry.set(name, new Highlight(...normal))
  else registry.delete(name)
}

/** 清掉某个搜索区域注册的高亮。 */
export function clearTextHighlights(name: string): void {
  if (!supportsHighlightApi()) return
  CSS.highlights.delete(name)
  CSS.highlights.delete(`${name}-active`)
}

/**
 * 把命中的那一段滚到容器中间。
 *
 * 用 Range 的矩形而不是 `Element.scrollIntoView`：命中常常落在同一个文本节点内部
 * （没有独立元素可滚），而且我们要的是「居中」而不是「贴边」。
 */
export function scrollMatchIntoView(
  container: HTMLElement | null,
  match: TextMatch | undefined,
): void {
  if (!container || !match) return
  const rect = match.range.getBoundingClientRect()
  if (!rect || (!rect.height && !rect.width)) return

  const containerRect = container.getBoundingClientRect()
  const offsetInContainer = rect.top - containerRect.top + container.scrollTop
  const target = offsetInContainer - (container.clientHeight - rect.height) / 2
  const maxScroll = container.scrollHeight - container.clientHeight
  container.scrollTop = Math.min(Math.max(target, 0), Math.max(maxScroll, 0))
}

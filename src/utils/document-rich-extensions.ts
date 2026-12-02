/**
 * 「文档」富文本模式的 TipTap 扩展集 —— 与 Kun（deepseek-kun）Work 模块使用同一套
 * `@tiptap/*` 依赖、同一套扩展组合与同一套 Markdown 真源策略。
 *
 * 与旧实现（`utils/document-blocks.ts` 的「一块一个 contenteditable」）的根本区别：
 * 这里是**单一 ProseMirror 文档**，所以多行拖选、⌘A 全选、跨行加粗等都由编辑器原生保证，
 * 不再需要在外层伪造跨块选区。
 *
 * Markdown 仍是唯一真源：`MarkdownManager` 负责 parse / serialize，
 * 三种编辑模式（富文本 / 源码 / 仅预览）共享同一份 Markdown 字符串。
 */
import { Mark, textblockTypeInputRule } from '@tiptap/core'
import type { AnyExtension, JSONContent } from '@tiptap/core'
import { MarkdownManager } from '@tiptap/markdown'
import { StarterKit } from '@tiptap/starter-kit'
import { TableKit } from '@tiptap/extension-table'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { CodeBlock, tildeInputRegex } from '@tiptap/extension-code-block'
import { DocumentImage } from './document-image-node'
import {
  buildDocumentTextColorMarkdown,
  normalizeDocumentTextColor,
  readDocumentTextColorFromElement,
  startDocumentTextColorToken,
  tokenizeDocumentTextColor,
} from './document-text-color'

/** 富文本模式拒绝超过此体量的文档（源码模式更适合，且打开时的保真审计会很贵）。 */
export const DOCUMENT_RICH_MAX_CHARS = 300_000

/** 与 Kun 一致的代码围栏输入规则：``` + 可选语言 + 空白。 */
export const DOCUMENT_BACKTICK_FENCE_INPUT_REGEX = /^(`{3,})([A-Za-z0-9_+#.-]+)?[\s\n]$/

/**
 * 保留源码里反引号围栏的长度。
 *
 * TipTap 默认把代码块序列化为固定三反引号，但「内容里含 ``` 」的文档会因此被改写，
 * 所以像 Kun 一样记住原始围栏长度，并在内容出现更长反引号串时自动加长。
 */
export const DocumentCodeBlock = CodeBlock.extend({
  name: 'codeBlock',

  addAttributes() {
    return {
      ...this.parent?.(),
      writeFenceLength: {
        default: 3,
        rendered: false,
      },
    }
  },

  addInputRules() {
    return [
      textblockTypeInputRule({
        find: DOCUMENT_BACKTICK_FENCE_INPUT_REGEX,
        type: this.type,
        getAttributes: (match) => ({
          language: match[2] || null,
          writeFenceLength: match[1]?.length ?? 3,
        }),
      }),
      textblockTypeInputRule({
        find: tildeInputRegex,
        type: this.type,
        getAttributes: (match) => ({ language: match[1] || null }),
      }),
    ]
  },

  renderMarkdown(node, helpers) {
    const language = typeof node.attrs?.language === 'string' ? node.attrs.language : ''
    const code = node.content ? helpers.renderChildren(node.content) : ''
    let longestRun = 0
    for (const match of code.matchAll(/`+/g)) {
      longestRun = Math.max(longestRun, match[0].length)
    }
    const requested = Math.max(3, Math.floor(Number(node.attrs?.writeFenceLength) || 3))
    const fence = '`'.repeat(Math.max(requested, longestRun + 1))
    return [fence + language, code, fence].join('\n')
  },
})

/**
 * 正文字色（Mark）。
 *
 * ## 为什么是一个自定义 Mark，而不是扩展现成的 `TextStyle`
 *
 * `@tiptap/extension-text-style` 在我们锁定的 3.31.x 里并不随 `@tiptap/extensions`
 * 一起安装（包目录里没有它），而「给一段文字上色」只需要一个带 `color` 属性的
 * `span`。自建一个 13 行的 Mark 比新增一条依赖更可控，也不会引入它默认的
 * `style="…"` 整串透传（那样任何内联样式都能被粘进正文）。
 *
 * ## Markdown 往返全部委托给 `document-text-color.ts`
 *
 * 语法 `{color=#xxx}…{/color}`、识别器、生成函数三处（富文本 / 预览 / 落地页）
 * 共用同一份实现。这里只做「令牌 → 节点属性」「节点属性 → 标记串」的搬运，
 * 不写第二套正则 —— 见该文件头「谁在用」。
 */
export const DocumentTextColor = Mark.create({
  name: 'textColor',

  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (element: HTMLElement) => readDocumentTextColorFromElement(element),
        // 属性落到 DOM 上时统一成 `style="color:…"`，`data-color` 留给读取侧做原始值。
        renderHTML: (attributes: Record<string, unknown>) => {
          const color = normalizeDocumentTextColor(attributes.color)
          if (!color) return {}
          return { style: `color:${color}`, 'data-color': color }
        },
      },
    }
  },

  /**
   * 只认「带颜色的 span」。无色的 `span` 不认领 —— 否则从网页粘一段普通文字，
   * 会因为外层包了个 `span` 就多出一个空 Mark（往返时被静默丢掉，等于白挂一次）。
   */
  parseHTML() {
    return [
      {
        tag: 'span[data-color]',
        getAttrs: (element: HTMLElement) =>
          readDocumentTextColorFromElement(element) ? null : false,
      },
      {
        tag: 'span[style*="color"]',
        getAttrs: (element: HTMLElement) =>
          readDocumentTextColorFromElement(element) ? null : false,
      },
      // `<font color="#f00">`：老编辑器 / 邮件里常见的写法。
      {
        tag: 'font[color]',
        getAttrs: (element: HTMLElement) =>
          readDocumentTextColorFromElement(element) ? null : false,
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', HTMLAttributes, 0]
  },

  markdownTokenName: 'textColor',

  markdownTokenizer: {
    name: 'textColor',
    level: 'inline',
    start: startDocumentTextColorToken,
    tokenize: (src: string, _tokens: unknown[], helpers: { inlineTokens(src: string): any[] }) =>
      tokenizeDocumentTextColor(src, (text) => helpers.inlineTokens(text)),
  },

  parseMarkdown: (
    token: { color?: unknown; tokens?: any[] },
    helpers: { applyMark: Function; parseInline: Function },
  ) => {
    const color = normalizeDocumentTextColor(token.color)
    // 颜色不合法（理论上进不来）→ 只保留文本，不挂空 Mark：空 Mark 会被序列化成
    // `{color=null}` 这种解析不回来的字面量。
    if (!color) return helpers.parseInline(token.tokens ?? [])
    return helpers.applyMark('textColor', helpers.parseInline(token.tokens ?? []), { color })
  },

  renderMarkdown: (node: { attrs?: Record<string, unknown> }, helpers: { renderChildren: Function }) =>
    buildDocumentTextColorMarkdown(node.attrs?.color, helpers.renderChildren(node)),
})

/**
 * 构造扩展集（与 Kun 的 `buildWriteRichExtensions` 对齐）。
 *
 * 图片用的是本项目的 `DocumentImage`（`@tiptap/extension-image` 加宽度 / 对齐属性与
 * 可拖拽的节点视图），而不是上游的 `Image` —— 节点名同为 `image`，Markdown 往返与
 * HTML 解析都由它接管，见 `document-image-node.ts`。
 */
export function buildDocumentRichExtensions(): AnyExtension[] {
  return [
    StarterKit.configure({
      // 链接默认点击不跳转，避免编辑时误触。
      link: { openOnClick: false },
      // 用上面的 DocumentCodeBlock 替换默认实现。
      codeBlock: false,
      // 撤销深度与 Kun 一致。
      undoRedo: { depth: 200 },
    }),
    TableKit.configure({
      table: { resizable: false },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    DocumentCodeBlock,
    DocumentImage.configure({ inline: false }),
    /*
     * 字色放在最后：Mark 的注册顺序决定序列化时「谁在外层」（序列化器按 rank
     * 由小到大开标记）。放在末尾 → 颜色包在加粗 / 斜体之外，落盘就是
     * `{color=#xxx}**文字**{/color}`：人读源码时先看到「这段什么颜色」最直观，
     * 而且花括号标记在 `**` 之外的兼容性最好（反过来的写法在部分编辑器里
     * 会被 `**` 的边界规则判坏）。
     */
    DocumentTextColor,
  ]
}

let sharedManager: MarkdownManager | null = null

/** Markdown ⇄ ProseMirror JSON 的共享管理器（解析器构建成本高，全局复用一份）。 */
export function getDocumentMarkdownManager(): MarkdownManager {
  if (!sharedManager) {
    sharedManager = new MarkdownManager({
      markedOptions: { gfm: true },
      extensions: buildDocumentRichExtensions(),
    })
  }
  return sharedManager
}

/**
 * schema 里「必须至少含一个 block」的容器节点 —— 也就是**空内容在 schema 中不存在**的节点。
 *
 * - `listItem` / `taskItem`：content 表达式是 `paragraph block*`（见 `@tiptap/extension-list`）。
 *   marked 对「只有列表标记、没有内容」的行（`1.` / `1. ` / `2)` …）会产出一个 `tokens: []`
 *   的 `list_item`，上游 `parseListItems` 据此返回 `{ type: 'listItem', content: [] }`。
 *   这棵 JSON 既进不了 ProseMirror（`nodeFromJSON` 报 Invalid content），也过不了序列化：
 *   `renderNestedMarkdownContent` 解构 `const [content, ...children] = node.content` 时
 *   `content` 是 `undefined`，直接抛 `Cannot read properties of undefined (reading 'type')`。
 * - `blockquote`：content 表达式是 `block+`（见 `@tiptap/extension-blockquote`）。
 *   一行**空的引用**（`>` / `> `，也就是在空行上点工具栏的「引用」）会解析成
 *   `{ type: 'blockquote', content: [] }`，而**序列化时这种空引用整块消失**（渲染成空串），
 *   于是它周围的空行被重新分配，第二次解析又多出隐式空段落（落盘就是 `&nbsp;`）——
 *   `firstPass !== secondPass`，门禁判 `unstable`，富文本模式被永久关闭。
 */
const EMPTY_CONTENT_FILL_NODE_TYPES = new Set(['listItem', 'taskItem', 'blockquote'])

/**
 * 补齐「空容器节点」：把 `content: []` 的列表项 / 任务项 / 引用块填成「一个空段落」。
 *
 * ## 为什么必须有这一步（实测事故，各一条）
 *
 * ① 在富文本里输入 `1` 再输入 `.`：`1.` 还没到 `1. `（带空格）的输入规则，所以只是普通文本，
 *   文档末尾就多了一行 `1.`。落库后门禁 `auditDocumentMarkdownFidelity` 走 parse → serialize，
 *   序列化时抛上面那个 TypeError，被 `catch` 记成 `parse-error`：
 *   **整篇文档于是被判为「结构无法解析」，富文本模式永久不可用**（界面提示「文档结构无法解析」）。
 *
 * ② 在**空行**上点「引用」：正文里多出一行 `>`。它解析成 `blockquote { content: [] }`，
 *   序列化时整块消失，往返不再幂等，门禁判 `unstable`（界面提示「往返后格式不稳定」）。
 *   只要这一行还在，**每次复核都命中同一条链路**，用户被锁在源码模式里切不回去。
 *
 * 这两类写法本身都是**合法 Markdown**（GFM 允许空列表项与空引用），只是上游渲染有缺陷。
 * 修法只能是「把上游给的空 content 补成 schema 允许的最小形态」：
 *  - 补的是**空段落**，不新增任何可见文本 —— 用户的正文一个字都不多不少；
 *  - 序列化出来是 `1. ` / `>`（标记 + 空段落），再次解析仍然命中同一条路径，
 *    因此往返**幂等**，门禁能通过、富文本可以正常打开；
 *  - 只在内容为空时补，非空节点的 JSON 完全不动，不影响既有文档的往返结果。
 */
function fillEmptyContainers(node: JSONContent): JSONContent {
  if (!node || typeof node !== 'object' || !node.type) return node
  if (!Array.isArray(node.content)) return node
  let changed = false
  const content = node.content.map((child) => {
    const next = fillEmptyContainers(child)
    if (next !== child) changed = true
    return next
  })
  if (EMPTY_CONTENT_FILL_NODE_TYPES.has(node.type) && content.length === 0) {
    // 只有这一种情况会真的改动结构；其余场合保持原对象，
    // 免得每次 parse 都为整篇文档复制一遍 JSON 树（3 万字文档的树有上千个节点）。
    return { ...node, content: [{ type: 'paragraph' }] }
  }
  return changed ? { ...node, content } : node
}

/**
 * Markdown → ProseMirror JSON。
 *
 * 除 `MarkdownManager.parse` 外**多做一步「补齐空容器节点」**：见 `fillEmptyContainers`。
 * 这一步是必须的，而不是防御性代码 —— 少了它，末尾出现 `1.` 或空引用 `>` 的文档
 * 会被门禁判为 `parse-error` / `unstable`，富文本模式再也切不回去。
 */
export function parseDocumentMarkdown(markdown: string): JSONContent {
  return fillEmptyContainers(getDocumentMarkdownManager().parse(markdown))
}

export function serializeDocumentMarkdown(doc: JSONContent): string {
  return getDocumentMarkdownManager().serialize(doc)
}

export type DocumentRichFidelity =
  | { eligible: true; normalized: string }
  | {
      eligible: false
      reason: 'parse-error' | 'unstable' | 'text-loss' | 'unsupported-html'
      detail?: string
    }

/**
 * 源码里的原始 HTML 标签 / 注释。
 *
 * 为什么要单独判这一条：schema 不表达 HTML，解析时标签会被当普通文本，
 * 于是 `<div>` 变成字面量 `&lt;div&gt;`，且**首尾标签会被丢掉**。
 * 这种改写「纯文本没少」，能通过下面的文本比对，但用户的 HTML 结构已经没了：
 *
 *   原文 `<div class="x"><p>内层一</p></div>`
 *   往返 `内层一`            ← 标签消失
 *
 * 而用户只要在富文本里敲一个字，整篇就会按这个结果落库。所以宁可判不合格、
 * 让文档留在源码模式（源码模式原样保留），也不要静默改写。
 *
 * 匹配要求是一个**完整**的标签（以 `>` 收尾，属性必须成对写），因此：
 *  - `<https://example.com>`（自动链接，标签名后是 `:`）不会命中；
 *  - `a<b 比较`、`3 < 5` 这类比较运算不会命中；
 *  - `<div>`、`<br>`、`<br/>`、`<img src="a.png">` 会命中。
 */
const RAW_HTML_TAG_RE =
  /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[a-zA-Z_:][a-zA-Z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*\s*\/?>/

/** HTML 注释：同样无法用 schema 表达，往返会整段消失。 */
const RAW_HTML_COMMENT_RE = /<!--/

/**
 * 去掉「字面量代码」，保留其余文本。
 *
 * 围栏代码块与行内代码里的 `<div>` 是**字面量**，Markdown 往返时原样保留，
 * 不能因此把文档判为不合格（否则带 HTML 示例的代码文档永远进不了富文本模式）。
 * 围栏用「成对开闭」的扫描处理，避免跨围栏误删。
 */
function stripLiteralCode(markdown: string): string {
  const kept: string[] = []
  let fence: string | null = null
  for (const line of markdown.split('\n')) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      // 只有同种、且不短于开启围栏的收尾才算闭合（``` 与 ~~~ 不能互相闭合）。
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length) fence = null
      continue
    }
    if (match) {
      fence = match[1]
      continue
    }
    kept.push(line)
  }
  // 行内代码：成对的等长反引号包裹。
  return kept.join('\n').replace(/(`+)([^`]|\n(?!\n))*?\1/g, '')
}

/** 判断 Markdown 里是否存在 schema 无法无损表达的原始 HTML。 */
export function containsRawHtml(markdown: string): boolean {
  if (RAW_HTML_COMMENT_RE.test(markdown)) return true
  return RAW_HTML_TAG_RE.test(stripLiteralCode(markdown))
}

function collectPlainText(node: JSONContent | undefined, acc: string[]): string[] {
  if (!node) return acc
  if (node.type === 'text' && node.text) acc.push(node.text)
  if (Array.isArray(node.content)) {
    for (const child of node.content) collectPlainText(child, acc)
  }
  return acc
}

function normalizedPlainText(doc: JSONContent): string {
  return collectPlainText(doc, []).join(' ').replace(/\s+/g, ' ').trim()
}

/**
 * 最近一次审计的输入与结果（O(1) 命中的记账缓存）。
 *
 * 为什么必须有它：本函数会**被同一份内容连问两次** —— `DocumentEditorPane`（父级，
 * 决定挂载富文本还是源码）与 `DocumentRichEditor`（子级，防御性复核）各问一次，
 * 而它内部要把整篇 Markdown 走四趟全量解析 / 序列化（parse → serialize → parse → serialize）。
 *
 * 实测（小说体 3 万字）：
 *
 *   serialize(doc)（onUpdate 内）    0.34 ms
 *   audit ×1                          38.61 ms
 *
 * 两次调用的入参是**同一个字符串**（父级的 `markdown` ref 与传下来的 `props.value`
 * 指向同一份），审计却又是「纯函数 + 每次都给出同一结果」—— 于是同一份文本被白算两遍。
 * 叠加当时「门禁挂在每次输入的 computed 上」的设计，实测每次按键 77.76ms 的同步 CPU，
 * 且随文档长度线性增长，这就是「写到三万字后再次输入很卡」。
 *
 * 修法有两层，缺一不可：
 *  1. 求值时机 —— 不再挂在「每次输入」上（见两个组件里的 `scheduleFidelityAudit`）；
 *  2. 重复调用 —— 就是这里的记账缓存，让父级与子级的两次询问只算一遍。
 *
 * 命中的前提是**字符串同一性，而不是内容相等**：全篇真源只可能由本模块的
 * parse / serialize 这一条链路产出，同一份内容在链路里始终是同一个字符串实例
 * （JS 对纯字符串比较会先比内容，实测几乎无成本）。这比「按内容查表」省掉哈希开销，
 * 也避免大字符串进哈希。
 *
 * 返回的对象由两处调用方共享，只读使用 —— 因此这里不克隆结果（克隆一次 30 万字文档
 * 的 normalized 字段本身就是一笔可观开销）。谁要改这个对象，请在下游自己复制。
 */
let auditCache: { content: string; value: DocumentRichFidelity } | null = null

/**
 * 富文本模式的「打开时门禁」。
 *
 * 只有满足「无原始 HTML + 一轮往返后幂等 + 纯文本无丢失」的文档才交给富文本编辑器；
 * 其余情况（schema 无法表达的语法、原始 HTML 块等）一律留在源码模式，
 * 保证磁盘上的内容不会被静默改写。这与 Kun 的 `auditWriteMarkdownFidelity` 同策略。
 *
 * 结果按输入字符串缓存（见 `auditCache`）：同一份真源被父级与子级各问一次，只算一遍。
 * 这也让本函数在实际调用点上变成 O(1) —— 幂等纯函数，重复问不会得到不同答案。
 */
export function auditDocumentMarkdownFidelity(markdown: string): DocumentRichFidelity {
  if (auditCache && auditCache.content === markdown) return auditCache.value
  const value = computeDocumentMarkdownFidelity(markdown)
  auditCache = { content: markdown, value }
  return value
}

function computeDocumentMarkdownFidelity(markdown: string): DocumentRichFidelity {
  if (markdown.length > DOCUMENT_RICH_MAX_CHARS) {
    return { eligible: false, reason: 'text-loss', detail: 'document too large for rich mode' }
  }
  // HTML 一定要先判：它的往返「纯文本没少」，能混过下面的文本比对，
  // 但标签会被静默丢掉/转义（见 containsRawHtml 的说明）。
  if (containsRawHtml(markdown)) {
    return { eligible: false, reason: 'unsupported-html' }
  }
  const manager = getDocumentMarkdownManager()
  let firstDoc: JSONContent
  let firstPass: string
  let secondDoc: JSONContent
  let secondPass: string
  try {
    /*
     * 解析一律走 `parseDocumentMarkdown`（= parse + 补齐空容器节点），
     * 而不是裸 `manager.parse`：门禁必须与真正挂载富文本时的解析口径**完全一致**，
     * 否则会出现「门禁说过、编辑器打不开」（或反过来）。
     * 空列表项（`1.`）与空引用（`>`）在这里补成空段落，见 `fillEmptyContainers`。
     */
    firstDoc = parseDocumentMarkdown(markdown)
    firstPass = manager.serialize(firstDoc)
    secondDoc = parseDocumentMarkdown(firstPass)
    secondPass = manager.serialize(secondDoc)
  } catch (error) {
    return {
      eligible: false,
      reason: 'parse-error',
      detail: error instanceof Error ? error.message : String(error),
    }
  }
  if (firstPass !== secondPass) {
    return { eligible: false, reason: 'unstable' }
  }
  if (normalizedPlainText(firstDoc) !== normalizedPlainText(secondDoc)) {
    return { eligible: false, reason: 'text-loss' }
  }
  return { eligible: true, normalized: firstPass }
}

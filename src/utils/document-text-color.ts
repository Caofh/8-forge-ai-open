/**
 * 「文档」正文字色的 Markdown 扩展语法。
 *
 * ## 语法
 *
 * ```markdown
 * {color=#d64545}这段是红色的{/color}
 * ```
 *
 * 成对的花括号把一段行内文本包起来，中间可以再嵌加粗 / 斜体 / 链接等行内格式
 * （`tokens` 由 marked 的行内词法器递归产出，见 `tokenizeDocumentTextColor`）。
 *
 * ## 为什么不是 `<span style="color:…">`
 *
 * 这条是本项目**硬性**的，不是风格偏好：
 *
 *  1. 富文本门禁（`auditDocumentMarkdownFidelity` → `containsRawHtml`）见到任何原始 HTML
 *     标签就把整篇判为「无法无损往返」，于是文档永久退回源码模式。也就是说：
 *     只要把字色写成 `<span>`，用户给一句话上色，**整篇文档就再也不能用富文本编辑**。
 *  2. 与图片的 `{width=320 align=center}` 是同一套「紧跟内容的 `{...}` 属性块」习惯，
 *     用户不必为「改图」和「改字色」学两种写法。
 *  3. `{...}` 在别人的 Markdown 编辑器里只是普通文本，不会被误读成标签；
 *     认不出来时（颜色值不合法、缺 `{/color}`）**整块不认领**，`{}` 原样留在正文里 ——
 *     与 `document-image-markdown.ts` 的「认不出来就不认领」同一条口径：
 *     宁可让用户看见没生效的字符，也不静默吞掉内容。
 *
 * ## 颜色值只认 hex
 *
 * `#rgb` / `#rrggbb`，统一规范成小写 6 位。理由：
 *  - 落盘形态只有一种，`#FFF` 与 `#ffffff` 不会在往返里互变（否则每次打开文档都算一次
 *    「内容被改写」，撤销栈与变更比对都会被噪音污染）；
 *  - `red` / `rgb(1,2,3)` / `var(--x)` 这类写法会把「样式表」带进 Markdown，
 *    换主题后同一份文档的观感会漂移，且无法用正则安全校验。
 *
 * ## 谁在用
 *
 *  - 富文本：`document-rich-extensions.ts` 的 `DocumentTextColor`（Mark）——
 *    解析 / 序列化都走本模块；
 *  - 仅预览 / 助手消息：`utils/markdown.ts` 注册的 marked 扩展；
 *  - 分享落地页：`components/renderMd/markdown.ts` 注册的同一个 marked 扩展。
 *
 * 三处共用同一份识别器与同一份生成函数。各写一份的结果一定是「富文本里上色生效、
 * 预览里不生效」这种只有切模式才看得见的分歧（本项目在行内代码样式、表格样式、
 * 图片宽度上已经各吃过一次同款亏，见 `document-image-markdown.ts` 文件头）。
 */

/** 颜色规范形态：小写 6 位十六进制，例如 `#d64545`。 */
export type DocumentTextColorValue = string

/** 色板里的一项。`labelKey` 是 i18n 键（`document.*`），用于按钮的 title / aria-label。 */
export interface DocumentTextColorOption {
  value: DocumentTextColorValue
  labelKey: string
}

/**
 * 浮层里展示的色板。
 *
 * 取值原则：**浅色正文背景上可读**。所以没有纯黄、纯青这类在 #fff 上几乎看不见的颜色，
 * 每种都压到 4.5:1 上下的明度；同时相邻两色拉开色相差，让「红 / 橙」「绿 / 青」
 * 不至于在 1rem 的圆点上看混。
 */
export const DOCUMENT_TEXT_COLORS: DocumentTextColorOption[] = [
  { value: '#d64545', labelKey: 'textColorRed' },
  { value: '#d97706', labelKey: 'textColorOrange' },
  { value: '#b08900', labelKey: 'textColorYellow' },
  { value: '#2f855a', labelKey: 'textColorGreen' },
  { value: '#0e7490', labelKey: 'textColorTeal' },
  { value: '#2563eb', labelKey: 'textColorBlue' },
  { value: '#7c3aed', labelKey: 'textColorPurple' },
  { value: '#c026d3', labelKey: 'textColorPink' },
  { value: '#6b7280', labelKey: 'textColorGray' },
  { value: '#1f2937', labelKey: 'textColorInk' },
]

/** 语法里的闭合标记。 */
export const DOCUMENT_TEXT_COLOR_CLOSE = '{/color}'

/** 语法里的起始标记（`start` 靠它快速跳过无关文本）。 */
export const DOCUMENT_TEXT_COLOR_START = '{color='

/** 起始标记：`{color=<一个不含空白与花括号的短串>}`，颜色值由 normalize 再校验一次。 */
const COLOR_OPEN_RE = /^\{color=([^}\s]{1,16})\}/

/** 合法 hex：允许带 `#`，3 位或 6 位。 */
const HEX_COLOR_RE = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

/**
 * 把任意输入规范成 `#rrggbb`；不合法返回 `null`。
 *
 * 只认 hex（理由见文件头）。3 位写法展开成 6 位，保证落盘形态唯一。
 */
export function normalizeDocumentTextColor(value: unknown): DocumentTextColorValue | null {
  if (typeof value !== 'string') return null
  const match = HEX_COLOR_RE.exec(value.trim())
  if (!match) return null
  const hex = match[1].toLowerCase()
  if (hex.length === 3) {
    return `#${hex
      .split('')
      .map((char) => char + char)
      .join('')}`
  }
  return `#${hex}`
}

/**
 * 令牌：`textColor`（与 `DocumentTextColor` 这个 Mark 的节点名相同）。
 *
 * marked 的扩展按**扩展名**登记渲染器、再按**令牌类型**取用
 * （`options.extensions.renderers[token.type]`），名字对不上就永远取不到；
 * 而 `@tiptap/markdown` 是拿扩展的 `name` 去查 `parseMarkdown` 的 —— 两边都要求
 * 「令牌类型 = 扩展名」，所以这里固定成 `textColor`。
 */
export interface DocumentTextColorToken {
  type: 'textColor'
  raw: string
  /** 已规范化的 `#rrggbb` */
  color: DocumentTextColorValue
  /**
   * 中间那段文本被递归分词后的行内令牌。
   *
   * 类型写成 `any[]` 是刻意的：这个令牌要在两套互不兼容的类型里同时成立 ——
   * `@tiptap/markdown` 要求 `MarkdownToken[]`、`marked` 要求 `Tokens.Generic[]`，
   * 而实际元素就是对方词法器 `inlineTokens()` 的产出，我们只原样转交给对应的
   * `parseInline` / `parseInline`，从不读它的字段。写成 `unknown[]` 会在两个调用点
   * 各多一次无意义的断言，还挡不住真正的错误（字段名写错时依然是 `any`）。
   */
  tokens: any[]
}

/**
 * 词法阶段：从 `src` 开头认领一个 `{color=#xxx}…{/color}` 令牌。
 *
 * `tokenizeInline` 由调用方注入：TipTap 的 `markdownTokenizer` 给的是
 * `helpers.inlineTokens`，marked 的扩展给的是 `this.lexer.inlineTokens`。
 * 两者行为一致（都是对一段源码做行内分词），因此这一份实现两边共用。
 *
 * 三种情况不认领（返回 undefined，交回默认解析，`{}` 原样留在正文里）：
 *  - 颜色值不合法；
 *  - 找不到 `{/color}`（用户还没写完，或本来就是别人的语法）；
 *  - 中间没有任何非空白内容（`{color=#fff}{/color}` 没有可上色的字，认领只会让这串
 *    字符凭空消失）。
 *
 * 不支持嵌套：颜色是**绝对**属性，`{color=a}{color=b}x{/color}{/color}` 没有语义，
 * 内层会被外层的闭合标记截断成字面量 —— 这种情况按「认不出来就不认领」处理更安全。
 */
export function tokenizeDocumentTextColor(
  src: string,
  tokenizeInline: (text: string) => any[],
): DocumentTextColorToken | undefined {
  const open = COLOR_OPEN_RE.exec(src)
  if (!open) return undefined
  const color = normalizeDocumentTextColor(open[1])
  if (!color) return undefined
  const bodyStart = open[0].length
  const closeIndex = src.indexOf(DOCUMENT_TEXT_COLOR_CLOSE, bodyStart)
  if (closeIndex < 0) return undefined
  const inner = src.slice(bodyStart, closeIndex)
  if (!inner.trim()) return undefined
  return {
    type: 'textColor',
    raw: src.slice(0, closeIndex + DOCUMENT_TEXT_COLOR_CLOSE.length),
    color,
    tokens: tokenizeInline(inner),
  }
}

/** 令牌起始位置（供 marked / `markdownTokenizer` 的 `start` 用）。 */
export function startDocumentTextColorToken(src: string): number {
  return src.indexOf(DOCUMENT_TEXT_COLOR_START)
}

/**
 * 生成文字颜色的 Markdown —— 语法的**唯一**生成点。
 *
 * 颜色不合法时原样返回内容：宁可不写标记，也不写一个解析不回来的标记
 * （那会让下一次打开时这一截文字变成字面量 `{color=…}`）。
 */
export function buildDocumentTextColorMarkdown(color: unknown, content: string): string {
  const normalized = normalizeDocumentTextColor(color)
  if (!normalized) return content
  return `{color=${normalized}}${content}${DOCUMENT_TEXT_COLOR_CLOSE}`
}

/**
 * 去掉**成对**的颜色标记，保留中间的文本。
 *
 * 用途：大纲 / 底栏摘要等处按纯文本比对与展示（见 `document-outline.ts`）。
 * 只处理成对出现、且颜色合法的标记 —— 落单的 `{color=…}` 在正文里本来就是可见的
 * 字面量，这里若一并删掉，就会出现「大纲里的标题与正文对不上」。
 */
export function stripDocumentTextColorSyntax(text: string): string {
  if (!text.includes(DOCUMENT_TEXT_COLOR_START)) return text
  return text.replace(
    /\{color=([^}\s]{1,16})\}([\s\S]*?)\{\/color\}/g,
    (match, value: string, inner: string) =>
      normalizeDocumentTextColor(value) ? inner : match,
  )
}

/**
 * 从一段 HTML（粘贴进来的 `<span style="color:…">`）里读出颜色。
 *
 * 只服务**粘贴 / 拖入**这一条路径：从网页或别的编辑器复制带色文字时，剪贴板里是 HTML，
 * 由 ProseMirror 的 `parseHTML` 规则认领。读不到就返回 `null` —— 让粘贴退回「无颜色」，
 * 而不是把一个不可解析的值塞进文档（那会在保存时被序列化成字面量）。
 *
 * `data-color` 优先于 `style`：我们自己写出去的就是 `data-color`，
 * 浏览器把 `style.color` 归一成 `rgb(…)` 时（部分环境会），只有它还是原始 hex。
 */
export function readDocumentTextColorFromElement(element: HTMLElement): string | null {
  const dataColor = normalizeDocumentTextColor(element.getAttribute('data-color'))
  if (dataColor) return dataColor
  // `<font color="#f00">`：颜色写在 `color` 属性上，`style.color` 是空的。
  const attrColor = normalizeDocumentTextColor(element.getAttribute('color'))
  if (attrColor) return attrColor
  const styleColor = normalizeDocumentTextColor(element.style?.color)
  if (styleColor) return styleColor
  // `rgb(r, g, b)` / `rgba(r, g, b, a)`：浏览器把内联样式读回来时常用这种写法。
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*[\d.]+\s*)?\)$/i.exec(
    (element.style?.color ?? '').trim(),
  )
  if (!rgb) return null
  const channels = rgb.slice(1, 4).map((part) => Number(part))
  if (channels.some((value) => !Number.isFinite(value) || value < 0 || value > 255)) return null
  return `#${channels.map((value) => value.toString(16).padStart(2, '0')).join('')}`
}

/** marked 的扩展上下文（只用到这两个成员，不引入 marked 的类型依赖）。 */
interface MarkedTokenizeContext {
  lexer: { inlineTokens(src: string): unknown[] }
}

interface MarkedRenderContext {
  parser: { parseInline(tokens: unknown[]): string }
}

/**
 * marked 的内联扩展：认领颜色标记并渲染成带内联 `style` 的 `<span>`。
 *
 * 内联 `style` 而非 class：颜色是**用户写进文档的数据**，不是主题的一部分；
 * 落到 class 上就得为每个色值往样式表里加一条规则，等于让正文内容反向依赖样式表。
 *
 * `data-color` 一并写上：分享落地页（`renderMd`）关掉了 `ALLOW_DATA_ATTR`，
 * 这个属性会被净化掉，但应用内预览（`utils/markdown.ts`）保留它 ——
 * 将来若要在暗色主题下对个别色值做亮度补偿，这就是唯一的挂钩点。
 */
export function createDocumentTextColorMarkedExtension() {
  return {
    name: 'textColor',
    level: 'inline' as const,
    start: startDocumentTextColorToken,
    tokenizer(this: MarkedTokenizeContext, src: string): DocumentTextColorToken | undefined {
      return tokenizeDocumentTextColor(src, (text) => this.lexer.inlineTokens(text))
    },
    renderer(this: MarkedRenderContext, token: DocumentTextColorToken) {
      return `<span style="color:${token.color}" data-color="${token.color}">${this.parser.parseInline(
        token.tokens,
      )}</span>`
    },
  }
}

/** 现成的扩展对象：给「不需要自定义画法」的调用方直接用。 */
export const documentTextColorMarkedExtension = createDocumentTextColorMarkedExtension()

/**
 * 「文档」正文配图的 Markdown 扩展语法：**宽度**与**水平位置**。
 *
 * ## 语法
 *
 * ```markdown
 * ![截图](forge-document-image://local/1.png){width=320 align=center}
 * ```
 *
 * 紧跟在图片之后的 `{...}` 里放**已知的键**，多个键以空格分隔：
 *  - `width=320`（可写 `320px`，落盘时统一成纯数字像素）
 *  - `align=left|center|right`
 *
 * ## 为什么是「紧跟图片的 `{...}`」而不是别的写法
 *
 * marked 已经把图片令牌切出来了：`![a](b.png){width=320}` 会得到
 * `[image 令牌, text 令牌("{width=320}")]` 两个令牌（已实测）。也就是说
 * 「图片本体」与「属性块」天然分属两个令牌，属性块必须由**自己的识别器**在词法阶段
 * 就与图片一起认领，否则它会以字面量文本落在正文里 —— 那样富文本里就能看见
 * `{width=320}` 这串字符，用户会以为文档被写坏了。
 *
 * 因此本模块提供一对匹配函数（`startDocumentImageToken` / `matchDocumentImageToken`），
 * 由**两处**共用：
 *  - `@tiptap` 侧（`document-image-node.ts` 的 `markdownTokenizer`）—— 富文本模式解析；
 *  - 渲染侧（`markdown.ts` 的 marked 内联扩展）—— 仅预览 / 同步预览右栏 / 助手消息。
 *
 * 「两处共用同一份匹配与同一份生成」是**必须**的：这两条链路各写一份解析，
 * 迟早漂移出「富文本里宽度生效、预览里不生效」这种只有用户切换模式才看得见的分歧
 * （本项目在行内代码样式、表格样式上已经各吃过一次同款亏）。
 *
 * ## 认不出来就**不认领**（宁可当普通文本）
 *
 * 属性块只要有一个键认不出来（例如 `{foo=1}`、`{height=200}`、`{width=abc}`），
 * 整块就交回默认解析，`{...}` 原样留在正文文本里。
 *
 * 这条规则是为了**不丢用户内容**：`{...}` 出现在别人的文档里未必是这套语法
 * （可能是图注、可能是别的编辑器留下的属性块）。半信半疑地认领一半、把另一个键
 * 悄悄吞掉，用户就会看到自己的文字凭空少了一截 —— 本项目对「静默改写用户文件」
 * 的口径是零容忍（见 `document-rich-extensions.ts` 的保真门禁）。
 * 宁可这串字符原样显示（用户一眼能看出「没生效」，也能自己删掉），也不猜。
 *
 * ## 为什么没有 `height`
 *
 * 图片的高度是**比例的函数**，不是独立量：宽度一变、或正文栏被拖窄，
 * 一个写死的 `height=200` 立刻让图片变成拉伸的（`max-width: 100%` 只压宽度，
 * 高度还是 200）。因此这套语法只认宽度，高度一律交给浏览器按原图比例算 ——
 * 拖拽改尺寸时也只把宽度写进 Markdown（见 `document-image-node.ts`）。
 */

/** 图片水平位置；未设置（`null`）等价于左对齐。 */
export type DocumentImageAlign = 'left' | 'center' | 'right'

/** 从 Markdown 属性块里解析出来的几何信息。 */
export interface DocumentImageSyntaxAttrs {
  /** 宽度（px）；未设置时为 null */
  width: number | null
  /** 水平位置；未设置时为 null（左对齐） */
  align: DocumentImageAlign | null
}

/**
 * 图片令牌的**头部**：`![alt](src "title")`。
 *
 * 与 `@tiptap/extension-image` 自己的 `inputRegex` 同一套写法（alt 可含 `]` 之外任意字符、
 * src 到空白或右括号为止、title 可用单/双引号）。刻意不在这里加 `{...}`：
 * 属性块由下面单独一段匹配，这样「有属性块」与「没属性块」的判断点只有一个。
 */
const IMAGE_HEAD_RE = /^!\[([^\]]*)\]\(\s*([^\s)]*)(?:\s+["']([^"']*)["'])?\s*\)/

/** 紧跟图片的属性块；块内不允许换行与嵌套花括号。 */
const ATTR_BLOCK_RE = /^\s*\{([^{}\n]*)\}/

/** 别名：图片令牌（与 marked 的 Image 令牌同形，多一个 `attributes`）。 */
export interface DocumentImageToken {
  type: string
  raw: string
  href: string
  title: string | null
  text: string
  /** 仅在属性块被认领时存在 */
  attributes?: DocumentImageSyntaxAttrs
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * 解析 `{...}` 里的内容；**任一个键认不出来就返回 null**（见文件头「认不出来就不认领」）。
 *
 * 宽度的上限 5 位数：再大也超出任何显示器，写进 `width` 只会得到一个横向溢出画布的图。
 */
export function parseDocumentImageSyntaxAttrs(text: string): DocumentImageSyntaxAttrs | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const attrs: DocumentImageSyntaxAttrs = { width: null, align: null }
  for (const part of trimmed.split(/\s+/)) {
    const width = /^width=(\d{1,5})(?:px)?$/.exec(part)
    if (width) {
      attrs.width = Number(width[1])
      continue
    }
    const align = /^align=(left|center|right)$/.exec(part)
    if (align) {
      attrs.align = align[1] as DocumentImageAlign
      continue
    }
    // 认不出的键 → 整块不认领（见文件头说明）。
    return null
  }
  // 两个键都没落上（例如 `width=0`）→ 也当作不认识，避免生成一个零宽的属性块。
  if (!attrs.width && !attrs.align) return null
  return attrs
}

/** 生成 `{...}` 的内容（不含花括号）；两项都为空时返回空串。 */
export function serializeDocumentImageSyntaxAttrs(attrs: DocumentImageSyntaxAttrs): string {
  const parts: string[] = []
  if (attrs.width && attrs.width > 0) parts.push(`width=${Math.round(attrs.width)}`)
  if (attrs.align) parts.push(`align=${attrs.align}`)
  return parts.join(' ')
}

/**
 * 拼出完整的图片 Markdown —— 语法的**唯一**生成点。
 *
 * 富文本序列化与（将来可能的）其它写入方都走这里，保证「写出去的」与
 * 「能解析回来的」始终是同一套字符串。
 */
export function buildDocumentImageMarkdown(input: {
  src: string
  alt?: string | null
  title?: string | null
  width?: number | null
  align?: DocumentImageAlign | null
}): string {
  const alt = input.alt ?? ''
  const title = input.title ? ` "${input.title}"` : ''
  const head = `![${alt}](${input.src}${title})`
  const block = serializeDocumentImageSyntaxAttrs({
    width: input.width ?? null,
    align: input.align ?? null,
  })
  return block ? `${head}{${block}}` : head
}

/** 图片令牌的起始位置（供 marked / `markdownTokenizer` 的 `start` 用）。 */
export function startDocumentImageToken(src: string): number {
  return src.indexOf('![')
}

/**
 * 匹配一个**带已识别属性块**的图片令牌。
 *
 * 没有属性块、或属性块认不出来时返回 `undefined` —— 交回调用方（marked 的默认
 * 图片识别器 / TipTap 已注册的 `parseMarkdown`）处理，本模块不改变既有行为。
 */
export function matchDocumentImageToken(src: string): DocumentImageToken | undefined {
  const head = IMAGE_HEAD_RE.exec(src)
  if (!head) return undefined
  const block = ATTR_BLOCK_RE.exec(src.slice(head[0].length))
  if (!block) return undefined
  const attributes = parseDocumentImageSyntaxAttrs(block[1])
  if (!attributes) return undefined
  return {
    type: 'image',
    raw: head[0] + block[0],
    href: head[2],
    title: head[3] ?? null,
    text: head[1],
    attributes,
  }
}

/**
 * 图片的**最终**水平位置：解析结果里没有 `align` 时按 `left` 返回（永远有值）。
 *
 * ## 为什么「属性里保持 null」与「渲染时补成 left」都要保留
 *
 * 解析侧必须保持「未写 = null」（见 `parseDocumentImageSyntaxAttrs`）：否则
 * `![a](b.png)` 这种**没有属性块**的图片会被当成「写了 align」，往返时会多出
 * 一段谁也没写过的 `align=left` 噪声。
 *
 * 渲染侧需要的却正好相反 —— 是**二态**：「未写 align」与「写了 align=left」
 * 的观感必须完全一样。这不是本函数新定的规矩，而是本项目既有的语义：
 * `DocumentRichEditor.vue` 的 `setImageAlign` 把「左」归一成 `null` 写进节点
 * （理由见 `document-image-node.ts` 的 `align` 属性说明），富文本节点视图的
 * `justify-content: flex-start` 就是对「未写」的默认分支。
 *
 * 落地页当初漏了这一步：它只在 `attrs.align` 有值时才写 `data-align`，于是
 * 「居中 / 右对齐」都有一条可命中的属性选择器，唯独「左」没有判据 ——
 * 样式只能落到默认分支上，而默认分支被 `.md-figure { text-align: center }`
 * 占着，左对齐于是在落地页上整体失效（富文本、预览两条链路都是左的，只有它居中）。
 *
 * 把「未写 → left」的唯一判据收在这里，多个渲染入口就不会各自漂移出一份默认值。
 * 注意**不要**用它回写解析结果：它只属于「怎么画」这一侧。
 *
 * 目前的调用方是 renderMd 落地页（`src/components/renderMd/markdown.ts`）。
 * `buildDocumentImageHtml` 那条链路（应用内预览 / 助手消息）**不需要**它：
 * 那些地方没有任何居中默认，图片本来就是左的 —— 保持原样，不扩大改动面。
 */
export function resolveDocumentImageAlign(
  attrs: DocumentImageSyntaxAttrs | undefined | null,
): DocumentImageAlign {
  return attrs?.align ?? 'left'
}

/**
 * 把属性渲染成 `<img>` 上的可读属性（仅预览 / 助手消息等 HTML 渲染路径用）。
 *
 * 宽度走内联 `style`：`max-width: 100%` 由样式表兜底（栏窄时按容器压回），
 * 而 `height` 一律不写 —— 见文件头「为什么没有 height」。
 * 水平位置走 `data-align`，实际定位由样式表给（与富文本的节点视图同一套取值）。
 */
export function buildDocumentImageHtml(token: {
  href?: string
  title?: string | null
  text?: string | null
  attributes?: DocumentImageSyntaxAttrs
}): string {
  const width = token.attributes?.width ?? null
  const align = token.attributes?.align ?? null
  const title = token.title ? ` title="${escapeHtmlAttribute(token.title)}"` : ''
  const alignAttr = align ? ` data-align="${align}"` : ''
  const style = width && width > 0 ? ` style="width:${Math.round(width)}px"` : ''
  return `<img src="${escapeHtmlAttribute(token.href ?? '')}" alt="${escapeHtmlAttribute(
    token.text ?? '',
  )}"${title}${alignAttr}${style}>`
}

/**
 * marked 的内联扩展：认领带属性块的图片，并把它渲染成带宽度 / 位置信息的 `<img>`。
 *
 * `name` 必须是 `'image'`：marked 按**扩展名**登记渲染器、再按**令牌类型**取用
 * （`options.extensions.renderers[token.type]`），名字对不上就永远取不到。
 * 对没有属性块的普通图片，`renderer` 返回 `false` 让 marked 用它自己的实现 ——
 * 不复制一份默认渲染逻辑，也就不会与上游漂移。
 *
 * ## 为什么是「工厂」而不是「一个现成的扩展对象」
 *
 * `renderer` 返回 `''` 时 marked 会**原样采用空串**（不是 `false` 的等价写法）。
 * 见 marked 的 `Parser.parseInline`：
 *
 * ```js
 * const out = this.options.extensions.renderers[token.type].call({ parser: this }, token)
 * if (out !== false || !['…','image','…'].includes(token.type)) { outHTML += out || ''; continue }
 * switch (token.type) { case 'image': outHTML += t.image(token); break; … }
 * ```
 *
 * 也就是说：`renderer` 一旦返回 `''`，令牌就被**整段吞掉**（既不回落默认渲染器、
 * 也不再产出任何 HTML）。而落地页那条链路（`src/components/renderMd/markdown.ts`）
 * 的图片渲染器正是「空 src 时降级为纯文本、其余情况输出 `<img>`」——
 * 若把本模块的**默认**渲染器直接塞给它，两者的写法会互相覆盖，两个方向都会坏：
 *
 *  - 本模块的渲染器套在落地页上：图片渲染成**裸 `<img>`**，把落地页的
 *    `data-md-image`（点击放大）连同 `loading="lazy"` / `decoding="async"` 一起丢掉；
 *  - 落地页的渲染器套在本模块上：`renderer` 返回 `''` 会把令牌整段吞掉 ——
 *    正文里的图**凭空消失**（比丢属性严重得多）。
 *
 * 所以这里把「认领」与「怎么渲染」拆开：`render` 缺省时用本模块的
 * `buildDocumentImageHtml`（自定义协议 / 预览 / 助手消息那些链路），
 * 需要另一种 `<img>` 写法的调用方（落地页）显式传入自己的 `render`。
 * 两边共用**同一份识别器与同一份属性解析**，只有画法可以不同 ——
 * 这正是文件头「两处共用、避免漂移」那条原则要保的东西。
 */
export interface DocumentImageRenderContext {
  /** marked 的解析器：alt 里可能带行内 token（`![**粗**](x)`），需要它还原成 HTML。 */
  parser: { parseInline(tokens: unknown[], renderer?: unknown): string; textRenderer?: unknown }
}

export function createDocumentImageMarkedExtension<
  T extends { attributes?: DocumentImageSyntaxAttrs },
>(options: { render?: (token: T, context: DocumentImageRenderContext) => string } = {}) {
  return {
    name: 'image',
    level: 'inline' as const,
    start: startDocumentImageToken,
    tokenizer(src: string) {
      return matchDocumentImageToken(src)
    },
    renderer(this: DocumentImageRenderContext, token: T) {
      if (!token.attributes) return false
      // 缺省画法固定为 buildDocumentImageHtml（不接受调用方传入别的字符串）。
      return options.render ? options.render(token, this) : buildDocumentImageHtml(token)
    },
  }
}

/**
 * 现成的扩展对象：给「不需要自定义画法」的调用方直接用（全应用共用的 marked 单例）。
 *
 * 落地页**不要**用它 —— 那份 `<img>` 缺 `data-md-image`，灯箱与图注都会失效，
 * 请用 `createDocumentImageMarkedExtension({ render })`（见上方「为什么是工厂」）。
 */
export const documentImageMarkedExtension = createDocumentImageMarkedExtension()

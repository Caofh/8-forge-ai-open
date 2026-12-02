/**
 * renderMd 落地页专用的 Markdown → HTML 渲染。
 *
 * 为什么不复用 `src/utils/markdown.ts` 的 `renderMarkdown`：
 * 那份配置是全应用共用的（助手消息、文档预览、项目描述……），它把 `a[href]`
 * 收紧到「只认 http/https」。落地页的 markdown 源码来自外部（文章 / 文档），
 * 正文里出现相对路径图片是常态，因此这里需要一套**更贴合展示页**的白名单：
 *   - `img[src]` 额外放行站内相对路径与 `data:image/*`；
 *   - `a[href]` 额外放行 `mailto:` / `tel:` / 站内锚点，否则点击没有任何反应；
 *   - 图片挂 `data-md-image`，交给页面做「点击放大」（`<figure>` 由页面在真实
 *     DOM 上补，见 RenderMdPage.vue 的 upgradeLooseImages）。
 *
 * 安全边界仍然由 DOMPurify 兜底，且刻意比全局配置更严：
 *   - 关闭 `data-*` 通配（`ALLOW_DATA_ATTR: false`），只保留白名单里的
 *     `data-language` / `data-md-image` —— 通配会让源码里的
 *     `<img data-md-image="../../x.png">` 混进灯箱；
 *   - 自定义协议只额外放行两个只读图片协议（forge-markdown-image /
 *     forge-document-image），`file:` / `javascript:` / `vbscript:` 仍然被拦。
 */
import DOMPurify, { type Config as DomPurifyConfig } from 'dompurify'
import { Marked } from 'marked'
import {
  createDocumentImageMarkedExtension,
  resolveDocumentImageAlign,
  type DocumentImageSyntaxAttrs,
} from '@/utils/document-image-markdown'
import { createDocumentTextColorMarkedExtension } from '@/utils/document-text-color'

/**
 * 允许出现在 `src` / `href` 上的 URI。
 *
 * 与 DOMPurify 内置的 `IS_ALLOWED_URI` 同构（https / mailto / tel / 相对路径 /
 * 锚点 / 查询串），只做两处扩展：
 *  1. `data:image/` —— 允许内联图片，`data:text/html`、`data:image/svg+xml`
 *     仍然返回 false（`image\/` 匹配不到 `image/svg+xml`）；
 *  2. `forge-markdown-image:` / `forge-document-image:` —— 应用自己的本地图片协议。
 *
 * 内置正则的「相对路径」分支 `[a-z+\-]+(?:[^a-z+\-:]|$)` 会把 `a.png` 判为安全
 * （查表命中，且不是 `javascript:` 这类已知危险前缀），而 `javascript:` /
 * `vbscript:` / `file:` 会在**先于**校验的 `IS_SCRIPT_OR_DATA` 那一关被拒。
 */
const SAFE_URL_REGEXP =
  /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|forge-markdown-image|forge-document-image):|data:image\/|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

/**
 * 除白名单之外额外放行的属性。
 *
 * - `data-language` / `data-md-image`：自己写入的两个标记，灯箱与代码块语言标签靠它们；
 * - `data-align`：图片水平位置（正文 `{align=…}` 扩展语法 → `documentImageMarkedExtension`）。
 *   漏了它不会有任何报错，只会「居中/右对齐静默失效」—— 因为 `ALLOW_DATA_ATTR: false`
 *   会把未登记的 `data-*` 直接摘掉（实测：渲染器产出的 `data-align="center"` 在
 *   净化后消失，宽度 `style` 却留着）；
 * - `target`：DOMPurify 默认会剥掉（不在它的 HTML 属性白名单里），不放行的话
 *   外链的 `target="_blank"` 会丢失，静态部署到浏览器里就变成「同页跳转」。
 */
const EXTRA_ALLOWED_ATTR = ['data-language', 'data-md-image', 'data-align', 'target']

const SANITIZE_CONFIG: DomPurifyConfig = {
  ADD_ATTR: EXTRA_ALLOWED_ATTR,
  // ⚠️ 刻意**不**设置 ADD_URI_SAFE_ATTR：那个名单里的属性会被 DOMPurify 视作
  // 「惰性属性」而跳过 URI 校验（源码注释就写着 “be careful, XSS risk”）。
  // 一旦把 href / src 加进去，`[x](javascript:alert(1))` 会原样留在 DOM 里。
  // 这里只保留 ALLOWED_URI_REGEXP 这一道判断，相对路径与 data:image 已经被它放行。
  ALLOWED_URI_REGEXP: SAFE_URL_REGEXP,
  // 只保留白名单里的 data-*，避免源码里的任意 data-* 混进灯箱 / 交互。
  ALLOW_DATA_ATTR: false,
}

/**
 * 放行 `target` 之后必须补的一道保险：反向标签劫持（reverse tabnabbing）。
 *
 * 源码里若直接写了裸 HTML `<a href="https://evil" target="_blank">`（没有 rel），
 * 被打开的页面能通过 `window.opener` 把本页改成钓鱼页。浏览器现在对
 * `target="_blank"` 已默认按 noopener 处理，但显式写上去更稳。
 *
 * 钩子挂在 DOMPurify 单例上（它本身没有「局部钩子」能力）：对其它调用方无副作用 ——
 * 它们的 `target` 在净化阶段就被剥掉了，钩子进去时看不到 target，自然什么都不做。
 */
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (!(node instanceof Element) || node.tagName !== 'A') return
  if (node.getAttribute('target') !== '_blank') return
  const rel = node.getAttribute('rel') ?? ''
  if (rel.includes('noopener')) return
  node.setAttribute('rel', `${rel} noopener noreferrer`.trim())
})

// ------------------------------------------------------------------ slug / 安全输出

/**
 * 标题锚点：把标题文本转成 URL 友好的 id。
 * 汉字直接保留（`#中文标题` 在 `<a href="#中文标题">` 下仍能命中），
 * 空白与标点统一折叠成 `-`。
 */
function slugify(text: string): string {
  const slug = text
    .replace(/<[^>]*>/g, '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '-')
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug
}

/** 标题文本（已渲染为内联 HTML）→ 纯文本，供 slugify 使用。 */
function headingPlainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

/** 属性值转义。href / alt / title 都来自不可信源码，必须以字面量写出。 */
function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 代码块语言标记。
 *
 * 只放行字母数字与 `+#-`：语言串直接进 class 与 `data-language`，
 * 允许引号 / 尖括号等于把属性闭合权交给了源码。
 */
function normalizeLang(lang: string | undefined): string {
  const match = (lang ?? '').match(/^\s*([A-Za-z0-9+#._-]*)/)
  const name = match ? match[1] : ''
  return name.replace(/[^A-Za-z0-9+#-]/g, '')
}

/** 逐个标题去重，避免 id 冲突导致 `#锚点` 只能跳到第一个。 */
const headingSlugCount = new Map<string, number>()

function uniqueHeadingSlug(base: string): string {
  if (!base) return ''
  const seen = headingSlugCount.get(base)
  if (seen === undefined) {
    headingSlugCount.set(base, 0)
    return base
  }
  headingSlugCount.set(base, seen + 1)
  return `${base}-${seen + 1}`
}

// ------------------------------------------------------------------ marked 实例

/**
 * 每个实例一份独立配置，避免污染全应用共用的 `marked.defaults`。
 *
 * 用 `new Marked(...)` 而不是全局 `marked.parse`：全局单例在
 * `src/utils/markdown.ts` 里被改过 `link` renderer，两边互相覆盖会让
 * 助手消息的链接行为随本组件的加载顺序漂移。
 */
function createRenderMdMarked(): Marked {
  /**
   * 图片渲染分两支：这一支负责**带属性块**的图片（本页自己的画法 ——
   * `data-md-image` 给灯箱、title 兜底给图注、宽度 / 对齐按扩展语法落属性），
   * 没有属性块时扩展返回 `false`，交回下面的 `renderer.image`。
   * 识别器与属性解析来自 `@/utils/document-image-markdown`（与富文本共用同一份）。
   */
  const documentImageExtension = createDocumentImageMarkedExtension<{
    type: string
    raw: string
    href: string
    title: string | null
    text: string
    attributes?: DocumentImageSyntaxAttrs
  }>({
    render(token, context) {
      const src = escapeAttribute(token.href ?? '')
      // 与 renderer.image 的空 src 处理保持一致：降级为 alt 文本，不留破图占位。
      if (!src) return escapeAttribute(token.text ?? '')
      // alt：本模块的令牌**不带** `tokens`（marked 只在自己的图片识别器里生成它），
      // 所以这里必须区分两种情形 —— 有 tokens 才交给 parser 还原成 HTML，
      // 否则用原始 alt 文本（已转义）。写成 `parseInline(token.tokens ?? [])` 会让
      // alt 恒为空串，图注与读屏文案一起丢掉。
      const altTokens = (token as { tokens?: unknown[] }).tokens
      const alt =
        altTokens && altTokens.length
          ? context.parser.parseInline(altTokens, context.parser.textRenderer)
          : escapeAttribute(token.text ?? '')
      const caption = token.title ? escapeAttribute(token.title) : alt
      const titleAttr = caption ? ` title="${caption}"` : ''
      const alignAttr = ` data-align="${resolveDocumentImageAlign(token.attributes)}"`
      // 宽度写在 style：与富文本节点视图同一套口径（`width="320"` 这种 HTML 属性
      // 不参与 `max-width: 100%` 的收缩计算，见 document-image-node.ts 文件头）。
      const width = token.attributes?.width ?? null
      const widthStyle =
        width && width > 0 ? ` style="width:${Math.round(width)}px"` : ''
      return `<img src="${src}" alt="${alt}"${titleAttr}${alignAttr}${widthStyle} data-md-image="${src}" loading="lazy" decoding="async">`
    },
  })

  return new Marked({
    // 落地页面向阅读：GitHub 风格表格 / 任务列表 + 单换行即换行。
    gfm: true,
    breaks: true,
    extensions: [documentImageExtension, createDocumentTextColorMarkedExtension()],
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens)
        const slug = uniqueHeadingSlug(slugify(headingPlainText(inner)))
        const idAttr = slug ? ` id="${escapeAttribute(slug)}"` : ''
        return `<h${depth}${idAttr}>${inner}</h${depth}>\n`
      },

      code({ text, lang, escaped }) {
        /*
         * ⚠️ `text` 是**代码块的原始正文**，不是转义后的 HTML。
         *
         * marked 只在自己的默认 renderer 里做转义（`escaped ? body : escape(body)`），
         * 自定义 renderer 拿到的 token.text 原样保留 `<` `>` —— 曾经这里直接拼进
         * `<code>`，于是源码里 ``` ```<div>888</div>``` ``` 会被浏览器解析成真实
         * `<div>`，落地页上只剩「888」，而编辑态（白底带语言的代码块）看起来正常。
         * `escaped` 只在少数内部路径为 true（调用方已转义过一次），此时不能再转第二次
         * 否则会出现 `&amp;lt;`。
         */
        const raw = text.replace(/\n$/, '')
        const body = escaped ? raw : escapeAttribute(raw)
        const langName = normalizeLang(lang)
        const classAttr = langName
          ? ` class="language-${escapeAttribute(langName)}"`
          : ''
        const dataAttr = langName
          ? ` data-language="${escapeAttribute(langName)}"`
          : ''
        return `<pre class="md-code"${dataAttr}><code${classAttr}>${body}\n</code></pre>\n`
      },

      /**
       * 没有属性块（`{width=…}` / `{align=…}`）的图片落到这里。
       * 带属性块的图片在 `tokenizer` 阶段就被上面的扩展认领，不会进这个方法 ——
       * marked 按「类型」取扩展渲染器，而扩展与本渲染器的类型都是 `image`。
       */
      image({ href, title, text }) {
        const src = escapeAttribute(href ?? '')
        // 空 src 直接降级为纯文本，避免页面出现一个 404 的破图占位。
        if (!src) return escapeAttribute(text ?? '')
        const alt = escapeAttribute(text ?? '')
        // title 缺省时用 alt 兜底，让灯箱标题 / 悬停提示永远有内容。
        const caption = title ? escapeAttribute(title) : alt
        const titleAttr = caption ? ` title="${caption}"` : ''
        // 只输出 `<img>`：图片在 markdown 里是**行内**元素，这里若返回 `<figure>`
        // 会被 marked 塞进 `<p>`，浏览器解析时再把 `<p>` 拆开 —— 正文里就会多出
        // 一堆空的 `<p></p>`。改为渲染后在 `decorateArticle` 里用真实 DOM
        // 把「独占一段的图片」升级成 `<figure>` + 图注。
        return `<img src="${src}" alt="${alt}"${titleAttr} data-md-image="${src}" loading="lazy" decoding="async">`
      },

      link({ href, title, tokens }) {
        const inner = this.parser.parseInline(tokens)
        const rawHref = href ?? ''
        const hrefAttr = rawHref ? ` href="${escapeAttribute(rawHref)}"` : ''
        const titleAttr = title ? ` title="${escapeAttribute(title)}"` : ''
        // 外链新开页签；站内锚点 / 相对地址留在当前页（点击由组件统一拦截）。
        const isExternal = /^(?:f|ht)tps?:\/\//i.test(rawHref)
        const targetAttr = isExternal
          ? ' target="_blank" rel="noopener noreferrer"'
          : ''
        return `<a${hrefAttr}${titleAttr}${targetAttr}>${inner}</a>`
      },
    },
  })
}

// ------------------------------------------------------------------ 对外入口

const CACHE_LIMIT = 100
const cache = new Map<string, string>()

function readCache(key: string): string | undefined {
  const hit = cache.get(key)
  if (hit === undefined) return undefined
  // 简单的 LRU：命中后挪到末尾，超出容量从头部淘汰。
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

function writeCache(key: string, value: string) {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (typeof oldest !== 'string') break
    cache.delete(oldest)
  }
}

/**
 * markdown 源码 → 可直接 `v-html` 的 HTML。
 *
 * 同一个实例跨次渲染复用，但每次渲染前都要清空标题去重表：同一篇文档
 * 重新渲染（例如右上角切语言后重放）必须得到**一致**的 id，
 * 否则第二次会变成 `标题-1`、`标题-2`，锚点链接随之失效。
 */
export function renderRenderMdMarkdown(source: string): string {
  if (!source.trim()) return ''

  const cached = readCache(source)
  if (cached !== undefined) return cached

  headingSlugCount.clear()
  // 显式 `async: false`：不传时重载会返回 `string | Promise<string>`（无法直接净化）。
  const html = createRenderMdMarked().parse(source, { async: false })
  const safeHtml = DOMPurify.sanitize(html, SANITIZE_CONFIG)

  writeCache(source, safeHtml)
  return safeHtml
}

/** 目录项：由渲染后的 HTML 反查，保证锚点 id 与正文完全一致。 */
export interface RenderMdHeading {
  id: string
  level: number
  text: string
}

/** 从渲染结果里提取目录（与正文共用同一份 HTML，不会出现锚点对不上的情况）。 */
export function extractHeadings(html: string): RenderMdHeading[] {
  if (!html) return []
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const headings: RenderMdHeading[] = []
  doc.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((element) => {
    const id = element.getAttribute('id') ?? ''
    if (!id) return
    headings.push({
      id,
      level: Number(element.tagName.slice(1)) || 1,
      text: (element.textContent ?? '').trim(),
    })
  })
  return headings
}

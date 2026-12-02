import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { documentImageMarkedExtension } from './document-image-markdown'
import { documentTextColorMarkedExtension } from './document-text-color'

marked.setOptions({
  gfm: true,
  breaks: true,
})

/**
 * 也注册到全局 `marked` 上一次。
 *
 * `renderMarkdown` 用的是全局实例，而 `@tiptap/markdown` 内部的 `MarkdownManager`
 * **自带一个独立的 marked 实例**（`MarkdownManager.markedInstance`），只吃
 * `markedOptions`、不读全局的 `use()` —— 也就是说富文本那条链路的图片属性块
 * 由 `@tiptap` 的 `markdownTokenizer` 认领，**与这里无关**（见 `document-image-node.ts`），
 * 不会因为这里注册了扩展而被重复解析。
 */
marked.use({ extensions: [documentImageMarkedExtension, documentTextColorMarkedExtension] })

function isSafeHttpUrl(url: string) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

marked.use({
  renderer: {
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens)
      const titleAttr = title ? ` title="${title}"` : ''
      if (!href || !isSafeHttpUrl(href)) {
        return `<a${titleAttr} rel="noopener noreferrer">${text}</a>`
      }
      return `<a href="${href}"${titleAttr} rel="noopener noreferrer">${text}</a>`
    },
  },
})

export function normalizeLocalMarkdownImageUrls(content: string): string {
  return content.replace(/file:\/\/[^\s)"']*\/markdown-images\/([^\s)"']+)/gi, (_, filename: string) => {
    return `forge-markdown-image://local/${filename}`
  })
}

/**
 * 把「文档正文图片」的绝对路径写法归一到自定义协议。
 *
 * 文档图片落盘在 `document-images/`，但正文里的地址可能以三种形态出现：
 *  1. `file:///Users/you/8-forge-ai/document-images/1.png` —— 早期版本或用户手写；
 *  2. `/Users/you/8-forge-ai/document-images/1.png` —— 绝对路径（便于在编辑器里看出
 *     图存在哪）；
 *  3. `forge-document-image://local/1.png` —— 应用自己写入的规范形态。
 *
 * 前两种都必须在渲染前换成第三种：`file://` 会被 CSP 拦住、绝对路径会被当成站内相对
 * 地址（请求打到 dev server 上并 404），只有自定义协议能稳定拿到本地文件。
 * 与 `normalizeLocalMarkdownImageUrls` 同一策略，只是换了目录名与协议名。
 */
export function normalizeLocalDocumentImageUrls(content: string): string {
  return content
    .replace(
      /file:\/\/[^\s)"']*\/document-images\/([^\s)"']+)/gi,
      (_, filename: string) => `forge-document-image://local/${filename}`,
    )
    .replace(
      /(^|[\s("'=])\/(?:[^/\s)"']+\/)+document-images\/([^\s)"']+)/g,
      (_match, prefix: string, filename: string) =>
        `${prefix}forge-document-image://local/${filename}`,
    )
}

/**
 * marked 的全局配置（`gfm` / `breaks` / 自定义 link renderer 都在这里）。
 *
 * 流式增量渲染需要绕过 `marked.parse` 直接调用 `Lexer.lex` + `Parser.parse`，
 * 因此必须复用同一份配置，否则流式结果与最终正式渲染的 HTML 会不一致
 * （例如 link renderer 的 `rel="noopener noreferrer"` 会丢）。
 */
export function markdownRenderOptions() {
  return marked.defaults
}

/**
 * 统一的 HTML 净化入口。
 *
 * 流式增量渲染会对「已冻结片段」与「尾部片段」分别净化再拼接，
 * 因此必须与整篇净化使用完全相同的白名单 / URI 规则，否则两块 HTML 的
 * a 标签行为会不一致。
 */
export function sanitizeMarkdownHtml(html: string): string {
  if (!html) return ''
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['rel'],
    ADD_URI_SAFE_ATTR: ['src', 'href'],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|forge-markdown-image|forge-document-image):|data:image\/)/i,
  })
}

const markdownCache = new Map<string, string>()
const MARKDOWN_CACHE_LIMIT = 300

function getCachedMarkdown(content: string) {
  const cached = markdownCache.get(content)
  if (cached === undefined) return undefined
  // Refresh the entry so the bounded cache behaves like a small LRU.
  markdownCache.delete(content)
  markdownCache.set(content, cached)
  return cached
}

function setCachedMarkdown(content: string, html: string) {
  markdownCache.delete(content)
  markdownCache.set(content, html)
  while (markdownCache.size > MARKDOWN_CACHE_LIMIT) {
    const oldestKey = markdownCache.keys().next().value
    if (typeof oldestKey !== 'string') break
    markdownCache.delete(oldestKey)
  }
}

export function renderMarkdown(content: string): string {
  if (!content.trim()) return ''

  const cached = getCachedMarkdown(content)
  if (cached !== undefined) return cached

  const normalizedContent = normalizeLocalDocumentImageUrls(
    normalizeLocalMarkdownImageUrls(content),
  )
  const html = sanitizeMarkdownHtml(marked.parse(normalizedContent, { async: false }) as string)
  setCachedMarkdown(content, html)
  return html
}

import { marked } from 'marked'
import DOMPurify from 'dompurify'

/**
 * Markdown 渲染（只用于展示 usage_guide 详情）。
 *
 * usage_guide 是运营在后台手工填写的 Markdown，会带大量代码块、表格、列表，
 * 因此：
 * 1. 用 marked 解析成 HTML；
 * 2. 再过一遍 DOMPurify —— 内容虽然是「自己人填的」，但它同时会通过免鉴权接口
 *    下发给客户端，任何能改到这张表的人都能污染它；页面里直接 innerHTML 就等于
 *    把 XSS 风险引进后台，没有理由省这一步。
 *
 * 链接一律 target=_blank：详情里的仓库地址、文档地址点开不该覆盖后台页面。
 */

marked.setOptions({
  gfm: true,
  breaks: false,
})

let hookInstalled = false
function installLinkHook() {
  if (hookInstalled) return
  hookInstalled = true
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.getAttribute('href')) {
      node.setAttribute('target', '_blank')
      node.setAttribute('rel', 'noopener noreferrer')
    }
  })
}

export function renderMarkdown(raw: string | null | undefined): string {
  const text = String(raw || '').trim()
  if (!text) return ''

  installLinkHook()

  // marked 的同步模式（async: false）返回字符串；类型声明是联合类型，这里断言一下
  const html = marked.parse(text, { async: false }) as string
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['target', 'rel'],
  })
}

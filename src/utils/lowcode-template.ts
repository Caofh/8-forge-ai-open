import DOMPurify from 'dompurify'

/**
 * 低代码「HTML 模板」渲染器。
 *
 * AI 生成的模块（以及用户手写的自定义模块）都只能提供一段 HTML 模板，
 * 由这里负责插值 + 净化。能力刻意只有四种，够用且不会变成一门语言：
 *
 *   {{props.title}}              取属性
 *   {{raw props.html}}           不转义输出（仍然会被 DOMPurify 净化）
 *   {{#each props.items}}…{{/each}}   循环，体内用 {{this.字段}} / {{this}}
 *   {{#if props.show}}…{{/if}}        真假判断
 *
 * 任何模板最终都要经过 `sanitizeTemplateHtml`：`<script>`、`<style>`、
 * `on*` 事件、`javascript:` 协议全部丢弃。所以即使模型写了危险内容，
 * 最坏结果也只是「样式不对」，不会执行代码。
 */

export interface TemplateContext {
  /** 属性值表（已解析，绑定已经求值） */
  props: Record<string, unknown>
}

function escapeHtml(value: unknown): string {
  if (value == null) return ''
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function readPath(source: unknown, path: string): unknown {
  if (!path) return source
  const segments = path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map((item) => item.trim())
    .filter(Boolean)
  let current: unknown = source
  for (const segment of segments) {
    if (current == null) return undefined
    if (typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (value == null || value === '' || value === false) return false
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'object') return Object.keys(value as object).length > 0
  return true
}

/** 处理 {{#each}} 与 {{#if}}：从内到外逐层求值。 */
function renderBlocks(template: string, context: TemplateContext): string {
  // each 用非贪婪匹配到最近的 {{/each}}；嵌套 each 时由内向外多轮替换自然收敛。
  let output = template
  let guard = 0
  while (guard < 20) {
    guard += 1
    const eachMatch = output.match(/\{\{#each\s+([^}]+)\}\}([\s\S]*?)\{\{\/each\}\}/)
    if (!eachMatch) break
    const [whole, rawPath, body] = eachMatch
    const list = readPath(context.props, rawPath.replace(/^props\./, ''))
    const rows = Array.isArray(list) ? list : []
    const rendered = rows
      .map((row) => {
        const inner = body.replace(/\{\{this\.([\w.]+)\}\}/g, (_, key: string) =>
          escapeHtml(readPath(row, key)),
        )
        return inner.replace(/\{\{this\}\}/g, () => escapeHtml(row))
      })
      .join('')
    output = output.replace(whole, rendered)
  }

  guard = 0
  while (guard < 20) {
    guard += 1
    const ifMatch = output.match(/\{\{#if\s+([^}]+)\}\}([\s\S]*?)\{\{\/if\}\}/)
    if (!ifMatch) break
    const [whole, rawPath, body] = ifMatch
    const value = readPath(context.props, rawPath.replace(/^props\./, ''))
    output = output.replace(whole, truthy(value) ? body : '')
  }
  return output
}

/** 插值：`{{props.x}}` 转义，`{{raw props.x}}` 不转义。 */
function interpolate(template: string, context: TemplateContext): string {
  return template
    .replace(/\{\{\s*raw\s+props\.([\w.]+)\s*\}\}/g, (_, key: string) => {
      const value = readPath(context.props, key)
      return value == null ? '' : String(value)
    })
    .replace(/\{\{\s*props\.([\w.]+)\s*\}\}/g, (_, key: string) => {
      const value = readPath(context.props, key)
      if (Array.isArray(value)) return escapeHtml(value.join('、'))
      if (value && typeof value === 'object') return escapeHtml(JSON.stringify(value))
      return escapeHtml(value)
    })
}

/**
 * 净化：只允许「展示型」标签。
 *
 * 与 markdown 那套白名单不同，这里刻意**不放行** `<style>` 与任何事件属性 ——
 * 自定义模块是用户/AI 提供的模板，允许 style 就等于允许覆盖整个应用的样式
 * （一个 `position:fixed` 就能盖住整页）。需要样式请用行内 `style` 属性。
 */
export function sanitizeTemplateHtml(html: string): string {
  if (!html) return ''
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'link', 'meta'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'srcdoc'],
    ALLOW_DATA_ATTR: false,
    ADD_ATTR: ['target', 'rel'],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|data:image\/|\/|#)/i,
  })
}

/** 模板 → 可直接 v-html 的安全 HTML */
export function renderTemplate(template: string, context: TemplateContext): string {
  if (!template) return ''
  return sanitizeTemplateHtml(interpolate(renderBlocks(template, context), context))
}

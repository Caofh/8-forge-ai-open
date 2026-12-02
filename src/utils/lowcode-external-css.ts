/**
 * 把一张第三方样式表**限定到画布容器内**再应用。
 *
 * ── 为什么不能在编辑器里直接插 `<link rel="stylesheet">` ──────────────────
 * 两个硬原因，任何一个都足以否掉这条路：
 *
 * 1. **会改掉整个编辑器界面**。样式表是文档级的，插进 head 就等于给应用自己换皮：
 *    用户配一条 Bootstrap，左侧模块库、右侧属性面板、工具栏会一起被重置
 *    （Bootstrap 的 `*,body{...}` 重置非常彻底）。看起来像「框架被我配崩了」。
 * 2. **会被 CSP 直接拦掉**。index.html 的 `style-src` 只放行 'self' /
 *    'unsafe-inline' / fonts.googleapis.com，远程样式表根本加载不了，
 *    面板上只会显示一条「加载失败」，而地址完全正确。
 *
 * 于是这里走另一条路：`fetch` 回 CSS 文本（CDN 绝大多数都带
 * `Access-Control-Allow-Origin: *`），**给每条选择器加上画布根前缀**后，
 * 以 `<style>`（'unsafe-inline' 已放行）注入。这样样式只作用于画布内部，
 * 编辑器界面一点不受影响，而画布上看到的仍然是「这张样式表真的生效了」。
 *
 * ── 产出的样式与成品页面的差异 ────────────────────────────────────────
 * 加前缀会让特异度升高，因此在编辑器里「外链 vs 内置样式」的胜负关系，
 * 与产物里的层叠结果理论上可能不一致（产物里两者同源，靠先后顺序决胜负）。
 * 这一点无法消除 —— 但只要外链本来就想覆盖内置样式（绝大多数场景），
 * 加前缀的方向恰好与产物一致，不会误导人。
 *
 * 预览 / 导出**不走**这里：那里没有任何隔离需要，直接输出原始 `<link>`。
 */

/** 不需要加前缀、也不该被改写的 at-rule（规则体里没有选择器可言） */
const PASSTHROUGH_AT_RULES = new Set([
  '@font-face',
  '@keyframes',
  '@-webkit-keyframes',
  '@-moz-keyframes',
  '@page',
  '@property',
  '@counter-style',
  '@font-feature-values',
])

/** 带块、且内部仍然是「选择器 + 声明」的 at-rule：递归进去继续加前缀 */
const NESTED_AT_RULES = new Set([
  '@media',
  '@supports',
  '@layer',
  '@container',
  '@document',
  '@-moz-document',
  '@scope',
])

/** 这些 at-rule 没有块，只能原样（或丢掉） */
const LEAF_AT_RULES = new Set(['@charset', '@namespace', '@import', '@custom-media'])

interface Chunk {
  /** at-rule 名字（小写，含 @）；普通规则为空串 */
  atRule: string
  /** at-rule 的参数 / 普通选择器列表 */
  prelude: string
  /** 块内容；`null` 表示这条没有块（如 `@import url(...)`） */
  body: string | null
}

/** 按顶层分隔符切分，忽略括号 / 引号里的分隔符 */
function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '(' || ch === '[') depth += 1
    else if (ch === ')' || ch === ']') depth -= 1
    else if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

/** 把一段 CSS 切成「规则」序列（块内容保持原样，交给递归处理） */
function parseChunks(css: string): Chunk[] {
  const chunks: Chunk[] = []
  let i = 0
  while (i < css.length) {
    const brace = css.indexOf('{', i)
    const semi = css.indexOf(';', i)
    /** `@import url(...);` 这类没有块的 */
    if (semi > -1 && (brace === -1 || semi < brace)) {
      const text = css.slice(i, semi).trim()
      i = semi + 1
      if (!text) continue
      const at = /^@[-\w]+/.exec(text)?.[0].toLowerCase() ?? ''
      if (at) chunks.push({ atRule: at, prelude: text.slice(at.length).trim(), body: null })
      continue
    }
    if (brace === -1) break
    const prelude = css.slice(i, brace).trim()
    /** 配平花括号，注意字符串里的 `}` 不算 */
    let depth = 0
    let quote = ''
    let end = -1
    for (let j = brace; j < css.length; j += 1) {
      const ch = css[j]
      if (quote) {
        if (ch === '\\') j += 1
        else if (ch === quote) quote = ''
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          end = j
          break
        }
      }
    }
    if (end < 0) break
    const body = css.slice(brace + 1, end)
    i = end + 1
    if (!prelude) continue
    const at = /^@[-\w]+/.exec(prelude)?.[0].toLowerCase() ?? ''
    chunks.push({ atRule: at, prelude: at ? prelude.slice(at.length).trim() : prelude, body })
  }
  return chunks
}

/**
 * 把选择器改写成「只在 root 之内生效」。
 *
 * `html` / `body` / `:root` 这类根级选择器映射成 root 本身 —— 它们在图库里
 * 通常承载的是排版与 CSS 变量（Bootstrap 的 `:root` 全是变量），
 * 换成「永不匹配」会让画布上的效果看起来像完全没加载。
 */
function scopeSelector(selector: string, root: string): string {
  const value = selector.trim()
  if (!value) return ''
  /** 通配符：root 自身 + 所有后代，否则 `*{box-sizing}` 只作用到根一层 */
  if (value === '*') return `${root}, ${root} *`
  const lowered = value.toLowerCase()
  if (lowered === 'html' || lowered === 'body' || lowered === ':root') return root
  /** 以根级选择器开头的复合选择器：`body .container` → `.lc-canvas .container` */
  const leading = /^(html|body|:root)(?=[\s>+~])/i.exec(value)
  if (leading) {
    return `${root}${value.slice(leading[0].length)}`
  }
  /** 其余一律加后代前缀（`:hover` 之类伪类在复合选择器里，不单独出现） */
  return `${root} ${value}`
}

/**
 * 把样式表里的相对 `url()` 解析成绝对地址。
 *
 * 为什么必须做：外链里用的多是相对路径（Font Awesome 的 `../webfonts/*.woff2`、
 * 主题包里的 `./img/bg.png`）。一旦把规则搬进应用文档，相对路径就会按
 * `http://localhost:5199/` 去解析，字体和背景图全部 404 —— 而用户会以为是
 * 「这张样式表坏了」。
 */
function absolutizeUrls(css: string, baseHref: string): string {
  if (!baseHref) return css
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote: string, raw: string) => {
    const value = raw.trim()
    if (!value || /^(data:|https?:|\/\/|#|blob:)/i.test(value)) return match
    try {
      return `url("${new URL(value, baseHref).href}")`
    } catch {
      return match
    }
  })
}

function transform(css: string, root: string, baseHref: string, imports: string[]): string {
  const out: string[] = []
  for (const chunk of parseChunks(css)) {
    const { atRule, prelude, body } = chunk

    if (atRule) {
      if (atRule === '@charset') continue
      if (atRule === '@import') {
        /**
         * `@import` 必须待在顶层、且无法限定作用域。这里把它提到产物最前面 ——
         * 它通常只引入字体或别的 CDN 样式表；丢掉的话图标字体直接不显示。
         */
        imports.push(`@import ${absolutizeUrls(prelude, baseHref)};`)
        continue
      }
      if (LEAF_AT_RULES.has(atRule)) {
        out.push(`${atRule} ${absolutizeUrls(prelude, baseHref)};`)
        continue
      }
      if (!body) continue
      if (PASSTHROUGH_AT_RULES.has(atRule)) {
        /** 关键帧 / 字体定义：块里没有选择器，原样保留（只把 url 变成绝对地址） */
        out.push(`${atRule} ${prelude}{${absolutizeUrls(body, baseHref)}}`)
        continue
      }
      if (NESTED_AT_RULES.has(atRule)) {
        const inner = transform(body, root, baseHref, imports)
        if (inner.trim()) out.push(`${atRule} ${prelude}{${inner}}`)
        continue
      }
      /** 未知 at-rule：保守地原样输出，不做任何改写 */
      out.push(`${atRule} ${prelude}{${absolutizeUrls(body, baseHref)}}`)
      continue
    }

    const selectors = splitTopLevel(prelude, ',')
      .map((item) => scopeSelector(item, root))
      .filter(Boolean)
    if (!selectors.length) continue
    out.push(`${selectors.join(', ')}{${absolutizeUrls(body ?? '', baseHref)}}`)
  }
  return out.join('\n')
}

/**
 * 去掉注释：注释块里可能含有 `{}` `,`，会让上面的切分算错。
 */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

/**
 * 把整张样式表改写成「只在 `rootSelector` 之内生效」的一段 CSS 文本。
 *
 * 失败（解析异常）时返回空串 —— 调用方据此给出提示，而不是把半截 CSS
 * 注入进去，那样画布上会出现「一部分样式生效」的诡异状态。
 */
export function scopeCssTo(css: string, rootSelector: string, baseHref = ''): string {
  if (!css.trim()) return ''
  try {
    const imports: string[] = []
    const body = transform(stripComments(css), rootSelector, baseHref, imports)
    return [...imports, body].filter(Boolean).join('\n')
  } catch {
    return ''
  }
}

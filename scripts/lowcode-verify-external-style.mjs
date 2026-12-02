/**
 * 验证「CSS 外链」的两条关键能力：
 *   A. 画布侧的作用域改写（`scopeCssTo`）—— 纯函数，不需要浏览器；
 *   B. 产物 `<head>` 里的 `<link rel="stylesheet">` 形态 —— 直接跑渲染器。
 *
 * A 是最容易被写错又最难肉眼发现的一环：改写错了不会报错，
 * 只会表现为「画布上一部分样式生效、一部分不生效」。
 *
 * 检查点：
 *  1. 普通选择器被加上画布根前缀；
 *  2. `html` / `body` / `:root` 映射成画布根本身（否则 CSS 变量全丢）；
 *  3. `*` 同时命中根与后代（Bootstrap 的 box-sizing 重置）；
 *  4. `@media` / `@supports` 递归进去照样加前缀；
 *  5. `@font-face` / `@keyframes` 原样保留（块里没有选择器）；
 *  6. 相对 `url()` 解析成绝对地址（字体、背景图不 404）；
 *  7. 选择器分组（逗号）逐个加前缀，不会把第二、三个漏掉；
 *  8. 字符串 / 括号里的逗号与花括号不会把切分算错；
 *  9. 产物里样式表在 `<head>`、在内置 `<style>` 之后、在脚本之前，且顺序与配置一致；
 * 10. 停用的、地址为空的样式表不输出；地址里的引号被转义。
 *
 * 用法：node scripts/lowcode-verify-external-style.mjs
 */
import path from 'node:path'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: {
    '@shared': path.resolve(import.meta.dirname, '../shared'),
    '@': path.resolve(import.meta.dirname, '../src'),
  },
})
const { scopeCssTo } = await jiti.import('../src/utils/lowcode-external-css.ts')
const { buildPreviewHtml } = await jiti.import('../src/components/lowcode/preview-renderer.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')
const { createEmptyPage, createBlockInstance } = await jiti.import('../shared/lowcode/utils.ts')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

const ROOT = '.lc-canvas'

/* ---------------- A. 作用域改写 ---------------- */

const plain = scopeCssTo('.card{padding:8px} #id{margin:0}', ROOT)
check(
  '普通选择器加上根前缀',
  plain.includes(`${ROOT} .card{padding:8px}`) && plain.includes(`${ROOT} #id{margin:0}`),
  plain,
)

const rootish = scopeCssTo('html{font-size:16px} body{margin:0} :root{--x:1px}', ROOT)
check(
  'html / body / :root 映射成画布根',
  rootish.includes(`${ROOT}{font-size:16px}`) &&
    rootish.includes(`${ROOT}{margin:0}`) &&
    rootish.includes(`${ROOT}{--x:1px}`),
  rootish,
)

const star = scopeCssTo('*{box-sizing:border-box}', ROOT)
check('* 同时命中根与后代', star.includes(`${ROOT}, ${ROOT} *{box-sizing:border-box}`), star)

const composite = scopeCssTo('body .container{padding:0}', ROOT)
check(
  '以 body 开头的复合选择器不重复加前缀',
  composite.includes(`${ROOT} .container{padding:0}`) && !composite.includes(`${ROOT} body`),
  composite,
)

const media = scopeCssTo('@media (max-width:600px){.col{width:100%}}', ROOT)
check(
  '@media 里的选择器同样加前缀',
  media.includes('@media (max-width:600px)') && media.includes(`${ROOT} .col{width:100%}`),
  media,
)

const supports = scopeCssTo('@supports (display:grid){.g{display:grid}}', ROOT)
check('@supports 递归加前缀', supports.includes(`${ROOT} .g{display:grid}`), supports)

const fontFace = scopeCssTo('@font-face{font-family:X;src:url(f.woff2)}', ROOT)
check(
  '@font-face 原样保留、不加前缀',
  fontFace.includes('@font-face') && fontFace.includes('font-family:X') && !fontFace.includes(`${ROOT} `),
  fontFace,
)

const keyframes = scopeCssTo('@keyframes spin{from{opacity:0}to{opacity:1}}', ROOT)
check(
  '@keyframes 原样保留（里面的 from/to 不能加前缀）',
  keyframes.includes('@keyframes spin{from{opacity:0}to{opacity:1}}') && !keyframes.includes(`${ROOT} from`),
  keyframes,
)

const relUrl = scopeCssTo(
  '@font-face{font-family:X;src:url(../webfonts/x.woff2)}',
  ROOT,
  'https://cdn.example.com/css/all.min.css',
)
check(
  '相对 url() 解析成绝对地址',
  relUrl.includes('url("https://cdn.example.com/webfonts/x.woff2")'),
  relUrl,
)

const absUrl = scopeCssTo(
  '.a{background:url(https://x.test/bg.png)} .b{background:url(data:image/png;base64,AAA)}',
  ROOT,
  'https://cdn.example.com/css/all.min.css',
)
check(
  '已经是绝对的 url() 保持不变',
  absUrl.includes('url(https://x.test/bg.png)') && absUrl.includes('url(data:image/png;base64,AAA)'),
  absUrl,
)

const grouped = scopeCssTo('h1, h2 , .title{font-weight:700}', ROOT)
check(
  '选择器分组逐个加前缀',
  grouped.includes(`${ROOT} h1, ${ROOT} h2, ${ROOT} .title{font-weight:700}`),
  grouped,
)

/** 属性值里的逗号 / 花括号在字符串里，不该影响切分 */
const tricky = scopeCssTo('.a{content:"}{,";font-family:"A, B"}', ROOT)
check(
  '字符串里的花括号与逗号不影响解析',
  tricky === `${ROOT} .a{content:"}{,";font-family:"A, B"}`,
  tricky,
)

const withComment = scopeCssTo('/* .ghost{padding:99px} */ .real{padding:1px}', ROOT)
check('注释被剔除（不会把注掉的选择器当成规则）', !withComment.includes('ghost'), withComment)

const importRule = scopeCssTo('@import url(./base.css); .a{color:red}', ROOT, 'https://cdn.example.com/css/x.css')
check(
  '@import 提到最前、并绝对化（否则字体图标全丢）',
  importRule.startsWith('@import') && importRule.includes('https://cdn.example.com/css/base.css'),
  importRule.split('\n')[0],
)

const empty = scopeCssTo('   ', ROOT)
check('空样式表返回空串（调用方据此报「内容为空」）', empty === '', JSON.stringify(empty))

/* ---------------- B. 产物 <head> ---------------- */

const page = createEmptyPage('CSS 外链产物测试')
page.blocks = [createBlockInstance(BUILTIN_PROTOCOLS.find((item) => item.id === 'builtin.heading'))]
page.externalStyles = [
  { id: 'c1', name: 'bootstrap', href: 'https://cdn.test/bootstrap.css' },
  { id: 'c2', name: 'theme', href: 'https://cdn.test/theme.css' },
  { id: 'c3', name: '停用', href: 'https://cdn.test/off.css', enabled: false },
  { id: 'c4', name: '空地址', href: '   ' },
]
page.externalScripts = [{ id: 's1', name: 'jq', src: 'https://cdn.test/jq.js' }]

const html = buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values: {} })
const head = html.slice(0, html.indexOf('</head>'))
const links = head.match(/<link rel="stylesheet" href="[^"]+"/g) ?? []

check('启用的样式表都进了 <head>', links.length === 2, JSON.stringify(links))
check(
  '顺序与面板一致（bootstrap → theme）',
  links[0]?.includes('bootstrap.css') && links[1]?.includes('theme.css'),
  JSON.stringify(links),
)
check('停用的样式表不输出', !html.includes('off.css'))
check('空地址不输出', !head.includes('href="   "') && !head.includes('href=""'))
check(
  '样式表排在内置 <style> 之后（能覆盖内置观感）',
  html.indexOf('</style>') > -1 && html.indexOf('bootstrap.css') > html.lastIndexOf('</style>'),
  `styleEnd@${html.lastIndexOf('</style>')} link@${html.indexOf('bootstrap.css')}`,
)
check(
  '样式表排在脚本之前',
  html.indexOf('bootstrap.css') < html.indexOf('jq.js'),
  `link@${html.indexOf('bootstrap.css')} script@${html.indexOf('jq.js')}`,
)
check(
  '产物里的样式表是原始 <link>（不加作用域前缀）',
  head.includes('<link rel="stylesheet" href="https://cdn.test/bootstrap.css">'),
)

const nasty = createEmptyPage('转义测试')
nasty.blocks = page.blocks
nasty.externalStyles = [{ id: 'x', href: 'https://cdn.test/a.css"><img src=x onerror=alert(1)>' }]
const nastyHtml = buildPreviewHtml({ page: nasty, protocols: BUILTIN_PROTOCOLS, values: {} })
check(
  '地址里的引号被转义（不会注入标签）',
  !nastyHtml.includes('<img src=x') && nastyHtml.includes('&quot;&gt;&lt;img'),
)

const noStylePage = createEmptyPage('没有外链')
noStylePage.blocks = page.blocks
const noStyleHtml = buildPreviewHtml({ page: noStylePage, protocols: BUILTIN_PROTOCOLS, values: {} })
check(
  '没有配样式表时不输出多余 link',
  !noStyleHtml.includes('rel="stylesheet" href='),
)

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

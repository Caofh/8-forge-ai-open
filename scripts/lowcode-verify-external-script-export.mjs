/**
 * 验证「页面 script 外链」在**产物 / 预览**里生效。
 *
 * 这是这个功能最容易「看着对、其实没生效」的一环：
 * 面板上配了地址、卡片上显示「已加载」，但产物里如果没有对应的 `<script src>`，
 * 导出的 HTML 打开就是 `$ is not defined` —— 而编辑器里一切正常。
 *
 * 检查点：
 *  1. 启用的外链输出到 `<head>`，且顺序与面板一致；
 *  2. 停用的、地址为空的不输出（面板上它们不加载，产物里也不该出现）；
 *  3. `type: 'module'` 输出为 `<script type="module">`；
 *  4. 外链真的比页面初始化代码先执行 —— 初始化代码里能直接用 `$` 取到值；
 *  5. 地址里的引号 / `>` 被转义（否则一条地址能把整个 head 顶破）。
 *
 * 用法：node scripts/lowcode-verify-external-script-export.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: { '@shared': path.resolve(import.meta.dirname, '../shared'), '@': path.resolve(import.meta.dirname, '../src') },
})
const { buildPreviewHtml } = await jiti.import('../src/components/lowcode/preview-renderer.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')
const { createEmptyPage, createBlockInstance } = await jiti.import('../shared/lowcode/utils.ts')

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('找不到 chrome-headless-shell')
  process.exit(2)
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/** 本地假 CDN：不依赖外网，且能记录「谁先谁后」 */
const PORT = 8951
const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/javascript')
  if (req.url?.startsWith('/jq.js')) {
    res.end('window.__ORDER__ = ["jq"]; window.$ = function () { return { text: function () { return "from-jq" } } }; window.jQuery = window.$;')
    return
  }
  if (req.url?.startsWith('/plugin.js')) {
    res.end('window.__ORDER__.push("plugin");')
    return
  }
  if (req.url?.startsWith('/esm.mjs')) {
    res.end('window.__ORDER__.push("esm");')
    return
  }
  res.statusCode = 404
  res.end('// not found')
})
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${PORT}`

/* ---------- 1. 产物 HTML 的形状（不需要浏览器） ---------- */
const page = createEmptyPage('外链产物测试')
page.blocks = [createBlockInstance(BUILTIN_PROTOCOLS.find((item) => item.id === 'builtin.heading'))]
page.initCode = "ctx.set('order', window.__ORDER__.join('>')); ctx.set('text', $().text())"
page.externalScripts = [
  { id: 's1', name: 'jq', src: `${base}/jq.js` },
  { id: 's2', name: 'plugin', src: `${base}/plugin.js` },
  { id: 's3', name: '停用', src: `${base}/off.js`, enabled: false },
  { id: 's4', name: '空地址', src: '   ' },
  { id: 's5', name: 'esm', src: `${base}/esm.mjs`, type: 'module' },
]
const html = buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values: {} })
const head = html.slice(0, html.indexOf('</head>'))
const headScripts = (head.match(/<script src="[^"]+"/g) ?? [])

check('启用的外链都进了 <head>', headScripts.length === 3, JSON.stringify(headScripts))
check(
  '顺序与面板一致（jq → plugin → esm）',
  headScripts[0]?.includes('/jq.js') &&
    headScripts[1]?.includes('/plugin.js') &&
    headScripts[2]?.includes('/esm.mjs'),
  JSON.stringify(headScripts),
)
check('停用的不输出', !html.includes('/off.js'))
check('空地址不输出', !html.includes('src="   "') && !html.includes('src=""'))
check('module 类型带上 type="module"', head.includes(`src="${base}/esm.mjs" type="module"`))
check('普通脚本不带 defer / async（顺序即真相）', !head.includes('defer') && !head.includes('async'))
check(
  '外链在 <head> 里，先于运行时脚本',
  html.indexOf('/jq.js') < html.indexOf('window.__LC_PAGE__'),
  `jq@${html.indexOf('/jq.js')} runtime@${html.indexOf('window.__LC_PAGE__')}`,
)

/* 地址里带引号 / 尖括号时必须被转义，否则一条地址就能把整个 head 顶破 */
const nasty = createEmptyPage('转义测试')
nasty.blocks = page.blocks
nasty.externalScripts = [{ id: 'x', src: `${base}/a.js"><img src=x onerror=alert(1)>` }]
const nastyHtml = buildPreviewHtml({ page: nasty, protocols: BUILTIN_PROTOCOLS, values: {} })
check(
  '地址里的引号被转义（不会注入标签）',
  !nastyHtml.includes('<img src=x') && nastyHtml.includes('&quot;&gt;&lt;img'),
)

/* ---------- 2. 浏览器里真的执行了（顺序 + 初始化代码能用 $） ---------- */

/**
 * 单独再产一份「只用 classic 脚本」的产物用于运行时断言。
 *
 * 上面那份带了一条 `type="module"`，而 `file://` 下浏览器会按 CORS 拦掉 module 脚本
 * —— 那是浏览器的既定行为（面板上已经就此给了提示），不该混进「执行顺序」这条断言里，
 * 否则测试会因为一个与功能无关的规范限制变红。
 */
const runtimePage = createEmptyPage('外链产物测试')
runtimePage.blocks = page.blocks
runtimePage.initCode = page.initCode
runtimePage.externalScripts = page.externalScripts.filter((item) => item.type !== 'module')
const file = '/tmp/lc-ext-export.html'
writeFileSync(file, buildPreviewHtml({ page: runtimePage, protocols: BUILTIN_PROTOCOLS, values: {} }), 'utf-8')

const DEBUG_PORT = 9511
const chrome = spawn(
  CHROME,
  ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-sandbox', '--disable-gpu', 'about:blank'],
  { stdio: 'ignore' },
)
let wsUrl = null
for (let i = 0; i < 60; i += 1) {
  await sleep(200)
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)
    wsUrl = (await res.json()).find((item) => item.type === 'page')?.webSocketDebuggerUrl
    if (wsUrl) break
  } catch {
    /* 还没起来 */
  }
}
const ws = new WebSocket(wsUrl)
await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }))
let seq = 0
const pending = new Map()
const errors = []
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data.toString())
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text)
  }
})
const send = (method, params = {}, sessionId) => {
  seq += 1
  const id = seq
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  return new Promise((resolve) => pending.set(id, resolve))
}
const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Page.enable', {}, sessionId)
await send('Runtime.enable', {}, sessionId)
await send('Page.navigate', { url: `file://${file}` }, sessionId)
await sleep(1800)

const evaluated = await send(
  'Runtime.evaluate',
  {
    expression: 'JSON.stringify({ base: window.__LC_BASE__, order: window.__ORDER__ })',
    returnByValue: true,
  },
  sessionId,
)
const parsed = JSON.parse(evaluated.result?.result?.value ?? '{}')
check('产物里外链按配置顺序执行', JSON.stringify(parsed.order) === JSON.stringify(['jq', 'plugin']), JSON.stringify(parsed.order))
check('页面初始化代码能直接用到外链的全局', parsed.base?.text === 'from-jq', JSON.stringify(parsed.base))
check('初始化代码能读到外链的副作用（顺序串）', parsed.base?.order === 'jq>plugin', JSON.stringify(parsed.base))
check('产物里没有未捕获异常', errors.length === 0, errors.slice(0, 2).join(' | '))

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
chrome.kill()
server.close()
process.exit(failed.length ? 1 : 0)

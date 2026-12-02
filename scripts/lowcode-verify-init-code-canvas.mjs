/**
 * 验证「初始化代码」写进基座的值，真的在**编辑器画布**上生效。
 *
 * 这是功能的核心承诺：初始化代码是「整页最先执行的 JS」，它写进基座的 key，
 * 后面所有环节都要能读到 —— 绑定到基座的模块、数据源参数、初始化动作。
 * 只验证产物（lowcode-verify-init-code.mjs）不够：画布走的是另一套渲染
 * （Vue + useLowCodePage），两边不一致的话用户会看到「编辑器里好好的、
 * 预览出来是空的」这种最难查的问题。
 *
 * 检查点：
 *  1. 初始化代码里 ctx.set 的 key 进入「可用基座字段」；
 *  2. 标题模块绑定到该 key 后，画布上显示代码写入的值；
 *  3. 代码报错时不影响画布其余部分（页面不白屏）。
 *
 * 用法：node scripts/lowcode-verify-init-code-canvas.mjs [http://localhost:5199/]
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * 会话内的探针接口。
 *
 * 「初始化代码里 ctx.fetch 能取到数」这条必须打一次真实 HTTP：
 * 编辑器里走的是 `fetchInBrowser`（会规范化 URL、按 request 拼 query），
 * 换成 `data:` URL 会被当成非法地址直接失败 —— 那验的就不是这条链路了。
 */
const PROBE_PORT = 8919
const probeServer = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PROBE_PORT}`)
  res.setHeader('content-type', 'application/json')
  res.setHeader('access-control-allow-origin', '*')
  res.end(
    JSON.stringify({
      data: [{ type_name: `EDITOR-FETCH-OK:${url.searchParams.get('q') || ''}` }],
    }),
  )
})
await new Promise((r) => probeServer.listen(PROBE_PORT, '127.0.0.1', r))

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('找不到 chrome-headless-shell')
  process.exit(2)
}

const PAGE_URL = process.argv[2] || 'http://localhost:5199/'
const DEBUG_PORT = 9463
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    'about:blank',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
)

let wsUrl = null
for (let i = 0; i < 60; i += 1) {
  await sleep(200)
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)
    const list = await res.json()
    const target = list.find((item) => item.type === 'page')
    if (target?.webSocketDebuggerUrl) {
      wsUrl = target.webSocketDebuggerUrl
      break
    }
  } catch {
    /* 还没起来 */
  }
}
if (!wsUrl) {
  console.error('连不上 headless chrome')
  chrome.kill()
  process.exit(2)
}

const ws = new WebSocket(wsUrl)
await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }))

let seq = 0
const pending = new Map()
const pageErrors = []
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data.toString())
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    pageErrors.push(msg.params.exceptionDetails.text)
  }

})

function send(method, params = {}) {
  seq += 1
  const id = seq
  ws.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve) => pending.set(id, resolve))
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  if (result.result?.exceptionDetails) {
    throw new Error(result.result.exceptionDetails.exception?.description || 'eval failed')
  }
  return result.result?.result?.value
}

await send('Page.enable')
await send('Runtime.enable')
await send('Page.navigate', { url: PAGE_URL })
await sleep(3500)

/* 进入 AI 低代码 → 生成示例页 */
await evaluate(`
  (() => {
    const nav = [...document.querySelectorAll('button, a, div')].find(
      (el) => el.textContent?.trim() === 'AI低代码',
    )
    nav?.click()
    return !!nav
  })()
`)
await sleep(1400)
await evaluate(`document.querySelector('.lc-canvas-sample-btn')?.click(); true`)
await sleep(1600)

/* 切到「页面设置」，后面用「JSON」页签写入页面（含初始化代码） */
await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) =>
      b.textContent?.includes('页面设置'),
    )
    scope?.click()
    return !!scope
  })()
`)
await sleep(700)

/* 2. 通过「JSON」页签一次把三件事写进去：初始化代码 + 基座绑定 + 模块。
 *
 * 为什么走 JSON 页签而不是点面板：
 *  - 初始化代码的编辑器是 Monaco，CDP 逐字符输入时它的自动补全会让断言抖动
 *    （功能本身没问题，是测试通道不稳）；
 *  - 「JSON 页签 → 应用」本身就是产品里的常规路径，它直接验证
 *    「initCode 作为页面字段被读进来」这一环。
 * 写进去的内容：标题模块的 text 绑定到页面基座里的 canvasTitle，
 * 而 canvasTitle 只由初始化代码写入 —— 画布上能显示它，就说明
 * 「代码先跑 → 基座有值 → 模块绑到它」整条链路是通的。
 */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
await sleep(700)

const jsonApplied = await evaluate(`
  (() => {
    const area = document.querySelector('.lc-inspector-body .lc-json-editor')
    if (!area) return 'no-json-editor'
    const page = JSON.parse(area.value)
    page.initCode = "ctx.set('canvasTitle', 'INIT-CODE-WORKS')"
    page.baseData = {}
    page.initActions = []
    /* 只留一个标题模块，text 直接读基座（sourceId 省略 = 读页面基座） */
    page.blocks = page.blocks.filter((b) => b.protocolId === 'builtin.heading').slice(0, 1)
    page.blocks[0].props.text = { kind: 'binding', path: 'canvasTitle' }
    area.value = JSON.stringify(page, null, 2)
    area.dispatchEvent(new Event('input', { bubbles: true }))
    const apply = [...document.querySelectorAll('.lc-inspector-body button')].find(
      (b) => b.textContent?.trim() === '应用',
    )
    if (!apply) return 'no-apply-btn'
    apply.click()
    return 'ok'
  })()
`)
check('通过 JSON 页签写入初始化代码并应用', jsonApplied === 'ok', String(jsonApplied))
await sleep(1600)

const headingText = await evaluate(`
  (() => {
    const block = document.querySelector('.lc-canvas .lc-block')
    const heading = block?.querySelector('h1, h2, h3')
    return heading ? heading.textContent.trim() : '(未找到标题)'
  })()
`)
check('画布标题显示初始化代码写入的值', headingText.includes('INIT-CODE-WORKS'), headingText)

/* ------------------------------------------------------------------
 * 2. 编辑器侧的 ctx.fetch
 *
 * 与产物那份（lowcode-verify-init-fetch.mjs）分开测：画布走的是
 * useLowCodePage，产物走 dynamic-runtime，两边各有一份 ctx 实现。
 * 只测产物的话，「编辑器里点了没反应、导出后有反应」这种偏差查不出来。
 *
 * 做法：初始化代码里 fetch 一次接口，把结果里的标题写进基座；
 * 模块的 text 绑定到那个基座 key。画布上出现接口返回值 = 整条链通了。
 * ------------------------------------------------------------------ */
const fetchApplied = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
void fetchApplied
await sleep(700)

const fetchWritten = await evaluate(`
  (() => {
    const area = document.querySelector('.lc-inspector-body .lc-json-editor')
    if (!area) return 'no-json-editor'
    const page = JSON.parse(area.value)
    page.initCode = [
      "ctx.fetch('probe', { query: [{ key: 'q', value: 'EDITOR-FETCH' }] })",
      '  .then(function (rows) {',
      "    ctx.set('probeTitle', (rows && rows[0] && rows[0].type_name) || 'EMPTY')",
      "  }).catch(function (e) { ctx.error('[editor-fetch] 失败', e) })",
    ].join('\\n')
    page.dataSources = [
      {
        id: 'probe',
        name: 'probe',
        kind: 'http',
        method: 'GET',
        /* 真实本地接口：编辑器里走 fetchInBrowser（会规范化 URL、拼 query） */
        url: 'http://127.0.0.1:${PROBE_PORT}/probe',
        headers: {},
        query: [],
        path: 'data',
        refreshInterval: 0,
      },
    ]
    page.initActions = []
    page.blocks = page.blocks.filter((b) => b.protocolId === 'builtin.heading').slice(0, 1)
    page.blocks[0].props.text = { kind: 'binding', path: 'probeTitle' }
    area.value = JSON.stringify(page, null, 2)
    area.dispatchEvent(new Event('input', { bubbles: true }))
    const apply = [...document.querySelectorAll('.lc-inspector-body button')].find(
      (b) => b.textContent?.trim() === '应用',
    )
    if (!apply) return 'no-apply-btn'
    apply.click()
    return 'ok'
  })()
`)
check('写入带 ctx.fetch 的初始化代码', fetchWritten === 'ok', String(fetchWritten))
await sleep(2600)

const probeText = await evaluate(`
  (() => {
    const block = document.querySelector('.lc-canvas .lc-block')
    const heading = block?.querySelector('h1, h2, h3')
    return heading ? heading.textContent.trim() : '(未找到标题)'
  })()
`)
check(
  '编辑器里初始化代码的 ctx.fetch 真的取到数并驱动画布',
  probeText.includes('EDITOR-FETCH-OK'),
  probeText,
)

/* ------------------------------------------------------------------
 * 3. 模块初始化代码里的 ctx.fetch：{{@变量}} 必须真的按本模块取值
 *
 * 与上一条的差别只有 `{{@name}}` 这一处（它是模块代码独有的能力），
 * 但正是最容易「静默取空」的地方：参数里带了空值也一样发请求，
 * 服务端返回默认数据，界面上看起来一切正常。
 * ------------------------------------------------------------------ */
const blockFetchWritten = await evaluate(`
  (() => {
    const area = document.querySelector('.lc-inspector-body .lc-json-editor')
    if (!area) return 'no-json-editor'
    const page = JSON.parse(area.value)
    page.initCode = ''
    page.blocks[0].initCode = [
      "ctx.var('cityForFetch', 'EDITOR-VAR')",
      "ctx.fetch('probe', { query: [{ key: 'q', value: '{{@cityForFetch}}' }] })",
      '  .then(function (rows) {',
      "    ctx.setProp('text', (rows && rows[0] && rows[0].type_name) || 'EMPTY')",
      "  }).catch(function (e) { ctx.error('[editor-fetch-var] 失败', e) })",
    ].join('\\n')
    area.value = JSON.stringify(page, null, 2)
    area.dispatchEvent(new Event('input', { bubbles: true }))
    const apply = [...document.querySelectorAll('.lc-inspector-body button')].find(
      (b) => b.textContent?.trim() === '应用',
    )
    if (!apply) return 'no-apply-btn'
    apply.click()
    return 'ok'
  })()
`)
check('写入带 {{@变量}} 的模块初始化代码', blockFetchWritten === 'ok', String(blockFetchWritten))
await sleep(2600)

const blockVarText = await evaluate(`
  (() => {
    const block = document.querySelector('.lc-canvas .lc-block')
    const heading = block?.querySelector('h1, h2, h3')
    return heading ? heading.textContent.trim() : '(未找到标题)'
  })()
`)
check(
  '模块初始化代码里 ctx.fetch 能用 {{@变量}} 取参数（不是空串）',
  blockVarText.includes('EDITOR-VAR'),
  blockVarText,
)

/* 2. 代码写崩后画布不白屏（再走一次 JSON 页签，避免依赖 Monaco 的输入通道） */
const broke = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
void broke
await sleep(700)
const brokeApplied = await evaluate(`
  (() => {
    const area = document.querySelector('.lc-inspector-body .lc-json-editor')
    if (!area) return 'no-json-editor'
    const page = JSON.parse(area.value)
    page.initCode = "throw new Error('canvas-boom')"
    area.value = JSON.stringify(page, null, 2)
    area.dispatchEvent(new Event('input', { bubbles: true }))
    const apply = [...document.querySelectorAll('.lc-inspector-body button')].find(
      (b) => b.textContent?.trim() === '应用',
    )
    apply?.click()
    return apply ? 'ok' : 'no-apply-btn'
  })()
`)
check('写入会抛错的初始化代码', brokeApplied === 'ok', String(brokeApplied))
await sleep(1600)
const stillThere = await evaluate(`
  document.querySelectorAll('.lc-canvas .lc-block').length
`)
check('代码抛错后画布其余模块仍在', Number(stillThere) > 0, `${stillThere} 个模块`)

check('无页面异常', pageErrors.length === 0, pageErrors.join(' | '))

const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)
ws.close()
chrome.kill()
probeServer.close()
process.exit(pass === results.length ? 0 : 1)

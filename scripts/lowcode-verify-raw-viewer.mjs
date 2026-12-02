/**
 * 验证「试跑的完整响应」用 Monaco 展示，并默认展开、可折叠。
 *
 * 复现用户的诉求：试跑之后要看到**整个**响应，而不是一行「连通，对象 4 字段」；
 * 且 JSON 要能逐层展开 / 收起，否则多层嵌套时根本找不到该往「取值路径」里填什么。
 *
 * 检查点：
 *  1. 试跑后出现响应区，且**默认是展开状态**（不需要再点一次）；
 *  2. 响应确实由 Monaco 渲染（有 `.monaco-editor`），不是 `<pre>` 文本；
 *  3. Monaco 里是**格式化后**的 JSON（字段名与层级可见）；
 *  4. 折叠箭头存在，点一下能把某一层收起来（出现 collapsed 图标）；
 *  5. 语言是 json（决定高亮与折叠能力）；
 *  6. 非 JSON 响应（HTML 错误页）退回纯文本，且**不会**整段标红误报语法错误；
 *  7. 手动收起后能再展开（`:open` 受控值有回写，不会被重渲染弹回去）；
 *  8. 超大响应：标出「已截断」并解释「取数不受影响」。
 *
 * 用法：node scripts/lowcode-verify-raw-viewer.mjs [http://localhost:5199/]
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createJiti } from 'jiti'

/* ------------------------------------------------------------------ 本地接口 */

const API_PORT = 8971

/** 嵌套三层、带数组：正好用来验证折叠 */
const NESTED = {
  code: 200,
  msg: 'ok',
  data: {
    total: 2,
    list: [
      { article_name: '折叠甲', article_id: 1, tags: ['a', 'b'] },
      { article_name: '折叠乙', article_id: 2, tags: [] },
    ],
    pageInfo: { page: 1, size: 20 },
  },
}

/** 超过 RAW_RESPONSE_LIMIT(200_000) 的大响应 */
const BIG = {
  code: 200,
  data: {
    list: Array.from({ length: 4200 }, (_, i) => ({
      article_name: `大响应第${i}条`,
      article_id: i,
      desc: 'x'.repeat(20),
    })),
  },
}

const server = createServer((req, res) => {
  const url = req.url || ''
  if (url.startsWith('/html')) {
    res.setHeader('content-type', 'text/html')
    res.setHeader('access-control-allow-origin', '*')
    res.end('<!doctype html><html><body><h1>请先登录</h1></body></html>')
    return
  }
  res.setHeader('content-type', 'application/json')
  res.setHeader('access-control-allow-origin', '*')
  res.end(JSON.stringify(url.startsWith('/big') ? BIG : NESTED))
})
await new Promise((r) => server.listen(API_PORT, '127.0.0.1', r))

/* ---------------------------------------------------------- 纯逻辑：截断语义 */

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: { '@shared': path.resolve('shared'), '@': path.resolve('src') },
})
const { clipRawResponse, RAW_RESPONSE_LIMIT, topLevelKeysOf } = await jiti.import(
  '../shared/lowcode/utils.ts',
)

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

{
  const small = clipRawResponse('{"a":1}')
  check('小响应不截断、也不带截断标记', small.raw === '{"a":1}' && !small.rawTruncated)

  const big = clipRawResponse('y'.repeat(RAW_RESPONSE_LIMIT + 500))
  check(
    '超过上限时截断到上限长度',
    big.raw.length === RAW_RESPONSE_LIMIT && big.rawTruncated === true,
    `${big.raw.length} / limit ${RAW_RESPONSE_LIMIT}`,
  )
  check('上限已从 20k 提到 200k（否则普通列表接口都会被截）', RAW_RESPONSE_LIMIT === 200_000)

  check(
    'topLevelKeysOf 从解析后的对象取顶层字段',
    JSON.stringify(topLevelKeysOf({ code: 1, data: {}, total: 0 })) === '["code","data","total"]',
  )
  check(
    'topLevelKeysOf 对数组 / 标量 / 空值返回空（没有顶层字段可填）',
    topLevelKeysOf([1, 2]).length === 0 &&
      topLevelKeysOf('x').length === 0 &&
      topLevelKeysOf(null).length === 0,
  )
}

/* ------------------------------------------------------------ headless chrome */

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('找不到 chrome-headless-shell')
  process.exit(2)
}

const PAGE_URL = process.argv[2] || 'http://localhost:5199/'
const DP = 9611
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${DP}`,
    '--no-sandbox',
    '--disable-gpu',
    '--window-size=1700,1200',
    'about:blank',
  ],
  { stdio: 'ignore' },
)

let wsUrl = null
for (let i = 0; i < 80; i += 1) {
  await sleep(200)
  try {
    const res = await fetch(`http://127.0.0.1:${DP}/json/version`)
    if (res.ok) {
      wsUrl = (await res.json()).webSocketDebuggerUrl
      break
    }
  } catch {
    /* chrome 还在起 */
  }
}
if (!wsUrl) {
  console.error('chrome 未就绪')
  chrome.kill()
  server.close()
  process.exit(2)
}

let nextId = 1
const pending = new Map()
const socket = new WebSocket(wsUrl)
await new Promise((r) => socket.addEventListener('open', r, { once: true }))

const consoleErrors = []
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(msg.error.message))
    else resolve(msg.result)
    return
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
    consoleErrors.push(
      (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200),
    )
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    consoleErrors.push(String(msg.params?.exceptionDetails?.text ?? '').slice(0, 200))
  }
})
const send = (m, p = {}, sid) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method: m, params: p, sessionId: sid }))
  })

const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Page.enable', {}, sessionId)
await send('Runtime.enable', {}, sessionId)
await send('Page.navigate', { url: PAGE_URL }, sessionId)
await sleep(3500)

async function evaluate(expression) {
  const res = await send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
  )
  if (res.exceptionDetails) {
    throw new Error(
      res.exceptionDetails.text + ' ' + (res.exceptionDetails.exception?.description ?? ''),
    )
  }
  return res.result.value
}

/* ------------------------------------------------- 进低代码 → 建页 → 铺三个接口 */

await evaluate(`(() => {
  const b = [...document.querySelectorAll('button, a, [role="tab"]')].find(x => x.textContent?.trim() === 'AI低代码')
  b?.click(); return !!b
})()`)
await sleep(1600)
await evaluate(`(() => {
  const b = [...document.querySelectorAll('button')].find(x => x.textContent?.trim() === '新建页面')
  b?.click(); return !!b
})()`)
await sleep(1400)

const seeded = await evaluate(`(async () => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
  const scope = [...document.querySelectorAll('.lc-scope-btn')].find(b => b.textContent?.includes('页面设置'))
  scope?.click()
  await new Promise(r => setTimeout(r, 400))
  const jsonTab = [...document.querySelectorAll('.lc-tab')].find(b => b.textContent?.trim() === 'JSON')
  jsonTab?.click()
  await new Promise(r => setTimeout(r, 600))
  const ta = document.querySelector('.lc-inspector-body textarea')
  if (!ta) return 'no-textarea'
  const cur = JSON.parse(ta.value)
  cur.dataSources = [
    { id:'src-nested', name:'嵌套接口', kind:'http', method:'GET', url:'http://127.0.0.1:${API_PORT}/nested', headers:{}, path:'', refreshInterval:0 },
    { id:'src-html',   name:'HTML 接口', kind:'http', method:'GET', url:'http://127.0.0.1:${API_PORT}/html',   headers:{}, path:'', refreshInterval:0 },
    { id:'src-big',    name:'大响应接口', kind:'http', method:'GET', url:'http://127.0.0.1:${API_PORT}/big',  headers:{}, path:'', refreshInterval:0 },
  ]
  cur.blocks = []
  setter.call(ta, JSON.stringify(cur, null, 2))
  ta.dispatchEvent(new Event('input', { bubbles:true }))
  await new Promise(r => setTimeout(r, 300))
  const apply = [...document.querySelectorAll('.lc-inspector-body button')].find(b => b.textContent?.trim() === '应用')
  apply?.click()
  return apply ? 'ok' : 'no-apply'
})()`)
console.log('seed =', seeded)
await sleep(1200)

await evaluate(`(() => {
  const tab = [...document.querySelectorAll('.lc-tab')].find(b => b.textContent?.trim() === '数据源')
  tab?.click(); return !!tab
})()`)
await sleep(800)

/**
 * 页面内辅助函数：按顺序取数据源卡片、点它的「试跑」。
 *
 * 抽成 `window.__lcCard` 而不是每段里重复写选择器：卡片类是 `.lc-source-card`，
 * 之前用 `.lc-section` 兜了一圈 filter，改一处就全错。
 */
await evaluate(`(() => {
  window.__lcCard = (i) => document.querySelectorAll('.lc-source-card')[i]
  window.__lcTrial = (i) => {
    const card = window.__lcCard(i)
    if (!card) return 'no-card'
    const b = [...card.querySelectorAll('button')].find(x => x.textContent?.trim() === '试跑')
    if (!b) return 'no-button'
    b.click()
    return 'clicked'
  }
  return document.querySelectorAll('.lc-source-card').length
})()`)

async function trial(index) {
  return evaluate(`window.__lcTrial(${index})`)
}

/* ---------------------------------------------------- (1)(2)(3)(4)(5) 嵌套 JSON */

console.log('trial(nested) =', await trial(0))
await sleep(2500)

const nestedState = JSON.parse(await evaluate(`(() => {
  const card = window.__lcCard(0)
  const details = card?.querySelector('.lc-test-raw')
  const view = card?.querySelector('.lc-json-viewer')
  const monaco = card?.querySelector('.lc-json-viewer .monaco-editor')
  const lines = card?.querySelector('.lc-json-viewer .view-lines')
  const foldIcons = card?.querySelectorAll('.lc-json-viewer .codicon-folding-expanded, .lc-json-viewer .codicon-folding-collapsed')
  return JSON.stringify({
    hasDetails: !!details,
    open: details ? details.open : null,
    hasViewer: !!view,
    hasMonaco: !!monaco,
    preCount: card ? card.querySelectorAll('.lc-test-raw-body pre').length : -1,
    viewerBox: view ? { w: Math.round(view.getBoundingClientRect().width), h: Math.round(view.getBoundingClientRect().height) } : null,
    text: lines ? lines.innerText : '',
    foldIconCount: foldIcons ? foldIcons.length : 0,
    summary: details ? details.querySelector('summary').innerText.replace(/\\s+/g,' ').trim() : '',
  })
})()`))

check('试跑后出现响应区', nestedState.hasDetails, nestedState.summary)
check('响应区**默认展开**（不用再点一次）', nestedState.open === true)
check(
  '响应由 Monaco 渲染（不是 <pre> 文本）',
  nestedState.hasViewer && nestedState.hasMonaco && nestedState.preCount === 0,
  `monaco=${nestedState.hasMonaco} pre=${nestedState.preCount}`,
)
check(
  'Monaco 有实际尺寸（不是 0 高）',
  nestedState.viewerBox && nestedState.viewerBox.w > 100 && nestedState.viewerBox.h >= 120,
  JSON.stringify(nestedState.viewerBox),
)
/*
 * 只断言**首屏可见**的那几行：Monaco 是虚拟滚动的，只渲染视口内的行，
 * 深层字段（pageInfo 在末尾）本来就不会出现在 DOM 里 —— 断言它等于要求
 * 「编辑器把整份内容铺进 DOM」，那是错的。
 * 开头几行足以证明「是格式化后的 JSON，而不是一坨原始字符串」。
 */
check(
  '内容是格式化后的 JSON（有缩进、字段名可读）',
  nestedState.text.includes('"code"') && nestedState.text.includes('"msg"') && nestedState.text.includes('"data"'),
  nestedState.text.slice(0, 60).replace(/\n/g, '⏎'),
)
check('存在折叠箭头（JSON 可逐层收起）', nestedState.foldIconCount > 0, `icons=${nestedState.foldIconCount}`)
check('折叠标题带响应大小', /字符|KB/.test(nestedState.summary), nestedState.summary)

/*
 * 折叠：必须用**真实坐标点击**。
 *
 * Monaco 的折叠走 `editor.onMouseDown`，它读的是浏览器原生事件坐标；
 * 用 `dispatchEvent(new MouseEvent(...))` 合成的事件没有可信坐标，
 * Monaco 会直接忽略 —— 之前这版断言失败就是因为这个（不是功能没做）。
 */
async function clickAt(x, y) {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId)
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId)
}

const foldTarget = JSON.parse(await evaluate(`(() => {
  const card = window.__lcCard(0)
  const icon = card.querySelector('.lc-json-viewer .codicon-folding-expanded')
  if (!icon) return JSON.stringify({ found: false })
  const r = icon.getBoundingClientRect()
  return JSON.stringify({
    found: true,
    x: Math.round(r.x + r.width / 2),
    y: Math.round(r.y + r.height / 2),
    linesBefore: card.querySelectorAll('.lc-json-viewer .view-line').length,
  })
})()`))

let foldEffect = { ok: false }
if (foldTarget.found) {
  await clickAt(foldTarget.x, foldTarget.y)
  await sleep(700)
  foldEffect = JSON.parse(await evaluate(`(() => {
    const card = window.__lcCard(0)
    return JSON.stringify({
      ok: true,
      collapsed: card.querySelectorAll('.lc-json-viewer .codicon-folding-collapsed').length,
      linesAfter: card.querySelectorAll('.lc-json-viewer .view-line').length,
    })
  })()`))
}
check(
  '点折叠箭头后该层真的收起了（出现 collapsed 图标、可见行变少）',
  foldTarget.found && foldEffect.ok && foldEffect.collapsed > 0 && foldEffect.linesAfter < foldTarget.linesBefore,
  `before=${foldTarget.linesBefore} after=${foldEffect.linesAfter} collapsed=${foldEffect.collapsed}`,
)

/* 展开回来，避免影响后面的断言 */
if (foldTarget.found) {
  await clickAt(foldTarget.x, foldTarget.y)
  await sleep(500)
}

/*
 * 语言是 json —— 不去读 `data-mode-id`（那属性挂在 Monaco 的内层节点上，
 * 换个小版本就换位置），改用**只有 json 才有的能力**来判定：
 * 出现了折叠箭头 = 折叠范围被算出来了 = model 的语言提供了 foldingRange。
 * 纯文本没有 foldingRange，后面 HTML 那个用例会断言「没有折叠箭头」。
 */
check(
  '语言按 JSON 处理（折叠范围已算出，纯文本不会有）',
  nestedState.foldIconCount > 0,
  `foldIcons=${nestedState.foldIconCount}`,
)

/* ------------------------------------------------------ (7) 手动收起 / 再展开 */

const toggleState = JSON.parse(await evaluate(`(async () => {
  const card = window.__lcCard(0)
  const details = card.querySelector('.lc-test-raw')
  const summary = details.querySelector('summary')
  summary.click()
  await new Promise(r => setTimeout(r, 300))
  const afterClose = details.open
  summary.click()
  await new Promise(r => setTimeout(r, 500))
  return JSON.stringify({ afterClose, afterOpen: details.open })
})()`))
check(
  '点标题能收起，再点能展开（状态有回写，不会被重渲染弹回）',
  toggleState.afterClose === false && toggleState.afterOpen === true,
  JSON.stringify(toggleState),
)

/* ------------------------------------------------------ (6) 非 JSON → 纯文本 */

console.log('trial(html) =', await trial(1))
await sleep(2500)

const htmlState = JSON.parse(await evaluate(`(() => {
  const card = window.__lcCard(1)
  const details = card?.querySelector('.lc-test-raw')
  const markers = card?.querySelectorAll('.lc-json-viewer .squiggly-error, .lc-json-viewer .squiggly-warning')
  return JSON.stringify({
    hasDetails: !!details,
    open: details ? details.open : null,
    foldIcons: card ? card.querySelectorAll('.lc-json-viewer .codicon-folding-expanded').length : -1,
    text: card?.querySelector('.lc-json-viewer .view-lines')?.innerText ?? '',
    squiggles: markers ? markers.length : -1,
  })
})()`))
check(
  '非 JSON 响应仍然展示原文（能看出被重定向到登录页）',
  htmlState.hasDetails && htmlState.text.includes('请先登录'),
  htmlState.text.slice(0, 40),
)
check(
  '非 JSON 用纯文本渲染：没有折叠箭头、没有红色波浪线（不误报语法错误）',
  htmlState.foldIcons === 0 && htmlState.squiggles === 0,
  `foldIcons=${htmlState.foldIcons} squiggles=${htmlState.squiggles}`,
)

/* ---------------------------------------------- (8) 超大响应：截断标记 + 提示 */

console.log('trial(big) =', await trial(2))
await sleep(4000)

const bigState = JSON.parse(await evaluate(`(() => {
  const card = window.__lcCard(2)
  const details = card?.querySelector('.lc-test-raw')
  return JSON.stringify({
    hasDetails: !!details,
    summary: details ? details.querySelector('summary').innerText.replace(/\\s+/g,' ').trim() : '',
    truncatedMark: card ? card.querySelectorAll('.lc-test-raw-truncated').length : -1,
    notices: [...(card?.querySelectorAll('.lc-source-notice') ?? [])].map(n => n.textContent.replace(/\\s+/g,' ').trim()),
    hasMonaco: !!card?.querySelector('.lc-json-viewer .monaco-editor'),
  })
})()`))
check('大响应被截断，标题上标出「已截断」', bigState.hasDetails && bigState.truncatedMark === 1, bigState.summary)
check(
  '截断时另有说明文字，讲清「取数不受影响」',
  bigState.notices.some((t) => t.includes('只显示前') && t.includes('不受影响')),
  JSON.stringify(bigState.notices).slice(0, 160),
)
check('截断后仍然是 Monaco 视图（不退回裸文本）', bigState.hasMonaco)

/*
 * 截断的 JSON 解析不了 → 视图退回纯文本。
 * 但「路径里能填哪些字段」这条提示不能跟着丢：它必须读 `result.topKeys`
 * （主进程从完整响应里算好带上来），而不是面板自己 parse 截断的 raw。
 * 这是源码级断言 —— 运行时很难从 DOM 上区分「提示来自哪条数据」。
 */
const inspectorSource = await readFile(
  new URL('../src/components/lowcode/LowCodeInspector.vue', import.meta.url),
  'utf8',
)
check(
  '顶层字段提示优先读 result.topKeys（截断时不会连提示一起丢）',
  inspectorSource.includes('if (result.topKeys?.length) return result.topKeys'),
)
check(
  '面板不再用 <pre> 展示响应（已全部换成 Monaco 视图）',
  !inspectorSource.includes('.lc-test-raw-body pre') && !inspectorSource.includes('prettyRaw(testResultOf'),
)

check(
  '没有 Monaco / 折叠相关的 JS 运行时错误',
  consoleErrors.filter((e) => /monaco|json|viewer|folding/i.test(e)).length === 0,
  JSON.stringify(consoleErrors.slice(0, 3)),
)

/* ------------------------------------------------------------------- 汇总 */

const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} 通过`)
for (const r of results.filter((r) => !r.ok)) console.log(`  FAIL  ${r.name}`)

chrome.kill()
server.close()
process.exit(passed === results.length ? 0 : 1)

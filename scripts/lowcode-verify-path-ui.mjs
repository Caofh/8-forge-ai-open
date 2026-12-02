/**
 * 在真实浏览器里验证「页面设置 → 数据源」卡片上的取值路径写法。
 *
 * 背景：这一层的取值路径原来只是一个没有标签的裸输入框，
 * 而模块绑定面板里是「标签 + 可填字段 + 当前取值自检」。两处配的其实是
 * 同一套路径规则，界面却不一样 —— 用户在数据源这层填完只能靠最下面那行小字
 * 猜自己有没有填对。这个脚本验证两条链路现在对齐了。
 *
 * 检查点：
 *  1. 卡片里出现「取值路径」标签（与模块绑定同一措辞）；
 *  2. 路径为空 → 提示用的是整份响应；
 *  3. 路径命中 → 显示「当前取值：数组（N 条）」；
 *  4. 路径没命中 → 标红并列出响应顶层字段（照着实名改就能对）；
 *  5. 基座源列出「基座现有字段」；
 *  6. 未使用的数据源不误报成「路径没命中」。
 *
 * 用法：node scripts/lowcode-verify-path-ui.mjs [http://localhost:5211/]
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('找不到 chrome-headless-shell')
  process.exit(2)
}

const PAGE_URL = process.argv[2] || 'http://localhost:5211/'
const DEBUG_PORT = 9471
const API_PORT = 8941

/* 假接口：顶层是对象，真正的列表在 products 里 —— 正是「取值路径」要切的形状 */
const apiServer = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({
    products: [{ title: '第一条' }, { title: '第二条' }],
    total: 2,
    skip: 0,
    limit: 2,
  }))
})
await new Promise((resolve) => apiServer.listen(API_PORT, resolve))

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
    '--window-size=1600,1000',
    'about:blank',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
)

let wsUrl = null
for (let i = 0; i < 60; i += 1) {
  await sleep(200)
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)
    if (res.ok) {
      wsUrl = (await res.json()).webSocketDebuggerUrl
      break
    }
  } catch {
    /* 还没起来 */
  }
}
if (!wsUrl) {
  console.error('chrome 未就绪')
  chrome.kill()
  apiServer.close()
  process.exit(2)
}

let nextId = 1
const pending = new Map()
const socket = new WebSocket(wsUrl)
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', reject, { once: true })
})
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(msg.error.message))
    else resolve(msg.result)
  }
})
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params, sessionId }))
  })

const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Page.enable', {}, sessionId)
await send('Runtime.enable', {}, sessionId)
await send('Page.navigate', { url: PAGE_URL }, sessionId)
await sleep(3000)

async function evaluate(expression) {
  const res = await send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
  )
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
  return res.result.value
}

/* 切到 AI 低代码 */
await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button, a, [role="tab"]')].find(
      (b) => b.textContent?.trim() === 'AI低代码',
    )
    btn?.click()
    return !!btn
  })()
`)
await sleep(1500)

const created = await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '新建页面')
    btn?.click()
    return !!btn
  })()
`)
if (!created) console.log('   (警告：没找到「新建页面」按钮，沿用当前页面)')
await sleep(2500)

/*
 * 三个接口 + 一个基座：
 *  - 接口1 路径留空（用整份响应）→ 列表绑它，保证它会被请求；
 *  - 接口2 路径 products（命中）；
 *  - 接口3 路径 nope（没命中，用来看报错文案）；
 *  - 基座1 路径留空。
 * 为了让四条都参与加载，列表模块的 items 依次绑过去（脚本里逐个切）。
 */
const seeded = await evaluate(`
  (async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
    scope?.click()
    await new Promise((r) => setTimeout(r, 400))
    const jsonTab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
    jsonTab?.click()
    await new Promise((r) => setTimeout(r, 600))
    const ta = document.querySelector('.lc-inspector-body textarea')
    if (!ta) return 'no-textarea'
    const current = JSON.parse(ta.value)
    const style = { width:'full', align:'left', marginTop:0, padding:0, background:'transparent', radius:12, border:false }
    const url = 'http://127.0.0.1:${API_PORT}/api'
    current.dataSources = [
      { id:'src-1', name:'接口1', kind:'http', method:'GET', url, headers:{}, path:'', refreshInterval:0 },
      { id:'src-2', name:'接口2', kind:'http', method:'GET', url, headers:{}, path:'products', refreshInterval:0 },
      { id:'src-3', name:'接口3', kind:'http', method:'GET', url, headers:{}, path:'nope', refreshInterval:0 },
      { id:'src-b', name:'基座1', kind:'base', path:'' },
    ]
    current.baseData = { titleMain: 'gg' }
    current.blocks = [
      {
        id:'blk-list', protocolId:'builtin.list', title:'列表',
        props:{
          title:{ kind:'literal', value:'数据列表' },
          items:{ kind:'binding', sourceId:'src-1', path:'' },
          dense:{ kind:'literal', value:false },
          showIndex:{ kind:'literal', value:true },
        },
        style, visible:true,
      },
      {
        id:'blk-head', protocolId:'builtin.heading', title:'标题',
        props:{
          text:{ kind:'binding', sourceId:'src-b', path:'' },
          sub:{ kind:'literal', value:'' },
          level:{ kind:'literal', value:2 },
          align:{ kind:'literal', value:'left' },
        },
        style, visible:true,
      },
    ]
    setter.call(ta, JSON.stringify(current, null, 2))
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 300))
    const applyBtn = [...document.querySelectorAll('.lc-inspector-body button')].find((b) => b.textContent?.trim() === '应用')
    applyBtn?.click()
    return applyBtn ? 'ok' : 'no-apply'
  })()
`)
check('写入三接口 + 基座 + 列表/标题模块', seeded === 'ok', String(seeded))
await sleep(1500)

/* 回到「页面设置 → 数据源」看卡片 */
await evaluate(`
  (async () => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
    scope?.click()
    await new Promise((r) => setTimeout(r, 400))
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '数据源')
    tab?.click()
    return true
  })()
`)
await sleep(1200)

/*
 * 接口1 已经绑在列表上，会自动请求；其余三条靠卡片上的「试跑」单独取一次数据。
 * 刻意不打乱绑定关系 —— 顺带验证「未被使用」的源也能试跑出自己的结果。
 */
for (const name of ['接口2', '接口3', '基座1']) {
  const tried = await evaluate(`
    (async () => {
      const card = [...document.querySelectorAll('.lc-source-card')].find(
        (c) => c.querySelector('.lc-source-name')?.value === '${name}',
      )
      if (!card) return 'no-card'
      const btn = [...card.querySelectorAll('button')].find((b) => b.textContent?.trim() === '试跑')
      if (!btn) return 'no-btn'
      btn.click()
      return 'ok'
    })()
  `)
  if (tried !== 'ok') console.log(`   (${name} 试跑：${tried})`)
  await sleep(1800)
}

const cards = await evaluate(`
  (() => [...document.querySelectorAll('.lc-source-card')].map((card) => ({
    name: card.querySelector('.lc-source-name')?.value || '',
    text: card.innerText,
    hint: card.querySelector('.lc-source-hint')?.innerText || '',
    status: card.querySelector('.lc-binding-status')?.innerText || '',
    level: [...(card.querySelector('.lc-binding-status')?.classList || [])].find((c) => c.startsWith('is-')) || '',
  })))()
`)
for (const card of cards) {
  console.log(`   [${card.name}] ${card.level} ${card.status}`)
}

check('四张卡片都在', cards.length === 4, `${cards.length} 张`)
check(
  '接口卡片刻出了「取值路径」标签',
  cards.filter((c) => c.name.startsWith('接口')).every((c) => c.text.includes('取值路径')),
)
check(
  '基座卡片刻出的也是「取值路径」（与模块绑定同一措辞）',
  cards.find((c) => c.name === '基座1')?.text.includes('取值路径') === true,
)

const api1 = cards.find((c) => c.name === '接口1')
check(
  '路径留空 → 提示用的是整份响应',
  api1?.status.includes('整份响应') === true,
  api1?.status,
)
check(
  '路径留空时列出响应顶层字段（还没填也知道能填什么）',
  api1?.hint.includes('products') && api1?.hint.includes('total'),
  api1?.hint,
)

const api2 = cards.find((c) => c.name === '接口2')
/*
 * 接口2 没有被任何模块引用，它不在全量加载里，所以这一行只能来自「试跑」。
 * 文案因此是「试跑结果：数组（2 条）」而不是「当前取值」——
 * 用词必须区分，否则用户会以为画布上的模块就是按试跑参数取数的。
 */
check(
  '路径命中 → 显示取到「数组（2 条）」并标明来自试跑',
  (api2?.status.includes('当前取值') || api2?.status.includes('试跑结果')) &&
    api2?.status.includes('2 条'),
  api2?.status,
)
check('命中时是 ok 级（不报红）', api2?.level === 'is-ok', api2?.level)

const api3 = cards.find((c) => c.name === '接口3')
check(
  '路径没命中 → 明确点名路径',
  api3?.status.includes('取值路径「nope」没有命中'),
  api3?.status,
)
check(
  '没命中时把响应顶层字段报出来（照着实名改就能对）',
  api3?.status.includes('products') && api3?.status.includes('total'),
  api3?.status,
)
check('没命中时是 error 级（标红）', api3?.level === 'is-error', api3?.level)

const base1 = cards.find((c) => c.name === '基座1')
check(
  '基座源列出可填字段',
  base1?.hint.includes('基座可用字段') && base1?.hint.includes('titleMain'),
  base1?.hint,
)
check(
  '基座路径留空 → 整份基座可用（不报错）',
  base1?.level === 'is-ok',
  `${base1?.level} ${base1?.status}`,
)

/* 无页面异常 */
const errors = await evaluate(`
  (() => {
    const seen = window.__lcErrors || []
    return seen.length
  })()
`)
check('无页面异常', errors === 0, String(errors))

const failed = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
chrome.kill()
apiServer.close()
process.exit(failed ? 1 : 0)

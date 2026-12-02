/**
 * 在真实编辑器 UI 里验证本轮改动：
 *  - 数据源卡片上的「查看完整响应」
 *  - 页面设置里的「在 JS 里怎么用这些注入的数据」
 * 并且复现用户的场景：接口 → 注入 main2 → 模块绑基座 main2。
 *
 * 用法：node scripts/lowcode-verify-inject-ui.mjs [http://localhost:5199/]
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const API_PORT = 8953
const RESPONSE = {
  code: 200,
  data: {
    list: [
      { article_name: '注入甲', article_id: 1 },
      { article_name: '注入乙', article_id: 2 },
    ],
  },
}
const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  res.setHeader('access-control-allow-origin', '*')
  res.end(JSON.stringify(RESPONSE))
})
await new Promise((r) => server.listen(API_PORT, '127.0.0.1', r))

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) { console.error('找不到 chrome'); process.exit(2) }

const PAGE_URL = process.argv[2] || 'http://localhost:5199/'
const DP = 9603
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${DP}`, '--no-sandbox', '--disable-gpu',
  '--window-size=1700,1200', 'about:blank',
], { stdio: 'ignore' })

let wsUrl = null
for (let i = 0; i < 80; i += 1) {
  await sleep(200)
  try {
    const res = await fetch(`http://127.0.0.1:${DP}/json/version`)
    if (res.ok) { wsUrl = (await res.json()).webSocketDebuggerUrl; break }
  } catch { /* */ }
}
if (!wsUrl) { console.error('chrome 未就绪'); chrome.kill(); server.close(); process.exit(2) }

let nextId = 1
const pending = new Map()
const socket = new WebSocket(wsUrl)
await new Promise((r) => socket.addEventListener('open', r, { once: true }))
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(msg.error.message))
    else resolve(msg.result)
  }
})
const send = (m, p = {}, sid) => new Promise((resolve, reject) => {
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
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.text + ' ' + (res.exceptionDetails.exception?.description ?? ''))
  return res.result.value
}

/* 进低代码 → 新建页面 → 用 JSON 铺一份用户场景 */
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
  const style = { width:'full', align:'left', marginTop:0, padding:0, background:'transparent', radius:12, border:false }
  cur.dataSources = [{
    id:'src-api', name:'接口A', kind:'http', method:'GET',
    url:'http://127.0.0.1:${API_PORT}/list', headers:{}, path:'data.list', refreshInterval:0,
  }]
  cur.baseData = { titleMain: '底稿' }
  cur.initActions = [{ id:'init-1', key:'main2', sourceId:'src-api', path:'' }]
  cur.blocks = [{
    id:'blk-list', protocolId:'builtin.list', title:'列表', dataMode:'static',
    props:{ title:{kind:'literal',value:'读基座 main2'}, items:{kind:'binding', sourceId:'', path:'main2'} },
    style, visible:true,
  }]
  setter.call(ta, JSON.stringify(cur, null, 2))
  ta.dispatchEvent(new Event('input', { bubbles:true }))
  await new Promise(r => setTimeout(r, 300))
  const apply = [...document.querySelectorAll('.lc-inspector-body button')].find(b => b.textContent?.trim() === '应用')
  apply?.click()
  return apply ? 'ok' : 'no-apply'
})()`)
console.log('seed =', seeded)
await sleep(3000)

/* ---- 画布：注入结果真的渲染出来了 ---- */
const canvas = JSON.parse(await evaluate(`(() => JSON.stringify({
  rows: [...document.querySelectorAll('[data-lc-el="list.row"]')].map(n => n.textContent.trim()),
  blockText: [...document.querySelectorAll('.lc-block')].map(n => n.innerText.replace(/\\s+/g,' ').trim()).join(' | '),
}))()`))
check('画布上模块读到了注入的接口数据',
  canvas.rows.length === 2 && canvas.rows[0].includes('注入甲'),
  JSON.stringify(canvas.rows).slice(0, 80))

/* ---- 页面设置 → 数据源：试跑 + 完整响应 ---- */
await evaluate(`(() => {
  const tab = [...document.querySelectorAll('.lc-tab')].find(b => b.textContent?.trim() === '数据源')
  tab?.click(); return !!tab
})()`)
await sleep(800)
const testClicked = await evaluate(`(() => {
  const b = [...document.querySelectorAll('button')].find(x => x.textContent?.trim() === '试跑')
  b?.click(); return !!b
})()`)
check('数据源卡片上有「试跑」按钮', testClicked)
await sleep(2000)

const testState = JSON.parse(await evaluate(`(() => {
  const details = document.querySelector('.lc-test-raw')
  /*
   * 响应区已从 <pre> 换成 Monaco（行号 + 折叠）。这里读 view-lines 的可见文本，
   * 而不是 pre.textContent —— 换实现时断言要跟着换，否则报的是
   * 「找不到 pre」而不是「内容不对」。
   */
  const lines = details ? details.querySelector('.lc-json-viewer .view-lines') : null
  return JSON.stringify({
    hasRawBlock: !!details,
    open: details ? details.open : null,
    summary: details ? details.querySelector('summary').innerText.replace(/\\s+/g,' ').trim() : '',
    body: lines ? lines.innerText : '',
    notice: [...document.querySelectorAll('.lc-source-notice')].map(n => n.textContent.trim()),
  })
})()`))
check('试跑后出现「完整响应」区', testState.hasRawBlock, testState.summary)
check('该区默认展开（试跑的目的就是看响应）', testState.open === true)
check('完整响应里是格式化后的 JSON（能定位真实层级）',
  testState.body.includes('"article_name"') && testState.body.includes('\n'),
  testState.body.slice(0, 80).replace(/\n/g, '⏎'))
check('折叠标题带大小', /字符|KB/.test(testState.summary), testState.summary)

/* ---- 页面设置 → 页面：JS 用法提示 ---- */
await evaluate(`(() => {
  const tab = [...document.querySelectorAll('.lc-tab')].find(b => b.textContent?.trim() === '页面')
  tab?.click(); return !!tab
})()`)
await sleep(700)

const jsHint = JSON.parse(await evaluate(`(() => {
  const box = document.querySelector('.lc-js-hint')
  if (!box) return JSON.stringify({ found: false })
  const code = [...box.querySelectorAll('code')].map(n => n.textContent.trim())
  return JSON.stringify({
    found: true,
    summary: box.querySelector('summary').textContent.trim(),
    codes: code,
    allText: box.textContent,
  })
})()`))
check('页面设置里有「在 JS 里怎么用这些注入的数据」折叠区', jsHint.found, jsHint.summary ?? '')
check('提示里给出 ctx.page.main2（贴着实际注入的 key）',
  jsHint.found && jsHint.codes.some((c) => c.startsWith('ctx.page.main2')),
  JSON.stringify(jsHint.codes))
check('提示里给出事件形参写法', jsHint.found && jsHint.codes.some((c) => c.includes('page.main2')),
  '')
check('提示里给出控制台核对入口', jsHint.found && jsHint.codes.some((c) => c.includes('__LC_BASE__')),
  '')
check('提示里点明 baseData 会被同名 key 覆盖',
  jsHint.found && jsHint.allText.includes('会覆盖底稿'), '')

/* 提示可展开，展开后代码可见 */
const expanded = JSON.parse(await evaluate(`(() => {
  const box = document.querySelector('.lc-js-hint')
  box.open = true
  const body = box.querySelector('.lc-js-hint-body')
  const cs = getComputedStyle(body)
  const codeEl = box.querySelector('code')
  return JSON.stringify({
    open: box.open,
    bodyVisible: body.getBoundingClientRect().height > 0,
    codeFont: getComputedStyle(codeEl).fontFamily,
    codeOverflowX: getComputedStyle(codeEl).overflowX,
  })
})()`))
check('提示展开后有内容', expanded.open && expanded.bodyVisible, '')
check('代码用等宽字体且允许横向滚动（不折行）',
  /mono/i.test(expanded.codeFont) && expanded.codeOverflowX === 'auto',
  `${expanded.codeFont} / ${expanded.codeOverflowX}`)

socket.close(); chrome.kill(); server.close()

const failed = results.filter((item) => !item.ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed ? 1 : 0)

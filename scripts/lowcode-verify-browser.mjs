/**
 * 用真实的 chrome-headless-shell 跑产物 HTML，验证「动态数据 + 事件」在浏览器里真的生效。
 *
 * 走 CDP（Chrome DevTools Protocol）而不是 puppeteer：仓库没装 puppeteer，
 * 但 playwright 的 chromium 缓存里有一个可用的 headless shell。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const CHROME = [
  path.join(
    homedir(),
    'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  ),
].find(existsSync)

if (!CHROME) {
  console.error('找不到 chrome-headless-shell，跳过浏览器验证')
  process.exit(2)
}

const PAGE_URL = process.argv[2] || 'http://127.0.0.1:8787/page.html'
const DEBUG_PORT = 9333

const results = []
function check(name, ok, detail = '') {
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
  process.exit(2)
}

/* ---------------------------------------------------------- 极简 CDP 客户端 */

let nextId = 1
const pending = new Map()
const events = []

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
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
    return
  }
  if (msg.method) events.push(msg)
})

function send(method, params = {}, sessionId) {
  const id = nextId++
  const payload = { id, method, params }
  if (sessionId) payload.sessionId = sessionId
  socket.send(JSON.stringify(payload))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

/* 新建一个 target 并 attach，拿到 sessionId */
const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })

await send('Page.enable', {}, sessionId)
await send('Runtime.enable', {}, sessionId)
await send('Log.enable', {}, sessionId)

const errors = []
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push(msg.params.exceptionDetails?.exception?.description || 'exception')
  }
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
    errors.push(msg.params.entry.text)
  }
})

async function evaluate(expression) {
  const result = await send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
  )
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || 'eval failed')
  }
  return result.result.value
}

await send('Page.navigate', { url: PAGE_URL }, sessionId)
await sleep(1600) // 等 fetch + 重绘完成

/* ------------------------------------------------------------- 断言 */

const dynamicRows = await evaluate(`
  Array.from(document.querySelectorAll('[data-lc-block="blk-dynamic-list"] [data-lc-el="list.row"]'))
    .map(el => el.textContent.replace(/\\s+/g, ' ').trim())
`)
const staticRows = await evaluate(`
  Array.from(document.querySelectorAll('[data-lc-block="blk-static-list"] [data-lc-el="list.row"]'))
    .map(el => el.textContent.replace(/\\s+/g, ' ').trim())
`)
const snapshotGone = !dynamicRows.join('').includes('快照 C')

check(
  '动态模块在浏览器里被接口数据重绘',
  dynamicRows.some((r) => r.includes('接口返回的第一条')) && snapshotGone,
  dynamicRows.join(' | '),
)
check('字段映射 type_name → 主标题', dynamicRows.some((r) => r.includes('接口返回的第一条')))
check('静态模块保持写死数据', staticRows.length === 2 && staticRows[0].includes('写死的 A'), staticRows.join(' | '))

/* 事件：静态模块标题 click */
await evaluate(`document.querySelector('[data-lc-block="blk-heading"] [data-lc-el="heading.main"]').click()`)
await sleep(150)
const toast1 = await evaluate(`document.getElementById('lc-toast').textContent`)
check('静态模块 click 事件执行', toast1.includes('静态click'), toast1)

/* 事件：动态列表第二行 click → ctx.row 应指向第二行 */
await evaluate(`
  document.querySelector('[data-lc-block="blk-dynamic-list"] [data-lc-el="list.row"][data-lc-row="1"]').click()
`)
await sleep(150)
const toast2 = await evaluate(`document.getElementById('lc-toast').textContent`)
check('按行事件的 ctx.row 指向该行', toast2.includes('接口返回的第二条'), toast2)

/* 事件：hover */
await evaluate(`
  const el = document.querySelector('[data-lc-block="blk-dynamic-list"] [data-lc-el="list.row"][data-lc-row="0"]')
  el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
`)
await sleep(150)
const hoverBg = await evaluate(`
  document.querySelector('[data-lc-block="blk-dynamic-list"] [data-lc-el="list.row"][data-lc-row="0"]').style.background
`)
check('hover 事件执行', hoverBg.includes('rgb(240, 230, 215)'), hoverBg)

/* 接口确实被请求过（问一下验证服务自己） */
const stats = await evaluate(`fetch('http://127.0.0.1:8787/stats').then(r => r.json())`)
check('浏览器里真的发了接口请求', stats.requestCount >= 1, `requestCount=${stats.requestCount}`)

check('无页面异常', errors.length === 0, errors.slice(0, 3).join(' ; '))

socket.close()
chrome.kill()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

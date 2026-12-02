/**
 * UI 验证：模块属性里填了「本次调用参数」后，面板是否说清「地址里的同名参数已被替换」。
 *
 * 为什么这条也要在界面里验一次：
 * 参数合并本身由 `lowcode-verify-url-merge` 覆盖，但用户的困惑发生在**面板**上 ——
 * 他看到 DevTools 里有两个 page，如果没有这句说明，只会以为覆盖失败。
 *
 * 用法：node scripts/lowcode-verify-url-merge-ui.mjs [http://localhost:5199/]
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const PAGE_URL = process.argv[2] || 'http://localhost:5199/'
const DEBUG_PORT = Number(process.argv[3] || 9338)
const CHROME = [
  path.join(homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell'),
  path.join(homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-x64/chrome-headless-shell'),
].find((p) => existsSync(p))
if (!CHROME) {
  console.error('找不到 chrome-headless-shell')
  process.exit(2)
}

/** 复现场景用的示例地址（任意带同名 query 的接口都能触发该分支） */
const REAL_URL =
  'https://api.example.com/articleList/get?article_type=1&limit=20&page=1&r=1795419771635'

const chrome = spawn(
  CHROME,
  ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-sandbox', '--disable-gpu',
    '--disable-dev-shm-usage', '--window-size=1440,900', 'about:blank'],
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
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
  }
})
function send(method, params = {}, sessionId) {
  const id = nextId++
  const payload = { id, method, params }
  if (sessionId) payload.sessionId = sessionId
  socket.send(JSON.stringify(payload))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Page.enable', {}, sessionId)
await send('Runtime.enable', {}, sessionId)

const errors = []
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push(msg.params.exceptionDetails?.exception?.description || 'exception')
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

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/* ---------------------------------------------------------------- 进页面 */

await send('Page.navigate', { url: PAGE_URL }, sessionId)
await sleep(4500)

const entered = await evaluate(`(() => {
  const hit = [...document.querySelectorAll('button, [role="tab"], a')]
    .find((el) => (el.textContent || '').trim() === 'AI低代码')
  if (!hit) return 'no-nav'
  hit.click()
  return 'clicked'
})()`)
check('进入 AI低代码', entered === 'clicked', entered)
await sleep(2000)

await evaluate(`(() => {
  const hit = [...document.querySelectorAll('button')]
    .find((el) => (el.textContent || '').includes('一键生成示例页'))
  hit?.click()
  return !!hit
})()`)
await sleep(1800)

/**
 * 用「页面 JSON」直接铺一个接口 + 一个列表模块，比在 UI 里逐字段点快得多，
 * 而且能把「地址里写死 page=1」这个前提固定住。
 */
const seeded = await evaluate(`(async () => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
  const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
  scope?.click()
  await new Promise((r) => setTimeout(r, 400))
  const jsonTab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
  jsonTab?.click()
  await new Promise((r) => setTimeout(r, 600))
  const ta = document.querySelector('.lc-inspector-body textarea')
  if (!ta) return 'no-textarea'
  const cur = JSON.parse(ta.value)
  cur.dataSources = [{
    id: 'src-article', name: '接口3', kind: 'http', method: 'GET',
    url: ${JSON.stringify(REAL_URL)},
    headers: {}, path: '', refreshInterval: 0,
  }]
  cur.blocks = [{
    id: 'blk-list', protocolId: 'builtin.list', title: '列表',
    dataMode: 'static',
    props: {
      title: { kind: 'literal', value: '列表' },
      items: { kind: 'binding', sourceId: 'src-article', path: 'data' },
    },
    style: { width: 'full', align: 'left', marginTop: 0, padding: 0, background: 'transparent', radius: 12, border: false },
    visible: true,
  }]
  setter.call(ta, JSON.stringify(cur, null, 2))
  ta.dispatchEvent(new Event('input', { bubbles: true }))
  await new Promise((r) => setTimeout(r, 300))
  const apply = [...document.querySelectorAll('.lc-inspector-body button')].find((b) => b.textContent?.trim() === '应用')
  apply?.click()
  return apply ? 'ok' : 'no-apply'
})()`)
check('铺好接口与列表模块', seeded === 'ok', seeded)
await sleep(1200)

/* 选中列表模块 → 属性页 */
const selected = await evaluate(`(() => {
  const block = document.querySelectorAll('.lc-block')[0]
  if (!block) return 'no-block'
  block.click()
  return 'ok'
})()`)
check('画布上选中列表模块', selected === 'ok', selected)
await sleep(900)

/* 没填覆盖参数时：不该出现「已被替换」那句话 */
const beforeText = await evaluate(
  `document.querySelector('.lc-inspector-body')?.innerText ?? ''`,
)
check('未填覆盖参数时不显示替换提示', !beforeText.includes('已被这里替换'))

/* 填 page=2。参数编辑器是「key / value 两个输入」，直接走它自己的输入事件 */
const typed = await evaluate(`(async () => {
  /* 目标是「本次调用参数」那一块（列表模块的 items 属性绑定了接口） */
  const block = document.querySelectorAll('.lc-request-override')
  if (!block.length) return 'no-override-section'
  const scope = block[0]
  const add = [...scope.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '+ 参数')
  if (!add) return 'no-add-btn'
  add.click()
  await new Promise((r) => setTimeout(r, 400))
  const inputs = [...scope.querySelectorAll('input')]
  if (inputs.length < 2) return 'inputs=' + inputs.length
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(inputs[0], 'page'); inputs[0].dispatchEvent(new Event('input', { bubbles: true }))
  await new Promise((r) => setTimeout(r, 300))
  setter.call(inputs[1], '2');    inputs[1].dispatchEvent(new Event('input', { bubbles: true }))
  await new Promise((r) => setTimeout(r, 500))
  return 'ok'
})()`)
check('在「本次调用参数」里填了 page=2', typed === 'ok', typed)
await sleep(800)

const afterText = await evaluate(`document.querySelector('.lc-inspector-body')?.innerText ?? ''`)
check('出现「已被这里替换」提示', afterText.includes('已被这里替换'), afterText.match(/地址里的[^\n]*/)?.[0] ?? '')
check('提示里点明是 page=1 被替换', afterText.includes('page=1') || afterText.includes('page = 1') || /page.*1/.test(afterText))
check('提示里说明不会重复发送', afterText.includes('不会重复发送'))

/* 换成一个地址里没有的参数：提示应该消失 */
const replaced = await evaluate(`(async () => {
  const scope = document.querySelectorAll('.lc-request-override')[0]
  if (!scope) return 'no-override-section'
  const inputs = [...scope.querySelectorAll('input')]
  if (inputs.length < 2) return 'inputs=' + inputs.length
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(inputs[0], 'type'); inputs[0].dispatchEvent(new Event('input', { bubbles: true }))
  await new Promise((r) => setTimeout(r, 500))
  return 'ok'
})()`)
check('把参数名改成 type（地址里没有）', replaced === 'ok', replaced)
await sleep(700)
const afterTypeText = await evaluate(`document.querySelector('.lc-inspector-body')?.innerText ?? ''`)
check('没有可替换项时提示消失', !afterTypeText.includes('已被这里替换'))

/* 提示写进页面 JSON：确认保存链路没丢 */
const saved = await evaluate(`(async () => {
  const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
  scope?.click()
  await new Promise((r) => setTimeout(r, 400))
  const jsonTab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
  jsonTab?.click()
  await new Promise((r) => setTimeout(r, 600))
  const ta = document.querySelector('.lc-inspector-body textarea')
  if (!ta) return 'no-textarea'
  const page = JSON.parse(ta.value)
  const req = page.blocks?.[0]?.props?.items?.request
  return JSON.stringify(req ?? null)
})()`)
check('覆盖参数已落盘到 blocks[].props.items.request', saved.includes('type'), saved)

check('无页面异常', errors.length === 0, errors.slice(0, 2).join(' | '))

chrome.kill()
const passed = results.filter((item) => item.ok).length
console.log(`\n${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)

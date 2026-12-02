/**
 * 在真实浏览器里验证「AI 低代码」右栏新增的「数据 / 事件」两块 UI。
 *
 * 直接跑 vite dev server（没有 IPC，页面数据走内置示例），检查：
 *  1. 选中模块后右栏出现「数据」「事件」两个分区；
 *  2. 数据模式切换能落到 block.dataMode 上（画布徽标出现「动态」）；
 *  3. 事件：新增一条 → 目标下拉有目录项 → Monaco 编辑器挂载（.monaco-editor 存在）；
 *  4. 「在画布上点选」→ 点画布元素 → 新增一条事件（toast + 面板列表 +1）。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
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

const PAGE_URL = process.argv[2] || 'http://localhost:5200/'
const DEBUG_PORT = 9444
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
  { stdio: 'ignore' },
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
    /* ignore */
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

const pageErrors = []
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
    return
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    pageErrors.push(msg.params.exceptionDetails?.exception?.description || 'exception')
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
await send('Emulation.setDeviceMetricsOverride', {
  width: 1600,
  height: 1000,
  deviceScaleFactor: 1,
  mobile: false,
}, sessionId)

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
await sleep(4500)

/* 切到「AI低代码」大模块 */
const entered = await evaluate(`
  (() => {
    const btns = Array.from(document.querySelectorAll('button, [role="tab"], a'))
    const hit = btns.find(el => (el.textContent || '').trim() === 'AI低代码')
    if (!hit) return 'no-nav'
    hit.click()
    return 'clicked'
  })()
`)
check('找到并点击顶部「AI低代码」入口', entered === 'clicked', entered)
await sleep(2500)

/* 空画布 → 生成示例页 */
const sampleClicked = await evaluate(`
  (() => {
    const hit = Array.from(document.querySelectorAll('button'))
      .find(el => (el.textContent || '').includes('一键生成示例页'))
    if (!hit) return 'no-sample-btn'
    hit.click()
    return 'ok'
  })()
`)
check('空画布可生成示例页', sampleClicked === 'ok', sampleClicked)
await sleep(1800)

/* 选中第一个模块 */
const selected = await evaluate(`
  (() => {
    const block = document.querySelector('.lc-block')
    if (!block) return 'no-block'
    block.click()
    return 'ok'
  })()
`)
check('画布上可选中模块', selected === 'ok', selected)
await sleep(900)

/* 右栏分区标题 */
const sections = await evaluate(`
  Array.from(document.querySelectorAll('.lc-inspector .lc-section-title'))
    .map(el => el.textContent.trim())
`)
check('右栏出现「数据」分区', sections.includes('数据'), sections.join(' / '))
check('右栏出现「事件」分区', sections.includes('事件'), sections.join(' / '))
check('「数据」在「事件」之前', sections.indexOf('数据') < sections.indexOf('事件'))

/* 数据模式默认静态 */
const modeState = await evaluate(`
  (() => {
    const btns = Array.from(document.querySelectorAll('.lc-mode-btn'))
    return btns.map(b => ({ text: b.querySelector('strong')?.textContent?.trim(), active: b.classList.contains('active') }))
  })()
`)
check('数据模式默认选中「静态」', modeState.find((m) => m.text === '静态')?.active === true, JSON.stringify(modeState))

/* 切到动态 → 画布徽标出现「动态」 */
await evaluate(`
  (() => {
    const btn = Array.from(document.querySelectorAll('.lc-mode-btn'))
      .find(b => b.querySelector('strong')?.textContent?.trim() === '动态')
    if (btn) btn.click()
    return true
  })()
`)
await sleep(700)
const dynBadge = await evaluate(`
  (() => {
    const b = document.querySelector('.lc-block.is-selected .lc-block-badge-dyn')
    return b ? b.textContent.trim() : ''
  })()
`)
check('切到动态后画布徽标显示「动态」', dynBadge === '动态', dynBadge)

/* 新增一条点击事件 */
const beforeCount = await evaluate(`document.querySelectorAll('.lc-event-card').length`)
await evaluate(`
  (() => {
    const btn = Array.from(document.querySelectorAll('.lc-mini-action'))
      .find(b => (b.textContent || '').trim() === '+ 点击')
    if (btn) btn.click()
    return true
  })()
`)
await sleep(1200)
const afterCount = await evaluate(`document.querySelectorAll('.lc-event-card').length`)
check('「+ 点击」新增一条事件卡片', afterCount === beforeCount + 1, `${beforeCount} → ${afterCount}`)

/* 目标下拉是否列出了目录项（当前模块是标题，应有 heading.main） */
const targetOptions = await evaluate(`
  (() => {
    const sel = document.querySelector('.lc-event-target select')
    if (!sel) return []
    return Array.from(sel.options).map(o => o.value)
  })()
`)
check('事件目标下拉来自元素目录', targetOptions.includes('heading.main'), targetOptions.join(','))

/* Monaco 是否挂上 */
await sleep(1200)
const monacoMounted = await evaluate(`
  document.querySelectorAll('.lc-event-card .monaco-editor').length
`)
check('事件代码区挂载了 Monaco 编辑器', monacoMounted >= 1, `count=${monacoMounted}`)

/* 点选模式 */
await evaluate(`
  (() => {
    const btn = Array.from(document.querySelectorAll('.lc-mini-action'))
      .find(b => (b.textContent || '').trim() === '在画布上点选')
    if (btn) btn.click()
    return true
  })()
`)
await sleep(500)
const pickingOn = await evaluate(`document.querySelectorAll('.lc-block.is-picking').length`)
check('点选模式已生效（画布进入 picking）', pickingOn >= 1, `count=${pickingOn}`)

const beforePick = await evaluate(`document.querySelectorAll('.lc-event-card').length`)
await evaluate(`
  (() => {
    const el = document.querySelector('.lc-block.is-picking [data-lc-el="heading.sub"]')
      || document.querySelector('.lc-block.is-picking [data-lc-el]')
    if (!el) return 'no-el'
    el.click()
    return el.getAttribute('data-lc-el')
  })()
`)
await sleep(900)
const afterPick = await evaluate(`document.querySelectorAll('.lc-event-card').length`)
const pickModeOff = await evaluate(`document.querySelectorAll('.lc-block.is-picking').length`)
check('点选元素后新增一条事件', afterPick === beforePick + 1, `${beforePick} → ${afterPick}`)
check('点选后自动退出点选模式', pickModeOff === 0, `picking=${pickModeOff}`)

/* 事件代码能否写进页面 JSON（Monaco 失焦提交 → 落盘 JSON 页签可见） */
await evaluate(`
  (() => {
    const ta = document.querySelector('.lc-event-card textarea')
    if (ta) {
      ta.value = 'ctx.toast("来自验证脚本")'
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return Boolean(ta)
  })()
`)
await sleep(400)
const savedJson = await evaluate(`
  (() => {
    const scopeBtn = Array.from(document.querySelectorAll('.lc-scope-btn'))
      .find(b => (b.textContent || '').includes('页面设置'))
    if (scopeBtn) scopeBtn.click()
    return true
  })()
`)
await sleep(500)
await evaluate(`
  (() => {
    const tab = Array.from(document.querySelectorAll('.lc-tab'))
      .find(b => (b.textContent || '').trim() === 'JSON')
    if (tab) tab.click()
    return true
  })()
`)
await sleep(600)
const jsonText = await evaluate(`
  (() => {
    const ta = document.querySelector('.lc-json-editor')
    return ta ? ta.value : ''
  })()
`)
check(
  '事件已写进页面 JSON',
  jsonText.includes('"events"') && jsonText.includes('"dataMode"'),
  jsonText.includes('"events"') ? 'events 已存在' : 'JSON 里没有 events',
)

check('无页面异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' ; '))

await send('Page.captureScreenshot', { format: 'png' }, sessionId).then(async (shot) => {
  const { writeFileSync } = await import('node:fs')
  writeFileSync('/tmp/lc-inspector.png', Buffer.from(shot.data, 'base64'))
})

socket.close()
chrome.kill()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

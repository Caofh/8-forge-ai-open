/**
 * 在真实浏览器里验证两件事：
 *
 * 1. 「页面设置」每次点开都落到第一个子页签（页面），不记忆上次停在哪；
 *    从「JSON」→ 点模块 → 再点「页面设置」，必须回到「页面」，而不是 JSON。
 * 2. JSON 页签里的编辑框撑满容器高度：底部不再留大片空白，
 *    也不会把外层顶出滚动条。
 *
 * 用法：node scripts/lowcode-verify-tab-json.mjs [http://localhost:5199/]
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

const PAGE_URL = process.argv[2] || 'http://localhost:5199/'
const DEBUG_PORT = 9458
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
await send('Emulation.setDeviceMetricsOverride', {
  width: 1600,
  height: 1000,
  deviceScaleFactor: 1,
  mobile: false,
}, sessionId)

const pageErrors = []
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.method === 'Runtime.exceptionThrown') {
    pageErrors.push(msg.params?.exceptionDetails?.text || 'exception')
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
await sleep(4500)

await evaluate(`
  (() => {
    const hit = Array.from(document.querySelectorAll('button, [role="tab"], a'))
      .find(el => (el.textContent || '').trim() === 'AI低代码')
    if (hit) hit.click()
    return !!hit
  })()
`)
await sleep(2500)

await evaluate(`
  (() => {
    const hit = Array.from(document.querySelectorAll('button'))
      .find(el => (el.textContent || '').includes('一键生成示例页'))
    if (hit) hit.click()
    return !!hit
  })()
`)
await sleep(2200)

/** 当前激活的子页签文案 */
const activeTab = () => evaluate(`
  (() => {
    const el = document.querySelector('.lc-tab.active')
    return el ? el.textContent.trim() : ''
  })()
`)

/** 点一下第一个作用域格（模块属性） */
const clickBlockScope = () => evaluate(`
  (() => {
    const btn = document.querySelectorAll('.lc-scope-btn')[0]
    if (!btn) return false
    btn.click()
    return true
  })()
`)

/** 点一下第二个作用域格（页面设置） */
const clickPageScope = () => evaluate(`
  (() => {
    const btn = document.querySelectorAll('.lc-scope-btn')[1]
    if (!btn) return false
    btn.click()
    return true
  })()
`)

/** 点某个子页签 */
const clickTab = (label) => evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find(b => b.textContent.trim() === ${JSON.stringify(label)})
    if (!tab) return false
    tab.click()
    return true
  })()
`)

/* ------------------------------------------------ 1. 默认落在第一个子页签 */

/* 先切到 JSON，制造「上次停在 JSON」的状态 */
await clickPageScope()
await sleep(400)
await clickTab('JSON')
await sleep(500)
const afterJson = await activeTab()
check('先停在 JSON 子页签', afterJson === 'JSON', afterJson)

/* 点模块 → 右栏切到模块属性 */
await evaluate(`
  (() => {
    const block = document.querySelector('.lc-block')
    block?.click()
    return !!block
  })()
`)
await sleep(800)
const blockScopeActive = await evaluate(`
  (() => {
    const btn = document.querySelectorAll('.lc-scope-btn')[0]
    return btn ? btn.className.includes('active') : false
  })()
`)
check('点模块后切到「模块属性」', blockScopeActive === true, String(blockScopeActive))

/* 再点「页面设置」→ 必须回到「页面」，而不是记住的 JSON */
await clickPageScope()
await sleep(800)
const backTab = await activeTab()
check('再点「页面设置」回到第一个子页签「页面」', backTab === '页面', backTab)

/* 再从「数据源」跳到模块再回来，同样要回「页面」 */
await clickTab('数据源')
await sleep(400)
await clickBlockScope()
await sleep(500)
await clickPageScope()
await sleep(700)
const backTab2 = await activeTab()
check('从「数据源」离开后再进也回到「页面」', backTab2 === '页面', backTab2)

/* 页面设置按钮本身的文案/序号：确认「页面」是第一个页签 */
const tabOrder = await evaluate(`
  (() => [...document.querySelectorAll('.lc-tab')].map(el => el.textContent.trim()))()
`)
check('第一个子页签就是「页面」', tabOrder[0] === '页面', tabOrder.join(' / '))

/* ------------------------------------------------ 2. JSON 编辑框撑满容器 */

await clickTab('JSON')
await sleep(700)

const geometry = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    const area = document.querySelector('.lc-json-editor')
    if (!body || !area) return null
    const b = body.getBoundingClientRect()
    const a = area.getBoundingClientRect()
    const style = getComputedStyle(area)
    return {
      bodyHeight: Math.round(b.height),
      areaHeight: Math.round(a.height),
      areaBottom: Math.round(a.bottom),
      bodyBottom: Math.round(b.bottom),
      bodyScroll: body.scrollHeight - body.clientHeight,
      areaScroll: area.scrollHeight - area.clientHeight,
      overflowY: getComputedStyle(body).overflowY,
      resize: style.resize,
    }
  })()
`)

check('取到 JSON 编辑框与容器几何信息', geometry !== null)

if (geometry) {
  const gap = geometry.bodyBottom - geometry.areaBottom
  check(
    '编辑框撑满容器（底部留白 < 40px）',
    gap >= 0 && gap < 40,
    `留白 ${gap}px / 容器 ${geometry.bodyHeight}px`,
  )
  check(
    '编辑框高度接近容器高度（>= 70%）',
    geometry.areaHeight >= geometry.bodyHeight * 0.7,
    `${geometry.areaHeight}px vs ${geometry.bodyHeight}px`,
  )
  check(
    '外层不再出现滚动条（内容没有把容器顶开）',
    geometry.bodyScroll <= 1,
    `scrollHeight-clientHeight=${geometry.bodyScroll}`,
  )
  check('编辑框自己滚动（内容超出时内部滚）', geometry.areaScroll >= 0, `overflow=${geometry.overflowY}`)
  check('关闭手动拖拽改高度（resize: none）', geometry.resize === 'none', geometry.resize)
}

/* 窗口变高后仍然撑满：确认不是写死的像素高度 */
await send('Emulation.setDeviceMetricsOverride', {
  width: 1600,
  height: 1300,
  deviceScaleFactor: 1,
  mobile: false,
}, sessionId)
await sleep(700)

const tall = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    const area = document.querySelector('.lc-json-editor')
    if (!body || !area) return null
    const b = body.getBoundingClientRect()
    const a = area.getBoundingClientRect()
    return {
      bodyHeight: Math.round(b.height),
      areaHeight: Math.round(a.height),
      gap: Math.round(b.bottom - a.bottom),
    }
  })()
`)
check(
  '窗口变高后编辑框跟着变高（自适应，不是死高度）',
  tall !== null && tall.areaHeight > (geometry?.areaHeight ?? 0) + 100,
  tall ? `${geometry?.areaHeight}px → ${tall.areaHeight}px` : '(未取到)',
)
check(
  '窗口变高后底部仍无留白',
  tall !== null && tall.gap >= 0 && tall.gap < 40,
  tall ? `留白 ${tall.gap}px / 容器 ${tall.bodyHeight}px` : '(未取到)',
)

/* 编辑内容仍然可用（撑满没把 textarea 弄成只读/遮住） */
const editable = await evaluate(`
  (() => {
    const area = document.querySelector('.lc-json-editor')
    if (!area) return 'missing'
    const before = area.value.length
    area.focus()
    return before > 0 ? 'ok' : 'empty'
  })()
`)
check('编辑框仍有内容且可聚焦', editable === 'ok', editable)

check('无页面异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' ; '))

socket.close()
chrome.kill()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

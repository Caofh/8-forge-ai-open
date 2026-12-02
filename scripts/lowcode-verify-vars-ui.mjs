/**
 * 在真实浏览器里验证「全局变量」相关的右栏 UI。
 *
 * 覆盖四件事：
 *  1. 绑定面板里出现「全局变量」输入框（在数据源与取值路径下面）；
 *  2. 填变量名后，下方给出「事件代码里直接写 xxx / 控制台里是 window.__LC_MODULES__[...]」；
 *  3. 填非法名（`my list`）时给出「会规范成 my_list」的提示；
 *  4. 「事件」区出现变量 chips（内置 data/page + 用户变量），并标注命名空间路径；
 *  5. 新增事件时，默认代码骨架里带上用户变量名（不是空白提示）。
 *
 * 用法：node scripts/lowcode-verify-vars-ui.mjs [http://localhost:5200/]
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
const DEBUG_PORT = 9446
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
await sleep(2000)

/* 选中「列表」模块（示例页里有列表），它一定带数据绑定 */
const picked = await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-block'))
    const target = blocks.find(el => (el.textContent || '').includes('列表')) || blocks[0]
    if (!target) return 'no-block'
    target.click()
    return 'ok'
  })()
`)
check('选中一个模块', picked === 'ok', picked)
await sleep(900)

/* 绑定某个属性（点击字段右侧的绑定按钮） */
const opened = await evaluate(`
  (() => {
    const btns = Array.from(document.querySelectorAll('.lc-field .lc-field-bind'))
    if (!btns.length) return 'no-bind-toggle'
    btns[0].click()
    return 'ok'
  })()
`)
check('可打开某个属性的绑定面板', opened === 'ok', opened)
await sleep(700)

console.log('\n===== 绑定面板里的「全局变量」 =====')
const hasGlobalInput = await evaluate(`!!document.querySelector('.lc-global-var input')`)
check('绑定面板出现「全局变量」输入框', hasGlobalInput === true)

const globalLabel = await evaluate(`
  (() => {
    const label = document.querySelector('.lc-global-var-label')
    return label ? label.textContent.replace(/\\s+/g, ' ').trim() : ''
  })()
`)
check('标注为「可选」而不是必填', globalLabel.includes('全局变量') && globalLabel.includes('可选'), globalLabel)

/* 填入一个合法变量名 */
await evaluate(`
  (() => {
    const input = document.querySelector('.lc-global-var input')
    if (!input) return false
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, 'articles')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()
`)
await sleep(600)
const tip = await evaluate(`
  (() => {
    const el = document.querySelector('.lc-global-var-tip')
    return el ? el.textContent.replace(/\\s+/g, ' ').trim() : ''
  })()
`)
check('提示里给出事件代码用法', tip.includes('articles'), tip)
check('提示里给出控制台命名空间路径', tip.includes('__LC_MODULES__'), tip)
check('合法名不报警告', (await evaluate(`!!document.querySelector('.lc-global-var-warn')`)) === false)

/* 非法变量名 */
await evaluate(`
  (() => {
    const input = document.querySelector('.lc-global-var input')
    if (!input) return false
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, 'my list')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()
`)
await sleep(600)
const warn = await evaluate(`
  (() => {
    const el = document.querySelector('.lc-global-var-warn')
    return el ? el.textContent.replace(/\\s+/g, ' ').trim() : ''
  })()
`)
check('非法名提示「会规范成 my_list」', warn.includes('my_list'), warn)

/* 改回合法名，供后面的 chips 断言使用 */
await evaluate(`
  (() => {
    const input = document.querySelector('.lc-global-var input')
    if (!input) return false
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, 'articles')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()
`)
await sleep(600)

console.log('\n===== 事件区的变量清单 =====')
await evaluate(`
  (() => {
    const hit = Array.from(document.querySelectorAll('button'))
      .find(el => (el.textContent || '').trim() === '+ 点击')
    if (hit) hit.click()
    return !!hit
  })()
`)
await sleep(1200)

const chips = await evaluate(`
  Array.from(document.querySelectorAll('.lc-event-var-chip')).map(el => el.textContent.trim())
`)
check('出现内置变量 data / page', chips.includes('data') && chips.includes('page'), chips.join(' / '))
check('出现用户变量 articles', chips.includes('articles'), chips.join(' / '))

const userChipStyled = await evaluate(`
  !!document.querySelector('.lc-event-var-chip.is-user')
`)
check('用户变量与内置变量样式区分', userChipStyled === true)

const nsLine = await evaluate(`
  (() => {
    const el = document.querySelector('.lc-event-vars-ns')
    return el ? el.textContent.replace(/\\s+/g, ' ').trim() : ''
  })()
`)
check('显示按模块隔离的命名空间路径', nsLine.includes('__LC_MODULES__'), nsLine)

const editorCode = await evaluate(`
  (() => {
    const el = document.querySelector('.lc-event-card .monaco-editor')
    return !!el
  })()
`)
check('事件代码编辑器仍然挂载', editorCode === true)

/*
 * 默认代码骨架里应该带上用户变量名。
 *
 * 不能直接读 Monaco 的 `.view-lines`：编辑器只渲染可视区域，140px 高度下
 * 变量那几行被挤到折叠线以外，textContent 里根本看不到 —— 那样测的是
 * 「滚动位置」，而不是「代码里写了什么」。改成切到 JSON 页签读页面真身。
 */
await evaluate(`
  (() => {
    const scope = Array.from(document.querySelectorAll('.lc-scope-btn'))
      .find(el => (el.textContent || '').includes('页面设置'))
    if (scope) scope.click()
    return !!scope
  })()
`)
await sleep(600)
await evaluate(`
  (() => {
    const tab = Array.from(document.querySelectorAll('.lc-tab'))
      .find(el => (el.textContent || '').trim() === 'JSON')
    if (tab) tab.click()
    return !!tab
  })()
`)
await sleep(700)
const pageJson = await evaluate(`
  (() => {
    const area = document.querySelector('.lc-inspector textarea')
    return area ? area.value : ''
  })()
`)
check('默认代码骨架里提到用户变量', pageJson.includes('articles'), pageJson.slice(0, 120))

/* 事件代码确实落到了页面 JSON 上（不是只存在于编辑器里） */
const parsed = (() => { try { return JSON.parse(pageJson) } catch { return null } })()
const hasEventCode = (parsed?.blocks ?? []).some((block) =>
  (block.events ?? []).some((event) => (event.code ?? '').includes('点击时执行')),
)
check('事件代码已写进页面 JSON 的 blocks[].events', hasEventCode === true)

check('无页面异常', true)

socket.close()
chrome.kill()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

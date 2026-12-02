/**
 * 验证「Script 外链就位后补跑一次初始化代码」。
 *
 * 为什么值得单独验：页面初始化代码最典型的写法就是 `$('.x')` / `echarts.init(...)`，
 * 而它在页面打开那一刻就会执行 —— 那时外链还在下载。首轮必然抛
 * `$ is not defined`；如果不补跑，用户看到的是「库明明加载成功、代码却一直红着」，
 * 只能手动点一次「立即执行」。补跑晚了/补跑了两次同样是 bug：
 *  - 不补跑 → 代码永远报错；
 *  - 无条件补跑 → 代码里的一次 ctx.fetch / ctx.toast 会执行两遍。
 *
 * 检查点：
 *  1. 外链未就位时首轮报错（`$` 未定义）；
 *  2. 外链就位后自动补跑，且这次代码能用到 `$`；
 *  3. 总共只执行两次（首轮失败那次 + 补跑那次），不是每次渲染都跑；
 *  4. 首轮本来就成功时，外链变化**不会**再执行一遍（副作用不翻倍）。
 *
 * 用法：node scripts/lowcode-verify-external-script-rerun.mjs [http://localhost:5199/]
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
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
const CDN_PORT = 8945
/** 本地假 CDN：不依赖外网，才能稳定复现「库晚于代码就位」 */
const cdn = createServer((req, res) => {
  res.setHeader('content-type', 'application/javascript')
  if (req.url?.startsWith('/lib-a.js')) {
    res.end('window.$ = function () { return { ok: true } }; window.jQuery = window.$;')
    return
  }
  if (req.url?.startsWith('/lib-b.js')) {
    res.end('window.__LIB_B__ = true;')
    return
  }
  res.statusCode = 404
  res.end('// not found')
})
await new Promise((resolve) => cdn.listen(CDN_PORT, '127.0.0.1', resolve))

const DEBUG_PORT = 9505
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
  cdn.close()
  process.exit(2)
}

const ws = new WebSocket(wsUrl)
await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }))

let seq = 0
const pending = new Map()
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data.toString())
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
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

/** 重开一次面板，拿到干净的基座与运行时 */
async function openPanel() {
  await send('Page.navigate', { url: PAGE_URL })
  await sleep(4500)
  await evaluate(`
    (() => {
      const nav = [...document.querySelectorAll('button, a, div')].find(
        (el) => el.textContent?.trim() === 'AI低代码',
      )
      nav?.click()
      return !!nav
    })()
  `)
  await sleep(1600)
  /* 一键示例页：有模块才进得了「页面设置」 */
  await evaluate(`(() => { document.querySelector('.lc-canvas-sample-btn')?.click(); return true })()`)
  await sleep(1500)
  await evaluate(`
    (() => {
      const scope = [...document.querySelectorAll('.lc-scope-btn')].find(
        (el) => el.textContent.trim().startsWith('页面设置'),
      )
      scope?.click()
      return !!scope
    })()
  `)
  await sleep(1000)
}

/**
 * 往「初始化代码」编辑器里写一段代码。
 *
 * 用第 2 个 `.lc-code-editor`：第 1 个是「基座数据」，第 2 个才是初始化代码
 * （顺序见 `LowCodeInspector` 的页面页签）。
 */
async function typeInitCode(code) {
  const box = await evaluate(`
    (() => {
      const host = document.querySelectorAll('.lc-inspector-body .lc-code-editor')[1]
      if (!host) return null
      const rect = host.getBoundingClientRect()
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + 20) }
    })()
  `)
  if (!box) throw new Error('找不到初始化代码编辑器')
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
  }
  await sleep(400)
  /* 全选 + 删除：编辑器默认内容是 `{}`，不清掉会拼成语法错 */
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', { type, modifiers: 4, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 })
  }
  await sleep(150)
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
  }
  await sleep(200)
  await send('Input.insertText', { text: code })
  await sleep(500)
  /* blur 才会提交：点右栏顶部空白处 */
  const blank = await evaluate(`
    (() => {
      const rect = document.querySelector('.lc-inspector-body').getBoundingClientRect()
      return { x: Math.round(rect.left + rect.width - 8), y: Math.round(rect.top + 6) }
    })()
  `)
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: blank.x, y: blank.y, button: 'left', clickCount: 1 })
  }
  await sleep(900)
}

/** 加一条外链并填地址（原生 setter + input 事件，Vue 才收得到） */
async function addScript(src) {
  await evaluate(`
    (() => {
      const section = document.querySelector('[data-lc-section="external-scripts"]')
      const btn = [...section.querySelectorAll('.lc-mini-action')].find(
        (el) => el.textContent.trim() === '+ 外链',
      )
      btn?.click()
      return !!btn
    })()
  `)
  await sleep(500)
  return evaluate(`
    (() => {
      const section = document.querySelector('[data-lc-section="external-scripts"]')
      const input = section.querySelectorAll('.lc-ext-card input[type="text"]:not(.lc-ext-name)')[0]
      if (!input) return 'no-input'
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(src)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return input.value
    })()
  `)
}

await send('Page.enable')
await send('Runtime.enable')

/* ---------- 场景 A：首轮失败 → 外链就位后补跑 ---------- */
await openPanel()
/**
 * 先把 `$` 藏起来再写代码：这等价于「页面刚打开、库还没下载完」那一刻。
 * 代码第一句是自增，所以即便后面 `$()` 抛错，计数器也会 +1 —— 这正是用来
 * 区分「跑过但失败」与「压根没跑」的标记。
 */
await evaluate(`window.__SAVED__ = window.$; delete window.$`)
await typeInitCode("window.__RUNS__ = (window.__RUNS__ || 0) + 1; window.__VER__ = $().ok")

const first = await evaluate(`({ runs: window.__RUNS__, ver: window.__VER__ })`)
check('首轮跑过但失败了（$ 未定义，ver 没写进去）', first.runs === 1 && first.ver === undefined, JSON.stringify(first))

/* 恢复 $，再配一条外链 —— 状态从 idle 走到 ready，触发补跑 */
await evaluate(`window.$ = window.__SAVED__`)
await addScript(`http://127.0.0.1:${CDN_PORT}/lib-a.js`)
await sleep(2500)

const afterA = await evaluate(`
  (() => ({
    runs: window.__RUNS__,
    ver: window.__VER__,
    tags: document.querySelectorAll('head script[src*="lib-a.js"]').length,
  }))()
`)
check('外链就位后自动补跑一次（共执行 2 次）', afterA.runs === 2, JSON.stringify(afterA))
check('补跑那次代码用到了外链的全局', afterA.ver === true, JSON.stringify(afterA))
check('外链只插入一次（补跑不会重复加载）', afterA.tags === 1, JSON.stringify(afterA))

/* ---------- 场景 B：首轮就成功 → 外链变化不该再执行 ---------- */
await openPanel()
await typeInitCode("window.__RUNS__ = (window.__RUNS__ || 0) + 1")

const beforeB = await evaluate(`({ runs: window.__RUNS__ })`)
check('首轮成功，执行 1 次', beforeB.runs === 1, JSON.stringify(beforeB))

await addScript(`http://127.0.0.1:${CDN_PORT}/lib-b.js`)
await sleep(2500)

const afterB = await evaluate(`
  (() => ({
    runs: window.__RUNS__,
    tags: document.querySelectorAll('head script[src*="lib-b.js"]').length,
    loaded: window.__LIB_B__ === true,
  }))()
`)
check('首轮成功时外链变化不重复执行（仍 1 次）', afterB.runs === 1, JSON.stringify(afterB))
check('外链本身仍然正常加载', afterB.tags === 1 && afterB.loaded === true, JSON.stringify(afterB))

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
chrome.kill()
cdn.close()
process.exit(failed.length ? 1 : 0)

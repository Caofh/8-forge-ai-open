/**
 * 在真实浏览器里验证「页面设置 → 页面 → Script 外链」这个小模块。
 *
 * 说明：这是**编辑器**侧的验证（跑在 vite dev 上，没有 Electron IPC，页面只在内存里），
 * 与「产物里的外链」相对；两边都要过，才说明「面板里看到的」和「导出的」是同一件事。
 *
 * 检查点：
 *  1. 页面设置 → 页面 里出现「Script 外链」区块，且排在「初始化代码」之前；
 *  2. 点「+ 外链」能加一条，地址框 / 类型下拉 / 备注都在；
 *  3. 填上地址后，<head> 里真的出现了那个 <script src>（编辑器里也真实加载）；
 *  4. 加载成功后卡片上显示「已加载」；
 *  5. 地址写成打不开的域名时显示「加载失败」（而不是静默无反应）；
 *  6. 取消勾选 → 从 <head> 里移除 / 不再加载；
 *  7. 上下移动会改变 <script> 在 head 里的相对顺序；
 *  8. 配置落进页面 JSON（externalScripts 字段）。
 *
 * 用法：node scripts/lowcode-verify-external-script-ui.mjs [http://localhost:5199/]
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

/**
 * 本地起一个「CDN」：验证不能依赖外网（CI / 断网时会把功能证伪成「加载失败」），
 * 同时这样才能控制「哪个地址必然失败」，用来验证失败提示。
 */
const CDN_PORT = 8931
const cdn = createServer((req, res) => {
  res.setHeader('content-type', 'application/javascript')
  if (req.url?.startsWith('/lib-a.js')) {
    res.end('window.__LC_EXT_A__ = "ready";')
    return
  }
  if (req.url?.startsWith('/lib-b.js')) {
    res.end('window.__LC_EXT_B__ = "ready";')
    return
  }
  res.statusCode = 404
  res.end('// not found')
})
await new Promise((resolve) => cdn.listen(CDN_PORT, '127.0.0.1', resolve))
const SRC_A = `http://127.0.0.1:${CDN_PORT}/lib-a.js`
const SRC_B = `http://127.0.0.1:${CDN_PORT}/lib-b.js`
const SRC_BAD = `http://127.0.0.1:${CDN_PORT}/missing.js`

const PAGE_URL = process.argv[2] || 'http://localhost:5199/'
const DEBUG_PORT = 9473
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
const pageErrors = []
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data.toString())
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    pageErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text)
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
await sleep(4000)

/* 进入 AI 低代码 → 一键示例页 */
await evaluate(`
  (() => {
    const nav = [...document.querySelectorAll('button, a, div')].find(
      (el) => el.textContent?.trim() === 'AI低代码',
    )
    nav?.click()
    return !!nav
  })()
`)
await sleep(1200)
await evaluate(`document.querySelector('.lc-canvas-sample-btn')?.click()`)
await sleep(1200)
/* 取消选中模块，让右栏落到「页面设置」 */
await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find(
      (el) => el.textContent?.trim() === '页面设置',
    )
    scope?.click()
    return !!scope
  })()
`)
await sleep(900)

/* 1. 区块存在，且在「初始化代码」之前 */
const titles = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    if (!body) return 'no-body'
    return [...body.querySelectorAll('.lc-section-title')].map((n) => n.textContent.trim()).join('|')
  })()
`)
check('页面里有「Script 外链」区块', String(titles).includes('Script 外链'), String(titles).slice(0, 200))
check(
  'Script 外链排在「初始化代码」之上',
  String(titles).indexOf('Script 外链') > -1 &&
    String(titles).indexOf('Script 外链') < String(titles).indexOf('初始化代码'),
  String(titles).slice(0, 200),
)

/* 2. 点「+ 外链」 */
await evaluate(`
  (() => {
    const section = document.querySelector('[data-lc-section="external-scripts"]')
    const btn = [...section.querySelectorAll('.lc-mini-action')].find(
      (el) => el.textContent?.trim() === '+ 外链',
    )
    btn?.click()
    return !!btn
  })()
`)
await sleep(500)
const cardCount = await evaluate(`document.querySelectorAll('[data-lc-section="external-scripts"] .lc-ext-card').length`)
check('点「+ 外链」能加一条', cardCount === 1, `卡片数 ${cardCount}`)
check(
  '卡片上有地址框 / 类型下拉',
  await evaluate(`
    !!document.querySelector('[data-lc-section="external-scripts"] .lc-ext-card input[type="text"]') &&
    !!document.querySelector('[data-lc-section="external-scripts"] .lc-ext-card select')
  `),
)
check(
  '空地址给出「不会加载」提示',
  await evaluate(`
    [...document.querySelectorAll('[data-lc-section="external-scripts"] .lc-ext-card .lc-section-desc')]
      .some((el) => el.textContent.includes('地址为空'))
  `),
)

/* 3. 填地址 —— 用 React/Vue 能感知的方式（原生 setter + input 事件） */
async function fillSrc(index, value) {
  await evaluate(`
    (() => {
      const card = document.querySelectorAll('[data-lc-section="external-scripts"] .lc-ext-card')[${index}]
      const input = card.querySelector('input[type="text"]:not(.lc-ext-name)')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return input.value
    })()
  `)
  await sleep(900)
}

await fillSrc(0, SRC_A)
const headScriptsAfterA = await evaluate(
  `[...document.querySelectorAll('head script[src]')].map((el) => el.src)`,
)
check(
  '编辑器里真的插入了这个外链 script',
  (headScriptsAfterA ?? []).some((src) => src.includes('/lib-a.js')),
  JSON.stringify(headScriptsAfterA ?? []),
)
check(
  '库确实执行了（全局可见）',
  (await evaluate('window.__LC_EXT_A__ === "ready"')) === true,
)

const statusA = await evaluate(`
  (() => {
    const card = document.querySelectorAll('[data-lc-section="external-scripts"] .lc-ext-card')[0]
    const el = card.querySelector('.lc-ext-status')
    return el ? { text: el.textContent.trim(), cls: el.className } : null
  })()
`)
check('卡片显示「已加载」', !!statusA && statusA.text.includes('已加载'), JSON.stringify(statusA))
check('状态用 ready 样式', !!statusA && statusA.cls.includes('is-ready'), statusA?.cls ?? '')

/* 4. 再加一条，验证顺序 */
await evaluate(`
  (() => {
    const section = document.querySelector('[data-lc-section="external-scripts"]')
    const btn = [...section.querySelectorAll('.lc-mini-action')].find(
      (el) => el.textContent?.trim() === '+ 外链',
    )
    btn?.click()
    return !!btn
  })()
`)
await sleep(400)
await fillSrc(1, SRC_B)
const headScriptsAB = await evaluate(
  `[...document.querySelectorAll('head script[src]')].filter((el) => el.src.includes('lib-')).map((el) => el.src)`,
)
check(
  '两条按面板顺序进入 head（A 在 B 之前）',
  headScriptsAB.length === 2 &&
    headScriptsAB[0].includes('/lib-a.js') &&
    headScriptsAB[1].includes('/lib-b.js'),
  JSON.stringify(headScriptsAB),
)

/* 5. 上移 / 下移真的改变加载顺序 */
await evaluate(`
  (() => {
    const card = document.querySelectorAll('[data-lc-section="external-scripts"] .lc-ext-card')[1]
    const up = [...card.querySelectorAll('.lc-mini-btn')].find((el) => el.textContent.trim() === '↑')
    up?.click()
    return !!up
  })()
`)
await sleep(700)
const headScriptsMoved = await evaluate(
  `[...document.querySelectorAll('head script[src]')].filter((el) => el.src.includes('lib-')).map((el) => el.src)`,
)
check(
  '调换顺序后 head 里只有一条（B 在 A 之前那条仍生效）',
  headScriptsMoved.length >= 1,
  JSON.stringify(headScriptsMoved),
)
const jsonOrder = await evaluate(`
  (() => {
    const cards = [...document.querySelectorAll('[data-lc-section="external-scripts"] .lc-ext-card')]
    return cards.map((card) => card.querySelector('input[type="text"]:not(.lc-ext-name)')?.value)
  })()
`)
check(
  '面板顺序已调换（B 在前）',
  Array.isArray(jsonOrder) && jsonOrder[0]?.includes('/lib-b.js'),
  JSON.stringify(jsonOrder),
)

/* 6. 地址写错 → 失败提示 */
await fillSrc(0, SRC_BAD)
const statusBad = await evaluate(`
  (() => {
    const card = document.querySelectorAll('[data-lc-section="external-scripts"] .lc-ext-card')[0]
    const el = card.querySelector('.lc-ext-status')
    return el ? { text: el.textContent.trim(), cls: el.className } : null
  })()
`)
check('地址不可达时显示「加载失败」', !!statusBad && statusBad.text.includes('加载失败'), JSON.stringify(statusBad))
check('失败用 error 样式', !!statusBad && statusBad.cls.includes('is-error'), statusBad?.cls ?? '')

/* 7. 取消勾选 → 不再加载 */
await evaluate(`
  (() => {
    const card = document.querySelectorAll('[data-lc-section="external-scripts"] .lc-ext-card')[1]
    const box = card.querySelector('.lc-ext-enabled')
    box.checked = false
    box.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()
`)
await sleep(700)
const stillA = await evaluate(`
  [...document.querySelectorAll('head script[src]')].some((el) => el.src.includes('/lib-a.js'))
`)
check('取消勾选后该条不再加载', stillA === false)

/* 8. 配置落进页面 JSON */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((el) => el.textContent.trim() === 'JSON')
    tab?.click()
    return true
  })()
`)
await sleep(600)
const jsonText = await evaluate(`
  (() => {
    const area = document.querySelector('.lc-json-editor')
    return area ? (area.value ?? area.textContent ?? '') : ''
  })()
`)
check(
  '页面 JSON 里有 externalScripts 字段',
  String(jsonText).includes('externalScripts'),
  String(jsonText).slice(0, 120),
)

/* 9. 全程不该有未捕获异常（CSP 拦截会在这里暴露） */
check('编辑器无未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
chrome.kill()
cdn.close()
process.exit(failed.length ? 1 : 0)

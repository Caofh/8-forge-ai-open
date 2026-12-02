/**
 * 在真实浏览器里验证「基座两层路径」的诊断 UI。
 *
 * 复现用户的真实状态：基座 = { titleMain: 888 }，新建一个基座数据源、
 * 把它的「基座取值路径」填成 main-data（不存在），标题模块主标题绑定到它。
 *
 * 检查点：
 *  1. 绑定面板里出现红色「数据源自身没取到数据」，并点名是哪个数据源；
 *  2. 数据源卡片显示「路径没命中 + 基座现有字段」；
 *  3. 画布上出现提示条（不是静默空白）；
 *  4. 把基座源路径清空后，提示消失、绑定取到 888。
 *
 * 用法：node scripts/lowcode-verify-base-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9455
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
    pageErrors.push(msg.params.exceptionDetails.text)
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
await sleep(3500)

/* 进入 AI 低代码 */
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

/* 切到「页面设置 → 页面」，写入基座数据 */
const wroteBase = await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('页面设置'))
    scope?.click()
    return !!scope
  })()
`)
await sleep(600)

/* 通过工具箱里的「一键生成示例页」拿到一个真实模块，再手工改造成基座场景 */
const sampleOk = await evaluate(`
  (() => {
    const btn = document.querySelector('.lc-canvas-sample-btn')
    btn?.click()
    return !!btn
  })()
`)
await sleep(1200)

/* 直接改内存里的页面对象：注入基座 + 建一个错误的基座源 + 绑定标题 */
const injected = await evaluate(`
  (() => {
    // Vue 3 生产构建不会把组件实例挂到元素上，这里用画布 DOM 反推：
    // 通过点击画布模块让面板选中它，再走工具箱写入数据。
    // 更稳的办法：直接操作 localStorage 里的页面？页面走 IPC，不可用。
    // 所以退一步用 UI 操作完成：
    //   1) 在「页面设置 → 页面」里填基座 JSON
    //   2) 在「页面设置 → 数据源」里加一个基座源并填错路径
    //   3) 选中标题模块，把主标题绑定到那个基座源
    // 这里没法一次做完，拆成后续几步用 DOM 操作。
    return 'ui-steps'
  })()
`)

/*
 * 步骤 1：写入基座数据 { titleMain: 888 }。
 *
 * 「页面 → 基座数据」现在是 Monaco 编辑器（不再是一个 textarea），脚本没法像
 * 以前那样直接 set textarea.value —— Monaco 的输入走它自己的 native 通道。
 * 所以这里改走「JSON」页签：整份页面 JSON 仍然是 textarea，写入 baseData
 * 再点「应用」效果完全一样，而且更贴近「一次改多处」的真实用法。
 */
await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
    scope?.click()
    return !!scope
  })()
`)
await sleep(600)
const baseWrite = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
await sleep(700)
await evaluate(`
  (() => {
    const area = document.querySelector('.lc-inspector-body .lc-json-editor.is-fill')
    if (!area) return 'no-json-editor'
    const page = JSON.parse(area.value)
    page.baseData = { titleMain: 888 }
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(area, JSON.stringify(page, null, 2))
    area.dispatchEvent(new Event('input', { bubbles: true }))
    return 'ok'
  })()
`)
await sleep(400)
const applied = await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('.lc-inspector-body button')].find((b) => b.textContent?.trim() === '应用')
    btn?.click()
    return !!btn
  })()
`)
check('写入基座数据 { titleMain: 888 }', baseWrite && applied, `${baseWrite} / ${applied}`)
await sleep(800)

/* 步骤 2：数据源页签 → + 基座 → 把路径填成 main-data */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '数据源')
    tab?.click()
    return !!tab
  })()
`)
await sleep(600)
const addedBase = await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('.lc-inspector-body button')].find((b) => b.textContent?.trim() === '+ 基座')
    btn?.click()
    return !!btn
  })()
`)
await sleep(700)
const pathWritten = await evaluate(`
  (() => {
    const inputs = [...document.querySelectorAll('.lc-source-card input[type="text"]')]
    // 基座卡片里那个「基座取值路径」是 text 输入框，且卡片只有它一个 text input
    const card = [...document.querySelectorAll('.lc-source-card')].find((c) => c.innerText.includes('基座'))
    if (!card) return 'no-card'
    const input = card.querySelector('input[type="text"]:not(.lc-source-name)')
    if (!input) return 'no-input'
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, 'main-data')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return 'ok'
  })()
`)
check('新增基座数据源', addedBase, String(addedBase))
check('把基座源路径填成不存在的 main-data', pathWritten === 'ok', String(pathWritten))
await sleep(1200)

/* 步骤 3：选中画布上的标题模块，把主标题绑定到基座源 */
const pickHeading = `
  (() => {
    const heading = [...document.querySelectorAll('.lc-block')].find(
      (b) => b.querySelector('[data-lc-el="heading.main"]'),
    )
    if (!heading) return 'no-heading-block'
    heading.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return 'ok'
  })()
`
const selectedHeading = await evaluate(pickHeading)
check('画布上选中标题模块', selectedHeading === 'ok', selectedHeading)
await sleep(800)

const bound = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    if (!body) return 'no-body'
    // 「主标题」那个属性块里的链条按钮
    const field = [...body.querySelectorAll('.lc-field')].find(
      (f) => f.querySelector('.lc-field-label')?.textContent?.trim() === '主标题',
    )
    if (!field) return 'no-field'
    const bindBtn = field.querySelector('.lc-field-bind')
    if (!bindBtn) return 'no-bind-btn'
    bindBtn.click()
    return 'ok'
  })()
`)
check('点主标题的链条开启绑定', bound === 'ok', bound)
await sleep(700)

/* 绑定面板里选基座源 */
const sourcePicked = await evaluate(`
  (() => {
    const box = document.querySelector('.lc-binding')
    if (!box) return 'no-binding-box'
    const select = box.querySelector('select')
    if (!select) return 'no-select'
    // 注意：第一个选项是「页面基座（直接读 baseData…）」，它也含「基座」两个字，
    // 但 value 是空串。这里要选的是**真正新增的那张基座数据源卡片**（value=数据源 id）。
    const option = [...select.options].find((o) => o.value && o.textContent.includes('基座'))
    if (!option) return 'no-base-option'
    select.value = option.value
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return option.textContent.trim()
  })()
`)
check('绑定面板选中基座数据源', sourcePicked !== 'no-binding-box' && sourcePicked !== 'no-select' && sourcePicked !== 'no-base-option', sourcePicked)
await sleep(700)

/* 填模块这一层的路径 */
const blockPath = await evaluate(`
  (() => {
    const box = document.querySelector('.lc-binding')
    if (!box) return 'no-binding-box'
    const input = box.querySelector('input[type="text"]')
    if (!input) return 'no-input'
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, 'titleMain')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return 'ok'
  })()
`)
check('模块绑定路径填 titleMain', blockPath === 'ok', blockPath)
await sleep(1300)

/*
 * 再点一次同一个模块。
 * 这一步同时验证刚修的那个 bug：停在「页面设置」时点已选中的模块，
 * 右栏必须切回「模块属性」。脚本走到这里时右栏可能还在数据源页签。
 */
await evaluate(pickHeading)
await sleep(900)

const panelText = await evaluate(`document.querySelector('.lc-inspector-body')?.innerText || ''`)
check(
  '绑定面板点明「是数据源本身没取到」',
  panelText.includes('自身没取到数据'),
  panelText.match(/数据源「[^」]+」自身没取到数据[^\n]*/)?.[0] || '(未找到)',
)
check(
  '提示里带上了基座现有字段',
  panelText.includes('基座现有字段') && panelText.includes('titleMain'),
  panelText.match(/取值路径[^\n]*基座现有字段[^\n]*/)?.[0] || '(未找到)',
)

const canvasNotice = await evaluate(
  `document.querySelector('.lc-block-notice')?.innerText || ''`,
)
check('画布上出现提示条（不是静默空白）', canvasNotice.length > 0, canvasNotice.slice(0, 60))

/*
 * 数据源页签里的卡片提示。
 *
 * 「页面设置」现在一律回到第一个子页签（页面），所以必须显式点「数据源」——
 * 以前靠子页签记忆恰好停在数据源，那是被去掉的行为，不能继续依赖。
 */
const dataTabNotice = await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('页面设置'))
    btn?.click()
    return true
  })()
`)
await sleep(500)
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '数据源')
    tab?.click()
    return !!tab
  })()
`)
await sleep(600)
const dataText = await evaluate(`document.querySelector('.lc-inspector-body')?.innerText || ''`)
check(
  '数据源卡片也给出路径提示',
  dataText.includes('没有命中'),
  dataText.match(/[^\n]*没有命中[^\n]*/)?.[0] || '(未找到)',
)

/* 修正：把基座源路径清空 → 应取到 888 */
const fixed = await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
    scope?.click()
    return !!scope
  })()
`)
await sleep(500)
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '数据源')
    tab?.click()
    return !!tab
  })()
`)
await sleep(600)
const cleared = await evaluate(`
  (() => {
    const card = [...document.querySelectorAll('.lc-source-card')].find((c) => c.innerText.includes('基座'))
    if (!card) return 'no-card'
    const input = card.querySelector('input[type="text"]:not(.lc-source-name)')
    if (!input) return 'no-input'
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, '')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return 'ok'
  })()
`)
check('把基座源路径清空', cleared === 'ok', cleared)
await sleep(1500)

const afterText = await evaluate(`document.querySelector('.lc-inspector-body')?.innerText || ''`)
const headingText = await evaluate(
  `document.querySelector('[data-lc-el="heading.main"]')?.innerText || ''`,
)
check('修正后不再提示「自身没取到数据」', !afterText.includes('自身没取到数据'))
check('修正后画布标题显示基座里的 888', headingText.trim() === '888', headingText.trim())

check('无页面异常', pageErrors.length === 0, pageErrors.join(' | '))

const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)
ws.close()
chrome.kill()
process.exit(pass === results.length ? 0 : 1)

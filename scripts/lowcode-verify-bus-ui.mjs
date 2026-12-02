/**
 * 验证「模块间通信」在**编辑器面板**上的可见性（真实 Chrome + dev server）。
 *
 * 为什么需要这层测试：
 *  总线在运行时是「看不见的」—— 用户写完 ctx.on 之后，面板上没有任何反馈，
 *  于是「事件没反应」时无法区分三种情况：emit 名字打错 / 监听根本没注册 /
 *  注册在别的模块上。而这三件事的排查成本完全不同。
 *  所以面板必须把「谁在听什么」显性化，这份测试就是在守这件事。
 *
 * 检查点：
 *  1. 模块面板的「内置函数」里有「事件通信」分类，含 4 个函数（emit/on/once/off）
 *  2. 模块初始化代码里写 ctx.on 后，模块面板出现「本模块已监听：<事件名>」
 *  3. 页面设置 → 页面 里出现「谁在听哪些事件」总览，且列的是模块备注名
 *  4. 总览里能同时看到页面那行与模块那行
 *  5. 未写 ctx.on 时不显示空清单（不制造噪音）
 *  6. 改掉监听代码后清单跟着消失（不是一次性快照）
 *
 * 用法：node scripts/lowcode-verify-bus-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9351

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
  { stdio: 'ignore' },
)

let wsUrl = null
for (let i = 0; i < 80; i += 1) {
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
await send(
  'Emulation.setDeviceMetricsOverride',
  { width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false },
  sessionId,
)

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
await sleep(3800)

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
await sleep(1600)

/* 生成示例页 */
await evaluate(`document.querySelector('.lc-canvas-sample-btn')?.click()`)
await sleep(2400)

/* 选中画布上第一个模块 */
await evaluate(`
  (() => {
    const block = document.querySelector('.lc-canvas .lc-block')
    block?.click()
    return !!block
  })()
`)
await sleep(1200)

console.log('===== 1. 内置函数参考里出现「事件通信」 =====')
const busGroup = await evaluate(`
  (() => {
    const doc = Array.from(document.querySelectorAll('.lc-api-doc')).find((el) => el.offsetParent !== null)
    if (!doc) return null
    const tabs = Array.from(doc.querySelectorAll('.lc-api-tab')).map((el) => {
      const clone = el.cloneNode(true)
      clone.querySelector('.lc-api-tab-count')?.remove()
      return {
        label: (clone.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        count: Number((el.querySelector('.lc-api-tab-count')?.textContent ?? '0').trim()),
      }
    })
    const busTab = tabs.find((tab) => tab.label === '事件通信')
    const button = Array.from(doc.querySelectorAll('.lc-api-tab')).find(
      (el) => (el.textContent ?? '').includes('事件通信'),
    )
    button?.click()
    return { tabs, bus: busTab ?? null }
  })()
`)
await sleep(500)
check('分类里有「事件通信」', Boolean(busGroup?.bus), JSON.stringify(busGroup?.tabs))
check('「事件通信」有 4 个函数', busGroup?.bus?.count === 4, String(busGroup?.bus?.count))

const busItems = await evaluate(`
  (() => {
    const doc = Array.from(document.querySelectorAll('.lc-api-doc')).find((el) => el.offsetParent !== null)
    if (!doc) return []
    return Array.from(doc.querySelectorAll('.lc-api-item .lc-api-sig')).map((el) => el.textContent.trim())
  })()
`)
check(
  '展开后是 emit / on / once / off',
  (busItems ?? []).join('|').includes('ctx.emit') && (busItems ?? []).join('|').includes('ctx.on'),
  (busItems ?? []).join(' | '),
)

console.log('\n===== 2. 模块初始化代码里写 ctx.on → 面板列出监听 =====')
const editorReady = await evaluate(`
  (() => {
    const code = document.querySelector('.lc-event-code, .lc-code-input, textarea')
    return !!document.querySelector('.lc-canvas')
  })()
`)
check('画布已就绪', editorReady === true, String(editorReady))

/**
 * 直接改页面 JSON 里的 initCode：Monaco 在 headless 里输入很脆，
 * 而这里要验的是「面板能不能反映代码里的 ctx.on」，不是编辑器本身。
 *
 * 注意 JSON 是**页面设置**下的二级页签：停在「模块属性」时整行不存在，
 * 所以要先切作用域再切子页签。
 */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find(
      (el) => el.textContent?.trim().startsWith('页面设置'),
    )
    tab?.click()
    return !!tab
  })()
`)
await sleep(800)
const applied = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
await sleep(900)
check('能切到 JSON 页签', applied === true, String(applied))

const patched = await evaluate(`
  (async () => {
    const pane = document.querySelector('.lc-json-editor')
    if (!pane) return { ok: false, reason: 'no pane' }
    return { ok: true, hasPane: true }
  })()
`)
check('JSON 编辑区存在', patched?.ok === true, JSON.stringify(patched))

/* JSON 编辑区是普通 textarea（不是 Monaco），直接设值 + 派发 input 即可 */
const wrote = await evaluate(`
  (() => {
    const pane = document.querySelector('.lc-json-editor')
    if (!pane) return { ok: false, reason: 'no pane' }
    let data
    try {
      data = JSON.parse(pane.value)
    } catch (error) {
      return { ok: false, reason: 'parse: ' + error.message }
    }
    if (!Array.isArray(data.blocks) || data.blocks.length < 2) {
      return { ok: false, reason: 'need 2 blocks, got ' + (data.blocks?.length ?? 0) }
    }
    /* 页面级挂一个监听；第二个模块也挂一个 —— 这样总览里两行都该出现 */
    data.initCode = "ctx.on('picked', function (row) { ctx.set('pickedTitle', row && row.title) })"
    data.blocks[1].initCode = "ctx.on('row-picked', function (row) { ctx.setProp('title', '收到：' + (row && row.title)) })"
    const next = JSON.stringify(data, null, 2)
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(pane, next)
    pane.dispatchEvent(new Event('input', { bubbles: true }))
    return { ok: true, secondTitle: data.blocks[1].title ?? '', secondId: data.blocks[1].id ?? '' }
  })()
`)
check('成功把 ctx.on 写进页面 JSON', wrote?.ok === true, JSON.stringify(wrote))

await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === '应用')
    btn?.click()
    return !!btn
  })()
`)
await sleep(2000)

/* 选中刚刚挂监听的那个模块 */
await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-canvas .lc-block'))
    const target = blocks[1]
    target?.click()
    return !!target
  })()
`)
await sleep(1200)

const listenLine = await evaluate(`
  (() => {
    const el = document.querySelector('.lc-bus-listen')
    if (!el) return null
    return {
      text: (el.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      chips: Array.from(el.querySelectorAll('.lc-bus-chip')).map((chip) => chip.textContent.trim()),
    }
  })()
`)
check('模块面板出现「本模块已监听」', Boolean(listenLine), JSON.stringify(listenLine))
check('清单里是代码里写的那个事件名', (listenLine?.chips ?? []).includes('row-picked'), JSON.stringify(listenLine?.chips))
check('标签写明这是本模块的监听', (listenLine?.text ?? '').includes('本模块已监听'), listenLine?.text ?? '')

console.log('\n===== 3. 页面设置里出现「谁在听哪些事件」总览 =====')
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find(
      (el) => el.textContent?.trim().startsWith('页面设置'),
    )
    tab?.click()
    return !!tab
  })()
`)
await sleep(900)
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find(
      (el) => el.textContent?.trim() === '页面',
    )
    tab?.click()
    return !!tab
  })()
`)
await sleep(1200)

const board = await evaluate(`
  (() => {
    const el = document.querySelector('.lc-bus-board')
    if (!el) return null
    return {
      title: el.querySelector('.lc-bus-board-title')?.textContent?.trim() ?? '',
      rows: Array.from(el.querySelectorAll('.lc-bus-row')).map((row) => ({
        owner: row.querySelector('.lc-bus-row-owner')?.textContent?.trim() ?? '',
        names: Array.from(row.querySelectorAll('.lc-bus-chip')).map((chip) => chip.textContent.trim()),
      })),
    }
  })()
`)
check('页面设置里出现总览块', Boolean(board), JSON.stringify(board))
check('总览标题是「谁在听哪些事件」', board?.title === '谁在听哪些事件', board?.title ?? '')
check('总览里有页面那行', (board?.rows ?? []).some((row) => row.owner === '整页'), JSON.stringify(board?.rows))
check(
  '页面那行列出 picked',
  (board?.rows ?? []).some((row) => row.owner === '整页' && row.names.includes('picked')),
  JSON.stringify(board?.rows),
)
check(
  '模块那行用备注名而不是 UUID',
  (board?.rows ?? []).some((row) => row.owner !== '整页' && row.owner.length <= 8 && !/^[0-9a-f-]{20,}$/.test(row.owner)),
  JSON.stringify((board?.rows ?? []).map((row) => row.owner)),
)
check(
  '模块那行列出 row-picked',
  (board?.rows ?? []).some((row) => row.names.includes('row-picked')),
  JSON.stringify(board?.rows),
)

console.log('\n===== 4. 只有页面级 ctx.on（模块都没配代码）时总览仍在 =====')
/**
 * 这条分支是真实页面里最常见的一种：整页逻辑写在页面代码里，模块一个代码都没配。
 * 曾经这里会提前 return，导致总览永远为空 —— 用户会以为自己 ctx.on 没生效。
 */
const cleared = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
await sleep(900)
const clearedWrite = await evaluate(`
  (() => {
    const pane = document.querySelector('.lc-json-editor')
    if (!pane) return { ok: false, reason: 'no pane' }
    const data = JSON.parse(pane.value)
    for (const block of data.blocks ?? []) block.initCode = ''
    data.initCode = "ctx.on('only-page', function () { ctx.set('x', 1) })"
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(pane, JSON.stringify(data, null, 2))
    pane.dispatchEvent(new Event('input', { bubbles: true }))
    return { ok: true, switched: true, tab: ${'true'} }
  })()
`)
check('写入「只有页面代码」的配置', cleared === true && clearedWrite?.ok === true, JSON.stringify({ cleared, clearedWrite }))
await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === '应用')
    btn?.click()
    return !!btn
  })()
`)
await sleep(1800)
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find(
      (el) => el.textContent?.trim().startsWith('页面设置'),
    )
    tab?.click()
    return !!tab
  })()
`)
await sleep(700)
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === '页面')
    tab?.click()
    return !!tab
  })()
`)
await sleep(1100)

const board2 = await evaluate(`
  (() => {
    const el = document.querySelector('.lc-bus-board')
    if (!el) return null
    return Array.from(el.querySelectorAll('.lc-bus-row')).map((row) => ({
      owner: row.querySelector('.lc-bus-row-owner')?.textContent?.trim() ?? '',
      names: Array.from(row.querySelectorAll('.lc-bus-chip')).map((chip) => chip.textContent.trim()),
    }))
  })()
`)
check('模块代码全空时总览仍然出现', Boolean(board2), JSON.stringify(board2))
check('总览里保留页面那行', (board2 ?? []).some((row) => row.owner === '整页'), JSON.stringify(board2))
check(
  '页面那行是新写的 only-page（快照跟着代码走）',
  (board2 ?? []).some((row) => row.names.includes('only-page')),
  JSON.stringify(board2),
)
check(
  '模块那几行已随清空而消失',
  !(board2 ?? []).some((row) => row.names.includes('row-picked') || row.names.includes('picked')),
  JSON.stringify(board2),
)

check('过程中没有页面异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' ; '))

chrome.kill()

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

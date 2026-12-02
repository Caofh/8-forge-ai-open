/**
 * 在真实浏览器里验证「未被使用」的数据源标注。
 *
 * 复现用户的真实状态：页面配了三个接口，只有一个列表模块绑定到接口3。
 * 检查点：
 *  1. 接口1 / 接口2 的卡片上出现「未被使用」徽标，接口3 没有；
 *  2. 未被使用的卡片摘要写「未被使用，不参与加载」，而不是「尚未加载」；
 *  3. 卡片整体降到虚线 + 低透明度（视觉上退到背景）；
 *  4. 基座源**不打**这个标（它照样在内存里求值）；
 *  5. 把列表绑定改到接口1 后，徽标跟着迁移。
 *
 * 用法：node scripts/lowcode-verify-usage-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9461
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
    if (msg.error) reject(new Error(msg.error.message))
    else resolve(msg.result)
    return
  }
  if (msg.method) events.push(msg)
})
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params, sessionId }))
  })

const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Page.enable', {}, sessionId)
await send('Runtime.enable', {}, sessionId)
await send('Page.navigate', { url: PAGE_URL }, sessionId)
await sleep(3000)

async function evaluate(expression) {
  const res = await send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
  )
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
  return res.result.value
}

/* 切到 AI 低代码模块 */
await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button, a, [role="tab"]')].find(
      (b) => b.textContent?.trim() === 'AI低代码',
    )
    btn?.click()
    return !!btn
  })()
`)
await sleep(1500)

/* 新建页面，确保是干净状态 */
await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '新建页面')
    btn?.click()
    return !!btn
  })()
`)
await sleep(1200)

/*
 * 用 JSON 页签一次性写入三个接口 + 一个只绑接口3 的列表模块。
 * 走 JSON 是因为这条路径最接近用户的真实配置（也顺带验证 JSON 应用仍可用）。
 */
const seeded = await evaluate(`
  (async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    // 打开页面设置 → JSON
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
    scope?.click()
    await new Promise((r) => setTimeout(r, 400))
    const jsonTab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
    jsonTab?.click()
    await new Promise((r) => setTimeout(r, 600))
    const ta = document.querySelector('.lc-inspector-body textarea')
    if (!ta) return 'no-textarea'
    const current = JSON.parse(ta.value)
    const style = { width:'full', align:'left', marginTop:0, padding:0, background:'transparent', radius:12, border:false }
    current.dataSources = [
      { id:'src-1', name:'接口1', kind:'http', method:'GET', url:'https://example.com/one', headers:{}, path:'', refreshInterval:0 },
      { id:'src-2', name:'接口2', kind:'http', method:'GET', url:'https://example.com/two', headers:{}, path:'', refreshInterval:0 },
      { id:'src-3', name:'接口3', kind:'http', method:'GET', url:'https://example.com/three', headers:{}, path:'', refreshInterval:0 },
      { id:'src-b', name:'基座1', kind:'base', path:'' },
    ]
    current.baseData = { titleMain: 'gg' }
    current.blocks = [{
      id:'blk-list', protocolId:'builtin.list', title:'列表',
      props:{
        title:{ kind:'literal', value:'数据列表' },
        items:{ kind:'binding', sourceId:'src-3', path:'' },
        dense:{ kind:'literal', value:false },
        showIndex:{ kind:'literal', value:true },
      },
      style, visible:true,
    }]
    setter.call(ta, JSON.stringify(current, null, 2))
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 300))
    const applyBtn = [...document.querySelectorAll('.lc-inspector-body button')].find((b) => b.textContent?.trim() === '应用')
    applyBtn?.click()
    return applyBtn ? 'ok' : 'no-apply'
  })()
`)
check('写入三接口 + 基座 + 列表模块', seeded === 'ok', String(seeded))
await sleep(1800)

/* 回到数据源页签看卡片 */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '数据源')
    tab?.click()
    return !!tab
  })()
`)
await sleep(900)

const cards = await evaluate(`
  (() => {
    const list = [...document.querySelectorAll('.lc-source-card')].map((card) => {
      const name = card.querySelector('.lc-source-name')?.value || ''
      const badges = [...card.querySelectorAll('.lc-source-kind')].map((b) => b.textContent.trim())
      return {
        name,
        idle: badges.includes('未被使用'),
        classes: card.className,
        text: card.innerText,
      }
    })
    return list
  })()
`)

check('三接口 + 一基座共四张卡片', cards.length === 4, `${cards.length} 张`)
check('接口1 标了「未被使用」', cards.find((c) => c.name === '接口1')?.idle === true)
check('接口2 标了「未被使用」', cards.find((c) => c.name === '接口2')?.idle === true)
check('接口3 未被标注（它在使用中）', cards.find((c) => c.name === '接口3')?.idle === false)
check('基座1 不标注（内存求值仍然生效）', cards.find((c) => c.name === '基座1')?.idle === false)

const idle1 = cards.find((c) => c.name === '接口1')
check(
  '未使用卡片摘要写明「不参与加载」',
  idle1?.text.includes('不参与加载') === true,
  idle1?.text.split('\n').slice(-1)[0] || '(空)',
)
check('未使用卡片降透明度（虚线 + is-idle）', idle1?.classes.includes('is-idle') === true)

const opaque = await evaluate(`
  (() => {
    const card = [...document.querySelectorAll('.lc-source-card.is-idle')][0]
    if (!card) return null
    return getComputedStyle(card).opacity
  })()
`)
check('未使用卡片 opacity 确实小于 1', Number(opaque) < 1, String(opaque))

/* 把列表绑定改到接口1，标注应当跟着迁移 */
const moved = await evaluate(`
  (async () => {
    const block = document.querySelector('.lc-block')
    block?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 700))
    /* 点模块后右栏会切回「模块属性」作用域，直接找数据源下拉即可 */
    const body = document.querySelector('.lc-inspector-body')
    if (!body) return 'no-body'
    const selects = [...body.querySelectorAll('select')]
    const select = selects.find((s) => [...s.options].some((o) => o.textContent.includes('接口3')))
    if (!select) return 'no-select'
    select.value = 'src-1'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return 'ok'
  })()
`)
check('把列表数据源改成接口1', moved === 'ok', String(moved))
await sleep(1600)

/* 回到「页面设置 → 数据源」看卡片 */
await evaluate(`
  (async () => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
    scope?.click()
    await new Promise((r) => setTimeout(r, 400))
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '数据源')
    tab?.click()
    return true
  })()
`)
await sleep(900)

const cards2 = await evaluate(`
  (() => [...document.querySelectorAll('.lc-source-card')].map((card) => ({
    name: card.querySelector('.lc-source-name')?.value || '',
    idle: [...card.querySelectorAll('.lc-source-kind')].map((b) => b.textContent.trim()).includes('未被使用'),
  })))()
`)
check('换成接口1 后，接口1 不再标注', cards2.find((c) => c.name === '接口1')?.idle === false)
check('换成接口1 后，接口3 变成未被使用', cards2.find((c) => c.name === '接口3')?.idle === true)

/* 无页面异常 */
const errors = await evaluate(`
  (() => {
    const seen = window.__lcErrors || []
    return seen.length
  })()
`)
check('无页面异常', errors === 0, String(errors))

const failed = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
chrome.kill()
process.exit(failed ? 1 : 0)

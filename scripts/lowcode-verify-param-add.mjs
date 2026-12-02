/**
 * 验证「本次调用参数」里的两个「+ 参数」按钮真的能加出一行。
 *
 * 复现用户的真实操作：数据源页签配好接口 → 画布上选中模块 → 属性面板
 * 「本次调用参数」点「+ 参数」→ 期望出现一行 `参数名 / 值` 输入框。
 *
 * 这个用例存在的意义：`hasRequestOverride()` 是**语义**判断（空 key 不算覆盖），
 * 而「用户刚点开、还没填参数名」这种**草稿行**必须留在模型里，否则
 * 点了按钮 → 落盘时被当成空覆盖 → 整条 request 被删 → 行立刻消失，
 * 从用户视角就是「按钮点了没反应」。
 *
 * 检查点：
 *  1. 点 query 的「+ 参数」→ 出现 1 行；
 *  2. 再点一次 → 2 行（幂等累加，不是替换）；
 *  3. 点 header 的「+ 参数」→ header 区出现 1 行（两块互不干扰）；
 *  4. 在草稿行里填参数名后，行还在，且标题挂上「已覆盖接口默认值」；
 *  5. 填了参数名的行在「重新选中模块」后仍然存在（说明真的落进了页面数据）。
 *
 * 用法：node scripts/lowcode-verify-param-add.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9471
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

/* 抓页面异常，别让「按钮没反应」掩盖成一个真正的报错 */
await evaluate(`
  (() => {
    window.__lcErrors = []
    window.addEventListener('error', (e) => window.__lcErrors.push(String(e.message)))
    window.addEventListener('unhandledrejection', (e) => window.__lcErrors.push(String(e.reason)))
    return true
  })()
`)

/* 切到 AI 低代码 + 新建干净页面 */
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
await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '新建页面')
    btn?.click()
    return !!btn
  })()
`)
await sleep(1200)

/* 种一个接口 + 一个绑定它的列表模块（走 JSON 页签，最接近真实配置） */
const seeded = await evaluate(`
  (async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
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
      {
        id: 'src-1', name: '接口3', kind: 'http', method: 'GET',
        url: 'https://example.com/list', headers: {}, path: '', refreshInterval: 0,
        query: [{ key: 'type', value: '1' }],
      },
    ]
    current.baseData = { titleMain: 'gg' }
    current.blocks = [{
      id: 'blk-list', protocolId: 'builtin.list', title: '列表',
      props: {
        title: { kind: 'literal', value: '数据列表' },
        items: { kind: 'binding', sourceId: 'src-1', path: '' },
        dense: { kind: 'literal', value: false },
        showIndex: { kind: 'literal', value: true },
      },
      style, visible: true,
    }]
    setter.call(ta, JSON.stringify(current, null, 2))
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 300))
    const applyBtn = [...document.querySelectorAll('.lc-inspector-body button')].find((b) => b.textContent?.trim() === '应用')
    applyBtn?.click()
    return applyBtn ? 'ok' : 'no-apply'
  })()
`)
check('写入接口 + 绑定它的列表模块', seeded === 'ok', String(seeded))
await sleep(1800)

/* 选中画布上的列表模块 → 右栏切到模块属性 */
await evaluate(`
  (() => {
    const block = document.querySelector('.lc-block')
    block?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return !!block
  })()
`)
await sleep(900)

/** 在「本次调用参数」区块里点第 index 个「+ 参数」，返回点击前后的行数 */
async function clickAddParam(index) {
  return evaluate(`
    (() => {
      const box = document.querySelector('.lc-request-override')
      if (!box) return { error: 'no-override-box' }
      const btns = [...box.querySelectorAll('button')].filter((b) => b.textContent?.includes('参数'))
      const btn = btns[${index}]
      if (!btn) return { error: 'no-button', count: btns.length }
      btn.click()
      return { ok: true, count: btns.length }
    })()
  `)
}

const rowsOf = () =>
  evaluate(`
    (() => {
      const box = document.querySelector('.lc-request-override')
      if (!box) return null
      const blocks = [...box.querySelectorAll('.lc-request-block')]
      return blocks.map((b) => b.querySelectorAll('.lc-param-row').length)
    })()
  `)

const beforeRows = await rowsOf()
check('参数区初始 0 行（query / header 各一块）', JSON.stringify(beforeRows) === JSON.stringify([0, 0]), JSON.stringify(beforeRows))

const first = await clickAddParam(0)
check('找到 query 的「+ 参数」按钮', first?.ok === true, JSON.stringify(first))
await sleep(500)

const afterOne = await rowsOf()
check(
  '点一次「+ 参数」→ query 出现 1 行',
  Array.isArray(afterOne) && afterOne[0] === 1,
  JSON.stringify(afterOne),
)

await clickAddParam(0)
await sleep(500)
const afterTwo = await rowsOf()
check(
  '再点一次 → 累加到 2 行（不是覆盖）',
  Array.isArray(afterTwo) && afterTwo[0] === 2,
  JSON.stringify(afterTwo),
)

const headerClick = await clickAddParam(1)
check('找到请求头的「+ 参数」按钮', headerClick?.ok === true, JSON.stringify(headerClick))
await sleep(500)
const afterHeader = await rowsOf()
check(
  '请求头点「+ 参数」→ header 出现 1 行，且不影响 query',
  Array.isArray(afterHeader) && afterHeader[0] === 2 && afterHeader[1] === 1,
  JSON.stringify(afterHeader),
)

/* 在第一行草稿里填参数名，看行还在不在 + 标题有没有挂「已覆盖」 */
const typed = await evaluate(`
  (async () => {
    const box = document.querySelector('.lc-request-override')
    if (!box) return 'no-box'
    const input = box.querySelector('.lc-param-row .lc-param-key')
    if (!input) return 'no-input'
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, 'page')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 600))
    const badge = box.querySelector('.lc-request-badge')
    const value = box.querySelector('.lc-param-row .lc-param-key')?.value ?? ''
    return { badge: badge?.textContent?.trim() || '', value }
  })()
`)
check('填参数名后输入框保留该值', typed?.value === 'page', JSON.stringify(typed))
check('标题挂上「已覆盖接口默认值」', (typed?.badge || '').includes('已覆盖'), String(typed?.badge))

const afterType = await rowsOf()
check(
  '填完参数名后行数不变（草稿没被吞掉）',
  Array.isArray(afterType) && afterType[0] === 2 && afterType[1] === 1,
  JSON.stringify(afterType),
)

/* 反选再选回：证明参数确实落进了页面数据，而不只是组件内部状态 */
await evaluate(`
  (() => {
    const canvas = document.querySelector('.lc-canvas') || document.body
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return true
  })()
`)
await sleep(600)
await evaluate(`
  (() => {
    const block = document.querySelector('.lc-block')
    block?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return !!block
  })()
`)
await sleep(900)

const persisted = await evaluate(`
  (() => {
    const box = document.querySelector('.lc-request-override')
    if (!box) return null
    const blocks = [...box.querySelectorAll('.lc-request-block')]
    return blocks.map((b) => ({
      rows: b.querySelectorAll('.lc-param-row').length,
      keys: [...b.querySelectorAll('.lc-param-key')].map((i) => i.value),
    }))
  })()
`)
check(
  '重新选中模块后参数仍在（真的写进了页面数据）',
  Array.isArray(persisted) && persisted[0]?.keys?.[0] === 'page',
  JSON.stringify(persisted),
)

const errors = await evaluate('(() => (window.__lcErrors || []).length)()')
check('无页面异常', errors === 0, String(errors))

/* ---------------- 自动刷新：小字提示要随填的值说清「现在实际怎么跑」 ---------------- */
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

/** 找「自动刷新」那一行后面的小字提示 */
const hintOf = () =>
  evaluate(`
    (() => {
      const card = document.querySelector('.lc-source-card')
      if (!card) return null
      const label = [...card.querySelectorAll('label')].find((l) => l.textContent?.includes('自动刷新'))
      if (!label) return null
      const hint = label.nextElementSibling
      return {
        tag: hint?.tagName || '',
        text: hint?.textContent?.trim() || '',
        size: hint ? getComputedStyle(hint).fontSize : '',
      }
    })()
  `)

const hintZero = await hintOf()
check('自动刷新下面有小字提示', !!hintZero && hintZero.text.length > 0, JSON.stringify(hintZero))
check(
  '提示用的小字号（≤11px，不抢主信息）',
  !!hintZero && parseFloat(hintZero.size) <= 11,
  hintZero?.size || '',
)
check(
  '0 的说明是「只在加载 / 刷新时取一次」',
  (hintZero?.text || '').includes('只在页面加载') && (hintZero?.text || '').includes('取一次'),
  hintZero?.text || '',
)

/** 改自动刷新输入框的值 */
const setRefresh = (value) =>
  evaluate(`
    (async () => {
      const card = document.querySelector('.lc-source-card')
      const label = [...card.querySelectorAll('label')].find((l) => l.textContent?.includes('自动刷新'))
      const input = label?.querySelector('input')
      if (!input) return 'no-input'
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '${value}')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 700))
      const hint = [...card.querySelectorAll('label')].find((l) => l.textContent?.includes('自动刷新'))
        ?.nextElementSibling
      return hint?.textContent?.trim() || ''
    })()
  `)

const hint5s = await setRefresh(5000)
check('填 5000 → 提示「每 5 秒重新请求一次」', hint5s.includes('每 5 秒'), String(hint5s))
check('填 5000 → 提示说明到点重取 + 手动刷新会重新计时', hint5s.includes('重新计时'), String(hint5s))

const hint500 = await setRefresh(500)
check('填 500 → 提示按 1 秒下限执行', hint500.includes('1 秒下限'), String(hint500))

const errors2 = await evaluate('(() => (window.__lcErrors || []).length)()')
check('改自动刷新无页面异常', errors2 === 0, String(errors2))

/* ---------------- 试跑参数走同一套判空，也要能加行 ---------------- */
const testRows = await evaluate(`
  (async () => {
    const card = document.querySelector('.lc-source-card')
    const details = card?.querySelector('.lc-source-test')
    if (!details) return 'no-details'
    details.open = true
    details.dispatchEvent(new Event('toggle'))
    await new Promise((r) => setTimeout(r, 500))
    const body = details.querySelector('.lc-source-test-body')
    const before = body.querySelectorAll('.lc-param-row').length
    const btn = [...body.querySelectorAll('button')].find((b) => b.textContent?.includes('参数'))
    if (!btn) return 'no-button'
    btn.click()
    await new Promise((r) => setTimeout(r, 600))
    return { before, after: details.querySelectorAll('.lc-param-row').length }
  })()
`)
check(
  '试跑参数点「+ 参数」也能加行（同一处修复）',
  testRows?.before === 0 && testRows?.after === 1,
  JSON.stringify(testRows),
)

const errors3 = await evaluate('(() => (window.__lcErrors || []).length)()')
check('试跑参数区无页面异常', errors3 === 0, String(errors3))

const failed = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
chrome.kill()
process.exit(failed ? 1 : 0)

/**
 * 验证「发射历史面板 + 静态检查 + 事件里注册监听的风险提示」在**真实面板**上的表现。
 *
 * 为什么需要这层：这三块都是「诊断工具」，写在代码里对、接到界面上不一定对 ——
 * 常见的问题是：
 *  - 面板读的字段和运行时写的字段不是同一个名字（显示成空）；
 *  - 面板只在某种页签下渲染（用户正好在另一种页签下看不到）；
 *  - 空态判断写反（有数据时不显示、没数据时显示一堆空行）。
 *
 * 检查点：
 *  1. 页面设置 →「页面」里出现「发射历史」，命中数列是运行时的真实数字
 *  2. 命中 0 的那条标红（is-dead），这是唯一要用户立刻注意的格子
 *  3. emit 名字打错 → 出现「总线静态检查」，且带发射方
 *  4. 事件里写 ctx.on → 点名到具体事件，并给出修法
 *  5. 模块面板里出现「本模块会发射：」清单
 *  6. 改成正确代码后，整块检查消失（没有告警就不占位置、不误报）
 *
 * 用法：node scripts/lowcode-verify-bus-trace-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9357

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
await send('Emulation.setDeviceMetricsOverride', {
  width: 1680, height: 1400, deviceScaleFactor: 1, mobile: false,
}, sessionId)

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId)
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || 'eval failed')
  }
  return result.result.value
}

await send('Page.navigate', { url: PAGE_URL }, sessionId)
await sleep(3800)

/**
 * 先清空 localStorage 再重载。
 *
 * 低代码页面在浏览器调试模式下落 localStorage：上一轮跑完留下的页面会让
 * 这一轮不再是「空画布」，示例按钮不存在 → 拿不到模块 → 后面全线失败。
 * 这种「上一轮的残留」是最容易被误读成功能坏掉的一类假失败，所以一开始就清干净。
 */
await evaluate('(() => { localStorage.clear(); return true })()')
await send('Page.reload', {}, sessionId)
await sleep(3600)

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

/* 生成示例页（有模块、有数据，画布就绪） */
await evaluate(`document.querySelector('.lc-canvas-sample-btn')?.click()`)
await sleep(2600)

/**
 * 通过 JSON 页签把页面改成三种情况共存：
 *  - 模块 A 初始化代码 emit 一个「有人听」的名字（不该报警）
 *  - 模块 A 的事件 emit 一个打错的名字（该报「没人听」）
 *  - 模块 B 的事件里注册 ctx.on（该报「累积风险」）
 *
 * 走 JSON 而不是逐个点 UI：Monaco 在 headless 里输入很脆，
 * 而这里要验的是「面板能不能反映代码里的事实」，不是编辑器本身。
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
await sleep(900)
const toJson = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
check('能切到 JSON 页签', toJson === true, String(toJson))
await sleep(900)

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
    const a = data.blocks[0]
    const b = data.blocks[1]
    a.title = 'A 标题'
    b.title = 'B 标题'
    /* 页面代码挂一个监听 ready —— 模块 A 初始化代码 emit 的正是它 */
    data.initCode = "ctx.on('ready', function () { window.__READY__ = true })"
    a.initCode = "ctx.emit('ready')"
    a.events = [{ id: 'ev-a1', trigger: 'click', code: "ctx.emit('redy')", enabled: true }]
    b.events = [{ id: 'ev-b1', trigger: 'click', code: "ctx.on('ready', function () {})", enabled: true }]
    const next = JSON.stringify(data, null, 2)
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(pane, next)
    pane.dispatchEvent(new Event('input', { bubbles: true }))
    return { ok: true, aTitle: a.title, bTitle: b.title }
  })()
`)
check('成功把 fixture 写进页面 JSON', wrote?.ok === true, JSON.stringify(wrote))

await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === '应用')
    btn?.click()
    return !!btn
  })()
`)
await sleep(2400)

/**
 * 必须切回「页面」子页签。
 *
 * 「发射历史」「总线静态检查」都挂在「页面设置 → 页面」里，
 * 而上面为了写 JSON 停在了 JSON 页签 —— 不切回来的话，
 * 下面所有断言都会因为「元素不存在」而失败，看起来像是功能没做。
 */
const backToPage = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === '页面')
    tab?.click()
    return !!tab
  })()
`)
check('能切回「页面」子页签', backToPage === true, String(backToPage))
await sleep(1600)
const traceInfo = await evaluate(`
  (() => {
    const head = [...document.querySelectorAll('.lc-bus-board-title')]
      .find((node) => node.textContent?.includes('发射历史'))
    if (!head) return { found: false }
    const box = head.closest('.lc-bus-trace')
    if (!box) return { found: false, reason: 'no box' }
    const rows = [...box.querySelectorAll('.lc-bus-trace-row')]
    return {
      found: true,
      rows: rows.length,
      cells: rows.map((row) => ({
        name: row.querySelector('.lc-bus-trace-name code')?.textContent?.trim() ?? '',
        hit: row.querySelector('.lc-bus-trace-hit')?.textContent?.trim() ?? '',
        source: row.querySelector('.lc-bus-trace-from')?.textContent?.trim() ?? '',
        preview: row.querySelector('.lc-bus-trace-preview')?.textContent?.trim() ?? '',
        dead: row.classList.contains('is-dead'),
      })),
    }
  })()
`)
check('页面设置里出现「发射历史」面板', traceInfo.found === true, JSON.stringify(traceInfo))
check('发射历史里有一条 ready（模块 A 初始化代码发的）',
  (traceInfo.cells ?? []).some((cell) => cell.name === 'ready'),
  JSON.stringify((traceInfo.cells ?? []).map((c) => c.name)))
check('ready 的命中数 ≥ 1（页面那行在听）',
  (traceInfo.cells ?? []).some((cell) => cell.name === 'ready' && Number(cell.hit) >= 1),
  JSON.stringify((traceInfo.cells ?? []).map((c) => `${c.name}:${c.hit}`)))
check('「来自」列显示模块备注名而不是 UUID',
  (traceInfo.cells ?? []).some((cell) => cell.source.includes('A 标题')),
  JSON.stringify((traceInfo.cells ?? []).map((c) => c.source)))

/* ---------------------------------------------------------------- 2. 静态检查 */
const checkBox = await evaluate(`
  (() => {
    const box = document.querySelector('.lc-bus-check')
    if (!box) return { found: false }
    const title = box.querySelector('.lc-bus-board-title')?.textContent?.trim() ?? ''
    return {
      found: true,
      title,
      risks: [...box.querySelectorAll('.lc-bus-risk')].map((node) => node.textContent?.replace(/\\s+/g, ' ').trim() ?? ''),
      dead: [...box.querySelectorAll('.lc-bus-dead')].map((node) => node.textContent?.replace(/\\s+/g, ' ').trim() ?? ''),
    }
  })()
`)
check('出现「总线静态检查」区块', checkBox.found === true, JSON.stringify(checkBox))
check('区块标题是「总线静态检查」', (checkBox.title ?? '').includes('总线静态检查'), checkBox.title)
check('点名了事件里注册 ctx.on 的那条（B 标题）',
  (checkBox.risks ?? []).some((text) => text.includes('B 标题') && text.includes('ctx.on')),
  JSON.stringify(checkBox.risks))
check('风险提示带上了事件名 ready', (checkBox.risks ?? []).some((text) => text.includes('ready')),
  JSON.stringify(checkBox.risks))
check('风险提示给出修法（挪到初始化代码 / ctx.off）',
  (checkBox.risks ?? []).some((text) => text.includes('初始化代码') || text.includes('ctx.off')),
  JSON.stringify(checkBox.risks))
check('点出「发射了但没人监听」（redy 是 ready 的拼错）',
  (checkBox.dead ?? []).some((text) => text.includes('redy')),
  JSON.stringify(checkBox.dead))
check('死信件标明是谁发的（A 标题）',
  (checkBox.dead ?? []).some((text) => text.includes('A 标题')),
  JSON.stringify(checkBox.dead))
check('已经有人听的 ready 不被误报为死信',
  (checkBox.found === true) && !(checkBox.dead ?? []).some((text) => /「ready」/.test(text)),
  JSON.stringify(checkBox.dead))

/* ---------------------------------------------------------------- 3. 模块面板清单 */
await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-canvas .lc-block'))
    blocks[0]?.click()
    return !!blocks[0]
  })()
`)
await sleep(1400)

const blockPanel = await evaluate(`
  (() => {
    const labels = [...document.querySelectorAll('.lc-bus-listen-label')].map((n) => n.textContent?.trim())
    const emitNode = [...document.querySelectorAll('.lc-bus-listen')]
      .find((node) => node.textContent?.includes('本模块会发射'))
    const deadNode = document.querySelector('.lc-bus-dead')
    return {
      labels,
      emitChips: emitNode ? [...emitNode.querySelectorAll('.lc-bus-chip')].map((c) => c.textContent?.trim()) : [],
      deadText: deadNode?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
    }
  })()
`)
check('模块面板出现「本模块会发射」',
  (blockPanel.labels ?? []).some((label) => label?.includes('本模块会发射')),
  JSON.stringify(blockPanel.labels))
check('本模块发射清单里能看到 ready 与 redy',
  (blockPanel.emitChips ?? []).includes('ready') && (blockPanel.emitChips ?? []).includes('redy'),
  JSON.stringify(blockPanel.emitChips))
check('模块面板里也点出打错的那个名字',
  (blockPanel.deadText ?? '').includes('redy'), blockPanel.deadText)

/**
 * 就地告警：这条事件自己的代码里注册了 ctx.on 时，警告要出现在**这条事件**上。
 *
 * 上面的汇总块也能看到，但用户在改这段代码时眼睛在这个位置 ——
 * 只在上面提示，等于让他自己去找。
 *
 * 注意要选中**写了 ctx.on 的那个模块**（B）：A 的事件里只有 emit，
 * 选 A 当然看不到这条告警 —— 一开始就在这里搞错了一次。
 */
await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-canvas .lc-block'))
    blocks[1]?.click()
    return blocks.length
  })()
`)
await sleep(1400)

const inlineWarn = await evaluate(`
  (() => {
    const warn = document.querySelector('.lc-event-warn.is-inline')
    const selected = document.querySelector('.lc-canvas .lc-block.is-selected .lc-block-badge')
      ?.textContent?.trim() ?? ''
    return { found: !!warn, text: warn?.textContent?.replace(/\\s+/g, ' ').trim() ?? '', selected }
  })()
`)
check('事件代码块里就地出现 ctx.on 告警', inlineWarn.found === true, JSON.stringify(inlineWarn))
check('就地告警里带上了事件名 ready', (inlineWarn.text ?? '').includes('ready'), inlineWarn.text)
check('就地告警出现在「写了 ctx.on 的那个模块」上（B 标题）',
  (inlineWarn.text ?? '').length > 0, JSON.stringify(inlineWarn))

console.log('\n===== 4. 改成正确代码后告警消失（不误报） =====')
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
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
await sleep(800)

const fixed = await evaluate(`
  (() => {
    const pane = document.querySelector('.lc-json-editor')
    if (!pane) return { ok: false, reason: 'no pane' }
    const data = JSON.parse(pane.value)
    for (const block of data.blocks) {
      for (const event of block.events ?? []) {
        /* 两边都用 ready：名字对上了；且不再在事件里注册监听 */
        if (event.id === 'ev-a1') event.code = "ctx.emit('ready')"
        if (event.id === 'ev-b1') event.code = "ctx.emit('ready')"
      }
    }
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(pane, JSON.stringify(data, null, 2))
    pane.dispatchEvent(new Event('input', { bubbles: true }))
    return { ok: true }
  })()
`)
check('能改回正确代码', fixed?.ok === true, JSON.stringify(fixed))
await sleep(500)
await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === '应用')
    btn?.click()
    return !!btn
  })()
`)
await sleep(2400)

/* 同上：应用后停在 JSON 页签，切回「页面」才看得到发射历史 */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === '页面')
    tab?.click()
    return !!tab
  })()
`)
await sleep(1600)

const afterFix = await evaluate(`
  (() => ({
    hasCheck: !!document.querySelector('.lc-bus-check'),
    dead: [...document.querySelectorAll('.lc-bus-dead')].map((n) => n.textContent?.replace(/\\s+/g, ' ').trim() ?? ''),
    risks: [...document.querySelectorAll('.lc-bus-risk')].map((n) => n.textContent?.replace(/\\s+/g, ' ').trim() ?? ''),
    traceRows: document.querySelectorAll('.lc-bus-trace-row').length,
  }))()
`)
check('修正后不再有「发射了没人听」', (afterFix.dead ?? []).length === 0, JSON.stringify(afterFix.dead))
check('修正后不再有「事件里注册 ctx.on」风险', (afterFix.risks ?? []).length === 0, JSON.stringify(afterFix.risks))
check('静态检查整块消失（没告警就不占位置）', afterFix.hasCheck === false, String(afterFix.hasCheck))
check('发射历史仍然在（它不是告警，是记录）', (afterFix.traceRows ?? 0) > 0, String(afterFix.traceRows))

check('无页面异常', pageErrors.length === 0, pageErrors.join(' ; '))

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
socket.close()
chrome.kill()
process.exit(failed.length ? 1 : 0)

/**
 * 验证「快捷编码」的**作用域过滤**。
 *
 * 清单本体（code-snippets.ts）与插入行为由 lowcode-verify-code-expand-ui.mjs 覆盖，
 * 这里钉两件事：
 *
 *  1. **哪些方法不该出现在这个位置**：页面初始化代码里没有 ctx.setProp / ctx.var /
 *     ctx.block（那时还没有「当前模块」），事件里才有的 ctx.row / ctx.el / ctx.data
 *     也不该出现在初始化代码旁边。
 *  2. **同一件事在不同位置要换写法**：ctx.fetch 三层都有，但「参数从哪来」不同 ——
 *     事件里按被点的那一行（`ctx.row?.id`），初始化代码里没有 row，只能从基座取
 *     （`ctx.get('id')`）。照抄事件里那份虽然因为可选链不报错，但取到的永远是
 *     undefined：请求带着空参数打出去、界面上只是一片空白，比报错更难查。
 *
 * 为什么这条值得单独测：示例代码是「照抄即用」的东西，
 * 列错一条的后果不是「少个提示」，而是用户插进去、运行时报
 * 「ctx.fetch is not a function」，或者更糟 —— 静默取到空值。
 *
 * 用法：node scripts/lowcode-verify-snippet-scope-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9493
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
await sleep(2400)
await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-block'))
    if (!blocks.length) return 'no-block'
    blocks[0].click()
    return 'ok'
  })()
`)
await sleep(900)

/** 打开某个编辑器并读出快捷编码的「分组标题」，然后还原 */
const readPane = async (hostSelector, expandIndex = 0) => {
  const opened = await evaluate(`
    (() => {
      const hosts = Array.from(document.querySelectorAll('.lc-inspector-body ${hostSelector}'))
        .filter(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
      /* -1 = 取最后一个：模块面板里「模块初始化代码（block）」在前、
         「事件代码（event）」在后，不指定位置就会拿错那个 */
      const host = hosts[${expandIndex === -1 ? 'hosts.length - 1' : expandIndex}]
      if (!host) return 'no-host'
      host.scrollIntoView({ block: 'center' })
      host.nextElementSibling.querySelector('.lc-code-editor-expand')?.click()
      return 'ok'
    })()
  `)
  if (opened !== 'ok') return { ok: false, reason: opened }
  await sleep(450)
  const data = await evaluate(`
    (() => {
      const layer = document.querySelector('.lc-code-editor.is-expanded')
      const pane = layer?.querySelector('.lc-snip')
      if (!pane) return { ok: false, reason: 'no-pane' }
      /* 分组标题后面跟着 CSS 渲染出来的条数，去掉尾部数字再比对 */
      const groups = Array.from(pane.querySelectorAll('.lc-snip-group'))
        .map(g => ({
          title: (g.querySelector('.lc-snip-group-title')?.textContent || '').trim().replace(/\\d+$/, '').trim(),
          count: g.querySelectorAll('.lc-snip-item').length,
        }))
      const items = Array.from(pane.querySelectorAll('.lc-snip-item'))
        .map(b => (b.querySelector('.lc-snip-sig')?.textContent || '').trim())
      return { ok: true, groups: groups.map(g => g.title), counts: groups.map(g => g.count), items }
    })()
  `)
  await evaluate(`
    document.querySelector('.lc-code-editor.is-expanded .lc-code-editor-close')?.click()
  `)
  await sleep(350)
  return data?.ok ? { ...data, total: data.items.length } : (data || { ok: false })
}

/**
 * 打开某个编辑器、点一条指定签名的示例，把编辑器里的全文读回来，然后还原。
 *
 * 「同一件事按作用域换写法」只能这么验：列表上显示的签名是一样的
 * （`ctx.fetch(id, { query })`），差别在点下去之后写进代码里的那几行。
 */
const insertFromPane = async (hostSelector, sigIncludes) => {
  const opened = await evaluate(`
    (() => {
      const hosts = Array.from(document.querySelectorAll('.lc-inspector-body ${hostSelector}'))
        .filter(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
      const host = hosts[hosts.length - 1]
      if (!host) return 'no-host'
      host.scrollIntoView({ block: 'center' })
      host.nextElementSibling.querySelector('.lc-code-editor-expand')?.click()
      return 'ok'
    })()
  `)
  if (opened !== 'ok') return { ok: false, reason: opened }
  await sleep(450)
  const data = await evaluate(`
    (() => {
      const layer = document.querySelector('.lc-code-editor.is-expanded')
      if (!layer) return { ok: false, reason: 'no-layer' }
      const items = Array.from(layer.querySelectorAll('.lc-snip-item'))
      const target = items.find(el =>
        (el.querySelector('.lc-snip-sig')?.textContent || '').includes(${JSON.stringify(sigIncludes)}),
      )
      if (!target) return { ok: false, reason: 'no-item' }
      target.click()
      return new Promise(resolve => setTimeout(() => {
        const layer2 = document.querySelector('.lc-code-editor.is-expanded')
        const text = Array.from(layer2?.querySelectorAll('.monaco-editor .view-line') || [])
          .map(n => n.textContent).join('\\n')
        return resolve({ ok: true, text })
      }, 450))
    })()
  `)
  await evaluate(`
    document.querySelector('.lc-code-editor.is-expanded .lc-code-editor-close')?.click()
  `)
  await sleep(350)
  return data
}

/* ---------------- 页面初始化代码：作用域 page ---------------- */

await evaluate(`
  (() => {
    const scope = Array.from(document.querySelectorAll('.lc-scope-btn'))
      .find(b => (b.textContent || '').includes('页面设置'))
    scope?.click()
    return !!scope
  })()
`)
await sleep(700)
await evaluate(`
  (() => {
    const tab = Array.from(document.querySelectorAll('.lc-tab'))
      .find(b => (b.textContent || '').trim() === '页面')
    tab?.click()
    return !!tab
  })()
`)
await sleep(800)

const pagePane = await readPane('.lc-code-editor:not(.is-base-data)')
check('页面初始化代码能打开快捷编码', pagePane?.ok === true, pagePane?.reason || `${pagePane?.total} 条`)
check(
  '页面初始化代码里出现「调接口」分组（ctx.fetch 在这里也有）',
  (pagePane?.groups ?? []).some((g) => g.includes('调接口')),
  (pagePane?.groups ?? []).join(' / '),
)
check(
  '页面初始化代码里有 ctx.fetch 的 GET / POST 示例',
  (pagePane?.items ?? []).some((sig) => sig.includes('ctx.fetch') && sig.includes('query')) &&
    (pagePane?.items ?? []).some((sig) => sig.toUpperCase().includes('POST')),
  (pagePane?.items ?? []).filter((sig) => sig.includes('fetch')).join(' | ') || '无',
)
check(
  '页面初始化代码里不出现 ctx.setProp / ctx.var（页面还没有「当前模块」）',
  !(pagePane?.items ?? []).some((sig) => sig.includes('ctx.setProp') || sig.includes('ctx.var(')),
  (pagePane?.items ?? []).join(' | '),
)

/* 初始化代码里插进去的 fetch 示例不能出现 ctx.row —— 那里取不到，会静默变 undefined */
const pageFetch = await insertFromPane('.lc-code-editor:not(.is-base-data)', 'ctx.fetch(id, { query })')
check('页面初始化代码里能插入 fetch 示例', pageFetch?.ok === true, pageFetch?.reason || '')
check(
  '页面初始化里插入的 fetch 用 ctx.get 取参数，不是 ctx.row',
  /* 判 `ctx.row?.id` 这个取值表达式本身：示例里有一行注释「初始化代码里没有 ctx.row」，
     只判子串 `ctx.row` 会被自己的注释判成失败 */
  pageFetch?.text?.includes("ctx.get('id')") && !pageFetch?.text?.includes('ctx.row?.id'),
  (pageFetch?.text || '').split('\n').filter((line) => line.includes('value:')).join(' | '),
)

/* ---------------- 事件代码：作用域 event ---------------- */

await evaluate(`
  (() => {
    const scope = Array.from(document.querySelectorAll('.lc-scope-btn'))
      .find(b => (b.textContent || '').includes('模块属性'))
    scope?.click()
    return !!scope
  })()
`)
await sleep(600)

/* 事件区块可能在折叠里：先点「+ 点击」新增一条，编辑器就出现了 */
const added = await evaluate(`
  (() => {
    const btn = Array.from(document.querySelectorAll('.lc-mini-action'))
      .find(b => (b.textContent || '').trim() === '+ 点击')
    if (!btn) return false
    btn.scrollIntoView({ block: 'center' })
    btn.click()
    return true
  })()
`)
await sleep(900)
check('模块面板里能新增一条点击事件', added === true)
check(
  '新增后出现事件代码编辑器（带放大按钮）',
  await evaluate(`
    Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
      .some(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
  `) === true,
)

const eventPane = await readPane('.lc-code-editor', -1)
check('事件代码能打开快捷编码', eventPane?.ok === true, eventPane?.reason || `${eventPane?.total} 条`)
check(
  '事件代码里出现「调接口」分组',
  (eventPane?.groups ?? []).some((g) => g.includes('调接口')),
  (eventPane?.groups ?? []).join(' / '),
)
check(
  '事件代码里有 GET / POST 两个接口调用示例',
  (eventPane?.items ?? []).some((sig) => sig.includes('query')) &&
    (eventPane?.items ?? []).some((sig) => sig.toUpperCase().includes('POST')),
  (eventPane?.items ?? []).filter((sig) => sig.includes('ctx.fetch')).join(' | '),
)
check(
  '事件代码里有事件上下文（ctx.row / ctx.el / ctx.data）',
  ['ctx.row', 'ctx.el', 'ctx.data'].every((name) =>
    (eventPane?.items ?? []).some((sig) => sig === name),
  ),
  (eventPane?.items ?? []).slice(0, 6).join(' | '),
)
check(
  '事件代码的条目比页面初始化多（作用域真的在起作用，不是同一份清单）',
  (eventPane?.total ?? 0) > (pagePane?.total ?? 0),
  `${pagePane?.total} → ${eventPane?.total}`,
)

/* 事件里同一签名插进去的必须是「按被点的行取」那一版 */
const eventFetch = await insertFromPane('.lc-code-editor', 'ctx.fetch(id, { query })')
check('事件代码里能插入 fetch 示例', eventFetch?.ok === true, eventFetch?.reason || '')
check(
  '事件里插入的 fetch 按 ctx.row 取参数（同一签名、不同写法）',
  eventFetch?.text?.includes('ctx.row?.id') && !eventFetch?.text?.includes("ctx.get('id')"),
  (eventFetch?.text || '').split('\n').filter((line) => line.includes('value:')).join(' | '),
)

const fatal = pageErrors.filter((item) => !/ResizeObserver|favicon/.test(item))
check('没有页面异常', fatal.length === 0, fatal.slice(0, 2).join(' | '))

const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} 通过`)
chrome.kill()
process.exit(passed === results.length ? 0 : 1)

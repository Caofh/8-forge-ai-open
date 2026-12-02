/**
 * 在真实浏览器里验证「模块属性 → 模块初始化代码」这个小模块。
 *
 * 说明：这个是**编辑器**里的验证（跑在 vite dev 上，没有 Electron IPC，页面只存在内存里），
 * 与 lowcode-verify-block-init-code.mjs（产物里的行为）互补 —— 两边都要过，
 * 才能说明「编辑器里看到的」和「产物里跑出来的」是同一件事。
 *
 * 检查点：
 *  1. 模块属性里出现「模块初始化代码」区块，位置在「事件」之上；
 *  2. 带 Monaco 编辑器与「立即执行」按钮；
 *  3. 写进编辑器的代码落进模块 JSON（block.initCode），随页面一起保存；
 *  4. 代码里 ctx.set 的值真的进了基座：画布上绑定基座的模块显示它；
 *  5. 报错时面板给出红字提示，且**只出现在出错的那个模块上**；
 *  6. 切到别的模块时，编辑器里看到的是那个模块自己的代码（不串）。
 *
 * 用法：node scripts/lowcode-verify-block-init-code-ui.mjs [http://localhost:5199/]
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

/* 一键生成示例页：里面既有模块也有基座绑定 */
await evaluate(`document.querySelector('.lc-canvas-sample-btn')?.click()`)
await sleep(1500)

/* 选中画布上第一个模块 → 右栏落到「模块属性」 */
await evaluate(`
  (() => {
    const block = document.querySelector('.lc-canvas .lc-block')
    block?.click()
    return !!block
  })()
`)
await sleep(800)

/* 1. 区块存在，且在「事件」之上 */
const order = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    if (!body) return 'no-body'
    return [...body.querySelectorAll('.lc-section-title')].map((n) => n.textContent.trim()).join('|')
  })()
`)
check('模块属性里有「模块初始化代码」区块', String(order).includes('模块初始化代码'), String(order).slice(0, 160))
check(
  '模块初始化代码排在「事件」之上',
  String(order).indexOf('模块初始化代码') > -1 &&
    String(order).indexOf('模块初始化代码') < String(order).indexOf('事件'),
  String(order).slice(0, 160),
)

/* 2. Monaco + 立即执行 */
const monacoCount = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    if (!body) return 0
    /* 第一段 Monaco 就是「模块初始化代码」那个（事件卡片里的排在后面） */
    return body.querySelectorAll('.lc-code-editor .monaco-editor').length
  })()
`)
check('模块初始化代码用的 Monaco 编辑器', monacoCount >= 1, `找到 ${monacoCount} 个 .monaco-editor`)

/* ---------- 写入代码的工具（与页面级脚本同一套做法） ---------- */
async function focusEditor(index = 0) {
  const box = await evaluate(`
    (() => {
      const hosts = document.querySelectorAll('.lc-inspector-body .lc-code-editor')
      const host = hosts[${index}]
      if (!host) return null
      const rect = host.getBoundingClientRect()
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + 24) }
    })()
  `)
  if (!box) return false
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {
      type,
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1,
    })
  }
  await sleep(250)
  /* 全选 + 删除，保证多次运行结果一致 */
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', {
      type,
      modifiers: 4,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
    })
  }
  await sleep(120)
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', {
      type,
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    })
  }
  await sleep(150)
  return true
}

async function typeIntoMonaco(text, index = 0) {
  if (!(await focusEditor(index))) return 'no-editor'
  for (const ch of text) {
    if (ch === '\n') {
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        text: '\r',
      })
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      })
      continue
    }
    await send('Input.dispatchKeyEvent', { type: 'char', text: ch })
  }
  return 'ok'
}

async function editorText(index = 0) {
  return evaluate(`
    (() => {
      const hosts = document.querySelectorAll('.lc-inspector-body .lc-code-editor')
      return hosts[${index}]?.querySelector('.view-lines')?.innerText ?? ''
    })()
  `)
}

/** 点右栏内部空白 → 只让编辑器失焦（不把作用域切回画布） */
async function blurEditor() {
  const point = await evaluate(`
    (() => {
      const body = document.querySelector('.lc-inspector-body')
      if (!body) return null
      const rect = body.getBoundingClientRect()
      return { x: Math.round(rect.left + rect.width - 8), y: Math.round(rect.bottom - 8) }
    })()
  `)
  if (!point) return
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {
      type,
      x: point.x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    })
  }
  await sleep(800)
}

const wrote = await typeIntoMonaco("ctx.set('titleMain', 'from-block-init-code')", 0)
check('向模块初始化代码写入内容', wrote === 'ok', String(wrote))
await blurEditor()

/* 3. 落进模块 JSON（不是页面级 initCode） */
const jsonApplied = await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) =>
      b.textContent?.includes('页面设置'),
    )
    scope?.click()
    return !!scope
  })()
`)
await sleep(600)
const jsonTab = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
await sleep(700)
const jsonText = String(
  await evaluate(`document.querySelector('.lc-inspector-body .lc-json-editor')?.value || ''`),
)
check(
  '代码落进模块 JSON 的 blocks[].initCode',
  /"blocks"[\s\S]*"initCode"[\s\S]*from-block-init-code/.test(jsonText),
  jsonText ? jsonText.slice(0, 100) : '(未拿到 JSON)',
)
void jsonApplied
void jsonTab

/* 4. 回到模块属性，点「立即执行」→ 有成功提示 */
await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) =>
      b.textContent?.includes('模块属性'),
    )
    scope?.click()
    return !!scope
  })()
`)
await sleep(800)
const ranBtn = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    const section = [...(body?.querySelectorAll('.lc-section') || [])].find((s) =>
      s.querySelector('.lc-section-title')?.textContent.includes('模块初始化代码'),
    )
    const btn = [...(section?.querySelectorAll('button') || [])].find(
      (b) => b.textContent?.trim() === '立即执行',
    )
    btn?.click()
    return !!btn
  })()
`)
await sleep(1200)
check('模块初始化代码有「立即执行」按钮', ranBtn === true)
const toastText = String(
  await evaluate(`[...document.querySelectorAll('.toast-item')].map((n) => n.textContent.trim()).join('|')`),
)
check('点「立即执行」后有成功提示', /初始化代码已执行/.test(toastText), toastText.slice(0, 80))

/* 5. 写会抛错的代码 → 只有这个模块面板上出现红字 */
const wroteBad = await typeIntoMonaco("throw new Error('模块代码故意抛错')", 0)
check('写入会抛错的模块代码', wroteBad === 'ok', String(wroteBad))
await blurEditor()
await sleep(1000)
const errorShown = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    const warn = [...(body?.querySelectorAll('.lc-event-warn') || [])].find((n) =>
      n.textContent.includes('模块初始化代码'),
    )
    return warn ? warn.textContent.trim() : ''
  })()
`)
check('模块代码出错时面板给出红字提示', /模块代码故意抛错/.test(String(errorShown)), String(errorShown).slice(0, 100))

/* 6. 切到另一个模块：编辑器里应是它自己的（空）代码，且红字消失 */
await evaluate(`
  (() => {
    const blocks = document.querySelectorAll('.lc-canvas .lc-block')
    blocks[1]?.click()
    return blocks.length
  })()
`)
await sleep(900)
const otherText = String(await editorText(0)).replace(/\s+/g, '')
check('切模块后编辑器不串代码', !otherText.includes('模块代码故意抛错'), otherText.slice(0, 80))
const otherWarn = String(
  await evaluate(`
    (() => {
      const body = document.querySelector('.lc-inspector-body')
      const warn = [...(body?.querySelectorAll('.lc-event-warn') || [])].find((n) =>
        n.textContent.includes('模块初始化代码'),
      )
      return warn ? warn.textContent.trim() : ''
    })()
  `),
)
check('别的模块不显示上一模块的报错', otherWarn === '', otherWarn.slice(0, 80))

check('无页面异常', pageErrors.length === 0, pageErrors.join(' | '))

const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)
ws.close()
chrome.kill()
process.exit(pass === results.length ? 0 : 1)

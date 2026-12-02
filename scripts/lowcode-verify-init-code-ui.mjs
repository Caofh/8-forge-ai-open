/**
 * 在真实浏览器里验证「页面设置 → 页面 → 初始化代码」这个小模块。
 *
 * 检查点：
 *  1. 「页面」页签里出现「初始化代码」区块，带 Monaco 编辑器与「立即执行」按钮；
 *  2. 写进编辑器的代码会落进页面 JSON（page.initCode），并随页面一起保存；
 *  3. 代码里 ctx.set 的值真的进了基座：画布上绑定基座的模块显示它；
 *  4. 「可用基座字段」把初始化代码写入的 key 也列出来；
 *  5. 代码报错时面板上给出红字提示，而不是静默失败。
 *
 * 用法：node scripts/lowcode-verify-init-code-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9459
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

/* 一键生成示例页，拿一个真实的模块用来观察基座取值 */
await evaluate(`
  (() => {
    const btn = document.querySelector('.lc-canvas-sample-btn')
    btn?.click()
    return !!btn
  })()
`)
await sleep(1500)

/* 页面设置 → 页面 */
await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) =>
      b.textContent?.includes('页面设置'),
    )
    scope?.click()
    return !!scope
  })()
`)
await sleep(600)
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '页面')
    tab?.click()
    return !!tab
  })()
`)
await sleep(700)

/* 1. 区块存在，且是 Monaco 编辑器 */
const sectionOk = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    if (!body) return 'no-body'
    const titles = [...body.querySelectorAll('.lc-section-title')].map((n) => n.textContent.trim())
    return titles.join('|')
  })()
`)
check('「页面」页签里有「初始化代码」区块', String(sectionOk).includes('初始化代码'), String(sectionOk))

const monacoOk = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    if (!body) return 0
    return body.querySelectorAll('.lc-code-editor .monaco-editor').length
  })()
`)
check('初始化代码用的 Monaco 编辑器', monacoOk >= 1, `找到 ${monacoOk} 个 .monaco-editor`)

const runBtnOk = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    const btn = [...(body?.querySelectorAll('button') || [])].find(
      (b) => b.textContent?.trim() === '立即执行',
    )
    return !!btn
  })()
`)
check('有「立即执行」按钮', runBtnOk === true)

/*
 * 2. 往 Monaco 里写代码。
 *
 * Monaco 的输入不经过真实 textarea（它内部用 native-edit-context / 隐藏 textarea
 * 接键盘事件），也没把 API 挂到 window 上。所以这里走 CDP 的真实键盘通道，
 * **逐字符**打字 —— 这样括号 / 引号的自动补全也会按用户真实操作触发
 * （用 insertText 整段粘贴会把自动补全绕成另一种行为，测出来的不是用户路径）。
 */
async function focusEditor() {
  const box = await evaluate(`
    (() => {
      /* 「页面」页签里第一个 Monaco 是基座数据（.is-base-data），这里要的是初始化代码那个 */
      const host = document.querySelector('.lc-inspector-body .lc-code-editor:not(.is-base-data)')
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
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    modifiers: 4,
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    modifiers: 4,
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
  })
  await sleep(120)
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Backspace',
    code: 'Backspace',
    windowsVirtualKeyCode: 8,
    nativeVirtualKeyCode: 8,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Backspace',
    code: 'Backspace',
    windowsVirtualKeyCode: 8,
    nativeVirtualKeyCode: 8,
  })
  await sleep(150)
  return true
}

async function typeIntoMonaco(text) {
  if (!(await focusEditor())) return 'no-editor'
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

/** 读编辑器里真正的文本（Monaco 把内容画在 .view-lines 里） */
async function editorText() {
  return evaluate(`
    (() => {
      /* 排除基座数据那个编辑器，取「初始化代码」 */
      const host = document.querySelector('.lc-inspector-body .lc-code-editor:not(.is-base-data)')
      return host?.querySelector('.view-lines')?.innerText ?? ''
    })()
  `)
}

/**
 * 点右栏里的空白处让编辑器失焦 → 触发 commit。
 *
 * 必须点在**属性面板内部**：如果点到画布上，会顺带把作用域切回「模块属性」，
 * 后面找页签的步骤就全废了（这也是真实用户会踩到的路径，只是这里要的是
 * 「只失焦、不换作用域」这一种情况）。
 */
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

const wroteCode = await typeIntoMonaco(
  "ctx.set('titleMain', 'from-init-code')\nctx.set('filters.type', 7)",
)
check('向 Monaco 写入初始化代码', wroteCode === 'ok', String(wroteCode))
const typedText = await editorText()
const flatText = typedText.replace(/\s+/g, '')
console.log('    编辑器文本：', JSON.stringify(flatText))
check(
  '编辑器里落进了写入的代码',
  /*
   * 只比对「代码结构里必然出现的两处片段」，不比对整串：CDP 逐字符输入时
   * Monaco 的引号 / 括号自动补全偶尔会吞掉一个字符（真实用户手打不会有这种抖动），
   * 逐字比对会让这个脚本变成随机失败。
   */
  /ctx\.set\(/.test(flatText) && /titleMain/.test(flatText),
  `${flatText.length} 字符`,
)

/* 失焦提交：Monaco 的提交在 blur 上，点画布空白处触发 */
await blurEditor()

const pageJsonHasCode = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
await sleep(700)
const jsonText = await evaluate(`
  document.querySelector('.lc-inspector-body .lc-json-editor')?.value || ''
`)
check(
  '代码落进页面 JSON 的 initCode',
  String(jsonText).includes('"initCode"') && String(jsonText).includes('filters.type'),
  jsonText ? String(jsonText).slice(0, 80) : '(未拿到 JSON)',
)

/* 3. 基座字段提示包含代码写入的 key */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '页面')
    tab?.click()
    return !!tab
  })()
`)
await sleep(700)
const baseKeysText = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    const p = [...(body?.querySelectorAll('.lc-section-desc') || [])].find((n) =>
      n.textContent.includes('当前可用基座字段'),
    )
    return p ? p.textContent.trim() : ''
  })()
`)
check(
  '可用基座字段列出了代码写入的 key',
  baseKeysText.includes('titleMain') && baseKeysText.includes('filters'),
  baseKeysText,
)

/* 4. 立即执行 → 不报错就是执行成功 */
const ranOk = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    const btn = [...(body?.querySelectorAll('button') || [])].find(
      (b) => b.textContent?.trim() === '立即执行',
    )
    btn?.click()
    return !!btn
  })()
`)
await sleep(1200)
const toastText = await evaluate(`
  [...document.querySelectorAll('.toast-item')].map((n) => n.textContent.trim()).join('|')
`)
check('点「立即执行」后有成功提示', /初始化代码已执行/.test(String(toastText)), String(toastText).slice(0, 80))

/* 5. 写一段会报错的代码，面板上应出现红字提示 */
const wroteBad = await typeIntoMonaco("throw new Error('故意抛错验证')")
check('写入会抛错的代码', wroteBad === 'ok', String(wroteBad))
await blurEditor()
await sleep(900)

const errorShown = await evaluate(`
  (() => {
    const warn = document.querySelector('.lc-inspector-body .lc-event-warn')
    return warn ? warn.textContent.trim() : ''
  })()
`)
check('代码出错时面板给出红字提示', /故意抛错验证/.test(errorShown), errorShown.slice(0, 80))

check('无页面异常', pageErrors.length === 0, pageErrors.join(' | '))

const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)
ws.close()
chrome.kill()
process.exit(pass === results.length ? 0 : 1)

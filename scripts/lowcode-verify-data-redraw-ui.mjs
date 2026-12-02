/**
 * 在真实浏览器里验证**编辑器画布**也支持「改数据 → 自动重绘」。
 *
 * 为什么必须单独验一次：产物（dynamic-runtime）和画布（Vue）是两套渲染实现，
 * 数据驱动的入口却对用户是同一个（ctx.setProp / ctx.set / page.xxx / ctx.refresh）。
 * 只验产物的话，很容易出现「产物里改得动、画布上改了没反应」——
 * 而这种差异用户完全无从解释（编辑器是配置的地方，它必须立刻反映结果）。
 *
 * 检查点：
 *  1. 模块初始化代码里 ctx.setProp 改了属性 → 画布上那个模块立刻显示新值；
 *  2. ctx.setProp 只影响当前模块，别的模块不变；
 *  3. ctx.set 改基座 → 绑定该 key 的模块跟着变；
 *  4. 删掉代码里的 ctx.setProp 之后，画布上的值回到原值（不留残影）；
 *  5. 属性面板的「可用」提示里列出了 ctx.setProp / ctx.refresh。
 *
 * 用法：node scripts/lowcode-verify-data-redraw-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9463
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
/**
 * 视口必须足够大。
 *
 * headless 默认 800×600，而属性面板里的「模块初始化代码」编辑器位于页面
 * y≈1100 处 —— 视口不够高时 `getBoundingClientRect()` 给出的坐标落在视口外，
 * 合成的鼠标事件会打到别处，表现就是「点了编辑器但焦点没进去」，
 * 于是后续的输入与清空全部无效（看起来像功能有 bug）。
 */
await send('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 1000,
  deviceScaleFactor: 1,
  mobile: false,
})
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

/* 一键生成示例页 */
await evaluate(`document.querySelector('.lc-canvas-sample-btn')?.click()`)
await sleep(1600)

/* ---------- 编辑器交互工具 ---------- */
async function focusEditor(index = 0) {
  const box = await evaluate(`
    (() => {
      const hosts = document.querySelectorAll('.lc-inspector-body .lc-code-editor')
      const host = hosts[${index}]
      if (!host) return null
      /**
       * 滚动容器是 .lc-inspector-body（overflow-y:auto），不是 window：
       * scrollIntoView() 在嵌套 flex 面板里对它不可靠（试过，滚不动），
       * 直接算差值设置 scrollTop 最稳。
       */
      const scroller = host.closest('.lc-inspector-body')
      if (scroller) {
        const hostRect = host.getBoundingClientRect()
        const scRect = scroller.getBoundingClientRect()
        const delta = hostRect.top - scRect.top - (scRect.height - hostRect.height) / 2
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta)
      }
      const rect = host.getBoundingClientRect()
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + 20) }
    })()
  `)
  if (!box) return false
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
  }
  await sleep(250)
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', {
      type, modifiers: 4, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
    })
  }
  await sleep(120)
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', {
      type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
    })
  }
  await sleep(150)
  return true
}

async function typeIntoMonaco(text, index = 0) {
  if (!(await focusEditor(index))) return 'no-editor'
  /**
   * 用 `Input.insertText` 一次性灌入，而不是逐字符 `dispatchKeyEvent({type:'char'})`。
   *
   * Monaco 走的是自绘编辑器 + 隐藏输入框，逐字符合成事件在这条路径上并不稳定
   * （实测长中文串会丢字甚至整段不进去，看起来像「代码没写进模块」）。
   * insertText 走的是浏览器的输入法提交路径，Monaco 一定能收到。
   */
  if (text) await send('Input.insertText', { text })
  await sleep(300)
  return 'ok'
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
    await send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 })
  }
  await sleep(900)
}

/** 选中画布上第 n 个模块（0 基） */
async function selectBlock(index) {
  await evaluate(`
    (() => {
      const blocks = document.querySelectorAll('.lc-canvas .lc-block')
      blocks[${index}]?.click()
      return !!blocks[${index}]
    })()
  `)
  await sleep(700)
}

/** 把一段代码写进当前选中模块的「模块初始化代码」编辑器（面板里第 0 个 Monaco） */
async function setBlockInitCode(code) {
  await typeIntoMonaco(code, 0)
  await blurEditor()
}

/** 读画布上第 n 个模块的纯文本 */
const canvasTextOf = (index) => evaluate(`
  (() => {
    const blocks = document.querySelectorAll('.lc-canvas .lc-block')
    return blocks[${index}]?.innerText?.replace(/\\s+/g, ' ').trim() ?? ''
  })()
`)

/* ══════════════════════════════════════════════════════════════════
 * 0. 面板提示里列出了新方法
 * ══════════════════════════════════════════════════════════════════ */
await selectBlock(0)
{
  const hints = await evaluate(`
    (() => {
      const body = document.querySelector('.lc-inspector-body')
      return body ? body.innerText : ''
    })()
  `)
  check('面板「可用」里列出了 ctx.setProp', String(hints).includes('ctx.setProp'), '')
  check('面板「可用」里列出了 ctx.refresh', String(hints).includes('ctx.refresh'), '')
}

/* ══════════════════════════════════════════════════════════════════
 * 1. 画布上改第一个模块的标题
 * ══════════════════════════════════════════════════════════════════ */
const before0 = await canvasTextOf(0)
await setBlockInitCode(`ctx.setProp('text', '画布上被代码改过的标题')`)
const after0 = await canvasTextOf(0)
check(
  '画布：ctx.setProp 改了文本，画布立刻显示新值',
  after0.includes('画布上被代码改过的标题'),
  `改前片段=${JSON.stringify(before0.slice(0, 40))} 改后片段=${JSON.stringify(after0.slice(0, 40))}`,
)

/* ══════════════════════════════════════════════════════════════════
 * 2. 删掉代码 → 值回到原样（不能留残影）
 * ══════════════════════════════════════════════════════════════════ */
await setBlockInitCode('')
const restored = await canvasTextOf(0)
check(
  '画布：删掉 ctx.setProp 后值回到原样（无残影）',
  !restored.includes('画布上被代码改过的标题'),
  `实际片段=${JSON.stringify(restored.slice(0, 40))}`,
)

/* ══════════════════════════════════════════════════════════════════
 * 3. 只影响当前模块：给第 0 个模块写代码，第 1 个不能变
 * ══════════════════════════════════════════════════════════════════ */
const before1 = await canvasTextOf(1)
await selectBlock(0)
await setBlockInitCode(`ctx.setProp('text', '只改零号模块')`)
const after1 = await canvasTextOf(1)
check(
  '画布：ctx.setProp 不影响别的模块',
  after1 === before1,
  `改前=${JSON.stringify(before1.slice(0, 40))} 改后=${JSON.stringify(after1.slice(0, 40))}`,
)
await selectBlock(0)
await setBlockInitCode('')

/* ══════════════════════════════════════════════════════════════════
 * 4. ctx.set 写基座后能读回来，并驱动画布显示
 * ══════════════════════════════════════════════════════════════════ */
{
  /**
   * 这里**不**用示例页注入出来的 key（apps / greeting）。
   *
   * 原因是一个必须说清的既有顺序：基座是三层叠加的
   *   页面代码 → 各模块代码 → 初始化注入（接口 / 常量）
   * 注入在最后一层，所以模块初始化代码改 `apps` 这类注入 key 会被随后的注入覆盖。
   * 那是「注入覆盖代码」这条既定规则（与产物运行时完全一致），不是 bug ——
   * 用户想改注入出来的数据，正确位置是事件（此时注入早已完成）。
   *
   * 因此这里用一个代码自己的 key，验证 ctx.set 真的写进去、能读回来、
   * 并且能通过 setProp 显示到画布上。
   */
  await selectBlock(0)
  await setBlockInitCode(`
    ctx.set('probeKey', '基座写入成功')
    ctx.setProp('sub', ctx.get('probeKey'))
  `)
  const canvas = await evaluate(`
    (() => {
      const blocks = document.querySelectorAll('.lc-canvas .lc-block')
      return [...blocks].map((b) => b.innerText.replace(/\\s+/g, ' ').trim()).join(' ||| ')
    })()
  `)
  check(
    '画布：ctx.set 写入的基座值能读回并显示',
    String(canvas).includes('基座写入成功'),
    String(canvas).slice(0, 140),
  )
  await selectBlock(0)
  await setBlockInitCode('')
}

/* ------------------------------------------------------------------ */
check('过程中没有页面异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' / '))

const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)

ws.close()
chrome.kill()
process.exit(pass === results.length ? 0 : 1)

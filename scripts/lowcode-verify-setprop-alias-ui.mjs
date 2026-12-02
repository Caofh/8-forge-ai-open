/**
 * 在真实浏览器里验证**编辑器画布**也认「变量名」写 `ctx.setProp`。
 *
 * 为什么必须单独验：产物（dynamic-runtime，ES5 IIFE）和画布（Vue 渲染）
 * 是两套独立实现，数据驱动的入口对用户却是同一个。只验产物的话，很容易
 * 出现「产物里改得动、画布上改了没反应」——而编辑器正是配置的地方，
 * 用户第一眼看到的就是画布。
 *
 * 做法：不碰右侧 Monaco（那属于已有的 data-redraw-ui 脚本），
 * 直接用「页面 JSON」页签灌入一份最小页面 —— 这样本脚本只依赖 JSON 通道，
 * 定位精度高，也不会被编辑器滚动位置影响。
 *
 * 检查点：
 *  1. 面板「ctx.setProp 可直接改的名字」里同时列出属性名（text）与变量名（titleAdmin）；
 *  2. 用变量名 setProp → 画布显示新值；
 *  3. 用属性名 setProp → 画布显示新值（老写法不坏）；
 *  4. 名字写错 → 画布保持原值（不乱改），且控制台有提示。
 *
 * 用法：node scripts/lowcode-verify-setprop-alias-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9469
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
const warnings = []
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data.toString())
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    pageErrors.push(msg.params.exceptionDetails.text)
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'warning') {
    warnings.push((msg.params.args || []).map((a) => a.value ?? '').join(' '))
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
 * 视口要够高：右栏属性面板是长滚动容器，视口太矮时元素坐标落到视口外，
 * 合成的鼠标事件会打偏（表现是「点了但没生效」）。
 */
await send('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 1100,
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
await sleep(1400)

/* 一键生成示例页（先有个可用页面，避免「没有页面」的空态分支） */
await evaluate(`document.querySelector('.lc-canvas-sample-btn')?.click()`)
await sleep(1800)

/**
 * 用「页面 JSON」灌入一份最小页面。
 *
 * text 绑的是**基座**（没有 sourceId），因此不依赖任何接口：编辑器里
 * 一定能算出值，脚本也就不会因为网络/跨域而假失败。
 * 变量名 titleAdmin 是「用户在面板上看到的名字」—— 被测的正是它。
 */
function pageJson(initCode) {
  return JSON.stringify({
    id: 'p-alias-ui',
    name: '别名验证页',
    createdAt: '',
    updatedAt: '',
    style: { background: '#ffffff', padding: 20, gap: 12 },
    baseData: { t: '基座原标题' },
    initActions: [],
    initCode: '',
    dataSources: [],
    blocks: [
      {
        id: 'b-alias-ui',
        protocolId: 'builtin.heading',
        title: '标题',
        props: {
          text: { kind: 'binding', path: 't', global: 'titleAdmin' },
          sub: { kind: 'literal', value: '副标题' },
          level: { kind: 'literal', value: '1' },
        },
        style: {
          width: 'full',
          align: 'left',
          marginTop: 0,
          padding: 10,
          background: 'transparent',
          radius: 12,
          border: false,
        },
        visible: true,
        dataMode: 'static',
        initCode,
      },
    ],
  }, null, 2)
}

/** 切到「页面设置 → JSON」并把整份 JSON 灌进去后点应用 */
async function applyPageJson(initCode) {
  await evaluate(`
    (() => {
      const btn = document.querySelectorAll('.lc-scope-btn')[1]
      if (btn) btn.click()
      return !!btn
    })()
  `)
  await sleep(500)
  await evaluate(`
    (() => {
      const tab = [...document.querySelectorAll('.lc-tab')].find(
        (b) => b.textContent.trim() === 'JSON',
      )
      if (tab) tab.click()
      return !!tab
    })()
  `)
  await sleep(500)
  const set = await evaluate(`
    (() => {
      const ta = document.querySelector('.lc-json-editor.is-fill')
      if (!ta) return false
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype, 'value',
      ).set
      setter.call(ta, ${JSON.stringify(pageJson(initCode))})
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()
  `)
  if (!set) return 'no-textarea'
  await sleep(400)
  await evaluate(`
    (() => {
      const btn = [...document.querySelectorAll('.lc-mini-action')].find(
        (b) => b.textContent.trim() === '应用',
      )
      if (btn) btn.click()
      return !!btn
    })()
  `)
  await sleep(1500)
  return 'ok'
}

/** 画布上那个模块的纯文本 */
const canvasText = () => evaluate(`
  (() => {
    const block = document.querySelector('.lc-canvas .lc-block')
    return block ? block.innerText.replace(/\\s+/g, ' ').trim() : ''
  })()
`)

/** 选中画布上的模块（让右栏切到「模块属性」） */
const selectBlock = () => evaluate(`
  (() => {
    const block = document.querySelector('.lc-canvas .lc-block')
    if (block) block.click()
    return !!block
  })()
`)

/* ══════════════════════════════════════════════════════════════════
 * 1. 变量名 → 改到它指向的属性
 * ══════════════════════════════════════════════════════════════════ */
const r1 = await applyPageJson(`ctx.setProp('titleAdmin', '变量名改动成功')`)
check('页面 JSON 已灌入', r1 === 'ok', r1)
const afterVar = await canvasText()
check(
  '画布：用变量名 setProp 改了标题',
  afterVar.includes('变量名改动成功'),
  JSON.stringify(afterVar.slice(0, 60)),
)

/* 面板要能告诉用户「这两个名字都能用」——否则下次还是照猜 */
await selectBlock()
await sleep(600)
{
  const panel = await evaluate(`
    (() => document.querySelector('.lc-inspector-body')?.innerText ?? '')()
  `)
  const text = String(panel)
  const hasHint = text.includes('ctx.setProp') && text.includes('titleAdmin') && text.includes('text')
  check(
    '面板列出 ctx.setProp 可直接用的名字（属性名 + 变量名）',
    hasHint,
    JSON.stringify(text.slice(0, 120)),
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 2. 属性名老写法仍然有效
 * ══════════════════════════════════════════════════════════════════ */
await applyPageJson(`ctx.setProp('text', '属性名改动成功')`)
const afterKey = await canvasText()
check(
  '画布：用属性名 setProp 仍然有效',
  afterKey.includes('属性名改动成功'),
  JSON.stringify(afterKey.slice(0, 60)),
)

/* ══════════════════════════════════════════════════════════════════
 * 3. 名字写错 → 不乱改，且控制台有提示
 * ══════════════════════════════════════════════════════════════════ */
const warnBefore = warnings.length
await applyPageJson(`ctx.setProp('titelAdmin', '不该出现')`)
const afterTypo = await canvasText()
check(
  '画布：错名字不改变内容',
  !afterTypo.includes('不该出现') && afterTypo.includes('基座原标题'),
  JSON.stringify(afterTypo.slice(0, 60)),
)
const warned = warnings.slice(warnBefore).some((line) => line.includes('titelAdmin'))
check('画布：错名字在控制台给出提示', warned, JSON.stringify(warnings.slice(-2)))

/* ══════════════════════════════════════════════════════════════════
 * 4. 过程中没有未捕获异常
 * ══════════════════════════════════════════════════════════════════ */
check('过程中没有页面异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' / '))

/* ------------------------------------------------------------------ */
const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)

ws.close()
chrome.kill()
process.exit(pass === results.length ? 0 : 1)

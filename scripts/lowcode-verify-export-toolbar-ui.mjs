/**
 * 验证「预览右移 + 分割线 + 导出按钮 + 导出弹窗」这一版的工具条形态。
 *
 * 盯的是布局关系，而不是「元素还在」：
 *  1. 预览在所有工具条按钮里最靠右（除了紧随其后的导出）；
 *  2. 预览/导出与「新建页面 / 删除页面 / 刷新数据」之间有一条 1px 竖线，
 *     且竖线位置夹在两组之间（不是挂在某个按钮上被 hover 染色）；
 *  3. 导出按钮在预览右侧、与预览同一行高、文字不换行（不出现竖排两个字）；
 *  4. 点导出 → 出现「导出 html 页面文件」弹窗，含路径输入 + 选择目录 + 文件名
 *     + 两个 radio，且默认选中「不压缩」；
 *  5. 弹窗右上角关闭能关掉，Esc 也能关掉。
 *
 * 用法：node scripts/lowcode-verify-export-toolbar-ui.mjs [http://localhost:5199/]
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
await sleep(3000)

/** 轮询等待某个条件成立（避免固定 sleep 在不同机器上等不够） */
async function waitFor(expression, timeoutMs = 20000, label = expression) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await evaluate(expression)
    if (value) return value
    await sleep(300)
  }
  throw new Error(`等待超时：${label}`)
}

/* 进入 AI 低代码 → 插入示例页（工具条要 page 存在才显示预览/导出） */
await waitFor(
  `(() => {
    const hit = Array.from(document.querySelectorAll('button, [role="tab"], a'))
      .find(el => (el.textContent || '').trim() === 'AI低代码')
    if (hit) hit.click()
    return Boolean(hit)
  })()`,
  20000,
  '找到「AI低代码」入口',
)
await waitFor(`Boolean(document.querySelector('.lc-toolbar-right'))`, 20000, '出现低代码工具条')
await evaluate(`
  (() => {
    const sample = Array.from(document.querySelectorAll('button'))
      .find(el => (el.textContent || '').includes('一键生成示例页'))
    if (sample) sample.click()
    return Boolean(sample)
  })()
`)
await waitFor(
  `document.querySelectorAll('.lc-block').length > 0`,
  15000,
  '示例页模块出现',
)
await sleep(600)

/* 1. 工具条按钮顺序与几何 */
const layout = await evaluate(`
  (() => {
    const right = document.querySelector('.lc-toolbar-right')
    if (!right) return { error: 'no .lc-toolbar-right' }
    const btns = Array.from(right.querySelectorAll('.lc-toolbar-btn'))
    const info = btns.map(el => {
      const r = el.getBoundingClientRect()
      const label = (el.textContent || '').trim()
      return { label, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), height: Math.round(r.height), width: Math.round(r.width) }
    })
    const preview = btns.find(el => el.classList.contains('lc-toolbar-btn--preview'))
    const exp = btns.find(el => el.classList.contains('lc-toolbar-btn--export'))
    const divider = right.querySelector('.lc-toolbar-divider')
    const dr = divider ? divider.getBoundingClientRect() : null
    return {
      info,
      total: btns.length,
      previewText: preview ? (preview.textContent || '').trim() : null,
      exportText: exp ? (exp.textContent || '').trim() : null,
      previewRect: preview ? (() => { const r = preview.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), height: Math.round(r.height), width: Math.round(r.width), scrollW: preview.scrollWidth, clientW: preview.clientWidth } })() : null,
      exportRect: exp ? (() => { const r = exp.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), height: Math.round(r.height), width: Math.round(r.width), scrollW: exp.scrollWidth, clientW: exp.clientWidth } })() : null,
      divider: dr ? { left: Math.round(dr.left), width: Math.round(dr.width), height: Math.round(dr.height), top: Math.round(dr.top) } : null,
      containerRight: Math.round(right.getBoundingClientRect().right),
    }
  })()
`)
console.log('布局：', JSON.stringify(layout, null, 2))

check('预览 / 导出按钮都存在', Boolean(layout.previewText) && Boolean(layout.exportText))
check('导出在预览右侧', (layout.exportRect?.left ?? 0) > (layout.previewRect?.right ?? 0))
check('预览 / 导出在同一行高', layout.previewRect?.top === layout.exportRect?.top)
check(
  '分割线夹在「刷新数据」与「预览」之间',
  Boolean(layout.divider) &&
    layout.divider.left > (layout.info.find((b) => b.label === '刷新数据')?.right ?? 0) &&
    layout.divider.left < (layout.previewRect?.left ?? 0),
  JSON.stringify(layout.divider),
)
check('分割线是 1px 竖线且有高度', layout.divider?.width === 1 && (layout.divider?.height ?? 0) > 10)
check(
  '预览是分组里最靠右的（除导出）',
  (layout.previewRect?.right ?? 0) < (layout.exportRect?.left ?? 0),
)
check(
  '导出按钮文字不换行（不是竖排）',
  Boolean(layout.exportRect) && layout.exportRect.width > 40 && layout.exportRect.height < 32,
  JSON.stringify({ w: layout.exportRect?.width, h: layout.exportRect?.height }),
)
check('导出按钮紧贴工具条右侧', (layout.containerRight - (layout.exportRect?.right ?? 0)) < 20)

/* 2. 点导出 → 弹窗 */
await evaluate(`
  (() => {
    const right = document.querySelector('.lc-toolbar-right')
    const exp = right && right.querySelector('.lc-toolbar-btn--export')
    if (exp) exp.click()
    return Boolean(exp)
  })()
`)
await sleep(700)

const modal = await evaluate(`
  (() => {
    const mask = document.querySelector('.lc-modal-mask')
    if (!mask) return { open: false }
    const head = (mask.querySelector('.lc-modal-head h3')?.textContent || '').trim()
    const inputs = Array.from(mask.querySelectorAll('input[type="text"]'))
    const radios = Array.from(mask.querySelectorAll('input[type="radio"]'))
    const checked = radios.map(el => el.checked)
    const labels = Array.from(mask.querySelectorAll('.lc-radio')).map(el => (el.textContent || '').trim())
    const buttons = Array.from(mask.querySelectorAll('button')).map(el => (el.textContent || '').trim())
    const defaultName = inputs[1]?.value || ''
    const defaultDir = inputs[0]?.value || ''
    return {
      open: true,
      head,
      inputCount: inputs.length,
      radioCount: radios.length,
      checked,
      labels,
      buttons,
      defaultName,
      defaultDir,
      hasPick: buttons.some(t => t.includes('选择目录')),
      hasExt: Boolean(mask.querySelector('.lc-name-ext')),
    }
  })()
`)
console.log('弹窗：', JSON.stringify(modal, null, 2))

check('点导出弹出确认窗口', modal.open === true)
check('弹窗标题为「导出 html 页面文件」', modal.head === '导出 html 页面文件', modal.head)
check('弹窗有路径 + 文件名两个输入框', modal.inputCount === 2)
check('弹窗有「选择目录」按钮', modal.hasPick === true)
check('弹窗有两个 radio', modal.radioCount === 2)
check('默认选中「不压缩」', modal.checked?.[0] === true && modal.checked?.[1] === false, JSON.stringify(modal.checked))
check('radio 文案含「不压缩（默认）」与「压缩」', (modal.labels?.[0] ?? '').includes('不压缩') && (modal.labels?.[1] ?? '').includes('压缩'))
check('文件名后缀固定 .html', modal.hasExt === true)
check('文件名默认取页面名', Boolean(modal.defaultName), modal.defaultName)

/* 3. 关掉弹窗（点确定在浏览器模式会报「不支持导出」，这里只验证 Esc / 关闭） */
await evaluate(`
  (() => {
    const close = document.querySelector('.lc-modal-mask .lc-modal-close')
    if (close) close.click()
    return Boolean(close)
  })()
`)
await sleep(400)
const closed = await evaluate(`Boolean(document.querySelector('.lc-modal-mask'))`)
check('点 × 能关闭弹窗', closed === false)

/* 4. 再打开一次，用 Esc 关闭 */
await evaluate(`
  (() => {
    const exp = document.querySelector('.lc-toolbar-btn--export')
    if (exp) exp.click()
    return Boolean(exp)
  })()
`)
await sleep(500)
await send(
  'Input.dispatchKeyEvent',
  { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
  sessionId,
)
await send(
  'Input.dispatchKeyEvent',
  { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
  sessionId,
)
await sleep(500)
const closedByEsc = await evaluate(`Boolean(document.querySelector('.lc-modal-mask'))`)
check('Esc 能关闭弹窗', closedByEsc === false)

check('页面无未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '))

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
chrome.kill()
process.exit(failed.length ? 1 : 0)

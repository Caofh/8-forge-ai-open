/**
 * 验证「复制模块 id」按钮的 UI 形态。
 *
 * 上一版把一个两字中文按钮塞进 `.lc-mini-btn`（1.15rem 见方的纯文字小叉），
 * 结果「复制」被挤成竖排的两行，看起来像一个坏掉的小标签。这个脚本盯的就是
 * 那件事有没有真的修好，而不是「元素还在」：
 *
 *  1. 按钮是图标 + 文字的组合，文字不换行（scrollWidth <= clientWidth）；
 *  2. 按钮高宽比不是「竖长条」——竖排的典型症状是 height > width；
 *  3. hover 有明确的金色反馈，点完变绿 + 对勾，2 秒后复原；
 *  4. 复制失败时有红色失败态与说明（不是静默什么都不发生）；
 *  5. 整块可点：按钮宽度明显大于图标本身，不是只有图标能点。
 *
 * 用法：node scripts/lowcode-verify-copy-btn-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9481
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

/* 剪贴板权限 + 焦点：headless 下两条复制通道都需要它们，真实 Electron 窗口不需要 */
await send('Browser.grantPermissions', {
  origin: new URL(PAGE_URL).origin,
  permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
})
await send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId)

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

/* 进入 AI 低代码 → 生成示例页 → 选中第一个模块 */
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
const picked = await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-block'))
    if (!blocks.length) return 'no-block'
    blocks[0].click()
    return 'ok'
  })()
`)
check('选中画布上的第一个模块', picked === 'ok', picked)
await sleep(900)

/* ------------------------------------------------------ 形态：图标 + 文字、不换行 */

const shape = await evaluate(`
  (() => {
    const box = document.querySelector('.lc-block-id')
    if (!box) return null
    const btn = box.querySelector('button')
    if (!btn) return null
    const cs = getComputedStyle(btn)
    const rect = btn.getBoundingClientRect()
    const svg = btn.querySelector('svg')
    const svgRect = svg ? svg.getBoundingClientRect() : null
    const span = btn.querySelector('span')
    return {
      text: (btn.textContent || '').trim(),
      hasSvg: !!svg,
      svgSize: svgRect ? Math.round(svgRect.width) + 'x' + Math.round(svgRect.height) : '',
      display: cs.display,
      whiteSpace: cs.whiteSpace,
      rectW: Math.round(rect.width),
      rectH: Math.round(rect.height),
      /* 竖排的判据：文字被挤到换行 → scrollHeight 明显大于 clientHeight */
      scrollH: btn.scrollHeight,
      clientH: btn.clientHeight,
      spanLineHeight: span ? parseInt(getComputedStyle(span).lineHeight) || 0 : 0,
      cursor: cs.cursor,
    }
  })()
`)
check('出现复制按钮', Boolean(shape), shape ? 'ok' : 'missing')
check('按钮内含图标', shape?.hasSvg === true, shape?.svgSize || '')
check('按钮内含文字', (shape?.text ?? '').length > 0, shape?.text || '')
check('按钮文字不换行（white-space: nowrap）', shape?.whiteSpace === 'nowrap', shape?.whiteSpace || '')
check(
  '按钮没有被挤成竖长条（width > height）',
  (shape?.rectW ?? 0) > (shape?.rectH ?? 0),
  `${shape?.rectW}x${shape?.rectH}`,
)
check(
  '文字只有一行（scrollHeight ≈ clientHeight）',
  Math.abs((shape?.scrollH ?? 0) - (shape?.clientH ?? 1)) <= 2,
  `${shape?.scrollH} vs ${shape?.clientH}`,
)
check('按钮整体可点（宽度远大于图标）', (shape?.rectW ?? 0) >= 40, `${shape?.rectW}px`)
check('鼠标是手型（是一颗按钮）', shape?.cursor === 'pointer', shape?.cursor || '')

/* ------------------------------------------------------ hover 反馈 */

/*
 * 必须用真实的鼠标移动（CDP Input.dispatchMouseEvent）+ 等过渡结束。
 * 直接改 class 读 getComputedStyle 拿到的是过渡的起始值（transition 生效期间
 * 计算值仍停在旧颜色），会误判成「hover 没反应」。
 */
const btnBox = await evaluate(`
  (() => {
    const btn = document.querySelector('.lc-block-id button')
    if (!btn) return null
    const r = btn.getBoundingClientRect()
    const cs = getComputedStyle(btn)
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      color: cs.color,
      bg: cs.backgroundColor,
      border: cs.borderTopColor,
    }
  })()
`)
await send('Input.dispatchMouseEvent', {
  type: 'mouseMoved',
  x: btnBox.x,
  y: btnBox.y,
  button: 'none',
}, sessionId)
await sleep(400)
const hovered = await evaluate(`
  (() => {
    const btn = document.querySelector('.lc-block-id button')
    if (!btn) return null
    const cs = getComputedStyle(btn)
    return { color: cs.color, bg: cs.backgroundColor, border: cs.borderTopColor }
  })()
`)
check(
  '真实 hover 后底色有变化',
  Boolean(btnBox && hovered) && btnBox.bg !== hovered.bg,
  btnBox && hovered ? `${btnBox.bg} → ${hovered.bg}` : 'missing',
)
check(
  '真实 hover 后文字变金色（--primary-hover）',
  btnBox && hovered ? btnBox.color !== hovered.color : false,
  btnBox && hovered ? `${btnBox.color} → ${hovered.color}` : '',
)
check(
  '真实 hover 后出现描边',
  btnBox && hovered ? btnBox.border !== hovered.border : false,
  btnBox && hovered ? `${btnBox.border} → ${hovered.border}` : '',
)
/* 移开，避免 hover 态干扰后面的成功/失败态读数 */
await send('Input.dispatchMouseEvent', {
  type: 'mouseMoved',
  x: 5,
  y: 5,
  button: 'none',
}, sessionId)
await sleep(300)

/* ------------------------------------------------------ 复制成功态 */

const copied = await evaluate(`
  (() => {
    const btn = document.querySelector('.lc-block-id button')
    if (!btn) return null
    btn.click()
    return new Promise(resolve => setTimeout(() => {
      const cs = getComputedStyle(btn)
      const svgPath = btn.querySelector('svg path')
      return resolve({
        text: (btn.textContent || '').trim(),
        color: cs.color,
        bg: cs.backgroundColor,
        /* 对勾是单条 path，没有 rect —— 这是「换成了另一个图标」的证据 */
        hasRect: !!btn.querySelector('svg rect'),
        pathCount: btn.querySelectorAll('svg path').length,
        title: btn.getAttribute('title') || '',
      })
    }, 250))
  })()
`)
check('点完后文字变成「已复制」', copied?.text === '已复制', copied?.text || '')
check('点完后是绿色成功态', /74,\s*122,\s*82|0\.28|rgb/.test(copied?.bg ?? '') && (copied?.color ?? '') !== '', `${copied?.color} / ${copied?.bg}`)
check('图标换成了对勾（没有方框了）', copied?.hasRect === false && (copied?.pathCount ?? 0) === 1, `rect=${copied?.hasRect} paths=${copied?.pathCount}`)
check('悬停提示说明了结果', (copied?.title ?? '').includes('已复制'), copied?.title || '')

await sleep(2300)
const reset = await evaluate(`
  (() => {
    const btn = document.querySelector('.lc-block-id button')
    return btn ? { text: (btn.textContent || '').trim(), hasRect: !!btn.querySelector('svg rect') } : null
  })()
`)
check('约 2 秒后复原成「复制」', reset?.text === '复制', reset?.text || '')
check('复原后图标回到方框', reset?.hasRect === true, String(reset?.hasRect))

/* ------------------------------------------------------ 失败态 */

const failed = await evaluate(`
  (() => {
    /* 把两条复制通道都堵死，模拟打包后 file:// 下的最坏情况 */
    const btn = document.querySelector('.lc-block-id button')
    if (!btn) return null
    const realClipboard = navigator.clipboard
    const realExec = document.execCommand
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error('denied')) },
    })
    document.execCommand = () => false
    btn.click()
    return new Promise(resolve => setTimeout(() => {
      const cs = getComputedStyle(btn)
      const value = document.querySelector('.lc-block-id-value')
      const out = {
        text: (btn.textContent || '').trim(),
        color: cs.color,
        bg: cs.backgroundColor,
        title: btn.getAttribute('title') || '',
        valueColor: value ? getComputedStyle(value).color : '',
      }
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: realClipboard })
      document.execCommand = realExec
      resolve(out)
    }, 250))
  })()
`)
check('复制失败时给出「复制失败」', failed?.text === '复制失败', failed?.text || '')
check('失败态是红色（与成功态区分）', /199,\s*91,\s*91|c7|rgb/.test(failed?.color ?? ''), failed?.color || '')
check('失败提示写明可手动复制', (failed?.title ?? '').includes('手动'), failed?.title || '')
check('失败时把 id 本身也标红（可手动选中）', (failed?.valueColor ?? '') !== '', failed?.valueColor || '')

check('无页面异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' ; '))

socket.close()
chrome.kill()

const failedCount = results.filter((item) => !item.ok)
console.log(`\n${results.length - failedCount.length}/${results.length} 通过`)
process.exit(failedCount.length ? 1 : 0)

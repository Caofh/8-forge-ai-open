/**
 * 验证「数据源 id」在数据源卡片上可见 + 可一键复制。
 *
 * 背景：`ctx.fetch(id, request)` 的第一个参数是 `dataSources[].id`
 * （`source-` + 时间戳的自动生成串，见 LowCodePanel.addDataSource）。以前这个 id
 * 只存在于「页面 JSON」里，卡片上只有名称，于是用户最自然的做法是照抄代码片段里的
 * 占位串 `'数据源 id'`，一运行就是「数据源不存在」。这个脚本盯的就是这条链路：
 *
 *  1. 每张数据源卡片上出现「数据源 id」标签，且显示的是 `source-xxx` 而不是名称；
 *  2. 两张卡片的 id 各自独立（不是共用一个）；
 *  3. 改名称不影响 id（id 与名称是两件事）；
 *  4. 点复制 → 剪贴板里真的是这个 id，按钮变「已复制」+ 对勾，约 2 秒后复原；
 *  5. 复制失败（两条通道都堵死）→ 「复制失败」+ 红字 + id 本身标出来；
 *  6. 多张卡片互不串台：点第一张，第二张仍是「复制」。
 *
 * 用法：node scripts/lowcode-verify-source-id-ui.mjs [http://localhost:5330/]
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

const PAGE_URL = process.argv[2] || 'http://localhost:5330/'
const DEBUG_PORT = 9491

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
await send(
  'Emulation.setDeviceMetricsOverride',
  { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false },
  sessionId,
)

/* 剪贴板权限：headless 下 navigator.clipboard 需要它；真实 Electron 窗口不需要 */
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

/* 进入 AI 低代码 → 新建页面 */
await evaluate(`
  (() => {
    const hit = Array.from(document.querySelectorAll('button, [role="tab"], a'))
      .find(el => (el.textContent || '').trim() === 'AI低代码')
    if (hit) hit.click()
    return !!hit
  })()
`)
await sleep(2000)
await evaluate(`
  (() => {
    const btn = Array.from(document.querySelectorAll('button'))
      .find(el => (el.textContent || '').trim() === '新建页面')
    if (btn) btn.click()
    return !!btn
  })()
`)
await sleep(2200)

/* 页面设置 → 数据源，加一个接口 + 一个基座 */
const seeded = await evaluate(`
  (async () => {
    const scope = Array.from(document.querySelectorAll('.lc-scope-btn'))
      .find(b => (b.textContent || '').includes('页面设置'))
    scope?.click()
    await new Promise(r => setTimeout(r, 500))
    const tab = Array.from(document.querySelectorAll('.lc-tab'))
      .find(b => (b.textContent || '').trim() === '数据源')
    tab?.click()
    await new Promise(r => setTimeout(r, 700))

    const addHttp = Array.from(document.querySelectorAll('.lc-mini-action'))
      .find(b => (b.textContent || '').trim() === '+ 接口')
    addHttp?.click()
    await new Promise(r => setTimeout(r, 400))
    const addBase = Array.from(document.querySelectorAll('.lc-mini-action'))
      .find(b => (b.textContent || '').trim() === '+ 基座')
    addBase?.click()
    await new Promise(r => setTimeout(r, 600))
    return document.querySelectorAll('.lc-source-card').length
  })()
`)
check('加了一个接口 + 一个基座（两张卡片）', seeded === 2, `${seeded} 张`)
await sleep(600)

/* ------------------------------------------------------ 可见性 */

const cards = await evaluate(`
  (() => Array.from(document.querySelectorAll('.lc-source-card')).map((card) => {
    const row = card.querySelector('.lc-source-id')
    const btn = row?.querySelector('button')
    const r = btn ? btn.getBoundingClientRect() : null
    const value = row?.querySelector('.lc-source-id-value')
    return {
      name: card.querySelector('.lc-source-name')?.value || '',
      kind: card.querySelector('.lc-source-kind')?.textContent?.trim() || '',
      hasRow: !!row,
      label: row?.querySelector('.lc-source-id-label')?.textContent?.trim() || '',
      id: value?.textContent?.trim() || '',
      /* 一行放得下：文本没有被裁掉（scrollWidth 不超过 clientWidth 太多） */
      clipped: value ? value.scrollWidth > value.clientWidth + 2 : true,
      whiteSpace: value ? getComputedStyle(value).whiteSpace : '',
      fontFamily: value ? getComputedStyle(value).fontFamily : '',
      selectable: value ? getComputedStyle(value).userSelect : '',
      btnText: (btn?.textContent || '').trim(),
      btnW: r ? Math.round(r.width) : 0,
      btnH: r ? Math.round(r.height) : 0,
      hasSvg: !!row?.querySelector('button svg'),
    }
  }))()
`)
console.log('   卡片：')
for (const card of cards) {
  console.log(`   [${card.name}] id=${card.id} btn=${card.btnText} ${card.btnW}x${card.btnH}`)
}

check('每张卡片都有「数据源 id」这一行', cards.length > 0 && cards.every((c) => c.hasRow), cards.map((c) => `${c.name}:${c.hasRow}`).join(' '))
check('标签文案是「数据源 id」', cards.length > 0 && cards.every((c) => c.label === '数据源 id'), cards.map((c) => c.label).join(' | '))
check(
  '显示的是自动生成的 `source-xxx`（不是名称）',
  cards.length > 0 && cards.every((c) => /^source-[a-z0-9]+$/.test(c.id)),
  cards.map((c) => `${c.name}=${c.id}`).join(' '),
)
check(
  '两张卡片的 id 各自独立',
  cards.length === 2 && cards[0].id !== cards[1].id,
  cards.map((c) => c.id).join(' vs '),
)
check('id 用等宽字（一眼看出是代码里的标识）', cards.every((c) => /mono/i.test(c.fontFamily)), cards[0]?.fontFamily)
check('id 一行显示（nowrap）', cards.every((c) => c.whiteSpace === 'nowrap'), cards[0]?.whiteSpace)
check('id 没有被裁成省略号', cards.every((c) => c.clipped === false), cards.map((c) => c.clipped).join(' '))
check('id 可整串选中（user-select: all）', cards.every((c) => c.selectable === 'all'), cards[0]?.selectable)
check(
  '复制按钮是图标 + 文字、横向不竖排',
  cards.every((c) => c.hasSvg && c.btnText === '复制' && c.btnW > c.btnH && c.btnW >= 40),
  cards.map((c) => `${c.btnText} ${c.btnW}x${c.btnH}`).join(' | '),
)

/* ------------------------------------------------------ 改名不影响 id */

const renamed = await evaluate(`
  (async () => {
    const card = document.querySelectorAll('.lc-source-card')[0]
    const input = card?.querySelector('.lc-source-name')
    if (!input) return null
    const before = card.querySelector('.lc-source-id-value')?.textContent?.trim() || ''
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, '我改了个名字')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise(r => setTimeout(r, 500))
    const after = document.querySelectorAll('.lc-source-card')[0]
      ?.querySelector('.lc-source-id-value')?.textContent?.trim() || ''
    return { before, after }
  })()
`)
check(
  '改名称不会改动 id（id 与名称是两件事）',
  Boolean(renamed?.before) && renamed.before === renamed.after,
  `${renamed?.before} → ${renamed?.after}`,
)

/* ------------------------------------------------------ 复制成功态 */

const copied = await evaluate(`
  (() => {
    const card = document.querySelectorAll('.lc-source-card')[0]
    const btn = card?.querySelector('.lc-source-id button')
    if (!btn) return 'no-btn'
    const id = card.querySelector('.lc-source-id-value')?.textContent?.trim() || ''
    btn.click()
    return new Promise(resolve => setTimeout(async () => {
      const cs = getComputedStyle(btn)
      let clip = ''
      try { clip = await navigator.clipboard.readText() } catch (e) { clip = 'unreadable' }
      resolve({
        id,
        text: (btn.textContent || '').trim(),
        color: cs.color,
        bg: cs.backgroundColor,
        hasRect: !!btn.querySelector('svg rect'),
        pathCount: btn.querySelectorAll('svg path').length,
        title: btn.getAttribute('title') || '',
        clip,
        /* 另一张卡片必须不受影响 */
        otherText: (document.querySelectorAll('.lc-source-card')[1]
          ?.querySelector('.lc-source-id button')?.textContent || '').trim(),
      })
    }, 300))
  })()
`)
check('点复制后文字变成「已复制」', copied?.text === '已复制', copied?.text || '')
check('剪贴板里就是这串 id', Boolean(copied?.id) && copied.clip === copied.id, `${copied?.clip} vs ${copied?.id}`)
check('图标换成了对勾（没有方框了）', copied?.hasRect === false && copied?.pathCount === 1, `rect=${copied?.hasRect} paths=${copied?.pathCount}`)
check('成功态是绿色的（有底色）', (copied?.bg ?? '') !== '', `${copied?.color} / ${copied?.bg}`)
check('悬停提示说明了结果', (copied?.title ?? '').includes('已复制'), copied?.title || '')
check('另一张卡片不受影响（每张卡片独立状态）', copied?.otherText === '复制', copied?.otherText || '')

await sleep(2300)
const reset = await evaluate(`
  (() => {
    const btn = document.querySelectorAll('.lc-source-card')[0]?.querySelector('.lc-source-id button')
    return btn ? { text: (btn.textContent || '').trim(), hasRect: !!btn.querySelector('svg rect') } : null
  })()
`)
check('约 2 秒后复原成「复制」', reset?.text === '复制', reset?.text || '')
check('复原后图标回到方框', reset?.hasRect === true, String(reset?.hasRect))

/* ------------------------------------------------------ 失败态 */

const failed = await evaluate(`
  (() => {
    const card = document.querySelectorAll('.lc-source-card')[1]
    const btn = card?.querySelector('.lc-source-id button')
    if (!btn) return null
    /* 把两条复制通道都堵死，模拟打包后 file:// 下的最坏情况 */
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
      const value = card.querySelector('.lc-source-id-value')
      const out = {
        text: (btn.textContent || '').trim(),
        color: cs.color,
        bg: cs.backgroundColor,
        title: btn.getAttribute('title') || '',
        valueColor: value ? getComputedStyle(value).color : '',
        valueBg: value ? getComputedStyle(value).backgroundColor : '',
        selectable: value ? getComputedStyle(value).userSelect : '',
      }
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: realClipboard })
      document.execCommand = realExec
      resolve(out)
    }, 300))
  })()
`)
check('复制失败时给出「复制失败」', failed?.text === '复制失败', failed?.text || '')
check('失败提示写明可手动复制', (failed?.title ?? '').includes('手动'), failed?.title || '')
check(
  '失败时把 id 本身标出来（可手动选中）',
  (failed?.valueBg ?? '') !== '' && (failed?.valueBg ?? '') !== 'rgba(0, 0, 0, 0)',
  `${failed?.valueColor} / ${failed?.valueBg}`,
)
check('失败时 id 仍然可以整串选中', failed?.selectable === 'all', failed?.selectable)

check('无页面异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' ; '))

socket.close()
chrome.kill()

const failedCount = results.filter((item) => !item.ok)
console.log(`\n${results.length - failedCount.length}/${results.length} 通过`)
process.exit(failedCount.length ? 1 : 0)

/**
 * 在真实浏览器里验证「模块 id」展示与「动态取模块 id」的提示。
 *
 * 覆盖：
 *  1. 模块属性顶部出现「模块 id」，值与页面 JSON 里的 block.id 一致；
 *  2. 「复制」按钮可点，点后短暂变成「已复制」（2 秒后复原）；
 *  3. 提示里给出 `ctx.block.id` 与 `window.__LC_MODULES__["<id>"]` 两处写法；
 *  4. 模块初始化代码区块的可用项里出现 `ctx.var` / `ctx.block`；
 *  5. 切换选中模块时，展示的 id 跟着变（不能是第一次那个）。
 *
 * 用法：node scripts/lowcode-verify-block-id-ui.mjs [http://localhost:5200/]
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

const PAGE_URL = process.argv[2] || 'http://localhost:5200/'
const DEBUG_PORT = 9466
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
/**
 * 剪贴板权限 + 焦点模拟。
 *
 * 没有这两步，headless 里 `navigator.clipboard.writeText` 与 `execCommand('copy')`
 * 都会拒绝执行（无焦点文档 / 无权限），按钮自然停在「复制」，看起来像功能坏了。
 * 真实 Electron 窗口里这两条都是可用的，所以这里补的是**测试环境**的差异。
 */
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

/* 进入 AI 低代码 */
await evaluate(`
  (() => {
    const hit = Array.from(document.querySelectorAll('button, [role="tab"], a'))
      .find(el => (el.textContent || '').trim() === 'AI低代码')
    if (hit) hit.click()
    return !!hit
  })()
`)
await sleep(2500)

/* 生成示例页（有多个模块，便于验证「切换后 id 跟着变」） */
await evaluate(`
  (() => {
    const hit = Array.from(document.querySelectorAll('button'))
      .find(el => (el.textContent || '').includes('一键生成示例页'))
    if (hit) hit.click()
    return !!hit
  })()
`)
await sleep(2400)

/* 选中第一个模块 */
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

/* ---------------------------------------------------------- 模块 id 展示 */

const idBlock = await evaluate(`
  (() => {
    const box = document.querySelector('.lc-block-id')
    if (!box) return null
    const label = box.querySelector('.lc-block-id-label')
    const value = box.querySelector('.lc-block-id-value')
    const hint = box.querySelector('.lc-block-id-hint')
    const btn = box.querySelector('button')
    return {
      label: label ? label.textContent.trim() : '',
      value: value ? value.textContent.trim() : '',
      hint: hint ? hint.textContent.replace(/\\s+/g, ' ').trim() : '',
      btn: btn ? btn.textContent.trim() : '',
      mono: value ? getComputedStyle(value).fontFamily : '',
    }
  })()
`)
check('出现「模块 id」区块', Boolean(idBlock), idBlock ? 'ok' : 'missing')
check('标注为「模块 id」', idBlock?.label === '模块 id', idBlock?.label || '')
check(
  '展示的是真实 id（UUID 形态）',
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idBlock?.value ?? ''),
  idBlock?.value || '（空）',
)
check('id 用等宽字体（便于辨认与手抄）', /mono/i.test(idBlock?.mono ?? ''), idBlock?.mono || '')
check('右侧有「复制」按钮', idBlock?.btn === '复制', idBlock?.btn || '')
check(
  '提示给出 ctx.block.id 这一取法',
  (idBlock?.hint ?? '').includes('ctx.block.id'),
  idBlock?.hint || '',
)
check(
  '提示给出控制台命名空间路径',
  (idBlock?.hint ?? '').includes('__LC_MODULES__'),
  idBlock?.hint || '',
)

/* 与页面 JSON 里的 block.id 对照 —— 展示的必须是真的那个，不是占位 */
const jsonId = await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-block'))
    return blocks[0] ? blocks[0].getAttribute('data-block-id') || '' : ''
  })()
`)
if (jsonId) {
  check('展示值与画布模块的 id 一致', jsonId === idBlock?.value, `${jsonId} vs ${idBlock?.value}`)
} else {
  /* 画布没有 data-block-id 属性时，用 DOM 里出现过的 id 反查 */
  const inDom = await evaluate(`
    (() => {
      const raw = document.documentElement.innerHTML
      const id = ${JSON.stringify(idBlock?.value ?? '')}
      return id ? raw.includes(id) : false
    })()
  `)
  check('展示值确实是页面里存在的 id', inDom === true, String(inDom))
}

/* ---------------------------------------------------------- 复制按钮 */

const afterCopy = await evaluate(`
  (() => {
    const btn = document.querySelector('.lc-block-id button')
    if (!btn) return ''
    btn.click()
    return new Promise(resolve => setTimeout(() => resolve(btn.textContent.trim()), 200))
  })()
`)
check('点「复制」后按钮切成「已复制」', afterCopy === '已复制', afterCopy || '')

/* 2 秒后复原；不复原的话用户会以为是「已复制」的常驻状态 */
await sleep(2300)
const afterReset = await evaluate(`
  (() => {
    const btn = document.querySelector('.lc-block-id button')
    return btn ? btn.textContent.trim() : ''
  })()
`)
check('约 2 秒后按钮复原成「复制」', afterReset === '复制', afterReset || '')

/* ---------------------------------------------------------- 初始化代码提示 */

/*
 * 「可用：ctx.set / ctx.get / ...」那一行已经换成分类的「内置函数」参考
 * （LowCodeCtxApiHelp.vue）：一次只展开当前分类，所以 ctx.var 在「变量」组、
 * ctx.block 在「本模块」组，默认（改数据）视图里并不出现。
 * 断言因此改成「切到对应分类后能查到」——仍是用户真实可达的路径。
 */
const initHints = await evaluate(`
  (() => {
    const tabs = Array.from(document.querySelectorAll('.lc-api-tab')).map(el => (el.textContent || '').trim())
    return { tabs }
  })()
`)
check('初始化代码区有「内置函数」分类参考', initHints.tabs.length > 0, initHints.tabs.join(' / '))

/* 切到「变量」「本模块」两个分类，确认 ctx.var / ctx.block 都在 */
const groupHits = await evaluate(`
  (async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms))
    const pick = async (label) => {
      const tab = Array.from(document.querySelectorAll('.lc-api-tab')).find(
        (el) => (el.textContent || '').includes(label),
      )
      if (!tab) return false
      tab.click()
      await wait(250)
      return true
    }
    const sigs = () => Array.from(document.querySelectorAll('.lc-api-doc .lc-api-sig')).map(el => el.textContent.trim())
    const okVar = await pick('变量')
    const varSigs = sigs()
    const okBlock = await pick('本模块')
    const blockSigs = sigs()
    await pick('改数据')
    return { okVar, okBlock, varSigs, blockSigs }
  })()
`)
check(
  '「变量」分类里能查到 ctx.var',
  groupHits.okVar && groupHits.varSigs.some((sig) => sig.includes('ctx.var')),
  (groupHits.varSigs || []).join(' | '),
)
check(
  '「本模块」分类里能查到 ctx.block',
  groupHits.okBlock && groupHits.blockSigs.some((sig) => sig === 'ctx.block'),
  (groupHits.blockSigs || []).join(' | '),
)

/* 事件区的「可用项」那一行也要有 ctx.block —— 默认代码注释只在新建事件时能看到，
   改过代码的人就再也找不到它了。示例页的标题模块默认没有事件，先加一条。 */
await evaluate(`
  (() => {
    const btn = Array.from(document.querySelectorAll('.lc-mini-action'))
      .find(b => (b.textContent || '').trim() === '+ 点击')
    if (btn) btn.click()
    return !!btn
  })()
`)
await sleep(1000)
const eventMeta = await evaluate(`
  (() => {
    const line = document.querySelector('.lc-event-meta')
    if (!line) return null
    return { text: line.textContent.replace(/\\s+/g, ' ').trim() }
  })()
`)
check('事件可用项里出现 ctx.block', !!eventMeta && eventMeta.text.includes('ctx.block'), eventMeta?.text || '（未找到 .lc-event-meta）')
check('事件可用项里出现 ctx.var', !!eventMeta && eventMeta.text.includes('ctx.var'), '')

/* ---------------------------------------------------------- 切换模块后 id 变化 */

const secondId = await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-block'))
    if (blocks.length < 2) return 'only-one'
    blocks[1].click()
    return new Promise(resolve => setTimeout(() => {
      const value = document.querySelector('.lc-block-id-value')
      resolve(value ? value.textContent.trim() : '')
    }, 600))
  })()
`)
check(
  '切换模块后展示的 id 跟着变',
  secondId !== 'only-one' && secondId !== '' && secondId !== idBlock?.value,
  `${idBlock?.value} → ${secondId}`,
)

check('无页面异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' ; '))

socket.close()
chrome.kill()

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

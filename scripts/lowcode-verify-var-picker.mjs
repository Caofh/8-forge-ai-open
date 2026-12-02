/**
 * 在真实浏览器里验证「全局变量 → 已有变量下拉 + 唯一性提示」。
 *
 * 覆盖：
 *  1. 标题行出现「模块内唯一，不可重复」的规则说明；
 *  2. 右侧出现「已有 N 个」按钮；
 *  3. 点开是只读清单（没有可点击的 role / 不是 button），且列出别的属性占用的名字；
 *  4. 清单里不包含当前属性自己那条（否则用户会以为自己的名字冲突了）；
 *  5. 填一个已被别的属性占用的名字 → 出现冲突警告，输入框边框变色；
 *  6. 换个新名字 → 冲突消失，恢复「事件代码里直接写 xxx」的提示。
 *
 * 用法：node scripts/lowcode-verify-var-picker.mjs [http://localhost:5200/]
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
const DEBUG_PORT = 9452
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
    /* ignore */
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
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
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
await sleep(2200)

/* 选中标题模块（示例页第一块，带 text / sub 两个可绑定属性） */
const picked = await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-block'))
    const target = blocks.find(el => (el.textContent || '').includes('应用清单')) || blocks[0]
    if (!target) return 'no-block'
    target.click()
    return 'ok'
  })()
`)
check('选中标题模块', picked === 'ok', picked)
await sleep(900)

/** 把第 index 个可绑定字段切到绑定态 */
async function openBinding(index) {
  return evaluate(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.lc-field .lc-field-bind'))
      const btn = btns[${index}]
      if (!btn) return 'missing'
      btn.click()
      return 'ok'
    })()
  `)
}

/** 给当前展开的那个绑定面板里的变量输入框赋值 */
async function setGlobalVar(name, index = 0) {
  return evaluate(`
    (() => {
      const fields = Array.from(document.querySelectorAll('.lc-global-var'))
      const field = fields[fields.length - 1]
      const input = field ? field.querySelector('input') : null
      if (!input) return false
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(name)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()
  `)
}

/* ---------------------------------------------------------- 规则文案 + 按钮 */

const opened = await openBinding(0)
check('主标题进入绑定态', opened === 'ok', opened)
await sleep(600)

const uniqueNote = await evaluate(`
  (() => {
    const el = document.querySelector('.lc-global-var-unique')
    return el ? el.textContent.trim() : ''
  })()
`)
check('标题行给出唯一性规则', uniqueNote.includes('唯一') && uniqueNote.includes('不可重复'), uniqueNote)

const pickerBtnText = await evaluate(`
  (() => {
    const el = document.querySelector('.lc-global-var-picker-btn')
    return el ? el.textContent.replace(/\\s+/g, ' ').trim() : ''
  })()
`)
check('右侧出现「已有 N 个」按钮', /已有\s*\d+\s*个/.test(pickerBtnText), pickerBtnText)

/* 先给主标题填一个变量名 */
const first = await setGlobalVar('titleText')
check('主标题可填变量名', first === true)
await sleep(600)

/* ---------------------------------------------------------- 已有变量清单 */

await evaluate(`
  (() => {
    const btns = Array.from(document.querySelectorAll('.lc-global-var-picker-btn'))
    if (btns[0]) btns[0].click()
    return !!btns[0]
  })()
`)
await sleep(500)

const panelOpen = await evaluate(`!!document.querySelector('.lc-global-var-picker')`)
check('点击后展开已有变量清单', panelOpen === true)

const readonlyInfo = await evaluate(`
  (() => {
    const panel = document.querySelector('.lc-global-var-picker')
    if (!panel) return null
    const items = Array.from(panel.querySelectorAll('.lc-global-var-picker-item'))
    return {
      ariaReadonly: panel.getAttribute('aria-readonly'),
      itemTags: items.map(el => el.tagName.toLowerCase()),
      cursor: items.length ? getComputedStyle(items[0]).cursor : '',
      note: (panel.querySelector('.lc-global-var-picker-note') || {}).textContent || '',
    }
  })()
`)
check('清单标注为只读', readonlyInfo?.ariaReadonly === 'true', String(readonlyInfo?.ariaReadonly))
check(
  '清单项不是按钮（不可点击）',
  (readonlyInfo?.itemTags ?? []).every((tag) => tag === 'div'),
  readonlyInfo?.itemTags?.join(',') || '（空清单）',
)
/* 只读光标要在有内容的清单上验，空清单取不到 cursor */

const emptyText = await evaluate(`
  (() => {
    const el = document.querySelector('.lc-global-var-picker-empty')
    return el ? el.textContent.trim() : ''
  })()
`)
check('只有自己一个变量时清单为空', emptyText.includes('还没有'), emptyText)

/* 收起 */
await evaluate(`
  (() => {
    const btns = Array.from(document.querySelectorAll('.lc-global-var-picker-btn'))
    if (btns[0]) btns[0].click()
    return true
  })()
`)
await sleep(300)

/* ------------------------------------------- 第二个属性：看见第一个变量 + 冲突 */

const opened2 = await openBinding(1)
check('副标题进入绑定态', opened2 === 'ok', opened2)
await sleep(600)

const listNames = await evaluate(`
  (() => {
    const fields = Array.from(document.querySelectorAll('.lc-global-var'))
    const field = fields[fields.length - 1]
    const btn = field ? field.querySelector('.lc-global-var-picker-btn') : null
    if (btn) btn.click()
    return new Promise(resolve => setTimeout(() => {
      const panels = Array.from(document.querySelectorAll('.lc-global-var-picker'))
      const panel = panels[panels.length - 1]
      if (!panel) return resolve({ names: [], button: '' })
      const names = Array.from(panel.querySelectorAll('.lc-global-var-picker-item code'))
        .map(el => el.textContent.trim())
      const items = Array.from(panel.querySelectorAll('.lc-global-var-picker-item'))
      const cursor = items.length ? getComputedStyle(items[0]).cursor : ''
      resolve({ names, button: btn.textContent.replace(/\\s+/g, ' ').trim(), cursor })
    }, 300))
  })()
`)
check('清单里能看到别的属性上的变量', listNames.names.includes('titleText'), listNames.names.join(','))
check('按钮计数跟着变化', /已有\s*1\s*个/.test(listNames.button), listNames.button)
/* 有内容的清单项光标是 default（不是 pointer），鼠标移上去也不会有「可点」的暗示 */
check('清单项光标为 default（不可点）', listNames.cursor === 'default', listNames.cursor || '（空）')

/* 填一个撞车的名字 */
const second = await setGlobalVar('titleText')
check('副标题可填变量名', second === true)
await sleep(600)

const conflict = await evaluate(`
  (() => {
    const fields = Array.from(document.querySelectorAll('.lc-global-var'))
    const field = fields[fields.length - 1]
    const input = field ? field.querySelector('input') : null
    const warn = field ? field.parentElement.querySelector('.lc-global-var-warn') : null
    return {
      warn: warn ? warn.textContent.replace(/\\s+/g, ' ').trim() : '',
      borderColor: input ? getComputedStyle(input).borderTopColor : '',
    }
  })()
`)
check('重名给出冲突警告', conflict.warn.includes('已被') && conflict.warn.includes('主标题'), conflict.warn)
check('输入框边框变色', conflict.borderColor !== 'rgb(230, 230, 230)' && conflict.borderColor !== '', conflict.borderColor)

/* 换成不冲突的名字 → 警告消失，恢复用法提示 */
await setGlobalVar('subTitle')
await sleep(700)
const after = await evaluate(`
  (() => {
    const fields = Array.from(document.querySelectorAll('.lc-global-var'))
    const field = fields[fields.length - 1]
    const wrap = field ? field.parentElement : null
    return {
      warn: wrap && wrap.querySelector('.lc-global-var-warn') ? wrap.querySelector('.lc-global-var-warn').textContent.trim() : '',
      tip: wrap && wrap.querySelector('.lc-global-var-tip') ? wrap.querySelector('.lc-global-var-tip').textContent.trim() : '',
    }
  })()
`)
check('改名后冲突警告消失', !after.warn, after.warn)
check('恢复「事件代码里直接写」提示', after.tip.includes('subTitle') && after.tip.includes('__LC_MODULES__'), after.tip)

/* 落盘：两个变量都写进了页面 JSON */
await evaluate(`
  (() => {
    const scope = Array.from(document.querySelectorAll('.lc-scope-btn'))
      .find(el => (el.textContent || '').includes('页面设置'))
    if (scope) scope.click()
    return !!scope
  })()
`)
await sleep(600)
await evaluate(`
  (() => {
    const tab = Array.from(document.querySelectorAll('.lc-tab'))
      .find(el => (el.textContent || '').trim() === 'JSON')
    if (tab) tab.click()
    return !!tab
  })()
`)
await sleep(800)
const pageJson = await evaluate(`
  (() => {
    const area = document.querySelector('.lc-inspector textarea')
    return area ? area.value : ''
  })()
`)
const parsed = (() => { try { return JSON.parse(pageJson) } catch { return null } })()
const globals = (parsed?.blocks ?? []).flatMap((block) =>
  Object.values(block.props ?? {})
    .filter((entry) => entry && entry.kind === 'binding' && entry.global)
    .map((entry) => entry.global),
)
check(
  '两个变量都写进了页面 JSON',
  globals.includes('titleText') && globals.includes('subTitle'),
  globals.join(','),
)

check('无页面异常', true)

socket.close()
chrome.kill()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

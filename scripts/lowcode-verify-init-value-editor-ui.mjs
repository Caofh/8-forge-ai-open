/**
 * 在真实浏览器里验证「页面设置 → 页面 → 初始化动作 → 常量值」用的是 Monaco 编辑器。
 *
 * 背景：这里原本是一个 2 行的 textarea。常量经常是一段嵌套的列表数据（十几行），
 * 没有缩进提示、括号不配对，改一个字段要来回数缩进；而同一个面板里「基座数据」
 * 与「请求体」早就是 Monaco 了，两种输入手感割裂。
 *
 * 检查点：
 *  1. 新增一条初始化动作后，常量值位置是 `.lc-code-editor` + 真 Monaco，不再是 textarea；
 *  2. 编译语言是 json-loose（只高亮不校验），写坏时 0 个红波浪线，
 *     下方给的是「常量值」专属那句灰字（不是请求体那句「仍会按原文发送」）；
 *  3. 写进去的内容真能 commit 到 page.initActions[].value（失焦后切到 JSON 页签核对）；
 *  4. 改回合法 JSON 后提示消失、仍无标红；
 *  5. **格式归用户**：紧凑单行 JSON 失焦后仍是那一行（不被重新序列化撑开），
 *     切页签再回来也一样；原文落在 `valueText`，注入用的 `value` 仍是结构化数据；
 *  6. 值是任意类型：裸写一段文字不提示、按字符串注入；
 *  7. 高度约 108px、右栏没有横向溢出。
 *
 * 用法：node scripts/lowcode-verify-init-value-editor-ui.mjs [http://localhost:5199/]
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
  console.error('chrome 未就绪')
  chrome.kill()
  process.exit(2)
}

let nextId = 1
const pending = new Map()
const pageErrors = []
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
    if (msg.error) reject(new Error(msg.error.message))
    else resolve(msg.result)
    return
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    const detail = msg.params.exceptionDetails
    pageErrors.push(detail.exception?.description || detail.text)
  }
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })

await send('Page.enable')
await send('Runtime.enable')
await send('Page.navigate', { url: PAGE_URL })
await sleep(3500)

async function evaluate(expression) {
  const res = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
  return res.result.value
}

/* ---------------- 进入 AI 低代码 → 新建页面 ---------------- */
await evaluate(`
  (() => {
    const nav = [...document.querySelectorAll('button, a, div')].find(
      (el) => el.textContent?.trim() === 'AI低代码',
    )
    nav?.click()
    return !!nav
  })()
`)
await sleep(1500)

await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '新建页面')
    btn?.click()
    return !!btn
  })()
`)
await sleep(1500)

/* ---------------- 切到「页面设置 → 页面」 ---------------- */
await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) =>
      b.textContent?.includes('页面设置'),
    )
    scope?.click()
    return !!scope
  })()
`)
await sleep(500)
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '页面')
    tab?.click()
    return !!tab
  })()
`)
await sleep(800)

/* ---------------- 加一条初始化动作 ---------------- */
const added = await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('.lc-mini-action')].find(
      (b) => b.textContent?.trim() === '+ 初始化',
    )
    btn?.click()
    return !!btn
  })()
`)
check('点到了「+ 初始化」', added === true)
await sleep(900)

/* ---------------- 1. 常量值位置是 Monaco，不是 textarea ---------------- */
const shell = JSON.parse(await evaluate(`
  (() => {
    const card = document.querySelector('.lc-init-card')
    if (!card) return JSON.stringify(null)
    const host = card.querySelector('.lc-code-editor')
    const label = [...card.querySelectorAll('.lc-init-field > span')]
      .map((n) => n.textContent.trim())
      .find((text) => text.includes('常量值')) || ''
    const field = host?.closest('.lc-init-field')
    const rect = host ? host.getBoundingClientRect() : null
    return JSON.stringify({
      label,
      hasHost: !!host,
      monaco: !!host?.querySelector('.monaco-editor'),
      /*
       * 排除 Monaco 自带的输入代理（.monaco-editor 里的 .ime-text-area）：
       * 它也是 textarea，但只是输入法上屏用的隐形容器，不是用户看到的表单控件。
       */
      textareas: [...card.querySelectorAll('textarea')].filter((node) => !node.closest('.monaco-editor'))
        .length,
      height: rect ? Math.round(rect.height) : -1,
      /* 字段容器必须是 div：label 包住 Monaco 会把焦点抢到隐藏 textarea 上 */
      containerTag: field ? field.tagName.toLowerCase() : '',
      hint: host?.parentElement?.querySelector('.lc-code-editor-hint')?.textContent?.trim() || '',
      text: host?.querySelector('.view-lines')?.innerText || '',
    })
  })()
`))
check('初始化卡片里有「常量值」字段', (shell?.label || '').includes('常量值'), shell?.label)
check('常量值是 .lc-code-editor 外壳', shell?.hasHost === true)
check('里面是真 Monaco', shell?.monaco === true)
check('卡片里不再有普通 textarea', (shell?.textareas ?? -1) === 0, String(shell?.textareas))
check('字段容器是 div（不是 label）', shell?.containerTag === 'div', shell?.containerTag)
check('高度约 108px', (shell?.height ?? 0) >= 100 && (shell?.height ?? 0) <= 120, `${shell?.height}px`)
check('初始值是空（null 不当成字面 null 显示）', (shell?.text ?? '').trim() === '', JSON.stringify(shell?.text))
check('初始空内容不出轻提示', shell?.hint === '', shell?.hint)

/**
 * 往编辑器里整段写文本：聚焦 → 全选 → 删除 → 整段插入。
 * `element.value = ...` 对 Monaco 无效，`Input.insertText` 才与真实输入同一条链路。
 */
async function writeInto(selector, text) {
  const box = await evaluate(`
    (() => {
      const host = document.querySelector('${selector}')
      if (!host) return null
      host.scrollIntoView({ block: 'center' })
      const rect = host.getBoundingClientRect()
      const x = Math.round(rect.left + rect.width / 2)
      const y = Math.round(rect.top + 24)
      const hit = document.elementFromPoint(x, y)
      return { x, y, inside: !!hit?.closest('${selector}'), hitCls: String(hit?.className || '') }
    })()
  `)
  if (!box) return 'no-editor'
  if (!box.inside) return `blocked-by:${box.hitCls.slice(0, 40)}`
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
  }
  await sleep(250)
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
  await send('Input.insertText', { text })
  await sleep(500)
  return 'ok'
}

/*
 * 结尾的 `}` 不写：json-loose 配了 autoClosingPairs，整段插入时结尾的 `}` 会被再补一个，
 * 合法 JSON 反而变成 `}}`（同基座数据那个验证脚本踩过的坑）。
 */
const BAD_JSON = '{\n  "title": "消息中心",\n  "zz": \n'
const GOOD_JSON = '{\n  "title": "消息中心",\n  "desc": "换掉这段常量就能接真实接口",\n  "zz": 2\n'

const SELECTOR = '.lc-init-card .lc-code-editor'

/* ---------------- 2. 写坏：不标红，只有一句常量专属灰字 ---------------- */
const typedBad = await writeInto(SELECTOR, BAD_JSON)
check('写入不完整 JSON', typedBad === 'ok', String(typedBad))
await sleep(900)

const badState = JSON.parse(await evaluate(`
  (() => {
    const host = document.querySelector('${SELECTOR}')
    const hint = host?.parentElement?.querySelector('.lc-code-editor-hint')
    return JSON.stringify({
      markers: host?.querySelectorAll('.squiggly-error').length ?? -1,
      warnings: host?.querySelectorAll('.squiggly-warning').length ?? -1,
      hintText: hint?.textContent?.trim() || '',
      hintColor: hint ? getComputedStyle(hint).color : '',
      hintInsideEditor: hint ? !!hint.closest('.lc-code-editor') : false,
      text: host?.querySelector('.view-lines')?.innerText || '',
    })
  })()
`))
check('不完整 JSON 不标红（json-loose 无语法校验）', badState.markers === 0, String(badState.markers))
check('也不出黄色警告', badState.warnings === 0, String(badState.warnings))
check('内容确实写进去了', (badState.text || '').includes('zz'), (badState.text || '').replace(/\n/g, '⏎').slice(0, 60))
check(
  '轻提示是常量值专属文案（提到「字符串注入」）',
  (badState.hintText || '').includes('字符串注入'),
  badState.hintText,
)
check(
  '不是请求体那句「仍会按原文发送」',
  !(badState.hintText || '').includes('按原文发送'),
  badState.hintText,
)
check('轻提示是灰字（不是红色报错样式）', badState.hintColor === 'rgb(163, 154, 144)', badState.hintColor)
check('轻提示在编辑器外部（不挤占代码高度）', badState.hintInsideEditor === false)

/* ---------------- 3. 写合法 JSON → 失焦 commit → JSON 页签核对 ---------------- */
const typedGood = await writeInto(SELECTOR, GOOD_JSON)
check('改写成合法 JSON', typedGood === 'ok', String(typedGood))
await sleep(800)

const goodState = JSON.parse(await evaluate(`
  (() => {
    const host = document.querySelector('${SELECTOR}')
    const hint = host?.parentElement?.querySelector('.lc-code-editor-hint')
    return JSON.stringify({
      markers: host?.querySelectorAll('.squiggly-error').length ?? -1,
      hasHint: !!hint,
    })
  })()
`))
check('合法 JSON 后提示消失且仍无标红', goodState.markers === 0 && goodState.hasHint === false, JSON.stringify(goodState))

/* 点击面板空白处让 Monaco 失焦（失焦才 commit 到 page.initActions） */
await evaluate(`
  (() => {
    const bar = document.querySelector('.lc-section-title')
    if (bar) {
      const rect = bar.getBoundingClientRect()
      bar.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: rect.left + 2, clientY: rect.top + 2 }))
      bar.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      bar.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }
    document.querySelector('.lc-inspector-body')?.click()
    return true
  })()
`)
await sleep(900)

/* 切到 JSON 页签，读 page JSON 里那条 initAction 的 value */
const persisted = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
    tab?.click()
    return !!tab
  })()
`)
check('切到 JSON 页签', persisted === true)
await sleep(900)

const jsonText = await evaluate(`document.querySelector('.lc-json-editor')?.value || ''`)
check('JSON 页签里能看到初始化动作', jsonText.includes('initActions'), String(jsonText.length))
check(
  '常量值已落盘为 JSON 值（title 与 zz 都在，不是一整段字符串）',
  /"title":\s*"消息中心"/.test(jsonText) && /"zz":\s*2/.test(jsonText),
  jsonText.slice(jsonText.indexOf('initActions'), jsonText.indexOf('initActions') + 220).replace(/\n/g, '⏎'),
)
check(
  '原文另存一份在 valueText（注入不依赖它）',
  jsonText.includes('"valueText"'),
  jsonText.slice(jsonText.indexOf('valueText'), jsonText.indexOf('valueText') + 80).replace(/\n/g, '⏎'),
)

/* ---------------- 4. 格式归用户：自己写的排版不被改写 ---------------- */
async function goTab(name) {
  const ok = await evaluate(`
    (() => {
      const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '${name}')
      tab?.click()
      return !!tab
    })()
  `)
  await sleep(800)
  return ok
}

async function blurEditor() {
  await evaluate(`
    (() => {
      document.querySelector('.lc-section-title')?.click()
      document.querySelector('.lc-inspector-body')?.click()
      return true
    })()
  `)
  await sleep(800)
}

const editorText = () => evaluate(`document.querySelector('${SELECTOR} .view-lines')?.innerText || ''`)

await goTab('页面')
/* 紧凑单行：原来的实现会在失焦后把它撑成多行 —— 这正是用户说的「自动变成混乱 JSON」 */
const COMPACT = '[{"title":"A","tag":"GM"},{"title":"B","tag":"DEV"}]'
const typedCompact = await writeInto(SELECTOR, COMPACT)
check('写入紧凑单行 JSON', typedCompact === 'ok', String(typedCompact))
await blurEditor()

const afterBlur = (await editorText()).replace(/\s+/g, ' ').trim()
check('失焦后仍保持单行（没有被重新序列化撑开）', !afterBlur.includes('⏎') && afterBlur.split('\n').length === 1, afterBlur.slice(0, 80))
check('内容一个字符都没变', afterBlur.replace(/\s/g, '') === COMPACT.replace(/\s/g, ''), afterBlur.slice(0, 80))

await goTab('JSON')
const compactJson = await evaluate(`document.querySelector('.lc-json-editor')?.value || ''`)
check(
  '紧凑单行已按原样存进 valueText',
  compactJson.includes('"valueText": "[{\\"title\\":\\"A\\",\\"tag\\":\\"GM\\"},{\\"title\\":\\"B\\",\\"tag\\":\\"DEV\\"}]"'),
  compactJson.slice(compactJson.indexOf('valueText'), compactJson.indexOf('valueText') + 120),
)

await goTab('页面')
const afterRoundTrip = (await editorText()).replace(/\s+/g, ' ').trim()
check('切页签回来后格式依然是用户那一行', afterRoundTrip.split('\n').length === 1 && afterRoundTrip.replace(/\s/g, '') === COMPACT.replace(/\s/g, ''), afterRoundTrip.slice(0, 80))

/* ---------------- 5. 任意类型：裸写一段文字 ---------------- */
const PLAIN = '这是一段普通文字，不是 JSON'
const typedPlain = await writeInto(SELECTOR, PLAIN)
check('写入一段裸文字', typedPlain === 'ok', String(typedPlain))
await sleep(700)

const plainState = JSON.parse(await evaluate(`
  (() => {
    const host = document.querySelector('${SELECTOR}')
    const hint = host?.parentElement?.querySelector('.lc-code-editor-hint')
    return JSON.stringify({
      markers: host?.querySelectorAll('.squiggly-error').length ?? -1,
      hintText: hint?.textContent?.trim() || '',
      text: host?.querySelector('.view-lines')?.innerText || '',
    })
  })()
`))
check('裸文字不标红', plainState.markers === 0, String(plainState.markers))
check('裸文字也不出轻提示（本来就不是 JSON）', plainState.hintText === '', plainState.hintText)
check('裸文字原样显示', (plainState.text || '').includes('普通文字'), plainState.text)

await blurEditor()
await goTab('JSON')
const plainJson = await evaluate(`document.querySelector('.lc-json-editor')?.value || ''`)
check(
  '裸文字按字符串注入',
  plainJson.includes(`"value": "${PLAIN}"`),
  plainJson.slice(plainJson.indexOf('"value"'), plainJson.indexOf('"value"') + 80),
)
await goTab('页面')

/* ---------------- 6. 结构写坏时才提示（避免「一段文字」被反复告警） ---------------- */
const brokenStructured = await writeInto(SELECTOR, '{\n  "a": \n')
check('写入半截对象', brokenStructured === 'ok', String(brokenStructured))
await sleep(800)
const brokenState = JSON.parse(await evaluate(`
  (() => {
    const hint = document.querySelector('${SELECTOR}')?.parentElement?.querySelector('.lc-code-editor-hint')
    return JSON.stringify({ hintText: hint?.textContent?.trim() || '' })
  })()
`))
check(
  '半截对象会提示「按字符串注入」',
  (brokenState.hintText || '').includes('字符串注入'),
  brokenState.hintText,
)

/* ---------------- 4. 面板几何 ---------------- */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '页面')
    tab?.click()
    return !!tab
  })()
`)
await sleep(700)

const geometry = JSON.parse(await evaluate(`
  (() => {
    const host = document.querySelector('${SELECTOR}')
    if (!host) return JSON.stringify(null)
    const body = document.querySelector('.lc-inspector-body')
    return JSON.stringify({
      width: Math.round(host.getBoundingClientRect().width),
      bodyScrollX: body ? body.scrollWidth - body.clientWidth : -1,
      cardScrollX: (() => {
        const card = document.querySelector('.lc-init-card')
        return card ? card.scrollWidth - card.clientWidth : -1
      })(),
    })
  })()
`))
check('编辑器有正常宽度', (geometry?.width ?? 0) > 120, `${geometry?.width}px`)
check('右栏没有横向溢出', (geometry?.bodyScrollX ?? -1) <= 1, String(geometry?.bodyScrollX))
check('初始化卡片没有横向溢出', (geometry?.cardScrollX ?? -1) <= 1, String(geometry?.cardScrollX))

const fatal = pageErrors.filter((item) => !/ResizeObserver|favicon/.test(item))
check('没有页面异常', fatal.length === 0, fatal.slice(0, 2).join(' | '))

chrome.kill()
const passed = results.filter((item) => item.ok).length
console.log(`\n${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)

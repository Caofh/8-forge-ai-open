/**
 * 在真实浏览器里验证「页面设置 → 数据源 → 接口」的请求头 / 请求体是 Monaco。
 *
 * 背景：这两个框原来是 `<textarea>`，请求头只是「一行一个 key: value」的纯文本、
 * 请求体是 JSON 却没有任何高亮与括号匹配。换成 Monaco 后有几点必须盯住：
 *
 *  1. 两个框确实换成了 Monaco（外壳是 `.lc-code-editor`，里面是 `.monaco-editor`），
 *     且 class 能区分（`.is-source-headers` / `.is-source-body`），
 *     否则脚本与用户都很难指认「哪一个」；
 *  2. 请求头走的是自定义语言 `http-headers`（不是 json —— 否则整行标红），
 *     编辑后**真的落进页面数据**（`dataSources[].headers` 是对象，不是文本）；
 *  3. 请求体走 json-loose：语法正确时不标红，写坏时也不标红 —— 只在编辑器下方
 *     给一句灰字轻提示（请求体里写 `{{变量}}` / 只写一半都是正常用法，
 *     红波浪线是误报）；并且是「边输边生效」（live-update），不必失焦；
 *  4. GET 时不显示请求体（POST/PUT 才有），与改造前一致；
 *  5. 请求头里的 `{{变量}}` 高亮成 variable，不会被当语法错误。
 *
 * 用法：node scripts/lowcode-verify-source-editors-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9462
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
    const detail = msg.params.exceptionDetails
    pageErrors.push(detail.exception?.description || detail.text)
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

/* ---------------- 进入 AI 低代码 ---------------- */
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

await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '新建页面')
    btn?.click()
    return !!btn
  })()
`)
await sleep(1200)

/* ---------------- 铺一个 POST 接口（才有请求体） ---------------- */
const seeded = await evaluate(`
  (async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
    scope?.click()
    await new Promise((r) => setTimeout(r, 400))
    const jsonTab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
    jsonTab?.click()
    await new Promise((r) => setTimeout(r, 600))
    const ta = document.querySelector('.lc-inspector-body textarea')
    if (!ta) return 'no-textarea'
    const page = JSON.parse(ta.value)
    page.dataSources = [{
      id: 'src-post',
      name: '接口3',
      kind: 'http',
      method: 'POST',
      url: 'https://example.com/save',
      headers: { Authorization: 'Bearer {{token}}' },
      body: '{"a":1}',
      path: '',
      refreshInterval: 0,
    }]
    page.blocks = []
    setter.call(ta, JSON.stringify(page, null, 2))
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 300))
    const apply = [...document.querySelectorAll('.lc-inspector-body button')].find((b) => b.textContent?.trim() === '应用')
    apply?.click()
    return apply ? 'ok' : 'no-apply'
  })()
`)
check('铺好一个 POST 接口', seeded === 'ok', String(seeded))
await sleep(1200)

/* 切到「数据源」页签 */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '数据源')
    tab?.click()
    return !!tab
  })()
`)
await sleep(900)

/* ---------------- 1. 两个框都是 Monaco，且能分辨 ---------------- */
const shells = JSON.parse(await evaluate(`
  (() => {
    const card = document.querySelector('.lc-source-card')
    const head = card?.querySelector('.lc-code-editor.is-source-headers')
    const body = card?.querySelector('.lc-code-editor.is-source-body')
    return JSON.stringify({
      headerShell: !!head,
      bodyShell: !!body,
      headerMonaco: !!head?.querySelector('.monaco-editor'),
      bodyMonaco: !!body?.querySelector('.monaco-editor'),
      headerKind: head?.querySelector('.monaco-editor')?.className || '',
      /* 整张卡片里的原 textarea 都必须消失（含「试跑参数」里的请求体），
         否则就是「新旧并存」而不是「换掉」 */
      legacyTextarea: card ? [...card.querySelectorAll('textarea')]
        .filter((ta) => !ta.closest('.monaco-editor')).length : -1,
    })
  })()
`))
check('请求头外壳换成 .lc-code-editor', shells.headerShell === true)
check('请求头里真的是 Monaco', shells.headerMonaco === true, shells.headerKind.slice(0, 60))
check('请求体外壳换成 .lc-code-editor', shells.bodyShell === true)
check('请求体里真的是 Monaco', shells.bodyMonaco === true)
check('卡片里不再有裸 textarea（新旧并存）', shells.legacyTextarea === 0, String(shells.legacyTextarea))

/* ---------------- 2. 语言正确：请求头不是 json ---------------- */
const langs = JSON.parse(await evaluate(`
  (() => {
    const card = document.querySelector('.lc-source-card')
    const read = (sel) => {
      const box = card?.querySelector(sel)
      /* Monaco 把语言写在 data-* 上不靠谱，这里用 marker 与语法高亮间接判断：
         自定义 http-headers 语言下，冒号前的 key 会拿到 attribute.name 的样式
         （.mtk 的 class 由 vs 主题分配，值不固定，所以改看「有没有报错标记」）。 */
      return {
        text: box?.querySelector('.view-lines')?.innerText || '',
        errorMarkers: box?.querySelectorAll('.squiggly-error').length ?? -1,
      }
    }
    return JSON.stringify({
      headers: read('.lc-code-editor.is-source-headers'),
      body: read('.lc-code-editor.is-source-body'),
    })
  })()
`))
check(
  '请求头把已有内容渲染出来了（Authorization: Bearer {{token}}）',
  langs.headers.text.includes('Authorization') && langs.headers.text.includes('Bearer'),
  langs.headers.text.replace(/\n/g, '⏎').slice(0, 80),
)
check(
  '请求头里的 {{token}} 不被当成语法错误',
  langs.headers.errorMarkers === 0,
  String(langs.headers.errorMarkers),
)
check('请求体渲染出 {"a":1}', langs.body.text.includes('"a"'), langs.body.text.replace(/\n/g, '⏎'))

/*
 * key 的颜色必须**不是纯红**。
 *
 * vs 主题里 `attribute.name` 恰好是 #FF0000（原本想用它当「属性名」色），
 * 用在请求头上就是「每一行都像报错」。这里直接量计算后的颜色：
 * 纯红（rgb(255, 0, 0)）= 没换成 `key` token，其余任意颜色都算通过。
 */
const headerColors = JSON.parse(await evaluate(`
  (() => {
    const box = document.querySelector('.lc-code-editor.is-source-headers')
    const out = []
    box?.querySelectorAll('.view-line span span').forEach((s) => {
      /* 只收集「像 key」的那些：内容不含冒号、不以空格开头的片段 */
      const text = s.textContent || ''
      if (!text || text.includes(':') || text.startsWith(' ')) return
      out.push({ text, color: getComputedStyle(s).color })
    })
    return JSON.stringify(out)
  })()
`))
/* #FF0000 在不同浏览器里可能被算成 rgb(255, 0, 0) 或它的 hex，一律按纯红处理 */
const pureRed = headerColors.filter((c) => /^(rgb\(255, 0, 0\)|rgba\(255, 0, 0, 1\)|#ff0000)$/i.test(c.color))
check(
  '请求头的 key 不是纯红（不会被误读成语法错误）',
  headerColors.length > 0 && pureRed.length === 0,
  JSON.stringify(headerColors.slice(0, 3)),
)
check('合法 JSON 的请求体没有红色波浪线', langs.body.errorMarkers === 0, String(langs.body.errorMarkers))

/**
 * 往指定编辑器里整段写文本：聚焦 → 全选 → 删除 → 整段插入。
 *
 * Monaco 的输入不走真实 textarea，`element.value = ...` 这种写法对它无效；
 * 用 `Input.insertText` 是因为它和 IME 输入走同一条链路，Monaco 会当成真实输入
 * 处理（自动补全、语法校验都会触发），而直接 `setValue` 会绕过 model 上的这些机制。
 */
async function writeInto(selector, text) {
  const box = await evaluate(`
    (() => {
      const host = document.querySelector('${selector}')
      if (!host) return null
      const rect = host.getBoundingClientRect()
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + 24) }
    })()
  `)
  if (!box) return 'no-editor'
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
  await send('Input.insertText', { text })
  await sleep(400)
  return 'ok'
}

/** 失焦：点属性面板自身的空白处，避免作用域被切回模块属性 */
async function blur() {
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
  await sleep(400)
}

/* ---------------- 3. 改请求头 → 落进 dataSources[].headers ---------------- */
const typedHeaders = await writeInto(
  '.lc-code-editor.is-source-headers',
  'Authorization: Bearer abc\nX-Trace: {{trace}}\nContent-Type: application/json',
)
check('往请求头编辑器里写三行', typedHeaders === 'ok', String(typedHeaders))
await blur()

async function readSaved() {
  return evaluate(`
    (async () => {
      const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
      scope?.click()
      await new Promise((r) => setTimeout(r, 400))
      const jsonTab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
      jsonTab?.click()
      await new Promise((r) => setTimeout(r, 600))
      const ta = document.querySelector('.lc-inspector-body textarea')
      if (!ta) return 'no-textarea'
      const page = JSON.parse(ta.value)
      const src = (page.dataSources ?? []).find((s) => s.id === 'src-post')
      return JSON.stringify({ headers: src?.headers ?? null, body: src?.body ?? null })
    })()
  `)
}

const savedAfterHeaders = JSON.parse(await readSaved())
check(
  '请求头解析成对象落盘（不是原样文本）',
  savedAfterHeaders.headers &&
    savedAfterHeaders.headers.Authorization === 'Bearer abc' &&
    savedAfterHeaders.headers['X-Trace'] === '{{trace}}',
  JSON.stringify(savedAfterHeaders.headers),
)
check(
  'Content-Type 也进去了',
  savedAfterHeaders.headers?.['Content-Type'] === 'application/json',
  JSON.stringify(savedAfterHeaders.headers),
)

/* ---------------- 4. 请求体：不标红，只给一句轻提示 ---------------- */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '数据源')
    tab?.click()
    return !!tab
  })()
`)
await sleep(800)

const typedBodyBad = await writeInto(
  '.lc-code-editor.is-source-body',
  '{"keyword": ',
)
check('往请求体编辑器里写一段不完整 JSON', typedBodyBad === 'ok', String(typedBodyBad))
await sleep(900)

const badMarkers = await evaluate(`
  (() => {
    const box = document.querySelector('.lc-code-editor.is-source-body')
    return box?.querySelectorAll('.squiggly-error').length ?? -1
  })()
`)
check('不完整 JSON 也不标红（json-loose 无语法校验）', badMarkers === 0, String(badMarkers))

/*
 * 轻提示：一行灰字，且必须挂在编辑器**外面**（兄弟节点）。
 * 塞进定高的根节点里会把最后一行代码挤掉，还会冒出竖向滚动条。
 */
const looseHint = JSON.parse(await evaluate(`
  (() => {
    const box = document.querySelector('.lc-code-editor.is-source-body')
    const field = box?.closest('.lc-inline-field')
    const hint = field?.querySelector('.lc-code-editor-hint')
    return JSON.stringify({
      text: hint?.textContent?.trim() || '',
      color: hint ? getComputedStyle(hint).color : '',
      insideEditor: hint ? !!hint.closest('.lc-code-editor') : false,
    })
  })()
`))
check('不完整 JSON 时给一句轻提示', (looseHint?.text || '').includes('JSON'), looseHint?.text)
check('轻提示是灰字，不是红字', (looseHint?.color || '') === 'rgb(163, 154, 144)', looseHint?.color)
check('轻提示在编辑器外部（不挤占代码高度）', looseHint?.insideEditor === false, String(looseHint?.insideEditor))

const savedMidTyping = JSON.parse(await readSaved())
check(
  '请求体是边输边生效（没失焦也已落盘）',
  (savedMidTyping.body || '').includes('"keyword"'),
  JSON.stringify(savedMidTyping.body),
)

/* 收尾：写一份合法 JSON，提示应消失 */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === '数据源')
    tab?.click()
    return !!tab
  })()
`)
await sleep(800)
await writeInto('.lc-code-editor.is-source-body', '{"keyword": "{{keyword}}", "page": 1}')
await sleep(900)
const goodState = JSON.parse(await evaluate(`
  (() => {
    const box = document.querySelector('.lc-code-editor.is-source-body')
    const field = box?.closest('.lc-inline-field')
    return JSON.stringify({
      markers: box?.querySelectorAll('.squiggly-error').length ?? -1,
      hint: !!field?.querySelector('.lc-code-editor-hint'),
    })
  })()
`))
check('合法 JSON 时提示消失且无标红', goodState?.markers === 0 && goodState?.hint === false, JSON.stringify(goodState))

/* ---------------- 5. 「试跑参数」里的请求体也换成了 Monaco ---------------- */
const testBody = await evaluate(`
  (async () => {
    const card = document.querySelector('.lc-source-card')
    const details = card?.querySelector('.lc-source-test')
    if (!details) return 'no-details'
    details.open = true
    details.dispatchEvent(new Event('toggle'))
    await new Promise((r) => setTimeout(r, 600))
    const box = details.querySelector('.lc-code-editor.is-test-body')
    return {
      shell: !!box,
      monaco: !!box?.querySelector('.monaco-editor'),
      placeholder: box?.querySelector('.editorPlaceholder')?.textContent?.trim() || '',
    }
  })()
`)
check('试跑参数里的请求体也换成了 Monaco', testBody?.monaco === true, JSON.stringify(testBody?.shell))
check(
  '试跑请求体保留原来的空态提示',
  (testBody?.placeholder || '').includes('留空=用接口默认'),
  testBody?.placeholder,
)

/* ---------------- 6. GET 时不显示请求体 ---------------- */
const getState = await evaluate(`
  (async () => {
    const card = document.querySelector('.lc-source-card')
    const select = card?.querySelector('select')
    if (!select) return 'no-select'
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
    setter.call(select, 'GET')
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 600))
    return {
      body: !!card.querySelector('.lc-code-editor.is-source-body'),
      headers: !!card.querySelector('.lc-code-editor.is-source-headers'),
    }
  })()
`)
check('切成 GET 后请求体消失', getState?.body === false, JSON.stringify(getState))
check('切成 GET 后请求头仍在', getState?.headers === true, JSON.stringify(getState))

check('无页面异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))

chrome.kill()
const passed = results.filter((item) => item.ok).length
console.log(`\n${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)

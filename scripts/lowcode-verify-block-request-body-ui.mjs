/**
 * 在真实浏览器里验证「模块属性 → 本次调用参数 → 请求体」换成了 Monaco。
 *
 * 背景：这个框原来是 `<textarea>`，而后端要的是 JSON。用户在 300px 宽的面板里
 * 手写多层 JSON，少一个逗号只能靠肉眼看（与「页面设置 → 数据源」的请求体同一个坑）。
 * 换 Monaco 后必须盯住几件事：
 *
 *  1. 外壳真的换成 `.lc-code-editor.is-block-request-body`，里面是 `.monaco-editor`；
 *     「本次调用参数」区块里不再有裸 textarea（新旧并存 = 0）；
 *  2. 走 json-loose 语言：写坏时不标红（请求体里带 `{{变量}}` 或只写一半都是常态），
 *     只在编辑器下方给一句灰字轻提示；
 *  3. 只有 POST/PUT 才出现（GET/DELETE 没有请求体），与改造前一致；
 *  4. 编辑后**真的落进页面数据**（`blocks[].props[].request.body` 是字符串），
 *     且切换作用域（编辑器 unmount）不丢最后几行；
 *  5. 空态仍带原来的提示「留空则沿用接口定义的请求体」；
 *  6. 面板宽 300px 时不横向溢出。
 *
 * 用法：node scripts/lowcode-verify-block-request-body-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9476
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
    /*
     * 取 **page target** 的 ws，而不是 `/json/version` 那条浏览器级连接：
     * 后面要靠 `Input.dispatchMouseEvent` 把光标点进 Monaco 的编辑区，
     * 浏览器级连接上没有 Input domain（会报 "wasn't found"）。
     */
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

/*
 * 直接挂在 page target 上（而不是 Target.createTarget + flatten session）：
 * `Input.dispatchMouseEvent` 是页面级 domain，走 session 会报 "wasn't found"，
 * 而下面的 writeInto 必须用真实鼠标事件才能把光标点进 Monaco 的编辑区。
 */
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
    pageErrors.push(
      `${detail.text}|${detail.exception?.description ?? ''}|${(detail.stackTrace?.callFrames ?? [])
        .slice(0, 3)
        .map((f) => `${f.functionName || '(anon)'}@${f.url}:${f.lineNumber}`)
        .join(' < ')}`,
    )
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

/* ---------------- 进入 AI 低代码 + 新建干净页面 ---------------- */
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
await sleep(1200)

/** 走「页面设置 → JSON」铺数据：最接近真实配置，也顺带验证落盘结构 */
const seedPage = async (method) =>
  evaluate(`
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
        method: '${method}',
        url: 'https://example.com/save',
        headers: { Authorization: 'Bearer {{token}}' },
        body: '{"a":1}',
        path: '',
        refreshInterval: 0,
      }]
      page.blocks = [{
        id: 'blk-list',
        protocolId: 'builtin.list',
        title: '列表',
        props: {
          title: { kind: 'literal', value: '数据列表' },
          items: { kind: 'binding', sourceId: 'src-post', path: '' },
          dense: { kind: 'literal', value: false },
          showIndex: { kind: 'literal', value: true },
        },
        style: { width: 'full', align: 'left', marginTop: 0, padding: 0, background: 'transparent', radius: 12, border: false },
        visible: true,
      }]
      setter.call(ta, JSON.stringify(page, null, 2))
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 300))
      const apply = [...document.querySelectorAll('.lc-inspector-body button')].find((b) => b.textContent?.trim() === '应用')
      apply?.click()
      return apply ? 'ok' : 'no-apply'
    })()
  `)

const seeded = await seedPage('POST')
check('铺好一个 POST 接口 + 绑定它的列表模块', seeded === 'ok', String(seeded))
await sleep(1600)

/** 选中画布上的列表模块，右栏回到「模块属性」 */
const selectBlock = () =>
  evaluate(`
    (() => {
      const block = document.querySelector('.lc-block')
      block?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      return !!block
    })()
  `)

await selectBlock()
await sleep(900)

/* ---------------- 1. 请求体是 Monaco ---------------- */
const shell = JSON.parse(await evaluate(`
  (() => {
    const box = document.querySelector('.lc-request-override')
    if (!box) return JSON.stringify({ missing: true })
    const host = box.querySelector('.lc-code-editor.is-block-request-body')
    /*
     * 三个标签（参数 / 请求头 / 请求体）必须同一套视觉：
     * 标题字号、颜色与相邻两块不一致时，右栏看起来像「请求体是另一类东西」。
     * 这里直接量计算后的字号与颜色，比对比 class 名可靠。
     */
    const labels = [...box.querySelectorAll('.lc-request-label')].map((el) => {
      const cs = getComputedStyle(el)
      return { text: el.textContent.trim(), size: cs.fontSize, color: cs.color }
    })
    return JSON.stringify({
      shell: !!host,
      monaco: !!host?.querySelector('.monaco-editor'),
      /* 区块里不再有裸 textarea（新旧并存） */
      legacyTextarea: [...box.querySelectorAll('textarea')]
        .filter((ta) => !ta.closest('.monaco-editor')).length,
      labels,
      width: host ? Math.round(host.getBoundingClientRect().width) : 0,
    })
  })()
`))
check('请求体外壳换成 .lc-code-editor（模块属性侧）', shell.shell === true, JSON.stringify(shell.missing ?? ''))
check('请求体里真的是 Monaco', shell.monaco === true)
check('「本次调用参数」里不再有裸 textarea', shell.legacyTextarea === 0, String(shell.legacyTextarea))
check(
  '标题仍是「请求体（JSON，留空=用接口默认）」',
  (shell.labels || []).some((l) => l.text.includes('请求体') && l.text.includes('留空')),
  JSON.stringify((shell.labels || []).map((l) => l.text)),
)
check(
  '三个标签同一套字号与颜色（参数 / 请求头 / 请求体）',
  (shell.labels || []).length === 3 &&
    new Set(shell.labels.map((l) => `${l.size}|${l.color}`)).size === 1,
  JSON.stringify(shell.labels),
)

/* ---------------- 2. 空态保留原来的提示 ---------------- */
const placeholder = await evaluate(`
  (() => {
    const host = document.querySelector('.lc-code-editor.is-block-request-body')
    return host?.querySelector('.editorPlaceholder')?.textContent?.trim() || ''
  })()
`)
check(
  '空态保留「留空则沿用接口定义的请求体」提示',
  placeholder.includes('留空则沿用接口定义的请求体'),
  placeholder,
)

/* ---------------- 3. 面板宽 300px 不横向溢出 ---------------- */
check(
  '面板内不横向溢出（宽度 ≤ 面板可用宽）',
  (shell.width ?? 0) > 120 && (shell.width ?? 0) <= 320,
  String(shell.width),
)

/**
 * 往指定编辑器里整段写文本（走 Input.insertText，与 IME 同一条链路）。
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
    await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
  }
  await sleep(250)
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown', modifiers: 4, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp', modifiers: 4, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
  })
  await sleep(120)
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', {
      type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
    })
  }
  await sleep(150)
  await send('Input.insertText', { text })
  await sleep(400)
  return 'ok'
}

/** 点属性面板自身空白处失焦（避免切走作用域） */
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
      type, x: point.x, y: point.y, button: 'left', clickCount: 1,
    })
  }
  await sleep(400)
}

/* ---------------- 4. 写坏 JSON → 不标红，只给一句轻提示 ---------------- */
const typedBad = await writeInto('.lc-code-editor.is-block-request-body', '{"keyword": ')
check('往请求体编辑器里写一段不完整 JSON', typedBad === 'ok', String(typedBad))
await sleep(900)
const badState = JSON.parse(await evaluate(`
  (() => {
    const host = document.querySelector('.lc-code-editor.is-block-request-body')
    const block = host?.closest('.lc-request-block')
    const hint = block?.querySelector('.lc-code-editor-hint')
    return JSON.stringify({
      markers: host?.querySelectorAll('.squiggly-error').length ?? -1,
      hint: hint?.textContent?.trim() || '',
      hintInside: hint ? !!hint.closest('.lc-code-editor') : false,
      hintColor: hint ? getComputedStyle(hint).color : '',
    })
  })()
`))
check('不完整 JSON 也不标红（json-loose 无语法校验）', badState.markers === 0, String(badState.markers))
check('不完整 JSON 时给一句轻提示', (badState.hint || '').includes('JSON'), badState.hint)
check('轻提示是灰字，不是红字', badState.hintColor === 'rgb(163, 154, 144)', badState.hintColor)
check('轻提示在编辑器外部（不挤占代码高度）', badState.hintInside === false, String(badState.hintInside))

/* ---------------- 5. 编辑器 unmount 也不丢字 ---------------- */
const typedGood = await writeInto(
  '.lc-code-editor.is-block-request-body',
  '{"keyword": "{{keyword}}", "page": 1}',
)
check('改写为合法 JSON', typedGood === 'ok', String(typedGood))
await sleep(300)

/** 读页面里落盘的数据；顺带把作用域切走（编辑器 unmount，验证补提交） */
async function readSaved() {
  return evaluate(`
    (async () => {
      const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) => b.textContent?.includes('页面设置'))
      scope?.click()
      await new Promise((r) => setTimeout(r, 500))
      const jsonTab = [...document.querySelectorAll('.lc-tab')].find((b) => b.textContent?.trim() === 'JSON')
      jsonTab?.click()
      await new Promise((r) => setTimeout(r, 600))
      const ta = document.querySelector('.lc-inspector-body textarea')
      if (!ta) return 'no-textarea'
      const page = JSON.parse(ta.value)
      const block = (page.blocks ?? []).find((b) => b.id === 'blk-list')
      return JSON.stringify({
        request: block?.props?.items?.request ?? null,
        method: (page.dataSources ?? []).find((s) => s.id === 'src-post')?.method ?? null,
      })
    })()
  `)
}

const saved = JSON.parse(await readSaved())
check(
  '请求体落进页面数据（blocks[].props[].request.body 是字符串）',
  typeof saved.request?.body === 'string' && saved.request.body.includes('"keyword"'),
  JSON.stringify(saved.request?.body),
)
check(
  '落盘的值与最后敲的一致（切作用域没丢字）',
  (saved.request?.body || '').replace(/\s/g, '') === '{"keyword":"{{keyword}}","page":1}',
  JSON.stringify(saved.request?.body),
)

/* ---------------- 6. 回到模块属性：内容还在，且不标红 ---------------- */
await selectBlock()
await sleep(900)
const restored = JSON.parse(await evaluate(`
  (() => {
    const host = document.querySelector('.lc-code-editor.is-block-request-body')
    return JSON.stringify({
      text: host?.querySelector('.view-lines')?.innerText || '',
      markers: host?.querySelectorAll('.squiggly-error').length ?? -1,
    })
  })()
`))
check('重新选中模块后编辑器里仍是刚才的内容', restored.text.includes('keyword'), restored.text.replace(/\n/g, '⏎'))
check('合法 JSON 没有红色波浪线', restored.markers === 0, String(restored.markers))

/* ---------------- 7. GET 时不显示请求体 ---------------- */
await blur()
const seededGet = await seedPage('GET')
check('把接口改成 GET', seededGet === 'ok', String(seededGet))
await sleep(1600)
await selectBlock()
await sleep(900)
const getState = JSON.parse(await evaluate(`
  (() => {
    const box = document.querySelector('.lc-request-override')
    return JSON.stringify({
      hasBox: !!box,
      body: !!box?.querySelector('.lc-code-editor.is-block-request-body'),
      paramBlocks: box ? box.querySelectorAll('.lc-request-block').length : -1,
    })
  })()
`))
check('GET 时不显示请求体', getState.body === false, JSON.stringify(getState))
check('GET 时「参数 / 请求头」两块仍在', getState.paramBlocks === 2, String(getState.paramBlocks))

check('无页面异常', pageErrors.length === 0, pageErrors.join(' | '))

chrome.kill()
const passed = results.filter((item) => item.ok).length
console.log(`\n${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)

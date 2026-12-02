/**
 * 在真实浏览器里验证「页面设置 → 页面 → 基座数据」的 Monaco 编辑器**不标红**。
 *
 * 背景：这个框换成 Monaco 时用的是 `json` 语言（背后挂着 JSON worker），
 * 于是边写边冒红波浪线：少一个逗号、值里写 `{{变量}}`、只写了一半 —— 全是手写
 * 过程中的正常状态，却被划成语法错误，看起来像面板坏了。
 *
 * 改成 `json-loose`（只高亮、不校验，与请求体同一套）之后必须盯住：
 *  1. 外壳还是 `.lc-code-editor.is-base-data`，里面还是 `.monaco-editor`；
 *  2. 写坏时 **0 个红波浪线**，只在编辑器下方给一句灰字轻提示；
 *  3. 轻提示是基座数据专属文案（提到「应用基座数据」），不是请求体那句
 *     （「仍会按原文发送（form 编码 / 纯文本）」放这里没有意义）；
 *  4. 提示挂在编辑器**外面**（根节点是定高，塞进去会挤掉最后一行）；
 *  5. 仍然边输边生效：写入合法 JSON 后「可用基座字段」当场多出这个 key；
 *  6. 改回合法 JSON 后提示消失、依旧无标红（不是一直显示）；
 *  7. 「应用基座数据」这一关没被削弱：内容不合法时点它仍然报错、不落盘，
 *     内容合法时正常提示已应用。
 *
 * 用法：node scripts/lowcode-verify-base-data-editor-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9488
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
async function gotoPageTab() {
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
}

await gotoPageTab()

/* ---------------- 1. 外壳与语言 ---------------- */
const shell = await evaluate(`
  (() => {
    const host = document.querySelector('.lc-code-editor.is-base-data')
    return {
      shell: !!host,
      monaco: !!host?.querySelector('.monaco-editor'),
      hasHint: !!host?.parentElement?.querySelector('.lc-code-editor-hint'),
    }
  })()
`)
check('基座数据仍是 .lc-code-editor.is-base-data', shell.shell === true)
check('里面仍是真 Monaco', shell.monaco === true)
check('初始（合法 JSON）状态下不显示轻提示', shell.hasHint === false, String(shell.hasHint))

/**
 * 往编辑器里整段写文本：聚焦 → 全选 → 删除 → 整段插入。
 *
 * `element.value = ...` 对 Monaco 无效；走 `Input.insertText` 才和真实输入同一条链路，
 * 语法校验 / model 更新才会真正跑起来（这正是要验的东西）。
 */
async function writeInto(selector, text) {
  const box = await evaluate(`
    (() => {
      const host = document.querySelector('${selector}')
      if (!host) return null
      /* 先滚到视野中间：坐标是 viewport 坐标，元素在可视区外时点下去命中的是别的东西 */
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
    await send('Input.dispatchMouseEvent', {
      type,
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1,
    })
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
 * 写什么文本很有讲究：Monaco 对 `json-loose` 配了 autoClosingPairs，
 * 而 `Input.insertText` 整段插入时**结尾的 `}` 会被再补一个** —— 于是：
 *
 *  - 想写「不完整 JSON」又带结尾 `}` → 变成 `}}`，是坏的，符合预期；
 *  - 想写「完整 JSON」带结尾 `}` → 也会变成 `}}`，反而成了坏的（第一版就是这里挂的：
 *    写了合法 JSON，提示却没消失、应用还说旧内容不合法）。
 *
 * 所以两种内容都**不写最后那个 `}`**，交给编辑器自动补。
 *
 * BAD 的选样也要跟着 `parseLooseJson` 的口径走：尾逗号 / 不加引号的 key / 单引号
 * 现在都是**合法**的（基座数据最终按 JS 对象用，那些写法本来就对），拿它们当
 * 「坏样本」会得到一个永远不出现的提示。这里用**缺值**（`"zz": }`）—— 括号
 * 闭合了但值没有，这才是真正解析不了的文本。
 */
const BAD_JSON = '{\n  "titleMain": "第一个",\n  "zz": \n'
const GOOD_JSON = '{\n  "titleMain": "gg",\n  "zz": 2\n'

/* ---------------- 2. 写坏：不标红，只有一句灰字 ---------------- */
const typedBad = await writeInto('.lc-code-editor.is-base-data', BAD_JSON)
await sleep(900)

const badState = JSON.parse(await evaluate(`
  (() => {
    const host = document.querySelector('.lc-code-editor.is-base-data')
    const hint = host?.parentElement?.querySelector('.lc-code-editor-hint')
    return JSON.stringify({
      markers: host?.querySelectorAll('.squiggly-error').length ?? -1,
      warnings: host?.querySelectorAll('.squiggly-warning').length ?? -1,
      hintText: hint?.textContent?.trim() || '',
      hintColor: hint ? getComputedStyle(hint).color : '',
      hintSize: hint ? getComputedStyle(hint).fontSize : '',
      hintInsideEditor: hint ? !!hint.closest('.lc-code-editor') : false,
      text: host?.querySelector('.view-lines')?.innerText || '',
    })
  })()
`))
check('不完整 JSON 不标红（json-loose 无语法校验）', badState.markers === 0, String(badState.markers))
check('也不出黄色警告', badState.warnings === 0, String(badState.warnings))
check('内容确实写进去了（不是空编辑器导致的 0 标红）', badState.text.includes('zz'), badState.text.replace(/\n/g, '⏎').slice(0, 60))
check('下方给一句轻提示', (badState.hintText || '').includes('解析'), badState.hintText)
check(
  '轻提示是基座数据专属文案（提到「应用基座数据」）',
  (badState.hintText || '').includes('应用基座数据'),
  badState.hintText,
)
check(
  '轻提示是灰字、小字号（不是红色报错样式）',
  badState.hintColor === 'rgb(163, 154, 144)' && badState.hintSize === '10.5px',
  `${badState.hintColor} / ${badState.hintSize}`,
)
check('轻提示在编辑器外部（不挤占代码高度）', badState.hintInsideEditor === false)

/* ---------------- 3. 边输边生效 + 应用按钮仍生效 ---------------- */
/* 此刻 JSON 不合法：点「应用」必须拦住并报错，而且不能把坏内容写进页面 */
const applyWhileBad = await evaluate(`
  (async () => {
    const before = document.querySelectorAll('.toast-item').length
    const btn = [...document.querySelectorAll('.lc-inspector-body button')].find(
      (b) => b.textContent?.trim() === '应用基座数据',
    )
    if (!btn) return { clicked: false }
    btn.click()
    await new Promise((r) => setTimeout(r, 700))
    const toasts = [...document.querySelectorAll('.toast-item')].map((n) => n.textContent.trim())
    return {
      clicked: true,
      added: toasts.length - before,
      text: toasts.join('|'),
    }
  })()
`)
check('点到了「应用基座数据」', applyWhileBad?.clicked === true)
check(
  '内容不合法时「应用」仍然报错（这一关没被削弱）',
  /基座数据.*解析失败|基座数据不是合法 JSON/.test(applyWhileBad?.text || ''),
  applyWhileBad?.text,
)

/* 收尾：写一份合法 JSON（带一个新 key，用来验证「可用基座字段」实时更新） */
/*
 * 先等右上角的 toast 自己消失再动编辑器。
 *
 * 上面点了「应用基座数据」会弹一条 toast，它是 `position: fixed` 盖在窗口右上角，
 * 正好压在右栏的基座数据编辑器上 —— 遮罩期内 `Input.dispatchMouseEvent` 点下去
 * 命中的是 toast，光标根本没进 Monaco，后面的整段写入就落空了
 * （第一版就是这么连挂三条的：提示没消失、字段没更新、应用还说旧内容不合法）。
 */
async function waitToastsCleared(timeoutMs = 7000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const count = await evaluate(`document.querySelectorAll('.toast-item').length`)
    if (!count) return true
    await sleep(300)
  }
  return false
}
const toastsCleared = await waitToastsCleared()
check('等 toast 自动消失（避免它盖住编辑器）', toastsCleared === true)

const typedGood = await writeInto('.lc-code-editor.is-base-data', GOOD_JSON)
check('改写成合法 JSON', typedGood === 'ok', String(typedGood))
await sleep(1000)

const goodState = JSON.parse(await evaluate(`
  (() => {
    const host = document.querySelector('.lc-code-editor.is-base-data')
    const hint = host?.parentElement?.querySelector('.lc-code-editor-hint')
    const bodyText = document.querySelector('.lc-inspector-body')?.innerText || ''
    const keysLine = bodyText.split('\\n').find((line) => line.includes('当前可用基座字段')) || ''
    return JSON.stringify({
      markers: host?.querySelectorAll('.squiggly-error').length ?? -1,
      hasHint: !!hint,
      keysLine,
    })
  })()
`))
check('合法 JSON 后提示消失且仍无标红', goodState.markers === 0 && goodState.hasHint === false, JSON.stringify(goodState))
check(
  '「可用基座字段」随输入实时更新（zz 已出现）',
  (goodState.keysLine || '').includes('zz'),
  goodState.keysLine.slice(0, 80),
)

/* 合法内容点「应用」应成功（不是一刀切成「永远报错」） */
const applyGood = await evaluate(`
  (async () => {
    const btn = [...document.querySelectorAll('.lc-inspector-body button')].find(
      (b) => b.textContent?.trim() === '应用基座数据',
    )
    btn?.click()
    await new Promise((r) => setTimeout(r, 700))
    return [...document.querySelectorAll('.toast-item')].map((n) => n.textContent.trim()).join('|')
  })()
`)
check('内容合法时「应用」正常提示已应用', /基座数据已应用/.test(applyGood || ''), applyGood)

/* ---------------- 3b. 用户实际报错的那份数据：key 不加引号 ---------------- */
/*
 * 现象复现：用户在基座数据里写
 *
 *   { "titleMain": "gg", "titlePage": 2, "text": "花擦", a: 888 }
 *
 * 点「应用基座数据」弹 `基座数据不是合法 JSON：Expected double-quoted property
 * name in JSON at position 59 (line 5 column 3)` —— 报错点正是那个没加引号的 `a`。
 * 但这写法在运行时完全没问题（基座最终是被当 JS 对象用的），限制的是**写法**，
 * 不是数据。所以这条必须钉死：同样的文本点「应用」不能再报错。
 *
 * 结尾的 `}` 依旧不写，交给 autoClosingPairs 补（见上文 writeInto 的注释）。
 */
await waitToastsCleared()
const USER_JSON = '{\n  "titleMain": "gg",\n  "titlePage": 2,\n  "text": "花擦",\n  a: 888\n'
const typedUser = await writeInto('.lc-code-editor.is-base-data', USER_JSON)
check('写入用户那份「key 不加引号」的数据', typedUser === 'ok', String(typedUser))
await sleep(900)

const userState = JSON.parse(await evaluate(`
  (() => {
    const host = document.querySelector('.lc-code-editor.is-base-data')
    const hint = host?.parentElement?.querySelector('.lc-code-editor-hint')
    const bodyText = document.querySelector('.lc-inspector-body')?.innerText || ''
    /*
     * 换行用 String.fromCharCode(10) 拼，不在模板字符串里写 '\\n'：
     * 这一层是「JS 模板字符串里再套一段 JS 代码」，反斜杠要连过两层转义，
     * 数错一个就变成按字符「反斜杠 + n」切分，切不开 → 整段 bodyText 都被选中，
     * 后面 includes('a') 又正好命中正文里的字母 a，检查会假通过。
     */
    const keysLine =
      bodyText.split(String.fromCharCode(10)).find((line) => line.includes('当前可用基座字段')) || ''
    return JSON.stringify({
      markers: host?.querySelectorAll('.squiggly-error').length ?? -1,
      hasHint: !!hint,
      text: host?.querySelector('.view-lines')?.innerText || '',
      keysLine,
    })
  })()
`))
check('key 不加引号时也不标红', userState.markers === 0, String(userState.markers))
check('key 不加引号时不出轻提示（这份内容是合法的）', userState.hasHint === false)
check('内容确实写进去了（含裸 key a）', /\ba\s*:\s*888/.test(userState.text || ''), (userState.text || '').replace(/\n/g, '⏎').slice(0, 80))
check(
  '「可用基座字段」认得没加引号的 a',
  (userState.keysLine || '').includes('a'),
  userState.keysLine.slice(0, 90),
)

const applyUser = await evaluate(`
  (async () => {
    const before = [...document.querySelectorAll('.toast-item')].map((n) => n.textContent.trim())
    const btn = [...document.querySelectorAll('.lc-inspector-body button')].find(
      (b) => b.textContent?.trim() === '应用基座数据',
    )
    btn?.click()
    await new Promise((r) => setTimeout(r, 700))
    const after = [...document.querySelectorAll('.toast-item')].map((n) => n.textContent.trim())
    return { before: before.join('|'), after: after.join('|') }
  })()
`)
check(
  '这份数据点「应用基座数据」不再报错（原来的 bug）',
  /基座数据已应用/.test(applyUser?.after || '') && !/double-quoted|解析失败|不是合法 JSON/.test(applyUser?.after || ''),
  applyUser?.after,
)

/* ---------------- 4. 面板几何：不横向溢出 ---------------- */
const geometry = JSON.parse(await evaluate(`
  (() => {
    const host = document.querySelector('.lc-code-editor.is-base-data')
    if (!host) return JSON.stringify(null)
    const rect = host.getBoundingClientRect()
    const body = document.querySelector('.lc-inspector-body')
    return JSON.stringify({
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      bodyScrollX: body ? body.scrollWidth - body.clientWidth : -1,
    })
  })()
`))
check('编辑器高度保持 180px 左右', (geometry?.height ?? 0) > 150 && (geometry?.height ?? 0) < 220, `${geometry?.height}px`)
check('右栏没有横向溢出', (geometry?.bodyScrollX ?? -1) <= 1, String(geometry?.bodyScrollX))

const fatal = pageErrors.filter((item) => !/ResizeObserver|favicon/.test(item))
check('没有页面异常', fatal.length === 0, fatal.slice(0, 2).join(' | '))

chrome.kill()
const passed = results.filter((item) => item.ok).length
console.log(`\n${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)

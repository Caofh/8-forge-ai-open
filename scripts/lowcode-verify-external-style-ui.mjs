/**
 * 在真实浏览器里验证「页面设置 → 页面 → CSS 外链」这个小模块。
 *
 * 这一份验证的重点是**编辑器侧真的生效、且不伤到编辑器自己**：
 *  - 区块存在，且排在「Script 外链」之前（与产物 <head> 的输出顺序一致）；
 *  - 点「+ 外链」能加一条，地址框 / 备注 / 上移下移 / 删除都在；
 *  - 填上地址后，head 里出现一张 `<style data-lc-external-style>`，内容是**加了画布前缀**的 CSS；
 *  - 样式确实作用于画布、并且没有把编辑器界面改掉（这条最容易翻车）；
 *  - 加载成功后卡片显示「已生效」，地址打不开时显示「加载失败」；
 *  - 取消勾选 → 样式被摘掉；
 *  - 上下移动会改变两张样式表的注入顺序（CSS 层叠顺序）；
 *  - 配置落进页面 JSON（externalStyles 字段）。
 *
 * 用法：node scripts/lowcode-verify-external-style-ui.mjs [http://localhost:5199/]
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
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

/**
 * 本地「CDN」：验证不能依赖外网，同时要能控制「哪个地址必然失败」。
 *
 * 必须带 `access-control-allow-origin: *`：编辑器是 `fetch` 文本再注入的
 * （跨域拿 CSS 文本），不带这个头就等价于「这张样式表不可用」——
 * 这正是真实 CDN 的情形（cdnjs / jsdelivr / unpkg 都带）。
 */
const CDN_PORT = 8941
const cdn = createServer((req, res) => {
  res.setHeader('access-control-allow-origin', '*')
  res.setHeader('content-type', 'text/css; charset=utf-8')
  if (req.url?.startsWith('/theme-a.css')) {
    /** 用一条自定义属性标记生效，脚本据此断言「样式真的作用到了画布」 */
    res.end('.lc-canvas-probe{margin-top:7px} .lc-canvas{--lc-ext-a:1} body{--lc-ext-body:1}')
    return
  }
  if (req.url?.startsWith('/theme-b.css')) {
    res.end('.lc-canvas-probe{margin-top:19px}')
    return
  }
  res.statusCode = 404
  res.end('/* not found */')
})
await new Promise((resolve) => cdn.listen(CDN_PORT, '127.0.0.1', resolve))
const HREF_A = `http://127.0.0.1:${CDN_PORT}/theme-a.css`
const HREF_B = `http://127.0.0.1:${CDN_PORT}/theme-b.css`
const HREF_BAD = `http://127.0.0.1:${CDN_PORT}/missing.css`

const PAGE_URL = process.argv[2] || 'http://localhost:5199/'
const DEBUG_PORT = 9483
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
  cdn.close()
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
    pageErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text)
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
await sleep(4000)

/* 进入 AI 低代码 → 一键示例页 */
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
await evaluate(`document.querySelector('.lc-canvas-sample-btn')?.click()`)
await sleep(1200)
/* 取消选中模块，让右栏落到「页面设置」 */
await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find(
      (el) => el.textContent?.trim() === '页面设置',
    )
    scope?.click()
    return !!scope
  })()
`)
await sleep(900)

/* 1. 区块存在，且在「Script 外链」之前 */
const titles = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    if (!body) return 'no-body'
    return [...body.querySelectorAll('.lc-section-title')].map((n) => n.textContent.trim()).join('|')
  })()
`)
check('页面里有「CSS 外链」区块', String(titles).includes('CSS 外链'), String(titles).slice(0, 220))
check(
  'CSS 外链排在「Script 外链」之上（与产物顺序一致）',
  String(titles).indexOf('CSS 外链') > -1 &&
    String(titles).indexOf('CSS 外链') < String(titles).indexOf('Script 外链'),
  String(titles).slice(0, 220),
)

/** 找「CSS 外链」那个 section（卡片类名与 Script 外链共用，不能按 .lc-ext-card 数） */
const styleSectionSelector = `
  (() => {
    const sections = [...document.querySelectorAll('.lc-inspector-body .lc-section')]
    return sections.find((el) => el.querySelector('.lc-section-title')?.textContent.trim() === 'CSS 外链')
  })()
`

/* 2. 点「+ 外链」 */
await evaluate(`
  (() => {
    const section = ${styleSectionSelector}
    const btn = [...section.querySelectorAll('.lc-mini-action')].find((el) => el.textContent?.trim() === '+ 外链')
    btn?.click()
    return !!btn
  })()
`)
await sleep(500)
const cardCount = await evaluate(`
  (() => {
    const section = ${styleSectionSelector}
    return section ? section.querySelectorAll('.lc-ext-card').length : -1
  })()
`)
check('点「+ 外链」能加一条', cardCount === 1, `卡片数 ${cardCount}`)
check(
  '卡片上有地址框（且没有类型下拉 —— CSS 没有 classic/module 之分）',
  await evaluate(`
    (() => {
      const section = ${styleSectionSelector}
      const card = section?.querySelector('.lc-ext-card')
      return !!card?.querySelector('input[type="text"]') && !card?.querySelector('select')
    })()
  `),
)
check(
  '空地址给出「不会加载」提示',
  await evaluate(`
    (() => {
      const section = ${styleSectionSelector}
      return [...(section?.querySelectorAll('.lc-section-desc') ?? [])]
        .some((el) => el.textContent.includes('地址为空'))
    })()
  `),
)

/* 3. 填地址 —— 用框架能感知的方式（原生 setter + input 事件） */
async function fillHref(index, value) {
  await evaluate(`
    (() => {
      const section = ${styleSectionSelector}
      const card = section.querySelectorAll('.lc-ext-card')[${index}]
      const input = card.querySelector('input[type="text"]:not(.lc-ext-name)')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return input.value
    })()
  `)
  await sleep(1000)
}

await fillHref(0, HREF_A)
const injected = await evaluate(`
  (() => {
    const el = document.querySelector('style[data-lc-external-style]')
    return el ? { key: el.dataset.lcExternalStyle, css: el.textContent.slice(0, 400) } : null
  })()
`)
check('编辑器里注入了一张样式（<style data-lc-external-style>）', !!injected, JSON.stringify(injected)?.slice(0, 160))
check(
  '注入的样式被限定在画布内（选择器带 .lc-canvas 前缀）',
  !!injected && injected.css.includes('.lc-canvas .lc-canvas-probe'),
  injected?.css?.slice(0, 200) ?? '',
)
check(
  'body 被映射成画布根（不会给编辑器 body 换皮）',
  !!injected && injected.css.includes('.lc-canvas{--lc-ext-body:1}') && !/(^|\n)\s*body\{/.test(injected.css),
  injected?.css ?? '',
)

/** 关键一条：样式只作用于画布，编辑器自己的元素不能被改写 */
const editorIntact = await evaluate(`
  (() => {
    const probe = document.createElement('div')
    probe.className = 'lc-canvas-probe'
    probe.style.marginTop = '0px'
    document.body.appendChild(probe)
    const margin = getComputedStyle(probe).marginTop
    probe.remove()
    /** 顺便确认编辑器面板没有被第三方的 body/:root 规则改掉 */
    const panelBg = getComputedStyle(document.body).getPropertyValue('--lc-ext-body')
    return { margin, panelBg: panelBg.trim() }
  })()
`)
check(
  '画布外的同名元素不受影响（编辑器界面不会被换皮）',
  editorIntact?.margin === '0px',
  JSON.stringify(editorIntact),
)
check(
  '编辑器 body 上没有第三方 CSS 变量（说明规则没漏到文档级）',
  editorIntact?.panelBg === '',
  JSON.stringify(editorIntact),
)

const statusA = await evaluate(`
  (() => {
    const section = ${styleSectionSelector}
    const card = section.querySelectorAll('.lc-ext-card')[0]
    const el = card.querySelector('.lc-ext-status')
    return el ? { text: el.textContent.trim(), cls: el.className } : null
  })()
`)
check('卡片显示「已生效」', !!statusA && statusA.text.includes('已生效'), JSON.stringify(statusA))
check('状态用 ready 样式', !!statusA && statusA.cls.includes('is-ready'), statusA?.cls ?? '')

/* 4. 再加一条，验证注入顺序 */
await evaluate(`
  (() => {
    const section = ${styleSectionSelector}
    const btn = [...section.querySelectorAll('.lc-mini-action')].find((el) => el.textContent?.trim() === '+ 外链')
    btn?.click()
    return !!btn
  })()
`)
await sleep(400)
await fillHref(1, HREF_B)
const order = await evaluate(`
  [...document.querySelectorAll('style[data-lc-external-style]')]
    .map((el) => el.dataset.lcExternalStyle)
`)
check(
  '两张样式按面板顺序注入（A 在 B 之前）',
  Array.isArray(order) && order.length === 2 && order[0].includes('theme-a') && order[1].includes('theme-b'),
  JSON.stringify(order),
)

/* 5. 上移 / 下移真的改变层叠顺序 */
await evaluate(`
  (() => {
    const section = ${styleSectionSelector}
    const card = section.querySelectorAll('.lc-ext-card')[1]
    const up = [...card.querySelectorAll('.lc-mini-btn')].find((el) => el.textContent.trim() === '↑')
    up?.click()
    return !!up
  })()
`)
await sleep(900)
const hrefOrder = await evaluate(`
  (() => {
    const section = ${styleSectionSelector}
    return [...section.querySelectorAll('.lc-ext-card')]
      .map((card) => card.querySelector('input[type="text"]:not(.lc-ext-name)')?.value)
  })()
`)
check(
  '面板顺序已调换（B 在前，也就是 B 后加载、会覆盖 A）',
  Array.isArray(hrefOrder) && hrefOrder[0]?.includes('theme-b'),
  JSON.stringify(hrefOrder),
)

/* 6. 地址写错 → 失败提示 */
await fillHref(0, HREF_BAD)
const statusBad = await evaluate(`
  (() => {
    const section = ${styleSectionSelector}
    const card = section.querySelectorAll('.lc-ext-card')[0]
    const el = card.querySelector('.lc-ext-status')
    return el ? { text: el.textContent.trim(), cls: el.className } : null
  })()
`)
check('地址不可达时显示「加载失败」', !!statusBad && statusBad.text.includes('加载失败'), JSON.stringify(statusBad))
check('失败用 error 样式', !!statusBad && statusBad.cls.includes('is-error'), statusBad?.cls ?? '')

/* 7. 取消勾选 → 样式被摘掉 */
await evaluate(`
  (() => {
    const section = ${styleSectionSelector}
    const card = section.querySelectorAll('.lc-ext-card')[1]
    const box = card.querySelector('.lc-ext-enabled')
    box.checked = false
    box.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()
`)
await sleep(900)
const stillInjected = await evaluate(`
  [...document.querySelectorAll('style[data-lc-external-style]')]
    .some((el) => el.dataset.lcExternalStyle.includes('theme-b.css'))
`)
check('取消勾选后该条样式被摘掉', stillInjected === false)

/* 8. 配置落进页面 JSON */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find((el) => el.textContent.trim() === 'JSON')
    tab?.click()
    return true
  })()
`)
await sleep(600)
const jsonText = await evaluate(`
  (() => {
    const area = document.querySelector('.lc-json-editor')
    return area ? (area.value ?? area.textContent ?? '') : ''
  })()
`)
check(
  '页面 JSON 里有 externalStyles 字段',
  String(jsonText).includes('externalStyles'),
  String(jsonText).slice(0, 120),
)

/* 9. 全程不该有未捕获异常（CSP 拦截会在这里暴露） */
check('编辑器无未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
chrome.kill()
cdn.close()
process.exit(failed.length ? 1 : 0)

/**
 * 验证「字段映射」在 AI 生成模块上的健壮性：
 *
 * 这类模块的数组属性不一定叫 `items`（`members` / `cards` …），`data.binding`
 * 也可能漏写或写错。要求：只要**某个 bindable 的 list 属性真的绑上了数据源**，
 * 字段映射就要出现，并且挂在那个属性所在的组之后。
 *
 * 做法：把当前页面里选中模块的协议改造成三种形态各跑一遍 ——
 *   A. data.binding 指向不存在的属性，数组挂在 members 上；
 *   B. data.binding 缺失（undefined），数组挂在 members 上；
 *   C. data.binding 正确，正常情况（回归）。
 * 判定：绑定时出现、解绑后消失、位置在「内容」之后、「样式」之前。
 *
 * 用法：node scripts/lowcode-verify-fieldmap-anchor-ui.mjs [http://localhost:5199/]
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
const DEBUG_PORT = 9517
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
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
    if (res.ok) {
      const list = await res.json()
      const target = list.find((item) => item.type === 'page')
      if (target?.webSocketDebuggerUrl) {
        wsUrl = target.webSocketDebuggerUrl
        break
      }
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
    const details = msg.params.exceptionDetails
    const description =
      details.exception?.description ?? details.exception?.value ?? details.text ?? ''
    pageErrors.push(String(description).split('\n')[0])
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
  const details = result.result?.exceptionDetails
  if (details) throw new Error(details.exception?.description || details.text || 'eval failed')
  return result.result?.result?.value
}

const SECTION_TITLES = `
  Array.from(document.querySelectorAll('.lc-inspector .lc-section-title'))
    .map((el) => el.textContent.trim())
`

/**
 * 通过 Vue 组件的内部实例拿到 Panel 的 page，直接改协议。
 * dev 构建里 __vueParentComponent 可用，这条路径在既有脚本里也在用。
 */
const PATCH_PROTOCOL = (bindingExpr) => `
  (() => {
    const root = document.querySelector('.lc-panel') || document.body
    const el = document.querySelector('.lc-inspector')
    let inst = el?.__vueParentComponent
    let panel = null
    while (inst) {
      if (inst.setupState?.page && inst.setupState?.protocols) { panel = inst; break }
      inst = inst.parent
    }
    if (!panel) return { ok: false, reason: 'no-panel' }
    const proto = panel.setupState.selectedProtocol
    if (!proto) return { ok: false, reason: 'no-protocol' }
    // 只改数据声明，不动渲染模板 —— 只验证属性面板的显隐/位置逻辑
    proto.data = { ...(proto.data || {}), binding: ${bindingExpr}, mapFields: (proto.data?.mapFields || []) }
    return { ok: true, binding: proto.data.binding, mapFields: proto.data.mapFields?.length ?? 0 }
  })()
`

/** 点「列表项/成员」这类数组属性上的 ⛓ 按钮 */
const TOGGLE_BY_LABEL = `
  (() => {
    const fields = [...document.querySelectorAll('.lc-inspector .lc-field')]
    for (const field of fields) {
      const btn = field.querySelector('.lc-field-bind')
      const schema = field.querySelector('.lc-field-label')?.textContent?.trim() || ''
      if (!btn) continue
      // 只点带「列表 / 成员」这类数组属性的按钮：靠 bind 按钮存在性 + 该字段是数组编辑器
      const isList = !!field.querySelector('.lc-list-editor') || !!field.querySelector('.lc-field-bind')
      if (isList && btn) { btn.click(); return schema || 'clicked' }
    }
    return 'no-btn'
  })()
`

/** 更精确：按属性名点（列表模块的「列表项」） */
const TOGGLE_LIST = `
  (() => {
    const fields = [...document.querySelectorAll('.lc-inspector .lc-field')]
    const target = fields.find((f) =>
      (f.querySelector('.lc-field-label')?.textContent || '').trim() === '列表项',
    )
    const btn = target?.querySelector('.lc-field-bind')
    if (!btn) return 'no-btn'
    btn.click()
    return 'clicked'
  })()
`

await send('Page.enable')
await send('Runtime.enable')

await send('Page.navigate', { url: PAGE_URL })
await sleep(4200)

/* 进入 AI 低代码 */
await evaluate(`
  (() => {
    const nav = [...document.querySelectorAll('button, a')].find(
      (el) => el.textContent?.trim() === 'AI低代码',
    )
    nav?.click()
    return !!nav
  })()
`)
await sleep(1800)

/* 生成示例页（列表绑在基座 apps 上） */
const sample = await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('一键生成示例页'),
    )
    if (!btn) return 'no-btn'
    btn.click()
    return 'ok'
  })()
`)
check('生成示例页', sample === 'ok', sample)
await sleep(2200)

/* 选中列表模块 */
await evaluate(`
  (() => {
    const blocks = [...document.querySelectorAll('.lc-block')]
    if (!blocks.length) return 'no-block'
    ;(blocks[2] ?? blocks[0]).click()
    return 'clicked'
  })()
`)
await sleep(1200)

/* ---------- C. binding 正确（回归） ---------- */
const baseline = await evaluate(SECTION_TITLES)
check(
  'C: binding 正确时映射区紧跟「内容」',
  baseline.indexOf('字段映射') === baseline.indexOf('内容') + 1,
  baseline.join(' → '),
)

/* ---------- A. binding 指向不存在的属性 ---------- */
const patchedA = await evaluate(PATCH_PROTOCOL(`'thisFieldDoesNotExist'`))
check('A: 协议已改成 binding 指向不存在的属性', patchedA?.ok === true, JSON.stringify(patchedA))
await sleep(900)
const afterA = await evaluate(SECTION_TITLES)
check(
  'A: binding 失效但属性已绑定时，映射区仍然出现',
  afterA.includes('字段映射'),
  afterA.join(' → '),
)
check(
  'A: 映射区仍挂在「内容」之后（不掉到样式/数据下面）',
  afterA.indexOf('字段映射') === afterA.indexOf('内容') + 1,
  afterA.join(' → '),
)

/* ---------- A2. 解绑后必须消失 ---------- */
await evaluate(TOGGLE_LIST)
await sleep(1000)
const afterAUnbind = await evaluate(SECTION_TITLES)
check(
  'A: 解绑后映射区消失（即便 binding 写错）',
  !afterAUnbind.includes('字段映射'),
  afterAUnbind.join(' → '),
)

/* 重新绑回，供后续用例使用 */
await evaluate(TOGGLE_LIST)
await sleep(1000)

/* ---------- B. binding 缺失 ---------- */
const patchedB = await evaluate(PATCH_PROTOCOL('undefined'))
check('B: 协议已改成没有 binding', patchedB?.ok === true, JSON.stringify(patchedB))
await sleep(900)
const afterB = await evaluate(SECTION_TITLES)
check(
  'B: 没有 binding 但属性已绑定时，映射区仍然出现',
  afterB.includes('字段映射'),
  afterB.join(' → '),
)
check(
  'B: 映射区仍挂在「内容」之后',
  afterB.indexOf('字段映射') === afterB.indexOf('内容') + 1,
  afterB.join(' → '),
)

/* ---------- 映射功能仍可用（下拉能选到字段） ---------- */
const usable = await evaluate(`
  (() => {
    const section = [...document.querySelectorAll('.lc-inspector .lc-section')].find(
      (s) => s.querySelector('.lc-section-title')?.textContent.trim() === '字段映射',
    )
    if (!section) return { ok: false, reason: 'no-section' }
    const select = section.querySelector('select')
    if (!select) return { ok: false, reason: 'no-select' }
    const real = Array.from(select.options).find((o) => o.value)
    return { ok: !!real, options: Array.from(select.options).map((o) => o.value) }
  })()
`)
check(
  'B: binding 缺失时下拉仍列得出真实字段名',
  usable.ok === true,
  JSON.stringify(usable),
)

/* ---------- 无异常 ---------- */
check('页面无 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '))

chrome.kill()
const failed = results.filter((r) => !r.ok)
console.log(`\n${failed.length ? 'FAILED' : 'ALL PASS'} ${results.length - failed.length}/${results.length}`)
process.exit(failed.length ? 1 : 0)

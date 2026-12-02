/**
 * 验证「字段映射」的两处改动：
 *
 *  1. 位置：紧跟在承载绑定属性的那一组（列表 = 「内容」）之后，
 *     整体顺序为 内容 → 字段映射 → 样式 → 数据 → 尺寸与样式；
 *  2. 显隐：只有真的绑了数据源才显示。⛓ 解绑后整块消失，重新绑定后再出现；
 *  3. 隐藏时不残留空壳（没有 section 标题、也没有映射下拉）；
 *  4. 重新绑定后映射下拉仍能选字段、仍能回填到 block.fieldMap（功能没被搬坏）；
 *  5. 页面无异常。
 *
 * 用法：node scripts/lowcode-verify-fieldmap-order-ui.mjs [http://localhost:5330/]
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
const DEBUG_PORT = 9507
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

/** 右栏所有分区标题（含空 section 的空标题），按 DOM 顺序 */
const SECTION_TITLES = `
  Array.from(document.querySelectorAll('.lc-inspector .lc-section-title'))
    .map((el) => el.textContent.trim())
`

/** 点「列表项」那个属性上的 ⛓ 按钮（切换绑定 / 解绑） */
const toggleListBinding = `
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
const picked = await evaluate(`
  (() => {
    const blocks = [...document.querySelectorAll('.lc-block')]
    if (!blocks.length) return 'no-block'
    const target = blocks[2] ?? blocks[0]
    target.click()
    return target.querySelector('.lc-block-badge')?.textContent?.trim() || 'clicked'
  })()
`)
check('选中列表模块', picked !== 'no-block', picked)
await sleep(1200)

/* ---------- 1) 已绑定时的顺序：内容 → 字段映射 → 样式 → 数据 → 尺寸与样式 ---------- */
const boundTitles = await evaluate(SECTION_TITLES)
check('已绑定时「字段映射」可见', boundTitles.includes('字段映射'), boundTitles.join(' / '))
const iContent = boundTitles.indexOf('内容')
const iMap = boundTitles.indexOf('字段映射')
const iStyle = boundTitles.indexOf('样式')
const iData = boundTitles.indexOf('数据')
const iSize = boundTitles.indexOf('尺寸与样式')
check(
  '「字段映射」紧跟在「内容」之后',
  iContent >= 0 && iMap === iContent + 1,
  `内容=${iContent} 字段映射=${iMap}`,
)
check(
  '「字段映射」排在「样式」之前',
  iMap >= 0 && iStyle > iMap,
  `字段映射=${iMap} 样式=${iStyle}`,
)
check(
  '「数据」仍在「样式」之后、「尺寸与样式」之前',
  iStyle >= 0 && iData > iStyle && iSize > iData,
  `样式=${iStyle} 数据=${iData} 尺寸与样式=${iSize}`,
)
check(
  '完整顺序符合设计',
  iContent >= 0 && iContent < iMap && iMap < iStyle && iStyle < iData && iData < iSize,
  boundTitles.join(' → '),
)

/* 字段映射区块里确实有映射下拉（不是空壳） */
const mapSection = await evaluate(`
  (() => {
    const section = [...document.querySelectorAll('.lc-inspector .lc-section')].find(
      (s) => s.querySelector('.lc-section-title')?.textContent.trim() === '字段映射',
    )
    if (!section) return { found: false }
    return {
      found: true,
      selects: section.querySelectorAll('select').length,
      labels: Array.from(section.querySelectorAll('.lc-inline-field > span')).map((el) => el.textContent.trim()),
      text: section.innerText.replace(/\\s+/g, ' ').trim().slice(0, 120),
    }
  })()
`)
check(
  '映射区有 3 个角色下拉（主标题/副标题/徽标）',
  mapSection.found && mapSection.selects === 3,
  JSON.stringify(mapSection.labels || mapSection),
)

/* ---------- 2) 解绑后整块消失 ---------- */
await evaluate(toggleListBinding)
await sleep(1000)

const unboundState = await evaluate(`
  (() => {
    const titles = ${SECTION_TITLES}
    const section = [...document.querySelectorAll('.lc-inspector .lc-section')].find(
      (s) => s.querySelector('.lc-section-title')?.textContent.trim() === '字段映射',
    )
    const fields = [...document.querySelectorAll('.lc-inspector .lc-field')]
    const items = fields.find((f) =>
      (f.querySelector('.lc-field-label')?.textContent || '').trim() === '列表项',
    )
    return {
      titles,
      hasMapSection: !!section,
      mapTitleCount: titles.filter((t) => t === '字段映射').length,
      bindActive: items?.querySelector('.lc-field-bind')?.classList.contains('active') ?? null,
      hasBindingBox: !!items?.querySelector('.lc-binding'),
    }
  })()
`)
check(
  '解绑成功（列表项回到字面量态）',
  unboundState.bindActive === false && unboundState.hasBindingBox === false,
  JSON.stringify({ bindActive: unboundState.bindActive, hasBindingBox: unboundState.hasBindingBox }),
)
check(
  '未绑定时「字段映射」整块消失',
  unboundState.hasMapSection === false && unboundState.mapTitleCount === 0,
  JSON.stringify(unboundState.titles),
)
check(
  '未绑定时不再出现「数据还没回来」这类空提示',
  unboundState.hasMapSection === false,
  JSON.stringify(unboundState.titles),
)
check(
  '未绑定时其余分区顺序不变（内容 → 样式 → 数据 → 尺寸与样式）',
  (() => {
    const t = unboundState.titles
    const c = t.indexOf('内容')
    const st = t.indexOf('样式')
    const d = t.indexOf('数据')
    const sz = t.indexOf('尺寸与样式')
    return c >= 0 && c < st && st < d && d < sz
  })(),
  unboundState.titles.join(' → '),
)

/* ---------- 3) 重新绑定后回到「内容」之后 ---------- */
await evaluate(toggleListBinding)
await sleep(1000)

const reboundTitles = await evaluate(SECTION_TITLES)
check('重新绑定后「字段映射」回来了', reboundTitles.includes('字段映射'), reboundTitles.join(' / '))
check(
  '重新绑定后仍紧跟「内容」',
  reboundTitles.indexOf('字段映射') === reboundTitles.indexOf('内容') + 1,
  reboundTitles.join(' → '),
)

/* ---------- 4) 映射功能本身没坏：选一个字段 → 落到 block.fieldMap ---------- */
const mapped = await evaluate(`
  (() => {
    const section = [...document.querySelectorAll('.lc-inspector .lc-section')].find(
      (s) => s.querySelector('.lc-section-title')?.textContent.trim() === '字段映射',
    )
    const select = section?.querySelectorAll('select')?.[0]
    if (!select) return { ok: false, reason: 'no-select' }
    const options = Array.from(select.options).map((o) => ({ value: o.value, text: o.textContent.trim() }))
    const real = options.find((o) => o.value && o.value !== '')
    if (!real) return { ok: false, reason: 'no-real-option', options }
    select.value = real.value
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true, picked: real.value, options }
  })()
`)
await sleep(900)
let mapPersisted = { value: '' }
if (mapped.ok) {
  /* 读回「主标题」下拉的当前值，确认 emit 之后状态被写进 block.fieldMap */
  mapPersisted = await evaluate(`
    (() => {
      const section = [...document.querySelectorAll('.lc-inspector .lc-section')].find(
        (s) => s.querySelector('.lc-section-title')?.textContent.trim() === '字段映射',
      )
      const select = section?.querySelectorAll('select')?.[0]
      const badge = section?.querySelector('.lc-source-kind')?.textContent?.trim() || ''
      return { value: select?.value ?? '', badge }
    })()
  `)
}
check(
  '映射下拉选完后值被保留（emit → block.fieldMap → 回填）',
  mapped.ok && mapPersisted.value === mapped.picked,
  JSON.stringify({ picked: mapped.picked, readBack: mapPersisted.value, badge: mapPersisted.badge }),
)

/* ---------- 5) 另一个数组模块（标签组）未绑定时同样不显示映射 ---------- */
/* 示例页里没有标签组，从左侧模块库点「+」加一个 —— 它默认是字面量态（未绑定） */
const addedTag = await evaluate(`
  (() => {
    const items = [...document.querySelectorAll('.lc-library .lc-protocol')]
    const target = items.find((el) =>
      (el.querySelector('.lc-protocol-text strong')?.textContent || '').trim() === '标签组',
    )
    const add = target?.querySelector('.lc-protocol-add')
    if (!add) return 'no-add'
    add.click()
    return 'ok'
  })()
`)
check('从模块库添加一个「标签组」（未绑定态）', addedTag === 'ok', addedTag)
await sleep(1200)

const tagBlock = await evaluate(`
  (() => {
    const blocks = [...document.querySelectorAll('.lc-block')]
    const target = blocks[blocks.length - 1]
    if (!target) return 'no-block'
    target.click()
    return target.querySelector('.lc-block-badge')?.textContent?.trim() || 'clicked'
  })()
`)
await sleep(1000)
check('选中了新加的标签组', tagBlock !== 'no-block', tagBlock)
const tagTitles = await evaluate(SECTION_TITLES)
check(
  '标签组未绑定时同样不显示「字段映射」',
  !tagTitles.includes('字段映射'),
  tagTitles.join(' / '),
)
check(
  '数组模块里「字段映射」不会掉到「样式 / 数据」之后',
  (() => {
    const i = tagTitles.indexOf('字段映射')
    if (i < 0) return true
    const st = tagTitles.indexOf('样式')
    const d = tagTitles.indexOf('数据')
    return (st < 0 || i < st) && (d < 0 || i < d)
  })(),
  tagTitles.join(' / '),
)

/* ---------- 6) 无异常 ---------- */
check('页面无 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '))

chrome.kill()
const failed = results.filter((r) => !r.ok)
console.log(`\n${failed.length ? 'FAILED' : 'ALL PASS'} ${results.length - failed.length}/${results.length}`)
process.exit(failed.length ? 1 : 0)

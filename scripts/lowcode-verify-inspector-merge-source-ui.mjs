/**
 * 验证「模块属性」里那块重复的「数据源」区块被删掉之后：
 *
 *  1. 右栏不再出现独立标题为「数据源」的 section（原来在「数据」与「字段映射」之间）；
 *  2. 它独有的两条信息没丢：「可接受：…」与「数据形状：…」还在，且落在「数据」区里；
 *  3. 「数据」区里点名了 `data.binding` 对应的属性 + 指向 ⛓ 按钮的引导；
 *  4. 属性面板里的「⛓ 绑定数据源」按钮仍然能开绑定、能选数据源、能填路径
 *     —— 这是删掉下拉之后唯一入口，必须验证它没被牵连；
 *  5. 绑定后画布上的值随数据源变化（说明求值链路没被动过）；
 *  6. 「静态 / 动态」开关仍然可用；
 *  7. 页面无异常。
 *
 * 用法：node scripts/lowcode-verify-inspector-merge-source-ui.mjs [http://localhost:5330/]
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
const DEBUG_PORT = 9497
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

/**
 * 连**页面级** target 的 WS，而不是 `/json/version` 那个浏览器级 WS。
 *
 * 浏览器级 WS 上发 `Runtime.evaluate` 不带 sessionId 时会静默返回空结果
 * （每个指令都"成功"、值全是 undefined），表现是脚本一路 PASS 但什么都没测到。
 * 用 `/json/list` 挑 type=page 的 target 直接连，所有命令都作用于那个页面。
 */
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

/* 空画布 → 生成示例页（自带数据源 + 初始化注入 + 已绑定的列表） */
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

/* 选中「列表」模块（带 mapFields 的数组模块，最能验证字段映射区） */
const picked = await evaluate(`
  (() => {
    const blocks = [...document.querySelectorAll('.lc-block')]
    if (!blocks.length) return 'no-block'
    // 列表模块 = 第 3 个（示例页顺序：标题 / 指标卡 / 列表 / 进度条）
    const target = blocks[2] ?? blocks[0]
    target.click()
    return target.querySelector('.lc-block-badge')?.textContent?.trim() || 'clicked'
  })()
`)
check('选中列表模块', picked !== 'no-block', picked)
await sleep(1200)

/* ---------- 1) 独立「数据源」区块已不存在 ---------- */
const sectionTitles = await evaluate(`
  Array.from(document.querySelectorAll('.lc-inspector .lc-section-title'))
    .map((el) => el.textContent.trim())
`)
check('右栏分区标题里没有独立的「数据源」', !sectionTitles.includes('数据源'), sectionTitles.join(' / '))
check('「数据」分区仍在', sectionTitles.includes('数据'), sectionTitles.join(' / '))
check('「字段映射」分区仍在', sectionTitles.includes('字段映射'), sectionTitles.join(' / '))

/* ---------- 2) 被删区块独有的提示语已搬进「数据」区 ---------- */
const dataSectionText = await evaluate(`
  (() => {
    const section = [...document.querySelectorAll('.lc-inspector .lc-section')].find(
      (s) => s.querySelector('.lc-section-title')?.textContent.trim() === '数据',
    )
    return section ? section.innerText.replace(/\\s+/g, ' ').trim() : ''
  })()
`)
check('「数据」区里保留了「可接受」提示', dataSectionText.includes('可接受'), dataSectionText.slice(0, 160))
check('「可接受」注明了绑到哪个属性', dataSectionText.includes('items'), dataSectionText.slice(0, 200))
check(
  '「可接受」指向属性右侧的 ⛓ 按钮（而不是旧下拉）',
  dataSectionText.includes('⛓'),
  dataSectionText.slice(0, 200),
)
check(
  '「数据形状」提示没丢',
  dataSectionText.includes('数据形状'),
  dataSectionText.slice(0, 260),
)

/* ---------- 3) 旧的模块级数据源下拉确实没了 ---------- */
const legacySelect = await evaluate(`
  (() => {
    const section = [...document.querySelectorAll('.lc-inspector .lc-section')].find(
      (s) => s.querySelector('.lc-section-title')?.textContent.trim() === '数据源',
    )
    if (section) return { found: true, selects: section.querySelectorAll('select').length }
    // 再兜一层：整个右栏里有没有「不绑定（用属性里的写死值）」这个选项
    const texts = Array.from(document.querySelectorAll('.lc-inspector option'))
      .map((o) => o.textContent.trim())
    return { found: false, legacyOption: texts.some((t) => t.includes('不绑定（用属性里的写死值）')) }
  })()
`)
check('不存在旧「数据源」section', legacySelect.found === false, JSON.stringify(legacySelect))
check(
  '不存在旧下拉的「不绑定」选项',
  legacySelect.legacyOption !== true,
  JSON.stringify(legacySelect),
)

/* ---------- 4) ⛓ 按钮仍然可用（唯一入口） ---------- */
const bindState = await evaluate(`
  (() => {
    // 「列表项」那个属性块 —— items 是 bindable，示例页里已经绑在基座上
    const fields = [...document.querySelectorAll('.lc-inspector .lc-field')]
    const target = fields.find((f) =>
      (f.querySelector('.lc-field-label')?.textContent || '').trim() === '列表项',
    )
    if (!target) return { found: false }
    const btn = target.querySelector('.lc-field-bind')
    const box = target.querySelector('.lc-binding')
    return {
      found: true,
      hasBindBtn: !!btn,
      active: btn?.classList.contains('active') ?? false,
      hasBindingBox: !!box,
      selectOptions: box ? Array.from(box.querySelectorAll('select option')).map((o) => o.textContent.trim()) : [],
      pathValue: box?.querySelector('input')?.value ?? '',
    }
  })()
`)
check('列表项属性有 ⛓ 绑定按钮', bindState.found && bindState.hasBindBtn === true, JSON.stringify(bindState))
check('示例页里列表项已处于绑定态', bindState.active === true, JSON.stringify(bindState))
check('绑定面板有取值路径输入框且已填 apps', bindState.pathValue === 'apps', bindState.pathValue)
check(
  '示例页不挂外部接口，绑定面板只有「页面基座」一项（设计如此）',
  (bindState.selectOptions || []).length === 1 && (bindState.selectOptions || [])[0].includes('页面基座'),
  JSON.stringify(bindState.selectOptions),
)

/* ---------- 5) 绑定值真的生效：画布上显示了注入的 3 条 ---------- */
const listRows = await evaluate(`
  (() => {
    const rows = document.querySelectorAll('.lc-block .lc-list-item, .lc-block [class*="list-item"]')
    const text = [...document.querySelectorAll('.lc-block')].map((b) => b.innerText).join(' ')
    return {
      count: rows.length,
      hasInjected: text.includes('内容管理系统') && text.includes('数据分析台'),
    }
  })()
`)
check('画布上渲染出注入的列表数据', listRows.hasInjected === true, JSON.stringify(listRows))

/* ---------- 6) 解绑再绑回：走 ⛓ 这条路仍然能改数据源 ---------- */
const rebind = await evaluate(`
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
`)
await sleep(900)
const afterUnbind = await evaluate(`
  (() => {
    const fields = [...document.querySelectorAll('.lc-inspector .lc-field')]
    const target = fields.find((f) =>
      (f.querySelector('.lc-field-label')?.textContent || '').trim() === '列表项',
    )
    return {
      active: target?.querySelector('.lc-field-bind')?.classList.contains('active') ?? null,
      hasBindingBox: !!target?.querySelector('.lc-binding'),
    }
  })()
`)
check('点 ⛓ 可以解绑（回到字面量态）', afterUnbind.active === false && afterUnbind.hasBindingBox === false, JSON.stringify(afterUnbind))

await evaluate(`
  (() => {
    const fields = [...document.querySelectorAll('.lc-inspector .lc-field')]
    const target = fields.find((f) =>
      (f.querySelector('.lc-field-label')?.textContent || '').trim() === '列表项',
    )
    target?.querySelector('.lc-field-bind')?.click()
    return true
  })()
`)
await sleep(900)
const afterRebind = await evaluate(`
  (() => {
    const fields = [...document.querySelectorAll('.lc-inspector .lc-field')]
    const target = fields.find((f) =>
      (f.querySelector('.lc-field-label')?.textContent || '').trim() === '列表项',
    )
    const box = target?.querySelector('.lc-binding')
    return {
      active: target?.querySelector('.lc-field-bind')?.classList.contains('active') ?? null,
      options: box ? Array.from(box.querySelectorAll('select option')).map((o) => o.textContent.trim()) : [],
    }
  })()
`)
check(
  '再点 ⛓ 可以重新绑定',
  afterRebind.active === true && (afterRebind.options || []).length >= 1,
  JSON.stringify(afterRebind),
)

/* ---------- 6b) 加一个接口数据源后，⛓ 面板里能选到它 ---------- */
/* 这一步是「删掉模块级数据源下拉」最关键的补偿验证：
   以前两处都能选数据源，现在只剩 ⛓；它必须能看到页面设置的「数据源」里新增的接口。 */
await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) =>
      b.textContent?.includes('页面设置'),
    )
    scope?.click()
    return !!scope
  })()
`)
await sleep(700)
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find(
      (b) => b.textContent?.trim() === '数据源',
    )
    tab?.click()
    return !!tab
  })()
`)
await sleep(700)
const addedHttp = await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('.lc-mini-action')].find(
      (b) => b.textContent?.trim() === '+ 接口',
    )
    if (!btn) return 'no-btn'
    btn.click()
    return 'ok'
  })()
`)
check('页面设置里能新增一个接口数据源', addedHttp === 'ok', addedHttp)
await sleep(900)

/* 切回「模块属性」并重新选中列表模块 */
await evaluate(`
  (() => {
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find((b) =>
      b.querySelector('.lc-scope-label')?.textContent?.trim() === '模块属性',
    )
    scope?.click()
    return !!scope
  })()
`)
await sleep(700)
await evaluate(`
  (() => {
    const blocks = [...document.querySelectorAll('.lc-block')]
    const target = blocks[2] ?? blocks[0]
    target?.click()
    return !!target
  })()
`)
await sleep(1000)

const optionsWithHttp = await evaluate(`
  (() => {
    const fields = [...document.querySelectorAll('.lc-inspector .lc-field')]
    const target = fields.find((f) =>
      (f.querySelector('.lc-field-label')?.textContent || '').trim() === '列表项',
    )
    const box = target?.querySelector('.lc-binding')
    if (!box) return { noBox: true }
    return {
      options: Array.from(box.querySelectorAll('select option')).map((o) => o.textContent.trim()),
    }
  })()
`)
check(
  '⛓ 面板能看到页面设置里新增的接口数据源',
  (optionsWithHttp.options || []).some((text) => text.includes('接口')),
  JSON.stringify(optionsWithHttp),
)

/* ---------- 7) 静态 / 动态开关仍然可用 ---------- */
const modeSwitch = await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('.lc-mode-btn')].find(
      (b) => b.querySelector('strong')?.textContent?.trim() === '动态',
    )
    if (!btn) return 'no-btn'
    btn.click()
    return 'clicked'
  })()
`)
await sleep(900)
const dynBadge = await evaluate(`
  (() => {
    const badge = document.querySelector('.lc-block.is-selected .lc-block-badge-dyn')
    return badge ? badge.textContent.trim() : ''
  })()
`)
check('「数据」区的静态/动态开关仍可用', modeSwitch === 'clicked' && dynBadge === '动态', `${modeSwitch} / ${dynBadge}`)

check('无页面异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' ; '))

await send('Page.captureScreenshot', { format: 'png' }).then(async (shot) => {
  const { writeFileSync } = await import('node:fs')
  writeFileSync('/tmp/lc-inspector-merged.png', Buffer.from(shot.result.data, 'base64'))
})

ws.close()
chrome.kill()

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

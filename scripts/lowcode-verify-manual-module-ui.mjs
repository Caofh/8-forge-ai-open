/**
 * 验证「自定义模块」这两处改动：
 *
 *  A. 「AI 生成新模块」弹窗新增「手动增加」页签：
 *     - 页签存在，点击后标题 / 内容切到手动编辑器；
 *     - 编辑器是 Monaco（.lc-code-editor），且语言是 JSON（有校验）；
 *     - 初始内容就是一份能解析的模块 JSON；
 *     - 实时预览区渲染出了模块内容（不是空壳）；
 *     - 源码写坏时，「创建模块」被禁用并给出错误提示；
 *     - 「新模块源码教程」能打开，逐字段讲到了 name / propsSchema / render / elements。
 *
 *  B. 自定义模块的标记与「编辑模块源代码」：
 *     - 手动创建成功后，左栏模块库出现该模块；
 *     - 拖到画布上后，模块徽标里带「自定义」；
 *     - 右栏「模块属性」标题旁有「自定义模块」标记；
 *     - 属性最上面有「编辑模块源代码」入口，点开是 Monaco 里的一份 JSON；
 *     - 内置模块（标题）没有这两个东西。
 *
 * 用法：先起 vite（`npx vite --config vite.verify.config.ts`），再
 *   node scripts/lowcode-verify-manual-module-ui.mjs [http://localhost:5330/]
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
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
    '--window-size=1440,900',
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
await sleep(4500)

/* 进入 AI 低代码 */
await evaluate(`
  (() => {
    const nav = [...document.querySelectorAll('button, a, div')].find(
      (el) => el.textContent?.trim() === 'AI低代码',
    )
    nav?.click()
    return !!nav
  })()
`)
await sleep(1600)

/* ---------- A1) 打开弹窗，检查页签 ---------- */
const tabs = await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('AI 生成'))
    btn?.click()
    return !!btn
  })()
`)
await sleep(800)
check('能打开「AI 生成」弹窗', tabs === true)

const tabState = await evaluate(`
  (() => {
    const tabs = [...document.querySelectorAll('.lc-modal-tab')].map((el) => ({
      text: el.textContent.trim(),
      active: el.classList.contains('active'),
    }))
    return { tabs, head: document.querySelector('.lc-modal-head h3')?.textContent?.trim() ?? '' }
  })()
`)
check(
  '弹窗里有「AI 生成 / 手动增加」两个页签',
  tabState.tabs.length === 2 &&
    tabState.tabs[0].text.includes('AI 生成') &&
    tabState.tabs[1].text.includes('手动增加'),
  JSON.stringify(tabState.tabs),
)
check('默认停在 AI 生成页签', tabState.tabs[0]?.active === true && tabState.head.includes('AI 生成'), tabState.head)

/* ---------- A2) 切到手动增加 ---------- */
const manual = await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-modal-tab')].find((el) =>
      el.textContent.includes('手动增加'),
    )
    tab?.click()
    return new Promise((resolve) =>
      setTimeout(() => {
        const editor = document.querySelector('.lc-modal .lc-code-editor')
        const text = editor?.textContent ?? ''
        const preview = document.querySelector('.lc-manual-preview-stage')
        resolve({
          clicked: !!tab,
          head: document.querySelector('.lc-modal-head h3')?.textContent?.trim() ?? '',
          hasEditor: !!editor,
          hasMonaco: !!editor?.querySelector('.monaco-editor'),
          previewHtml: preview?.innerHTML?.slice(0, 400) ?? '',
          previewText: preview?.textContent?.trim() ?? '',
          hasGuideLink: !!document.querySelector('.lc-manual-link'),
          footText: [...document.querySelectorAll('.lc-modal-foot button')]
            .map((b) => b.textContent.trim())
            .join('|'),
        })
      }, 1200),
    )
  })()
`)
check('点「手动增加」切过去', manual.clicked && manual.head.includes('手动增加'), manual.head)
check('手动页签里是 Monaco 编辑器', manual.hasEditor && manual.hasMonaco)
check('手动页签有教程入口', manual.hasGuideLink === true)
check('底部按钮变成「取消 / 创建模块」', manual.footText.includes('创建模块'), manual.footText)
check(
  '初始源码已渲染出实时预览（不是空壳）',
  manual.previewText.length > 0 && manual.previewText.includes('公告'),
  manual.previewText.slice(0, 40),
)

/* ---------- A3) 写坏源码 → 禁用创建 + 报错 ---------- */
await sleep(300)

/**
 * 改写 Monaco 里的源码。
 *
 * 直接改 `textarea.value` 或派发 paste 都不行：Monaco 只认自己编辑器上的键盘 / 输入
 * 事件，DOM 层改了它不会同步到 model（`window.monaco` 在 vite 下也不是全局变量，
 * 拿不到 model 注册表）。所以走真实交互链路：
 *
 *   点一下编辑区拿焦点 → Cmd/Ctrl+A 全选 → Backspace 清空 → insertText 写入
 *
 * 中间那一步 Backspace 不能省：Monaco 的 `insertText` 不替换当前选区，只往光标处插，
 * 于是会留下旧内容的尾巴（`...}}</div>"}}` 这种），JSON 直接解析失败 ——
 * 看起来像「产品 bug」，其实是测试手法不对。
 */
async function setSource(text) {
  const box = await evaluate(`
    (() => {
      const el = document.querySelector('.lc-modal .monaco-editor .view-lines')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.x + 20), y: Math.round(r.y + 10) }
    })()
  `)
  if (!box) return false
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  await sleep(250)
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    modifiers: 4,
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    modifiers: 4,
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
  })
  await sleep(200)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
  await sleep(250)
  await send('Input.insertText', { text })
  await sleep(800)
  return true
}

const wrote = await setSource('{ "name": "半截 JSON",')
check('能改写编辑器里的源码（模拟用户输入）', wrote === true)

const afterBroken = await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('.lc-modal-foot button')].find((b) =>
      b.textContent.includes('创建模块'),
    )
    return {
      disabled: btn ? btn.disabled : null,
      error: document.querySelector('.lc-modal-body .lc-modal-error')?.textContent?.trim() ?? '',
      preview: document.querySelector('.lc-manual-preview-stage')?.textContent?.trim() ?? '',
    }
  })()
`)
check('源码写坏时「创建模块」被禁用', afterBroken.disabled === true, `disabled=${afterBroken.disabled}`)
check('源码写坏时给出错误提示', afterBroken.error.includes('源码有问题'), afterBroken.error.slice(0, 40))
check('源码写坏时不渲染预览（不展示旧的模块）', !afterBroken.preview.includes('最新公告'), afterBroken.preview.slice(0, 30))

/* ---------- A4) 教程弹窗 ---------- */
const guide = await evaluate(`
  (() => {
    // 先恢复成合法源码，避免教程入口被前一步的错误状态影响（入口与错误无关，仍应可点）
    const link = [...document.querySelectorAll('.lc-manual-link')].find((el) =>
      el.textContent.includes('新模块源码教程'),
    )
    link?.click()
    return new Promise((resolve) =>
      setTimeout(() => {
        const modal = document.querySelector('.lc-guide')
        const text = modal?.textContent ?? ''
        resolve({
          opened: !!modal,
          mentions: ['propsSchema', 'render', 'elements', 'data', '必填'].filter((k) =>
            text.includes(k),
          ),
          hasSample: !!modal?.querySelector('.lc-guide-sample'),
          useSampleBtn: [...(modal?.querySelectorAll('button') ?? [])].some((b) =>
            b.textContent.includes('填入示例源码'),
          ),
        })
      }, 700),
    )
  })()
`)
check('「新模块源码教程」能打开', guide.opened === true)
check(
  '教程覆盖关键字段（propsSchema / render / data / elements / 必填）',
  guide.mentions.length >= 5,
  JSON.stringify(guide.mentions),
)
check('教程里有完整示例源码', guide.hasSample === true)
check('教程里有「填入示例源码」按钮', guide.useSampleBtn === true)

/* 关掉教程 */
await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('.lc-guide .lc-modal-foot button')].find((b) =>
      b.textContent.includes('关闭'),
    )
    btn?.click()
    return true
  })()
`)
await sleep(400)

/* ---------- A5) 恢复示例并创建模块 ---------- */
const created = await evaluate(`
  (async () => {
    const reset = [...document.querySelectorAll('.lc-manual-link')].find((el) =>
      el.textContent.includes('重置为示例'),
    )
    reset?.click()
    await new Promise((r) => setTimeout(r, 800))
    const btn = [...document.querySelectorAll('.lc-modal-foot button')].find((b) =>
      b.textContent.includes('创建模块'),
    )
    return {
      disabled: btn ? btn.disabled : null,
      view: document.querySelector('.lc-modal .view-lines')?.textContent?.slice(0, 20) ?? '',
    }
  })()
`)
check('「重置为示例」后可以创建', created.disabled === false, `disabled=${created.disabled}`)
check('重置后编辑器内容回到示例', created.view.includes('公告栏'), created.view)

await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('.lc-modal-foot button')].find((b) =>
      b.textContent.includes('创建模块'),
    )
    btn?.click()
    return true
  })()
`)
await sleep(900)

const inLibrary = await evaluate(`
  (() => {
    const cards = [...document.querySelectorAll('.lc-protocol')].map((el) => el.textContent?.trim() ?? '')
    return { cards: cards.length, hasNotice: cards.some((c) => c.includes('公告栏')) }
  })()
`)
check('创建后弹窗关闭', await evaluate(`!document.querySelector('.lc-modal')`))
check('左栏模块库出现新模块「公告栏」', inLibrary.hasNotice === true, `cards=${inLibrary.cards}`)

/* ---------- B1) 拖到画布（用点击「加到画布」代替拖拽） ---------- */
await evaluate(`
  (() => {
    const card = [...document.querySelectorAll('.lc-protocol')].find((el) =>
      el.textContent?.includes('公告栏'),
    )
    // 优先点卡片上的「加入画布」按钮
    const add = card?.querySelector('.lc-protocol-add')
    ;(add ?? card)?.click()
    return true
  })()
`)
await sleep(1000)

const badge = await evaluate(`
  (() => {
    const badges = [...document.querySelectorAll('.lc-block-badge')].map((el) => el.textContent?.trim() ?? '')
    return { badges, hasCustom: badges.some((b) => b.includes('自定义')) }
  })()
`)
check('画布模块徽标带「自定义」', badge.hasCustom === true, JSON.stringify(badge.badges))

/* ---------- B2) 右栏「自定义模块」标记 + 编辑源码入口 ---------- */
const inspector = await evaluate(`
  (() => {
    const tag = document.querySelector('.lc-custom-tag')?.textContent?.trim() ?? ''
    const entry = document.querySelector('.lc-source-entry')
    const order = [...document.querySelectorAll('.lc-inspector-body .lc-section')].map((el) =>
      el.querySelector('.lc-section-title')?.textContent?.trim() ?? '',
    )
    return {
      tag,
      hasEntry: !!entry,
      entryText: entry?.textContent?.trim() ?? '',
      sectionOrder: order,
    }
  })()
`)
check('模块属性标题旁有「自定义模块」标记', inspector.tag === '自定义模块', inspector.tag)
check('出现了「编辑模块源代码」区块', inspector.hasEntry === true)
check(
  '「编辑模块源代码」排在内容属性之前',
  inspector.sectionOrder.findIndex((s) => s.includes('编辑模块源代码')) >= 0 &&
    inspector.sectionOrder.findIndex((s) => s.includes('编辑模块源代码')) <
      inspector.sectionOrder.indexOf('内容'),
  JSON.stringify(inspector.sectionOrder.slice(0, 4)),
)

/* ---------- B3) 打开源码弹窗 ---------- */
const srcModal = await evaluate(`
  (() => {
    const btn = document.querySelector('.lc-source-open')
    btn?.click()
    return new Promise((resolve) =>
      setTimeout(() => {
        const modal = [...document.querySelectorAll('.lc-modal')].find((el) =>
          el.querySelector('.lc-modal-head h3')?.textContent?.includes('编辑模块源代码'),
        )
        resolve({
          opened: !!modal,
          hasEditor: !!modal?.querySelector('.lc-code-editor .monaco-editor'),
          meta: modal?.querySelector('.lc-src-meta')?.textContent?.trim() ?? '',
          saveDisabled: [...(modal?.querySelectorAll('.lc-modal-foot button') ?? [])].find((b) =>
            b.textContent.includes('保存并生效'),
          )?.disabled,
          previewText: modal?.querySelector('.lc-src-preview-stage')?.textContent?.trim() ?? '',
        })
      }, 900),
    )
  })()
`)
check('「编辑模块源代码」弹出 Monaco 弹窗', srcModal.opened && srcModal.hasEditor === true)
check('弹窗里显示模块 id 与版本', srcModal.meta.includes('custom.') && srcModal.meta.includes('版'), srcModal.meta.slice(0, 60))
check('打开时无改动 →「保存并生效」禁用', srcModal.saveDisabled === true, `disabled=${srcModal.saveDisabled}`)
check('源码弹窗里也有预览', srcModal.previewText.length > 0, srcModal.previewText.slice(0, 30))

/* ---------- B4) 改源码 → 保存生效 ---------- */
const hasEditorLines = await evaluate(`
  (() => document.querySelectorAll('.lc-modal .view-lines').length > 0)()
`)
check('源码弹窗里能读到编辑器行内容', hasEditorLines === true)

/** 聚焦编辑区并全选 + 清空（与手动页签一样走真实输入链路，见 setSource 的注释） */
async function selectAllInEditor() {
  const box = await evaluate(`
    (() => {
      const el = document.querySelector('.lc-modal .monaco-editor .view-lines')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.x + 20), y: Math.round(r.y + 10) }
    })()
  `)
  if (!box) return false
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  await sleep(250)
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    modifiers: 4,
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    modifiers: 4,
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
  })
  await sleep(200)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
  await sleep(300)
  return true
}

await selectAllInEditor()

/**
 * 写入改过的 JSON。
 *
 * 刻意用**单行短 JSON** 而不是把示例整段塞回去：Monaco 在 CDP 上接收
 * 带换行的 `insertText` 时，`value` 回灌会与本地输入互相打架，模型与组件状态
 * 会各走各的（长度相差几十倍），断言随之失真。单行短内容没有这个问题，
 * 而且这里要验的只是「改源码 → 差异摘要 → 保存 → 画布重绘」这条链路。
 */
const EDITED_JSON =
  '{"name":"改过的模块","category":"data","propsSchema":{"groups":[{"key":"c","title":"内容","fields":{"title":{"type":"string","title":"标题","default":"最新公告"}}}]},"render":{"engine":"html","template":"<div style=\\"padding:4px 0\\"><h3>[{{props.title}}]</h3></div>"}}'
await send('Input.insertText', { text: EDITED_JSON })
await sleep(900)

const diffState = await evaluate(`
  (() => {
    const diff = document.querySelector('.lc-src-diff')?.textContent?.trim() ?? ''
    const btn = [...document.querySelectorAll('.lc-modal-foot button')].find((b) =>
      b.textContent.includes('保存并生效'),
    )
    const err = document.querySelector('.lc-modal-error')?.textContent?.trim() ?? ''
    return { diff, disabled: btn ? btn.disabled : null, err }
  })()
`)
check('改动后显示差异摘要', diffState.diff.includes('本次改动'), diffState.diff.slice(0, 60))
check('改动后「保存并生效」可用', diffState.disabled === false, `disabled=${diffState.disabled} err=${diffState.err}`)

const savedState = await evaluate(`
  (async () => {
    const btn = [...document.querySelectorAll('.lc-modal-foot button')].find((b) =>
      b.textContent.includes('保存并生效'),
    )
    btn?.click()
    await new Promise((r) => setTimeout(r, 1400))
    return {
      closed: ![...document.querySelectorAll('.lc-modal')].some((el) =>
        el.querySelector('.lc-modal-head h3')?.textContent?.includes('编辑模块源代码'),
      ),
      canvasText: document.querySelector('.lc-canvas')?.textContent?.includes('[最新公告]') ?? false,
      library: [...document.querySelectorAll('.lc-protocol')].map((el) => el.textContent?.trim() ?? ''),
    }
  })()
`)
check('保存后弹窗关闭', savedState.closed === true)
check('保存后画布按新源码重绘（默认值生效）', savedState.canvasText === true, savedState.canvasText ? '' : '画布上没找到新默认值')
check(
  '保存后模块库里的卡片改名成功且只有一张（没有被当成新增）',
  savedState.library.filter((c) => c.includes('改过的模块')).length === 1,
  `count=${savedState.library.filter((c) => c.includes('改过的模块')).length}`,
)

/* ---------- B5) 内置模块没有这两个入口 ---------- */
const builtin = await evaluate(`
  (async () => {
    // 打开模块库搜索框，找内置的「标题」
    const search = document.querySelector('.lc-library-search input, .lc-pane input[type="search"], .lc-pane input')
    if (search) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(search, '标题')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await new Promise((r) => setTimeout(r, 500))
    const card = [...document.querySelectorAll('.lc-protocol')].find((el) => {
      const name = el.querySelector('.lc-protocol-name, strong, .lc-protocol-title')?.textContent?.trim()
      return name === '标题'
    })
    const add = card?.querySelector('.lc-protocol-add') ?? card
    add?.click()
    await new Promise((r) => setTimeout(r, 800))
    return {
      tag: document.querySelector('.lc-custom-tag')?.textContent?.trim() ?? '',
      hasEntry: !!document.querySelector('.lc-source-entry'),
      badge: [...document.querySelectorAll('.lc-block-badge')].map((el) => el.textContent?.trim() ?? ''),
    }
  })()
`)
check('内置模块没有「自定义模块」标记', builtin.tag === '', `tag=${builtin.tag}`)
check('内置模块没有「编辑模块源代码」入口', builtin.hasEntry === false)

/* ---------- 静态断言：id 锁定 ---------- */
const src = readFileSync(
  path.join(process.cwd(), 'src/components/lowcode/LowCodeProtocolSourceModal.vue'),
  'utf8',
)
check('编辑源码时把原 id 传给解析器（不会生成新协议）', src.includes('parseProtocolSource(source.value, { id: props.protocol.id })'))
check('保存时沿用原 id', src.includes('id: props.protocol.id'))

check('页面没有未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '))

ws.close()
chrome.kill()

const failed = results.filter((item) => !item.ok)
console.log(`\n${failed.length ? 'FAILED' : 'ALL PASS'}  ${results.length - failed.length}/${results.length}`)
process.exit(failed.length ? 1 : 0)

/**
 * 验证放大编辑右侧栏的第二个页签「快捷键」，以及它列出的两个快捷键**真的按得动**。
 *
 * 这一轮的风险不在「有没有页面」，而在三件很具体的事：
 *
 *  1. **键位被 Monaco 抢走**。⌘D 在 Monaco 里默认是「把下一个相同的词也选中」，
 *     ⌥⌘↓ 默认是「往下加一个光标」。自己注册的 keybinding 如果权重不够、
 *     或者注册时机不对，用户按下去只会多出一个光标，而「快捷键」页签里
 *     写得清清楚楚 —— 界面说一套、实际做一套最难查。
 *  2. **不是整行**。用户明确要求「与选中的具体内容无关」：选区的落点在某一行中间、
 *     或者只选了几行的一部分字，都得按**整行**处理。这条只能真的按一下再数行。
 *  3. **删了但没落盘**。编辑器是失焦才 commit 的，快捷键按完焦点还在编辑器里，
 *     不主动提交的话界面上行没了、父级拿到的还是旧代码，切走再切回来就复活。
 *
 * 用法：node scripts/lowcode-verify-code-shortcuts-ui.mjs [http://localhost:5330/]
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
const socket = new WebSocket(wsUrl)
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', reject, { once: true })
})

const pageErrors = []
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
    return
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    pageErrors.push(msg.params.exceptionDetails?.exception?.description || 'exception')
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'warning') {
    const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
    if (text.includes('Extraneous non-props attributes')) pageErrors.push(text)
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

/* 进入 AI 低代码 → 生成示例页 → 选中第一个模块 */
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
await sleep(2400)
await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-block'))
    if (blocks.length) blocks[0].click()
    return blocks.length
  })()
`)
await sleep(900)

/* ------------------------------------------------------ 打开放大浮层 */

const opened = await evaluate(`
  (() => {
    const hosts = Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
      .filter(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
    const host = hosts.find(el => el.offsetParent !== null) || hosts[0]
    if (!host) return 'no-host'
    host.scrollIntoView({ block: 'center' })
    host.nextElementSibling.querySelector('.lc-code-editor-expand')?.click()
    return 'ok'
  })()
`)
check('能打开放大编辑浮层', opened === 'ok', opened)
await sleep(500)

/* ------------------------------------------------------ 页签形态 */

const tabs = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    const pane = layer?.querySelector('.lc-snip')
    if (!pane) return { ok: false }
    const items = Array.from(pane.querySelectorAll('.lc-snip-tab')).map(btn => ({
      title: (btn.querySelector('.lc-snip-title')?.textContent || '').trim(),
      count: (btn.querySelector('.lc-snip-count')?.textContent || '').trim(),
      active: btn.classList.contains('active'),
    }))
    return {
      ok: true,
      items,
      /* 默认停在第一个页签：用户点进来是找代码，不该先看到手册 */
      firstActive: items[0]?.active === true,
      listVisible: !!pane.querySelector('.lc-snip-item'),
      shortcutVisible: !!pane.querySelector('.lc-snip-shortcut'),
    }
  })()
`)
check('右侧栏有两个页签', tabs?.items?.length === 2, JSON.stringify(tabs?.items))
check(
  '第一个页签仍是「快捷编码」',
  (tabs?.items?.[0]?.title || '').includes('快捷编码'),
  tabs?.items?.[0]?.title || '',
)
check(
  '第二个页签是「快捷键」',
  (tabs?.items?.[1]?.title || '').includes('快捷键'),
  tabs?.items?.[1]?.title || '',
)
check('快捷键页签上标了条数（2 条）', tabs?.items?.[1]?.count === '2', tabs?.items?.[1]?.count || '')
check('默认停在「快捷编码」（不是一进来就摊开手册）', tabs?.firstActive === true)
check('默认显示的是示例列表、不是快捷键', tabs?.listVisible === true && tabs?.shortcutVisible === false)

/* ------------------------------------------------------ 切到快捷键页签 */

const shortcutPane = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    const pane = layer?.querySelector('.lc-snip')
    const btn = Array.from(pane.querySelectorAll('.lc-snip-tab'))[1]
    btn?.click()
    return new Promise(resolve => setTimeout(() => {
      const items = Array.from(pane.querySelectorAll('.lc-snip-shortcut')).map(el => ({
        keys: Array.from(el.querySelectorAll('.lc-snip-key')).map(k => (k.textContent || '').trim()),
        desc: (el.querySelector('.lc-snip-key-desc')?.textContent || '').trim(),
      }))
      resolve({
        ok: true,
        items,
        /* 切页签之后示例列表要收起来：两块内容同时出现会让人以为快捷键也能点 */
        listStillVisible: !!pane.querySelector('.lc-snip-item'),
        hint: (pane.querySelector('.lc-snip-hint')?.textContent || '').trim(),
        /* 编辑器还该留着焦点 —— 看完快捷键多半马上要按 */
        focusInEditor: !!(document.activeElement
          && layer.querySelector('.monaco-editor')?.contains(document.activeElement)),
      })
    }, 300))
  })()
`)
check('点页签能切到「快捷键」', shortcutPane?.items?.length === 2, `${shortcutPane?.items?.length} 条`)
check('切过去之后示例列表收起来了', shortcutPane?.listStillVisible === false)
check(
  '第一条是「删除选中的这几行」',
  (shortcutPane?.items?.[0]?.desc || '').includes('删除') &&
    (shortcutPane?.items?.[0]?.desc || '').includes('行'),
  shortcutPane?.items?.[0]?.desc || '',
)
check(
  '第二条是「正下方插入一份复制」',
  (shortcutPane?.items?.[1]?.desc || '').includes('复制') &&
    (shortcutPane?.items?.[1]?.desc || '').includes('下方'),
  shortcutPane?.items?.[1]?.desc || '',
)
check(
  '说明里点明了「以整行为单位」',
  (shortcutPane?.hint || '').includes('整行'),
  shortcutPane?.hint || '',
)
/*
 * 键帽按平台显示。headless 跑在 mac 上，navigator.platform 是 MacIntel，
 * 所以这里应该是 ⌘ / ⌥ —— 写死成 Ctrl 就说明平台判断取错了来源。
 */
check(
  'Mac 上第一条键帽是 ⌘ + D',
  JSON.stringify(shortcutPane?.items?.[0]?.keys) === JSON.stringify(['⌘', 'D']),
  JSON.stringify(shortcutPane?.items?.[0]?.keys),
)
check(
  'Mac 上第二条键帽是 ⌥ + ⌘ + ↓',
  JSON.stringify(shortcutPane?.items?.[1]?.keys) === JSON.stringify(['⌥', '⌘', '↓']),
  JSON.stringify(shortcutPane?.items?.[1]?.keys),
)

/* ------------------------------------------------------ 真正按键 */

/** 点进编辑区并全选替换成四行可辨认的代码 */
const SAMPLE = ['// L1', '// L2', '// L3', '// L4'].join('\n')

const editing = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    if (!layer) return null
    const r = layer.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 170) }
  })()
`)
check('浮层里的编辑区可定位', typeof editing?.x === 'number', JSON.stringify(editing))

for (const type of ['mousePressed', 'mouseReleased']) {
  await send('Input.dispatchMouseEvent', {
    type, x: editing.x, y: editing.y, button: 'left', clickCount: 1,
  }, sessionId)
}
await sleep(250)
await keyChord(['a'], { meta: true })          /* Cmd+A 全选 */
await send('Input.insertText', { text: SAMPLE }, sessionId)
await sleep(350)

const sampleText = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    return Array.from(layer?.querySelectorAll('.monaco-editor .view-line') || [])
      .map(n => n.textContent.replace(/\\u00a0/g, ' ').trimEnd()).join('\\n')
  })()
`)
check('四行样例代码已写进编辑器', /L1[\s\S]*L2[\s\S]*L3[\s\S]*L4/.test(sampleText), sampleText.slice(0, 60))

/** 光标回到文首 */
await keyChord(['ArrowUp'], { meta: true })
await sleep(150)

/**
 * 选中第 2–3 行（整行）：光标到第 2 行行首 → Shift+↓ 到第 3 行行首 → 再 Shift+→。
 *
 * 最后那一下 → 是刻意的：让选区末端落在第 3 行**行内**（endColumn > 1）。
 * 停在「第 3 行行首」是另一种合法情况（Monaco 认为那只是越过了行首、不算选中第 3 行），
 * 但用户肉眼看到的是三行都被高亮了 —— 这里按「末端在行内」这种更接近观感的状态来测。
 *
 * 只按一次 Shift+↓ 而不是两次：第 2 行行首 + Shift+↓ 已经覆盖到第 3 行行首，
 * 再按一次就跨到第 4 行了（第一版脚本就是这么写错的，删掉了 3 行）。
 */
async function selectLines23() {
  await keyChord(['ArrowUp'], { meta: true })   /* 文首 */
  await keyChord(['ArrowDown'])                 /* 第 2 行 */
  await keyChord(['ArrowDown'], { shift: true }) /* 到第 3 行 */
  await keyChord(['ArrowRight'], { shift: true }) /* 末端进到第 3 行行内 */
  await sleep(200)
}

/** CDP 按一次组合键（keydown + keyup），modifiers: 1=Alt 2=Ctrl 4=Meta 8=Shift */
async function keyChord(keys, modifiers = {}) {
  const mods = (modifiers.alt ? 1 : 0) | (modifiers.ctrl ? 2 : 0) |
    (modifiers.meta ? 4 : 0) | (modifiers.shift ? 8 : 0)
  for (const key of keys) {
    const spec = keySpec(key)
    if (!spec) throw new Error(`未知按键：${key}`)
    await send('Input.dispatchKeyEvent', {
      type: spec.text && !mods ? 'keyDown' : 'rawKeyDown',
      modifiers: mods,
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.vk,
      nativeVirtualKeyCode: spec.vk,
      ...(spec.text && !mods ? { text: spec.text, unmodifiedText: spec.text } : {}),
    }, sessionId)
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: mods, key: spec.key, code: spec.code,
      windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk,
    }, sessionId)
  }
}

function keySpec(key) {
  const map = {
    a: { key: 'a', code: 'KeyA', vk: 65, text: 'a' },
    d: { key: 'd', code: 'KeyD', vk: 68, text: 'd' },
    z: { key: 'z', code: 'KeyZ', vk: 90, text: 'z' },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  }
  return map[key]
}

/** 读编辑器全文 + 光标数量（多光标是「键位被 Monaco 抢走」的典型证据） */
async function readEditor() {
  return evaluate(`
    (() => {
      const layer = document.querySelector('.lc-code-editor.is-expanded')
      if (!layer) return null
      const lines = Array.from(layer.querySelectorAll('.monaco-editor .view-line'))
        .map(n => n.textContent.replace(/\\u00a0/g, ' ').trimEnd())
      return {
        lines,
        cursors: layer.querySelectorAll('.cursors-layer .cursor').length,
        selectionLength: (window.getSelection()?.toString() || '').length,
      }
    })()
  `)
}

/* ---------- ⌘D：整行删除 ---------- */

await selectLines23()
/*
 * 断言「确实选中了两行」用 Monaco 自己的高亮层：`.selected-text` 每个跨行片段一个，
 * 空选区时一个都没有。不用 `window.getSelection()` —— Monaco 的选区是绝对定位的
 * 覆盖层，浏览器原生选区在它上面永远是空字符串。
 */
const selectionState = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    return {
      segments: layer?.querySelectorAll('.selected-text').length ?? 0,
      cursors: layer?.querySelectorAll('.cursors-layer .cursor').length ?? 0,
    }
  })()
`)
check(
  '按键前确实选中了第 2–3 行（高亮跨两行）',
  (selectionState?.segments ?? 0) >= 2 && selectionState?.cursors === 1,
  `片段=${selectionState?.segments} 光标=${selectionState?.cursors}`,
)

await keyChord(['d'], { meta: true })
await sleep(400)
const afterDelete = await readEditor()
check(
  '⌘D 删掉了选中的两行（L2 / L3 消失）',
  afterDelete && !afterDelete.lines.some((l) => /L2|L3/.test(l)),
  JSON.stringify(afterDelete?.lines),
)
check(
  '⌘D 之后剩下的行完整（L1 / L4 还在、没有留空行）',
  JSON.stringify(afterDelete?.lines) === JSON.stringify(['// L1', '// L4']),
  JSON.stringify(afterDelete?.lines),
)
check(
  '⌘D 没有变成 Monaco 的「选中下一个相同词」（光标只有 1 个）',
  afterDelete?.cursors === 1,
  `cursors=${afterDelete?.cursors}`,
)

/* ---------- ⌘Z：能撤回来（说明走的是正规编辑通道，不是一个外部覆盖） ---------- */

await keyChord(['z'], { meta: true })
await sleep(400)
const afterUndo = await readEditor()
check(
  '⌘Z 能撤回这次删行',
  afterUndo && afterUndo.lines.join('\n') === SAMPLE,
  JSON.stringify(afterUndo?.lines),
)

/* ---------- ⌥⌘↓：整行复制到下方 ---------- */

await selectLines23()
await keyChord(['ArrowDown'], { alt: true, meta: true })
await sleep(400)
const afterCopy = await readEditor()
check(
  '⌥⌘↓ 在选中行（第 2–3 行）正下方插入了同样的两行',
  JSON.stringify(afterCopy?.lines) === JSON.stringify([
    '// L1', '// L2', '// L3', '// L2', '// L3', '// L4',
  ]),
  JSON.stringify(afterCopy?.lines),
)
check(
  '⌥⌘↓ 没有变成 Monaco 的「往下加一个光标」（光标只有 1 个）',
  afterCopy?.cursors === 1,
  `cursors=${afterCopy?.cursors}`,
)

/* ---------- 落盘：还原浮层后内容仍是改过的 ---------- */

await evaluate(`
  document.querySelector('.lc-code-editor.is-expanded .lc-code-editor-close')?.click()
`)
await sleep(400)
const collapsedText = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor:not(.is-expanded)')
    if (!layer) return null
    return Array.from(layer.querySelectorAll('.monaco-editor .view-line'))
      .map(n => n.textContent.replace(/\\u00a0/g, ' ').trimEnd()).join('\\n')
  })()
`)
check(
  '还原成小窗后内容仍是「复制过的那份」（说明已经提交给父级）',
  String(collapsedText).includes('L2\n// L3\n// L2') ||
    String(collapsedText).split('// L2').length - 1 === 2,
  String(collapsedText).replace(/\n/g, ' ⏎ ').slice(0, 80),
)

/* ------------------------------------------------------ 边界：光标只停在行中间（没选区） */

/*
 * 用户最常做的一件事其实是「光标停在哪行就删哪行」，根本没拉选区。
 * 这条必须过：如果实现依赖「有选区」，那就是「看起来能用、实际要先把行选中」。
 */
const reopened = await evaluate(`
  (() => {
    const hosts = Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
      .filter(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
    const host = hosts.find(el => el.offsetParent !== null) || hosts[0]
    if (!host) return 'no-host'
    host.nextElementSibling.querySelector('.lc-code-editor-expand')?.click()
    return 'ok'
  })()
`)
check('能再次打开浮层', reopened === 'ok', reopened)
await sleep(500)

const editing2 = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    const r = layer.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 170) }
  })()
`)
for (const type of ['mousePressed', 'mouseReleased']) {
  await send('Input.dispatchMouseEvent', {
    type, x: editing2.x, y: editing2.y, button: 'left', clickCount: 1,
  }, sessionId)
}
await sleep(200)
await keyChord(['a'], { meta: true })
await send('Input.insertText', { text: SAMPLE }, sessionId)
await sleep(300)

/* 光标停在第一行（不拉选区）→ ⌘D 应该整行删掉第 1 行 */
await keyChord(['ArrowUp'], { meta: true })
await sleep(150)
await keyChord(['d'], { meta: true })
await sleep(350)
const afterCaretDelete = await readEditor()
check(
  '没有选区、光标停在某行时 ⌘D 也整行删除该行',
  JSON.stringify(afterCaretDelete?.lines) === JSON.stringify(['// L2', '// L3', '// L4']),
  JSON.stringify(afterCaretDelete?.lines),
)

/* ------------------------------------------------------ 边界：删到文件末尾不留空行 */

await keyChord(['a'], { meta: true })
await send('Input.insertText', { text: SAMPLE }, sessionId)
await sleep(300)
await keyChord(['ArrowUp'], { meta: true })
await sleep(120)
/* 选中最后一行：Ctrl+End 到底（mac 上是 Cmd+↓ 到文件尾），再 Shift+↑ */
await keyChord(['ArrowDown'], { meta: true })
await keyChord(['ArrowLeft'])
await sleep(150)
await keyChord(['ArrowUp'], { shift: true })
await sleep(150)
await keyChord(['d'], { meta: true })
await sleep(350)
const afterTailDelete = await readEditor()
check(
  '删掉文件末尾的行时不会留下一个空行',
  JSON.stringify(afterTailDelete?.lines) === JSON.stringify(['// L1', '// L2']),
  JSON.stringify(afterTailDelete?.lines),
)

/* ------------------------------------------------------ 边界：整篇删光 */

await keyChord(['a'], { meta: true })
await sleep(120)
await keyChord(['d'], { meta: true })
await sleep(350)
const afterAllDelete = await readEditor()
check(
  '全选后 ⌘D 把内容清空（编辑器里剩一个空行，不是崩掉）',
  Array.isArray(afterAllDelete?.lines) &&
    afterAllDelete.lines.filter((l) => l.trim() !== '').length === 0,
  JSON.stringify(afterAllDelete?.lines),
)

/* ------------------------------------------------------ 边界：搜索框里按 ⌘D 不该删代码 */

/*
 * 「快捷键」页签上方是搜索框（示例页签的），但用户也可能在放大态里点搜索框打字。
 * ⌘D 注册在编辑器 keybinding 上，理论上不该在 DOM input 里生效 —— 这条就是钉这个：
 * 一旦哪天改成 window keydown，这段就会出现「搜个词把代码删了」。
 */
await evaluate(`
  (() => {
    /* 切回「快捷编码」页签，让搜索框出现 */
    const pane = document.querySelector('.lc-code-editor.is-expanded .lc-snip')
    pane?.querySelectorAll('.lc-snip-tab')[0]?.click()
    return !!pane
  })()
`)
await sleep(300)
const searchBox = await evaluate(`
  (() => {
    const input = document.querySelector('.lc-code-editor.is-expanded .lc-snip-search')
    if (!input) return null
    input.focus()
    const r = input.getBoundingClientRect()
    return { focused: document.activeElement === input, x: Math.round(r.left + 10), y: Math.round(r.top + r.height / 2) }
  })()
`)
check('放大态里有搜索框可聚焦', searchBox?.focused === true, JSON.stringify(searchBox))

/* 先重新写一份四行代码，再看搜索框里按 ⌘D 会不会动它 */
const editing3 = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    const r = layer.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 170) }
  })()
`)
for (const type of ['mousePressed', 'mouseReleased']) {
  await send('Input.dispatchMouseEvent', {
    type, x: editing3.x, y: editing3.y, button: 'left', clickCount: 1,
  }, sessionId)
}
await sleep(250)
await keyChord(['a'], { meta: true })
await send('Input.insertText', { text: SAMPLE }, sessionId)
await sleep(300)
const restored = await readEditor()
check('搜索框测试前把四行代码写回去了', restored?.lines?.length === 4, JSON.stringify(restored?.lines))
await evaluate(`
  (() => {
    document.querySelector('.lc-code-editor.is-expanded .lc-snip-search')?.focus()
    return document.activeElement?.className || ''
  })()
`)
await sleep(150)
await keyChord(['d'], { meta: true })
await sleep(300)
const afterSearchCmdD = await readEditor()
check(
  '焦点在搜索框里按 ⌘D 不会删掉编辑器的行',
  JSON.stringify(afterSearchCmdD?.lines) === JSON.stringify(['// L1', '// L2', '// L3', '// L4']),
  JSON.stringify(afterSearchCmdD?.lines),
)

/* ------------------------------------------------------ 边界：JSON 编辑器不被抢键位 */

/*
 * 这两个快捷键只注册在 JS 编辑器上（见 LowCodeCodeEditor 的 syncLineShortcuts）。
 * 基座数据那份 JSON 里同一个 key 常出现十几次，⌘D 在那里必须还是 Monaco 的
 * 「选中下一个相同的词」—— 抢走等于把「批量改名」这条唯一好用的路径砍了。
 */
const jsonEditorKeepsCmdD = await evaluate(`
  (() => {
    /* 切到「页面设置 → 页面」，找基座数据那个 JSON 编辑器 */
    const scope = [...document.querySelectorAll('.lc-scope-btn')].find(b =>
      (b.textContent || '').includes('页面设置'))
    scope?.click()
    return !!scope
  })()
`)
await sleep(600)
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-tab')].find(b => (b.textContent || '').trim() === '页面')
    tab?.click()
    return !!tab
  })()
`)
await sleep(900)
const jsonEditorState = await evaluate(`
  (() => {
    const host = document.querySelector('.lc-code-editor.is-base-data')
    if (!host) return { ok: false, reason: 'no-base-data-editor' }
    /* 基座数据编辑器没有放大按钮 → 也就没有右侧栏，说明 shortcuts 根本不该挂上去 */
    const toolbar = host.nextElementSibling
    return {
      ok: true,
      hasExpand: !!toolbar?.querySelector('.lc-code-editor-expand'),
    }
  })()
`)
check(
  '基座数据（JSON）编辑器没有放大按钮，因此也不会出现「快捷键」页签',
  jsonEditorState?.ok === true && jsonEditorState?.hasExpand === false,
  JSON.stringify(jsonEditorState),
)

/* ------------------------------------------------------ 收尾 */

check('页面没有抛异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
socket.close()
chrome.kill()
process.exit(failed.length ? 1 : 0)

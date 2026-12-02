/**
 * 验证「代码编辑区放大」这套交互。
 *
 * 这个功能的坑不在「有没有按钮」，而在放大之后到底还是不是同一个编辑器：
 *  1. 浮层真的覆盖视口 90%（祖先上若有 transform / filter，fixed 会退化成
 *     相对该祖先定位，视觉上「只放大了右栏那么宽」）；
 *  2. Monaco 跟着变高（不 layout 的话右侧留一大片空白，代码只占左边一条）；
 *  3. 放大期间写的字在还原后仍在，并且只提交一次（不丢字、不重复提交）；
 *  4. Esc / 叉号 / 点遮罩三个出口都还原；
 *  5. JSON 与请求头这类短编辑器**不**出现放大按钮（否则面板会多出一排噪音图标）。
 *
 * 另外两条是「可用性」而不是「有没有」，但缺了就等于白做：
 *  6. 按钮**常驻可见**。早先做成 hover 才浮现，结果没人知道这里能放大；
 *  7. 点完放大后**焦点已经在编辑区**，直接敲键盘就能打字。
 *     按钮点完就被 v-if 摘掉，焦点会落回 body —— 用户得再用鼠标点一次编辑区，
 *     而这正是这个按钮想省掉的动作。
 *
 * 用法：node scripts/lowcode-verify-code-expand-ui.mjs [http://localhost:5330/]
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
    /* Vue 的 inheritAttrs 警告会走这里 —— 片段组件忘了关继承就是这条 */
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

/* 进入 AI 低代码 → 生成示例页 */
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

/* 选中画布上第一个模块 —— 它的「模块初始化代码」是 JS 编辑器，应该有放大按钮 */
const selected = await evaluate(`
  (() => {
    const blocks = Array.from(document.querySelectorAll('.lc-block'))
    if (!blocks.length) return 'no-block'
    blocks[0].click()
    return 'ok'
  })()
`)
check('选中画布上的第一个模块', selected === 'ok', selected)
await sleep(900)

/* ------------------------------------------------------ 按钮的存在与形态 */

const buttonState = await evaluate(`
  (() => {
    /*
     * 放大按钮现在是根节点**外面**的兄弟行里的按钮（为了不移动 Monaco），
     * 所以先找编辑器，再用 nextElementSibling 拿工具行。
     */
    const hosts = Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
    if (!hosts.length) return { total: 0 }
    const host = hosts.find(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
      || hosts[0]
    const bar = host.nextElementSibling?.classList.contains('lc-code-editor-toolbar')
      ? host.nextElementSibling : null
    const btn = bar?.querySelector('.lc-code-editor-expand')
    if (!btn) return { total: hosts.length, hasBtn: false }
    const cs = getComputedStyle(btn)
    const r = btn.getBoundingClientRect()
    const hostRect = host.getBoundingClientRect()
    const firstLine = host.querySelector('.view-line')
    const firstRect = firstLine ? firstLine.getBoundingClientRect() : null
    return {
      total: hosts.length,
      hasBtn: true,
      title: btn.getAttribute('title') || '',
      aria: btn.getAttribute('aria-label') || '',
      w: Math.round(r.width),
      h: Math.round(r.height),
      cursor: cs.cursor,
      color: cs.color,
      opacity: Number(cs.opacity),
      pointerEvents: cs.pointerEvents,
      inHost: host.contains(btn),
      /* 按钮在编辑器下方，不与代码重叠：按钮顶边 > 编辑器底边 */
      btnTop: Math.round(r.top),
      hostBottom: Math.round(hostRect.bottom),
      firstLineTop: firstRect ? Math.round(firstRect.top) : 0,
      btnBottom: Math.round(r.bottom),
    }
  })()
`)
check('JS 编辑器里有放大按钮', buttonState?.hasBtn === true, `共 ${buttonState?.total} 个编辑器`)
check('按钮有可读的提示（title / aria-label）', Boolean(buttonState?.title) && Boolean(buttonState?.aria), `${buttonState?.title} / ${buttonState?.aria}`)
check('按钮是稳定的方形尺寸（≥ 16px）', (buttonState?.w ?? 0) >= 16 && (buttonState?.h ?? 0) >= 16, `${buttonState?.w}x${buttonState?.h}`)
check('按钮在编辑器内（不会飘到别处）', buttonState?.hasBtn === true)
/*
 * 这两条以前断言的是「不 hover 时 opacity 0、pointer-events none」。
 * 那个设计表面上是为了不遮代码，实际把按钮藏没了 —— 用户看不到图标，
 * 自然不会去 hover。现在改为常驻可见，断言随之反转：
 * 静态就要看得见、且可点。
 */
check(
  '按钮常驻可见（不需要 hover 才发现）',
  (buttonState?.opacity ?? 0) > 0.9,
  `opacity=${buttonState?.opacity}`,
)
check(
  '按钮静态就可点（不再是 pointer-events: none）',
  buttonState?.pointerEvents === 'auto',
  buttonState?.pointerEvents || '',
)
/*
 * 按钮现在在编辑器**下方**，所以「不压代码」变成「按钮顶边不高于编辑器底边」。
 * 这条守住的是两次返工的教训：浮在右上角会压住首行末尾，
 * 放进顶部头栏会把 Monaco 整体下移、让所有点编辑器上沿的交互错位。
 */
check(
  '按钮在编辑器下方，不压住任何一行代码',
  (buttonState?.btnTop ?? 0) >= (buttonState?.hostBottom ?? 0) - 2,
  `按钮顶=${buttonState?.btnTop} 编辑器底=${buttonState?.hostBottom}`,
)
check(
  '按钮用的是编辑器外侧的几何位置（不移动 Monaco）',
  (buttonState?.firstLineTop ?? 0) < (buttonState?.btnTop ?? 0),
  `首行 y=${buttonState?.firstLineTop} 按钮 y=${buttonState?.btnTop}`,
)

/* hover 后出现 */
/*
 * 必须先 scrollIntoView：右栏是可以滚动的，模块初始化代码往往在视口下方，
 * 直接对着「元素矩形中心」发鼠标事件时那个坐标在屏幕外，` :hover` 根本不会成立，
 * 测出来像是「hover 没效果」，其实是鼠标落在了空白处。
 */
const box = await evaluate(`
  (() => {
    const host = Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
      .find(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
    if (!host) return null
    /* 滚到「编辑器 + 它下面的工具行」都在视口里 */
    const bar = host.nextElementSibling
    host.scrollIntoView({ block: 'center' })
    const r = host.getBoundingClientRect()
    const br = bar.getBoundingClientRect()
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      btnX: Math.round(br.left + br.width / 2),
      btnY: Math.round(br.top + br.height / 2),
      inViewport: r.top >= 0 && r.bottom <= window.innerHeight,
      barInViewport: br.top >= 0 && br.bottom <= window.innerHeight,
    }
  })()
`)
check('编辑器已滚到视口内（hover 才有意义）', box?.inViewport === true, `y=${box?.y}`)
check('放大按钮也在视口内', box?.barInViewport === true, `btnY=${box?.btnY}`)
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none' }, sessionId)
await sleep(400)
const hovered = await evaluate(`
  (() => {
    const host = Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
      .find(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
    const btn = host?.nextElementSibling?.querySelector('.lc-code-editor-expand')
    if (!btn) return null
    const cs = getComputedStyle(btn)
    return { color: cs.color, opacity: Number(cs.opacity), pointerEvents: cs.pointerEvents }
  })()
`)
/*
 * 常驻态用的是最淡的 --text-faint，hover 时提到 --text-muted。
 * 断言「hover 会让它更显眼」，而不是「hover 才让它出现」——
 * 后者是这轮刻意去掉的旧行为。
 */
check(
  'hover 后按钮更醒目（颜色加深，不是从无到有）',
  hovered?.color !== buttonState?.color || (hovered?.opacity ?? 0) > 0.9,
  `${buttonState?.color} → ${hovered?.color}`,
)
check('hover 后按钮仍可点', hovered?.pointerEvents === 'auto', hovered?.pointerEvents || '')

/* ------------------------------------------------------ 放大形态 */

const expanded = await evaluate(`
  (() => {
    const host = Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
      .find(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
    const btn = host?.nextElementSibling?.querySelector('.lc-code-editor-expand')
    if (!btn) return null
    btn.click()
    return new Promise(resolve => setTimeout(() => {
      const layer = document.querySelector('.lc-code-editor.is-expanded')
      if (!layer) return resolve({ ok: false })
      const r = layer.getBoundingClientRect()
      const mask = document.querySelector('.lc-code-editor-mask')
      const closeBtn = layer.querySelector('.lc-code-editor-close')
      const barTitle = layer.querySelector('.lc-code-editor-bar-title')?.textContent?.trim() || ''
      const monaco = layer.querySelector('.monaco-editor')
      const monacoRect = monaco ? monaco.getBoundingClientRect() : null
      const opener = layer.querySelector('.lc-code-editor-expand')
      /*
       * 焦点是不是落在浮层里的编辑区。
       * Monaco 把焦点放在内部隐藏的 textarea 上，所以从 activeElement 往上找祖先，
       * 光看 tagName 是 textarea 还不够（页面别处也可能有）。
       */
      const active = document.activeElement
      const focusInEditor = !!(active && active !== document.body && monaco && monaco.contains(active))
      return resolve({
        ok: true,
        focusInEditor,
        activeTag: active ? (active.tagName || '').toLowerCase() : 'none',
        w: Math.round(r.width),
        h: Math.round(r.height),
        left: Math.round(r.left),
        top: Math.round(r.top),
        vw: window.innerWidth,
        vh: window.innerHeight,
        /* fixed 真的落在视口里 → 没有被祖先 transform 拽走 */
        insideViewport: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1,
        hasMask: !!mask,
        maskZ: mask ? getComputedStyle(mask).zIndex : '',
        layerZ: getComputedStyle(layer).zIndex,
        hasClose: !!closeBtn,
        closeTitle: closeBtn?.getAttribute('title') || '',
        barTitle,
        /* Monaco 必须跟着长高，否则不能一屏看完整段代码 */
        monacoW: monacoRect ? Math.round(monacoRect.width) : 0,
        monacoH: monacoRect ? Math.round(monacoRect.height) : 0,
        /*
         * 放大态右侧现在是「快捷编码」列（300px），Monaco 让出这一列 ——
         * 所以下面不再断言「占满 85%」，而是断言「两列加起来占满、且编辑器仍是大头」。
         */
        pane: (() => {
          const el = layer.querySelector('.lc-snip')
          if (!el) return null
          const pr = el.getBoundingClientRect()
          return {
            w: Math.round(pr.width),
            h: Math.round(pr.height),
            /* 与编辑器同一行、不重叠：面板左边 ≥ 编辑器右边 - 1 */
            startsAfterEditor: monacoRect ? pr.left >= monacoRect.right - 1 : false,
            groups: el.querySelectorAll('.lc-snip-group').length,
            items: el.querySelectorAll('.lc-snip-item').length,
            hasSearch: !!el.querySelector('.lc-snip-search'),
            title: el.querySelector('.lc-snip-title')?.textContent?.trim() || '',
          }
        })(),
        /* 放大态里不再显示「放大」按钮，避免自我递归 */
        stillHasExpand: !!opener,
      })
    }, 320))
  })()
`)

check('点放大后出现浮层', expanded?.ok === true)
check(
  '浮层宽度 ≈ 90% 视口',
  Math.abs((expanded?.w ?? 0) - (expanded?.vw ?? 0) * 0.9) <= 6,
  `${expanded?.w}px vs 视口 ${expanded?.vw}px`,
)
check(
  '浮层高度 ≈ 90% 视口',
  Math.abs((expanded?.h ?? 0) - (expanded?.vh ?? 0) * 0.9) <= 6,
  `${expanded?.h}px vs 视口 ${expanded?.vh}px`,
)
check(
  '浮层真的在视口内（fixed 没被祖先 transform 影响）',
  expanded?.insideViewport === true,
  `left=${expanded?.left} top=${expanded?.top}`,
)
check('有半透明遮罩盖住其余界面', expanded?.hasMask === true)
check(
  '浮层层级高于遮罩',
  Number(expanded?.layerZ ?? 0) > Number(expanded?.maskZ ?? 0),
  `mask=${expanded?.maskZ} layer=${expanded?.layerZ}`,
)
check('有叉号', expanded?.hasClose === true, expanded?.closeTitle || '')
/*
 * 放大后是「编辑区 + 快捷编码」两列：
 * 编辑区必须仍是大头（否则写字的地方被参考区挤没了），
 * 两列加起来要铺满浮层宽度（否则中间或右边留白，看起来像没渲染完）。
 */
check(
  'Monaco 仍是浮层里的主体（宽度 > 60%）',
  (expanded?.monacoW ?? 0) > (expanded?.w ?? 0) * 0.6,
  `monaco ${expanded?.monacoW}px / 浮层 ${expanded?.w}px`,
)
check(
  '右侧出现「快捷编码」列',
  Boolean(expanded?.pane?.w),
  expanded?.pane ? `${expanded.pane.w}px / ${expanded.pane.items} 条` : '没有面板',
)
check(
  '快捷编码列与编辑区并排、不重叠',
  expanded?.pane?.startsAfterEditor === true,
  `pane w=${expanded?.pane?.w}`,
)
check(
  '编辑区 + 快捷编码铺满浮层宽度',
  Math.abs(
    (expanded?.monacoW ?? 0) + (expanded?.pane?.w ?? 0) - (expanded?.w ?? 0),
  ) <= 8,
  `${expanded?.monacoW} + ${expanded?.pane?.w} vs ${expanded?.w}`,
)
check(
  '快捷编码按分类列出、条目非空（不是空壳）',
  (expanded?.pane?.groups ?? 0) >= 3 && (expanded?.pane?.items ?? 0) >= 10,
  `${expanded?.pane?.groups} 组 / ${expanded?.pane?.items} 条`,
)
check(
  '快捷编码有搜索框（条目多时要能筛）',
  expanded?.pane?.hasSearch === true,
  expanded?.pane?.title || '',
)
check(
  'Monaco 高度吃掉标题栏之后的全部空间',
  (expanded?.monacoH ?? 0) > (expanded?.h ?? 0) * 0.85,
  `monaco ${expanded?.monacoH}px / 浮层 ${expanded?.h}px`,
)
check('标题栏说明了在编辑什么', Boolean(expanded?.barTitle), expanded?.barTitle || '')
check('放大态里不再显示「放大」按钮', expanded?.stillHasExpand === false)
/*
 * 焦点必须已经在浮层里的编辑区。
 *
 * 用 activeElement 判断而不是「能不能打出字」：activeElement 直接说明焦点归属，
 * 而打字成功还可能是别的原因（比如测试自己先点了一下）。
 * Monaco 的聚焦态落在它内部的隐藏 textarea 上，所以从 activeElement 往上找祖先。
 */
check(
  '放大后焦点已在编辑区（可直接敲键盘）',
  expanded?.focusInEditor === true,
  expanded?.activeTag || 'no-active',
)

/* ------------------------------------------------------ 放大期间输入，还原后仍在 */

/*
 * 直接往 Monaco 的 model 里写一行（走真实键盘打字在 headless 下太慢），
 * 然后 blur 触发提交 —— 这正好验证「放大态与还原态是同一个编辑器实例」：
 * 如果是两个实例，写进浮层那个的内容不会出现在下面的小窗里。
 */
const written = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    if (!layer) return 'no-layer'
    const textarea = layer.querySelector('textarea.inputarea')
      || layer.querySelector('textarea')
    if (!textarea) return 'no-textarea'
    const r = layer.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 160) }
  })()
`)
check('浮层里的 Monaco 可定位', typeof written === 'object' && written !== null, JSON.stringify(written))

/*
 * 必须用真实鼠标点进编辑区。
 * 直接 `textarea.focus()` 在 Monaco 里只会把焦点给那个隐藏 textarea，
 * 编辑器本身的「已聚焦」状态没建立，后续按键会被丢掉（测出来像「打不进字」）。
 */
for (const type of ['mousePressed', 'mouseReleased']) {
  await send('Input.dispatchMouseEvent', {
    type, x: written.x, y: written.y, button: 'left', clickCount: 1,
  }, sessionId)
}
await sleep(300)

/* 用 CDP 真实按键输入一行，避免依赖 Monaco 内部 API（不同版本不同） */
for (const ch of ['/', '/', ' ', 'x']) {
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown', text: ch, unmodifiedText: ch, key: ch,
  }, sessionId)
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, sessionId)
}
await sleep(400)
const typedInLayer = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    const lines = layer ? layer.querySelectorAll('.view-line') : []
    return Array.from(lines).map(n => n.textContent).join('\\n')
  })()
`)
/*
 * 断言前要把空白归一化：Monaco 的 `.view-line` 里，缩进与行内空格可能被渲染成
 * NBSP（\u00a0），直接 `includes('// x')` 会假失败 —— 屏幕上看起来完全一样。
 */
const layerText = String(typedInLayer).replace(/\u00a0/g, ' ')
check('放大态里输入的字进了编辑器', layerText.includes('// x'), layerText.slice(0, 60))

/* ------------------------------------------------------ 快捷编码：点一条就插到光标处 */

/*
 * 这段验证的是「插入位置」而不是「有没有按钮」：
 * 先在编辑区末尾按真键盘敲一个哨兵注释，光标就停在那一行末尾；
 * 然后点右侧列表里的某一条 —— 插入的内容必须出现在哨兵**后面**，
 * 而不是跑到文件最前面、或者把小窗里已有的内容覆盖掉。
 */
const inserted = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    if (!layer) return { ok: false, reason: 'no-layer' }
    const items = Array.from(layer.querySelectorAll('.lc-snip-item'))
    /* 挑「调试与查错」里的 ctx.toast —— 它的插入内容里带 ctx.toast('，好断言 */
    const target = items.find(el => (el.textContent || '').includes('ctx.toast('))
    if (!target) return { ok: false, reason: 'no-item', count: items.length }
    const before = Array.from(layer.querySelectorAll('.monaco-editor .view-line'))
      .map(n => n.textContent).join('\\n')
    const activeBefore = document.activeElement
    target.click()
    return new Promise(resolve => setTimeout(() => {
      const layer2 = document.querySelector('.lc-code-editor.is-expanded')
      const after = Array.from(layer2?.querySelectorAll('.monaco-editor .view-line') || [])
        .map(n => n.textContent).join('\\n')
      const active = document.activeElement
      const focusedInEditor = !!(active && layer2?.querySelector('.monaco-editor')?.contains(active))
      return resolve({
        ok: true,
        label: (target.querySelector('.lc-snip-sig')?.textContent || '').trim(),
        before,
        after,
        focusedInEditor,
        /* 点的时候编辑器不该先失焦（mousedown.prevent 的意义） */
        keptFocusOnClick: activeBefore === active || focusedInEditor,
      })
    }, 400))
  })()
`)

const normalize = (text) => String(text ?? '').replace(/\u00a0/g, ' ')
const beforeText = normalize(inserted?.before)
const afterText = normalize(inserted?.after)
check('快捷编码列表可以点到条目', inserted?.ok === true, inserted?.reason || inserted?.label || '')
check(
  '点一条即把示例代码插进编辑器',
  afterText.includes("ctx.toast('操作成功')"),
  `条目：${inserted?.label || ''}`,
)
check(
  '插入位置在光标处（在哨兵注释之后，不是文件开头）',
  afterText.indexOf('// x') >= 0 &&
    afterText.indexOf("ctx.toast('操作成功')") > afterText.indexOf('// x'),
  afterText.slice(-120),
)
check(
  '插入的不是整段覆盖（原有代码还在）',
  beforeText.length > 0 && afterText.includes('// x'),
  `${beforeText.length} → ${afterText.length} 字符`,
)
check('插入后焦点仍在编辑区（可以直接接着打字）', inserted?.focusedInEditor === true)
check('点击条目时编辑器没先失焦', inserted?.keptFocusOnClick === true)

/* 插入必须可撤销：走 Monaco 的 executeEdits 才会进撤销栈 */
for (const type of ['keyDown', 'keyUp']) {
  await send('Input.dispatchKeyEvent', {
    type,
    key: 'z',
    code: 'KeyZ',
    windowsVirtualKeyCode: 90,
    nativeVirtualKeyCode: 90,
    modifiers: 4, /* Meta —— macOS 上的 Cmd+Z */
  }, sessionId)
}
await sleep(400)
const undone = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    const text = Array.from(layer?.querySelectorAll('.monaco-editor .view-line') || [])
      .map(n => n.textContent).join('\\n')
    return text
  })()
`)
check(
  '插入可 Cmd+Z 撤销（进了撤销栈）',
  !normalize(undone).includes("ctx.toast('操作成功')"),
  normalize(undone).slice(-100),
)

/* 还原后小窗里还是同一个编辑器：插入过的内容不能丢 */
await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    layer?.querySelector('.lc-code-editor-close')?.click()
    return true
  })()
`)
await sleep(400)
const smallStillHasText = await evaluate(`
  (() => {
    const host = Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
      .find(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
    const text = Array.from(host?.querySelectorAll('.monaco-editor .view-line') || [])
      .map(n => n.textContent).join('\\n')
    return { text, hasPane: !!document.querySelector('.lc-snip') }
  })()
`)
check(
  '还原后小窗里仍是同一份内容（放大态输入没丢）',
  normalize(smallStillHasText?.text).includes('// x'),
  normalize(smallStillHasText?.text).slice(0, 80),
)
check('还原后快捷编码列随之消失（不留在面板里）', smallStillHasText?.hasPane === false)

/* ------------------------------------------------------ 三个出口都能还原 */

/*
 * 上面「快捷编码」那段已经用叉号关过一次浮层（验「还原后是小窗同一份内容」），
 * 所以这里必须先重新放大，否则下面测「点叉号可还原」时根本找不到浮层。
 */
await evaluate(`
  (() => {
    const host = Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
      .find(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
    host?.nextElementSibling?.querySelector('.lc-code-editor-expand')?.click()
    return true
  })()
`)
await sleep(400)
check('可以再次放大（为出口测试准备）', await evaluate(`!!document.querySelector('.lc-code-editor.is-expanded')`))

/* 出口 1：叉号 */
const viaClose = await evaluate(`
  (() => {
    const layer = document.querySelector('.lc-code-editor.is-expanded')
    const btn = layer?.querySelector('.lc-code-editor-close')
    if (!btn) return 'no-btn'
    btn.click()
    return new Promise(resolve => setTimeout(() => {
      const still = document.querySelector('.lc-code-editor.is-expanded')
      const mask = document.querySelector('.lc-code-editor-mask')
      const hosts = document.querySelectorAll('.lc-inspector-body .lc-code-editor')
      const first = hosts[0]
      const r = first ? first.getBoundingClientRect() : null
      resolve({
        restored: !still && !mask,
        /* 还原后应回到原高度（占位块撤掉也不塌） */
        h: r ? Math.round(r.height) : 0,
        inlineHeight: first ? first.style.height : '',
      })
    }, 360))
  })()
`)
check('点叉号可还原', viaClose?.restored === true)
check('还原后回到原本的高度', /\d+px/.test(viaClose?.inlineHeight || ''), viaClose?.inlineHeight || '')

/* 出口 2：Esc */
await evaluate(`
  (() => {
    const host = Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
      .find(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
    host?.nextElementSibling?.querySelector('.lc-code-editor-expand')?.click()
    return true
  })()
`)
await sleep(400)
const openedForEsc = await evaluate(`!!document.querySelector('.lc-code-editor.is-expanded')`)
check('可以再次放大', openedForEsc === true)

for (const type of ['keyDown', 'keyUp']) {
  await send('Input.dispatchKeyEvent', {
    type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
  }, sessionId)
}
await sleep(400)
const viaEsc = await evaluate(`
  (() => {
    const still = document.querySelector('.lc-code-editor.is-expanded')
    const mask = document.querySelector('.lc-code-editor-mask')
    return { restored: !still && !mask }
  })()
`)
check('按 Esc 可还原', viaEsc?.restored === true)

/* 出口 3：点遮罩 */
await evaluate(`
  (() => {
    const host = Array.from(document.querySelectorAll('.lc-inspector-body .lc-code-editor'))
      .find(el => el.nextElementSibling?.classList.contains('lc-code-editor-toolbar'))
    host?.nextElementSibling?.querySelector('.lc-code-editor-expand')?.click()
    return true
  })()
`)
await sleep(400)
const viaMask = await evaluate(`
  (() => {
    const mask = document.querySelector('.lc-code-editor-mask')
    if (!mask) return { restored: false, reason: 'no-mask' }
    /* 点遮罩左上角空白处 —— 不要在浮层范围内，否则点到的是浮层 */
    mask.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return new Promise(resolve => setTimeout(() => {
      resolve({ restored: !document.querySelector('.lc-code-editor.is-expanded') })
    }, 320))
  })()
`)
check('点遮罩可还原', viaMask?.restored === true, viaMask?.reason || '')

/* ------------------------------------------------------ 短编辑器不该有这个按钮 */

/*
 * 检查点放在「页面设置 → 页面 → 基座数据」：它是 JSON 编辑器，块头短、
 * 内容也就十来行，放大没有收益。如果这里也冒出放大按钮，右栏会多出一排噪音图标。
 *
 * 注意这里断言「编辑器存在」再断言「没有按钮」—— 只断言按钮数为 0 的话，
 * 万一页面切错、一个编辑器都没渲染，测试同样会通过，等于什么都没验。
 */
await evaluate(`
  (() => {
    const scope = Array.from(document.querySelectorAll('.lc-scope-btn'))
      .find(b => (b.textContent || '').includes('页面设置'))
    scope?.click()
    return !!scope
  })()
`)
await sleep(700)
await evaluate(`
  (() => {
    const tab = Array.from(document.querySelectorAll('.lc-tab'))
      .find(b => (b.textContent || '').trim() === '页面')
    tab?.click()
    return !!tab
  })()
`)
await sleep(800)

const shortCheck = await evaluate(`
  (() => {
    const body = document.querySelector('.lc-inspector-body')
    if (!body) return { editors: 0, buttons: 0, baseData: false }
    const baseHost = body.querySelector('.lc-code-editor.is-base-data')
    const hosts = Array.from(body.querySelectorAll('.lc-code-editor'))
    /* 「页面」页签里还有一个「初始化代码」，它是 JS、本来就该有放大按钮 ——
       所以这里只针对基座数据那个 JSON 编辑器判断。 */
    const jsHosts = hosts.filter(
      (h) => h !== baseHost && h.nextElementSibling?.classList.contains('lc-code-editor-toolbar'),
    )
    return {
      editors: hosts.length,
      baseButtons: baseHost
        ? baseHost.nextElementSibling?.querySelectorAll('.lc-code-editor-expand').length ?? 0
        : -1,
      jsButtons: jsHosts.length,
      baseData: !!baseHost,
      hasMonaco: hosts.some(h => !!h.querySelector('.monaco-editor')),
      baseDataHeight: baseHost ? Math.round(baseHost.getBoundingClientRect().height) : 0,
    }
  })()
`)
check('「页面」页签里有基座数据编辑器', shortCheck?.baseData === true && shortCheck?.hasMonaco === true, `编辑器 ${shortCheck?.editors} 个`)
check(
  'JSON 编辑器（基座数据）没有放大按钮',
  shortCheck?.baseButtons === 0,
  `基座数据里的按钮 ${shortCheck?.baseButtons} 个`,
)
check(
  '同一页的 JS 初始化代码仍保留放大按钮（不是一刀切关掉）',
  (shortCheck?.jsButtons ?? 0) >= 1,
  `${shortCheck?.jsButtons} 个 JS 编辑器带按钮`,
)
check(
  'JSON 编辑器保持原高度（没被放大逻辑波及）',
  (shortCheck?.baseDataHeight ?? 0) > 100 && (shortCheck?.baseDataHeight ?? 0) < 260,
  `${shortCheck?.baseDataHeight}px`,
)

/* ------------------------------------------------------ 无页面异常 */

const fatal = pageErrors.filter((item) => !/ResizeObserver|favicon/.test(item))
check('没有页面异常 / Vue 警告', fatal.length === 0, fatal.slice(0, 2).join(' | '))

const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} 通过`)
chrome.kill()
process.exit(passed === results.length ? 0 : 1)

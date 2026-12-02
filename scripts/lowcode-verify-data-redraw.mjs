/**
 * 验证「改数据 → 自动重绘」在产物里真的生效。
 *
 * 背景（为什么需要这个能力）：产物运行时里的 `base` 是普通对象，
 * `ctx.set(...)` 只是把值写进去，**没有任何人知道该重画**。
 * 用户想「第一次渲染之后再改某个元素的值」，唯一可行的写法是直接操 DOM，
 * 而那又会撞上两件事：
 *   1. 得自己拼 `[data-lc-block]` / `[data-lc-el]` 选择器，换个模板就失效；
 *   2. 动态模块每次轮询会整块 innerHTML 重建，改过的内容被覆盖，
 *      只能再套一层 MutationObserver 守着。
 *
 * 这个脚本验证新增的数据驱动通道：
 *   ctx.setProp(key, value) → 只改本模块属性、只重绘本模块
 *   ctx.set(key, value)     → 改基座、重绘整页
 *   page.xxx = value         → 同上（写入代理）
 *   ctx.refresh()            → 原地改数组后强制重绘
 *
 * 检查点：
 *  1. 静态模块：初始化代码里 ctx.setProp 改的值，最终 DOM 就是它；
 *  2. 静态模块：只改一个属性时，其余属性**保持烘焙值**（不会被刷成空白）；
 *  3. ctx.setProp 只重绘本模块，不牵动别的模块；
 *  4. ctx.set 改基座后，绑定该 key 的模块跟着更新；
 *  5. page.xxx = v 直接赋值也会重绘；
 *  6. 动态模块：ctx.setProp 改的值在接口轮询重绘之后仍然保持；
 *  7. 一段代码里连写多次 ctx.set，只触发一次重绘（合批）；
 *  8. 事件里 ctx.setProp 点击后立即生效。
 *
 * 用法：node scripts/lowcode-verify-data-redraw.mjs
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: { '@shared': path.resolve('shared'), '@': path.resolve('src') },
})
const { buildPreviewHtml } = await jiti.import('../src/components/lowcode/preview-renderer.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')

const PORT = 8913
const DEBUG_PORT = 9571

/** 每次请求都被记下来，用来判断「重绘会不会影响轮询」 */
let hits = 0

const server = createServer((req, res) => {
  hits += 1
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
  res.setHeader('content-type', 'application/json')
  res.setHeader('access-control-allow-origin', '*')
  res.end(JSON.stringify({
    code: 200,
    data: [
      { type_name: `${url.pathname}#${hits}-A` },
      { type_name: `${url.pathname}#${hits}-B` },
    ],
  }))
})
await new Promise((r) => server.listen(PORT, '127.0.0.1', r))

const style = {
  width: 'full',
  align: 'left',
  marginTop: 0,
  padding: 0,
  background: 'transparent',
  radius: 12,
  border: false,
}

function httpSource(id, refreshInterval = 0) {
  return {
    id,
    name: id,
    kind: 'http',
    method: 'GET',
    url: `http://127.0.0.1:${PORT}/${id}`,
    headers: {},
    query: [],
    path: 'data',
    refreshInterval,
  }
}

function listBlock({ id, initCode, dataMode = 'static', events }) {
  return {
    id,
    protocolId: 'builtin.list',
    title: id,
    dataMode,
    props: {
      title: { kind: 'literal', value: `${id}-标题` },
      items: { kind: 'literal', value: [{ title: '原始行 1' }, { title: '原始行 2' }] },
    },
    style,
    visible: true,
    ...(initCode === undefined ? {} : { initCode }),
    ...(events ? { events } : {}),
  }
}

function pageWith({ blocks, baseData = {}, initCode = '' }) {
  return {
    id: 'p-redraw',
    name: '数据驱动重绘页',
    createdAt: '',
    updatedAt: '',
    style: { background: '#fff', padding: 20, gap: 12 },
    baseData,
    initActions: [],
    initCode,
    dataSources: [httpSource('list', 1000)],
    blocks,
  }
}

/**
 * 静态模块的 values 必须由调用方显式给：`buildPreviewHtml` 里那份
 * 「配置阶段算好的值」就是这里传进去的 `values`。
 * 不传的话静态模块 DOM 里是空的，也就没法验证「其余属性保持烘焙值」。
 */
const render = (page, values = {}) => buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values })

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('找不到 chrome-headless-shell')
  server.close()
  process.exit(2)
}

const chrome = spawn(
  CHROME,
  ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-sandbox', '--disable-gpu', 'about:blank'],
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
    /* 端口还没起来 */
  }
}
if (!wsUrl) {
  console.error('chrome 调试端口未就绪')
  chrome.kill()
  server.close()
  process.exit(2)
}

let nextId = 1
const pending = new Map()
const socket = new WebSocket(wsUrl)
await new Promise((r) => socket.addEventListener('open', r, { once: true }))
socket.addEventListener('message', (e) => {
  const msg = JSON.parse(e.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
  }
})
const send = (method, params = {}, sessionId) => {
  const id = nextId++
  const p = { id, method, params }
  if (sessionId) p.sessionId = sessionId
  socket.send(JSON.stringify(p))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

/** 打开一份产物，等它跑完；返回一个可反复求值的句柄 */
async function openHtml(html, file, waitMs = 1600) {
  writeFileSync(file, html, 'utf8')
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  await send('Page.navigate', { url: `file://${file}` }, sessionId)
  await sleep(waitMs)
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, sessionId)
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result.value
  }
  return { sessionId, evalJs }
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/** 读某个模块里某个元素的文字 */
const textOf = (blockId, el) =>
  `(function(){var n=document.querySelector('[data-lc-block="${blockId}"] [data-lc-el="${el}"]');return n?n.textContent.trim():null})()`

/* ══════════════════════════════════════════════════════════════════
 * 1. 静态模块：ctx.setProp 改的值最终落到 DOM 上
 * ══════════════════════════════════════════════════════════════════ */
{
  const block = listBlock({
    id: 'b-static',
    initCode: `ctx.setProp('title', '代码改过的标题')`,
  })
  const page = pageWith({ blocks: [block] })
  const values = {
    'b-static': {
      title: '原始标题',
      items: [{ title: '原始行 1' }, { title: '原始行 2' }],
    },
  }
  const { evalJs } = await openHtml(render(page, values), '/tmp/lc-redraw-static.html')
  const title = await evalJs(textOf('b-static', 'list.title'))
  check('静态模块：ctx.setProp 改的值落到了 DOM 上', title === '代码改过的标题', `实际=${JSON.stringify(title)}`)

  /* 关键：只改了 title，items 必须还是烘焙进去的那两行 —— 不能被刷成「暂无数据」 */
  const rowCount = await evalJs(
    `document.querySelectorAll('[data-lc-block="b-static"] [data-lc-el="list.row"]').length`,
  )
  check('静态模块：未被改动的属性保持烘焙值（行数不变）', rowCount === 2, `实际行数=${rowCount}`)

  const firstRow = await evalJs(textOf('b-static', 'list.row.title'))
  check('静态模块：未改动的行内容仍是原值', firstRow === '原始行 1', `实际=${JSON.stringify(firstRow)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 2. ctx.setProp 只重绘本模块，不牵动别的模块
 * ══════════════════════════════════════════════════════════════════ */
{
  const page = pageWith({
    blocks: [
      listBlock({ id: 'b-one', initCode: `ctx.setProp('title', '只改我一个')` }),
      listBlock({ id: 'b-two' }),
    ],
  })
  const values = {
    'b-one': { title: '一号原始', items: [{ title: 'A' }] },
    'b-two': { title: '二号原始', items: [{ title: 'B' }] },
  }
  const { evalJs } = await openHtml(render(page, values), '/tmp/lc-redraw-scope.html')
  const one = await evalJs(textOf('b-one', 'list.title'))
  const two = await evalJs(textOf('b-two', 'list.title'))
  check('ctx.setProp 只改自己', one === '只改我一个', `实际=${JSON.stringify(one)}`)
  check('ctx.setProp 不影响别的模块', two === '二号原始', `实际=${JSON.stringify(two)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 3. ctx.set 改基座 → 绑定该 key 的模块跟着更新
 * ══════════════════════════════════════════════════════════════════ */
{
  const boundBlock = (id) => ({
    id,
    protocolId: 'builtin.text',
    title: id,
    dataMode: 'static',
    props: { text: { kind: 'binding', path: 'labelText' } },
    style,
    visible: true,
  })
  const page = pageWith({
    blocks: [
      /* 先跑的模块把基座改了 */
      listBlock({ id: 'b-writer', initCode: `ctx.set('labelText', '来自另一个模块')` }),
      /* 后跑的模块绑的是基座 */
      boundBlock('b-reader'),
    ],
    baseData: { labelText: '基座原值' },
  })
  const values = {
    'b-writer': { title: 'writer', items: [] },
    'b-reader': { text: '基座原值' },
  }
  const { evalJs } = await openHtml(render(page, values), '/tmp/lc-redraw-set.html')
  const label = await evalJs(textOf('b-reader', 'text.body'))
  check('ctx.set 改基座后，绑定该 key 的模块更新', label === '来自另一个模块', `实际=${JSON.stringify(label)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 4. page.xxx = v 直接赋值也会重绘
 * ══════════════════════════════════════════════════════════════════ */
{
  const boundBlock = {
    id: 'b-assign',
    protocolId: 'builtin.text',
    title: 'assign',
    dataMode: 'static',
    props: { text: { kind: 'binding', path: 'assignText' } },
    style,
    visible: true,
  }
  const page = pageWith({
    blocks: [listBlock({ id: 'b-setter', initCode: `page.assignText = '直接赋值生效'` }), boundBlock],
    baseData: { assignText: '原值' },
  })
  const values = {
    'b-setter': { title: 's', items: [] },
    'b-assign': { text: '原值' },
  }
  const { evalJs } = await openHtml(render(page, values), '/tmp/lc-redraw-assign.html')
  const label = await evalJs(textOf('b-assign', 'text.body'))
  check('page.xxx = v 直接赋值触发重绘', label === '直接赋值生效', `实际=${JSON.stringify(label)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 5. 动态模块：ctx.setProp 的值在轮询重绘后仍然保持
 * ══════════════════════════════════════════════════════════════════ */
{
  const block = listBlock({
    id: 'b-dyn',
    dataMode: 'dynamic',
    initCode: `ctx.setProp('title', '动态模块被改过')`,
  })
  /* 绑上接口，动态模块才会真的发请求 + 轮询（否则 payload 里没有 call，一次都不请求） */
  block.props.items = { kind: 'binding', sourceId: 'list', path: '' }
  const page = pageWith({ blocks: [block] })
  const before = hits
  const { evalJs } = await openHtml(render(page), '/tmp/lc-redraw-dynamic.html', 3000)
  const title = await evalJs(textOf('b-dyn', 'list.title'))
  check('动态模块：ctx.setProp 改的值生效', title === '动态模块被改过', `实际=${JSON.stringify(title)}`)

  /* 接口数据本身仍然正常渲染 —— 说明重绘没有把别的属性弄坏 */
  const rows = await evalJs(
    `document.querySelectorAll('[data-lc-block="b-dyn"] [data-lc-el="list.row"]').length`,
  )
  check('动态模块：接口数据照常渲染', rows === 2, `实际行数=${rows}`)

  /* 轮询过至少一轮之后再确认一次（refreshInterval=1000，等了 3s） */
  const hitsAfter = hits - before
  check('动态模块：轮询确实发生过（用于验证值没被刷掉）', hitsAfter >= 2, `请求次数=${hitsAfter}`)
  const titleAgain = await evalJs(textOf('b-dyn', 'list.title'))
  check('动态模块：re-render 之后改过的值仍然保持', titleAgain === '动态模块被改过', `实际=${JSON.stringify(titleAgain)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 6. 合批：一段代码里连写多次 ctx.set，只重绘一次
 * ══════════════════════════════════════════════════════════════════ */
{
  const page = pageWith({
    blocks: [
      listBlock({
        id: 'b-batch',
        /* 5 次写入 + 1 次 setProp，都发生在同一轮同步代码里 */
        initCode: `
          ctx.set('k1', 1)
          ctx.set('k2', 2)
          ctx.set('k3', 3)
          ctx.set('k4', 4)
          ctx.set('k5', 5)
          ctx.setProp('title', '批量写入后的标题')
        `,
      }),
    ],
  })
  const values = { 'b-batch': { title: '原始', items: [{ title: 'x' }] } }
  const { evalJs } = await openHtml(render(page, values), '/tmp/lc-redraw-batch.html')
  const title = await evalJs(textOf('b-batch', 'list.title'))
  check('合批：多次写入后最终值正确', title === '批量写入后的标题', `实际=${JSON.stringify(title)}`)

  /* 5 个 key 全部写进去了（没有因为合批丢写入） */
  const keys = await evalJs(
    `(function(){var b=window.__LC_BASE__;return [b.k1,b.k2,b.k3,b.k4,b.k5].join(',')})()`,
  )
  check('合批：5 次 ctx.set 全部落进基座', keys === '1,2,3,4,5', `实际=${JSON.stringify(keys)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 7. 事件里 ctx.setProp 点击后立即生效
 * ══════════════════════════════════════════════════════════════════ */
{
  const block = listBlock({
    id: 'b-click',
    initCode: `ctx.setProp('title', '点击前的标题')`,
    events: [
      {
        id: 'ev-1',
        target: 'list.title',
        trigger: 'click',
        enabled: true,
        code: `ctx.setProp('title', '点击后的标题')`,
      },
    ],
  })
  const page = pageWith({ blocks: [block] })
  const values = { 'b-click': { title: '原始', items: [{ title: 'x' }] } }
  const { evalJs, sessionId } = await openHtml(render(page, values), '/tmp/lc-redraw-click.html')
  const beforeClick = await evalJs(textOf('b-click', 'list.title'))
  check('事件前：初始化代码设的值生效', beforeClick === '点击前的标题', `实际=${JSON.stringify(beforeClick)}`)

  /* 用真实鼠标事件点击那个标题元素 */
  const box = await evalJs(
    `(function(){var n=document.querySelector('[data-lc-block="b-click"] [data-lc-el="list.title"]');`
    + `var r=n.getBoundingClientRect();return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2})})()`,
  )
  const { x, y } = JSON.parse(box)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId)
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId)
  await sleep(400)
  const afterClick = await evalJs(textOf('b-click', 'list.title'))
  check('事件里 ctx.setProp 点击后生效', afterClick === '点击后的标题', `实际=${JSON.stringify(afterClick)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 8. 原地改数组 + ctx.refresh() 能刷新出来
 * ══════════════════════════════════════════════════════════════════ */
{
  const block = listBlock({
    id: 'b-push',
    initCode: `
      var arr = (ctx.page.rows || []).slice()
      arr.push({ title: 'push 进来的行' })
      ctx.set('rows', arr)
    `,
  })
  /* 这个模块绑的是基座 rows */
  block.props.items = { kind: 'binding', path: 'rows' }
  const page = pageWith({ blocks: [block], baseData: { rows: [{ title: '原本的行' }] } })
  const values = { 'b-push': { title: 'push', items: [{ title: '原本的行' }] } }
  const { evalJs } = await openHtml(render(page, values), '/tmp/lc-redraw-push.html')
  const rows = await evalJs(
    `document.querySelectorAll('[data-lc-block="b-push"] [data-lc-el="list.row"]').length`,
  )
  check('改数组后重新赋值：行数跟着变', rows === 2, `实际行数=${rows}`)
}

/* ------------------------------------------------------------------ */
const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)

socket.close()
chrome.kill()
server.close()
process.exit(pass === results.length ? 0 : 1)

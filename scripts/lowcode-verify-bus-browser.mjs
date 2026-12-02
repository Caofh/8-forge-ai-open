/**
 * 验证「模块间通信」在**产物**里的行为（真实浏览器 + 仓库真实 buildPreviewHtml）。
 *
 * 为什么必须验产物：运行时那份总线是 `String.raw` 里的纯 ES5（不能 import），
 * 与 `shared/lowcode/bus.ts` 是两份实现。语义测试（lowcode-verify-bus.mjs）
 * 只保证 TS 那份对；产物会不会等价，只能真跑一遍。
 *
 * 覆盖的场景都是「报错不会出现、只是看起来没反应」的：
 *
 *  1. 模块 A 点击 → ctx.emit → 模块 B 的监听里 ctx.setProp（跨模块闭环）
 *  2. 页面代码先 emit({ retain: true }) → 模块代码后 ctx.on 能补收到
 *     （这是「页面先发、模块后听」唯一的解法，最容易忘）
 *  3. `ctx.on` 写在模块初始化代码里只注册一次 → 连点 3 次，回调 3 次而不是 6 次
 *  4. `ctx.emit` 返回值 = 实际回调的监听器数（0 = 没人听）
 *  5. `'*'` 通配能收到任意事件
 *  6. `meta.from` 能区分「谁发的」，页面发的是 null
 *  7. 一个监听器抛错不会让后面的监听器收不到
 *  8. window.__LC_BUS__ 能在控制台查「谁在听什么 / 最近发了什么」
 *
 * 用法：node scripts/lowcode-verify-bus-browser.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: {
    '@shared': path.resolve('shared'),
    '@': path.resolve('src'),
  },
})
const { buildPreviewHtml } = await jiti.import('../src/components/lowcode/preview-renderer.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('找不到 chrome-headless-shell')
  process.exit(2)
}

const PORT = 8794
const style = {
  width: 'full',
  align: 'left',
  marginTop: 0,
  padding: 0,
  background: 'transparent',
  radius: 12,
  border: false,
}
const rows = [{ title: '第一条' }, { title: '第二条' }, { title: '第三条' }]

const page = {
  id: 'bus-page',
  name: '模块间通信验证页',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  style: { background: '#fff', padding: 16, gap: 12, maxWidth: 0 },
  baseData: { owner: '运营后台' },
  /**
   * 页面初始化代码：**最先跑**的一段。
   *
   * 两件事：
   *  - 挂一个 'picked' 监听（模块 emit 上来的整页逻辑，正是「不属于任何小模块」的场景）
   *  - 用 retain 先发一次 'boot'（模块代码比这行晚跑，只能靠 retain 补收）
   */
  initCode: [
    "ctx.on('picked', function (row, meta) {",
    '  /* 页面侧接收到的内容记到 window 上，测试直接读，不必再去猜基座内部结构 */',
    '  window.__BUS_TEST__ = window.__BUS_TEST__ || {}',
    '  window.__BUS_TEST__.lastPicked = row && row.title',
    "  window.__BUS_TEST__.from = meta.from ? meta.from.title : 'page'",
    '})',
    "ctx.emit('boot', { at: 'page-init' }, { retain: true })",
  ].join('\n'),
  initActions: [],
  dataSources: [{ id: 'src-base', name: '基座1', kind: 'base', path: '' }],
  blocks: [
    {
      /* A：点击行 → 广播 */
      id: 'blk-a',
      protocolId: 'builtin.list',
      title: '列表A',
      dataMode: 'static',
      props: {
        title: { kind: 'literal', value: 'A' },
        items: { kind: 'binding', sourceId: 'src-base', path: 'rows' },
      },
      style,
      visible: true,
      events: [
        {
          id: 'evt-a',
          target: 'list.row',
          trigger: 'click',
          code: [
            "var n = ctx.emit('picked', ctx.row)",
            "ctx.var('lastCount', n)",
            "ctx.toast('emit-picked:' + (ctx.row && ctx.row.title) + '|listeners:' + n)",
          ].join('\n'),
          enabled: true,
        },
      ],
    },
    {
      /* B：在模块初始化代码里监听 A 广播的事件，并改自己的属性 */
      id: 'blk-b',
      protocolId: 'builtin.text',
      title: '文本B',
      dataMode: 'static',
      initCode: [
        "ctx.on('picked', function (row, meta) {",
        '  ctx.hits = (ctx.hits || 0)',
        "  ctx.setProp('text', 'B 收到：' + (row && row.title) + '｜来自 ' + (meta.from && meta.from.title))",
        '})',
      ].join('\n'),
      props: { text: { kind: 'literal', value: 'B 还没收到' }, size: { kind: 'literal', value: '16' } },
      style,
      visible: true,
    },
    {
      /* C：通配符 '*' —— 应该收到所有事件 */
      id: 'blk-c',
      protocolId: 'builtin.text',
      title: '文本C',
      dataMode: 'static',
      initCode: [
        "ctx.on('*', function (payload, meta) {",
        '  window.__BUS_TEST__ = window.__BUS_TEST__ || {}',
        '  window.__BUS_TEST__.seen = (window.__BUS_TEST__.seen || []).concat(meta.name)',
        '})',
      ].join('\n'),
      props: { text: { kind: 'literal', value: 'C' }, size: { kind: 'literal', value: '16' } },
      style,
      visible: true,
    },
    {
      /* D：先注册监听、再靠 retain 收到页面那次 'boot' 发射 */
      id: 'blk-d',
      protocolId: 'builtin.text',
      title: '文本D',
      dataMode: 'static',
      initCode: [
        "ctx.on('boot', function (payload) {",
        "  ctx.setProp('text', 'D 收到 boot：' + payload.at)",
        '})',
      ].join('\n'),
      props: { text: { kind: 'literal', value: 'D 没收到 boot' }, size: { kind: 'literal', value: '16' } },
      style,
      visible: true,
    },
    {
      /* E：监听器里抛错 —— 不能把后面的监听器一起带走 */
      id: 'blk-e',
      protocolId: 'builtin.text',
      title: '文本E',
      dataMode: 'static',
      initCode: [
        "ctx.on('boom', function () { throw new Error('监听器故意挂掉') })",
        "ctx.on('boom', function () { ctx.setProp('text', 'E 的第二个监听器仍然跑到了') })",
      ].join('\n'),
      props: { text: { kind: 'literal', value: 'E 初始' }, size: { kind: 'literal', value: '16' } },
      style,
      visible: true,
      events: [
        {
          id: 'evt-e',
          target: 'text.body',
          trigger: 'click',
          code: "ctx.emit('boom')",
          enabled: true,
        },
      ],
    },
  ],
}

const values = {
  'blk-a': { title: 'A', items: rows },
  'blk-b': { text: 'B 还没收到', size: '16' },
  'blk-c': { text: 'C', size: '16' },
  'blk-d': { text: 'D 没收到 boot', size: '16' },
  'blk-e': { text: 'E 初始', size: '16' },
}

const html = buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values })

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

const server = createServer((req, res) => {
  const url = req.url || '/'
  if (url === '/' || url.startsWith('/page.html')) {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(html)
    return
  }
  res.statusCode = 404
  res.end('not found')
})
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

const DEBUG_PORT = 9339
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
  server.close()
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

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/page.html` }, sessionId)
await sleep(1400)

const textOf = (blockId) =>
  evaluate(`document.querySelector('[data-lc-block="${blockId}"] [data-lc-body]').textContent.trim()`)
const toast = () => evaluate(`document.getElementById('lc-toast').textContent`)

console.log('===== 1. 页面先 emit(retain) → 模块后 on 能补收到 =====')
const dText = await textOf('blk-d')
check('retain：模块代码注册监听时补收到页面那次发射', dText.includes('D 收到 boot：page-init'), dText)

console.log('\n===== 2. 跨模块闭环：A 点击 → B 的监听里 setProp =====')
await evaluate(`document.querySelector('[data-lc-block="blk-a"] [data-lc-el="list.row"][data-lc-row="1"]').click()`)
await sleep(220)
const bText = await textOf('blk-b')
check('B 收到 A 广播的数据', bText.includes('B 收到：第二条'), bText)
check('B 的 meta.from 指向发射方模块', bText.includes('来自 列表A'), bText)

console.log('\n===== 3. 页面侧监听能收到模块事件（整页逻辑） =====')
const pageSide = await evaluate(`JSON.stringify(window.__BUS_TEST__ || {})`)
check('页面监听收到了模块广播的数据', String(pageSide).includes('第二条'), String(pageSide))
check('页面拿到的 meta.from 指向发射方', String(pageSide).includes('列表A'), String(pageSide))

console.log('\n===== 4. emit 返回值 = 实际回调的监听器数 =====')
const aToast = await toast()
/** 命中者：B（精确 picked）、C（通配 *）、页面（精确 picked）—— 三个 */
check('返回 3（B、C 通配、页面各一个）', aToast.includes('listeners:3'), aToast)
check('返回值被 ctx.var 记下来', (await evaluate(`window.__LC_MODULES__['blk-a'].lastCount`)) === 3, 'see toast')

console.log('\n===== 5. 通配符 "*" 与「注册时机」规则 =====')
const cSeen = await evaluate(`JSON.stringify((window.__BUS_TEST__ || {}).seen || [])`)
check('通配监听收到了注册之后的 picked', cSeen.includes('picked'), cSeen)
/**
 * boot 是在**页面代码**里发的，而 C 的监听挂在**模块代码**里 —— 模块代码跑得更晚，
 * 又没给 boot 配 retain，所以收不到。这条断言刻意保住这个语义：
 * 它正是文件头第 2 条约定的可执行版本，改动这里等于改行为。
 */
check('注册之前的发射（无 retain）收不到：boot 不在清单里', !cSeen.includes('boot'), cSeen)

console.log('\n===== 6. 连点 3 次 → 回调 3 次（初始化代码只注册一次） =====')
await evaluate(`(window.__BUS_TEST__ = window.__BUS_TEST__ || {}).seen = []`)
for (let i = 0; i < 3; i += 1) {
  await evaluate(`document.querySelector('[data-lc-block="blk-a"] [data-lc-el="list.row"][data-lc-row="0"]').click()`)
  await sleep(120)
}
const cCount = await evaluate(
  `((window.__BUS_TEST__ || {}).seen || []).filter(function (n) { return n === 'picked' }).length`,
)
check('点 3 次只回调 3 次（没有累积注册）', cCount === 3, String(cCount))

console.log('\n===== 7. 一个监听器抛错不影响后面的监听器 =====')
await evaluate(`document.querySelector('[data-lc-block="blk-e"] [data-lc-el="text.body"]').click()`)
await sleep(220)
const eText = await textOf('blk-e')
check('第二个监听器仍然执行', eText.includes('E 的第二个监听器仍然跑到了'), eText)

console.log('\n===== 8. window.__LC_BUS__ 诊断 =====')
const busAll = await evaluate(`JSON.stringify(window.__LC_BUS__.all())`)
check('__LC_BUS__.all() 列出监听', busAll.includes('blk-b') && busAll.includes('picked'), busAll)
const busTrace = await evaluate(`JSON.stringify(window.__LC_BUS__.trace().slice(-2).map(function (m) { return m.name }))`)
check('__LC_BUS__.trace() 记录发射', busTrace.includes('picked'), busTrace)

check('无页面异常（除刻意抛的那个监听器）', pageErrors.filter((item) => !item.includes('监听器故意挂掉')).length === 0, pageErrors.slice(0, 3).join(' ; '))

chrome.kill()
server.close()

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

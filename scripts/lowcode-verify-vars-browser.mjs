/**
 * 在真实浏览器里验证「模块级全局变量」。
 *
 * 三个场景，分别对应三条容易踩空的链路：
 *
 *  A. 静态模块 + **基座**变量（`rows`）→ 产物不该联网，事件里能直接读到；
 *  B. 动态模块 + **接口**变量（`articles`）→ 接口回来后变量跟着更新；
 *  C. 静态模块 + **接口**变量（`feed`）→ 页面里一个动态模块都没有，
 *     但因为声明了这个变量，产物也必须注入运行时并请求一次。
 *     这条最容易漏：漏了的表现是「编辑器里一切正常，产物里事件读到 undefined」。
 *
 * 还有一条隔离性断言：A 与 C 都声明了同名变量之外的独立名字，
 * 但 B/C 用的接口数据都叫得出名字，这里额外让两个模块**故意同名** `sameName`
 * 且指向不同数据源，验证互不覆盖（这正是「按模块命名空间」存在的理由）。
 *
 * 用法：node scripts/lowcode-verify-vars-browser.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createJiti } from 'jiti'

const PORT = Number(process.argv[2] || 8790)
const CHROME = [
  path.join(homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell'),
  path.join(homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-x64/chrome-headless-shell'),
].find((p) => existsSync(p))
if (!CHROME) {
  console.error('找不到 chrome-headless-shell，跳过浏览器验证')
  process.exit(2)
}

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: {
    '@shared': path.resolve('shared'),
    '@': path.resolve('src'),
  },
})
const { buildPreviewHtml } = await jiti.import('../src/components/lowcode/preview-renderer.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')

let requestCount = 0
const apiPayload = {
  code: 200,
  data: [
    { type_name: '接口第一条', status: 'A' },
    { type_name: '接口第二条', status: 'B' },
  ],
}

const style = {
  width: 'full',
  align: 'left',
  marginTop: 0,
  padding: 0,
  background: 'transparent',
  radius: 12,
  border: false,
}

const page = {
  id: 'vars-page',
  name: '变量验证页',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  style: { background: '#faf9f6', padding: 24, gap: 16, maxWidth: 0 },
  baseData: {},
  // 页面初始化把一份主数据注入基座：A 模块的变量读的就是它
  initActions: [
    {
      id: 'init-rows',
      key: 'rows',
      value: [
        { title: '基座第一条' },
        { title: '基座第二条' },
      ],
    },
  ],
  dataSources: [
    {
      id: 'src-api',
      name: '接口1',
      kind: 'http',
      method: 'GET',
      url: `http://127.0.0.1:${PORT}/apps`,
      headers: {},
      path: 'data',
      refreshInterval: 0,
    },
    { id: 'src-base', name: '基座1', kind: 'base', path: '' },
  ],
  blocks: [
    {
      /* A：静态 + 基座变量 */
      id: 'blk-a',
      protocolId: 'builtin.list',
      title: 'A 静态基座',
      dataMode: 'static',
      props: {
        title: { kind: 'literal', value: 'A' },
        items: { kind: 'binding', sourceId: 'src-base', path: 'rows', global: 'rows' },
      },
      style,
      visible: true,
      events: [
        {
          id: 'evt-a',
          target: 'list.row',
          trigger: 'click',
          // 同时验证内置 page（基座）与自定义 rows 都能直接用
          code: 'ctx.toast("A:" + rows.length + "|" + rows[0].title + "|" + page.rows.length)',
          enabled: true,
        },
      ],
    },
    {
      /* B：动态 + 接口变量 */
      id: 'blk-b',
      protocolId: 'builtin.list',
      title: 'B 动态接口',
      dataMode: 'dynamic',
      fieldMap: { title: 'type_name', tag: 'status' },
      props: {
        title: { kind: 'literal', value: 'B' },
        items: { kind: 'binding', sourceId: 'src-api', path: '', global: 'articles' },
      },
      style,
      visible: true,
      events: [
        {
          id: 'evt-b',
          target: 'list.row',
          trigger: 'click',
          code: 'ctx.toast("B:" + articles.length + "|" + articles[1].type_name)',
          enabled: true,
        },
      ],
    },
    {
      /* C：静态 + 接口变量（页面里没有动态模块，仍需联网） */
      id: 'blk-c',
      protocolId: 'builtin.list',
      title: 'C 静态接口变量',
      dataMode: 'static',
      fieldMap: { title: 'type_name' },
      props: {
        title: { kind: 'literal', value: 'C' },
        // 这里刻意用同名变量 sameName，但指向接口而不是基座，
        // 与 D 模块的同名变量互不覆盖
        items: { kind: 'binding', sourceId: 'src-api', path: '', global: 'sameName' },
      },
      style,
      visible: true,
      events: [
        {
          id: 'evt-c',
          target: 'list.row',
          trigger: 'click',
          code: 'ctx.toast("C:" + sameName.length)',
          enabled: true,
        },
      ],
    },
    {
      /* D：同名变量但指向基座 —— 用来证明命名空间隔离 */
      id: 'blk-d',
      protocolId: 'builtin.list',
      title: 'D 同名变量',
      dataMode: 'static',
      props: {
        title: { kind: 'literal', value: 'D' },
        items: { kind: 'binding', sourceId: 'src-base', path: 'rows', global: 'sameName' },
      },
      style,
      visible: true,
      events: [
        {
          id: 'evt-d',
          target: 'list.row',
          trigger: 'click',
          code: 'ctx.toast("D:" + sameName.length + "|" + sameName[0].title)',
          enabled: true,
        },
      ],
    },
  ],
}

/** 配置阶段算好的值（B 动态模块只留空骨架） */
const values = {
  'blk-a': { title: 'A', items: [{ title: '基座第一条' }, { title: '基座第二条' }] },
  'blk-b': { title: 'B', items: '' },
  'blk-c': { title: 'C', items: [{ title: '接口第一条' }, { title: '接口第二条' }] },
  'blk-d': { title: 'D', items: [{ title: '基座第一条' }, { title: '基座第二条' }] },
}

const html = buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values })

/**
 * 第二个页面：**全静态 + 只有基座变量**。
 *
 * 用来验证「不该联网就不要联网」：没有任何动态模块、变量也不指向接口，
 * 产物里不该出现 `<script>`，但事件里的变量仍然必须是可用的
 * （否则「不联网」这个优化会把基座变量一起弄哑）。
 */
const offlinePage = {
  id: 'offline-page',
  name: '离线验证页',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  style: { background: '#fff', padding: 16, gap: 12, maxWidth: 0 },
  baseData: { owner: '运营后台' },
  initActions: [
    { id: 'init-1', key: 'apps', value: [{ title: '离线第一条' }, { title: '离线第二条' }] },
  ],
  dataSources: [{ id: 'src-base', name: '基座1', kind: 'base', path: '' }],
  blocks: [
    {
      id: 'off-1',
      protocolId: 'builtin.list',
      title: '离线列表',
      dataMode: 'static',
      props: {
        title: { kind: 'binding', sourceId: '', path: 'owner', global: 'owner' },
        items: { kind: 'binding', sourceId: 'src-base', path: 'apps', global: 'apps' },
      },
      style,
      visible: true,
      events: [
        {
          id: 'off-evt',
          target: 'list.row',
          trigger: 'click',
          code: 'ctx.toast("OFF:" + apps.length + "|" + owner)',
          enabled: true,
        },
      ],
    },
  ],
}
const offlineHtml = buildPreviewHtml({
  page: offlinePage,
  protocols: BUILTIN_PROTOCOLS,
  values: {
    'off-1': { title: '运营后台', items: [{ title: '离线第一条' }, { title: '离线第二条' }] },
  },
})

const server = createServer((req, res) => {
  const url = req.url || '/'
  if (url.startsWith('/apps')) {
    requestCount += 1
    res.setHeader('content-type', 'application/json')
    res.setHeader('access-control-allow-origin', '*')
    res.end(JSON.stringify(apiPayload))
    return
  }
  if (url.startsWith('/stats')) {
    res.setHeader('content-type', 'application/json')
    res.setHeader('access-control-allow-origin', '*')
    res.end(JSON.stringify({ requestCount }))
    return
  }
  if (url.startsWith('/offline.html')) {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(offlineHtml)
    return
  }
  if (url.startsWith('/page.html') || url === '/') {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(html)
    return
  }
  res.statusCode = 404
  res.end('not found')
})
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/* ------------------------------------------------------------ 浏览器启动 */

const DEBUG_PORT = 9334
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
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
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
await send('Log.enable', {}, sessionId)

const errors = []
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push(msg.params.exceptionDetails?.exception?.description || 'exception')
  }
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
    errors.push(msg.params.entry.text)
  }
})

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
await sleep(1800)

const toast = () => evaluate(`document.getElementById('lc-toast').textContent`)
async function click(blockId, row = 0) {
  await evaluate(`
    document.querySelector('[data-lc-block="${blockId}"] [data-lc-el="list.row"][data-lc-row="${row}"]').click()
  `)
  await sleep(180)
  return toast()
}

console.log('===== A：静态模块 + 基座变量 =====')
const aToast = await click('blk-a')
check('事件里能直接用裸变量 rows', aToast.includes('A:2|基座第一条'), aToast)
check('内置 page（基座）同时可用', aToast.endsWith('|2'), aToast)

console.log('\n===== B：动态模块 + 接口变量 =====')
const bToast = await click('blk-b')
check('接口回来后变量可用', bToast.includes('B:2|接口第二条'), bToast)

console.log('\n===== C：静态模块 + 接口变量（页面无动态模块也必须联网） =====')
const cToast = await click('blk-c')
check('静态模块的接口变量仍有值', cToast.includes('C:2'), cToast)

const stats = await evaluate(`fetch('http://127.0.0.1:${PORT}/stats').then(r => r.json())`)
check('浏览器里确实发了接口请求', stats.requestCount >= 1, `requestCount=${stats.requestCount}`)

console.log('\n===== 命名空间隔离（C 与 D 同名 sameName） =====')
const dToast = await click('blk-d')
check('D 读到的是基座数据，未被 C 覆盖', dToast.includes('D:2|基座第一条'), dToast)
const ns = await evaluate(`Object.keys(window.__LC_MODULES__ || {}).sort()`)
check('按模块分别挂命名空间', JSON.stringify(ns) === JSON.stringify(['blk-a', 'blk-b', 'blk-c', 'blk-d']), JSON.stringify(ns))
const cVar = await evaluate(`window.__LC_MODULES__['blk-c'].sameName.length`)
const dVar = await evaluate(`window.__LC_MODULES__['blk-d'].sameName.length`)
check('两个模块的同名变量各自独立', cVar === 2 && dVar === 2, `c=${cVar} d=${dVar}`)
const cFirst = await evaluate(`window.__LC_MODULES__['blk-c'].sameName[0].title`)
check('C 的 sameName 指向接口数据', cFirst === '接口第一条', cFirst)

console.log('\n===== 基座内置变量 page =====')
/* 已在上面的 A 场景覆盖（page.rows.length），这里不再重复断言 */

console.log('\n===== 离线页：全静态 + 只有基座变量 =====')
/*
 * 注意：这个页面有事件，所以产物**仍然带** <script>（事件要执行）。
 * 「不联网」的正确断言不是「没有 script」，而是「没有发出接口请求」——
 * 事件运行时是必需的，数据请求才是可省的。
 */
const beforeOffline = await evaluate(`fetch('http://127.0.0.1:${PORT}/stats').then(r => r.json())`)
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/offline.html` }, sessionId)
await sleep(900)
const offToast = await click('off-1')
check('离线页事件里变量仍可用', offToast.includes('OFF:2|运营后台'), offToast)
const afterOffline = await evaluate(`fetch('http://127.0.0.1:${PORT}/stats').then(r => r.json())`)
check(
  '离线页没有多发接口请求',
  afterOffline.requestCount === beforeOffline.requestCount,
  `${beforeOffline.requestCount} → ${afterOffline.requestCount}`,
)

check('无页面异常', errors.length === 0, errors.slice(0, 3).join(' ; '))

socket.close()
chrome.kill()
server.close()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

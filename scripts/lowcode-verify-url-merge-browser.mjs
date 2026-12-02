/**
 * 在真实浏览器里验证：产物运行时发出的请求里，地址参数被**替换**而不是追加。
 *
 * 为什么必须单独跑一次浏览器：
 * 产物里的 `buildRequest` 是一段字符串常量（`RUNTIME_SCRIPT`），
 * 与编辑器共用不了 `shared/lowcode/request.ts`。它的参数合并是自己实现的一份，
 * 只有真在浏览器里发一次请求，才能证明两边算出同一个地址。
 *
 * 记录的是**服务端实际收到的原始 URL**（req.url），而不是页面里的中间变量 ——
 * 前者才是接口看到的东西。
 *
 * 用法：node scripts/lowcode-verify-url-merge-browser.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createJiti } from 'jiti'

const PORT = Number(process.argv[2] || 8794)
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

/** 服务端收到的原始请求地址（按顺序） */
const received = []
/** 假接口：把收到的参数原样回显，便于断言「接口看到了什么」 */
const echoApi = (url) => {
  const qAt = url.indexOf('?')
  const params = {}
  if (qAt >= 0) {
    for (const chunk of url.slice(qAt + 1).split('&')) {
      const eq = chunk.indexOf('=')
      const key = decodeURIComponent(eq >= 0 ? chunk.slice(0, eq) : chunk)
      const value = decodeURIComponent(eq >= 0 ? chunk.slice(eq + 1) : '')
      // 同名参数出现两次时用数组记下来，这样「追加」这种错误能被直接断言到
      params[key] = key in params ? [].concat(params[key], value) : value
    }
  }
  return { code: 200, data: [{ article_name: `page=${JSON.stringify(params.page)}`, echo: params }] }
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

/** 工单场景：地址里写死 page=1，模块覆盖成 page=2 */
const page = {
  id: 'p-url-browser',
  name: 'URL 覆盖验证页',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  style: { background: '#fff', padding: 16, gap: 12, maxWidth: 0 },
  baseData: {},
  initActions: [],
  dataSources: [
    {
      id: 'src-article',
      name: '接口3',
      kind: 'http',
      method: 'GET',
      url: `http://127.0.0.1:${PORT}/articles?article_type=1&limit=20&page=1&test=1`,
      headers: {},
      path: '',
      refreshInterval: 0,
    },
  ],
  blocks: [
    {
      id: 'blk-heading',
      protocolId: 'builtin.heading',
      title: '标题',
      dataMode: 'dynamic',
      props: {
        text: {
          kind: 'binding',
          sourceId: 'src-article',
          path: 'data[0].article_name',
          request: { query: [{ key: 'page', value: '2' }] },
        },
        sub: { kind: 'literal', value: '覆盖参数验证' },
      },
      style,
      visible: true,
    },
  ],
}

const html = buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values: { 'blk-heading': { text: '', sub: '覆盖参数验证' } } })

const server = createServer((req, res) => {
  const url = req.url || '/'
  if (url.startsWith('/articles')) {
    received.push(url)
    res.setHeader('content-type', 'application/json')
    res.setHeader('access-control-allow-origin', '*')
    res.end(JSON.stringify(echoApi(url)))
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

const DEBUG_PORT = 9336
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

const errors = []
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push(msg.params.exceptionDetails?.exception?.description || 'exception')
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

console.log('===== 产物运行时实际发出的请求 =====')
check('发出了 1 个请求', received.length === 1, `实际 ${received.length} 个`)
const raw = received[0] ?? ''
console.log(`      ${raw}`)

const pageValues = (url) => [...url.matchAll(/(?:^|[?&])page=([^&]*)/g)].map((m) => decodeURIComponent(m[1]))
check('page 只出现一次', pageValues(raw).length === 1, `出现 ${pageValues(raw).length} 次`)
check('page 的值是覆盖后的 2', pageValues(raw)[0] === '2', `值 = ${pageValues(raw)[0]}`)
check('地址里没有残留 page=1', !raw.includes('page=1'))
check('page 出现在原位置（不在末尾追加）', raw.indexOf('page=2') < raw.indexOf('test=1'))
check(
  '其它参数仍在',
  raw.includes('article_type=1') && raw.includes('limit=20') && raw.includes('test=1'),
)

console.log('\n===== 渲染结果反映的是覆盖后的数据 =====')
const headingText = await evaluate(
  `document.querySelector('[data-lc-block="blk-heading"] .lc-heading-main').textContent.trim()`,
)
check('渲染文本是用 page=2 请求回来的', headingText.includes('"2"'), headingText)

console.log('\n===== 无页面异常 =====')
check('没有 JS 异常', errors.length === 0, errors.slice(0, 2).join(' | '))

chrome.kill()
server.close()

const passed = results.filter((item) => item.ok).length
console.log(`\n${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)

/**
 * 验证「动态模块在接口回来之前是空的」。
 *
 * 之前的实现会把配置阶段的快照烘进产物：接口还没返回，页面上已经有内容了，
 * 看起来像「没请求到数据却已经有数据」。这里用一个**故意延迟 1.2s** 的假接口，
 * 分两个时刻采样标题文本：
 *   - 接口还没回来（约 500ms）：必须是空的；
 *   - 接口回来之后（约 2200ms）：必须是接口返回的 article_name。
 *
 * 同时验证请求失败时也不会回落成「标题」这类设计期占位文案。
 *
 * 用法：node scripts/lowcode-verify-pending.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createJiti } from 'jiti'

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('找不到 chrome-headless-shell，跳过浏览器验证')
  process.exit(2)
}

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: { '@shared': path.resolve('shared'), '@': path.resolve('src') },
})
const { buildPreviewHtml } = await jiti.import('../src/components/lowcode/preview-renderer.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')

const PORT = 8791
const TITLE = 'cursor和vscode插件市场不互通。如何将vscode插件copy到cursor里面用'

const style = {
  width: 'full',
  align: 'left',
  marginTop: 0,
  padding: 10,
  background: '#d8baba',
  radius: 12,
  border: false,
}

function makePage(suffix, pathExpr) {
  return {
    id: `pending-${suffix}`,
    name: `pending-${suffix}`,
    createdAt: '',
    updatedAt: '',
    style: { background: '#faf9f6', padding: 24, gap: 16, maxWidth: 0 },
    baseData: {},
    initActions: [],
    dataSources: [
      {
        id: 'src-article',
        name: '接口3',
        kind: 'http',
        method: 'GET',
        url: `http://127.0.0.1:${PORT}/article`,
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
          text: { kind: 'binding', sourceId: 'src-article', path: pathExpr },
          sub: { kind: 'literal', value: '用一句话说明这个页面' },
          level: { kind: 'literal', value: '1' },
        },
        style,
        visible: true,
      },
    ],
  }
}

/* 配置阶段算好的快照：故意写一个「旧值」，产物里不该出现它 */
const stale = '配置阶段的旧快照'
const values = { 'blk-heading': { text: stale, sub: '用一句话说明这个页面', level: '1' } }

const html = buildPreviewHtml({
  page: makePage('ok', 'data[0].article_name'),
  protocols: BUILTIN_PROTOCOLS,
  values,
})

const failHtml = buildPreviewHtml({
  page: {
    ...makePage('fail', 'data[0].article_name'),
    dataSources: [
      {
        id: 'src-article',
        name: '坏接口',
        kind: 'http',
        method: 'GET',
        url: `http://127.0.0.1:${PORT}/boom`,
        headers: {},
        path: '',
        refreshInterval: 0,
      },
    ],
  },
  protocols: BUILTIN_PROTOCOLS,
  values,
})

const server = createServer((req, res) => {
  const url = req.url || ''
  if (url.startsWith('/boom')) {
    res.statusCode = 500
    res.setHeader('content-type', 'application/json')
    res.setHeader('access-control-allow-origin', '*')
    res.end(JSON.stringify({ code: 500, status: 'fail', msg: 'token 已过期' }))
    return
  }
  if (url.startsWith('/article')) {
    // 延迟 1.2s：给「接口还没回来」留出采样窗口
    setTimeout(() => {
      res.setHeader('content-type', 'application/json')
      res.setHeader('access-control-allow-origin', '*')
      res.end(JSON.stringify({ data: [{ article_id: 478, article_name: TITLE }] }))
    }, 1200)
    return
  }
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(url.startsWith('/fail') ? failHtml : html)
})
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

const DEBUG_PORT = 9339
const chrome = spawn(
  CHROME,
  ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-sandbox', '--disable-gpu', 'about:blank'],
  { stdio: ['ignore', 'pipe', 'pipe'] },
)

let wsUrl = null
for (let i = 0; i < 60; i += 1) {
  await sleep(200)
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)
    if (res.ok) { wsUrl = (await res.json()).webSocketDebuggerUrl; break }
  } catch { /* 还没起来 */ }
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

async function withPage(url, run) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'eval failed')
    return result.result.value
  }
  await send('Page.navigate', { url }, sessionId)
  try {
    return await run(evaluate)
  } finally {
    await send('Target.closeTarget', { targetId })
  }
}

const HEAD_TEXT = `document.querySelector('[data-lc-el="heading.main"]').textContent`

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/* 产物 HTML 本身就不该带旧快照 */
check('产物 HTML 不含配置阶段旧值', !html.includes(stale))
check('产物 HTML 首屏标题为空', /data-lc-el="heading\.main"><\/h1>/.test(html), 
  html.match(/data-lc-el="heading\.main">([^<]*)</)?.[1] ?? '(匹配失败)')

/* 动态加载成功：先空、后有值 */
await withPage(`http://127.0.0.1:${PORT}/page.html`, async (evaluate) => {
  await sleep(500)
  const pendingText = await evaluate(HEAD_TEXT)
  check('接口回来之前标题为空', pendingText === '', JSON.stringify(pendingText))
  await sleep(1800)
  const finalText = await evaluate(HEAD_TEXT)
  check('接口回来之后标题是 article_name', finalText === TITLE, finalText)
})

/* 动态加载失败：仍然是空的，不该回落成「标题」 */
await withPage(`http://127.0.0.1:${PORT}/fail.html`, async (evaluate) => {
  await sleep(1600)
  const failText = await evaluate(HEAD_TEXT)
  check('请求失败时标题为空（不回落成占位文案）', failText === '', JSON.stringify(failText))
})

socket.close()
chrome.kill()
server.close()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

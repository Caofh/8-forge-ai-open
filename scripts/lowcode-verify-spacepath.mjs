/**
 * 复现「标题绑动态接口 data[0]. article_name（段名带前导空格）：
 * 一开始对，接口请求完又变回「标题」」这个问题。
 *
 * 用一个本地假接口扮演 getArticleList，页面里放一个 dynamic 的 heading，
 * 路径刻意写成 `data[0]. article_name`（与用户截图里一致，点后面有空格），
 * 然后在真实 chrome-headless-shell 里打开产物，检查重绘后的 h1 文本。
 *
 * 用法：node scripts/lowcode-verify-spacepath.mjs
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

const PORT = 8789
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

const page = {
  id: 'space-path-page',
  name: 'spacepath',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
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
    },
  ],
  blocks: [
    {
      id: 'blk-heading',
      protocolId: 'builtin.heading',
      title: '标题',
      dataMode: 'dynamic',
      props: {
        // 与截图完全一致：点号后面有一个空格
        text: { kind: 'binding', sourceId: 'src-article', path: 'data[0]. article_name' },
        sub: { kind: 'literal', value: '用一句话说明这个页面' },
        level: { kind: 'literal', value: '1' },
      },
      style,
      visible: true,
    },
  ],
}

/** 配置阶段的快照（编辑器侧用 getByPath，会 trim，所以这里是有值的） */
const values = { 'blk-heading': { text: TITLE, sub: '用一句话说明这个页面', level: '1' } }

const html = buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values })

const server = createServer((req, res) => {
  if ((req.url || '').startsWith('/article')) {
    res.setHeader('content-type', 'application/json')
    res.setHeader('access-control-allow-origin', '*')
    res.end(JSON.stringify({ data: [{ article_id: 478, article_name: TITLE }] }))
    return
  }
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(html)
})
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

const DEBUG_PORT = 9337
const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${DEBUG_PORT}`,
  '--no-sandbox',
  '--disable-gpu',
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] })

let wsUrl = null
for (let i = 0; i < 60; i += 1) {
  await sleep(200)
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)
    if (res.ok) { wsUrl = (await res.json()).webSocketDebuggerUrl; break }
  } catch { /* 还没起来 */ }
}
if (!wsUrl) { console.error('chrome 未就绪'); chrome.kill(); server.close(); process.exit(2) }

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

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'eval failed')
  return result.result.value
}

const before = html.match(/data-lc-el="heading\.main">([^<]*)</)?.[1] ?? ''
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/page.html` }, sessionId)
await sleep(1800)
const after = await evaluate(`document.querySelector('[data-lc-el="heading.main"]').textContent`)

console.log(`首屏快照（静态烘进 DOM）: ${before}`)
console.log(`接口回来后重绘结果        : ${after}`)
const ok = after === TITLE
console.log(`${ok ? 'PASS' : 'FAIL'}  动态重绘后标题仍为接口返回的 article_name（路径段名带空格也能取到）`)

socket.close()
chrome.kill()
server.close()
process.exit(ok ? 0 : 1)

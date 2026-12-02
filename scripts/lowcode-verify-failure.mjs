/**
 * 验证「动态数据失败时产物里能看到原因」。
 *
 * 单独测这一条，因为它是用户最容易踩、又最容易被「暂无数据」掩盖的路径：
 * 接口 401 / 跨域 / 字段路径不对，在产物里都长得一样。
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

const PORT = 8899
let hits = 0

const server = createServer((req, res) => {
  if ((req.url || '').startsWith('/boom')) {
    hits += 1
    res.statusCode = 500
    res.setHeader('content-type', 'application/json')
    res.setHeader('access-control-allow-origin', '*')
    res.end(JSON.stringify({ code: 500, status: 'fail', msg: 'token 已过期' }))
    return
  }
  res.statusCode = 404
  res.end('nope')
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
const page = {
  id: 'p-fail',
  name: '失败页',
  createdAt: '',
  updatedAt: '',
  style: { background: '#fff', padding: 20, gap: 12 },
  baseData: {},
  initActions: [],
  dataSources: [
    {
      id: 'broken',
      name: '坏接口',
      kind: 'http',
      method: 'GET',
      url: `http://127.0.0.1:${PORT}/boom`,
      headers: {},
      path: '',
      refreshInterval: 0,
    },
  ],
  blocks: [
    {
      id: 'b1',
      protocolId: 'builtin.list',
      title: '动态列表',
      dataMode: 'dynamic',
      props: {
        title: { kind: 'literal', value: '动态列表' },
        items: { kind: 'binding', sourceId: 'broken', path: '' },
      },
      style,
      visible: true,
    },
  ],
}
const html = buildPreviewHtml({
  page,
  protocols: BUILTIN_PROTOCOLS,
  values: { b1: { title: '动态列表', items: [] } },
})
const file = '/tmp/lc-fail.html'
writeFileSync(file, html, 'utf8')

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('无 chrome，跳过')
  server.close()
  process.exit(2)
}

const chrome = spawn(
  CHROME,
  ['--headless=new', '--remote-debugging-port=9555', '--no-sandbox', '--disable-gpu', 'about:blank'],
  { stdio: 'ignore' },
)

let wsUrl = null
for (let i = 0; i < 60; i += 1) {
  await sleep(200)
  try {
    const res = await fetch('http://127.0.0.1:9555/json/version')
    if (res.ok) {
      wsUrl = (await res.json()).webSocketDebuggerUrl
      break
    }
  } catch {
    /* ignore */
  }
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

const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Page.enable', {}, sessionId)
await send('Runtime.enable', {}, sessionId)
await send('Page.navigate', { url: `file://${file}` }, sessionId)
await sleep(2000)

const toastText = await send(
  'Runtime.evaluate',
  { expression: `document.getElementById('lc-toast').textContent`, returnByValue: true },
  sessionId,
).then((r) => r.result.value)
const rows = await send(
  'Runtime.evaluate',
  {
    expression: `document.querySelectorAll('[data-lc-el="list.row"]').length`,
    returnByValue: true,
  },
  sessionId,
).then((r) => r.result.value)

const ok = hits >= 1 && toastText.includes('数据加载失败') && toastText.includes('500')
console.log(`接口被请求: ${hits >= 1}`)
console.log(`toast 文案: ${toastText}`)
console.log(`列表行数: ${rows}`)
console.log(ok ? 'PASS  失败原因在产物里可见' : 'FAIL  失败原因被吞掉了')

socket.close()
chrome.kill()
server.close()
process.exit(ok ? 0 : 1)

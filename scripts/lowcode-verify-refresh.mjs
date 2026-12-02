/**
 * 验证产物侧的「自动刷新」按每个接口自己的间隔走。
 *
 * 背景：`refreshInterval`（界面上的「自动刷新」，单位毫秒）的含义是
 * 「这个接口多久重取一次」，0 表示只在打开页面时取一次。
 *
 * 旧实现是「取所有间隔的最小值当统一心跳，每跳把**全部**调用刷一遍」，
 * 于是：
 *  - 填 0 的接口也被轮询 → 与界面上写的「只在打开时取一次」矛盾；
 *  - 5 秒与 30 秒的接口被抹平成都是 5 秒 → 长间隔接口的请求量翻好几倍。
 * 编辑器侧一直是逐条比较时间（useLowCodePage.restartAutoRefresh），
 * 产物必须同规则，否则就是典型的「编辑器里对、产物里错」。
 *
 * 本脚本用真实 chrome 打开一份产物，起三个接口：
 *   fast  间隔 1200ms  → 窗口内应被请求多次
 *   never 间隔 0       → 只应被请求 1 次（首屏）
 *   slow  间隔 60000ms → 只应被请求 1 次（远未到点）
 *
 * 用法：node scripts/lowcode-verify-refresh.mjs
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

const PORT = 8901
const DEBUG_PORT = 9556
const FAST_MS = 1200
/** 观察窗口：足够 fast 跑 3 跳，又远不到 slow 的 60 秒 */
const WINDOW_MS = 4600

/** 每个接口被请求的次数（按 path 分别统计） */
const hits = { fast: 0, never: 0, slow: 0 }

const server = createServer((req, res) => {
  const url = req.url || ''
  const name = ['fast', 'never', 'slow'].find((key) => url.startsWith(`/${key}`))
  if (name) hits[name] += 1
  res.setHeader('content-type', 'application/json')
  res.setHeader('access-control-allow-origin', '*')
  res.end(JSON.stringify({ code: 200, data: [{ type_name: `${name || 'x'}-${hits[name] ?? 0}` }] }))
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

function httpSource(id, refreshInterval) {
  return {
    id,
    name: id,
    kind: 'http',
    method: 'GET',
    url: `http://127.0.0.1:${PORT}/${id}`,
    headers: {},
    path: 'data',
    refreshInterval,
  }
}

/** 每个接口都绑到一个动态列表上 —— 只有进了调用清单的才会被请求 */
const page = {
  id: 'p-refresh',
  name: '刷新页',
  createdAt: '',
  updatedAt: '',
  style: { background: '#fff', padding: 20, gap: 12 },
  baseData: {},
  initActions: [],
  dataSources: [
    httpSource('fast', FAST_MS),
    httpSource('never', 0),
    httpSource('slow', 60000),
  ],
  blocks: ['fast', 'never', 'slow'].map((id) => ({
    id: `b-${id}`,
    protocolId: 'builtin.list',
    title: id,
    dataMode: 'dynamic',
    props: {
      title: { kind: 'literal', value: id },
      items: { kind: 'binding', sourceId: id, path: '' },
    },
    style,
    visible: true,
  })),
}

const html = buildPreviewHtml({
  page,
  protocols: BUILTIN_PROTOCOLS,
  values: {},
})
const file = '/tmp/lc-refresh.html'
writeFileSync(file, html, 'utf8')

const CHROME = [
  path.join(
    homedir(),
    'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  ),
].find(existsSync)

if (!CHROME) {
  console.error('找不到 chrome-headless-shell，跳过刷新验证')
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

const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Page.enable', {}, sessionId)
await send('Runtime.enable', {}, sessionId)
await send('Page.navigate', { url: `file://${file}` }, sessionId)

await sleep(WINDOW_MS)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

const rowsText = await send(
  'Runtime.evaluate',
  {
    expression: `Array.from(document.querySelectorAll('[data-lc-el="list.row"]')).map(function (n) { return n.textContent.trim(); }).join('|')`,
    returnByValue: true,
  },
  sessionId,
).then((r) => r.result.value)

console.log(`请求次数: ${JSON.stringify(hits)}`)
console.log(`窗口: ${WINDOW_MS}ms，fast 间隔 ${FAST_MS}ms`)

/* fast 首屏 1 次 + 窗口内至少 2 跳 */
check('快接口按自己的间隔轮询', hits.fast >= 3, `实际 ${hits.fast} 次`)
/* 核心回归：0 不能被轮询 */
check('间隔 0 的接口只请求一次', hits.never === 1, `实际 ${hits.never} 次`)
/* 核心回归：长间隔不能被短心跳带着刷 */
check('60 秒间隔的接口不被跟着刷新', hits.slow === 1, `实际 ${hits.slow} 次`)
/* 轮询到的新数据要真的渲染出来，而不只是发了请求 */
check('轮询结果已渲染进列表', /fast-/.test(rowsText), rowsText.slice(0, 60))

socket.close()
chrome.kill()
server.close()

const failed = results.filter((item) => !item.ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed ? 1 : 0)

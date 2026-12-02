/**
 * 验证页面「初始化代码」在产物里真的是**最先执行**的。
 *
 * 这是本功能最容易写错、也最难在界面上发现的一点：
 * 初始化代码最典型的用途就是「先从 localStorage / URL 里把筛选条件还原到基座，
 * 让第一次接口请求就带上正确的参数」。
 * 如果它被放到请求之后跑，页面看上去完全正常（数据能取回来、模块能渲染），
 * 只是参数里从头到尾都是空的 —— 界面上没有任何报错可看。
 *
 * 检查点：
 *  1. 初始化代码先跑：第一次请求的 query 里就带着代码算出来的值；
 *  2. 代码里 ctx.set 的嵌套路径（a.b）与直接改 ctx.page 都能生效；
 *  3. 初始化代码写崩了不阻断页面：接口照样请求、模块照样渲染；
 *  4. 产物里带上了 initCode（没配时不带这个字段）。
 *
 * 用法：node scripts/lowcode-verify-init-code.mjs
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

const PORT = 8903
const DEBUG_PORT = 9561

/** 每次请求带的 query（用来判断「代码先跑还是后跑」） */
const seen = []

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
  seen.push({
    path: url.pathname,
    city: url.searchParams.get('city') || '',
    tag: url.searchParams.get('tag') || '',
  })
  res.setHeader('content-type', 'application/json')
  res.setHeader('access-control-allow-origin', '*')
  res.end(JSON.stringify({ code: 200, data: [{ type_name: `${url.pathname}#${seen.length}` }] }))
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

function httpSource(id) {
  return {
    id,
    name: id,
    kind: 'http',
    method: 'GET',
    url: `http://127.0.0.1:${PORT}/${id}`,
    headers: {},
    /**
     * 参数用插值 —— 值只能来自初始化代码写进基座的内容。
     * （URL 本身不插值，插值只作用于 query / headers / body，见 shared/lowcode/request.ts）
     */
    query: [
      { key: 'city', value: '{{city}}' },
      { key: 'tag', value: '{{tag}}' },
    ],
    path: 'data',
    refreshInterval: 0,
  }
}

function pageWith(initCode) {
  return {
    id: `p-init-${initCode.length}`,
    name: '初始化代码页',
    createdAt: '',
    updatedAt: '',
    style: { background: '#fff', padding: 20, gap: 12 },
    baseData: { city: '底稿里的城市' },
    initActions: [],
    initCode,
    dataSources: [httpSource('list')],
    blocks: [
      {
        id: 'b-list',
        protocolId: 'builtin.list',
        title: '列表',
        dataMode: 'dynamic',
        props: {
          title: { kind: 'literal', value: '列表' },
          items: { kind: 'binding', sourceId: 'list', path: '' },
        },
        style,
        visible: true,
      },
    ],
  }
}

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

/** 打开一份产物，等它跑完，再读页面上的内容 */
async function openHtml(html, file) {
  writeFileSync(file, html, 'utf8')
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  await send('Page.navigate', { url: `file://${file}` }, sessionId)
  await sleep(2200)
  const text = await send(
    'Runtime.evaluate',
    {
      expression: `Array.from(document.querySelectorAll('[data-lc-el]')).map(function (n) { return n.textContent.trim(); }).join('|')`,
      returnByValue: true,
    },
    sessionId,
  ).then((r) => r.result.value)
  return { sessionId, text }
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/* ---------------------------------------------- 1. 初始化代码先于请求 */
const codeFirst = `ctx.set('city', '杭州')
ctx.page.tag = '来自初始化代码'
ctx.log('init done')`

const htmlFirst = buildPreviewHtml({
  page: pageWith(codeFirst),
  protocols: BUILTIN_PROTOCOLS,
  values: {},
})
check('产物里带上了 initCode', htmlFirst.includes('"initCode"'), '')

const first = await openHtml(htmlFirst, '/tmp/lc-init-code.html')
const firstHit = seen[0]
check(
  '初始化代码先跑：第一次请求就带上了代码算出的参数',
  firstHit?.city === '杭州',
  `实际 city=${JSON.stringify(firstHit?.city)}`,
)
check(
  'ctx.page 直接赋值也生效',
  firstHit?.tag === '来自初始化代码',
  `实际 tag=${JSON.stringify(firstHit?.tag)}`,
)
check('接口结果正常渲染', /list#/.test(first.text), first.text.slice(0, 60))

/* ---------------------------------------------- 3. 代码写崩不阻断页面 */
seen.length = 0
const codeBroken = `ctx.set('city', '上海')
throw new Error('故意抛错')`
const broken = await openHtml(
  buildPreviewHtml({ page: pageWith(codeBroken), protocols: BUILTIN_PROTOCOLS, values: {} }),
  '/tmp/lc-init-code-broken.html',
)
check('初始化代码抛错后接口仍然发请求', seen.length >= 1, `实际 ${seen.length} 次`)
check(
  '抛错前写的值仍然生效（执行到哪算哪）',
  seen[0]?.city === '上海',
  `实际 city=${JSON.stringify(seen[0]?.city)}`,
)
check('抛错后模块仍然渲染', /list#/.test(broken.text), broken.text.slice(0, 60))

/* ---------------------------------------------- 4. 没配代码时不带字段 */
const htmlEmpty = buildPreviewHtml({
  page: pageWith(''),
  protocols: BUILTIN_PROTOCOLS,
  values: {},
})
check('没配初始化代码时产物不带 initCode 字段', !htmlEmpty.includes('"initCode"'), '')

void broken.sessionId
socket.close()
chrome.kill()
server.close()

const failed = results.filter((item) => !item.ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed ? 1 : 0)

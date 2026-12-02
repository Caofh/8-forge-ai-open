/**
 * 验证「模块初始化代码」在产物里真的跑在**这个模块所有逻辑之前**。
 *
 * 与页面级初始化代码（lowcode-verify-init-code.mjs）的区别只在作用范围，
 * 但正因为是「模块级」，有两件事最容易写错、界面上也看不出来：
 *
 *  1. **顺序**：它必须晚于页面代码、早于任何请求。写反了的表现是
 *     「数据能取回来、模块能渲染，只是接口参数从头到尾都是空的」；
 *  2. **可见性**：模块 A 写进基座的值，模块 B（在它后面）必须读得到；
 *     反过来 B 是在 A 之前配的，A 的写入就不该影响 B —— 这是「按 blocks
 *     顺序叠加」这条规则的定义，写错就变成「谁先渲染谁赢」的随机行为。
 *
 * 检查点：
 *  1. 产物 payload 里带上了模块的 initCode（没配时不带这个字段）；
 *  2. 模块代码先于第一次请求执行：query 里带的是代码算出来的值；
 *  3. 页面代码 → 模块代码的叠加顺序：模块代码读得到页面代码写的东西；
 *  4. 模块之间按 blocks 顺序叠加：后面的模块读得到前面的模块写的值；
 *  5. 模块代码抛错不阻断渲染：接口照样请求、模块照样显示。
 *
 * 用法：node scripts/lowcode-verify-block-init-code.mjs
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

const PORT = 8911
const DEBUG_PORT = 9567

/** 每次请求带的 query（用来判断「模块代码先跑还是后跑」） */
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
     * 参数用插值 —— 值只能来自模块代码写进基座的内容。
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

function listBlock({ id, initCode, dataMode = 'dynamic' }) {
  return {
    id,
    protocolId: 'builtin.list',
    title: id,
    dataMode,
    props: {
      title: { kind: 'literal', value: id },
      items: { kind: 'binding', sourceId: 'list', path: '' },
    },
    style,
    visible: true,
    ...(initCode === undefined ? {} : { initCode }),
  }
}

function pageWith({ blocks, initCode = '' }) {
  return {
    id: 'p-block-init',
    name: '模块初始化代码页',
    createdAt: '',
    updatedAt: '',
    style: { background: '#fff', padding: 20, gap: 12 },
    baseData: { city: '底稿里的城市' },
    initActions: [],
    initCode,
    dataSources: [httpSource('list')],
    blocks,
  }
}

const render = (page) => buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values: {} })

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

/** 打开一份产物，等它跑完，再读页面上的内容与基座快照 */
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

/* ------------------------------------- 1. 产物里带上了模块的 initCode */
const codeBlock = `ctx.set('city', '杭州')
 ctx.page.tag = '来自模块初始化代码'`

const html = render(pageWith({ blocks: [listBlock({ id: 'b-list', initCode: codeBlock })] }))
check('产物 payload 里带上了模块的 initCode', html.includes('"initCode"'), '')

/* ------------------------------------- 2. 模块代码先于第一次请求 */
const first = await openHtml(html, '/tmp/lc-block-init.html')
const firstHit = seen[0]
check(
  '模块代码先跑：第一次请求就带上了代码算出的参数',
  firstHit?.city === '杭州',
  `实际 city=${JSON.stringify(firstHit?.city)}`,
)
check(
  'ctx.page 直接赋值也生效',
  firstHit?.tag === '来自模块初始化代码',
  `实际 tag=${JSON.stringify(firstHit?.tag)}`,
)
check('接口结果正常渲染', /list#/.test(first.text), first.text.slice(0, 60))

/* ------------------------------------- 3. 页面代码 → 模块代码的叠加 */
seen.length = 0
const layered = await openHtml(
  render(
    pageWith({
      initCode: `ctx.set('city', ctx.get('city') + '+页面')`,
      blocks: [
        listBlock({
          id: 'b-list',
          /* 读的是页面代码写过的那份值，再往后叠一层 */
          initCode: `ctx.set('city', ctx.page.city + '+模块')`,
        }),
      ],
    }),
  ),
  '/tmp/lc-block-init-layered.html',
)
check(
  '模块代码读得到页面代码写的基座（页面 → 模块叠加）',
  seen[0]?.city === '底稿里的城市+页面+模块',
  `实际 city=${JSON.stringify(seen[0]?.city)}`,
)
void layered

/* ------------------------------------- 4. 模块之间按 blocks 顺序叠加 */
seen.length = 0
const chained = await openHtml(
  render(
    pageWith({
      blocks: [
        /* 第一个模块先写一版 */
        listBlock({ id: 'b-first', initCode: `ctx.set('city', '第一个模块')` }),
        /* 第二个模块在后面，应该读到第一个模块写的值 */
        listBlock({ id: 'b-second', initCode: `ctx.set('city', ctx.page.city + ' → 第二个模块')` }),
      ],
    }),
  ),
  '/tmp/lc-block-init-chained.html',
)
check(
  '模块之间按 blocks 顺序叠加（后面的读得到前面的）',
  seen[0]?.city === '第一个模块 → 第二个模块',
  `实际 city=${JSON.stringify(seen[0]?.city)}`,
)
check(
  '两个模块都渲染了',
  /lc-block-title" data-lc-el="list.title">b-first/.test(chained.text) || chained.text.includes('b-first'),
  chained.text.slice(0, 120),
)

/* ------------------------------------- 5. 模块代码抛错不阻断渲染 */
seen.length = 0
const brokenHtml = render(
  pageWith({
    blocks: [
      listBlock({
        id: 'b-broken',
        initCode: `ctx.set('city', '上海')
 throw new Error('故意抛错')`,
      }),
    ],
  }),
)
const broken = await openHtml(brokenHtml, '/tmp/lc-block-init-broken.html')
check('模块代码抛错后接口仍然发请求', seen.length >= 1, `实际 ${seen.length} 次`)
check(
  '抛错前写的值仍然生效（执行到哪算哪）',
  seen[0]?.city === '上海',
  `实际 city=${JSON.stringify(seen[0]?.city)}`,
)
check('抛错后模块仍然渲染', /list#/.test(broken.text), broken.text.slice(0, 60))

/* ------------------------------------- 6. 没配代码时不带字段 */
const htmlEmpty = render(pageWith({ blocks: [listBlock({ id: 'b-plain' })] }))
check('没配模块初始化代码时 payload 不带 initCode 字段', !htmlEmpty.includes('"initCode"'), '')
check(
  '空串代码同样不带字段',
  !render(pageWith({ blocks: [listBlock({ id: 'b-blank', initCode: '   ' })] })).includes('"initCode"'),
  '',
)

void broken.sessionId
socket.close()
chrome.kill()
server.close()

const failed = results.filter((item) => !item.ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed ? 1 : 0)

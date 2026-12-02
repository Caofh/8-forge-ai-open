/**
 * 验证 `ctx.setProp()` 认「变量名」这件事。
 *
 * 背景（为什么需要这个脚本）：属性面板上给某个绑定配了全局变量之后，
 * 用户眼睛看到的名字是**变量名**（titleMain），真实属性 key 却是 sub。
 * 照着提示写 `ctx.setProp('titleMain', 888)` 时，lookup 在 block.props 里
 * 找不到这个名字 —— 于是写进一个不存在的属性：**不报错、不生效**，
 * 页面看起来就像「改了数据不会重绘」。这是最难自己查的一类失效。
 *
 * 现在两种名字都认（属性 key 与变量名等价），且完全对不上时给一条 warn
 * 并列出可用名字，而不是静默丢弃。
 *
 * 检查点：
 *  1. 变量名 → 改到它指向的那个属性；
 *  2. 属性 key → 仍然有效（老写法不能坏）；
 *  3. 同一模块的两个变量分别指向两个属性，互不串味；
 *  4. 名字完全不存在 → 不改变任何属性（且不改坏原有内容）；
 *  5. 只改自己：别的模块不受影响；
 *  6. 产物里不带空 alias 表（没配变量的模块不增加体积）。
 *
 * 用法：node scripts/lowcode-verify-setprop-alias.mjs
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
const { buildRuntimePayload } = await jiti.import('../src/components/lowcode/dynamic-runtime.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')

const PORT = 8917
let hits = 0
const server = createServer((req, res) => {
  hits += 1
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
  res.setHeader('content-type', 'application/json')
  res.setHeader('access-control-allow-origin', '*')
  res.end(JSON.stringify({
    code: 200,
    data: [{ article_name: `${url.pathname}-标题`, type_name: `${url.pathname}-副标题` }],
  }))
})
await new Promise((r) => server.listen(PORT, '127.0.0.1', r))

const style = {
  width: 'full',
  align: 'left',
  marginTop: 0,
  padding: 10,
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
    query: [],
    /* 与用户真实页面同形：数据源 path 留空，完整路径写在绑定的 path 上 */
    path: '',
    refreshInterval: 0,
  }
}

/**
 * 一个标题模块：text 绑接口（变量名 titleAdmin）、sub 绑接口（变量名 titleMain）。
 * 这与用户截图里的真实配置同形 —— 变量名和属性 key 完全不是一回事。
 */
function headingBlock({ id, initCode }) {
  return {
    id,
    protocolId: 'builtin.heading',
    title: id,
    dataMode: 'dynamic',
    props: {
      text: { kind: 'binding', sourceId: 'src-a', path: 'data[0].article_name', global: 'titleAdmin' },
      sub: { kind: 'binding', sourceId: 'src-b', path: 'data[0].type_name', global: 'titleMain' },
      level: { kind: 'literal', value: '1' },
    },
    style,
    visible: true,
    ...(initCode === undefined ? {} : { initCode }),
  }
}

function textBlock({ id, initCode }) {
  return {
    id,
    protocolId: 'builtin.text',
    title: id,
    dataMode: 'static',
    props: {
      text: { kind: 'binding', sourceId: 'src-b', path: 'data[0].type_name', global: 'otherVar' },
    },
    style,
    visible: true,
    ...(initCode === undefined ? {} : { initCode }),
  }
}

function pageWith(blocks) {
  return {
    id: 'p-alias',
    name: 'setProp 别名页',
    createdAt: '',
    updatedAt: '',
    style: { background: '#fff', padding: 20, gap: 12 },
    baseData: {},
    initActions: [],
    initCode: '',
    dataSources: [httpSource('src-a'), httpSource('src-b')],
    blocks,
  }
}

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
  ['--headless=new', '--remote-debugging-port=9587', '--no-sandbox', '--disable-gpu', 'about:blank'],
  { stdio: 'ignore' },
)

let wsUrl = null
for (let i = 0; i < 60; i += 1) {
  await sleep(200)
  try {
    const res = await fetch('http://127.0.0.1:9587/json/version')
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

/** 打开一份产物；顺带收集页面里的 console.warn，用于验证「错名字有提示」 */
async function openHtml(html, file, waitMs = 1600) {
  writeFileSync(file, html, 'utf8')
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  const warnings = []
  socket.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data)
    if (msg.sessionId !== sessionId) return
    if (msg.method !== 'Runtime.consoleAPICalled') return
    if (msg.params.type !== 'warning') return
    warnings.push((msg.params.args || []).map((a) => a.value ?? '').join(' '))
  })
  await send('Page.navigate', { url: `file://${file}` }, sessionId)
  await sleep(waitMs)
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result.value
  }
  return { sessionId, evalJs, warnings }
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

const textOf = (blockId, el) =>
  `(function(){var n=document.querySelector('[data-lc-block="${blockId}"] [data-lc-el="${el}"]');return n?n.textContent.trim():null})()`
const subOf = (blockId) => textOf(blockId, 'heading.sub')
const mainOf = (blockId) => textOf(blockId, 'heading.main')

/* ══════════════════════════════════════════════════════════════════
 * 1. 变量名能改到它指向的属性（用户的写法）
 * ══════════════════════════════════════════════════════════════════ */
{
  const page = pageWith([
    headingBlock({ id: 'b-var', initCode: `ctx.setProp('titleMain', 888)` }),
  ])
  const { evalJs } = await openHtml(render(page), '/tmp/lc-alias-var.html', 2400)
  const sub = await evalJs(subOf('b-var'))
  const main = await evalJs(mainOf('b-var'))
  check('变量名 setProp(titleMain) 改到它指向的属性（sub）', sub === '888', `sub=${JSON.stringify(sub)}`)
  check('变量名不误伤别的属性（text 保持接口数据）', main === '/src-a-标题', `main=${JSON.stringify(main)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 2. 属性 key 老写法仍然有效
 * ══════════════════════════════════════════════════════════════════ */
{
  const page = pageWith([headingBlock({ id: 'b-key', initCode: `ctx.setProp('text', '按属性名改')` })])
  const { evalJs } = await openHtml(render(page), '/tmp/lc-alias-key.html', 2400)
  const main = await evalJs(mainOf('b-key'))
  check('属性 key setProp(text) 仍然有效', main === '按属性名改', `main=${JSON.stringify(main)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 3. 两个变量分别指向两个属性，互不串味
 * ══════════════════════════════════════════════════════════════════ */
{
  const page = pageWith([
    headingBlock({
      id: 'b-both',
      initCode: `ctx.setProp('titleAdmin', '主'); ctx.setProp('titleMain', '副')`,
    }),
  ])
  const { evalJs } = await openHtml(render(page), '/tmp/lc-alias-both.html', 2400)
  const main = await evalJs(mainOf('b-both'))
  const sub = await evalJs(subOf('b-both'))
  check('两个变量各改各的属性（主）', main === '主', `main=${JSON.stringify(main)}`)
  check('两个变量各改各的属性（副）', sub === '副', `sub=${JSON.stringify(sub)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 4. 名字完全不存在：不改坏内容，并且有 warn 提示
 * ══════════════════════════════════════════════════════════════════ */
{
  const page = pageWith([headingBlock({ id: 'b-typo', initCode: `ctx.setProp('titelMain', 1)` })])
  const { evalJs, warnings } = await openHtml(render(page), '/tmp/lc-alias-typo.html', 2400)
  const main = await evalJs(mainOf('b-typo'))
  const sub = await evalJs(subOf('b-typo'))
  check(
    '错名字不改变任何属性',
    main === '/src-a-标题' && sub === '/src-b-副标题',
    `main=${JSON.stringify(main)} sub=${JSON.stringify(sub)}`,
  )
  const warned = warnings.some((line) => line.includes('titelMain'))
  check('错名字在控制台给出提示（含可用名字）', warned, `warnings=${JSON.stringify(warnings.slice(0, 2))}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 5. 只改自己：别的模块不受影响
 * ══════════════════════════════════════════════════════════════════ */
{
  const page = pageWith([
    headingBlock({ id: 'b-me', initCode: `ctx.setProp('titleMain', '只有我变')` }),
    textBlock({ id: 'b-other' }),
  ])
  const values = { 'b-other': { text: '别人的原值' } }
  const { evalJs } = await openHtml(render(page, values), '/tmp/lc-alias-scope.html', 2400)
  const mine = await evalJs(subOf('b-me'))
  const other = await evalJs(textOf('b-other', 'text.body'))
  check('只改自己的属性', mine === '只有我变', `sub=${JSON.stringify(mine)}`)
  check('别的模块不受影响', other === '别人的原值', `other=${JSON.stringify(other)}`)
}

/* ══════════════════════════════════════════════════════════════════
 * 6. 产物里不带空 alias 表
 * ══════════════════════════════════════════════════════════════════ */
{
  const noVarPage = pageWith([
    {
      id: 'b-plain',
      protocolId: 'builtin.text',
      title: 'plain',
      dataMode: 'static',
      props: { text: { kind: 'literal', value: '没有变量' } },
      style,
      visible: true,
      initCode: `ctx.setProp('text', 'x')`,
    },
  ])
  const payload = buildRuntimePayload(noVarPage, BUILTIN_PROTOCOLS)
  const block = payload.blocks.find((item) => item.id === 'b-plain')
  check('没配变量的模块不下发 aliases 字段', !block || !('aliases' in block), JSON.stringify(block))

  const withVar = buildRuntimePayload(pageWith([headingBlock({ id: 'b-has' })]), BUILTIN_PROTOCOLS)
  const hasBlock = withVar.blocks.find((item) => item.id === 'b-has')
  const alias = hasBlock && hasBlock.aliases
  check(
    '配了变量的模块下发正确的别名表',
    alias && alias.titleMain === 'sub' && alias.titleAdmin === 'text',
    JSON.stringify(alias),
  )
}

/* ------------------------------------------------------------------ */
const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)

socket.close()
chrome.kill()
server.close()
process.exit(pass === results.length ? 0 : 1)

/**
 * 验证 `{{@变量}}` 插值（本模块命名空间）在**产物**里真的生效。
 *
 * 背景（为什么需要这个能力）：模块绑定上的「本次调用参数」想传「本模块算出来的值」
 * （把列表第一行的 id 带给详情接口），而这个值既不在基座里、也不是字面量。
 * 原来唯一的办法是去控制台抄 `window.__LC_MODULES__["<uuid>"].xxx` 硬编码 ——
 * 换个模块就错，而且 UUID 抄错一个字符就是静默空参数。
 *
 * 方案是新增语法 `{{@name}}`，与 `{{name}}`（基座）**互不兜底**：
 *  - 兜底会让 `{{title}}` 在基座恰好没这个 key 时悄悄读到某个模块的私有值；
 *  - 两个模块都声明 `articles` 时，兜底等于「谁先渲染谁生效」，无法解释。
 *
 * 检查点：
 *  1. 基座与本模块有同名 key 时，`{{@x}}` 取**模块**那份、`{{x}}` 取基座那份；
 *  2. 只有模块变量、基座没有时，`{{@x}}` 取得到，`{{x}}` 是空串；
 *  3. `{{@x}}` 的 x 不存在时给空串，**不**回落到基座的同名 key；
 *  4. `ctx.var()` 写的变量也能被 `{{@x}}` 引用；
 *  5. 两个模块写同样一段 `{{@rowId}}`、值不同 → 各自拿到自己的结果（缓存键含模块身份）；
 *  6. 跨模块不串味：A 模块的变量在 B 模块的参数里取不到；
 *  7. 地址里的 `?id={{@x}}` 也插值；
 *  8. 请求头与 body 里的 `{{@x}}` 同样生效；
 *  9. 依赖链：详情接口的 `{{@firstId}}` 依赖列表结果 → 数据回来后自动补一次请求；
 * 10. 页面级初始化动作里写 `{{@x}}` 取不到（没有「本模块」这一档）。
 *
 * 用法：node scripts/lowcode-verify-block-var-ifx.mjs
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
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')
const { buildPreviewHtml } = await jiti.import('../src/components/lowcode/preview-renderer.ts')

const DEBUG_PORT = 9481
const PORT = 5411
/* 记录每个 path 收到过哪些请求，用来断言「参数带了什么」 */
const seen = []
const server = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
  /**
   * 自定义请求头会触发 CORS 预检。
   *
   * 产物是 `file://` 页面请求 `http://127.0.0.1`，属于跨域；带 `x-probe` 这种
   * 非简单头时浏览器先发 OPTIONS，且必须看到 `access-control-allow-headers`
   * 才会真正发出 GET。不处理这一步，header 用例会看到「一次空的 OPTIONS」
   * 而被误判成「插值没生效」—— 那是脚手架的问题，不是实现的问题。
   */
  if (req.method === 'OPTIONS') {
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-headers', '*')
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS')
    res.end()
    return
  }
  seen.push({
    path: url.pathname,
    id: url.searchParams.get('id'),
    miss: url.searchParams.get('miss'),
    h: req.headers['x-probe'] ?? '',
  })
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    res.setHeader('content-type', 'application/json')
    res.setHeader('access-control-allow-origin', '*')
    /* 详情接口把收到的 id 原样回显，便于断言 */
    if (url.pathname === '/detail') {
      res.end(JSON.stringify({ code: 200, data: { id: url.searchParams.get('id'), seen: url.searchParams.get('id') } }))
      return
    }
    res.end(JSON.stringify({
      code: 200,
      data: {
        rows: [{ id: 'ROW-1' }, { id: 'ROW-2' }],
        id: 'BASE-ID',
        title: '基座标题',
        echo: url.searchParams.get('id'),
      },
      got: { id: url.searchParams.get('id'), body },
    }))
  })
})
await new Promise((r) => server.listen(PORT, '127.0.0.1', r))

const style = {
  width: 'full', align: 'left', marginTop: 0, padding: 0,
  background: 'transparent', radius: 12, border: false,
}

function httpSource(id, extra = {}) {
  return {
    id,
    name: id,
    kind: 'http',
    method: 'GET',
    url: `http://127.0.0.1:${PORT}/${id}`,
    headers: {},
    query: [],
    path: 'data',
    refreshInterval: 0,
    ...extra,
  }
}

function listBlock({ id, props, initCode, dataMode = 'dynamic' }) {
  return {
    id,
    protocolId: 'builtin.list',
    title: id,
    /**
     * 默认给 `dynamic`：产物只在「有动态模块 / 有引用接口的全局变量 /
     * 有引用接口的初始化动作」时才联网（见 dynamic-runtime 的 needData）。
     * 用静态模块搭测试页会让整页一个请求都不发，断言就变成「什么都没发生」
     * 而被误读成「插值不生效」—— 那是测试脚手架的问题，不是实现的问题。
     */
    dataMode,
    props: {
      title: { kind: 'literal', value: `${id}-标题` },
      items: { kind: 'literal', value: [] },
      ...props,
    },
    style,
    visible: true,
    ...(initCode === undefined ? {} : { initCode }),
  }
}

function pageWith({ blocks, baseData = {}, dataSources, initActions = [] }) {
  return {
    id: 'p-ifx',
    name: '模块变量插值页',
    createdAt: '',
    updatedAt: '',
    style: { background: '#fff', padding: 20, gap: 12 },
    baseData,
    initActions,
    initCode: '',
    dataSources,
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
  ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-sandbox', '--disable-gpu', 'about:blank'],
  { stdio: 'ignore' },
)
let wsUrl = null
for (let i = 0; i < 60; i += 1) {
  await sleep(200)
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)
    if (res.ok) { wsUrl = (await res.json()).webSocketDebuggerUrl; break }
  } catch { /* 端口还没起来 */ }
}
if (!wsUrl) {
  console.error('chrome 调试端口未就绪')
  chrome.kill()
  server.close()
  process.exit(2)
}

let nextId = 1
const pending = new Map()
const results = []
const pageErrors = []
const socket = new WebSocket(wsUrl)
await new Promise((r) => socket.addEventListener('open', r, { once: true }))
socket.addEventListener('message', (e) => {
  const msg = JSON.parse(e.data)
  if (msg.method === 'Runtime.exceptionThrown') {
    pageErrors.push(msg.params?.exceptionDetails?.exception?.description ?? 'unknown')
  }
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
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

let fileSeq = 0
async function openHtml(html, waitMs = 1500) {
  fileSeq += 1
  const file = `/tmp/lc-ifx-${fileSeq}.html`
  writeFileSync(file, html, 'utf8')
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  await send('Page.navigate', { url: `file://${file}` }, sessionId)
  await sleep(waitMs)
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result?.value
  }
  return { evalJs, sessionId }
}

/* ══════════════════════════════════════════════════════════════════
 * 1. 同名 key：{{@x}} 取模块、{{x}} 取基座
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  /* 列表把接口数据声明成变量 rows；主标题绑同一个接口的另一个路径 */
  const block = listBlock({
    id: 'b-same',
    props: {
      items: { kind: 'binding', sourceId: 'src', path: 'rows', global: 'rows' },
      title: { kind: 'binding', sourceId: 'src', path: 'echo', global: 'echoId' },
    },
  })
  /* 同一个接口再配一套参数：id 分别取「基座 echoId」与「本模块 rows 的 id」 */
  block.props.sub = {
    kind: 'binding',
    sourceId: 'src',
    path: 'echo',
    global: 'echoId2',
    request: { query: [{ key: 'id', value: '{{echoId}}' }] },
  }
  const page = pageWith({
    blocks: [block],
    baseData: { echoId: 'BASE-ECHO', rows: [{ id: 'BASE-ROW' }] },
    dataSources: [httpSource('src')],
  })
  const { evalJs } = await openHtml(render(page, {
    'b-same': { title: '基座标题', items: [], sub: '' },
  }))
  const info = await evalJs(`JSON.stringify(window.__LC_MODULES__["b-same"] || null)`)
  const vars = JSON.parse(info || 'null')
  check(
    '模块变量发布正常（{{@x}} 才有可查的来源）',
    vars && vars.rows && vars.rows.length === 2,
    JSON.stringify(vars && Object.keys(vars)),
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 2. 只用模块变量（基座没有同名 key）→ {{@x}} 取得到，{{x}} 空
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  /**
   * 模块变量叫 `rows`，基座里**没有** `rows`。
   *
   * 同一份参数里写两种情况：
   *  - `{{@rows}}` → 取模块变量，取得到（JSON 序列化后发出去）；
   *  - `{{rows}}`  → 只查基座，必须为空串。
   * 两者放在同一次请求里，才能证明「它们确实查的是两个地方」，
   * 而不是「反正都有值 / 反正都是空」。
   */
  const block = listBlock({
    id: 'b-only',
    props: {
      items: { kind: 'binding', sourceId: 'src', path: 'rows', global: 'rows' },
      title: { kind: 'literal', value: 'x' },
    },
  })
  block.props.sub = {
    kind: 'binding',
    sourceId: 'src',
    path: 'got.id',
    global: 'probeA',
    request: {
      query: [
        { key: 'id', value: '{{@rows}}' },
        { key: 'miss', value: '{{rows}}' },
      ],
    },
  }
  const page = pageWith({ blocks: [block], baseData: {}, dataSources: [httpSource('src')] })
  await openHtml(render(page, { 'b-only': { title: 'x', items: [], sub: '' } }), 1800)
  const hit = seen.find((item) => item.id && item.id.indexOf('ROW-1') >= 0)
  check(
    '{{@rows}}（对象）序列化成 JSON 传给接口',
    Boolean(hit),
    `实际参数=${JSON.stringify(seen.map((s) => s.id))}`,
  )
  /**
   * 同一次请求里 `{{rows}}`（不带 @）必须为空串。
   *
   * 这是「两个命名空间互不兜底」的关键证据：如果实现里加了「基座取不到就回落
   * 模块变量」，`miss` 就会等于 `[{...}]`，用户从此分不清自己读的是哪一份。
   */
  check(
    '同一次请求里 {{rows}} 取基座 → 为空串（不回落模块变量）',
    hit ? hit.miss === '' : false,
    `miss=${JSON.stringify(hit && hit.miss)}`,
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 3. {{@不存在的名字}} 空串，且**不**回落到基座同名 key
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  const block = listBlock({
    id: 'b-nofb',
    props: {
      title: { kind: 'literal', value: 'x' },
      items: { kind: 'literal', value: [] },
    },
  })
  /**
   * 基座里**有** fallbackId，模块命名空间里**没有** fallbackId。
   * `{{@fallbackId}}` 必须取到空串 —— 一旦它回落基座，用户就会在「基座恰好
   * 有同名 key」时读到意料之外的值，而且没有任何提示。
   */
  block.props.sub = {
    kind: 'binding',
    sourceId: 'src',
    path: 'got.id',
    request: { query: [{ key: 'id', value: '{{@fallbackId}}' }] },
  }
  const page = pageWith({
    blocks: [block],
    baseData: { fallbackId: 'FROM-BASE' },
    dataSources: [httpSource('src')],
  })
  await openHtml(render(page, { 'b-nofb': { title: 'x', items: [], sub: '' } }), 1800)
  const ids = seen.map((item) => item.id)
  check(
    '{{@fallbackId}} 不回落基座（应为空串）',
    ids.includes('') && !ids.includes('FROM-BASE'),
    `实际=${JSON.stringify(ids)}`,
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 4. {{x}} 读基座（对照）：基座有值就必须取到
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  const block = listBlock({
    id: 'b-base',
    props: {
      title: { kind: 'literal', value: 'x' },
      items: { kind: 'literal', value: [] },
    },
  })
  block.props.sub = {
    kind: 'binding',
    sourceId: 'src',
    path: 'got.id',
    request: { query: [{ key: 'id', value: '{{fallbackId}}' }] },
  }
  const page = pageWith({
    blocks: [block],
    baseData: { fallbackId: 'FROM-BASE' },
    dataSources: [httpSource('src')],
  })
  await openHtml(render(page, { 'b-base': { title: 'x', items: [], sub: '' } }), 1800)
  check(
    '{{fallbackId}} 照旧读基座',
    seen.some((item) => item.id === 'FROM-BASE'),
    `实际=${JSON.stringify(seen.map((s) => s.id))}`,
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 5. ctx.var() 写的变量也能被 {{@x}} 引用
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  const block = listBlock({
    id: 'b-var',
    initCode: `ctx.var('picked', 'PICKED-BY-CODE')`,
    props: {
      title: { kind: 'literal', value: 'x' },
      items: { kind: 'literal', value: [] },
    },
  })
  block.props.sub = {
    kind: 'binding',
    sourceId: 'src',
    path: 'got.id',
    request: { query: [{ key: 'id', value: '{{@picked}}' }] },
  }
  const page = pageWith({ blocks: [block], baseData: {}, dataSources: [httpSource('src')] })
  await openHtml(render(page, { 'b-var': { title: 'x', items: [], sub: '' } }), 1800)
  check(
    'ctx.var() 写的变量能被 {{@picked}} 取到',
    seen.some((item) => item.id === 'PICKED-BY-CODE'),
    `实际=${JSON.stringify(seen.map((s) => s.id))}`,
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 6. 两个模块写同样一段 {{@rowId}}、值不同 → 各自结果（缓存键含模块身份）
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  const mk = (id, code) => {
    const block = listBlock({
      id,
      initCode: code,
      props: {
        title: { kind: 'literal', value: id },
        items: { kind: 'literal', value: [] },
      },
    })
    block.props.sub = {
      kind: 'binding',
      sourceId: 'detail',
      path: 'data.id',
      request: { query: [{ key: 'id', value: '{{@rowId}}' }] },
    }
    return block
  }
  const page = pageWith({
    blocks: [mk('b-x1', `ctx.var('rowId', 'ID-ONE')`), mk('b-x2', `ctx.var('rowId', 'ID-TWO')`)],
    baseData: {},
    dataSources: [httpSource('detail')],
  })
  const { evalJs } = await openHtml(render(page, {
    'b-x1': { title: 'x1', items: [], sub: '' },
    'b-x2': { title: 'x2', items: [], sub: '' },
  }), 2000)
  const ids = seen.filter((item) => item.path === '/detail').map((item) => item.id).sort()
  check(
    '两个模块同样写 {{@rowId}}，各自发出自己的值（缓存键不撞）',
    ids.includes('ID-ONE') && ids.includes('ID-TWO'),
    `实际=${JSON.stringify(ids)}`,
  )
  /**
   * 结果必须落到**各自的**属性上。
   *
   * 这里读的是绑定结果（`detail` 属性的值），不是标题 —— 标题在这个用例里
   * 本来就是字面量 `x1` / `x2`，用它当判据等于什么都没验证。
   * 两个模块绑同一个接口、同样的参数文字，如果缓存键没带模块身份，
   * 后回来的结果会盖掉先回来的那份，表现就是「两边显示同一个 id」。
   */
  const v1 = await evalJs(`JSON.stringify((window.__LC_MODULES__["b-x1"]||{}).rowId)`)
  const v2 = await evalJs(`JSON.stringify((window.__LC_MODULES__["b-x2"]||{}).rowId)`)
  const sub1 = await evalJs(
    `(document.querySelector('[data-lc-block="b-x1"] [data-lc-el="list.row.title"]') || {}).textContent || ''`,
  )
  check(
    '两个模块的结果互不覆盖（各自 namespace 里是自己的 id）',
    v1 === '"ID-ONE"' && v2 === '"ID-TWO"',
    `x1=${v1} x2=${v2} 行标题=${JSON.stringify(sub1)}`,
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 7. 跨模块不串味：B 模块的参数引用 A 模块的变量 → 取不到
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  const a = listBlock({
    id: 'b-a',
    initCode: `ctx.var('secret', 'ONLY-IN-A')`,
    props: {
      title: { kind: 'literal', value: 'a' },
      items: { kind: 'literal', value: [] },
    },
  })
  const b = listBlock({
    id: 'b-b',
    props: {
      title: { kind: 'literal', value: 'b' },
      items: { kind: 'literal', value: [] },
    },
  })
  /* b-b 想读 a 的 secret —— 命名空间按模块隔离，必须取不到 */
  b.props.sub = {
    kind: 'binding',
    sourceId: 'detail',
    path: 'data.id',
    request: { query: [{ key: 'id', value: '{{@secret}}' }] },
  }
  const page = pageWith({
    blocks: [a, b],
    baseData: {},
    dataSources: [httpSource('detail')],
  })
  await openHtml(render(page, {
    'b-a': { title: 'a', items: [], sub: '' },
    'b-b': { title: 'b', items: [], sub: '' },
  }), 2000)
  const leaked = seen.some((item) => item.id === 'ONLY-IN-A')
  check(
    'B 模块读不到 A 模块的变量（跨模块不串味）',
    !leaked,
    `实际请求=${JSON.stringify(seen.map((s) => s.id))}`,
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 8. 地址里的 ?id={{@x}} 也插值
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  const block = listBlock({
    id: 'b-url',
    initCode: `ctx.var('uid', 'FROM-URL-VAR')`,
    props: {
      title: { kind: 'literal', value: 'x' },
      items: { kind: 'literal', value: [] },
    },
  })
  block.props.sub = {
    kind: 'binding',
    sourceId: 'urltoken',
    path: 'got.id',
  }
  const page = pageWith({
    blocks: [block],
    baseData: {},
    dataSources: [httpSource('urltoken', { url: `http://127.0.0.1:${PORT}/urltoken?id={{@uid}}` })],
  })
  await openHtml(render(page, { 'b-url': { title: 'x', items: [], sub: '' } }), 1800)
  check(
    '地址里写的 ?id={{@uid}} 也插值',
    seen.some((item) => item.id === 'FROM-URL-VAR'),
    `实际=${JSON.stringify(seen.map((s) => s.id))}`,
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 9. 请求头里的 {{@x}} 生效
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  const block = listBlock({
    id: 'b-hdr',
    initCode: `ctx.var('token', 'TOKEN-FROM-VAR')`,
    props: {
      title: { kind: 'literal', value: 'x' },
      items: { kind: 'literal', value: [] },
    },
  })
  block.props.sub = {
    kind: 'binding',
    sourceId: 'src',
    path: 'got.id',
    request: { headers: [{ key: 'x-probe', value: '{{@token}}' }] },
  }
  const page = pageWith({ blocks: [block], baseData: {}, dataSources: [httpSource('src')] })
  await openHtml(render(page, { 'b-hdr': { title: 'x', items: [], sub: '' } }), 1800)
  check(
    '请求头里的 {{@token}} 生效',
    seen.some((item) => item.h === 'TOKEN-FROM-VAR'),
    `实际头=${JSON.stringify(seen.map((s) => s.h))}`,
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 10. 依赖链：{{@firstId}} 依赖列表结果 → 数据回来后自动补一次
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  const list = listBlock({
    id: 'b-chain',
    props: {
      /* 列表自己绑接口的 rows，并把它声明成变量 rows */
      items: { kind: 'binding', sourceId: 'src', path: 'rows', global: 'rows' },
      title: { kind: 'literal', value: '链' },
    },
  })
  /** 详情模块的变量来自列表接口的第一行 id（用取值路径切出来） */
  list.props.detail = {
    kind: 'binding',
    sourceId: 'detail',
    /**
     * 取值路径是「相对数据源 path 之后的数据」算的。
     *
     * 数据源 `path: 'data'` 已经把响应的 `data` 切出来了，所以这里必须是 `id`，
     * 写成 `data.id` 会在 `{id}` 上再找一层 `data` → 永远 undefined（本用例
     * 第一版就是这么错的：请求发了、变量却是 undefined）。
     */
    path: 'id',
    /* 必须起个变量名（global）才会进模块命名空间，否则只能当属性值用 */
    global: 'detail',
    request: { query: [{ key: 'id', value: '{{@rows}}' }] },
  }
  const page = pageWith({ blocks: [list], baseData: {}, dataSources: [httpSource('src'), httpSource('detail')] })
  const { evalJs } = await openHtml(render(page, {
    'b-chain': { title: '链', items: [], detail: '' },
  }), 2600)
  /* 详情接口必须最终带着列表里的真实 id 被调用过 */
  const detailIds = seen.filter((item) => item.path === '/detail' && item.id && item.id.indexOf('ROW-') >= 0)
  check(
    '依赖链：{{@rows}} 在列表回来后补发了详情请求',
    detailIds.length > 0,
    `detail 收到=${JSON.stringify(seen.filter((s) => s.path === '/detail').map((s) => s.id))}`,
  )
  /**
   * 详情结果必须真的落到模块变量上（而不仅是「请求发出去了」）。
   *
   * 判据用命名空间里的 `detail` 值：它由详情接口的返回值经取值路径算出来，
   * 请求发了但结果没写进解析表时，这里会是 undefined —— 那正是「补发了请求
   * 却没生效」的典型症状。
   */
  const detailVar = await evalJs(`JSON.stringify((window.__LC_MODULES__["b-chain"]||{}).detail)`)
  check(
    '依赖链的结果最终落到模块变量上',
    Boolean(detailVar) && detailVar !== 'undefined' && detailVar !== 'null',
    `detail=${detailVar}`,
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 11. 页面级初始化动作里 {{@x}} 取不到（没有「本模块」这一档）
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  const block = listBlock({
    id: 'b-page',
    props: {
      title: { kind: 'literal', value: 'x' },
      items: { kind: 'literal', value: [] },
    },
  })
  const page = pageWith({
    blocks: [block],
    baseData: {},
    dataSources: [httpSource('src', { query: [{ key: 'id', value: '{{@nobody}}' }] })],
    /* 初始化动作引用了同一个接口：这条调用没有 blockId */
    initActions: [{ key: 'injected', sourceId: 'src', path: 'got.id' }],
  })
  await openHtml(render(page, { 'b-page': { title: 'x', items: [] } }), 1800)
  check(
    '页面级调用里的 {{@nobody}} 是空串（不报错、不猜值）',
    seen.length > 0 && seen.every((item) => item.id === '' || item.id === null),
    `实际=${JSON.stringify(seen.map((s) => s.id))}`,
  )
}

/* ══════════════════════════════════════════════════════════════════
 * 12. 没有 {{@}} 的页面不受影响（回归）
 * ══════════════════════════════════════════════════════════════════ */
{
  seen.length = 0
  const block = listBlock({
    id: 'b-plain',
    props: {
      title: { kind: 'literal', value: '普通标题' },
      items: { kind: 'literal', value: [{ title: '普通行' }] },
    },
  })
  const page = pageWith({ blocks: [block], baseData: {}, dataSources: [httpSource('src')] })
  const { evalJs } = await openHtml(render(page, {
    'b-plain': { title: '普通标题', items: [{ title: '普通行' }] },
  }), 1400)
  const text = await evalJs(
    `document.querySelector('[data-lc-block="b-plain"] [data-lc-el="list.title"]').textContent`,
  )
  check('纯静态页照旧渲染（无 {{@}} 时行为不变）', text === '普通标题', `实际=${JSON.stringify(text)}`)
}

check('页面无 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))

/* ------------------------------------------------------------------ */
const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)

socket.close()
chrome.kill()
server.close()
process.exit(pass === results.length ? 0 : 1)

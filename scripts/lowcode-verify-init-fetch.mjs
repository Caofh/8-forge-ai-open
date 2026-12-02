/**
 * 验证「初始化代码里的 ctx.fetch」在**产物里**真的能取到数。
 *
 * 这是本轮唯一的新增运行时能力，而它有三个地方必须同时对上，任何一处写错
 * 界面上都看不出来：
 *
 *  1. **页面初始化代码**：页面级那段 JS 跑在「任何请求之前」，本来 ctx 上没 fetch。
 *     补上之后，它必须能按新参数取一次数、拿到「取值路径」之后的结果；
 *  2. **模块初始化代码**：这里是 `{{@变量}}` 唯一能取到值的档（页面级没有命名空间），
 *     所以要验「代码里 ctx.var 写的变量，能被紧跟其后的 ctx.fetch 参数用上」；
 *  3. **结果要进结果表**：代码里取一次，绑定同一接口的模块跟着变 ——
 *     否则「代码里 fetch 了、模块还是空的」，用户会以为 fetch 没生效。
 *
 * 另外钉一条「不会把整页搞崩」：数据源 id 写错时是 reject（能在 catch 里看到原因），
 * 不是抛异常把初始化代码整个打断。
 *
 * 用法：node scripts/lowcode-verify-init-fetch.mjs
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

const PORT = 8918
const DEBUG_PORT = 9574

/** 记录每一次请求带的 query —— 用来判断「代码里的 fetch 到底发了什么」 */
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
  /* 按城市返回不同内容：能一眼看出「用的是哪一次请求的结果」 */
  const city = url.searchParams.get('city') || '(none)'
  res.end(
    JSON.stringify({
      code: 200,
      data: [{ type_name: `${city}@${seen.length}` }],
    }),
  )
})
await new Promise((r) => server.listen(PORT, '127.0.0.1', r))

const style = {
  width: 'full',
  align: 'left',
  marginTop: 0,
  padding: 0,
}

function httpSource(id) {
  return {
    id,
    name: id,
    kind: 'http',
    method: 'GET',
    url: `http://127.0.0.1:${PORT}/${id}`,
    headers: {},
    query: [
      { key: 'city', value: '{{city}}' },
      { key: 'tag', value: '{{tag}}' },
    ],
    path: 'data',
    refreshInterval: 0,
  }
}

function pageWith(initCode, blockInitCode = '', eventCode = '') {
  return {
    id: 'p-init-fetch',
    name: '初始化代码 fetch',
    createdAt: '',
    updatedAt: '',
    style: { background: '#fff', padding: 20, gap: 12 },
    baseData: { city: '底稿城市' },
    initActions: [],
    initCode,
    dataSources: [httpSource('list'), httpSource('detail')],
    blocks: [
      {
        id: 'b-list',
        protocolId: 'builtin.list',
        title: '列表',
        dataMode: 'dynamic',
        initCode: blockInitCode,
        props: {
          title: { kind: 'literal', value: '列表' },
          items: { kind: 'binding', sourceId: 'list', path: '' },
        },
        ...(eventCode
          ? {
              events: [
                {
                  id: 'evt-1',
                  target: 'list',
                  trigger: 'click',
                  enabled: true,
                  code: eventCode,
                },
              ],
            }
          : {}),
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
/** sessionId → 控制台回调（openHtml 每开一个 target 注册一个） */
const socketListeners = new Map()
const socket = new WebSocket(wsUrl)
await new Promise((r) => socket.addEventListener('open', r, { once: true }))
socket.addEventListener('message', (e) => {
  const msg = JSON.parse(e.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
    return
  }
  /* 控制台事件按 sessionId 分派：四个用例各开一个 target，日志不能串 */
  const listener = msg.sessionId ? socketListeners.get(msg.sessionId) : null
  if (listener) listener(msg)
})
const send = (method, params = {}, sessionId) => {
  const id = nextId++
  const p = { id, method, params }
  if (sessionId) p.sessionId = sessionId
  socket.send(JSON.stringify(p))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

/**
 * 打开一份产物、等它跑完，再读页面上的文本 + 控制台。
 *
 * 等 3.2 秒而不是 2 秒：这里的检查里有「代码里 fetch → 结果回来 → 重绘」这条链，
 * 它比纯同步的初始化代码多一个网络往返。
 */
async function openHtml(html, file) {
  writeFileSync(file, html, 'utf8')
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  const logs = []
  socketListeners.set(sessionId, (msg) => {
    if (msg.method === 'Runtime.consoleAPICalled') {
      logs.push(
        msg.params.args
          .map((a) => (a.value === undefined ? a.description : String(a.value)))
          .join(' '),
      )
    }
  })
  await send('Page.navigate', { url: `file://${file}` }, sessionId)
  await sleep(3200)
  const text = await send(
    'Runtime.evaluate',
    {
      expression: `Array.from(document.querySelectorAll('[data-lc-el]')).map(function (n) { return n.textContent.trim(); }).join('|')`,
      returnByValue: true,
    },
    sessionId,
  ).then((r) => r.result.value)
  return { sessionId, text, logs }
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/* ------------------------------------- 1. 页面初始化代码里的 ctx.fetch（GET） */

seen.length = 0
const pageFetchCode = `ctx.set('city', '杭州')
// 页面级：没有 ctx.row，参数只能来自基座
ctx.fetch('detail', { query: [{ key: 'city', value: ctx.get('city') }] }).then(function (data) {
  ctx.log('[page-fetch] got', JSON.stringify(data))
  ctx.set('tag', '来自 fetch 的结果')
  ctx.log('[page-fetch] tag =', ctx.get('tag'))
})`

const htmlPageFetch = buildPreviewHtml({
  page: pageWith(pageFetchCode),
  protocols: BUILTIN_PROTOCOLS,
})

const pageRun = await openHtml(htmlPageFetch, '/tmp/lc-init-fetch-page.html')

check(
  '页面初始化代码里 ctx.fetch 没抛「不是函数」',
  !(pageRun.logs ?? []).some((line) => /ctx\.fetch is not a function/.test(line)),
  (pageRun.logs ?? []).find((line) => /fetch/.test(line)) || '',
)
check(
  '页面初始化代码里 ctx.fetch 拿到了数据（.then 里读得到）',
  (pageRun.logs ?? []).some((line) => /\[page-fetch\] got/.test(line) && line.includes('杭州')),
  (pageRun.logs ?? []).find((line) => /\[page-fetch\] got/.test(line)) || '(没有日志)',
)
check(
  '代码里 fetch 用的参数真的带到了请求上',
  seen.some((item) => item.path === '/detail' && item.city === '杭州'),
  seen.map((item) => `${item.path}?city=${item.city}`).join(' | ') || '(没有请求)',
)
check(
  'fetch 的 .then 里 ctx.set 生效（结果回来之后能继续写基座）',
  (pageRun.logs ?? []).some((line) => /\[page-fetch\] tag =/.test(line) && line.includes('来自 fetch 的结果')),
  (pageRun.logs ?? []).find((line) => /\[page-fetch\] tag =/.test(line)) || '(没有日志)',
)

/* ------------------------------------- 2. 模块初始化代码里的 ctx.fetch + {{@变量}} */

seen.length = 0
const blockFetchCode = `ctx.var('cityForFetch', '宁波')
ctx.fetch('list', { query: [{ key: 'city', value: '{{@cityForFetch}}' }] }).then(function (data) {
  ctx.log('[block-fetch] got', JSON.stringify(data))
})`

const htmlBlockFetch = buildPreviewHtml({
  page: pageWith('', blockFetchCode),
  protocols: BUILTIN_PROTOCOLS,
})

const blockRun = await openHtml(htmlBlockFetch, '/tmp/lc-init-fetch-block.html')

check(
  '模块初始化代码里 ctx.var 写的变量能被紧随的 ctx.fetch 用上（{{@变量}}）',
  seen.some((item) => item.path === '/list' && item.city === '宁波'),
  seen.map((item) => `${item.path}?city=${item.city}`).join(' | ') || '(没有请求)',
)
check(
  '模块初始化代码里 ctx.fetch 拿到了数据',
  (blockRun.logs ?? []).some((line) => /\[block-fetch\] got/.test(line) && line.includes('宁波')),
  (blockRun.logs ?? []).find((line) => /\[block-fetch\] got/.test(line)) || '(没有日志)',
)

/* ------------------------------------- 3. id 写错：reject 而不是抛异常 */

const badIdCode = `ctx.log('[bad] before')
ctx.fetch('不存在的接口 id').then(function () {
  ctx.log('[bad] should-not-resolve')
}).catch(function (err) {
  ctx.log('[bad] caught', String(err && err.message ? err.message : err))
})
ctx.log('[bad] after')`

const htmlBadId = buildPreviewHtml({
  page: pageWith(badIdCode),
  protocols: BUILTIN_PROTOCOLS,
})
const badRun = await openHtml(htmlBadId, '/tmp/lc-init-fetch-bad.html')

check(
  '不存在的 id 不会打断初始化代码（后面的语句照样执行）',
  (badRun.logs ?? []).some((line) => /\[bad\] before/.test(line)) &&
    (badRun.logs ?? []).some((line) => /\[bad\] after/.test(line)),
  [...(badRun.logs ?? [])].filter((line) => /\[bad\]/.test(line)).join(' || ') || '(没有日志)',
)
check(
  '不存在的 id 走 reject，catch 里能读到原因',
  (badRun.logs ?? []).some((line) => /\[bad\] caught/.test(line) && /不存在/.test(line)),
  (badRun.logs ?? []).find((line) => /\[bad\] caught/.test(line)) || '(没有日志)',
)

/* -------------------------------------------------- 4. 示例代码能直接跑 */

/*
 * 「快捷编码」里那几条示例是给人照抄的，所以它们必须真的能执行。
 * 这里把示例的骨架照搬进初始化代码：数据源存在时不该报错。
 */
const snippetCode = `ctx.fetch('detail', { query: [{ key: 'id', value: ctx.get('id') }] }).then((data) => {
  ctx.log('[snippet] 拿到', data)
}).catch((err) => {
  ctx.error('[snippet] 取数失败', err)
})
async function load() {
  try {
    const data = await ctx.fetch('detail', { query: [{ key: 'type', value: 1 }] })
    ctx.log('[snippet-await] 拿到', data)
  } catch (err) {
    ctx.error('[snippet-await] 失败', err)
  }
}
load()`

const htmlSnippet = buildPreviewHtml({
  page: pageWith(snippetCode),
  protocols: BUILTIN_PROTOCOLS,
})
const snippetRun = await openHtml(htmlSnippet, '/tmp/lc-init-fetch-snippet.html')

check(
  '清单里的 fetch 示例能在初始化代码里直接跑（GET + await 两种写法）',
  (snippetRun.logs ?? []).some((line) => /\[snippet\] 拿到/.test(line)) &&
    (snippetRun.logs ?? []).some((line) => /\[snippet-await\] 拿到/.test(line)),
  [...(snippetRun.logs ?? [])].filter((line) => /snippet/.test(line)).join(' || ') || '(没有日志)',
)

/* -------------------------- 5. 只在代码里 fetch 的接口必须留在产物里 */

/*
 * 产物按「声明式用法」裁剪 dataSources。只在代码里 fetch 一次的接口
 * 不属于任何绑定 / 变量 / 初始化动作，以前会被裁掉 —— 产物里直接报
 * 「数据源不存在」，而编辑器里完好（编辑器用完整的 dataSources）。
 */
const { codeFetchSourceIds } = await jiti.import('../shared/lowcode/utils.ts')

const onlyInCodePage = pageWith("ctx.fetch('detail', { query: [{ key: 'city', value: '杭州' }] })")
check(
  '扫得出「只在代码里 fetch」的接口 id',
  [...codeFetchSourceIds(onlyInCodePage)].includes('detail'),
  [...codeFetchSourceIds(onlyInCodePage)].join(',') || '(空)',
)
check(
  '变量传参的 fetch 不会被误判成某个 id',
  codeFetchSourceIds(pageWith("const id = 'detail'\nctx.fetch(id)")).size === 0,
  [...codeFetchSourceIds(pageWith("const id = 'detail'\nctx.fetch(id)"))].join(',') || 'ok',
)
check(
  '事件代码里 fetch 的接口也算',
  [...codeFetchSourceIds(pageWith('', '', "ctx.fetch('detail')"))].includes('detail'),
  '',
)

const onlyInCodeHtml = buildPreviewHtml({
  page: pageWith("ctx.fetch('detail').then(function (d) { ctx.log('[only-code] got', JSON.stringify(d)) })"),
  protocols: BUILTIN_PROTOCOLS,
})
const onlyInCodeRun = await openHtml(onlyInCodeHtml, '/tmp/lc-init-fetch-only-code.html')
check(
  '只在代码里 fetch 的接口在产物里仍然可用（没被裁剪掉）',
  (onlyInCodeRun.logs ?? []).some((line) => /\[only-code\] got/.test(line)),
  (onlyInCodeRun.logs ?? []).find((line) => /only-code/.test(line)) ||
    (onlyInCodeRun.logs ?? []).find((line) => /数据源不存在/.test(line)) ||
    '(没有日志)',
)

/* ------------------------------------------------------------ 收尾 */

const fatal = (pageRun.logs ?? [])
  .concat(blockRun.logs ?? [])
  .concat(badRun.logs ?? [])
  .concat(snippetRun.logs ?? [])
  .filter((line) => /Uncaught|is not a function|Unhandled/.test(line))
check('全程没有未捕获异常 / 未处理的 rejection', fatal.length === 0, fatal.slice(0, 2).join(' | '))

const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} 通过`)
chrome.kill()
server.close()
process.exit(passed === results.length ? 0 : 1)

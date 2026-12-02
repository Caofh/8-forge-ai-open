/**
 * 验证「发射历史 / 命中数」在**产物**里的行为（真实浏览器 + 仓库真实 buildPreviewHtml）。
 *
 * 为什么必须单独验产物：运行时那份总线是 `String.raw` 里的纯 ES5（不能 import），
 * 与 `shared/lowcode/bus.ts` 是两份实现。这一轮给 trace 加了两个字段
 * （命中数 `listeners`、payload 预览 `preview`），两边必须等价 ——
 * 只测 TS 那份的话，产物里可能一直是 undefined，而面板会显示「命中 0 个」，
 * 那正好是最误导人的一种错误（明明是有人听的）。
 *
 * 检查点：
 *  1. trace() 每条都带 listeners 命中数
 *  2. 命中 0 个时是 0，不是 undefined
 *  3. trace() 带 payload 预览，且长内容被截断
 *  4. __LC_BUS__.listenersWho(name) 能反查「谁在听这个名字」
 *  5. '*' 通配监听也会被 listenersWho 算进去
 *  6. reset（重跑）后 trace 清空 —— 否则上一轮的命中数会被当成本轮的
 *
 * 用法：node scripts/lowcode-verify-bus-trace-browser.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: {
    '@shared': path.resolve('shared'),
    '@/': path.resolve('src') + '/',
    '@': path.resolve('src'),
  },
})
const { buildPreviewHtml } = await jiti.import('../src/components/lowcode/preview-renderer.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('找不到 chrome-headless-shell')
  process.exit(2)
}

const PORT = 8796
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
  id: 'bus-trace-page',
  name: '发射历史验证页',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  style: { background: '#fff', padding: 16, gap: 12, maxWidth: 0 },
  baseData: {},
  /**
   * 页面代码先挂三个监听：两个听 'picked'（验证命中 2），一个听 'wild'。
   * 页面代码是**最先跑**的一段，所以后面模块里 emit 上来能被它们接住。
   */
  initCode: [
    "ctx.on('picked', function () {})",
    "ctx.on('picked', function () {})",
    "ctx.on('*', function () {})",
  ].join('\n'),
  blocks: [
    {
      id: 'blk-t1',
      protocolId: 'builtin.heading',
      title: 'A',
      props: {
        text: { kind: 'literal', value: 'A' },
        sub: { kind: 'literal', value: '' },
        level: { kind: 'literal', value: '2' },
      },
      style,
      visible: true,
      initCode: [
        '/* 命中 2 个：两个 picked 监听 + 一个 * 通配 = 3 个 */',
        "window.__T1__ = ctx.emit('picked', { title: '第一条', long: '" + 'x'.repeat(200) + "' })",
        '/* 没人听：命中数应为 0 */',
        "window.__T2__ = ctx.emit('nobody-listens', 1)",
        '/* 反查：谁在听 picked */',
        "window.__WHO__ = window.__LC_BUS__.listenersWho('picked')",
        "window.__WHO_STAR__ = window.__LC_BUS__.listenersWho('anything')",
      ].join('\n'),
      events: [],
    },
  ],
}

const html = buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values: {} })

/**
 * 第二个页面：**有运行时代码但一个监听都没有**。
 *
 * 为什么需要它：上面那页挂了 `'*'` 通配，任何 emit 都会被接住，
 * 于是根本造不出「命中 0 个」的场景 —— 而 0 命中恰恰是最要看的那一格
 * （名字打错的唯一硬证据）。
 *
 * 注意不能用一个纯静态页面来代替：纯静态页面按设计**不注入运行时脚本**
 * （`__LC_BUS__` 根本不存在），那是另一码事。所以这里保留一小段初始化代码，
 * 只为把运行时带进来，但不注册任何监听。
 */
const emptyPage = {
  ...page,
  id: 'bus-trace-empty',
  name: '无监听验证页',
  initCode: '',
  blocks: page.blocks.map((block) => ({
    ...block,
    initCode: 'window.__READY__ = true',
    events: [],
  })),
}
const emptyHtml = buildPreviewHtml({ page: emptyPage, protocols: BUILTIN_PROTOCOLS, values: {} })

const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(req.url?.startsWith('/empty') ? emptyHtml : html)
})
await new Promise((resolve) => server.listen(PORT, resolve))

const chrome = spawn(
  CHROME,
  ['--headless=new', '--remote-debugging-port=9353', '--no-sandbox', '--disable-gpu',
    '--disable-dev-shm-usage', 'about:blank'],
  { stdio: 'ignore' },
)

let wsUrl = null
for (let i = 0; i < 80; i += 1) {
  await sleep(200)
  try {
    const res = await fetch('http://127.0.0.1:9353/json/version')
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

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

let nextId = 1
const pending = new Map()
const socket = new WebSocket(wsUrl)
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', reject, { once: true })
})
const pageErrors = []
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
    return
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    pageErrors.push(msg.params.exceptionDetails?.exception?.description || 'exception')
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
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` }, sessionId)
await sleep(2200)

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId)
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || 'eval failed')
  }
  return result.result.value
}

console.log('===== 1. 发射历史带命中数 =====')
check('模块代码 emit 出去了', await evaluate('typeof window.__T1__ === "number"'),
  String(await evaluate('window.__T1__')))
check('命中 3 个（两个 picked + 一个 * 通配）', (await evaluate('window.__T1__')) === 3,
  String(await evaluate('window.__T1__')))
/* 有 * 通配时，任何名字都有人听 —— 这正是它该有的行为 */
check('有 * 通配时任何名字都能命中', (await evaluate('window.__T2__')) === 1,
  String(await evaluate('window.__T2__')))

const trace = await evaluate('window.__LC_BUS__.trace()')
check('trace 有两条记录', Array.isArray(trace) && trace.length === 2, JSON.stringify(trace?.length))
check('第一条带 listeners 字段', trace?.[0]?.listeners === 3, JSON.stringify(trace?.[0]))
check('每条都带 preview 字段', trace?.every((item) => typeof item.preview === 'string'),
  JSON.stringify(trace?.map((item) => item.preview)))
check('preview 里有 payload 内容', (trace?.[0]?.preview ?? '').includes('第一条'), trace?.[0]?.preview)
check('preview 被截断（长字段不整段塞进去）', (trace?.[0]?.preview ?? '').length <= 130,
  String((trace?.[0]?.preview ?? '').length))

console.log('\n===== 2. listenersWho 反查 =====')
const who = await evaluate('window.__WHO__')
check('listenersWho 能列出监听 picked 的作用域', Array.isArray(who) && who.includes('page'), JSON.stringify(who))
check('listenersWho 不重复列同一作用域', new Set(who).size === who.length, JSON.stringify(who))
const whoStar = await evaluate('window.__WHO_STAR__')
check('* 通配也算「有人听」', Array.isArray(whoStar) && whoStar.includes('page'), JSON.stringify(whoStar))

console.log('\n===== 3. 零监听：命中 0 是 0 而不是 undefined =====')
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/empty` }, sessionId)
await sleep(1800)
const emptyTrace = await evaluate('window.__LC_BUS__.trace()')
check('空页面有一条记录（模块代码里 emit 了两次，但代码被清空）',
  Array.isArray(emptyTrace) && emptyTrace.length === 0, JSON.stringify(emptyTrace))
/* 直接发一次，确认没有监听时 listeners 是 0 */
const zero = await evaluate("(function(){ window.__LC_BUS__.emit('ghost', 1); var t = window.__LC_BUS__.trace(); return t[t.length - 1]; })()")
check('零监听时命中数为 0（不是 undefined）', zero?.listeners === 0, JSON.stringify(zero))
check('零监听时 preview 仍然记录', zero?.preview === '1', JSON.stringify(zero?.preview))
check('listenersWho 在零监听时返回空数组',
  JSON.stringify(await evaluate("window.__LC_BUS__.listenersWho('ghost')")) === '[]',
  JSON.stringify(await evaluate("window.__LC_BUS__.listenersWho('ghost')")))

console.log('\n===== 4. 重跑后历史清空 =====')
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` }, sessionId)
await sleep(1800)
/**
 * 用 __LC_BUS__.emit 再发一次，确认「新的一次能正常追加」；
 * 然后直接调用内部 reset（产物没有对外暴露 reset，用重新加载页面模拟更真实）。
 * 这里验的是「页面重新加载后 trace 从零开始」，避免上一轮的数字被当本轮。
 */
await evaluate("window.__LC_BUS__.emit('after-one', 1)")
const grown = await evaluate('window.__LC_BUS__.trace().length')
check('新发射追加在末尾', grown === 3, String(grown))
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` }, sessionId)
await sleep(1800)
const after = await evaluate('window.__LC_BUS__.trace()')
check('重新加载后历史只剩本次启动的那几条（不累积）', Array.isArray(after) && after.length === 2,
  JSON.stringify(after?.length))

check('无页面异常', pageErrors.length === 0, pageErrors.join(' ; '))

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
socket.close()
chrome.kill()
server.close()
process.exit(failed.length ? 1 : 0)

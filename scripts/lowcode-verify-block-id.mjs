/**
 * 验证两件事在**产物**里的行为（真实浏览器 + 仓库真实实现）：
 *
 *  1. `ctx.block` 能在事件 / 模块初始化代码里拿到「当前模块」；
 *  2. `ctx.var(name, value)` 把变量写进本模块的命名空间，并且本模块的事件里
 *     能像属性变量一样直接当裸变量用。
 *
 * 为什么这两条要单独验：
 *  - `ctx.block.id` 是模块 id 唯一的「代码里正确取法」。用户以前的替代方案是去
 *    JSON 页签抄 UUID 硬编码 —— 复制模块后就指向了别的模块，而症状是「变量写
 *    丢了」，完全不报错，只能靠这种测试兜住。
 *  - `ctx.var` 与属性变量共用一套命名空间，写错合并顺序就会出现「属性把代码
 *    覆盖掉」，而界面上看不出任何差别。
 *
 * 用法：node scripts/lowcode-verify-block-id.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createJiti } from 'jiti'

/**
 * 用 jiti 直载仓库里的 TS 源码 —— 不另写一份渲染实现，
 * 否则测的就不是产物真正跑的那段代码了。
 */
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: {
    '@shared': path.resolve('shared'),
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

const PORT = 8791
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
  id: 'block-id-page',
  name: '模块 id 验证页',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  style: { background: '#fff', padding: 16, gap: 12, maxWidth: 0 },
  baseData: { owner: '运营后台', rows: [{ title: '第一条' }, { title: '第二条' }] },
  initActions: [],
  /* 基座源：静态模块的 items 绑定在这里读，事件里的 ctx.row 也要能取到行 */
  dataSources: [{ id: 'src-base', name: '基座1', kind: 'base', path: '' }],
  blocks: [
    {
      /* A：初始化代码里用 ctx.var 写变量，事件里读它 + 读 ctx.block */
      id: 'blk-a-1111',
      protocolId: 'builtin.list',
      title: 'A 模块',
      protocolId2: 'builtin.list',
      dataMode: 'static',
      initCode: [
        // 初始化代码跑在「初始化注入」之前，所以这里只能读到底稿（baseData）
        'ctx.var("shape", [ctx.page.owner, "second"])',
        'ctx.var("tag", "from-code")',
        '// 也验证代码里能读到 ctx.block',
        'ctx.var("selfId", ctx.block.id)',
      ].join('\n'),
      props: {
        title: { kind: 'literal', value: 'A' },
        items: {
          kind: 'binding',
          sourceId: 'src-base',
          path: 'rows',
          // 属性上也配一个同名变量 tag，用来验证「代码优先」
          global: 'tag',
        },
      },
      style,
      visible: true,
      events: [
        {
          id: 'evt-a',
          target: 'list.row',
          trigger: 'click',
          code: [
            'ctx.toast([',
            '  "shape:" + shape.length,',
            '  "tag:" + tag,',
            '  "self:" + selfId,',
            '  "blockId:" + ctx.block.id,',
            '  "blockTitle:" + ctx.block.title,',
            '  "protocol:" + ctx.block.protocolId,',
            '].join("|"))',
          ].join('\n'),
          enabled: true,
        },
      ],
    },
    {
      /* B：同名 ctx.var —— 必须与 A 互不覆盖（命名空间隔离的另一半） */
      id: 'blk-b-2222',
      protocolId: 'builtin.list',
      title: 'B 模块',
      dataMode: 'static',
      initCode: 'ctx.var("shape", "B 自己的 shape")',
      props: {
        title: { kind: 'literal', value: 'B' },
        items: { kind: 'binding', sourceId: 'src-base', path: 'rows' },
      },
      style,
      visible: true,
      events: [
        {
          id: 'evt-b',
          target: 'list.row',
          trigger: 'click',
          // ctx.var 在事件里也能用：把点到的行写进本模块命名空间
          code: [
            'ctx.var("picked", ctx.row && ctx.row.title)',
            'ctx.toast("shape:" + shape + "|picked:" + (window.__LC_MODULES__["blk-b-2222"].picked || ""))',
          ].join('\n'),
          enabled: true,
        },
      ],
    },
    {
      /* C：没配 initCode 的模块 —— ctx.var 不存在时必须仍然正常工作 */
      id: 'blk-c-3333',
      protocolId: 'builtin.list',
      title: 'C 模块',
      dataMode: 'static',
      props: {
        title: { kind: 'literal', value: 'C' },
        items: { kind: 'binding', sourceId: 'src-base', path: 'rows' },
      },
      style,
      visible: true,
      events: [
        {
          id: 'evt-c',
          target: 'list.row',
          trigger: 'click',
          code: 'ctx.toast("C:" + ctx.block.id + "|" + ctx.block.title)',
          enabled: true,
        },
      ],
    },
  ],
}
/* 初始化动作 / 基座：给 shape 一份数据来源 */
page.initActions = [
  {
    id: 'init-rows',
    key: 'rows',
    value: [{ title: '第一条' }, { title: '第二条' }],
  },
]

const values = {
  'blk-a-1111': { title: 'A', items: [{ title: '第一条' }, { title: '第二条' }], tag: 'from-prop' },
  'blk-b-2222': { title: 'B', items: [{ title: '第一条' }, { title: '第二条' }] },
  'blk-c-3333': { title: 'C', items: [{ title: '第一条' }, { title: '第二条' }] },
}

const html = buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values })

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/* 先做两条纯字符串层面的断言：没配 initCode 就不该带这个字段 */
check('payload 里带了 initCode', html.includes('ctx.var'), '')
check('模块 id 与备注名进了 payload', html.includes('blk-a-1111') && html.includes('A 模块'), '')

const server = createServer((req, res) => {
  if ((req.url || '/') === '/' || (req.url || '').startsWith('/page.html')) {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(html)
    return
  }
  res.statusCode = 404
  res.end('not found')
})
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

/* ------------------------------------------------------------ 浏览器启动 */

const DEBUG_PORT = 9336
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    'about:blank',
  ],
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
    /* 还没起来 */
  }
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
const errors = []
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
    errors.push(msg.params.exceptionDetails?.exception?.description || 'exception')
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
  const result = await send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
  )
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || 'eval failed')
  }
  return result.result.value
}

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/page.html` }, sessionId)
await sleep(1200)

const toast = () => evaluate(`document.getElementById('lc-toast').textContent`)
async function click(blockId, row = 0) {
  await evaluate(`
    document.querySelector('[data-lc-block="${blockId}"] [data-lc-el="list.row"][data-lc-row="${row}"]').click()
  `)
  await sleep(180)
  return toast()
}

console.log('===== A：ctx.var + ctx.block（初始化代码写的变量） =====')
const aToast = await click('blk-a-1111')
check('ctx.var 写的变量在事件里可直接用', aToast.includes('shape:2'), aToast)
check('属性同名时以代码为准', aToast.includes('tag:from-code'), aToast)
check('初始化代码里 ctx.block.id 正确', aToast.includes('self:blk-a-1111'), aToast)
check('事件里 ctx.block.id 正确', aToast.includes('blockId:blk-a-1111'), aToast)
check('ctx.block.title 是模块备注名', aToast.includes('blockTitle:A 模块'), aToast)
check('ctx.block.protocolId 是协议 id', aToast.includes('protocol:builtin.list'), aToast)

console.log('\n===== 命名空间：ctx.var 落在本模块下 =====')
const nsA = await evaluate(`JSON.stringify(Object.keys(window.__LC_MODULES__['blk-a-1111']).sort())`)
check(
  '变量发布到 window.__LC_MODULES__[blockId]',
  nsA.includes('shape') && nsA.includes('tag') && nsA.includes('selfId'),
  nsA,
)

console.log('\n===== B：两个模块同名 ctx.var 互不覆盖 =====')
const bToast = await click('blk-b-2222')
check('B 的 shape 是自己的', bToast.includes('shape:B 自己的 shape'), bToast)
check('事件里 ctx.var 也生效（本模块内）', bToast.includes('picked:第一条'), bToast)
const shapeA = await evaluate(`window.__LC_MODULES__['blk-a-1111'].shape.length`)
const shapeB = await evaluate(`window.__LC_MODULES__['blk-b-2222'].shape`)
check('A 的 shape 未被 B 覆盖', shapeA === 2, `a.length=${shapeA}`)
check('B 的 shape 未被 A 覆盖', shapeB === 'B 自己的 shape', String(shapeB))

console.log('\n===== C：没配 initCode 的模块照常 =====')
const cToast = await click('blk-c-3333')
check('无 initCode 时 ctx.block 仍可用', cToast.includes('C:blk-c-3333|C 模块'), cToast)

check('无页面异常', errors.length === 0, errors.slice(0, 3).join(' ; '))

socket.close()
chrome.kill()
server.close()

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)

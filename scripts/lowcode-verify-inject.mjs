/**
 * 验证本轮三个改动。
 *
 * (1) 试跑的完整响应对外可见
 * (2) 「接口 → 注入基座 → 模块读基座」在产物里真的可用
 *     —— 尤其「全部模块静态」这种最常见的形态
 * (3) 注入的数据在 JS 里的三种读法确实成立（面板提示要给的就是这些）
 *
 * 用法：node scripts/lowcode-verify-inject.mjs
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createJiti } from 'jiti'

globalThis.window = {}

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: { '@shared': path.resolve('shared'), '@': path.resolve('src') },
})
const { ref } = await jiti.import('vue')
const { useLowCodePage } = await jiti.import('../src/composables/lowcode/useLowCodePage.ts')
const { buildPreviewHtml } = await jiti.import('../src/components/lowcode/preview-renderer.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/* ---------------------------------------------------------------- 本地接口 */

const PORT = 8951
const hits = { list: 0 }
const RESPONSE = {
  code: 200,
  data: { list: [{ article_name: '第一篇', article_id: 11 }, { article_name: '第二篇', article_id: 22 }] },
}
const server = createServer((req, res) => {
  hits.list += 1
  res.setHeader('content-type', 'application/json')
  res.setHeader('access-control-allow-origin', '*')
  res.end(JSON.stringify(RESPONSE))
})
await new Promise((r) => server.listen(PORT, '127.0.0.1', r))

const style = {
  width: 'full', align: 'left', marginTop: 0, padding: 0,
  background: 'transparent', radius: 12, border: false,
}
const baseSource = {
  id: 'src-api', name: '接口A', kind: 'http', method: 'GET',
  url: `http://127.0.0.1:${PORT}/list`, headers: {}, path: 'data.list', refreshInterval: 0,
}

/* ------------------------------------ (1) 试跑拿得到完整响应体 */

{
  const raw = await fetch(baseSource.url).then((r) => r.text())
  check('完整响应体能拿到（试跑区就展示它）', raw.includes('"article_id":11'), `${raw.length} 字符`)

  const inspector = readFileSync(new URL('../src/components/lowcode/LowCodeInspector.vue', import.meta.url), 'utf8')
  /*
   * 这两条原本断言的是旧实现（`<pre>` + `prettyRaw`）。响应区已经改成
   * Monaco 视图（行号 + 折叠箭头），所以断言跟着换成新方案的标志：
   *  - 「完整响应」区还在，且用的是 JSON 视图组件；
   *  - 格式化 + 语言判定由该组件自己做（见 LowCodeJsonViewer.vue）。
   * 真实渲染与折叠的验证在 scripts/lowcode-verify-raw-viewer.mjs。
   */
  check('面板提供「完整响应」区', inspector.includes('完整响应'))
  check('响应体交给 JSON 视图组件渲染（可折叠 + 高亮）', inspector.includes('LowCodeJsonViewer'))
  check('折叠标题带大小，便于判断值不值得展开', inspector.includes('function rawSizeLabel'))
  check('取值路径没命中时给出可执行的提示', inspector.includes('在这个响应里取不到内容'))
}

/* ------------------------- (2)(3) 产物：接口注入基座 → 模块与 JS 取用 */

/**
 * 造一份「全部静态模块 + 接口注入基座」的页面 —— 用户截图里正是这个形态：
 * 接口2 → 初始化注入 main2；模块绑「页面基座 / main2」。
 */
function staticOnlyPage() {
  return {
    id: 'p-static', name: 'static', description: '', version: 1,
    baseData: { titleMain: '底稿标题' },
    initActions: [{ id: 'init-1', key: 'main2', sourceId: 'src-api', path: '' }],
    dataSources: [baseSource],
    blocks: [
      {
        id: 'b-list', protocolId: 'builtin.list', title: '列表', dataMode: 'static',
        props: {
          title: { kind: 'literal', value: '列表' },
          items: { kind: 'binding', sourceId: '', path: 'main2' },
        },
        style, visible: true,
      },
      {
        id: 'b-text', protocolId: 'builtin.text', title: '段落', dataMode: 'static',
        props: { text: { kind: 'binding', sourceId: '', path: 'main2[1].article_name' } },
        style, visible: true,
      },
    ],
    style: { background: '#fff', padding: 20, gap: 12 },
    createdAt: '', updatedAt: '',
  }
}

/** 与 `LowCodePanel.previewPage` 同一条路：编辑器先求值，再把结果烘进产物 */
async function bakedValues(page) {
  const pageRef = ref(JSON.parse(JSON.stringify(page)))
  const runtime = useLowCodePage(pageRef)
  await runtime.resolveAll()
  await sleep(600)
  const values = {}
  for (const block of pageRef.value.blocks) values[block.id] = runtime.resolvedProps(block)
  runtime.dispose()
  return values
}

/* -------------------------------------------------- headless chrome 骨架 */

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('找不到 chrome-headless-shell，无法跑产物验证')
  server.close()
  process.exit(2)
}

const DP = 9601
const chrome = spawn(
  CHROME,
  ['--headless=new', `--remote-debugging-port=${DP}`, '--no-sandbox', '--disable-gpu', 'about:blank'],
  { stdio: 'ignore' },
)
let wsUrl = null
for (let i = 0; i < 80; i += 1) {
  await sleep(200)
  try {
    const res = await fetch(`http://127.0.0.1:${DP}/json/version`)
    if (res.ok) { wsUrl = (await res.json()).webSocketDebuggerUrl; break }
  } catch { /* 还没起来 */ }
}
if (!wsUrl) {
  console.error('chrome 未就绪')
  chrome.kill(); server.close(); process.exit(2)
}

let nextId = 1
const pending = new Map()
const socket = new WebSocket(wsUrl)
await new Promise((r) => socket.addEventListener('open', r, { once: true }))
const logs = []
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(msg.error.message))
    else resolve(msg.result)
    return
  }
  if (msg.method === 'Runtime.consoleAPICalled') {
    logs.push(msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' '))
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    logs.push('EXCEPTION: ' + (msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text))
  }
})
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = nextId++
  pending.set(id, { resolve, reject })
  socket.send(JSON.stringify({ id, method, params, sessionId }))
})

async function openArtifact(name, page, values = {}) {
  const html = buildPreviewHtml({
    page: JSON.parse(JSON.stringify(page)),
    protocols: BUILTIN_PROTOCOLS,
    values,
  })
  const file = `/tmp/lc-verify-${name}.html`
  writeFileSync(file, html, 'utf8')
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  await send('Page.navigate', { url: `file://${file}` }, sessionId)
  return { targetId, sessionId, html }
}

async function evaluate(sessionId, expression) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
  return res.result.value
}

/* ---- 2a. 全静态页：产物必须带上运行时、发一次请求、注入进基座 ---- */

{
  hits.list = 0
  const page = staticOnlyPage()
  const values = await bakedValues(page)
  /* 编辑器侧自己也请求了一次（预览时烘静态值），产物里那次要从这里重新计数 */
  const hitsAfterBake = hits.list
  const { targetId, sessionId, html } = await openArtifact('static', page, values)
  check('全静态页的产物带上了运行时脚本', html.includes('__LC_PAGE__'), '')
  await sleep(2500)

  const state = JSON.parse(await evaluate(sessionId, `JSON.stringify({
    rows: [...document.querySelectorAll('[data-lc-el="list.row"]')].map(n => n.textContent.trim()),
    text: (document.querySelector('[data-lc-block="b-text"]') || {}).innerText || '',
    base: window.__LC_BASE__ || null,
  })`))
  const artifactHits = hits.list - hitsAfterBake
  console.log(`      编辑器烘值请求 ${hitsAfterBake} 次，产物自身请求 ${artifactHits} 次`)
  check('全静态页的产物自己也会为「初始化动作引用的接口」发一次请求',
    artifactHits === 1, `实际 ${artifactHits} 次`)
  check('注入结果写到了运行中的基座 main2',
    JSON.stringify(state.base?.main2 ?? null).includes('article_name'), '')
  check('绑基座的静态模块按路径取到注入数据', state.rows.length === 2 && state.rows[0].includes('第一篇'),
    JSON.stringify(state.rows).slice(0, 70))
  check('同一份注入数据能被另一个模块取另一段', state.text.includes('第二篇'), state.text)

  logs.length = 0
  await send('Target.closeTarget', { targetId })
}

/* ---- 2b. 常量注入不该触发联网，也不该把纯静态产物变成可执行页面 ---- */

{
  hits.list = 0
  const page = staticOnlyPage()
  page.initActions = [{ id: 'init-c', key: 'constKey', value: '常量值' }]
  page.dataSources = []
  page.blocks = [{
    id: 'b-text', protocolId: 'builtin.text', title: '段落', dataMode: 'static',
    props: { text: { kind: 'binding', sourceId: '', path: 'constKey' } },
    style, visible: true,
  }]
  const { targetId, html } = await openArtifact('const', page, await bakedValues(page))
  check('纯常量注入页不请求任何接口', hits.list === 0, `实际 ${hits.list} 次`)
  check('纯常量注入页不带运行时（保持「双击就能看」）', !html.includes('__LC_PAGE__'), '')
  await send('Target.closeTarget', { targetId })
}

/* ---- 2c. 动态模块读基座（回归，不能被改坏） ---- */

{
  hits.list = 0
  const page = staticOnlyPage()
  page.blocks.forEach((b) => { b.dataMode = 'dynamic' })
  const { targetId, sessionId } = await openArtifact('dynamic', page)
  await sleep(2500)
  const rows = JSON.parse(await evaluate(sessionId, `JSON.stringify(
    [...document.querySelectorAll('[data-lc-el="list.row"]')].map(n => n.textContent.trim())
  )`))
  check('动态模块读基座有数据（回归）', rows.length === 2 && rows[0].includes('第一篇'),
    JSON.stringify(rows).slice(0, 70))
  await send('Target.closeTarget', { targetId })
}

/* ---- 3. JS 里的三种读法：面板提示给的写法必须真的成立 ---- */

{
  const page = staticOnlyPage()
  page.blocks[0].events = [{
    id: 'evt-1',
    target: 'list.row.title',
    trigger: 'click',
    enabled: true,
    code: [
      'window.__PROBE__ = {',
      '  viaCtxPage: !!(ctx.page && ctx.page.main2),',
      '  viaPageParam: !!(typeof page !== "undefined" && page.main2),',
      '  viaWindowBase: !!(window.__LC_BASE__ && window.__LC_BASE__.main2),',
      '  viaWindowPlain: typeof window.main2,',
      '  viaPayloadBaseData: !!(window.__LC_PAGE__ && window.__LC_PAGE__.baseData.main2),',
      '};',
    ].join('\n'),
  }]
  const { targetId, sessionId } = await openArtifact('jsapi', page, await bakedValues(page))
  await sleep(2500)
  const probe = JSON.parse(await evaluate(sessionId, `(() => {
    const el = document.querySelector('[data-lc-el="list.row.title"]')
    if (el) el.click()
    return JSON.stringify(window.__PROBE__ || null)
  })()`) || 'null')
  check('ctx.page.main2 读得到（事件里的通用写法）', probe?.viaCtxPage === true, JSON.stringify(probe))
  check('事件形参 page.main2 读得到', probe?.viaPageParam === true, '')
  check('window.__LC_BASE__.main2 读得到（控制台核对用）', probe?.viaWindowBase === true, '')
  check('window.main2 是 undefined —— 提示里不该教这种写法', probe?.viaWindowPlain === 'undefined',
    String(probe?.viaWindowPlain))
  check('__LC_PAGE__.baseData 里没有 main2 —— 它只是底稿，不能用来核对注入',
    probe?.viaPayloadBaseData === false, '')
  await send('Target.closeTarget', { targetId })
}

socket.close()
chrome.kill()
server.close()

/* -------------------------------------------------- 面板文案（静态断言） */

{
  const inspector = readFileSync(new URL('../src/components/lowcode/LowCodeInspector.vue', import.meta.url), 'utf8')
  check('面板有「注入的数据在 JS 里怎么用」折叠区',
    inspector.includes('在 JS 里怎么用这些注入的数据'))
  check('提示给的是 ctx.page.xxx 而不是 window.xxx',
    inspector.includes('ctx.page.${key}') && !inspector.includes('`window.${key}`'))
  check('提示里点明 baseData 是底稿、会被同名 key 覆盖',
    inspector.includes('会覆盖底稿'))
}

const failed = results.filter((item) => !item.ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed ? 1 : 0)

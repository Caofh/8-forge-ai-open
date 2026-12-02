/**
 * 验证「内置函数使用方法」提示区（LowCodeCtxApiHelp.vue）。
 *
 * 背景：原来这里是两行灰色长文案（`可用：ctx.set / ctx.get / ...` + 一大段
 * 说明），函数名串成一行，既扫读不了，也分不清哪些是框架内置的。
 * 现在换成「内置」标签 + 分类 chip（改数据 / 读数据 / 变量 / 本模块 /
 * 本地存储 / 调试），点一类只展开这一类，每条一行「签名 + 说明」。
 *
 * 检查点：
 *  1. 有「内置」标签、「函数使用方法」标题、总数；
 *  2. 6 个分类 chip 都在，顺序是「先改数据」，每个 chip 带条数；
 *  3. 默认展开「改数据」，且这一组第一条是 ctx.setProp；
 *  4. 点其它分类能切换内容（读数据 → ctx.get）；
 *  5. 每条都有签名 ctx.* + 非空说明（i18n 漏配会露出来）；
 *  6. 整块高度受控（不把「事件」区块顶出视野）；
 *  7. 保留「ctx.setProp 可改的名字」动态清单；
 *  8. 页面作用域不列 ctx.setProp / ctx.var / ctx.block；
 *  9. 截图存档。
 *
 * 用法：node scripts/lowcode-verify-ctx-api-ui.mjs [http://localhost:5199/]
 */
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const CHROME = path.join(
  homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
if (!existsSync(CHROME)) {
  console.error('找不到 chrome-headless-shell')
  process.exit(2)
}

const PAGE_URL = process.argv[2] || 'http://localhost:5199/'
const DEBUG_PORT = 9491
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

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
  { stdio: ['ignore', 'pipe', 'pipe'] },
)

let wsUrl = null
for (let i = 0; i < 60; i += 1) {
  await sleep(200)
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)
    const list = await res.json()
    const target = list.find((item) => item.type === 'page')
    if (target?.webSocketDebuggerUrl) {
      wsUrl = target.webSocketDebuggerUrl
      break
    }
  } catch {
    /* 还没起来 */
  }
}
if (!wsUrl) {
  console.error('连不上 headless chrome')
  chrome.kill()
  process.exit(2)
}

const ws = new WebSocket(wsUrl)
await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }))

let seq = 0
const pending = new Map()
const pageErrors = []
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data.toString())
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    pageErrors.push(msg.params.exceptionDetails.text)
  }
})

function send(method, params = {}) {
  seq += 1
  const id = seq
  ws.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve) => pending.set(id, resolve))
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  if (result.result?.exceptionDetails) {
    throw new Error(result.result.exceptionDetails.exception?.description || 'eval failed')
  }
  return result.result?.result?.value
}

await send('Page.enable')
await send('Runtime.enable')
/** 视口够高：右栏是长滚动容器，太矮时命中的元素会落到视口外 */
await send('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 1200,
  deviceScaleFactor: 1,
  mobile: false,
})
await send('Page.navigate', { url: PAGE_URL })
await sleep(3500)

/* 进入 AI 低代码 */
await evaluate(`
  (() => {
    const nav = [...document.querySelectorAll('button, a, div')].find(
      (el) => el.textContent?.trim() === 'AI低代码',
    )
    nav?.click()
    return !!nav
  })()
`)
await sleep(1500)

/* 一键生成示例页（先有个可用页面，避免空态分支） */
await evaluate(`document.querySelector('.lc-canvas-sample-btn')?.click()`)
await sleep(2200)

/* 选中第一个模块 → 右栏切到「模块属性」 */
const picked = await evaluate(`
  (() => {
    const block = document.querySelector('.lc-canvas .lc-block')
    if (block) block.click()
    return !!block
  })()
`)
check('选中画布上的第一个模块', picked === true)
await sleep(1400)

check('面板里出现「内置函数」区块', (await evaluate(`!!document.querySelector('.lc-api-doc')`)) === true)

/* ---------------------------------------------------------- 1. 标题与标签 */

const head = await evaluate(`
  (() => {
    const doc = document.querySelector('.lc-api-doc')
    if (!doc) return null
    return {
      badge: doc.querySelector('.lc-api-badge')?.textContent?.trim() ?? '',
      title: doc.querySelector('.lc-api-title')?.textContent?.trim() ?? '',
      count: doc.querySelector('.lc-api-count')?.textContent?.trim() ?? '',
      height: Math.round(doc.getBoundingClientRect().height),
    }
  })()
`)
check('有「内置」标签（标明这些是框架内置函数）', head?.badge === '内置', head?.badge || '')
check('标题是「函数使用方法」', head?.title === '函数使用方法', head?.title || '')
check('标题栏给出函数总数', /^\d+/.test(head?.count ?? ''), head?.count || '')
check(
  '整块高度受控（不把下面的「事件」顶出视野）',
  (head?.height ?? 9999) <= 320,
  `${head?.height}px`,
)

/* ---------------------------------------------------------- 2. 分类 chip */

const tabs = await evaluate(`
  (() => {
    const doc = document.querySelector('.lc-api-doc')
    if (!doc) return []
    return Array.from(doc.querySelectorAll('.lc-api-tab')).map(el => {
      const label = el.cloneNode(true)
      label.querySelector('.lc-api-tab-count')?.remove()
      return {
        label: (label.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        count: (el.querySelector('.lc-api-tab-count')?.textContent ?? '').trim(),
        active: el.classList.contains('is-active'),
      }
    })
  })()
`)

/**
 * 「取数」夹在「本地存储」与「调试」之间：写代码的顺序是
 * 改 / 读数据 → 存中间状态 → 按新参数再要一份数据 → 打印看结果。
 */
const expected = ['改数据', '读数据', '变量', '事件通信', '本模块', '本地存储', '取数', '调试']
const labels = (tabs ?? []).map((tab) => tab.label)
check(
  '按 8 类分组，且顺序是「先改数据」',
  expected.every((name, index) => labels[index] === name),
  labels.join(' / '),
)
check('每个分类 chip 都带条数', (tabs ?? []).every((tab) => /^\d+$/.test(tab.count)), (tabs ?? []).map((t) => t.count).join('/'))
const totalCount = (tabs ?? []).reduce((sum, tab) => sum + Number(tab.count || 0), 0)
/**
 * 18 + 1（取数分类的 ctx.fetch）+ 1（读数据里的 ctx.getVar，只在本模块作用域）：
 * 「本模块变量」是 ctx.var 的读取侧，页面作用域没有它，所以总数是 20。
 */
check('模块作用域共 20 个内置函数', totalCount === 20, String(totalCount))
check('默认选中「改数据」', tabs?.[0]?.active === true, String(tabs?.[0]?.active))

/* ---------------------------------------------------------- 3. 内容正确性 */

const readBody = () => evaluate(`
  (() => {
    const body = document.querySelector('.lc-api-doc .lc-api-body')
    if (!body) return []
    return Array.from(body.querySelectorAll('.lc-api-item')).map(item => ({
      sig: item.querySelector('.lc-api-sig')?.textContent?.trim() ?? '',
      text: item.querySelector('.lc-api-text')?.textContent?.trim() ?? '',
    }))
  })()
`)

const dataItems = await readBody()
check('默认展开「改数据」的 3 条', dataItems?.length === 3, String(dataItems?.length))
check(
  '「改数据」第一条是 ctx.setProp（最常用的入口放最前）',
  dataItems?.[0]?.sig?.startsWith('ctx.setProp') === true,
  dataItems?.[0]?.sig || '',
)
check(
  'ctx.setProp 的说明讲清「只重绘本模块」',
  /本模块|重绘/.test(dataItems?.[0]?.text ?? ''),
  (dataItems?.[0]?.text ?? '').slice(0, 40),
)
check(
  '每条签名都以 ctx. 开头',
  (dataItems ?? []).every((item) => item.sig.startsWith('ctx.')),
  (dataItems ?? []).filter((i) => !i.sig.startsWith('ctx.')).map((i) => i.sig).join(',') || 'ok',
)
check(
  '每条都有说明文字（i18n 没漏配）',
  (dataItems ?? []).every((item) => item.text.length >= 4),
  (dataItems ?? []).filter((i) => i.text.length < 4).map((i) => i.sig).join(',') || 'ok',
)

/* 点「读数据」切内容 */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-api-tab')].find(
      (el) => (el.textContent || '').includes('读数据'),
    )
    tab?.click()
    return !!tab
  })()
`)
await sleep(400)
const readItems = await readBody()
check(
  '点「读数据」切换到 ctx.get / ctx.page / ctx.getVar',
  (readItems ?? []).some((item) => item.sig.startsWith('ctx.get')) &&
    (readItems ?? []).some((item) => item.sig === 'ctx.page') &&
    (readItems ?? []).some((item) => item.sig.startsWith('ctx.getVar')),
  (readItems ?? []).map((i) => i.sig).join(' | '),
)

/* 切回改数据，保持后续截图是默认视图 */
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('.lc-api-tab')].find(
      (el) => (el.textContent || '').includes('改数据'),
    )
    tab?.click()
    return !!tab
  })()
`)
await sleep(300)

/* ---------------------------------------------------------- 4. 动态清单 */

const names = await evaluate(`
  (() => {
    const box = document.querySelector('.lc-api-names')
    if (!box) return null
    return {
      text: box.textContent.replace(/\\s+/g, ' ').trim(),
      chips: Array.from(box.querySelectorAll('.lc-api-chip')).map(el => el.textContent.trim()),
    }
  })()
`)
check(
  '保留「ctx.setProp 可改的名字」动态清单',
  (names?.text ?? '').includes('可改的名字'),
  names?.text?.slice(0, 60) || '',
)
check('清单里带出真实属性/变量名', (names?.chips?.length ?? 0) > 0, (names?.chips ?? []).join(','))

/* ---------------------------------------------------------- 5. 页面作用域过滤 */

await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find(
      (el) => el.textContent?.trim().startsWith('页面设置'),
    )
    tab?.click()
    return !!tab
  })()
`)
await sleep(900)
await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find(
      (el) => el.textContent?.trim() === '页面',
    )
    tab?.click()
    return !!tab
  })()
`)
await sleep(1000)

/* 页面作用域先切到「事件通信」分类：一次只渲染一个分类的条目 */
await evaluate(`
  (() => {
    const doc = Array.from(document.querySelectorAll('.lc-api-doc'))
      .find(el => el.offsetParent !== null)
    const tab = [...(doc?.querySelectorAll('.lc-api-tab') ?? [])].find(
      (el) => (el.textContent ?? '').includes('事件通信'),
    )
    tab?.click()
    return !!tab
  })()
`)
await sleep(500)

const pageScope = await evaluate(`
  (() => {
    const doc = Array.from(document.querySelectorAll('.lc-api-doc'))
      .find(el => el.offsetParent !== null)
    if (!doc) return null
    const tabs = Array.from(doc.querySelectorAll('.lc-api-tab')).map(el => {
      const c = el.cloneNode(true)
      c.querySelector('.lc-api-tab-count')?.remove()
      return { label: (c.textContent ?? '').replace(/\\s+/g, ' ').trim(), count: Number((el.querySelector('.lc-api-tab-count')?.textContent ?? '0').trim()) }
    })
    return {
      tabs,
      total: tabs.reduce((sum, tab) => sum + tab.count, 0),
      sigs: Array.from(doc.querySelectorAll('.lc-api-sig')).map(el => el.textContent.trim()),
    }
  })()
`)
check('页面设置里也有同一套「内置函数」参考', (pageScope?.total ?? 0) > 0, String(pageScope?.total ?? 0))
check(
  '页面作用域少了 setProp 分类的三个模块专属项（19 → 16）',
  pageScope?.total === 16,
  String(pageScope?.total),
)
check(
  '页面作用域不列 ctx.setProp（那时还没有当前模块）',
  !(pageScope?.sigs ?? []).some((sig) => sig.includes('setProp')),
  (pageScope?.sigs ?? []).join(' | '),
)
/**
 * 事件通信是**页面也要有**的：页面代码是最先跑的一段，「模块 emit 上来、
 * 页面 on 接住」正是「不属于任何小模块的整页逻辑」最自然的落点。
 * 所以这一组不能跟着模块专属项一起被过滤掉。
 */
check(
  '页面作用域仍然列出 ctx.emit / ctx.on',
  (pageScope?.sigs ?? []).some((sig) => sig.startsWith('ctx.emit'))
    && (pageScope?.sigs ?? []).some((sig) => sig.startsWith('ctx.on')),
  (pageScope?.sigs ?? []).filter((sig) => sig.includes('ctx.e') || sig.includes('ctx.o')).join(' | '),
)

/* ---------------------------------------------------------- 6. 截图存档 */

await evaluate(`
  (() => {
    const tab = [...document.querySelectorAll('button')].find(
      (el) => el.textContent?.trim() === '模块属性',
    )
    tab?.click()
    const block = document.querySelector('.lc-canvas .lc-block')
    if (block) block.click()
    return true
  })()
`)
await sleep(1200)
await evaluate(`
  (() => {
    const doc = document.querySelector('.lc-api-doc')
    if (doc) doc.scrollIntoView({ block: 'center' })
    return true
  })()
`)
await sleep(600)

const shot = await send('Page.captureScreenshot', { format: 'png' })
if (shot?.result?.data) {
  const dir = path.join(process.cwd(), '.code-review-graph')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'ctx-api-help.png'), Buffer.from(shot.result.data, 'base64'))
  console.log('截图：.code-review-graph/ctx-api-help.png')
}

/* ---------------------------------------------------------- 7. 无异常 */

check('过程中没有页面异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' / '))

const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)

ws.close()
chrome.kill()
process.exit(pass === results.length ? 0 : 1)

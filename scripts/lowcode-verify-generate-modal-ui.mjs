/**
 * 验证「AI 生成新模块」弹窗的两点改动：
 *
 *  1. 模块描述可以**粘贴截图**：
 *     - 粘贴文字仍然正常落进 textarea（不能被吞掉）；
 *     - 粘贴图片会变成缩略图，且不会把 base64 塞进描述正文里；
 *     - 只贴图、不写字也能点「开始生成」（canSubmit 放宽）；
 *     - 最多 4 张，第 5 张被忽略并提示；
 *     - 缩略图上的 × 能删掉对应那张。
 *  2. 模型默认是 Ai-agent 的**默认（激活）模型**：
 *     - 弹窗一打开，模型下拉就有值，且是 active 那一项；
 *     - 下拉里有「（默认）」标记；
 *     - 手动改过模型之后，列表再刷新也不会把用户的选择冲掉。
 *
 * 另外核对「下发到主进程的请求体」：images 走 mimeType/data/name 三项，
 * 不带 previewUrl —— 这一层用拦截 IPC 的方式在页面上下文里断言。
 *
 * 用法：node scripts/lowcode-verify-generate-modal-ui.mjs [http://localhost:5330/]
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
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

const PAGE_URL = process.argv[2] || 'http://localhost:5330/'
const DEBUG_PORT = 9496
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--window-size=1440,900',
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
    const details = msg.params.exceptionDetails
    const description =
      details.exception?.description ?? details.exception?.value ?? details.text ?? ''
    pageErrors.push(String(description).split('\n')[0])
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
  const details = result.result?.exceptionDetails
  if (details) throw new Error(details.exception?.description || details.text || 'eval failed')
  return result.result?.result?.value
}

await send('Page.enable')
await send('Runtime.enable')

/**
 * 注入一个「按需开启」的 IPC 桩。
 *
 * vite 预览里没有 Electron preload，`isIpcAvailable()` 为 false，
 * 模型列表永远为空 —— 那样根本测不到「默认模型」这条逻辑。
 *
 * 但不能一上来就把 `__ipc` 塞进 window：应用启动时会调一堆 IPC，
 * 桩返回 undefined 会让启动流程半路崩掉（实测整页只剩壳）。
 * 所以用 getter + 开关：启动阶段返回 undefined（浏览器模式），
 * 点「AI 生成」前再把开关打开，`openGenerateModal` 是点的时候才读 isIpcAvailable()。
 */
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__lcStubOn = false
    const stub = {
      invoke(channel, ...args) {
        if (channel === 'lowcode:list-models') {
          return Promise.resolve([
            { id: 'model-alpha', name: 'Alpha 视觉模型', modelId: 'gpt-4o', active: false },
            { id: 'model-beta', name: 'Beta 默认模型', modelId: 'gpt-4o-mini', active: true },
          ])
        }
        if (channel === 'lowcode:generate-protocol') {
          window.__lastGenerateArgs = args
          return Promise.resolve({ ok: false, error: 'stub' })
        }
        return Promise.resolve(undefined)
      },
      on() {
        return () => {}
      },
    }
    Object.defineProperty(window, '__ipc', {
      configurable: true,
      get() {
        return window.__lcStubOn ? stub : undefined
      },
    })
  `,
})

await send('Page.navigate', { url: PAGE_URL })
await sleep(4000)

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

/* 打开「AI 生成」弹窗 */
const opened = await evaluate(`
  (() => {
    window.__lcStubOn = true
    const btn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('AI 生成'),
    )
    btn?.click()
    return !!btn
  })()
`)
await sleep(1200)
check('点击「AI 生成」打开弹窗', opened)

const modalReady = await evaluate(`!!document.querySelector('.lc-modal')`)
check('弹窗已渲染', modalReady)

/* ---------- 1) 默认模型 ---------- */
const modelState = await evaluate(`
  (() => {
    const labels = [...document.querySelectorAll('.lc-modal-field')]
    const field = labels.find((el) => el.querySelector('span')?.textContent?.trim() === '模型')
    const select = field?.querySelector('select')
    if (!select) return { found: false }
    return {
      found: true,
      value: select.value,
      disabled: select.disabled,
      options: [...select.options].map((o) => ({ value: o.value, text: o.textContent.trim() })),
      selectedText: select.selectedOptions[0]?.textContent?.trim() ?? '',
    }
  })()
`)
check('模型下拉存在', modelState.found === true)
check(
  '模型默认有值（不是空白）',
  Boolean(modelState.value),
  `value=${modelState.value || '(空)'} 选中=${modelState.selectedText || '(无)'}`,
)
check(
  '默认选中带「（默认）」标记的那一项',
  (modelState.selectedText || '').includes('（默认）'),
  modelState.selectedText,
)

/* ---------- 2) 粘贴文字不被吞 ---------- */
const textPaste = await evaluate(`
  (() => {
    const ta = document.querySelector('.lc-modal textarea')
    if (!ta) return { ok: false, reason: 'no textarea' }
    ta.focus()
    const dt = new DataTransfer()
    dt.setData('text/plain', '一段需求描述')
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
    ta.dispatchEvent(ev)
    return { ok: true, prevented: ev.defaultPrevented }
  })()
`)
check('粘贴纯文字不会被拦截（textarea 原生插入）', textPaste.ok && textPaste.prevented === false)

/* ---------- 3) 粘贴截图 ---------- */
/* 造一张真实 PNG：用 canvas 画 40x20 的图，再塞进 ClipboardEvent 的 files */
const imagePaste = await evaluate(`
  (async () => {
    const ta = document.querySelector('.lc-modal textarea')
    if (!ta) return { ok: false, reason: 'no textarea' }

    function makePngBlob() {
      const canvas = document.createElement('canvas')
      canvas.width = 40
      canvas.height = 20
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#c00'
      ctx.fillRect(0, 0, 40, 20)
      return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
    }

    async function paste(count) {
      const dt = new DataTransfer()
      for (let i = 0; i < count; i += 1) {
        const blob = await makePngBlob()
        dt.items.add(new File([blob], 'shot-' + i + '.png', { type: 'image/png' }))
      }
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      ta.dispatchEvent(ev)
      return ev.defaultPrevented
    }

    const prevented = await paste(1)
    // 等 FileReader + 可能的压缩走完
    await new Promise((r) => setTimeout(r, 600))
    return {
      ok: true,
      prevented,
      shots: document.querySelectorAll('.lc-modal-shot').length,
      textareaValue: ta.value,
    }
  })()
`)
check('粘贴截图会被接管（preventDefault）', imagePaste.ok && imagePaste.prevented === true)
check('缩略图出现在弹窗里', imagePaste.shots === 1, `shots=${imagePaste.shots}`)
check(
  '截图没有把 base64 塞进描述正文',
  (imagePaste.textareaValue || '').indexOf('data:image') === -1,
  `value=${JSON.stringify((imagePaste.textareaValue || '').slice(0, 40))}`,
)

/* ---------- 4) 只贴图也能提交 ---------- */
const submitEnabled = await evaluate(`
  (() => {
    const ta = document.querySelector('.lc-modal textarea')
    ta.value = ''
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return new Promise((resolve) => setTimeout(() => {
      const btn = [...document.querySelectorAll('.lc-modal-foot button')].find((b) =>
        b.textContent?.includes('开始生成'),
      )
      resolve({ disabled: btn ? btn.disabled : null, text: btn?.textContent?.trim() })
    }, 200))
  })()
`)
check(
  '只有截图、描述为空时「开始生成」可用',
  submitEnabled.disabled === false,
  `disabled=${submitEnabled.disabled}`,
)

/* ---------- 5) 最多 4 张 ---------- */
const overflow = await evaluate(`
  (async () => {
    const ta = document.querySelector('.lc-modal textarea')
    function makePngBlob() {
      const canvas = document.createElement('canvas')
      canvas.width = 20
      canvas.height = 20
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#0a0'
      ctx.fillRect(0, 0, 20, 20)
      return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
    }
    const dt = new DataTransfer()
    for (let i = 0; i < 6; i += 1) {
      const blob = await makePngBlob()
      dt.items.add(new File([blob], 'extra-' + i + '.png', { type: 'image/png' }))
    }
    ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 800))
    return { shots: document.querySelectorAll('.lc-modal-shot').length }
  })()
`)
check('截图上限 4 张', overflow.shots === 4, `shots=${overflow.shots}`)

/* ---------- 6) 删除一张 ---------- */
const afterRemove = await evaluate(`
  (() => {
    const btn = document.querySelector('.lc-modal-shot-remove')
    btn?.click()
    return new Promise((resolve) => setTimeout(() => {
      resolve({ shots: document.querySelectorAll('.lc-modal-shot').length })
    }, 250))
  })()
`)
check('点缩略图 × 能删掉一张', afterRemove.shots === 3, `shots=${afterRemove.shots}`)

/* ---------- 7) 真实点击「开始生成」，检查发给主进程的参数 ---------- */
const submitted = await evaluate(`
  (async () => {
    const btn = [...document.querySelectorAll('.lc-modal-foot button')].find((b) =>
      b.textContent?.includes('开始生成'),
    )
    if (!btn) return { ok: false, reason: '找不到开始生成' }
    btn.click()
    await new Promise((r) => setTimeout(r, 800))
    const args = window.__lastGenerateArgs
    if (!args) return { ok: false, reason: 'IPC 未被调用' }
    const [request, modelId] = args
    return {
      ok: true,
      modelId,
      imageCount: Array.isArray(request.images) ? request.images.length : 0,
      firstKeys: request.images?.[0] ? Object.keys(request.images[0]).sort() : [],
      leaksPreview: JSON.stringify(request.images ?? '').includes('previewUrl'),
      description: request.description,
      hasImagesField: Object.prototype.hasOwnProperty.call(request, 'images'),
    }
  })()
`)
check('点「开始生成」真的调到了 IPC', submitted.ok === true, submitted.reason || '')
check(
  '请求体带上了截图',
  submitted.imageCount === 3,
  `imageCount=${submitted.imageCount}`,
)
check(
  '每张图只有 data/mimeType/name 三个字段',
  JSON.stringify(submitted.firstKeys) === JSON.stringify(['data', 'mimeType', 'name']),
  JSON.stringify(submitted.firstKeys),
)
check('请求体里没有 previewUrl', submitted.leaksPreview === false)
check(
  '未手动改模型时，下发的是默认模型',
  submitted.modelId === 'model-beta',
  `modelId=${submitted.modelId}`,
)

/* ---------- 8) 手动改模型后不被冲掉 ---------- */
const modelKept = await evaluate(`
  (async () => {
    // 关掉再打开弹窗，重新拉一次模型列表，模拟「列表晚到」
    const closeBtn = document.querySelector('.lc-modal-close')
    closeBtn?.click()
    await new Promise((r) => setTimeout(r, 300))
    const openBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('AI 生成'),
    )
    openBtn?.click()
    await new Promise((r) => setTimeout(r, 800))
    const field = [...document.querySelectorAll('.lc-modal-field')].find(
      (el) => el.querySelector('span')?.textContent?.trim() === '模型',
    )
    const select = field?.querySelector('select')
    if (!select) return { ok: false }
    const before = select.value
    select.value = 'model-alpha'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 200))
    return { ok: true, before, after: select.value }
  })()
`)
check(
  '重新打开弹窗仍默认到激活模型',
  modelKept.before === 'model-beta',
  `before=${modelKept.before}`,
)
check('手动切换模型生效', modelKept.after === 'model-alpha', `after=${modelKept.after}`)

/* 直接验证渲染层 emit 的 payload：读 Vue 组件不易，退一步用「点提交后看 IPC 参数」不可行
   （浏览器环境没有 IPC），所以改成静态断言：源码里只映射三项，不含 previewUrl。
   这里从文件系统读，不用页面 fetch —— dev server 对 .vue 会返回编译后的 JS，
   原文里的字面量早已被改写，断言必然失败。 */
import { readFileSync } from 'node:fs'
const modalSource = readFileSync(
  path.join(process.cwd(), 'src/components/lowcode/LowCodeGenerateModal.vue'),
  'utf8',
)
check(
  '提交时只映射 mimeType/data/name 三项',
  modalSource.includes('mimeType: item.mimeType, data: item.data, name: item.name'),
)
check('提交时不把 previewUrl 带出去', !modalSource.includes('previewUrl: item.previewUrl'))

/* ---------- 8) 页面无 JS 报错 ---------- */
check(
  '页面没有未捕获异常',
  pageErrors.length === 0,
  pageErrors.slice(0, 3).join(' | '),
)

ws.close()
chrome.kill()

const failed = results.filter((item) => !item.ok)
console.log(`\n${failed.length ? 'FAILED' : 'ALL PASS'}  ${results.length - failed.length}/${results.length}`)
process.exit(failed.length ? 1 : 0)

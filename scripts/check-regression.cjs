// 回归：验证本次两处改动。
//   1. 限速器：手动滚动速率被压住，且不误拦带 FORG 标记的自动滚动
//   2. 停止限速后滚动恢复正常
// 用法：npx electron scripts/check-regression.cjs
const { app, BrowserWindow } = require('electron')
const { execFile, execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

/** 把 limiter.ts 编成临时 CJS 并加载。 */
function loadLimiterModule() {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'limiter-reg-'))
  const outFile = path.join(outDir, 'limiter.cjs')
  execFileSync(
    'npx',
    [
      'esbuild',
      'electron/screenshot/native/limiter.ts',
      '--bundle',
      '--platform=node',
      '--format=cjs',
      '--external:electron',
      `--outfile=${outFile}`,
      '--log-level=error',
    ],
    { cwd: process.cwd() },
  )
  return require(outFile)
}

const PAGE =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(
    '<body style="margin:0"><div style="height:800000px;background:linear-gradient(#fff,#000,#fff,#000)"></div></body>',
  )

function magicInject(n, px, withMagic) {
  const script = `ObjC.import('CoreGraphics')
function run(argv) {
  var n = Number(argv[0]), px = Number(argv[1]), magic = Number(argv[2]), withMagic = Number(argv[3])
  for (var i = 0; i < n; i++) {
    var e = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitPixel, 1, -px)
    if (withMagic) $.CGEventSetIntegerValueField(e, $.kCGEventSourceUserData, magic)
    $.CGEventPost($.kCGHIDEventTap, e)
    delay(0.01)
  }
  return 'ok'
}`
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', script, String(n), String(px), String(0x464f5247), withMagic ? '1' : '0'],
      () => resolve(),
    )
  })
}

function warp(x, y) {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', `ObjC.import('CoreGraphics'); $.CGWarpMouseCursorPosition({x:${x}, y:${y}}); 'ok'`],
      () => resolve(),
    )
  })
}

async function ensureFocus(win) {
  for (let i = 0; i < 10; i += 1) {
    win.show()
    win.focus()
    app.focus({ steal: true })
    await new Promise((r) => setTimeout(r, 200))
    if (await win.webContents.executeJavaScript('document.hasFocus()')) return true
  }
  return false
}

/**
 * 反复测量并取「有效样本里的最大值」。
 *
 * 注入的滚轮只投递给**前台**窗口，而前台随时可能被别的 App 抢走 —— 被抢走的那次
 * 位移就是 0，属于测量假象。多试几次取最大值能稳定地拿回真实位移：
 * 只要有一次落到我们窗口上，就能看出「限速有没有生效」。
 */
async function measureBest(win, n, px, withMagic, attempts = 3) {
  let best = { moved: 0, focused: false }
  for (let i = 0; i < attempts; i += 1) {
    const one = await measure(win, n, px, withMagic)
    if (one.moved > best.moved) best = one
    if (best.moved > 0 && best.focused) break
    await new Promise((r) => setTimeout(r, 200))
  }
  return best
}

async function measure(win, n, px, withMagic) {
  const focused = await ensureFocus(win)
  await win.webContents.executeJavaScript('window.scrollTo(0,0)')
  await new Promise((r) => setTimeout(r, 250))
  const before = await win.webContents.executeJavaScript('Math.round(window.scrollY)')
  await magicInject(n, px, withMagic)
  await new Promise((r) => setTimeout(r, 700))
  const after = await win.webContents.executeJavaScript('Math.round(window.scrollY)')
  return { moved: after - before, focused }
}

async function run() {
  const mod = loadLimiterModule()
  const win = new BrowserWindow({ x: 320, y: 240, width: 600, height: 500, show: true })
  await win.loadURL(PAGE)
  await new Promise((r) => setTimeout(r, 700))
  const [wx, wy] = win.getPosition()
  await warp(wx + 300, wy + 250)

  const RATE = Number(process.env.RATE || 1000)
  const BURST = Number(process.env.BURST || 400)
  const N = 20
  const PX = 120

  let base = await measureBest(win, N, PX, false)
  console.log(`1. 不限速     注入 ${N * PX}px → 实际 ${base.moved}px`)
  console.log(`   启动限速器 ${RATE}px/s burst=${BURST}px → ${await mod.startScrollLimiter(RATE, BURST)}`)

  const limited = await measureBest(win, N, PX, false)
  console.log(`2. 限速中     注入 ${N * PX}px → 实际 ${limited.moved}px（应显著小于基线）`)

  const ours = await measureBest(win, N, PX, true)
  console.log(`3. 带 FORG 标记 注入 ${N * PX}px → 实际 ${ours.moved}px（应≈${N * PX}，自动滚动不被误拦）`)

  mod.stopScrollLimiter()
  await new Promise((r) => setTimeout(r, 700))
  const restored = await measureBest(win, N, PX, false)
  console.log(`4. 停止后     注入 ${N * PX}px → 实际 ${restored.moved}px（应恢复到基线量级）`)

  const ok1 = limited.moved < base.moved * 0.5
  const ok2 = ours.moved >= N * PX * 0.9
  const ok3 = restored.moved >= base.moved * 0.5

  console.log(`\n判定：限速生效=${ok1 ? '✓' : '✗'}  自动滚动豁免=${ok2 ? '✓' : '✗'}  停止后恢复=${ok3 ? '✓' : '✗'}`)

  await win.destroy()
  app.quit()
}

app.whenReady().then(() => {
  run().catch((e) => {
    console.error('failed:', e && e.message)
    app.quit()
  })
})

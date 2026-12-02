import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'

/**
 * CLI 历史记录查看器（claudecode-history-viewer）
 *
 * 由主进程 spawn 子进程执行 `npx -y claudecode-history-viewer`（不占用 CLI 终端会话），
 * 启动完成后把查看器地址回传给渲染层（在右侧浏览器标签页中打开）。
 *
 * 关键点：
 * - 通过 `NO_OPEN_BROWSER=1` 关闭查看器自身的系统浏览器自动打开，改由应用内打开；
 * - 端口占用时自动向后找一个可用端口，避免 `EADDRINUSE` 直接退出；
 * - 就绪判定走 `/api/health` 轮询，子进程提前退出时返回其真实错误输出。
 */

/** 查看器包名（npx 拉取）。 */
const CLI_HISTORY_VIEWER_PACKAGE = 'claudecode-history-viewer'
/** 查看器默认端口（与包内 config.yaml 保持一致）。 */
const DEFAULT_PORT = 3747
/** 端口冲突时最多向后尝试的次数。 */
const PORT_SCAN_RANGE = 20
/** 首次启动需要 npx 下载依赖，就绪超时给足余量。 */
const READY_TIMEOUT_MS = 120_000
/** 就绪轮询间隔。 */
const READY_POLL_INTERVAL_MS = 400
/** 与 electron/bridge/handlers/app.ts 中一致的 POSIX 环境前缀（补全 nvm 等工具路径）。 */
const POSIX_PROFILE_PREFIX =
  'source ~/.zshrc >/dev/null 2>&1 || true; source ~/.bash_profile >/dev/null 2>&1 || true; '

export interface OpenCliHistoryViewerOptions {
  /** 子进程工作目录（默认用户主目录）。 */
  cwd?: string
  /** 界面语言，透传给查看器（zh / en）。 */
  language?: 'zh' | 'en'
}

export interface OpenCliHistoryViewerResult {
  ok: boolean
  /** 查看器地址（ok 为 true 时返回）。 */
  url?: string
  /** 实际使用的端口。 */
  port?: number
  /** true 表示复用了已在运行的查看器进程，未重新拉起。 */
  alreadyRunning?: boolean
  error?: string
}

interface RunningViewer {
  child: ChildProcess
  url: string
  port: number
}

let runningViewer: RunningViewer | null = null
let startingViewer: Promise<OpenCliHistoryViewerResult> | null = null
let registeredCleanup = false

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** 查看器是否仍在运行（子进程已退出或已被杀则视为未运行）。 */
function isViewerAlive(viewer: RunningViewer) {
  return viewer.child.exitCode === null && viewer.child.signalCode === null && !viewer.child.killed
}

/** 探测指定端口上是否为可用的查看器服务。 */
async function probeHealth(port: number, timeoutMs = 1200) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return false
    const data = (await response.json()) as { ok?: boolean } | null
    return data?.ok === true
  } catch {
    return false
  }
}

/** 从默认端口开始向后找一个「既无服务监听、也未被占用」的可用端口。 */
async function findAvailablePort(): Promise<number> {
  for (let offset = 0; offset < PORT_SCAN_RANGE; offset += 1) {
    const port = DEFAULT_PORT + offset
    // 已有查看器在监听 → 直接复用该端口。
    if (await probeHealth(port, 600)) return port
    const available = await new Promise<boolean>((resolve) => {
      const probe = spawn('/bin/zsh', ['-lc', `nc -z 127.0.0.1 ${port}`], { stdio: 'ignore' })
      probe.once('error', () => resolve(false))
      probe.once('close', (code) => resolve(code !== 0))
    })
    if (available) return port
  }
  return DEFAULT_PORT
}

function killViewerProcess(child: ChildProcess) {
  try {
    if (process.platform !== 'win32' && child.pid) {
      process.kill(-child.pid, 'SIGTERM')
    } else {
      child.kill('SIGTERM')
    }
  } catch {
    /* ignore */
  }
}

/** 等待查看器就绪：轮询健康检查，子进程提前退出或超时则返回失败原因。 */
async function waitForReady(
  child: ChildProcess,
  port: number,
  output: () => string,
): Promise<OpenCliHistoryViewerResult> {
  const startedAt = Date.now()
  let exited: { code: number | null } | null = null
  child.once('exit', (code) => {
    exited = { code }
  })

  while (Date.now() - startedAt < READY_TIMEOUT_MS) {
    if (exited) {
      const current = exited as { code: number | null }
      const detail = output().trim()
      return {
        ok: false,
        error: detail || `claudecode-history-viewer exited with code ${current.code ?? 'unknown'}`,
      }
    }
    if (await probeHealth(port)) {
      return { ok: true, url: `http://127.0.0.1:${port}`, port }
    }
    await delay(READY_POLL_INTERVAL_MS)
  }

  return { ok: false, error: `claudecode-history-viewer start timeout (${READY_TIMEOUT_MS}ms)` }
}

async function startViewer(options: OpenCliHistoryViewerOptions): Promise<OpenCliHistoryViewerResult> {
  const port = await findAvailablePort()
  // 端口上已有查看器服务（例如用户此前手动启动过）→ 直接复用，不再拉起第二个进程。
  if (await probeHealth(port, 1200)) {
    return { ok: true, url: `http://127.0.0.1:${port}`, port, alreadyRunning: true }
  }

  const args = [
    '-y',
    CLI_HISTORY_VIEWER_PACKAGE,
    '--port',
    String(port),
  ]
  if (options.language) args.push('--language', options.language)
  const command = `npx ${args.join(' ')}`

  let recentOutput = ''
  const collectOutput = (chunk: Buffer) => {
    const text = chunk.toString()
    recentOutput = `${recentOutput}${text}`.slice(-4000)
    for (const line of text.split('\n')) {
      if (line.trim()) console.log(`[cli-history-viewer] ${line.trim()}`)
    }
  }

  const child = spawn('/bin/zsh', ['-lc', `${POSIX_PROFILE_PREFIX}${command}`], {
    cwd: options.cwd?.trim() || app.getPath('home'),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    env: {
      ...process.env,
      SHELL: '/bin/zsh',
      // 关闭查看器自身的浏览器自动打开，改由应用内标签页打开。
      NO_OPEN_BROWSER: '1',
    },
  })

  child.stdout?.on('data', collectOutput)
  child.stderr?.on('data', collectOutput)

  const result = await new Promise<OpenCliHistoryViewerResult>((resolve) => {
    child.once('error', (error) => {
      resolve({ ok: false, error: error.message })
    })
    void waitForReady(child, port, () => recentOutput).then(resolve)
  })

  if (!result.ok) {
    killViewerProcess(child)
    return result
  }

  // 就绪后脱离父进程，使其在应用退出后仍可保留（由 dispose 主动回收）。
  child.unref()
  const viewer: RunningViewer = { child, url: result.url!, port: result.port! }
  runningViewer = viewer
  child.once('exit', () => {
    if (runningViewer === viewer) runningViewer = null
  })
  return result
}

/**
 * 打开 CLI 历史记录查看器：已有存活进程则复用，否则 spawn 子进程执行
 * `npx -y claudecode-history-viewer` 并等待其就绪。
 */
export function openCliHistoryViewer(
  options: OpenCliHistoryViewerOptions = {},
): Promise<OpenCliHistoryViewerResult> {
  registerCleanup()

  if (runningViewer && isViewerAlive(runningViewer)) {
    return probeHealth(runningViewer.port).then((healthy) => {
      if (healthy) {
        return {
          ok: true,
          url: runningViewer!.url,
          port: runningViewer!.port,
          alreadyRunning: true,
        } satisfies OpenCliHistoryViewerResult
      }
      runningViewer = null
      return startViewerOnce(options)
    })
  }

  return startViewerOnce(options)
}

/** 并发点击时只拉起一次子进程，后续调用复用同一个启动 Promise。 */
function startViewerOnce(options: OpenCliHistoryViewerOptions) {
  if (startingViewer) return startingViewer
  startingViewer = startViewer(options).finally(() => {
    startingViewer = null
  })
  return startingViewer
}

/** 应用退出时回收由本模块拉起的查看器子进程。 */
export function disposeCliHistoryViewer() {
  if (!runningViewer) return
  const viewer = runningViewer
  runningViewer = null
  killViewerProcess(viewer.child)
}

function registerCleanup() {
  if (registeredCleanup) return
  registeredCleanup = true
  app.on('before-quit', () => disposeCliHistoryViewer())
}

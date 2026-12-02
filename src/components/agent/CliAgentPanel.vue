<script lang="ts">
/**
 * 共享的 CLI 会话缓存（模块级，跨组件实例共享）。
 * 用于在「切换项目 / 会话 / 模式」后，切回时恢复已存活的 CLI 进程与终端内容，
 * 避免每次切回都重新初始化 CLI（codex/claude 会再次弹出更新提示等）。
 */
interface CliAgentSessionCacheEntry {
  terminalId: string | null
  buffer: string
  /**
   * 切走瞬间的「终端画面快照」（SerializeAddon 序列化出的绝对状态转义序列）。
   * 不能再用 buffer（原始输出字节流）还原画面：那是按切走时的终端尺寸生成的增量转义序列
   * （相对光标移动、局部重绘），尺寸/光标位置一变就会错行、叠字。
   */
  snapshot?: string
  /** 生成快照时的终端列数（还原时需先对齐，避免旧尺寸内容出现折行错位）。 */
  snapshotCols?: number
  /** 生成快照时的终端行数。 */
  snapshotRows?: number
  lastActiveAt: number
  rootPath: string
  /** 该 PTY 进程是否仍存活。进程退出时置为 false。 */
  live: boolean
}
const cliAgentSessionCache = new Map<string, CliAgentSessionCacheEntry>()
const CLI_AGENT_SESSION_CACHE_MAX = 4
function cliAgentNow() {
  return Date.now()
}
</script>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SerializeAddon } from '@xterm/addon-serialize'
import '@xterm/xterm/css/xterm.css'
import { bridge } from '@/bridge'
import type { CoreAgentMode } from '@shared/agents/types'

const props = defineProps<{
  rootPath: string
  mode: CoreAgentMode
  /** 当前项目 ID（用于 CLI 命令历史归属到项目）。 */
  projectId?: string
  /** 缓存 key：用于在切换项目/会话后恢复已存活的 CLI 进程与终端内容。缺省用 rootPath 派生。 */
  cacheKey?: string
  /**
   * 面板是否可见。主会话侧为一会话一个常驻终端（参考右侧终端标签页方案），
   * 切换会话只切换可见性，因此需要感知可见性变化以重新对齐尺寸并重绘。
   */
  active?: boolean
}>()

const { t } = useI18n({ useScope: 'global' })

const CLI_COMMANDS: Record<CoreAgentMode, { bin: string; title: string } | null> = {
  '8-forge-ai': null,
  'codex-cli': { bin: 'codex', title: 'Codex CLI' },
  'claude-cli': { bin: 'claude', title: 'Claude Code CLI' },
}

const terminalHost = ref<HTMLElement | null>(null)
const status = ref<'loading' | 'running' | 'idle' | 'exited' | 'error'>('loading')
const error = ref('')
const restarting = ref(false)

let terminal: Terminal | null = null
let fitAddon: FitAddon | null = null
let serializeAddon: SerializeAddon | null = null
let resizeObserver: ResizeObserver | null = null
let fitFrame = 0
let fitTimeout = 0
/** 最近一次已同步给 PTY 的尺寸，避免重复 resize 引发 SIGWINCH 抖动（TUI 反复重绘导致残影/错行）。 */
let lastSyncedCols = 0
let lastSyncedRows = 0
let terminalId: string | null = null
let unsubscribeOutput: (() => void) | null = null
let unsubscribeExit: (() => void) | null = null
let dataDisposable: { dispose: () => void } | null = null
let restartToken = 0
let startedCommand = false
let shellReady = false
let lastOutputAt = 0
let silentTimer = 0
let cliStartedAt = 0
// 当前实例已附加的会话 key 与累积的终端内容（用于跨次缓存恢复）。
let currentKey = ''
let currentBuffer = ''
/** 面板不可见时被推迟的启动/重启：重新可见后补执行（避免后台会话各自创建 CLI 进程）。 */
let deferredStart = false
/** 被推迟的启动是否为「强制重启」（例如切换运行模式），补执行时要保留该语义。 */
let forcePendingRestart = false

/** 面板当前是否可见。未传 active（例如子会话 CLI 面板）时视为始终可见，保持原有行为。 */
function isPanelVisible() {
  return props.active === undefined ? true : props.active === true
}

/** 关闭并清空缓存中的某个 key（用于回收最久未使用会话时释放底层 PTY）。 */
function closeCachedTerminal(key: string) {
  const entry = cliAgentSessionCache.get(key)
  if (!entry) return
  cliAgentSessionCache.delete(key)
  if (entry.terminalId) {
    void bridge.terminal.close(entry.terminalId).catch(() => undefined)
  }
}

/** 回收最久未使用的缓存会话，避免无限膨胀（并释放其底层 PTY）。 */
function evictOldestCache() {
  if (cliAgentSessionCache.size <= CLI_AGENT_SESSION_CACHE_MAX) return
  let oldestKey = ''
  let oldestAt = Number.POSITIVE_INFINITY
  for (const [key, entry] of cliAgentSessionCache.entries()) {
    if (entry.lastActiveAt < oldestAt) {
      oldestAt = entry.lastActiveAt
      oldestKey = key
    }
  }
  if (oldestKey) closeCachedTerminal(oldestKey)
}

/** 生成当前终端画面的绝对状态快照（用于切回时无损还原画面）。 */
function captureTerminalSnapshot() {
  if (!terminal || !serializeAddon) return null
  try {
    // 不排除 alt buffer：claude / codex 这类 TUI 是全屏程序（运行在备用缓冲区），
    // 只有把「当前可见屏幕 + 终端模式」一起序列化，切回后画面才与切走前一致。
    // 限制 scrollback 行数：快照要覆盖切走瞬间的画面，但没必要序列化上万行历史（切换会更慢）。
    return {
      data: serializeAddon.serialize({ scrollback: 1200 }),
      cols: terminal.cols,
      rows: terminal.rows,
    }
  } catch {
    return null
  }
}

/**
 * 用画面快照还原终端（替代此前「回放原始输出字节流」的做法）。
 * 旧做法有三个致命问题：500k 截断会切断转义序列、增量转义序列依赖原尺寸与光标位置、
 * 备用缓冲区（TUI）无法靠重放增量序列复原，最终表现为切回后错行叠字。
 */
function restoreTerminalFromCache(entry: CliAgentSessionCacheEntry) {
  if (!terminal) return
  const term = terminal
  term.reset()
  try {
    // 先对齐到快照生成时的尺寸再写入，避免旧尺寸内容折行错位；
    // 写入完成后再 fit 回当前容器尺寸（尺寸确实变化时会通知 PTY，触发 TUI 重绘）。
    if (entry.snapshotCols && entry.snapshotRows) {
      term.resize(entry.snapshotCols, entry.snapshotRows)
    }
    if (entry.snapshot) {
      term.write(entry.snapshot, () => {
        if (terminal !== term) return
        term.focus()
        scheduleFitTerminal(0)
        // 容器此前可能处于隐藏状态（组件保活但被父级 v-if/v-show 隐藏），
        // 回到可见后强制重绘一次，确保渲染层与还原后的画面一致。
        window.requestAnimationFrame(() => {
          if (terminal !== term) return
          if (!terminalHost.value?.offsetParent) return
          term.refresh(0, term.rows - 1)
        })
      })
      return
    }
    // 兜底：老缓存项没有快照时才回放缓冲（可能不完美）。
    term.writeln(entry.buffer)
  } catch {
    term.writeln(entry.buffer)
  }
  term.focus()
  scheduleFitTerminal(80)
}

/** 把「当前实例正在使用的会话」按其真实 key 写回缓存，保持进程存活，便于后续回切复用。 */
function flushCurrentSessionToCache() {
  if (!currentKey || !terminalId) return
  const snapshot = captureTerminalSnapshot()
  cliAgentSessionCache.set(currentKey, {
    terminalId,
    buffer: currentBuffer,
    snapshot: snapshot?.data,
    snapshotCols: snapshot?.cols,
    snapshotRows: snapshot?.rows,
    lastActiveAt: cliAgentNow(),
    rootPath: props.rootPath,
    live: true,
  })
  evictOldestCache()
}

function sessionCacheKey() {
  const base = props.cacheKey?.trim() || props.rootPath
  // 缓存 key 必须带上运行模式：codex-cli 与 claude-cli 的终端进程互不通用，
  // 若共用一个 key，切换模式时会命中另一模式的缓存会话，导致终端不重启（表现为“切了没反应”）。
  return `${props.mode}::${base}`
}

function cacheEntry() {
  const key = sessionCacheKey()
  return cliAgentSessionCache.get(key) ?? null
}

function writeCacheEntry(entry: CliAgentSessionCacheEntry) {
  const key = sessionCacheKey()
  if (!key) return
  cliAgentSessionCache.set(key, entry)
  evictOldestCache()
}

function delay(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function cliMeta() {
  return CLI_COMMANDS[props.mode] ?? CLI_COMMANDS['codex-cli']!
}

function terminalTheme() {
  return {
    background: '#1f1b16',
    foreground: '#ede7dc',
    cursor: '#d7b98f',
    selectionBackground: '#7a5f3d66',
    black: '#1f1b16',
    red: '#ff7a70',
    green: '#9fd275',
    yellow: '#e6c26a',
    blue: '#82aaff',
    magenta: '#c792ea',
    cyan: '#89ddff',
    white: '#ede7dc',
    brightBlack: '#7f7669',
    brightRed: '#ff9a92',
    brightGreen: '#b8e986',
    brightYellow: '#f4d57e',
    brightBlue: '#9dbbff',
    brightMagenta: '#d8a8ff',
    brightCyan: '#a4e8ff',
    brightWhite: '#fff8ec',
  }
}

function fitTerminal() {
  const host = terminalHost.value
  if (!terminal || !fitAddon || !host) return
  if (!host.offsetParent || host.clientWidth <= 0 || host.clientHeight <= 0) return
  const nextDimensions = fitAddon.proposeDimensions()
  if (!nextDimensions) return
  try {
    terminal.resize(nextDimensions.cols, nextDimensions.rows)
  } catch {
    return
  }
  // 仅在尺寸真正变化时才通知 PTY：重复的 resize 会让前台 TUI 收到多余 SIGWINCH，
  // 触发一轮又一轮重绘，切回瞬间容易看到半帧内容（表现为错行/残影）。
  if (terminalId) {
    if (terminal.cols === lastSyncedCols && terminal.rows === lastSyncedRows) return
    lastSyncedCols = terminal.cols
    lastSyncedRows = terminal.rows
    void bridge.terminal.resize(terminalId, terminal.cols, terminal.rows).catch(() => undefined)
  }
}

function scheduleFitTerminal(delay = 0) {
  if (fitFrame) window.cancelAnimationFrame(fitFrame)
  if (fitTimeout) {
    window.clearTimeout(fitTimeout)
    fitTimeout = 0
  }
  const run = () => {
    fitFrame = window.requestAnimationFrame(() => {
      fitFrame = window.requestAnimationFrame(() => {
        fitFrame = 0
        fitTerminal()
      })
    })
  }
  if (delay > 0) {
    fitTimeout = window.setTimeout(() => {
      fitTimeout = 0
      run()
    }, delay)
    return
  }
  run()
}

async function closeTerminalSession() {
  const id = terminalId
  terminalId = null
  if (id) {
    await bridge.terminal.close(id).catch(() => undefined)
  }
}

/** 在组件卸载/切换时，把当前存活会话写入缓存并以「不清杀进程」的方式脱离绑定。 */
async function detachCurrentSession() {
  flushCurrentSessionToCache()
  terminalId = null
  currentKey = ''
  currentBuffer = ''
}

async function startTerminal(options: { force?: boolean } = {}) {
  const token = ++restartToken
  // 面板不可见（当前会话不是它）时一律推迟启动：常驻面板只在真正展示时启动终端，
  // 否则每次切换会话都会让所有历史会话各拉起一个 CLI 进程。
  // 重新可见后由 handlePanelBecameActive 补执行；若届时已有存活缓存，仍会复用进程 + 快照还原画面。
  if (!isPanelVisible()) {
    // 隐藏面板一律推迟启动：既避免后台会话各自拉起 CLI 进程，
    // 也避免在没有可见容器时把一个已缓存会话“半绑定”（切回时无法正确还原画面）。
    deferredStart = true
    forcePendingRestart = Boolean(options.force)
    return
  }
  deferredStart = false
  forcePendingRestart = false
  const key = sessionCacheKey()
  // 切换到不同的 key（项目/会话）时，先把「当前正在使用的会话」写回缓存并保持其进程存活，
  // 供切回时复用，避免每次切回都重新初始化 CLI（codex 会再次弹更新提示）。
  // 仅当非「强制重启」且确实切换了 key 时执行。
  if (options.force) {
    // 强制重启：当前会话马上会被关闭，先从缓存中移除它的记录，
    // 否则缓存里会残留一条 live=true 但进程已死的记录，导致下次切回时命中死终端（表现为“没反应”）。
    if (currentKey && cliAgentSessionCache.get(currentKey)?.terminalId === terminalId) {
      cliAgentSessionCache.delete(currentKey)
    }
  } else if (currentKey && currentKey !== key) {
    flushCurrentSessionToCache()
    // 脱离旧终端绑定：它已写回缓存并保活，不能再由本实例关闭。
    terminalId = null
    currentBuffer = ''
  }
  // 若存在仍存活的缓存会话，优先复用，避免重新初始化 CLI（codex 会再次弹更新提示）。
  // 除非用户主动点击「重启」（force），才强制重建。
  const cached = key && !options.force ? cacheEntry() : null
  if (cached?.terminalId && cached.live) {
    // 切换到已缓存的可恢复会话。当前若仍持有其它（已被缓存保活的）旧终端引用，直接脱离即可，无需关闭。
    currentKey = key
    currentBuffer = cached.buffer
    terminalId = cached.terminalId
    status.value = 'running'
    error.value = ''
    shellReady = true
    startedCommand = true
    cliStartedAt = cliAgentNow()
    // 写回存活时间戳；用画面快照还原终端内容（而非回放原始输出流）。
    cached.lastActiveAt = cliAgentNow()
    restoreTerminalFromCache(cached)
    return
  }

  // 面板本身仍绑定着「同一 key」的存活进程时直接复用，不要关掉重建。
  // 典型场景：从 CLI 模式项目切到默认模式（8-forge-ai）项目再切回来——
  // 隐藏期间只推迟启动、不写回缓存，回到可见时 key 与 currentKey 相同且缓存里没有记录，
  // 若继续走下面的 closeTerminalSession() 会把仍然存活的 CLI 关掉并重新初始化。
  if (!options.force && key === currentKey && terminalId) {
    status.value = 'running'
    error.value = ''
    shellReady = true
    startedCommand = true
    // 尺寸在隐藏期间可能已不同步，重算一次并整屏重绘，保证显示层与进程一致。
    lastSyncedCols = 0
    lastSyncedRows = 0
    scheduleFitTerminal(60)
    return
  }

  await closeTerminalSession()
  status.value = 'loading'
  error.value = ''
  terminal?.reset()
  startedCommand = false
  shellReady = false
  cliStartedAt = 0
  currentKey = key
  currentBuffer = ''
  await nextTick()
  fitTerminal()

  try {
    const session = await bridge.terminal.create({
      cwd: props.rootPath,
      cols: terminal?.cols ?? 80,
      rows: terminal?.rows ?? 24,
    })
    if (token !== restartToken) {
      // 本次启动已被后续的模式切换 / 重启取代：关闭刚创建的 PTY，
      // 否则会遗留下没人管理的孤儿 CLI 进程（反复切换会越积越多，拖慢甚至卡死应用）。
      await bridge.terminal.close(session.id).catch(() => undefined)
      return
    }
    terminalId = session.id
    status.value = 'running'
    terminal?.clear()
    terminal?.focus()
    // 新会话的初始尺寸交给 fit 统一同步，避免与创建时的 cols/rows 重复下发。
    lastSyncedCols = 0
    lastSyncedRows = 0
    // 在本机终端内启动 CLI（与手动执行命令一致）。
    scheduleFitTerminal(80)
    const { bin } = cliMeta()
    // 记录 CLI 启动时刻，供 writePrompt 判断是否已进入可输入的 REPL。
    cliStartedAt = Date.now()
    await bridge.terminal.write(session.id, `${bin}\r`).catch(() => undefined)
    startedCommand = true
    if (token === restartToken) {
      status.value = 'running'
    }
  } catch (err) {
    if (token !== restartToken) return
    status.value = 'error'
    error.value = err instanceof Error ? err.message : String(err)
    terminal?.writeln(`\r\n${error.value}`)
  }
}

function createTerminalInstance() {
  if (terminal || !terminalHost.value) return

  terminal = new Terminal({
    cursorBlink: true,
    convertEol: true,
    fontFamily: 'SFMono-Regular, Consolas, Menlo, Monaco, monospace',
    fontSize: 13,
    lineHeight: 1.42,
    scrollback: 5000,
    allowProposedApi: false,
    theme: terminalTheme(),
  })
  fitAddon = new FitAddon()
  terminal.loadAddon(fitAddon)
  // 序列化插件：用于「切走时给画面拍快照、切回时还原」，避免回放原始输出流造成错乱。
  serializeAddon = new SerializeAddon()
  terminal.loadAddon(serializeAddon)
  terminal.open(terminalHost.value)
  fitTerminal()

  dataDisposable = terminal.onData((data) => {
    const id = terminalId
    if (!id) return
    // 直接键入终端（允许用户操作 TUI 方向键/翻页等）
    void bridge.terminal.write(id, data)
  })
}

/**
 * 向当前 CLI 终端提交一行内容（文本 + 回车），供提示词与内置命令共用。
 * 实测：codex/claude 的 TUI 对“文本 + 回车”合并的【单次】写入，回车极易落在渲染重建间隙被吞；
 * 而“先写文本、稍候再单独回车”更接近真实键盘输入，提交成功率更高。
 * 因此拆成两次写入，中间留出渲染回显的时间。
 */
async function submitTerminalLine(id: string, content: string) {
  await bridge.terminal.write(id, content)
  await delay(130)
  if (terminalId !== id) return
  await bridge.terminal.write(id, '\r')
  // 兜底：若上面回车未能提交（TUI 仍在处理渲染），稍候再补发一次回车。
  // 即便第一次已提交，多送一个回车也只是在会话里产生一个空行，无副作用；若未提交则能补救。
  await delay(300)
  if (terminalId === id) await bridge.terminal.write(id, '\r')
}

/** 由外部完整 composer（附件/常用提示词等能力）生成的一段提示词，写入 CLI 终端并回车执行。 */
async function writePrompt(text: string) {
  // 等待 CLI 真正进入可输入的 REPL。codex/claude 这类 TUI 启动时有一段很长的加载动画（spinner），
  // 期间会持续输出转义序列，若此时写入，回车会被并入闪屏/加载动画被吞掉，导致“回显但不执行”。
  // 用更宽松的超时等待加载结束，再开始输入。
  await waitForShellReady(15000)
  const id = terminalId
  if (!id) return
  const content = text.trim()
  if (!content) return
  await submitTerminalLine(id, content)
}

/** 基于 CLI 输出静默期判定它是否已进入可输入的 REPL。 */
function scheduleShellReadyCheck(silenceWindow = 1500) {
  if (shellReady || startedCommand === false) return
  if (silentTimer) window.clearTimeout(silentTimer)
  silentTimer = window.setTimeout(() => {
    silentTimer = 0
    // 只有看到过输出，并且在此期间没有再收到新的输出，才认为就绪。
    if (shellReady || startedCommand === false) return
    const silenceMs = Date.now() - lastOutputAt
    if (status.value === 'exited' || status.value === 'error') return
    if (lastOutputAt > 0 && silenceMs >= silenceWindow) {
      shellReady = true
    } else {
      scheduleShellReadyCheck(silenceWindow)
    }
  }, silenceWindow)
}

/** 等待 CLI 进程真正进入可输入的 REPL（基于输出静默期判定就绪）。 */
async function waitForShellReady(timeoutMs = 15000): Promise<boolean> {
  // status 已变为 'exited'/'error' 说明进程已结束，无需再等待。
  const currentStatus = status.value
  if (currentStatus === 'exited' || currentStatus === 'error') return false
  if (shellReady) return true
  const startedAt = Date.now()
  // 静默期检测窗口：只要 CLI 有输出且随后一段时间没有新输出，就认为它就绪。
  const silenceWindow = 1800
  // 启动下限：codex/claude 这类 TUI 在启动完成的“第一次输出”后往往还会继续打印提示，
  // 过早发送会因回车落入初始化阶段被吞。至少等待一个安全窗口再判定。
  const minStartupMs = 1600
  while (Date.now() - startedAt < timeoutMs) {
    if (shellReady) return true
    // 每次循环读取最新状态（reactive ref 重新求值），并在退出/出错时提前返回。
    const latest = status.value
    if (latest === 'exited' || latest === 'error') return false
    // 基于输出静默期直接判定就绪：有输出且最近一段时间无新输出，且已过启动下限。
    const elapsed = Date.now() - cliStartedAt
    if (
      lastOutputAt > 0 &&
      Date.now() - lastOutputAt >= silenceWindow &&
      elapsed >= minStartupMs
    ) {
      shellReady = true
      return true
    }
    await delay(140)
  }
  return shellReady
}

async function restart() {
  if (restarting.value) return
  restarting.value = true
  try {
    // 手动重启：强制重建 CLI 进程（跳过缓存复用）。
    await startTerminal({ force: true })
  } finally {
    restarting.value = false
  }
}

function statusLabel() {
  if (status.value === 'loading') return t('agent.cliAgentStarting')
  if (status.value === 'running') return t('agent.cliAgentRunning')
  if (status.value === 'idle') return t('agent.cliAgentIdle')
  if (status.value === 'exited') return t('agent.cliAgentExited')
  if (status.value === 'error') return t('agent.cliAgentError')
  return ''
}

// ---------------------------------------------------------------------------
// CLI 历史记录入口：仅抛出事件，由父组件（AgentPanel）走主进程 spawn 子进程打开查看器
// ---------------------------------------------------------------------------
const emit = defineEmits<{
  /** 点击「历史记录」按钮：请求打开 CLI 历史记录查看器。 */
  (event: 'history'): void
}>()

function handleCliHistoryClick() {
  emit('history')
}

/**
 * 窗口/标签页重新可见时（用户切出去再切回来），
 * 强制重算尺寸并整屏重绘一次：隐藏期间 rAF 被节流，渲染层与缓冲区容易不一致（残影/错行）。
 */
function handleWindowResume() {
  if (document.hidden) return
  lastSyncedCols = 0
  lastSyncedRows = 0
  scheduleFitTerminal(60)
  window.requestAnimationFrame(() => {
    if (!terminal) return
    terminal.refresh(0, terminal.rows - 1)
  })
}

/**
 * 面板从隐藏切回可见（主会话侧一个会话一个常驻终端，切换会话只切 v-show）。
 * v-show 隐藏期间容器尺寸不参与布局，rAF 也被节流，因此重新可见时必须：
 * 1）重算尺寸（必要时同步给 PTY，让 TUI 按新宽度重绘）；2）整屏重绘一次。
 * 注意：终端实例与 PTY 全程保活，这里只做“显示层对齐”，不重建、不还原快照。
 */
function handlePanelBecameActive() {
  if (document.hidden) return
  // 之前因面板不可见而被推迟的启动/重启（含切换运行模式后的强制重启），在可见时补执行。
  if (deferredStart) {
    deferredStart = false
    void startTerminal(forcePendingRestart ? { force: true } : {})
    forcePendingRestart = false
    return
  }
  lastSyncedCols = 0
  lastSyncedRows = 0
  scheduleFitTerminal(60)
  window.requestAnimationFrame(() => {
    if (!terminal) return
    if (!terminalHost.value?.offsetParent) return
    terminal.refresh(0, terminal.rows - 1)
  })
}

/** 面板被销毁时回收其终端进程与缓存记录（主会话按会话常驻，删除/归档会话时调用）。 */
async function disposeSessionTerminal() {
  const key = currentKey || sessionCacheKey()
  const cached = key ? cliAgentSessionCache.get(key) : undefined
  // 缓存里可能还留着同一会话的进程（隐藏面板被写回缓存保活时），需要一并回收，避免孤儿 CLI 进程。
  const cachedTerminalId = cached?.terminalId ?? null
  if (key && cached) cliAgentSessionCache.delete(key)
  const ownTerminalId = terminalId
  await closeTerminalSession()
  if (cachedTerminalId && cachedTerminalId !== ownTerminalId) {
    await bridge.terminal.close(cachedTerminalId).catch(() => undefined)
  }
  // 清空实例与会话/缓存的关联：随后组件卸载时不会再把它当“存活会话”保留在缓存里，
  // 否则删除/归档会话后仍会留下无人管理的 CLI 进程。
  currentKey = ''
  currentBuffer = ''
}

defineExpose({
  writePrompt,
  disposeSessionTerminal,
  focusTerminal: handlePanelBecameActive,
})

onMounted(() => {
  createTerminalInstance()
  if (terminalHost.value) {
    resizeObserver = new ResizeObserver(() => scheduleFitTerminal(120))
    resizeObserver.observe(terminalHost.value)
  }
  window.addEventListener('focus', handleWindowResume)
  document.addEventListener('visibilitychange', handleWindowResume)
  unsubscribeOutput = bridge.terminal.onOutput((event) => {
    if (event.id === terminalId) {
      lastOutputAt = Date.now()
      // 累积输出到当前 key 的缓存缓冲，供切换后恢复终端内容。
      currentBuffer = currentBuffer + event.data
      if (currentBuffer.length > 500_000) {
        currentBuffer = currentBuffer.slice(-500_000)
      }
      // 首次看到 CLI 输出后，启动静默期检测：一旦输出停止一段时间就认为它就绪。
      scheduleShellReadyCheck(1800)
      terminal?.write(event.data, () => {
        const buffer = terminal?.buffer.active
        if (!buffer) return
        // 仅当距离底部 10 行以内时才自动滚动，避免影响用户向上自由预览内容。
        if (buffer.baseY - buffer.viewportY <= 1) {
          terminal?.scrollToBottom()
        }
      })
    }
  })
  unsubscribeExit = bridge.terminal.onExit((event) => {
    if (event.id !== terminalId) return
    // 进程退出：把缓存标记为不可复用，并清空当前 key 的存活记录。
    const key = currentKey
    const cached = key ? cliAgentSessionCache.get(key) : undefined
    if (cached?.terminalId === event.id) {
      cached.live = false
    }
    terminalId = null
    currentKey = ''
    currentBuffer = ''
    status.value = 'exited'
    terminal?.writeln(`\r\n${event.code === null
      ? t('agent.projectSideTerminalExitedLine')
      : t('agent.projectSideTerminalExitedWithCode', { code: event.code })}`)
  })
  void startTerminal()
})

// 会话 key（模式 + 会话 key / 项目根路径）变化时切换 CLI 终端：
// - 切换运行模式（codex-cli / claude-cli）：两个 CLI 进程互不通用，强制重启以跳过缓存复用；
// - 切换会话 / 项目根路径：把旧会话写回缓存保活，并复用目标会话仍存活的 CLI 进程；
//   目标会话没有存活进程时（例如新建会话）才真正重新初始化 CLI。
let lastMode: CoreAgentMode = props.mode
watch(
  () => sessionCacheKey(),
  async () => {
    if (props.mode === '8-forge-ai') return
    const modeChanged = props.mode !== lastMode
    lastMode = props.mode
    await nextTick()
    await startTerminal(modeChanged ? { force: true } : {})
  },
)

// 常驻面板重新可见时只做显示层对齐（重算尺寸 + 整屏重绘），不重建终端、不还原快照。
watch(
  () => props.active,
  (active) => {
    if (active !== true) return
    void nextTick(() => handlePanelBecameActive())
  },
)

onBeforeUnmount(() => {
  if (fitFrame) {
    window.cancelAnimationFrame(fitFrame)
    fitFrame = 0
  }
  if (fitTimeout) {
    window.clearTimeout(fitTimeout)
    fitTimeout = 0
  }
  if (silentTimer) {
    window.clearTimeout(silentTimer)
    silentTimer = 0
  }
  resizeObserver?.disconnect()
  resizeObserver = null
  window.removeEventListener('focus', handleWindowResume)
  document.removeEventListener('visibilitychange', handleWindowResume)
  dataDisposable?.dispose()
  unsubscribeOutput?.()
  unsubscribeExit?.()
  // 卸载时保留仍存活的 CLI 进程到缓存，便于回切时复用；仅当无缓存 key 时才真正关闭。
  if (currentKey && terminalId) {
    void detachCurrentSession()
  } else {
    void closeTerminalSession()
  }
  terminal?.dispose()
  terminal = null
  fitAddon = null
})
</script>

<template>
  <section class="cli-agent-panel" :data-status="status">
    <header class="cli-agent-header">
      <div class="cli-agent-head-left">
        <span class="cli-agent-title">{{ cliMeta().title }}</span>
        <span class="cli-agent-cmd">{{ cliMeta().bin }}</span>
      </div>
      <div class="cli-agent-head-right">
        <span class="cli-agent-select" :title="cliMeta().title">{{ cliMeta().title }}</span>
        <span class="cli-agent-status" :class="status">
          <span class="cli-agent-status-dot" aria-hidden="true"></span>
          <span>{{ statusLabel() }}</span>
        </span>
        <button
          type="button"
          class="cli-agent-history-btn"
          :title="t('agent.cliAgentHistory')"
          @click="handleCliHistoryClick"
        >
          {{ t('agent.cliAgentHistory') }}
        </button>
        <button
          type="button"
          class="cli-agent-restart"
          :disabled="restarting || status === 'loading'"
          @click="restart"
        >
          {{ restarting ? t('agent.cliAgentRestarting') : t('agent.cliAgentRestart') }}
        </button>
      </div>
    </header>

    <div class="cli-agent-terminal-wrap">
      <div v-if="status === 'loading'" class="cli-agent-overlay">
        {{ t('agent.cliAgentStarting') }}
      </div>
      <div v-else-if="error" class="cli-agent-overlay error">{{ error }}</div>
      <div ref="terminalHost" class="cli-agent-terminal"></div>
    </div>

  </section>
</template>

<style scoped>
.cli-agent-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  height: 100%;
  box-sizing: border-box;
  padding: 12px 16px 14px;
  gap: 10px;
  background: linear-gradient(180deg, rgba(255, 252, 246, 0.76), rgba(247, 240, 229, 0.54));
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
}

.cli-agent-header {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.52rem 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.82);
  box-shadow: 0 6px 16px rgba(91, 63, 37, 0.05);
}

.cli-agent-head-left {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  min-width: 0;
}

.cli-agent-title {
  font-size: 15px;
  font-weight: 850;
  color: var(--text-heading);
  white-space: nowrap;
}

.cli-agent-cmd {
  padding: 0.12rem 0.42rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 800;
}

.cli-agent-head-right {
  display: flex;
  align-items: center;
  gap: 0.55rem;
}

.cli-agent-select {
  min-width: 0;
  padding: 0.3rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.9);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 800;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cli-agent-status {
  display: inline-flex;
  align-items: center;
  gap: 0.34rem;
  padding: 0.3rem 0.62rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.88);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 850;
  white-space: nowrap;
}

.cli-agent-status-dot {
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 999px;
  background: #b8956a;
}

.cli-agent-status.running .cli-agent-status-dot,
.cli-agent-status.idle .cli-agent-status-dot {
  background: #4d9a6a;
  box-shadow: 0 0 0 0 rgba(77, 154, 106, 0.4);
  animation: cli-status-pulse 2s ease-in-out infinite;
}

.cli-agent-status.error .cli-agent-status-dot {
  background: var(--danger);
}

.cli-agent-status.exited .cli-agent-status-dot {
  background: var(--text-faint);
}

.cli-agent-restart {
  min-height: 1.9rem;
  padding: 0 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 999px;
  background: linear-gradient(145deg, #fffaf3, #f7ecdd);
  color: var(--primary-hover);
  font-size: 12px;
  font-weight: 850;
  box-shadow: var(--shadow-raised-sm);
}

.cli-agent-restart:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.42);
  background: #fff;
}

.cli-agent-restart:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.cli-agent-history-btn {
  min-height: 1.9rem;
  padding: 0 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 999px;
  background: linear-gradient(145deg, #fffaf3, #f7ecdd);
  color: var(--primary-hover);
  font-size: 12px;
  font-weight: 850;
  box-shadow: var(--shadow-raised-sm);
  box-sizing: border-box;
}

.cli-agent-history-btn:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.42);
  background: #fff;
}

.cli-agent-terminal-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  border: 1px solid rgba(67, 51, 34, 0.26);
  border-radius: 10px;
  background: #1f1b16;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.06),
    0 14px 32px rgba(55, 42, 28, 0.16);
}

.cli-agent-terminal {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  box-sizing: border-box;
  padding: 10px;
  overflow: hidden;
}

.cli-agent-terminal :deep(.xterm) {
  width: 100%;
  height: 100%;
  box-sizing: border-box;
}

.cli-agent-terminal :deep(.xterm-viewport) {
  background: transparent !important;
}

.cli-agent-overlay {
  position: absolute;
  top: 0.9rem;
  left: 1rem;
  z-index: 2;
  padding: 0.24rem 0.46rem;
  border-radius: 8px;
  background: rgba(31, 27, 22, 0.82);
  color: rgba(237, 231, 220, 0.74);
  font-size: 12px;
  font-weight: 700;
  pointer-events: none;
}

.cli-agent-overlay.error {
  color: #ffb0a8;
}

@keyframes cli-status-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(77, 154, 106, 0.4);
  }
  50% {
    box-shadow: 0 0 0 0.32rem rgba(77, 154, 106, 0);
  }
}
</style>

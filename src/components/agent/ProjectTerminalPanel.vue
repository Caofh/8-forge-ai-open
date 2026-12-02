<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { bridge } from '@/bridge'

const props = defineProps<{
  rootPath: string
  active: boolean
  cacheKey?: string
  aiControlled?: boolean
}>()

const emit = defineEmits<{
  'request-search': []
}>()

interface TerminalSearchMatch {
  row: number
  col: number
}

interface TerminalSearchResult {
  count: number
  index: number
}

const { t } = useI18n({ useScope: 'global' })
const isMacPlatform = /Mac|iPhone|iPad|iPod/i.test(navigator.platform)
const terminalCopyShortcut = isMacPlatform ? '⌘C' : 'Ctrl+C'

const terminalHost = ref<HTMLElement | null>(null)
const terminalId = ref<string | null>(null)
const status = ref<'loading' | 'running' | 'exited' | 'error'>('loading')
const error = ref('')

let terminal: Terminal | null = null
let fitAddon: FitAddon | null = null
let resizeObserver: ResizeObserver | null = null
let fitFrame = 0
let fitTimeout = 0
let unsubscribeOutput: (() => void) | null = null
let unsubscribeExit: (() => void) | null = null
let dataDisposable: { dispose: () => void } | null = null
const terminalSearchMatches = ref<TerminalSearchMatch[]>([])
const terminalSearchIndex = ref(-1)
const terminalContextMenu = ref({ visible: false, left: 0, top: 0 })
let terminalLastSearchQuery = ''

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

function writeClipboardFallback(text: string) {
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  document.body.appendChild(textarea)
  textarea.select()
  const copied = document.execCommand('copy')
  textarea.remove()
  if (!copied) throw new Error('Failed to copy terminal selection')
}

async function copyTerminalSelection() {
  const selection = terminal?.getSelection() ?? ''
  if (!selection) return false

  try {
    await navigator.clipboard.writeText(selection)
  } catch {
    writeClipboardFallback(selection)
  }
  return true
}

function closeTerminalContextMenu() {
  terminalContextMenu.value.visible = false
}

function openTerminalContextMenu(event: MouseEvent) {
  closeTerminalContextMenu()
  if (!terminal?.hasSelection()) return
  event.preventDefault()

  const menuWidth = 136
  const menuHeight = 42
  terminalContextMenu.value = {
    visible: true,
    left: Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8)),
    top: Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8)),
  }
}

async function copyTerminalSelectionFromMenu() {
  closeTerminalContextMenu()
  await copyTerminalSelection().catch(() => undefined)
  terminal?.focus()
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
  terminal.open(terminalHost.value)
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true

    const key = event.key.toLowerCase()
    if (key === 'f' && (event.metaKey || event.ctrlKey)) {
      emit('request-search')
      return false
    }
    const copyModifierPressed = isMacPlatform ? event.metaKey : event.ctrlKey
    if (key === 'c' && copyModifierPressed && terminal?.hasSelection()) {
      void copyTerminalSelection().catch(() => undefined)
      return false
    }
    return true
  })
  fitTerminal({ allowShrinkRows: true })
  terminal.focus()

  dataDisposable = terminal.onData((data) => {
    const id = terminalId.value
    if (id) void bridge.terminal.write(id, data)
  })
}

function fitTerminal(options: { allowShrinkRows?: boolean } = {}) {
  const host = terminalHost.value
  if (!terminal || !fitAddon || !host || !props.active) return
  if (!host.offsetParent || host.clientWidth <= 0 || host.clientHeight <= 0) return

  const previousCols = terminal.cols
  const previousRows = terminal.rows
  const nextDimensions = fitAddon.proposeDimensions()
  if (!nextDimensions) return

  // if (!options.allowShrinkRows && nextDimensions.rows < previousRows) {
  //   return
  // }
  // if (nextDimensions.cols === previousCols && nextDimensions.rows === previousRows) {
  //   return
  // }

  try {
    terminal.resize(nextDimensions.cols, nextDimensions.rows)
  } catch {
    return
  }

  const id = terminalId.value
  if (id) {
    void bridge.terminal.resize(id, terminal.cols, terminal.rows).catch(() => undefined)
  }
}

function scheduleFitTerminal(options: { allowShrinkRows?: boolean; delay?: number } = {}) {
  if (fitFrame) window.cancelAnimationFrame(fitFrame)
  if (fitTimeout) {
    window.clearTimeout(fitTimeout)
    fitTimeout = 0
  }
  const delay = options.delay ?? 0
  const run = () => {
    console.log('fitTerminal')
    fitFrame = window.requestAnimationFrame(() => {
      fitFrame = window.requestAnimationFrame(() => {
        fitFrame = 0
        fitTerminal(options)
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

function focusTerminal() {
  closeTerminalContextMenu()
  terminal?.focus()
}

function handleDocumentPointerDown(event: PointerEvent) {
  const target = event.target
  if (target instanceof Element && target.closest('.terminal-context-menu')) return
  closeTerminalContextMenu()
}

function collectTerminalSearchMatches(query: string): TerminalSearchMatch[] {
  if (!terminal || !query) return []
  const buffer = terminal.buffer.active
  const lowerQuery = query.toLowerCase()
  const matches: TerminalSearchMatch[] = []
  for (let row = 0; row < buffer.length; row += 1) {
    const line = buffer.getLine(row)
    const text = line?.translateToString(true) ?? ''
    if (!text) continue
    const lowerText = text.toLowerCase()
    let col = lowerText.indexOf(lowerQuery)
    while (col >= 0) {
      matches.push({ row, col })
      col = lowerText.indexOf(lowerQuery, col + Math.max(1, lowerQuery.length))
    }
  }
  return matches
}

function revealTerminalSearchMatch(match: TerminalSearchMatch, query: string) {
  if (!terminal) return
  terminal.scrollToLine(match.row)
  terminal.select(match.col, match.row, query.length)
}

function search(query: string, direction: 'next' | 'previous' = 'next'): TerminalSearchResult {
  const normalized = query.trim()
  if (!terminal || !normalized) {
    terminalSearchMatches.value = []
    terminalSearchIndex.value = -1
    terminal?.clearSelection()
    return { count: 0, index: -1 }
  }

  const queryChanged = normalized.toLowerCase() !== terminalLastSearchQuery.toLowerCase()
  const matches = collectTerminalSearchMatches(normalized)
  terminalLastSearchQuery = normalized
  terminalSearchMatches.value = matches
  if (queryChanged) terminalSearchIndex.value = -1
  if (!matches.length) {
    terminalSearchIndex.value = -1
    terminal.clearSelection()
    return { count: 0, index: -1 }
  }

  const current = terminalSearchIndex.value
  const nextIndex = direction === 'previous'
    ? (current <= 0 ? matches.length - 1 : current - 1)
    : (current < 0 ? 0 : (current + 1) % matches.length)
  terminalSearchIndex.value = nextIndex
  revealTerminalSearchMatch(matches[nextIndex], normalized)
  return { count: matches.length, index: nextIndex }
}

function clearSearch() {
  terminalSearchMatches.value = []
  terminalSearchIndex.value = -1
  terminalLastSearchQuery = ''
  terminal?.clearSelection()
}

function terminalSnapshot(options: { lines?: number; includeHistory?: boolean } = {}) {
  if (!terminal) throw new Error('Terminal is not ready')
  const requestedLines = Math.min(Math.max(Math.round(options.lines ?? 120), 1), 500)
  const buffer = terminal.buffer.active
  const end = buffer.length
  const start = options.includeHistory === false
    ? Math.max(0, end - terminal.rows)
    : Math.max(0, end - requestedLines)
  const lines = []
  for (let row = start; row < end; row += 1) {
    const line = buffer.getLine(row)?.translateToString(true) ?? ''
    lines.push(line)
  }
  return {
    tabId: props.cacheKey || undefined,
    terminalId: terminalId.value,
    status: status.value,
    cwd: props.rootPath,
    lines,
    text: lines.join('\n'),
  }
}

async function writeTerminal(text: string, pressEnter = false, waitAfterMs = 150) {
  const id = terminalId.value
  if (!id) throw new Error('Terminal session is not ready')
  if (text) await bridge.terminal.write(id, text)
  if (pressEnter) await bridge.terminal.write(id, '\r')
  const delay = Math.min(Math.max(Math.round(waitAfterMs), 0), 10_000)
  if (delay) await new Promise((resolve) => window.setTimeout(resolve, delay))
  return {
    tabId: props.cacheKey || undefined,
    terminalId: id,
    status: status.value,
    textLength: text.length,
    pressEnter,
  }
}

defineExpose({
  search,
  clearSearch,
  terminalSnapshot,
  writeTerminal,
})

async function closeTerminalSession() {
  const id = terminalId.value
  terminalId.value = null
  if (id) {
    await bridge.terminal.close(id).catch(() => undefined)
  }
}

async function startTerminal() {
  if (!terminal) return
  await closeTerminalSession()

  status.value = 'loading'
  error.value = ''
  terminal.reset()
  await nextTick()
  fitTerminal({ allowShrinkRows: true })

  try {
    const session = await bridge.terminal.create({
      cwd: props.rootPath,
      cols: terminal.cols,
      rows: terminal.rows,
    })
    terminalId.value = session.id
    status.value = 'running'
    terminal.clear()
    terminal.focus()
  } catch (err) {
    status.value = 'error'
    error.value = err instanceof Error ? err.message : String(err)
    terminal.writeln(`\r\n${error.value}`)
  }
}

onMounted(async () => {
  document.addEventListener('pointerdown', handleDocumentPointerDown)
  createTerminalInstance()
  if (terminalHost.value) {
    resizeObserver = new ResizeObserver(() => scheduleFitTerminal({ delay: 120 }))
    resizeObserver.observe(terminalHost.value)
  }
  unsubscribeOutput = bridge.terminal.onOutput((event) => {
    if (event.id === terminalId.value) {
      terminal?.write(event.data, () => terminal?.scrollToBottom())
    }
  })
  unsubscribeExit = bridge.terminal.onExit((event) => {
    if (event.id !== terminalId.value) return
    terminalId.value = null
    status.value = 'exited'
    terminal?.writeln(`\r\n${event.code === null
      ? t('agent.projectSideTerminalExitedLine')
      : t('agent.projectSideTerminalExitedWithCode', { code: event.code })}`)
  })
  await startTerminal()
})

watch(
  () => props.active,
  async (active) => {
    if (!active) return
    await nextTick()
    scheduleFitTerminal()
    terminal?.focus()
  },
)

watch(
  () => props.rootPath,
  async () => {
    if (terminal) await startTerminal()
  },
)

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', handleDocumentPointerDown)
  if (fitFrame) {
    window.cancelAnimationFrame(fitFrame)
    fitFrame = 0
  }
  if (fitTimeout) {
    window.clearTimeout(fitTimeout)
    fitTimeout = 0
  }
  resizeObserver?.disconnect()
  resizeObserver = null
  dataDisposable?.dispose()
  unsubscribeOutput?.()
  unsubscribeExit?.()
  void closeTerminalSession()
  terminal?.dispose()
  terminal = null
  fitAddon = null
})
</script>

<template>
  <section class="terminal-tab-panel" :data-status="status">
    <div v-if="aiControlled" class="terminal-ai-control-indicator" aria-live="polite">
      <span class="terminal-ai-control-caret" aria-hidden="true">›</span>
      <span>AI 控制中</span>
    </div>
    <div class="terminal-frame" @click="focusTerminal" @contextmenu="openTerminalContextMenu">
      <div ref="terminalHost" class="terminal-host"></div>
    </div>
    <Teleport to="body">
      <div
        v-if="terminalContextMenu.visible"
        class="terminal-context-menu"
        :style="{ left: `${terminalContextMenu.left}px`, top: `${terminalContextMenu.top}px` }"
        role="menu"
        @contextmenu.prevent
      >
        <button type="button" role="menuitem" @click="copyTerminalSelectionFromMenu">
          <span>{{ t('agent.projectSideTerminalCopy') }}</span>
          <kbd>{{ terminalCopyShortcut }}</kbd>
        </button>
      </div>
    </Teleport>
    <div v-if="status === 'loading'" class="terminal-overlay">
      {{ t('agent.projectSideTerminalLoading') }}
    </div>
    <div v-else-if="error" class="terminal-overlay error">
      {{ error }}
    </div>
  </section>
</template>

<style scoped>
.terminal-tab-panel {
  position: relative;
  display: flex;
  min-height: 0;
  height: 100%;
  box-sizing: border-box;
  padding: 0;
  flex-direction: column;
  background: transparent;
  padding: 5px;
}

.terminal-ai-control-indicator {
  position: absolute;
  top: 1.35rem;
  left: 1.45rem;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  gap: 0.34rem;
  padding: 0.3rem 0.56rem;
  border: 1px solid rgba(184, 149, 106, 0.26);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.94);
  color: #d7b98f;
  box-shadow: 0 8px 20px rgba(91, 63, 37, 0.16);
  font-size: 12px;
  font-weight: 850;
  pointer-events: none;
  backdrop-filter: blur(10px);
}

.terminal-ai-control-caret {
  color: #f0c98e;
  font-family: var(--font-mono);
  font-size: 16px;
  font-weight: 900;
  line-height: 1;
  animation: terminal-ai-control-pulse 1.1s ease-in-out infinite;
}

.terminal-frame {
  min-height: 0;
  flex: 1 1 auto;
  box-sizing: border-box;
  overflow: hidden;
  padding: 8px;
  border: 0;
  border-radius: 0;
  background: #1f1b16;
  box-shadow: none;
}

.terminal-host {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  box-sizing: border-box;
  overflow: hidden;
}

.terminal-host :deep(.xterm) {
  width: 100%;
  height: 100%;
  box-sizing: border-box;
}

.terminal-host :deep(.xterm-viewport) {
  background: transparent !important;
}

.terminal-host :deep(.xterm-selection) {
  cursor: text;
}

.terminal-host :deep(.xterm-screen) {
  max-width: 100%;
  max-height: 100%;
  overflow: hidden;
}

.terminal-context-menu {
  position: fixed;
  z-index: 200;
  min-width: 8.5rem;
  padding: 0.28rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 0.65rem;
  background: rgba(255, 253, 249, 0.98);
  box-shadow: 0 0.7rem 1.8rem rgba(55, 42, 28, 0.22);
  backdrop-filter: blur(12px);
}

.terminal-context-menu button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1.1rem;
  width: 100%;
  min-height: 2rem;
  padding: 0.35rem 0.55rem;
  border: 0;
  border-radius: 0.4rem;
  background: transparent;
  color: #433a31;
  font: inherit;
  font-size: 12.5px;
  font-weight: 700;
  text-align: left;
}

.terminal-context-menu button:hover,
.terminal-context-menu button:focus-visible {
  outline: none;
  background: rgba(184, 149, 106, 0.14);
}

.terminal-context-menu kbd {
  color: #8a7965;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
}

.terminal-overlay {
  position: absolute;
  top: 1.35rem;
  left: 1.45rem;
  z-index: 2;
  padding: 0.24rem 0.46rem;
  border-radius: 8px;
  background: rgba(31, 27, 22, 0.82);
  color: rgba(237, 231, 220, 0.74);
  font-size: 12px;
  font-weight: 700;
  pointer-events: none;
}

.terminal-overlay.error {
  color: #ffb0a8;
}

@keyframes terminal-ai-control-pulse {
  0%,
  100% {
    opacity: 0.5;
    transform: translateX(0);
  }
  50% {
    opacity: 1;
    transform: translateX(3px);
  }
}

</style>

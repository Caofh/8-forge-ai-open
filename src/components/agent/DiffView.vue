<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import { requestOpenBuiltinCodeEditor } from '@/composables/useBuiltinCodeEditor'
import {
  badgeForFilePath,
  countDiffStats,
  extractDiffFilePath,
  extractUnifiedDiffText,
  fileBaseName,
} from '@/utils/diff-stats'

const props = withDefaults(defineProps<{
  patch: string
  filePath?: string
  rootPath?: string
  maxHeight?: number
  showHeader?: boolean
  /** 本轮对话 AI 修改的变更行内容集合（去 +/− 前缀）。用于标记哪些 hunk 属于 AI 改动。 */
  aiChangeLines?: Set<string>
}>(), {
  maxHeight: 260,
  showHeader: true,
})

const { t } = useI18n({ useScope: 'global' })

const {
  tooltip: headerPathTooltip,
  show: showHeaderPathTooltip,
  hide: hideHeaderPathTooltip,
} = useFloatingTooltip()

function showHeaderPathTooltipIfOverflow(event: MouseEvent, path: string) {
  const target = event.currentTarget as HTMLElement
  if (target.scrollWidth <= target.clientWidth) return
  showHeaderPathTooltip(event, path)
}

const copied = ref(false)
const searchQuery = ref('')
const searchInputRef = ref<HTMLInputElement | null>(null)
const diffBodyRef = ref<HTMLElement | null>(null)
const rowRefs = ref<Record<number, HTMLTableRowElement | null>>({})
const activeSearchResultIndex = ref(0)
const diffContextMenuVisible = ref(false)
const diffContextMenuPosition = ref({ x: 0, y: 0 })
const diffContextMenuLineNo = ref(1)

const diffContextMenuTargetPath = computed(() => props.filePath?.trim() || resolvedPath.value || '')
const diffContextMenuTargetLine = computed(() => Math.max(1, Number(diffContextMenuLineNo.value) || 1))

const diffText = computed(() => extractUnifiedDiffText(props.patch) ?? props.patch.trim())
const resolvedPath = computed(() => extractDiffFilePath(diffText.value, props.filePath))
const displayName = computed(() => fileBaseName(resolvedPath.value))
const badge = computed(() => badgeForFilePath(resolvedPath.value))
const stats = computed(() => countDiffStats(diffText.value))
const normalizedSearchQuery = computed(() => searchQuery.value.trim().toLowerCase())

const bodyLines = computed(() => {
  const lines = diffText.value.split('\n')
  return lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => {
      if (line.startsWith('--- ') || line.startsWith('+++ ')) return false
      if (line.startsWith('diff --git ')) return false
      if (line.startsWith('index ')) return false
      if (/^===\s+.+\s+===$/.test(line.trim())) return false
      return true
    })
})

const numberedLines = computed(() => {
  const rows: Array<{
    key: number
    line: string
    lineNo: number | null
    oldLineNo: number | null
    newLineNo: number | null
    actionLineNo: number | null
    kind: 'add' | 'remove' | 'hunk' | 'context'
  }> = []
  let oldLineNo: number | null = null
  let newLineNo: number | null = null

  for (const { line, index } of bodyLines.value) {
    if (line.startsWith('@@')) {
      const oldMatch = line.match(/-(\d+)/)
      const newMatch = line.match(/\+(\d+)/)
      oldLineNo = oldMatch ? Number.parseInt(oldMatch[1], 10) : null
      newLineNo = newMatch ? Number.parseInt(newMatch[1], 10) : null
      rows.push({
        key: index,
        line,
        lineNo: null,
        oldLineNo,
        newLineNo,
        actionLineNo: newLineNo ?? oldLineNo,
        kind: 'hunk',
      })
      continue
    }
    if (line.startsWith('+')) {
      rows.push({
        key: index,
        line,
        lineNo: newLineNo,
        oldLineNo: null,
        newLineNo,
        actionLineNo: newLineNo,
        kind: 'add',
      })
      if (newLineNo != null) newLineNo += 1
      continue
    }
    if (line.startsWith('-')) {
      rows.push({
        key: index,
        line,
        lineNo: null,
        oldLineNo,
        newLineNo: null,
        actionLineNo: oldLineNo,
        kind: 'remove',
      })
      if (oldLineNo != null) oldLineNo += 1
      continue
    }
    rows.push({
      key: index,
      line,
      lineNo: newLineNo,
      oldLineNo,
      newLineNo,
      actionLineNo: newLineNo,
      kind: 'context',
    })
    if (oldLineNo != null) oldLineNo += 1
    if (newLineNo != null) newLineNo += 1
  }

  return rows
})

const searchMatches = computed(() => {
  const query = normalizedSearchQuery.value
  if (!query) return []

  return numberedLines.value
    .map((row) => {
      const matchIndex = row.line.toLowerCase().indexOf(query)
      return matchIndex >= 0 ? { ...row, matchIndex } : null
    })
    .filter((row): row is (typeof numberedLines.value)[number] & { matchIndex: number } => row !== null)
})

/** 当前 patch 里属于「本轮对话 AI 修改」的行 key 集合：用于给这些 hunk 打 AI 标记。 */
const aiChangeLineSet = computed(() => props.aiChangeLines ?? new Set<string>())
const aiHunkRowKeys = computed(() => {
  const keys = new Set<number>()
  let inAiHunk: { key: number; matched: boolean } | null = null
  for (const row of numberedLines.value) {
    if (row.kind === 'hunk') {
      if (inAiHunk && inAiHunk.matched) keys.add(inAiHunk.key)
      inAiHunk = { key: row.key, matched: false }
      continue
    }
    if (inAiHunk && (row.kind === 'add' || row.kind === 'remove')) {
      // 同时用 +（新增）与 −（删除）行内容匹配 AI 锚点，否则纯删除 hunk 无法命中。
      const prefix = row.kind === 'add' ? '+' : '-'
      const content = row.line.startsWith(prefix) ? row.line.slice(1).trim() : ''
      if (content && aiChangeLineSet.value.has(content)) {
        inAiHunk.matched = true
      }
    }
  }
  if (inAiHunk && inAiHunk.matched) keys.add(inAiHunk.key)
  return keys
})

const searchMatchKeys = computed(() => new Set(searchMatches.value.map((row) => row.key)))
const activeSearchMatch = computed(() => {
  if (!searchMatches.value.length) return null
  const index = Math.min(activeSearchResultIndex.value, searchMatches.value.length - 1)
  return searchMatches.value[index] ?? null
})
const searchStatusText = computed(() => {
  const query = searchQuery.value.trim()
  if (!query) return t('agent.fileDiffSearchHint')
  if (!searchMatches.value.length) return t('agent.fileDiffSearchNoMatch')
  return `${Math.min(activeSearchResultIndex.value + 1, searchMatches.value.length)}/${searchMatches.value.length}`
})

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function highlightDiffLine(line: string) {
  const query = normalizedSearchQuery.value
  const safeLine = line || ' '
  if (!query) return escapeHtml(safeLine)

  const source = safeLine.toLowerCase()
  let cursor = 0
  let highlighted = ''
  const queryLength = query.length

  while (cursor < safeLine.length) {
    const matchIndex = source.indexOf(query, cursor)
    if (matchIndex < 0) break
    highlighted += escapeHtml(safeLine.slice(cursor, matchIndex))
    highlighted += `<mark class="diff-search-mark">${escapeHtml(safeLine.slice(matchIndex, matchIndex + queryLength))}</mark>`
    cursor = matchIndex + queryLength
  }

  highlighted += escapeHtml(safeLine.slice(cursor))
  return highlighted || escapeHtml(safeLine)
}

function setRowRef(key: number, el: unknown) {
  rowRefs.value[key] = el instanceof HTMLTableRowElement ? el : null
}

function scrollToSearchResult(index = activeSearchResultIndex.value) {
  const match = searchMatches.value[index]
  if (!match) return
  void nextTick(() => {
    rowRefs.value[match.key]?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  })
}

function goToNextSearchResult() {
  if (!searchMatches.value.length) return
  activeSearchResultIndex.value = (activeSearchResultIndex.value + 1) % searchMatches.value.length
  scrollToSearchResult()
}

function goToPreviousSearchResult() {
  if (!searchMatches.value.length) return
  activeSearchResultIndex.value = (activeSearchResultIndex.value - 1 + searchMatches.value.length) % searchMatches.value.length
  scrollToSearchResult()
}

function focusSearchInput() {
  if (!props.showHeader) return
  void nextTick(() => {
    searchInputRef.value?.focus()
    searchInputRef.value?.select()
  })
}

function handleGlobalKeydown(event: KeyboardEvent) {
  if (!props.showHeader) return
  const key = event.key.toLowerCase()
  if ((event.metaKey || event.ctrlKey) && !event.altKey && key === 'f') {
    event.preventDefault()
    focusSearchInput()
  }
}

function handleSearchKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    if (searchQuery.value) {
      event.preventDefault()
      searchQuery.value = ''
    }
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    if (event.shiftKey) goToPreviousSearchResult()
    else goToNextSearchResult()
  }
}

function clearSearch(options: { focusInput?: boolean } = {}) {
  searchQuery.value = ''
  activeSearchResultIndex.value = 0
  if (options.focusInput !== false) focusSearchInput()
}

function dismissSearch() {
  clearSearch({ focusInput: false })
}

function stripDiffLinePrefix(text: string) {
  return text
    .split('\n')
    .map((line) => line.replace(/^([+\- ])/, ''))
    .join('\n')
}

function getSelectedDiffText() {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed) return ''

  const body = diffBodyRef.value
  if (!body) return selection.toString()

  const selectedText = selection.toString()
  if (!selectedText) return ''

  const selectedInDiff = Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index))
    .some((range) => body.contains(range.commonAncestorContainer))

  return selectedInDiff ? selectedText : ''
}

async function writeClipboardText(text: string) {
  await bridge.app.copyText(text)
}

function markCopied() {
  copied.value = true
  window.setTimeout(() => {
    copied.value = false
  }, 1400)
}

async function fallbackCopyText(text: string) {
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.left = '-9999px'
  textarea.style.top = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const ok = document.execCommand('copy')
  document.body.removeChild(textarea)
  if (!ok) throw new Error('copy failed')
}

async function copyTextToClipboard(text: string) {
  try {
    await writeClipboardText(text)
    markCopied()
  } catch {
    try {
      await fallbackCopyText(text)
      markCopied()
    } catch {
      // clipboard unavailable
    }
  }
}

async function copyPatch() {
  const selectedText = getSelectedDiffText()
  const text = selectedText ? stripDiffLinePrefix(selectedText) : diffText.value
  await copyTextToClipboard(text)
}

function handleDiffCopy(event: ClipboardEvent) {
  const selectedText = getSelectedDiffText()
  if (!selectedText) return

  event.preventDefault()
  event.clipboardData?.setData('text/plain', stripDiffLinePrefix(selectedText))
}

function getDiffRowLineNo(row: { lineNo: number | null; oldLineNo?: number | null; newLineNo?: number | null; actionLineNo?: number | null }) {
  return Math.max(1, row.lineNo ?? row.actionLineNo ?? row.oldLineNo ?? row.newLineNo ?? 1)
}

function closeDiffContextMenu() {
  diffContextMenuVisible.value = false
}

function handleDiffBodyPointerDown(event: PointerEvent) {
  if (!diffContextMenuVisible.value) return
  if (event.button !== 0) return
  const target = event.target as HTMLElement | null
  if (target?.closest?.('.diff-context-menu')) return
  closeDiffContextMenu()
}

function handleDiffRowRightMouseDown(
  row: { lineNo: number | null; oldLineNo?: number | null; newLineNo?: number | null; actionLineNo?: number | null },
  event: MouseEvent,
) {
  if (event.button !== 2) return
  openDiffContextMenuAtLine(getDiffRowLineNo(row), event)
}

function openDiffContextMenuAtLine(lineNo: number, event: MouseEvent) {
  event.preventDefault()
  event.stopPropagation()
  const menuWidth = 280
  const menuHeight = 108
  const edgePadding = 10
  const left = Math.min(Math.max(edgePadding, event.clientX), Math.max(edgePadding, window.innerWidth - menuWidth - edgePadding))
  const top = Math.min(Math.max(edgePadding, event.clientY), Math.max(edgePadding, window.innerHeight - menuHeight - edgePadding))
  diffContextMenuPosition.value = { x: left, y: top }
  diffContextMenuLineNo.value = Math.max(1, Number(lineNo) || 1)
  diffContextMenuVisible.value = true
}

function handleDiffRowContextMenu(
  row: { lineNo: number | null; oldLineNo?: number | null; newLineNo?: number | null; actionLineNo?: number | null },
  event: MouseEvent,
) {
  openDiffContextMenuAtLine(getDiffRowLineNo(row), event)
}

async function openDiffFileWithEditor(app: 'vscode' | 'cursor') {
  const filePath = diffContextMenuTargetPath.value
  if (!filePath) return
  const line = diffContextMenuTargetLine.value
  closeDiffContextMenu()
  await bridge.app.openFileAtLine({
    rootPath: props.rootPath ?? '',
    filePath,
    line,
    app,
  }).catch(() => {})
}

function openDiffFileInBuiltinEditor() {
  const filePath = diffContextMenuTargetPath.value
  if (!filePath) return
  const line = diffContextMenuTargetLine.value
  closeDiffContextMenu()
  requestOpenBuiltinCodeEditor({
    rootPath: props.rootPath ?? '',
    filePath,
    line,
  })
}

watch(normalizedSearchQuery, () => {
  activeSearchResultIndex.value = 0
  if (normalizedSearchQuery.value) scrollToSearchResult(0)
}, { flush: 'post' })

watch(searchMatches, (matches) => {
  if (!matches.length) {
    activeSearchResultIndex.value = 0
    return
  }
  if (activeSearchResultIndex.value >= matches.length) {
    activeSearchResultIndex.value = 0
  }
  scrollToSearchResult(activeSearchResultIndex.value)
}, { flush: 'post' })

function handleDocumentContextMenu(event: MouseEvent) {
  const body = diffBodyRef.value
  if (!body) return

  const path = typeof event.composedPath === 'function' ? event.composedPath() : []
  const inDiffBody = path.includes(body)
    || (event.target instanceof Node && body.contains(event.target))
  if (!inDiffBody) return

  const rowFromPath = path.find(
    (node): node is HTMLElement => node instanceof HTMLElement && node.dataset?.contextLineNo != null,
  ) as HTMLTableRowElement | undefined
  const target = event.target as HTMLElement | null
  const row = rowFromPath ?? (target?.closest?.('tr[data-context-line-no]') as HTMLTableRowElement | null)
  const lineNo = row?.dataset.contextLineNo
  if (!lineNo) return

  openDiffContextMenuAtLine(Number(lineNo), event)
}

function handleSearchDismiss() {
  dismissSearch()
}

onMounted(() => {
  window.addEventListener('keydown', handleGlobalKeydown)
  document.addEventListener('contextmenu', handleDocumentContextMenu, true)
  window.addEventListener('forge:search-dismiss', handleSearchDismiss)
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleGlobalKeydown)
  document.removeEventListener('contextmenu', handleDocumentContextMenu, true)
  window.removeEventListener('forge:search-dismiss', handleSearchDismiss)
})
</script>

<template>
  <div class="diff-view">
    <div v-if="showHeader" class="diff-view-header">
      <span class="diff-view-badge">{{ badge }}</span>
      <span
        class="diff-view-name"
        :title="resolvedPath ?? ''"
        @mouseenter="showHeaderPathTooltipIfOverflow($event, resolvedPath ?? '')"
        @mouseleave="hideHeaderPathTooltip"
      >{{ displayName ?? 'patch' }}</span>
      <span v-if="stats" class="diff-view-stats">
        <span v-if="stats.added > 0" class="diff-stat-add">+{{ stats.added }}</span>
        <span v-if="stats.added > 0 && stats.removed > 0" class="diff-stat-sep">·</span>
        <span v-if="stats.removed > 0" class="diff-stat-remove">-{{ stats.removed }}</span>
      </span>
      <div class="diff-view-search">
        <svg class="diff-view-search-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" />
        </svg>
        <input
          ref="searchInputRef"
          v-model="searchQuery"
          class="diff-view-search-input"
          :placeholder="t('agent.fileDiffSearchPlaceholder')"
          :aria-label="t('agent.fileDiffSearch')"
          @keydown="handleSearchKeydown"
        />
        <button
          v-if="searchQuery"
          type="button"
          class="diff-view-search-clear"
          :title="t('common.clear')"
          @click="clearSearch()"
        >
          ×
        </button>
        <span class="diff-view-search-status">{{ searchStatusText }}</span>
        <button
          type="button"
          class="diff-view-search-nav"
          :disabled="!searchMatches.length"
          :title="t('agent.fileDiffSearchPrevious')"
          @click="goToPreviousSearchResult"
        >
          ↑
        </button>
        <button
          type="button"
          class="diff-view-search-nav"
          :disabled="!searchMatches.length"
          :title="t('agent.fileDiffSearchNext')"
          @click="goToNextSearchResult"
        >
          ↓
        </button>
      </div>
      <button
        type="button"
        class="diff-view-copy"
        :aria-label="t('agent.fileDiffCopy')"
        :title="t('agent.fileDiffCopy')"
        @click="copyPatch"
      >
        {{ copied ? t('agent.fileDiffCopied') : t('agent.fileDiffCopy') }}
      </button>
    </div>

    <div
      ref="diffBodyRef"
      class="diff-view-body"
      :style="{ maxHeight: `${maxHeight}px` }"
      @copy="handleDiffCopy"
      @pointerdown.capture="handleDiffBodyPointerDown"
    >
      <table class="diff-view-table">
        <tbody>
          <tr
            v-for="row in numberedLines"
            :key="row.key"
            :ref="(el) => setRowRef(row.key, el)"
            class="diff-row"
            :data-context-line-no="getDiffRowLineNo(row)"
            :class="[
              row.kind,
              {
                'search-hit': searchMatchKeys.has(row.key),
                'search-hit-active': activeSearchMatch?.key === row.key,
                'ai-hunk': aiHunkRowKeys.has(row.key),
              },
            ]"
            @contextmenu.stop.prevent="handleDiffRowContextMenu(row, $event)"
            @mousedown.right.stop="handleDiffRowRightMouseDown(row, $event)"
          >
            <td class="diff-ai-badge-cell">
              <span v-if="aiHunkRowKeys.has(row.key)" class="diff-ai-badge">{{ t('agent.fileDiffAiBadge') }}</span>
            </td>
            <td class="diff-line-no">{{ row.lineNo ?? '' }}</td>
            <td class="diff-line-text" v-html="highlightDiffLine(row.line || ' ')"></td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>

  <Teleport to="body">
    <div
      v-if="diffContextMenuVisible"
      class="diff-context-menu-layer"
      @click="closeDiffContextMenu"
      @wheel.passive="closeDiffContextMenu"
    >
      <div
        class="diff-context-menu"
        :style="{ left: `${diffContextMenuPosition.x}px`, top: `${diffContextMenuPosition.y}px` }"
        @click.stop
      >
        <button type="button" @click="openDiffFileWithEditor('vscode')">
          打开 VS Code 当前文件第 {{ diffContextMenuTargetLine }} 行
        </button>
        <button type="button" @click="openDiffFileWithEditor('cursor')">
          打开 Cursor 当前文件第 {{ diffContextMenuTargetLine }} 行
        </button>
        <button type="button" @click="openDiffFileInBuiltinEditor">
          打开内置侧边栏代码编辑器{{ diffContextMenuTargetLine > 1 ? ` 第 ${diffContextMenuTargetLine} 行` : '' }}
        </button>
      </div>
    </div>
  </Teleport>

  <FloatingTooltip :tooltip="headerPathTooltip" />
</template>

<style scoped>

.diff-view {
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.92);
  overflow: hidden;
  -webkit-app-region: no-drag;
}

.diff-view * {
  -webkit-app-region: no-drag;
}

.diff-view-body,
.diff-view-table,
.diff-row,
.diff-line-no,
.diff-line-text,
.diff-context-menu-layer,
.diff-context-menu {
  -webkit-app-region: no-drag;
}

.diff-view-header {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.45rem 0.65rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.15);
  background: rgba(248, 240, 230, 0.55);
  height: 50px;
}

.diff-view-badge {
  flex-shrink: 0;
  padding: 0.12rem 0.38rem;
  border-radius: 0.3rem;
  background: rgba(184, 149, 106, 0.16);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10px;
  font-weight: 700;
  color: #8b6914;
}

.diff-view-name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-reading);
}

.diff-view-stats {
  flex-shrink: 0;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

.diff-stat-add {
  color: #15803d;
}

.diff-stat-remove {
  color: #b91c1c;
}

.diff-stat-sep {
  margin: 0 0.2rem;
  color: var(--text-faint);
}

.diff-view-search {
  display: inline-flex;
  align-items: center;
  gap: 0.32rem;
  min-width: 17rem;
  max-width: 30rem;
  margin-left: auto;
  padding: 0.18rem 0.28rem 0.18rem 0.42rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.82);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.82);
}

.diff-view-search-icon {
  flex-shrink: 0;
  width: 0.78rem;
  height: 0.78rem;
  color: var(--text-faint);
}

.diff-view-search-input {
  flex: 1;
  min-width: 0;
  height: 1.7rem;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text-reading);
  font-family: var(--font-ui);
  font-size: 12px;
  font-weight: 700;
}

.diff-view-search-input::placeholder {
  color: var(--text-faint);
}

.diff-view-search-clear,
.diff-view-search-nav {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.45rem;
  height: 1.45rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.82);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 12px;
  font-weight: 800;
  line-height: 1;
}

.diff-view-search-clear:hover,
.diff-view-search-nav:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.32);
  background: rgba(255, 255, 255, 0.96);
  color: var(--primary-hover);
}

.diff-view-search-nav:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.diff-view-search-status {
  flex-shrink: 0;
  color: var(--text-faint);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
}

.diff-view-copy {
  flex-shrink: 0;
  padding: 0.15rem 0.45rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.35rem;
  background: rgba(255, 255, 255, 0.75);
  font-family: var(--font-ui);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-muted);
  cursor: pointer;
}

.diff-view-copy:hover {
  background: rgba(255, 255, 255, 0.95);
  color: var(--text-reading);
}

.diff-view-body {
  overflow: auto;
}

.diff-view-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
  line-height: 1.55;
}

.diff-line-no {
  width: 2.6rem;
  padding: 0 0.45rem 0 0.35rem;
  text-align: right;
  vertical-align: top;
  color: var(--text-faint);
  user-select: none;
}

.diff-line-text {
  padding: 0 0.65rem 0 0;
  white-space: pre;
  vertical-align: top;
  color: var(--text-reading);
}

.diff-search-mark {
  padding: 0;
  border-radius: 0.18rem;
  background: rgba(250, 204, 21, 0.42);
  color: inherit;
}

.diff-context-menu-layer {
  position: fixed;
  inset: 0;
  /* DiffView is Teleport 到 body；CR 的文件 Diff 弹窗层级为 3900，
     这里必须高于弹窗本身，否则菜单虽然已渲染，会被整个 CR 遮住。 */
  z-index: 4000;
  background: transparent;
  pointer-events: auto;
}

.diff-context-menu {
  position: fixed;
  display: grid;
  min-width: 19rem;
  padding: 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 0.65rem;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: var(--shadow-raised);
  gap: 0.15rem;
}

.diff-context-menu button {
  padding: 0.42rem 0.55rem;
  border: none;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  font-size: 12.5px;
  font-weight: 700;
  box-shadow: none;
  white-space: nowrap;
}

.diff-context-menu button:hover {
  color: var(--text-heading);
  background: rgba(184, 149, 106, 0.12);
}

.diff-row.add {
  background: rgba(34, 197, 94, 0.12);
}

.diff-row.add .diff-line-text {
  color: #166534;
}

.diff-row.remove {
  background: rgba(239, 68, 68, 0.1);
}

.diff-row.remove .diff-line-text {
  color: #991b1b;
}

.diff-row.hunk {
  background: rgba(184, 149, 106, 0.12);
}

.diff-row.hunk .diff-line-text {
  color: var(--text-muted);
  font-weight: 600;
}

.diff-row.ai-hunk {
  background: rgba(59, 130, 246, 0.1);
}

.diff-row.ai-hunk .diff-line-text {
  color: #1d4ed8;
}

.diff-ai-badge-cell {
  width: 36px;
  padding: 0 0 0 0.45rem;
  vertical-align: top;
}

.diff-ai-badge {
  display: inline-block;
  padding: 0.05rem 0.32rem;
  border-radius: 0.3rem;
  background: rgba(59, 130, 246, 0.16);
  color: #1d4ed8;
  font-family: var(--font-ui);
  font-size: 9.5px;
  font-weight: 800;
  line-height: 1.2;
  white-space: nowrap;
}

.diff-row.search-hit {
  box-shadow: inset 3px 0 0 rgba(245, 158, 11, 0.6);
}

.diff-row.search-hit-active {
  background: rgba(251, 191, 36, 0.2) !important;
}
</style>

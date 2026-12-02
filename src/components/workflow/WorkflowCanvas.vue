<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowEdge, WorkflowNode, WorkflowNodeRunState } from '@shared/workflow/types'
import { WORKFLOW_NODE_TYPES, getNodeTypeMeta, getNodeOutputHandles, type WorkflowNodeTypeMeta } from '@shared/workflow/node-meta'
import { WF_PORT_IN_LEFT, WF_PORT_OUT_LEFT, WF_PORT_SIZE } from '@shared/workflow/canvas-layout'
import { useWorkflowCanvas } from '@/composables/workflow/useWorkflowCanvas'
import { useToast } from '@/composables/useToast'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'

const props = defineProps<{
  readonly?: boolean
  agentNodeEnabled?: boolean
  /** 工作流或版本切换时触发重新居中 */
  centerTrigger?: string | null
  /** 运行中各节点状态，用于画布高亮 */
  runNodeStates?: Record<string, WorkflowNodeRunState> | null
}>()

const nodes = defineModel<WorkflowNode[]>('nodes', { required: true })
const edges = defineModel<WorkflowEdge[]>('edges', { required: true })
const selectedNodeIds = defineModel<string[]>('selectedNodeIds', { required: true })
const selectedEdgeId = defineModel<string | null>('selectedEdgeId', { required: true })

const emit = defineEmits<{
  nodeSelect: [nodeId: string]
  /** 分享下拉的两项：交给父级处理（动作需要「此刻画布上的完整工作流」，画布本身不持有） */
  share: [mode: 'send' | 'receive']
}>()

const { t, te } = useI18n({ useScope: 'global' })
const toast = useToast()
const { tooltip: floatingTooltip, show: showTooltip, hide: hideTooltip } = useFloatingTooltip()

const canvasEl = ref<HTMLElement | null>(null)
const hoveredPortKey = ref<string | null>(null)
const paletteCollapsed = ref(false)

/*
 * 分享下拉。
 *
 * 菜单挂在 .share-anchor 里而不是 Teleport 到 body：下拉只有两项、宽高固定，不存在被画布
 * 裁掉的问题（.share-anchor 在画布内、z-index 高于画布内容），而留在原地能让「点外面关闭」
 * 的判定简单成一句「点击点是否落在 anchor 内」。
 */
const shareAnchorEl = ref<HTMLElement | null>(null)
const shareMenuOpen = ref(false)

function toggleShareMenu() {
  hideTooltip()
  shareMenuOpen.value = !shareMenuOpen.value
}

function closeShareMenu() {
  shareMenuOpen.value = false
}

function pickShareMenu(mode: 'send' | 'receive') {
  closeShareMenu()
  emit('share', mode)
}

function onShareDocumentMouseDown(event: MouseEvent) {
  if (!shareMenuOpen.value) return
  const target = event.target as Node | null
  if (target && shareAnchorEl.value?.contains(target)) return
  closeShareMenu()
}

function onShareDocumentKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') closeShareMenu()
}

const PALETTE_DRAG_THRESHOLD = 4

interface PaletteDragState {
  type: WorkflowNode['type']
  label: string
  color: string
  startX: number
  startY: number
  moved: boolean
  x: number
  y: number
}

const paletteDrag = ref<PaletteDragState | null>(null)
const paletteDropActive = ref(false)

const connectDropNodeTypes = WORKFLOW_NODE_TYPES.filter(
  (item) => item.type !== 'start' && item.type !== 'end',
)

function portKey(nodeId: string, side: 'in' | 'out', handle?: string) {
  return handle ? `${nodeId}:${side}:${handle}` : `${nodeId}:${side}`
}

function isPortHovered(nodeId: string, side: 'in' | 'out', handle?: string) {
  return hoveredPortKey.value === portKey(nodeId, side, handle)
}

function onPortEnter(event: Event, key: string, text: string) {
  hoveredPortKey.value = key
  showTooltip(event, text)
}

function onPortLeave(key: string) {
  if (hoveredPortKey.value === key) hoveredPortKey.value = null
  hideTooltip()
}

function outputPortTooltip(handle: string) {
  if (handle === 'default') return t('workflow.portConnectOutHint')
  const branchMatch = /^branch-(\d+)$/.exec(handle)
  if (branchMatch) {
    const key = `workflow.portHandles.${handle}`
    const label = te(key) ? t(key) : t('workflow.portHandles.branchN', { n: branchMatch[1] })
    return `${t('workflow.portConnectOut')} · ${label}`
  }
  const key = `workflow.portHandles.${handle}`
  if (te(key)) return `${t('workflow.portConnectOut')} · ${t(key)}`
  return `${t('workflow.portConnectOut')} · ${handle}`
}

const {
  pan,
  scale,
  connectingFrom,
  connectingSnapTargetId,
  connectingPreviewPath,
  connectDropMenu,
  edgePaths,
  marqueeStyle,
  marqueeMode,
  canUndoLayout,
  canRedoLayout,
  onCanvasMouseDown,
  onCanvasMouseMove,
  onCanvasMouseUp,
  onNodeMouseDown,
  onEdgeHitMouseDown,
  startConnect,
  pickConnectDropNode,
  dismissConnectDropMenu,
  removeSelectedNodes,
  removeEdge,
  copySelectedNodes,
  pasteNodes,
  addNode,
  worldFromClient,
  isClientInCanvas,
  zoom,
  setScale,
  minScale,
  maxScale,
  resetView,
  fitViewToNodes,
  autoLayout,
  undoLayout,
  redoLayout,
  clearLayoutHistory,
  onCanvasWheel,
  focusCanvas,
  nodePortY,
  isNodeSelected,
} = useWorkflowCanvas(nodes, edges, selectedNodeIds, selectedEdgeId, canvasEl, {
  onConnectRejected(reason) {
    if (reason === 'self') toast.show(t('workflow.connectSelfError'), 'error')
  },
})

function onPickConnectDropNode(meta: WorkflowNodeTypeMeta) {
  const nodeId = pickConnectDropNode(meta.type, t(meta.labelKey))
  if (nodeId) emit('nodeSelect', nodeId)
}

function onConnectDropEscape(event: KeyboardEvent) {
  if (event.key === 'Escape') dismissConnectDropMenu()
}

watch(connectDropMenu, (menu) => {
  if (menu) {
    document.addEventListener('keydown', onConnectDropEscape, true)
  } else {
    document.removeEventListener('keydown', onConnectDropEscape, true)
  }
})

function zoomPercentLabel() {
  return t('workflow.zoomLevel', { percent: Math.round(scale.value * 100) })
}

function canvasZoomAnchor() {
  if (!canvasEl.value) return undefined
  const { width, height } = canvasEl.value.getBoundingClientRect()
  return { x: width / 2, y: height / 2 }
}

function onZoomSliderInput(event: Event) {
  const next = Number((event.target as HTMLInputElement).value)
  setScale(next, canvasZoomAnchor())
}

function onZoomStep(delta: number) {
  zoom(delta, canvasZoomAnchor())
}

function onStartConnect(event: MouseEvent, nodeId: string, handle: string) {
  hideTooltip()
  startConnect(event, nodeId, handle)
}

function onReadonlyNodeSelect(event: MouseEvent, node: WorkflowNode) {
  if ((event.target as HTMLElement).closest('.workflow-port')) return
  event.stopPropagation()
  selectedEdgeId.value = null
  selectedNodeIds.value = [node.id]
  emit('nodeSelect', node.id)
}

function handleNodeMouseDown(event: MouseEvent, node: WorkflowNode) {
  if ((event.target as HTMLElement).closest('.workflow-port')) return
  // onNodeMouseDown 里是 preventDefault + stopPropagation，因此它不会冒泡到画布；
  // 但分享下拉挂在画布的捕获阶段监听上（见 onShareDocumentMouseDown），只要这里先清一次，
  // 「菜单开着时点节点」也能正常收掉菜单。
  closeShareMenu()
  onNodeMouseDown(event, node)
  if (!event.shiftKey) emit('nodeSelect', node.id)
}

function onReadonlyEdgeSelect(event: MouseEvent, edgeId: string) {
  event.stopPropagation()
  selectedNodeIds.value = []
  selectedEdgeId.value = edgeId
}

function applyDefaultView() {
  nextTick(() => {
    if (!canvasEl.value) return
    const { width, height } = canvasEl.value.getBoundingClientRect()
    resetView(width, height)
  })
}

function onAutoLayout() {
  if (!canvasEl.value) return
  const { width, height } = canvasEl.value.getBoundingClientRect()
  autoLayout(width, height)
  nextTick(() => {
    if (!canvasEl.value) return
    const rect = canvasEl.value.getBoundingClientRect()
    fitViewToNodes(rect.width, rect.height)
  })
}

function onInputPortMouseDown(event: MouseEvent) {
  if (props.readonly) return
  hideTooltip()
  event.preventDefault()
  const startX = event.clientX
  const startY = event.clientY
  let notified = false

  function onMove(moveEvent: MouseEvent) {
    if (notified) return
    if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 5) return
    notified = true
    toast.show(t('workflow.connectInputStartError'), 'error')
    cleanup()
  }

  function onUp() {
    cleanup()
  }

  function cleanup() {
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp, true)
  }

  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp, true)
}

function isTypingTarget(target: EventTarget | null) {
  return (
    target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement
    || (target instanceof HTMLElement && target.isContentEditable)
  )
}

function getEventTargetElement(target: EventTarget | null) {
  if (target instanceof Element) return target
  if (target instanceof Node) return target.parentElement
  return null
}

function isMonacoEditorTarget(target: EventTarget | null) {
  return Boolean(getEventTargetElement(target)?.closest('.workflow-parameter-editor, .monaco-editor'))
}

function hasActiveTextSelectionOutsideCanvas() {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed) return false
  if (!selection.toString()) return false

  const anchor = selection.anchorNode
  if (!anchor) return false

  const anchorEl = anchor instanceof Element ? anchor : anchor.parentElement
  if (!anchorEl || !canvasEl.value) return true

  return !canvasEl.value.contains(anchorEl)
}

function shouldHandleNodeCopy(event: KeyboardEvent) {
  if (hasActiveTextSelectionOutsideCanvas()) return false
  if (isMonacoEditorTarget(event.target)) return false

  const target = event.target
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    const start = target.selectionStart ?? 0
    const end = target.selectionEnd ?? 0
    return start === end
  }
  if (isTypingTarget(target)) return false
  return true
}

function shouldHandleNodePaste(event: KeyboardEvent) {
  if (hasActiveTextSelectionOutsideCanvas()) return false
  if (isMonacoEditorTarget(event.target)) return false
  if (isTypingTarget(event.target)) return false
  return true
}

function onCanvasKeyDown(event: KeyboardEvent) {
  if (props.readonly) return

  const mod = event.metaKey || event.ctrlKey
  if (!mod) return

  if (event.key === 'c' || event.key === 'C') {
    if (!shouldHandleNodeCopy(event)) return
    const copyResult = copySelectedNodes()
    if (copyResult === 'ok' || copyResult === 'partial') {
      event.preventDefault()
      if (copyResult === 'partial') toast.show(t('workflow.copyPartialHint'), 'info')
    } else if (copyResult === 'restricted') {
      event.preventDefault()
      toast.show(t('workflow.copyRestrictedError'), 'info')
    }
    return
  }

  if (event.key === 'v' || event.key === 'V') {
    if (!shouldHandleNodePaste(event)) return
    if (pasteNodes()) {
      event.preventDefault()
      focusCanvas()
    }
    return
  }

  if (isTypingTarget(event.target)) return

  if (event.key === 'z' && !event.shiftKey) {
    event.preventDefault()
    undoLayout()
  } else if (event.key === 'z' && event.shiftKey || event.key === 'y') {
    event.preventDefault()
    redoLayout()
  }
}

function preventSelectStart(event: Event) {
  event.preventDefault()
}

function stopPaletteDragListeners() {
  document.removeEventListener('mousemove', onPaletteDragMove)
  document.removeEventListener('mouseup', onPaletteDragEnd, true)
  document.removeEventListener('selectstart', preventSelectStart)
}

function isPaletteNodeDisabled(meta: WorkflowNodeTypeMeta) {
  return meta.type === 'agent' && props.agentNodeEnabled === false
}

function showPaletteNodeDisabledToast(meta: WorkflowNodeTypeMeta) {
  if (!isPaletteNodeDisabled(meta)) return false
  toast.show(t('agent.addModelFirst'), 'info')
  return true
}

function onPaletteMouseDown(event: MouseEvent, meta: WorkflowNodeTypeMeta) {
  event.preventDefault()
  if (showPaletteNodeDisabledToast(meta)) return
  paletteDrag.value = {
    type: meta.type,
    label: t(meta.labelKey),
    color: meta.color,
    startX: event.clientX,
    startY: event.clientY,
    moved: false,
    x: event.clientX,
    y: event.clientY,
  }
  window.getSelection()?.removeAllRanges()
  document.addEventListener('mousemove', onPaletteDragMove)
  document.addEventListener('mouseup', onPaletteDragEnd, true)
  document.addEventListener('selectstart', preventSelectStart)
}

function onPaletteClick(event: MouseEvent, meta: WorkflowNodeTypeMeta) {
  if (!isPaletteNodeDisabled(meta)) return
  event.preventDefault()
  if (event.detail !== 0) return
  showPaletteNodeDisabledToast(meta)
}

function onPaletteDragMove(event: MouseEvent) {
  if (!paletteDrag.value) return
  const dx = event.clientX - paletteDrag.value.startX
  const dy = event.clientY - paletteDrag.value.startY
  if (!paletteDrag.value.moved && Math.hypot(dx, dy) < PALETTE_DRAG_THRESHOLD) return
  paletteDrag.value = {
    ...paletteDrag.value,
    moved: true,
    x: event.clientX,
    y: event.clientY,
  }
  paletteDropActive.value = isClientInCanvas(event.clientX, event.clientY)
}

function onPaletteDragEnd(event: MouseEvent) {
  const drag = paletteDrag.value
  stopPaletteDragListeners()
  paletteDrag.value = null
  paletteDropActive.value = false
  if (!drag) return

  if (drag.moved && isClientInCanvas(event.clientX, event.clientY)) {
    const world = worldFromClient(event.clientX, event.clientY)
    addNode(drag.type, drag.label, world)
    focusCanvas()
  } else if (!drag.moved) {
    addNode(drag.type, drag.label)
    focusCanvas()
  }
}

onMounted(() => {
  canvasEl.value?.addEventListener('wheel', onCanvasWheel, { passive: false })
  window.addEventListener('keydown', onCanvasKeyDown)
  // 分享下拉的「点外部关闭 / Esc 关闭」挂在 document 上：菜单开着时用户很可能直接点画布
  // 空白处或别的面板，只有 document 级监听才能都覆盖到。mousedown 用捕获阶段，
  // 免得被画布自己的 mousedown（框选 / 平移）先吞掉。
  document.addEventListener('mousedown', onShareDocumentMouseDown, true)
  document.addEventListener('keydown', onShareDocumentKeydown)
  applyDefaultView()
})

watch(() => props.centerTrigger, () => {
  clearLayoutHistory()
  selectedNodeIds.value = []
  applyDefaultView()
})

onBeforeUnmount(() => {
  canvasEl.value?.removeEventListener('wheel', onCanvasWheel)
  window.removeEventListener('keydown', onCanvasKeyDown)
  document.removeEventListener('keydown', onConnectDropEscape, true)
  document.removeEventListener('mousedown', onShareDocumentMouseDown, true)
  document.removeEventListener('keydown', onShareDocumentKeydown)
  stopPaletteDragListeners()
})

defineExpose({ focusCanvas, removeSelectedNodes, removeEdge })

function nodeColor(type: WorkflowNode['type']) {
  return getNodeTypeMeta(type)?.color ?? '#8a8f96'
}

function nodeRunStatus(nodeId: string) {
  return props.runNodeStates?.[nodeId]?.status
}

function edgeRunState(edgeId: string): 'active' | 'completed' | null {
  const states = props.runNodeStates
  if (!states) return null

  const edge = edges.value.find((item) => item.id === edgeId)
  if (!edge) return null

  const sourceState = states[edge.source]
  const targetState = states[edge.target]

  if (targetState?.status === 'running') return 'active'

  if (
    sourceState?.status === 'completed'
    && targetState
    && targetState.status !== 'pending'
  ) {
    return 'completed'
  }

  return null
}
</script>

<template>
  <div
    class="workflow-canvas-shell"
    :class="{ readonly: props.readonly, 'palette-collapsed': paletteCollapsed && !props.readonly }"
  >
    <aside v-if="!props.readonly" class="workflow-palette" :class="{ collapsed: paletteCollapsed }">
      <div class="workflow-palette-head">
        <h3 v-show="!paletteCollapsed">{{ t('workflow.palette') }}</h3>
        <button
          type="button"
          class="palette-toggle"
          :aria-expanded="!paletteCollapsed"
          @click="paletteCollapsed = !paletteCollapsed"
          @mouseenter="showTooltip($event, paletteCollapsed ? t('workflow.paletteExpand') : t('workflow.paletteCollapse'))"
          @mouseleave="hideTooltip"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" :class="{ collapsed: paletteCollapsed }">
            <path fill="currentColor" d="M6.2 4.2 10.8 8l-4.6 3.8V4.2z" />
          </svg>
        </button>
      </div>
      <div v-show="!paletteCollapsed" class="workflow-palette-list">
        <button
          v-for="meta in WORKFLOW_NODE_TYPES.filter((item) => item.type !== 'start' && item.type !== 'end')"
          :key="meta.type"
          type="button"
          class="palette-item"
          :aria-disabled="isPaletteNodeDisabled(meta)"
          :class="{
            dragging: paletteDrag?.type === meta.type && paletteDrag.moved,
            disabled: isPaletteNodeDisabled(meta),
          }"
          @mousedown="onPaletteMouseDown($event, meta)"
          @click="onPaletteClick($event, meta)"
        >
          <span class="palette-dot" :style="{ background: meta.color }" />
          {{ t(meta.labelKey) }}
        </button>
      </div>
    </aside>

    <div
      ref="canvasEl"
      class="workflow-canvas"
      tabindex="-1"
      :class="{
        'space-pan': false,
        'palette-drop-active': paletteDropActive,
      }"
      @mousedown="!props.readonly && onCanvasMouseDown($event)"
      @mousemove="onCanvasMouseMove"
      @mouseup="onCanvasMouseUp"
    >
      <!--
        「分享」：按钮本身只负责展开下面那个两项菜单，真正的动作（推内容 / 收内容）在
        WorkflowPanel —— 分享要拿「此刻画布上的完整工作流」，而画布只是它的一个子视图。
        菜单与按钮一起放在 .share-anchor 里：这样点空白处关闭可以直接用 document 级别的
        判定（判断点击点是否落在 anchor 内），不必把坐标算到菜单上。
      -->
      <div ref="shareAnchorEl" class="share-anchor" @mousedown.stop>
        <button
          type="button"
          class="share-button"
          :class="{ open: shareMenuOpen }"
          :aria-expanded="shareMenuOpen"
          aria-haspopup="menu"
          @click="toggleShareMenu"
          @mouseenter="showTooltip($event, t('workflow.shareButtonHint'))"
          @mouseleave="hideTooltip"
        >
          {{ t('workflow.shareButton') }}
        </button>
        <Transition name="share-menu">
          <div v-if="shareMenuOpen" class="share-menu" role="menu">
            <button
              type="button"
              class="share-menu-item"
              role="menuitem"
              @click="pickShareMenu('send')"
            >
              {{ t('workflow.shareMenuSend') }}
            </button>
            <button
              type="button"
              class="share-menu-item"
              role="menuitem"
              @click="pickShareMenu('receive')"
            >
              {{ t('workflow.shareMenuReceive') }}
            </button>
          </div>
        </Transition>
      </div>
      <div v-if="!props.readonly" class="workflow-canvas-toolbar">
        <div class="toolbar-functions">
          <button
            type="button"
            class="layout-btn"
            @click="onAutoLayout"
            @mouseenter="showTooltip($event, t('workflow.autoLayoutHint'))"
            @mouseleave="hideTooltip"
          >
            {{ t('workflow.autoLayout') }}
          </button>
          <span class="toolbar-functions-sep" aria-hidden="true" />
          <div class="toolbar-functions-group">
            <button
              type="button"
              class="history-btn"
              :disabled="!canUndoLayout"
              @click="undoLayout"
              @mouseenter="showTooltip($event, `${t('workflow.layoutUndoHint')} (⌘Z)`)"
              @mouseleave="hideTooltip"
            >
              ↶
            </button>
            <button
              type="button"
              class="history-btn"
              :disabled="!canRedoLayout"
              @click="redoLayout"
              @mouseenter="showTooltip($event, `${t('workflow.layoutRedoHint')} (⇧⌘Z)`)"
              @mouseleave="hideTooltip"
            >
              ↷
            </button>
          </div>
        </div>
        <div class="toolbar-hints">
          <span v-if="connectingFrom" class="toolbar-hint connect-hint">{{ t('workflow.connectHint') }}</span>
          <span v-else-if="connectDropMenu" class="toolbar-hint connect-hint">{{ t('workflow.connectDropHint') }}</span>
          <span v-else-if="marqueeStyle && marqueeMode === 'add'" class="toolbar-hint connect-hint">{{ t('workflow.marqueeAddHint') }}</span>
          <span v-else-if="marqueeStyle && marqueeMode === 'subtract'" class="toolbar-hint marquee-subtract-hint">{{ t('workflow.marqueeSubtractHint') }}</span>
          <span v-else class="toolbar-hint pan-hint">{{ t('workflow.panCanvasHint') }}</span>
        </div>
      </div>

      <div
        class="workflow-canvas-stage"
        :style="{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})` }"
      >
        <svg class="workflow-edges workflow-edges-back" aria-hidden="true">
          <path
            v-for="edge in edgePaths"
            :key="edge.id"
            :d="edge.d"
            class="workflow-edge-path"
            :class="{
              selected: selectedEdgeId === edge.id,
              'run-active': edgeRunState(edge.id) === 'active',
              'run-completed': edgeRunState(edge.id) === 'completed',
            }"
          />
        </svg>

        <div
          v-if="marqueeStyle"
          class="workflow-marquee"
          :class="{
            'marquee-add': marqueeMode === 'add',
            'marquee-subtract': marqueeMode === 'subtract',
          }"
          :style="marqueeStyle"
        />

        <div
          v-for="node in nodes"
          :key="node.id"
          class="workflow-node"
          :data-node-id="node.id"
          :class="{
            selected: isNodeSelected(node.id),
            'run-running': nodeRunStatus(node.id) === 'running',
            'run-completed': nodeRunStatus(node.id) === 'completed',
            'run-failed': nodeRunStatus(node.id) === 'failed',
          }"
          :style="{
            left: `${node.position.x}px`,
            top: `${node.position.y}px`,
            '--node-color': nodeColor(node.type),
          }"
          @mousedown="props.readonly ? onReadonlyNodeSelect($event, node) : handleNodeMouseDown($event, node)"
        >
          <div class="workflow-node-head">
            <span class="workflow-node-type">{{ t(getNodeTypeMeta(node.type)?.labelKey ?? '') }}</span>
            <strong>{{ node.label }}</strong>
          </div>
          <span v-if="nodeRunStatus(node.id) === 'running'" class="workflow-node-run-badge">
            {{ t('workflow.nodeRunning') }}
          </span>
          <span v-else-if="nodeRunStatus(node.id) === 'completed'" class="workflow-node-run-badge completed">✓</span>
          <span v-else-if="nodeRunStatus(node.id) === 'failed'" class="workflow-node-run-badge failed">!</span>

          <button
            v-if="getNodeTypeMeta(node.type)?.inputs"
            type="button"
            class="workflow-port workflow-port-in"
            :class="{
              'port-hovered': isPortHovered(node.id, 'in'),
              'port-drop-target': connectingFrom && connectingFrom.nodeId !== node.id && connectingSnapTargetId === node.id,
              'port-drop-invalid': connectingFrom && connectingFrom.nodeId === node.id,
            }"
            :style="{ top: `${nodePortY(node, undefined, 'in')}px` }"
            @mousedown.stop="onInputPortMouseDown"
            @mouseenter="onPortEnter($event, portKey(node.id, 'in'), t('workflow.portConnectInHint'))"
            @mouseleave="onPortLeave(portKey(node.id, 'in'))"
          >
            <span class="workflow-port-icon" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="10" height="10">
                <path d="M10 8H4M4 8L6 6M4 8L6 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </span>
          </button>

          <button
            v-for="handle in getNodeOutputHandles(node)"
            :key="handle"
            type="button"
            class="workflow-port workflow-port-out"
            :class="{
              'port-hovered': isPortHovered(node.id, 'out', handle),
              'port-connecting': connectingFrom?.nodeId === node.id && connectingFrom?.handle === handle,
            }"
            :style="{ top: `${nodePortY(node, handle, 'out')}px` }"
            :disabled="props.readonly"
            @mousedown.stop="!props.readonly && onStartConnect($event, node.id, handle)"
            @mouseenter="onPortEnter($event, portKey(node.id, 'out', handle), outputPortTooltip(handle))"
            @mouseleave="onPortLeave(portKey(node.id, 'out', handle))"
          >
            <span class="workflow-port-icon" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="10" height="10">
                <path d="M8 4V12M8 12L6 10M8 12L10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </span>
          </button>
        </div>

        <svg class="workflow-edges workflow-edges-front" aria-hidden="true">
          <path
            v-if="connectingPreviewPath"
            :d="connectingPreviewPath"
            class="workflow-edge-path connecting-preview"
          />
          <path
            v-for="edge in edgePaths"
            :key="`hit-${edge.id}`"
            :d="edge.d"
            class="workflow-edge-hit"
            @mousedown.stop="props.readonly ? onReadonlyEdgeSelect($event, edge.id) : onEdgeHitMouseDown($event, edge.id)"
          />
        </svg>
      </div>

      <div
        class="workflow-canvas-zoombar"
        @mousedown.stop
      >
        <button
          type="button"
          class="zoom-btn zoom-btn-out"
          :aria-label="t('workflow.zoomOut')"
          @click="onZoomStep(-0.05)"
          @mouseenter="showTooltip($event, t('workflow.zoomOut'))"
          @mouseleave="hideTooltip"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <circle cx="10" cy="10" r="6.25" fill="none" stroke="currentColor" stroke-width="2" />
            <path d="M14.8 14.8L20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
            <path d="M7 10h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
        </button>
        <input
          type="range"
          class="zoom-slider"
          :min="minScale"
          :max="maxScale"
          step="0.01"
          :value="scale"
          :aria-label="t('workflow.zoomSlider')"
          @input="onZoomSliderInput"
          @mouseenter="showTooltip($event, t('workflow.zoomSlider'))"
          @mouseleave="hideTooltip"
        />
        <button
          type="button"
          class="zoom-btn zoom-btn-in"
          :aria-label="t('workflow.zoomIn')"
          @click="onZoomStep(0.05)"
          @mouseenter="showTooltip($event, t('workflow.zoomIn'))"
          @mouseleave="hideTooltip"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <circle cx="10" cy="10" r="6.25" fill="none" stroke="currentColor" stroke-width="2" />
            <path d="M14.8 14.8L20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
            <path d="M7 10h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
            <path d="M10 7v6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
        </button>
        <span
          class="zoom-level"
          @mouseenter="showTooltip($event, zoomPercentLabel())"
          @mouseleave="hideTooltip"
        >
          {{ Math.round(scale * 100) }}%
        </span>
      </div>
    </div>
    <FloatingTooltip :tooltip="floatingTooltip" />

    <Teleport to="body">
      <div
        v-if="connectDropMenu"
        class="connect-drop-overlay"
        @mousedown="dismissConnectDropMenu"
      >
        <div
          class="connect-drop-menu"
          role="listbox"
          tabindex="-1"
          :style="{
            left: `${connectDropMenu.clientX}px`,
            top: `${connectDropMenu.clientY}px`,
          }"
          @mousedown.stop
        >
          <p class="connect-drop-title">{{ t('workflow.connectDropTitle') }}</p>
          <button
            v-for="meta in connectDropNodeTypes"
            :key="meta.type"
            type="button"
            class="connect-drop-option"
            role="option"
            @click.stop="onPickConnectDropNode(meta)"
          >
            <span class="palette-dot" :style="{ background: meta.color }" />
            {{ t(meta.labelKey) }}
          </button>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div
        v-if="paletteDrag?.moved"
        class="palette-drag-ghost"
        :style="{ left: `${paletteDrag.x}px`, top: `${paletteDrag.y}px` }"
      >
        <span class="palette-dot" :style="{ background: paletteDrag.color }" />
        {{ paletteDrag.label }}
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.workflow-canvas-shell {
  display: grid;
  grid-template-columns: 180px minmax(0, 1fr);
  min-height: 0;
  flex: 1;
  transition: grid-template-columns 0.22s var(--ease-out);
}

.workflow-canvas-shell.palette-collapsed {
  grid-template-columns: 2.25rem minmax(0, 1fr);
}

.workflow-canvas-shell.readonly {
  grid-template-columns: minmax(0, 1fr);
}

.workflow-canvas-shell.readonly .workflow-node {
  cursor: pointer;
}

.workflow-palette {
  border-right: 1px solid var(--border);
  background: var(--bg-base);
  padding: 0.75rem 0.55rem;
  overflow: hidden;
  min-width: 0;
}

.workflow-palette.collapsed {
  padding: 0.75rem 0.35rem;
}

.workflow-palette-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
  margin-bottom: 0.65rem;
}

.workflow-palette.collapsed .workflow-palette-head {
  justify-content: center;
  margin-bottom: 0;
}

.workflow-palette-head h3 {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--text-muted);
  min-width: 0;
}

.palette-toggle {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text-muted);
  box-shadow: none;
  cursor: pointer;
}

.palette-toggle:hover {
  color: var(--text);
  border-color: rgba(184, 149, 106, 0.35);
  background: var(--surface-raised);
}

.palette-toggle svg {
  width: 0.85rem;
  height: 0.85rem;
  transform: rotate(180deg);
  transition: transform 0.22s var(--ease-out);
}

.palette-toggle svg.collapsed {
  transform: rotate(0deg);
}

.workflow-palette-list {
  overflow-y: auto;
  max-height: 100%;
}

.palette-item {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  width: 100%;
  margin-bottom: 0.35rem;
  padding: 0.45rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  text-align: left;
  cursor: grab;
  box-shadow: none;
}

.palette-item.dragging {
  opacity: 0.45;
}

.palette-item.disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.palette-item:active {
  cursor: grabbing;
}

.palette-item.disabled:active {
  cursor: not-allowed;
}

.palette-item:hover {
  border-color: rgba(184, 149, 106, 0.35);
  background: var(--surface-raised);
  transform: none;
}

.palette-item.disabled:hover {
  border-color: var(--border);
  background: var(--surface);
}

.palette-dot {
  width: 0.55rem;
  height: 0.55rem;
  border-radius: 999px;
  flex-shrink: 0;
}

.palette-drag-ghost {
  position: fixed;
  z-index: 200;
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.45rem 0.65rem;
  border: 1px solid rgba(184, 149, 106, 0.45);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  pointer-events: none;
  transform: translate(-50%, -50%);
  box-shadow: var(--shadow-float);
}

.workflow-canvas.palette-drop-active {
  outline: 2px dashed rgba(184, 149, 106, 0.45);
  outline-offset: -2px;
}

.workflow-canvas {
  position: relative;
  min-height: 0;
  overflow: hidden;
  user-select: none;
  background:
    radial-gradient(circle at 1px 1px, rgba(184, 149, 106, 0.18) 1px, transparent 0),
    var(--bg-base);
  background-size: 20px 20px;
  cursor: crosshair;
}

.workflow-canvas:focus {
  outline: none;
}

.share-anchor {
  position: absolute;
  top: 1.2rem;
  left: 0.65rem;
  z-index: 3;
}

.share-button {
  border-radius: 10px;
  background: rgba(255, 252, 247, 0.9);
  border: 1px solid rgba(184, 149, 106, 0.22);
  box-shadow: var(--shadow-raised-sm);
  backdrop-filter: blur(8px);
  padding: 0.35rem 0.65rem;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-secondary);
  cursor: pointer;
}

.share-button.open,
.share-button:focus-visible {
  border-color: var(--primary-ring);
  color: var(--primary-hover);
  outline: none;
}

/*
 * 下拉菜单：与「选择节点类型」（.connect-drop-menu）同款视觉，但它挂在按钮下方（绝对定位），
 * 而不是像 connect-drop 那样跟随鼠标坐标。
 */
.share-menu {
  position: absolute;
  top: calc(100% + 0.35rem);
  left: 0;
  z-index: 4;
  min-width: 11.5rem;
  padding: 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.98);
  box-shadow: var(--shadow-float);
}

.share-menu-item {
  display: block;
  width: 100%;
  padding: 0.45rem 0.55rem;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  box-shadow: none;
  white-space: nowrap;
}

.share-menu-item:hover {
  background: rgba(184, 149, 106, 0.12);
  color: var(--text);
  transform: none;
  box-shadow: none;
}

.share-menu-enter-active,
.share-menu-leave-active {
  transition:
    opacity 0.16s var(--ease-out),
    transform 0.16s var(--ease-spring);
}

.share-menu-enter-from,
.share-menu-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(0.97);
}

.workflow-canvas-toolbar {
  position: absolute;
  top: 0.65rem;
  right: 0.65rem;
  z-index: 2;
  display: flex;
  align-items: stretch;
  width: max-content;
  max-width: calc(100% - 1.3rem);
  gap: 0.45rem;
  padding: 0.35rem;
  border-radius: 10px;
  background: rgba(255, 252, 247, 0.9);
  border: 1px solid rgba(184, 149, 106, 0.22);
  box-shadow:
    var(--shadow-raised-sm),
    inset 0 1px 0 rgba(255, 255, 255, 0.75);
  backdrop-filter: blur(8px);
}

.toolbar-functions {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  flex-shrink: 0;
  padding: 0.22rem 0.45rem;
  border-radius: 8px;
  background: linear-gradient(
    145deg,
    rgba(255, 255, 255, 0.98) 0%,
    rgba(248, 240, 230, 0.88) 100%
  );
  border: 1px solid rgba(184, 149, 106, 0.24);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.9),
    0 1px 2px rgba(82, 68, 52, 0.06);
}

.toolbar-functions-sep {
  width: 1px;
  height: 1.1rem;
  margin: 0 0.05rem;
  background: rgba(184, 149, 106, 0.28);
  flex-shrink: 0;
}

.toolbar-functions-group {
  display: flex;
  align-items: center;
  gap: 0.2rem;
}

.toolbar-hints {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  padding: 0.28rem 0.65rem;
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.07);
  border: 1px dashed rgba(184, 149, 106, 0.22);
}

.toolbar-hint {
  font-size: var(--text-xs);
  line-height: 1.4;
  color: var(--text-muted);
  white-space: nowrap;
}

.workflow-canvas-toolbar button {
  width: 1.5rem;
  height: 1.5rem;
  padding: 0;
  box-shadow: none;
}

.workflow-canvas-toolbar .layout-btn {
  width: auto;
  height: auto;
  padding: 0.22rem 0.6rem;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-secondary);
  white-space: nowrap;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.72);
}

.workflow-canvas-toolbar .layout-btn:hover {
  color: var(--text);
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(255, 255, 255, 0.95);
}

.workflow-canvas-toolbar .history-btn {
  font-size: 15px;
  line-height: 1;
  border-radius: 6px;
  border: 1px solid transparent;
}

.workflow-canvas-toolbar .history-btn:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.28);
  background: rgba(184, 149, 106, 0.1);
}

.workflow-canvas-toolbar .history-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.connect-hint {
  color: var(--primary-hover);
  font-weight: 500;
}

.marquee-subtract-hint {
  color: var(--danger);
  font-weight: 500;
}

.pan-hint {
  color: var(--text-faint);
}

.workflow-canvas-zoombar {
  position: absolute;
  left: 50%;
  bottom: 0.75rem;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.4rem 0.75rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.94);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-raised-sm);
  transform: translateX(-50%);
}

.workflow-canvas-zoombar .zoom-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border-radius: 10px;
  border: 1px solid var(--border-strong);
  background: linear-gradient(180deg, var(--surface) 0%, var(--bg-deep) 100%);
  color: var(--text-secondary);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);
  transition:
    border-color 0.15s ease,
    background 0.15s ease,
    color 0.15s ease,
    transform 0.12s ease,
    box-shadow 0.15s ease;
}

.workflow-canvas-zoombar .zoom-btn svg {
  display: block;
}

.workflow-canvas-zoombar .zoom-btn:hover {
  border-color: rgba(184, 149, 106, 0.58);
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  box-shadow: 0 2px 6px rgba(184, 149, 106, 0.16);
}

.workflow-canvas-zoombar .zoom-btn:active {
  transform: scale(0.94);
}

.zoom-slider {
  width: 156px;
  height: 6px;
  margin: 0;
  accent-color: var(--primary-hover);
  cursor: pointer;
}

.zoom-slider:focus-visible {
  outline: 2px solid rgba(184, 149, 106, 0.45);
  outline-offset: 2px;
}

.zoom-level {
  min-width: 2.85rem;
  padding-left: 0.15rem;
  text-align: right;
  font-size: var(--text-xs);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
  cursor: default;
  user-select: none;
}

.workflow-canvas-stage {
  position: absolute;
  inset: 0;
  transform-origin: 0 0;
}

.workflow-marquee {
  position: absolute;
  z-index: 4;
  border: 1px solid rgba(184, 149, 106, 0.75);
  background: rgba(184, 149, 106, 0.12);
  border-radius: 4px;
  pointer-events: none;
}

.workflow-marquee.marquee-add {
  border-color: rgba(46, 125, 50, 0.75);
  background: rgba(46, 125, 50, 0.12);
}

.workflow-marquee.marquee-subtract {
  border-color: rgba(220, 53, 69, 0.75);
  background: rgba(220, 53, 69, 0.12);
}

.workflow-edges {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
  z-index: 0;
}

.workflow-edges-front {
  z-index: 2;
  pointer-events: none;
}

.workflow-edges-front .workflow-edge-hit {
  pointer-events: stroke;
}

.workflow-edge-hit {
  fill: none;
  stroke: transparent;
  stroke-width: 14;
  cursor: pointer;
}

.workflow-edge-path {
  fill: none;
  stroke: rgba(184, 149, 106, 0.55);
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  pointer-events: none;
  transition: stroke 0.15s ease, stroke-width 0.15s ease;
}

.workflow-edge-path.selected {
  stroke: rgba(184, 149, 106, 0.95);
  stroke-width: 3;
}

.workflow-edge-path.run-completed {
  stroke: rgba(62, 158, 95, 0.88);
  stroke-width: 2.5;
}

.workflow-edge-path.run-active {
  stroke: rgba(48, 176, 102, 0.95);
  stroke-width: 2.5;
  stroke-dasharray: 10 7;
  animation: workflow-edge-flow 0.65s linear infinite;
  filter: drop-shadow(0 0 4px rgba(48, 176, 102, 0.35));
}

.workflow-edge-path.selected.run-completed,
.workflow-edge-path.selected.run-active {
  stroke: rgba(184, 149, 106, 0.95);
  stroke-width: 3;
  stroke-dasharray: none;
  animation: none;
  filter: none;
}

@keyframes workflow-edge-flow {
  to {
    stroke-dashoffset: -17;
  }
}

.workflow-edge-path.connecting-preview {
  stroke: rgba(184, 149, 106, 0.9);
  stroke-width: 2.5;
  stroke-dasharray: 7 5;
  pointer-events: none;
}

.workflow-node {
  position: absolute;
  z-index: 3;
  overflow: visible;
  width: 180px;
  min-height: 72px;
  padding: 0.55rem 0.65rem;
  border-radius: 10px;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-left: 3px solid var(--node-color);
  background: rgba(255, 255, 255, 0.96);
  box-shadow: var(--shadow-raised-sm);
  cursor: move;
  user-select: none;
}

.workflow-node.selected {
  border-color: rgba(184, 149, 106, 0.55);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.18);
}

.workflow-node.run-running {
  border-color: rgba(184, 149, 106, 0.75);
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.22);
  animation: workflow-node-pulse 1.2s ease-in-out infinite;
}

.workflow-node.run-completed {
  border-color: rgba(46, 125, 50, 0.45);
  box-shadow: 0 0 0 2px rgba(46, 125, 50, 0.12);
}

.workflow-node.run-failed {
  border-color: rgba(220, 53, 69, 0.55);
  box-shadow: 0 0 0 2px rgba(220, 53, 69, 0.15);
}

/* 选中态优先于运行态，避免运行完成后框选无视觉反馈 */
.workflow-node.selected.run-running,
.workflow-node.selected.run-completed,
.workflow-node.selected.run-failed {
  border-color: rgba(184, 149, 106, 0.72);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.28);
  animation: none;
}

.workflow-node-run-badge {
  position: absolute;
  top: 0.4rem;
  right: 0.45rem;
  padding: 0.1rem 0.35rem;
  border-radius: 999px;
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.15);
}

.workflow-node-run-badge.completed {
  color: var(--success-text);
  background: var(--success-bg);
}

.workflow-node-run-badge.failed {
  color: var(--danger);
  background: var(--danger-light);
}

@keyframes workflow-node-pulse {
  0%, 100% { box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.18); }
  50% { box-shadow: 0 0 0 6px rgba(184, 149, 106, 0.28); }
}

.workflow-node-head {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}

.workflow-node-type {
  font-size: 10.5px;
  color: var(--text-faint);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.workflow-node-head strong {
  font-size: var(--text-sm);
  color: var(--text);
}

.workflow-port {
  position: absolute;
  z-index: 4;
  width: v-bind('`${WF_PORT_SIZE}px`');
  height: v-bind('`${WF_PORT_SIZE}px`');
  padding: 0;
  border-radius: 999px;
  border: 2px solid #fff;
  background: var(--node-color);
  box-shadow: 0 0 0 1px rgba(184, 149, 106, 0.35);
  transform: translateY(-50%);
  transition: transform 0.15s ease, box-shadow 0.15s ease;
}

.workflow-port-icon {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  opacity: 0;
  transform: scale(0.6);
  transition: opacity 0.15s ease, transform 0.15s ease;
  pointer-events: none;
}

.workflow-port:hover,
.workflow-port.port-hovered,
.workflow-port.port-drop-target,
.workflow-port.port-connecting {
  transform: translateY(-50%) scale(1.35);
  z-index: 5;
  box-shadow:
    0 0 0 3px rgba(184, 149, 106, 0.45),
    0 2px 8px rgba(0, 0, 0, 0.12);
}

.workflow-port:hover .workflow-port-icon,
.workflow-port.port-hovered .workflow-port-icon,
.workflow-port.port-drop-target .workflow-port-icon,
.workflow-port.port-connecting .workflow-port-icon {
  opacity: 1;
  transform: scale(1);
}

.workflow-port.port-drop-target {
  background: rgba(76, 175, 120, 0.95);
  box-shadow:
    0 0 0 3px rgba(76, 175, 120, 0.35),
    0 2px 8px rgba(76, 175, 120, 0.25);
}

.workflow-port.port-drop-invalid {
  background: rgba(220, 90, 90, 0.95);
  cursor: not-allowed;
  box-shadow:
    0 0 0 3px rgba(220, 90, 90, 0.35),
    0 2px 8px rgba(220, 90, 90, 0.2);
}

.workflow-port.port-drop-invalid .workflow-port-icon {
  opacity: 1;
  transform: scale(1);
}

.workflow-port:disabled {
  cursor: default;
  opacity: 0.6;
}

.workflow-port-in {
  left: v-bind('`${WF_PORT_IN_LEFT}px`');
  cursor: default;
}

.workflow-port-in:hover,
.workflow-port-in.port-hovered {
  cursor: not-allowed;
}

.workflow-port-in.port-drop-target,
.workflow-port-in.port-drop-target:hover,
.workflow-port-in.port-drop-target.port-hovered {
  cursor: copy;
}

.workflow-port-out {
  left: v-bind('WF_PORT_OUT_LEFT');
  cursor: auto;
}

.workflow-port-out:hover,
.workflow-port-out.port-hovered,
.workflow-port-out:active,
.workflow-port-out.port-connecting {
  cursor: auto;
}

.connect-drop-overlay {
  position: fixed;
  inset: 0;
  z-index: 1300;
}

.connect-drop-menu {
  position: fixed;
  z-index: 1310;
  transform: translate(8px, 8px);
  min-width: 10.5rem;
  max-width: min(14rem, 72vw);
  max-height: min(18rem, 60vh);
  overflow-y: auto;
  padding: 0.4rem;
  border-radius: var(--radius-md);
  border: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.98);
  box-shadow: var(--shadow-float);
}

.connect-drop-title {
  margin: 0.15rem 0.45rem 0.35rem;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-muted);
}

.connect-drop-option {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  width: 100%;
  padding: 0.42rem 0.5rem;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  text-align: left;
  cursor: pointer;
  box-shadow: none;
}

.connect-drop-option:hover {
  background: rgba(184, 149, 106, 0.12);
  color: var(--text);
}

.connect-drop-option .palette-dot {
  flex-shrink: 0;
}
</style>

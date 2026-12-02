<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { useImagePreview } from '@/composables/useImagePreview'

const { t } = useI18n({ useScope: 'global' })
const { active, close } = useImagePreview()

const scale = ref(1)
const rotation = ref(0)
const translateX = ref(0)
const translateY = ref(0)
const isPanning = ref(false)
let panStartX = 0
let panStartY = 0
let panOriginX = 0
let panOriginY = 0
let pendingWheelDelta = 0
let wheelFrame = 0

const ZOOM_MIN = 0.25
const ZOOM_MAX = 6
const BUTTON_ZOOM_STEP = 0.25
const WHEEL_ZOOM_STEP = 0.015

const imageStyle = computed(() => ({
  transform: `translate(${translateX.value}px, ${translateY.value}px) scale(${scale.value}) rotate(${rotation.value}deg)`,
}))

const scaleLabel = computed(() => `${Math.round(scale.value * 100)}%`)

function resetPosition() {
  translateX.value = 0
  translateY.value = 0
  isPanning.value = false
}

watch(active, () => {
  scale.value = 1
  rotation.value = 0
  resetPosition()
})

function zoomIn() {
  scale.value = Math.min(ZOOM_MAX, +(scale.value + BUTTON_ZOOM_STEP).toFixed(2))
}

function zoomOut() {
  scale.value = Math.max(ZOOM_MIN, +(scale.value - BUTTON_ZOOM_STEP).toFixed(2))
}

function rotateLeft() {
  rotation.value -= 90
}

function rotateRight() {
  rotation.value += 90
}

function resetView() {
  scale.value = 1
  rotation.value = 0
  resetPosition()
}

function handleWheel(event: WheelEvent) {
  event.preventDefault()
  pendingWheelDelta += event.deltaY
  if (wheelFrame) return

  wheelFrame = requestAnimationFrame(() => {
    const delta = pendingWheelDelta > 0 ? -WHEEL_ZOOM_STEP : WHEEL_ZOOM_STEP
    pendingWheelDelta = 0
    wheelFrame = 0
    scale.value = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, +(scale.value + delta).toFixed(2)))
  })
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

async function resolveDownloadPayload() {
  const item = active.value
  if (!item) return null

  if (item.data) {
    return { name: item.name, mimeType: item.mimeType, data: item.data }
  }

  if (item.src.startsWith('http://') || item.src.startsWith('https://')) {
    const res = await fetch(item.src)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const blob = await res.blob()
    const mimeType = blob.type || item.mimeType || 'image/png'
    const data = await blobToBase64(blob)
    return { name: item.name, mimeType, data }
  }

  return null
}

async function handleDownload() {
  try {
    const payload = await resolveDownloadPayload()
    if (!payload) return
    await bridge.app.saveFile(payload)
  } catch {
    // save dialog cancelled or failed
  }
}

function handleOverlayClick(event: MouseEvent) {
  if (event.target === event.currentTarget) close()
}

function handlePanStart(event: PointerEvent) {
  if (event.button !== 0) return
  event.preventDefault()
  isPanning.value = true
  panStartX = event.clientX
  panStartY = event.clientY
  panOriginX = translateX.value
  panOriginY = translateY.value
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}

function handlePanMove(event: PointerEvent) {
  if (!isPanning.value) return
  event.preventDefault()
  translateX.value = panOriginX + event.clientX - panStartX
  translateY.value = panOriginY + event.clientY - panStartY
}

function handlePanEnd(event: PointerEvent) {
  if (!isPanning.value) return
  isPanning.value = false
  const target = event.currentTarget as HTMLElement
  if (target.hasPointerCapture(event.pointerId)) {
    target.releasePointerCapture(event.pointerId)
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (!active.value) return
  if (event.key === 'Escape') {
    close()
    return
  }
  if (event.key === '+' || event.key === '=') {
    event.preventDefault()
    zoomIn()
  }
  if (event.key === '-') {
    event.preventDefault()
    zoomOut()
  }
  if (event.key === 'r' || event.key === 'R') {
    rotateRight()
  }
  if (event.key === '0') {
    resetView()
  }
}

onMounted(() => document.addEventListener('keydown', handleKeydown))
onUnmounted(() => {
  document.removeEventListener('keydown', handleKeydown)
  if (wheelFrame) cancelAnimationFrame(wheelFrame)
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="active"
      class="image-preview-overlay"
      @click="handleOverlayClick"
    >
      <div class="image-preview-panel">
        <div class="image-preview-toolbar">
          <span class="image-preview-title">{{ active.name }}</span>
          <div class="image-preview-controls">
            <button type="button" class="icon-btn" :title="t('agent.imageZoomOut')" @click="zoomOut">
              <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M3 8h10v1H3z" /></svg>
            </button>
            <span class="scale-label">{{ scaleLabel }}</span>
            <button type="button" class="icon-btn" :title="t('agent.imageZoomIn')" @click="zoomIn">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path fill="currentColor" d="M7.25 3h1.5v4.25H13v1.5H8.75V13h-1.5V8.75H3v-1.5h4.25V3z" />
              </svg>
            </button>
            <span class="toolbar-divider" />
            <button type="button" class="icon-btn" :title="t('agent.imageRotateLeft')" @click="rotateLeft">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1.8"
                  d="M7.8 6.2 4.3 9.7l3.5 3.5M4.8 9.7h7.7a5.2 5.2 0 1 1-4.7 7.4"
                />
              </svg>
            </button>
            <button type="button" class="icon-btn" :title="t('agent.imageRotateRight')" @click="rotateRight">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1.8"
                  d="m16.2 6.2 3.5 3.5-3.5 3.5M19.2 9.7h-7.7a5.2 5.2 0 1 0 4.7 7.4"
                />
              </svg>
            </button>
            <button type="button" class="icon-btn" :title="t('agent.imageResetView')" @click="resetView">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1.8"
                  d="M8 4.8H5.8a1 1 0 0 0-1 1V8m0 8v2.2a1 1 0 0 0 1 1H8m8-14.4h2.2a1 1 0 0 1 1 1V8m0 8v2.2a1 1 0 0 1-1 1H16M9 12h6m-3-3v6"
                />
              </svg>
            </button>
          </div>
          <div class="image-preview-actions">
            <button type="button" class="preview-btn" @click="handleDownload">
              {{ t('agent.imageDownload') }}
            </button>
            <button type="button" class="preview-btn preview-btn-ghost" @click="close">
              {{ t('common.close') }}
            </button>
          </div>
        </div>
        <div
          class="image-preview-body"
          :class="{ 'is-panning': isPanning }"
          @wheel="handleWheel"
          @pointerdown="handlePanStart"
          @pointermove="handlePanMove"
          @pointerup="handlePanEnd"
          @pointercancel="handlePanEnd"
          @lostpointercapture="handlePanEnd"
        >
          <img
            class="image-preview-img"
            data-copyable-image="true"
            :src="active.src"
            :alt="active.name"
            :style="imageStyle"
            draggable="false"
            @dblclick="resetView"
          />
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.image-preview-overlay {
  position: fixed;
  inset: 0;
  z-index: 5999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(58, 54, 50, 0.45);
  backdrop-filter: blur(8px);
  -webkit-app-region: no-drag;
}

.image-preview-panel {
  display: flex;
  flex-direction: column;
  width: min(96vw, 1200px);
  height: 92vh;
  border-radius: var(--radius-xl);
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-float);
  overflow: hidden;
  -webkit-app-region: no-drag;
}

.image-preview-toolbar {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.65rem 0.85rem;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
  -webkit-app-region: no-drag;
}

.image-preview-title {
  flex: 1;
  min-width: 0;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.image-preview-controls {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  flex-shrink: 0;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text-secondary);
  cursor: pointer;
  box-shadow: var(--shadow-raised-sm);
  transition: transform var(--transition-fast), box-shadow var(--transition-normal);
  -webkit-app-region: no-drag;
}

.icon-btn:hover {
  border-color: var(--primary);
  color: var(--primary);
  background: var(--primary-light);
  transform: translateY(-1px);
}

.icon-btn:active {
  transform: scale(0.94);
  box-shadow: var(--shadow-inset-sm);
}

.icon-btn svg {
  width: 1rem;
  height: 1rem;
}

.scale-label {
  min-width: 3rem;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  text-align: center;
  user-select: none;
}

.toolbar-divider {
  width: 1px;
  height: 1.25rem;
  margin: 0 0.15rem;
  background: var(--border);
}

.image-preview-actions {
  display: flex;
  gap: 0.5rem;
  flex-shrink: 0;
}

.preview-btn {
  padding: 0.35rem 0.75rem;
  font-size: 13px;
  -webkit-app-region: no-drag;
}

.preview-btn-ghost {
  background: transparent;
}

.image-preview-body {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
  min-height: 0;
  padding: 1.5rem;
  overflow: hidden;
  background: var(--code-panel-bg);
  cursor: grab;
  touch-action: none;
}

.image-preview-body.is-panning {
  cursor: grabbing;
}

.image-preview-img {
  display: block;
  width: auto;
  height: auto;
  max-width: min(calc(96vw - 3rem), 1100px);
  max-height: calc(92vh - 5.5rem);
  object-fit: contain;
  border-radius: 6px;
  transform-origin: center center;
  transition: transform 0.12s ease;
  user-select: none;
  -webkit-user-drag: none;
}
</style>

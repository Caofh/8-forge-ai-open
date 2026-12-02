<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { bridge } from '@/bridge'
import { imageItemFromSrc, useImagePreview } from '@/composables/useImagePreview'
import type { FloatingTooltipState } from '@/composables/useFloatingTooltip'
import { renderMarkdown } from '@/utils/markdown'

const props = defineProps<{
  tooltip: FloatingTooltipState | null
  markdown?: boolean
}>()

const emit = defineEmits<{
  mouseenter: []
  mouseleave: []
}>()

const tooltipHtml = computed(() => (
  props.markdown && props.tooltip ? renderMarkdown(props.tooltip.text) : ''
))

const { open: openImagePreview } = useImagePreview()

const tooltipEl = ref<HTMLElement | null>(null)
const tooltipStyle = ref<Record<string, string>>({})

function updateTooltipPosition() {
  const tooltip = props.tooltip
  if (!tooltip) {
    tooltipStyle.value = {}
    return
  }

  const margin = 12
  const width = tooltipEl.value?.offsetWidth ?? 0
  const height = tooltipEl.value?.offsetHeight ?? 0
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight
  const placement = tooltip.placement ?? 'top'
  let left = tooltip.x
  let top = tooltip.y
  let arrowLeft = width / 2
  let arrowTop = height / 2

  if (placement === 'top' || placement === 'bottom') {
    const halfWidth = width / 2
    left = width
      ? Math.min(Math.max(tooltip.x, margin + halfWidth), viewportWidth - margin - halfWidth)
      : tooltip.x
    top = tooltip.y
    arrowLeft = width
      ? Math.min(Math.max(tooltip.x - (left - halfWidth), 10), width - 10)
      : halfWidth
  } else if (placement === 'right') {
    const maxLeft = Math.max(margin, viewportWidth - margin - width)
    left = Math.min(Math.max(tooltip.x, margin), maxLeft)
    top = Math.min(
      Math.max(tooltip.y, margin + height / 2),
      viewportHeight - margin - height / 2,
    )
    arrowLeft = 0
    arrowTop = height / 2
  } else if (placement === 'left') {
    const maxLeft = Math.max(margin, viewportWidth - margin - width)
    left = Math.min(Math.max(tooltip.x - width, margin), maxLeft)
    top = Math.min(
      Math.max(tooltip.y, margin + height / 2),
      viewportHeight - margin - height / 2,
    )
    arrowLeft = width
    arrowTop = height / 2
  }

  tooltipStyle.value = {
    top: `${top}px`,
    left: `${left}px`,
    '--tooltip-arrow-left': `${arrowLeft}px`,
    '--tooltip-arrow-top': `${arrowTop}px`,
  }
}

watch(
  () => props.tooltip,
  async () => {
    await nextTick()
    updateTooltipPosition()
  },
  { immediate: true },
)

onMounted(() => {
  window.addEventListener('resize', updateTooltipPosition)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', updateTooltipPosition)
})

function isSafeHttpUrl(url: string) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function onTooltipClick(event: MouseEvent) {
  event.stopPropagation()
  if (!props.markdown) return

  const img = (event.target as HTMLElement).closest('img')
  if (img && tooltipEl.value?.contains(img)) {
    const src = img.getAttribute('src')
    if (!src) return
    event.preventDefault()
    openImagePreview(imageItemFromSrc(src, img.getAttribute('alt') || 'image'))
    return
  }

  const anchor = (event.target as HTMLElement).closest('a')
  if (!anchor || !tooltipEl.value?.contains(anchor)) return

  event.preventDefault()

  const href = anchor.getAttribute('href')
  if (!href || !isSafeHttpUrl(href)) return

  void bridge.app.openExternal(href)
}

function onTooltipMouseDown(event: MouseEvent) {
  event.stopPropagation()
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="tooltip"
      ref="tooltipEl"
      class="floating-tooltip"
      :class="[
        `placement-${tooltip.placement ?? 'top'}`,
        tooltip.variant ? `variant-${tooltip.variant}` : null,
      ]"
      :style="tooltipStyle"
      role="tooltip"
      @mousedown="onTooltipMouseDown"
      @click="onTooltipClick"
      @mouseenter="emit('mouseenter')"
      @mouseleave="emit('mouseleave')"
    >
      <div v-if="markdown" class="floating-tooltip-markdown" v-html="tooltipHtml" />
      <template v-else>{{ tooltip.text }}</template>
    </div>
  </Teleport>
</template>

<style scoped>
.floating-tooltip {
  position: fixed;
  z-index: 5000;
  transform: translate(-50%, calc(-100% + 2px));
  width: max-content;
  max-width: min(22rem, calc(100vw - 2rem));
  padding: 0.42rem 0.58rem;
  border-radius: 9px;
  border: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.98);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 700;
  line-height: 1.45;
  text-align: left;
  white-space: pre-line;
  overflow-wrap: break-word;
  box-shadow:
    0 10px 26px rgba(82, 68, 52, 0.14),
    0 2px 8px rgba(82, 68, 52, 0.08);
  pointer-events: none;
}

.floating-tooltip.variant-branch-name {
  border-color: rgba(209, 178, 134, 0.28);
  background: rgba(52, 41, 31, 0.96);
  color: rgba(255, 252, 247, 0.98);
  box-shadow:
    0 14px 34px rgba(48, 36, 26, 0.24),
    0 4px 12px rgba(48, 36, 26, 0.16);
}

.floating-tooltip.placement-right,
.floating-tooltip.placement-left {
  transform: translate(0, -50%);
}

.floating-tooltip:has(.floating-tooltip-markdown) {
  min-width: 12rem;
  max-width: min(20rem, calc(100vw - 2rem));
  max-height: min(30rem, calc(100vh - 4rem));
  overflow: auto;
  padding: 0.72rem 0.84rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.98);
  color: var(--text);
  font-size: var(--text-sm);
  white-space: normal;
  pointer-events: auto;
  box-shadow:
    0 18px 48px rgba(82, 68, 52, 0.16),
    0 6px 18px rgba(82, 68, 52, 0.1),
    inset 0 1px 0 rgba(255, 255, 255, 0.92);
}

.floating-tooltip.placement-bottom {
  transform: translate(-50%, 0);
}

.floating-tooltip::after {
  content: none;
}

.floating-tooltip.placement-bottom::after,
.floating-tooltip.placement-right::after,
.floating-tooltip.placement-left::after {
  content: '';
  position: absolute;
  left: var(--tooltip-arrow-left, 50%);
  top: var(--tooltip-arrow-top, auto);
  bottom: auto;
  width: 8px;
  height: 8px;
  transform: translateX(-50%) rotate(45deg);
  background: rgba(255, 255, 255, 0.98);
  border-right: 1px solid rgba(184, 149, 106, 0.22);
  border-bottom: 1px solid rgba(184, 149, 106, 0.22);
}

.floating-tooltip.placement-bottom::after {
  top: -4px;
  bottom: auto;
  border: 0;
  border-left: 1px solid rgba(184, 149, 106, 0.22);
  border-top: 1px solid rgba(184, 149, 106, 0.22);
}

.floating-tooltip.placement-right::after {
  left: -4px;
  top: var(--tooltip-arrow-top, 50%);
  transform: translateY(-50%) rotate(45deg);
  border-right: 0;
  border-bottom: 0;
  border-left: 1px solid rgba(184, 149, 106, 0.22);
  border-bottom: 1px solid rgba(184, 149, 106, 0.22);
}

.floating-tooltip.placement-left::after {
  left: auto;
  right: -4px;
  top: var(--tooltip-arrow-top, 50%);
  transform: translateY(-50%) rotate(45deg);
  border-left: 0;
  border-top: 0;
  border-right: 1px solid rgba(184, 149, 106, 0.22);
  border-top: 1px solid rgba(184, 149, 106, 0.22);
}

.floating-tooltip-markdown {
  line-height: 1.6;
  color: var(--text);
  font-weight: 650;
}

.floating-tooltip-markdown :deep(:first-child) {
  margin-top: 0;
}

.floating-tooltip-markdown :deep(:last-child) {
  margin-bottom: 0;
}

.floating-tooltip-markdown :deep(p),
.floating-tooltip-markdown :deep(ul),
.floating-tooltip-markdown :deep(ol),
.floating-tooltip-markdown :deep(blockquote),
.floating-tooltip-markdown :deep(pre) {
  margin: 0.55em 0;
}

.floating-tooltip-markdown :deep(h1),
.floating-tooltip-markdown :deep(h2),
.floating-tooltip-markdown :deep(h3),
.floating-tooltip-markdown :deep(h4) {
  margin: 0.3em 0 0.55em;
  color: var(--text);
  font-weight: 800;
  line-height: 1.28;
}

.floating-tooltip-markdown :deep(ul),
.floating-tooltip-markdown :deep(ol) {
  padding-left: 1.35em;
}

.floating-tooltip-markdown :deep(a) {
  color: var(--text-link);
  font-weight: 700;
  text-decoration: none;
  border-bottom: 1px solid rgba(184, 149, 106, 0.28);
  cursor: pointer;
}

.floating-tooltip-markdown :deep(a:not([href])) {
  cursor: auto;
}

.floating-tooltip-markdown :deep(a:hover) {
  color: var(--text-link-hover);
  border-bottom-color: var(--text-link-hover);
}

.floating-tooltip-markdown :deep(code) {
  padding: 0.12em 0.32em;
  border-radius: 4px;
  background: var(--code-bg);
  color: var(--code-text);
  font-size: 0.9em;
}

.floating-tooltip-markdown :deep(pre) {
  padding: 0.65rem 0.75rem;
  border-radius: 8px;
  background: #2a2622e8;
  overflow-x: auto;
}

.floating-tooltip-markdown :deep(pre code) {
  padding: 0;
  background: transparent;
  color: var(--code-panel-text);
}

.floating-tooltip-markdown :deep(blockquote) {
  padding: 0.3em 0.75em;
  border-left: 3px solid var(--primary);
  background: var(--primary-light);
  color: var(--text-secondary);
}

.floating-tooltip-markdown :deep(p:has(> img:only-child)) {
  margin: 0.75em 0;
}

.floating-tooltip-markdown :deep(img) {
  display: block;
  width: auto;
  max-width: min(100%, 16rem);
  max-height: min(46vh, 24rem);
  margin: 0.75em 0;
  padding: 0.5rem;
  border: 1px solid rgba(215, 190, 158, 0.82);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.9);
  object-fit: contain;
  cursor: zoom-in;
  user-select: none;
  transition:
    transform 0.18s var(--ease-out),
    box-shadow 0.18s var(--ease-out),
    border-color 0.18s ease;
  box-shadow:
    0 16px 36px rgba(82, 68, 52, 0.14),
    0 4px 12px rgba(82, 68, 52, 0.08),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.floating-tooltip-markdown :deep(img:hover) {
  border-color: rgba(184, 149, 106, 0.42);
  box-shadow:
    0 16px 36px rgba(82, 68, 52, 0.18),
    0 4px 12px rgba(82, 68, 52, 0.1),
    inset 0 1px 0 rgba(255, 255, 255, 0.92);
  transform: translateY(-1px);
}
</style>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { UserMessageAnchor } from '@/composables/agent/useChatScroll'

defineProps<{
  anchors: UserMessageAnchor[]
  activeAnchorId: string | null
  leftOffset: number
}>()

const emit = defineEmits<{
  select: [messageId: string]
}>()

const { t } = useI18n({ useScope: 'global' })
const messageAnchorsEl = ref<HTMLElement | null>(null)
const anchorTooltip = ref<{ text: string; x: number; y: number } | null>(null)

function isMacOS() {
  if (typeof navigator === 'undefined') return false
  const platform = navigator.platform ?? ''
  const ua = navigator.userAgent ?? ''
  return /Mac/i.test(platform) || /Mac OS/i.test(ua)
}

const isMac = isMacOS()

function showAnchorTooltip(event: Event, preview: string) {
  const target = event.currentTarget
  if (!(target instanceof HTMLElement)) return
  const rect = target.getBoundingClientRect()
  anchorTooltip.value = {
    text: preview,
    x: rect.right + 8,
    y: rect.top + rect.height / 2,
  }
}

function hideAnchorTooltip() {
  anchorTooltip.value = null
}

defineExpose({
  messageAnchorsEl,
  hideAnchorTooltip,
  scrollToBottom: () => {
    requestAnimationFrame(() => {
      const el = messageAnchorsEl.value
      if (!el) return
      el.scrollTop = el.scrollHeight
    })
  },
})
</script>

<template>
  <nav
    ref="messageAnchorsEl"
    class="message-anchors"
    :class="isMac ? 'message-anchors--mac' : 'message-anchors--windows'"
    :style="{ left: `${leftOffset}px` }"
    :aria-label="t('agent.messageAnchorsLabel')"
  >
    <div class="message-anchor-list">
      <div
        v-for="anchor in anchors"
        :key="anchor.id"
        class="message-anchor-item"
      >
        <button
          type="button"
          class="message-anchor-btn"
          :class="{ active: activeAnchorId === anchor.id }"
          :aria-label="t('agent.messageAnchorGoTo', { index: anchor.index })"
          @mouseenter="showAnchorTooltip($event, anchor.preview)"
          @mouseleave="hideAnchorTooltip"
          @focus="showAnchorTooltip($event, anchor.preview)"
          @blur="hideAnchorTooltip"
          @click="emit('select', anchor.id)"
        >
          {{ anchor.index }}
        </button>
      </div>
    </div>
  </nav>

  <Teleport to="body">
    <div
      v-if="anchorTooltip"
      class="message-anchor-tooltip message-anchor-tooltip--floating"
      :style="{
        top: `${anchorTooltip.y}px`,
        left: `${anchorTooltip.x}px`,
      }"
      role="tooltip"
    >
      {{ anchorTooltip.text }}
    </div>
  </Teleport>
</template>

<style scoped>
.message-anchors {
  position: fixed;
  top: 8rem;
  /* transform: translateY(-50%); */
  align-self: start;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.38rem;
  max-height: 45vh;
  margin: 1rem 0;
  /* padding: 0 13px 0 0; */
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
}

.message-anchors::-webkit-scrollbar,
.message-anchors--windows::-webkit-scrollbar,
.message-anchors--mac::-webkit-scrollbar {
  display: none;
  width: 0;
}

.message-anchor-list {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.38rem;
  background: rgba(255, 255, 255, 0.96);
  border: 1px solid rgba(184, 149, 106, 0.14);
  border-radius: 999px;
  padding: 5px;
}

@container chat-main (max-width: 55.5rem) {
  .message-anchor-list {
    background: rgba(255, 255, 255, 0.5);
    border: 1px solid rgba(184, 149, 106, 0);
  }
}

.message-anchor-item {
  position: relative;
  display: flex;
  justify-content: center;
}

.message-anchor-tooltip {
  z-index: 1200;
  width: max-content;
  max-width: min(18rem, 42vw);
  padding: 0.45rem 0.6rem;
  border-radius: 8px;
  border: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.98);
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 500;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  box-shadow:
    0 8px 24px rgba(82, 68, 52, 0.12),
    0 2px 6px rgba(82, 68, 52, 0.08);
  pointer-events: none;
}

.message-anchor-tooltip--floating {
  position: fixed;
  transform: translate(0, -50%);
}

.message-anchor-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.35rem;
  height: 1.35rem;
  padding: 12px;
  border: none;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.06);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  cursor: pointer;
  box-shadow: none;
  transition:
    background 0.15s ease,
    color 0.15s ease,
    transform 0.15s ease;
}

.message-anchor-btn:hover {
  color: var(--text);
  background: rgba(0, 0, 0, 0.1);
  transform: scale(1.06);
}

.message-anchor-btn.active {
  color: #fff;
  background: rgba(80, 80, 80, 0.72);
  box-shadow: none;
}
</style>

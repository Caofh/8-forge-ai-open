<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import type { PendingAttachment } from '@/utils/attachments'

const props = defineProps<{
  attachment: PendingAttachment | null
}>()

const emit = defineEmits<{
  close: []
}>()

const { t, locale } = useI18n({ useScope: 'global' })
const activeTab = ref<'detail' | 'raw'>('detail')
const copied = ref(false)
let copiedTimer: number | null = null

function lineValue(content: string, label: string) {
  return content.match(new RegExp(`^${label}:\\s*(.*)$`, 'm'))?.[1]?.trim() ?? ''
}

const context = computed(() => {
  const raw = props.attachment?.textContent ?? ''
  const domMarker = '\n完整 DOM:'
  const domIndex = raw.indexOf(domMarker)
  const beforeDom = domIndex >= 0 ? raw.slice(0, domIndex) : raw
  const outerHTML = domIndex >= 0
    ? raw.slice(domIndex + domMarker.length).replace(/^\s*\n?/, '')
    : ''
  const ancestorMarker = '\n右键元素祖先链:'
  const ancestorIndex = beforeDom.indexOf(ancestorMarker)
  const ancestorPath = ancestorIndex >= 0
    ? beforeDom.slice(ancestorIndex + ancestorMarker.length).trim()
    : ''
  const addedAt = lineValue(beforeDom, '添加时间')
  const addedDate = addedAt ? new Date(addedAt) : null
  const formattedTime = addedDate && !Number.isNaN(addedDate.getTime())
    ? new Intl.DateTimeFormat(locale.value, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(addedDate)
    : addedAt

  return {
    raw,
    title: lineValue(beforeDom, '页面标题') || props.attachment?.name || '',
    url: lineValue(beforeDom, '页面地址'),
    addedAt: formattedTime,
    source: lineValue(beforeDom, '来源'),
    tag: lineValue(beforeDom, '元素').replace(/^<|>$/g, ''),
    selector: lineValue(beforeDom, '选择器'),
    text: lineValue(beforeDom, '文本'),
    position: lineValue(beforeDom, '位置'),
    ancestorPath,
    outerHTML,
  }
})

function close() {
  emit('close')
}

async function copyRawContext() {
  if (!context.value.raw) return

  try {
    await bridge.app.copyText(context.value.raw)
    copied.value = true
    if (copiedTimer) window.clearTimeout(copiedTimer)
    copiedTimer = window.setTimeout(() => {
      copied.value = false
      copiedTimer = null
    }, 1600)
  } catch (error) {
    copied.value = false
    console.error('[WebviewDomContextPreviewModal] Failed to copy context:', error)
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (!props.attachment || event.key !== 'Escape') return
  event.preventDefault()
  close()
}

watch(
  () => props.attachment,
  () => {
    activeTab.value = 'detail'
    copied.value = false
  },
)

onMounted(() => document.addEventListener('keydown', handleKeydown))
onBeforeUnmount(() => {
  document.removeEventListener('keydown', handleKeydown)
  if (copiedTimer) window.clearTimeout(copiedTimer)
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="attachment"
      class="dom-context-preview-overlay"
      role="presentation"
      @mousedown.self="close"
    >
      <section
        class="dom-context-preview-dialog"
        role="dialog"
        aria-modal="true"
        :aria-label="t('agent.webviewDomContextPreviewTitle')"
      >
        <header class="dom-context-preview-header">
          <div class="dom-context-preview-heading">
            <span class="dom-context-preview-mark" aria-hidden="true">✦</span>
            <div>
              <span class="dom-context-preview-eyebrow">{{ t('agent.webviewDomContextBadge') }}</span>
              <h2>{{ context.title }}</h2>
            </div>
          </div>
          <div class="dom-context-preview-actions">
            <button
              type="button"
              class="dom-context-preview-icon-btn"
              :title="copied ? t('agent.webviewDomContextCopied') : t('agent.webviewDomContextCopy')"
              :aria-label="copied ? t('agent.webviewDomContextCopied') : t('agent.webviewDomContextCopy')"
              @click="copyRawContext"
            >
              <svg v-if="!copied" viewBox="0 0 24 24" aria-hidden="true">
                <rect x="8" y="8" width="10" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.7" />
                <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" fill="none" stroke="currentColor" stroke-width="1.7" />
              </svg>
              <svg v-else viewBox="0 0 24 24" aria-hidden="true">
                <path d="m5 12.5 4.1 4.1L19 6.8" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" />
              </svg>
            </button>
            <button
              type="button"
              class="dom-context-preview-icon-btn"
              :title="t('common.close')"
              :aria-label="t('common.close')"
              @click="close"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.8" />
              </svg>
            </button>
          </div>
        </header>

        <nav class="dom-context-preview-tabs" :aria-label="t('agent.webviewDomContextPreviewTitle')">
          <button
            type="button"
            :class="{ active: activeTab === 'detail' }"
            @click="activeTab = 'detail'"
          >
            {{ t('agent.webviewDomContextDetail') }}
          </button>
          <button
            type="button"
            :class="{ active: activeTab === 'raw' }"
            @click="activeTab = 'raw'"
          >
            {{ t('agent.webviewDomContextRaw') }}
          </button>
        </nav>

        <div v-if="activeTab === 'detail'" class="dom-context-preview-body">
          <dl class="dom-context-preview-meta">
            <div class="wide">
              <dt>{{ t('agent.webviewDomContextUrl') }}</dt>
              <dd>{{ context.url || '-' }}</dd>
            </div>
            <div>
              <dt>{{ t('agent.webviewDomContextSource') }}</dt>
              <dd>{{ context.source || '-' }}</dd>
            </div>
            <div>
              <dt>{{ t('agent.webviewDomContextAddedAt') }}</dt>
              <dd>{{ context.addedAt || '-' }}</dd>
            </div>
            <div>
              <dt>{{ t('agent.webviewDomContextElement') }}</dt>
              <dd><code>&lt;{{ context.tag || 'dom' }}&gt;</code></dd>
            </div>
            <div>
              <dt>{{ t('agent.webviewDomContextPosition') }}</dt>
              <dd>{{ context.position || '-' }}</dd>
            </div>
            <div class="wide">
              <dt>{{ t('agent.webviewDomContextSelector') }}</dt>
              <dd><code>{{ context.selector || '-' }}</code></dd>
            </div>
          </dl>

          <section class="dom-context-preview-section">
            <h3>{{ t('agent.webviewDomContextText') }}</h3>
            <p class="dom-context-preview-text">{{ context.text || t('agent.webviewDomContextEmptyText') }}</p>
          </section>

          <section v-if="context.ancestorPath" class="dom-context-preview-section">
            <h3>{{ t('agent.webviewDomContextAncestors') }}</h3>
            <pre>{{ context.ancestorPath }}</pre>
          </section>

          <section class="dom-context-preview-section dom-context-preview-dom">
            <h3>{{ t('agent.webviewDomContextDom') }}</h3>
            <pre>{{ context.outerHTML || '-' }}</pre>
          </section>
        </div>

        <div v-else class="dom-context-preview-body dom-context-preview-raw">
          <pre>{{ context.raw }}</pre>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.dom-context-preview-overlay {
  position: fixed;
  inset: 0;
  z-index: 3200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: clamp(16px, 3vw, 40px);
  background: rgba(35, 38, 42, 0.46);
  backdrop-filter: blur(5px);
  -webkit-app-region: no-drag;
}

.dom-context-preview-dialog {
  display: flex;
  flex-direction: column;
  width: min(1040px, 96vw);
  height: min(860px, 92vh);
  min-height: 0;
  overflow: hidden;
  border: 1px solid #d9dde3;
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 24px 64px rgba(24, 28, 33, 0.24), 0 4px 14px rgba(24, 28, 33, 0.12);
  color: #24292f;
  -webkit-app-region: no-drag;
}

.dom-context-preview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 72px;
  padding: 12px 16px 12px 20px;
  border-bottom: 1px solid #e2e5e9;
  background: #fff;
}

.dom-context-preview-heading {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.dom-context-preview-heading > div {
  min-width: 0;
}

.dom-context-preview-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 36px;
  height: 36px;
  border-radius: 7px;
  background: #b78446;
  color: #fff;
  font-size: 14px;
}

.dom-context-preview-eyebrow {
  display: block;
  margin-bottom: 3px;
  color: #8a5b25;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.35;
}

.dom-context-preview-heading h2 {
  margin: 0;
  overflow: hidden;
  color: #171a1f;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dom-context-preview-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.dom-context-preview-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  padding: 0;
  border: 1px solid #d9dde3;
  border-radius: 6px;
  background: #fff;
  color: #4b5563;
  box-shadow: 0 1px 2px rgba(24, 28, 33, 0.05);
  cursor: pointer;
}

.dom-context-preview-icon-btn:hover {
  border-color: #b78446;
  background: #faf7f2;
  color: #7a4d1d;
  transform: none;
}

.dom-context-preview-icon-btn:focus-visible,
.dom-context-preview-tabs button:focus-visible {
  outline: 2px solid rgba(183, 132, 70, 0.42);
  outline-offset: 2px;
}

.dom-context-preview-icon-btn svg {
  width: 17px;
  height: 17px;
}

.dom-context-preview-tabs {
  display: flex;
  align-items: stretch;
  gap: 24px;
  flex: 0 0 auto;
  height: 46px;
  padding: 0 20px;
  border-bottom: 1px solid #e2e5e9;
  background: #fafbfc;
}

.dom-context-preview-tabs button {
  position: relative;
  height: 100%;
  padding: 0 8px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: #667085;
  box-shadow: none;
  font-size: 13px;
  font-weight: 600;
}

.dom-context-preview-tabs button::after {
  position: absolute;
  right: 0;
  bottom: -1px;
  left: 0;
  height: 2px;
  background: #a86f2d;
  content: '';
  opacity: 0;
}

.dom-context-preview-tabs button:hover,
.dom-context-preview-tabs button.active {
  color: #171a1f;
  transform: none;
}

.dom-context-preview-tabs button.active::after {
  opacity: 1;
}

.dom-context-preview-body {
  flex: 1;
  min-height: 0;
  padding: 20px 22px 24px;
  overflow: auto;
  overscroll-behavior: contain;
  background: #fff;
  scrollbar-color: #c7ccd2 transparent;
  scrollbar-width: thin;
}

.dom-context-preview-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  margin: 0;
  overflow: hidden;
  border: 1px solid #dfe3e8;
  border-radius: 7px;
  background: #fff;
}

.dom-context-preview-meta > div {
  min-width: 0;
  padding: 12px 14px;
  border-right: 1px solid #e5e8ec;
  border-bottom: 1px solid #e5e8ec;
}

.dom-context-preview-meta > div:nth-child(odd),
.dom-context-preview-meta > div.wide {
  border-right: 0;
}

.dom-context-preview-meta > div.wide {
  grid-column: 1 / -1;
}

.dom-context-preview-meta > div:last-child {
  border-bottom: 0;
}

.dom-context-preview-meta dt {
  margin-bottom: 5px;
  color: #667085;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
}

.dom-context-preview-meta dd {
  min-width: 0;
  margin: 0;
  color: #2f3742;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.dom-context-preview-meta code {
  padding: 2px 5px;
  border-radius: 4px;
  background: #f3f4f6;
  color: #7a4d1d;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
}

.dom-context-preview-section {
  margin-top: 22px;
}

.dom-context-preview-section h3 {
  margin: 0 0 9px;
  color: #20242a;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.4;
}

.dom-context-preview-text {
  margin: 0;
  padding: 12px 14px;
  border-left: 3px solid #d4ab77;
  background: #faf9f7;
  color: #2f3742;
  font-size: 14px;
  line-height: 1.75;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.dom-context-preview-section pre,
.dom-context-preview-raw pre {
  margin: 0;
  padding: 14px 16px;
  overflow: auto;
  border: 1px solid #dfe3e8;
  border-radius: 7px;
  background: #f6f8fa;
  color: #24292f;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 13px;
  font-weight: 450;
  line-height: 1.7;
  tab-size: 2;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  scrollbar-color: #b9c0c8 #f6f8fa;
  scrollbar-width: thin;
}

.dom-context-preview-dom pre {
  max-height: 30rem;
  white-space: pre;
  overflow-wrap: normal;
}

.dom-context-preview-raw {
  padding: 20px 22px 24px;
  background: #fff;
}

.dom-context-preview-raw pre {
  min-height: 100%;
  white-space: pre-wrap;
}

@media (max-width: 700px) {
  .dom-context-preview-overlay {
    padding: 8px;
  }

  .dom-context-preview-dialog {
    width: 100%;
    height: 96vh;
  }

  .dom-context-preview-header {
    min-height: 64px;
    padding-left: 14px;
  }

  .dom-context-preview-mark {
    display: none;
  }

  .dom-context-preview-meta {
    grid-template-columns: minmax(0, 1fr);
  }

  .dom-context-preview-meta > div,
  .dom-context-preview-meta > div.wide {
    grid-column: 1;
    border-right: 0;
  }

  .dom-context-preview-body,
  .dom-context-preview-raw {
    padding: 16px 14px 20px;
  }
}
</style>

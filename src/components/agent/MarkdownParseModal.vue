<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import MessageContent from './MessageContent.vue'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  close: []
}>()

const { t } = useI18n()
const source = ref('')
const textareaRef = ref<HTMLTextAreaElement | null>(null)
/**
 * 预览全屏层：与弹窗共用同一份 source（实时预览），只是把渲染区铺满整个窗口。
 * 关闭弹窗时一并复位，避免下次打开先闪一帧全屏。
 */
const previewFullscreen = ref(false)

watch(
  () => props.open,
  (open) => {
    if (!open) {
      previewFullscreen.value = false
      return
    }
    source.value = ''
    previewFullscreen.value = false
    void nextTick(() => textareaRef.value?.focus())
  },
)

function close() {
  previewFullscreen.value = false
  emit('close')
}

function openPreviewFullscreen() {
  if (!source.value.trim()) return
  previewFullscreen.value = true
}

function closePreviewFullscreen() {
  previewFullscreen.value = false
}

function clearSource() {
  source.value = ''
  void nextTick(() => textareaRef.value?.focus())
}

function handleKeydown(event: KeyboardEvent) {
  if (!props.open) return
  if (event.key !== 'Escape') return
  // 全屏预览时 Esc 只退出全屏，不连弹窗一起关掉（避免误退出已输入的 Markdown）。
  if (previewFullscreen.value) {
    closePreviewFullscreen()
    return
  }
  close()
}

onMounted(() => document.addEventListener('keydown', handleKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', handleKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="markdown-modal-fade">
      <div v-if="open" class="markdown-parse-overlay" @click.self="close">
        <section
          class="markdown-parse-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('agent.markdownParseTitle')"
        >
          <header class="markdown-parse-head">
            <h3>
              {{ t('agent.markdownParseTitle') }}
              <span>{{ t('agent.markdownParseLiveHint') }}</span>
            </h3>
            <button
              type="button"
              class="markdown-parse-close"
              :aria-label="t('common.close')"
              @click="close"
            >
              ×
            </button>
          </header>

          <div class="markdown-parse-body">
            <div class="markdown-parse-pane source">
              <div class="markdown-parse-toolbar">
                <span>{{ t('agent.markdownParseInput') }}</span>
                <button v-if="source" type="button" @click="clearSource">
                  {{ t('agent.markdownParseClear') }}
                </button>
              </div>
              <textarea
                ref="textareaRef"
                v-model="source"
                class="markdown-parse-textarea"
                :placeholder="t('agent.markdownParsePlaceholder')"
                spellcheck="false"
              />
              <div class="markdown-parse-foot">
                <span>{{ source.length }}</span>
                <span class="markdown-parse-live">{{ t('agent.markdownParseLive') }}</span>
              </div>
            </div>

            <div class="markdown-parse-pane preview">
              <div class="markdown-parse-toolbar">
                <span>{{ t('agent.markdownParsePreview') }}</span>
                <button
                  v-if="source.trim()"
                  type="button"
                  class="markdown-parse-fullscreen-btn"
                  @click="openPreviewFullscreen"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.5"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                  {{ t('agent.markdownParseFullscreen') }}
                </button>
              </div>
              <div class="markdown-parse-result">
                <MessageContent
                  v-if="source.trim()"
                  class="markdown-parse-preview"
                  :content="source"
                />
                <p v-else class="markdown-parse-empty">
                  {{ t('agent.markdownParseEmpty') }}
                </p>
              </div>
            </div>
          </div>
        </section>
      </div>
    </Transition>

    <!-- 全屏预览：铺满整个窗口，只渲染预览内容（与弹窗共用同一份 source，仍随输入实时更新）。 -->
    <Transition name="markdown-modal-fade">
      <div
        v-if="open && previewFullscreen"
        class="markdown-preview-fullscreen"
        role="dialog"
        aria-modal="true"
        :aria-label="t('agent.markdownParsePreview')"
      >
        <header class="markdown-preview-fullscreen-head">
          <h3>{{ t('agent.markdownParsePreview') }}</h3>
          <button
            type="button"
            class="markdown-parse-close"
            :aria-label="t('common.close')"
            @click="closePreviewFullscreen"
          >
            ×
          </button>
        </header>
        <div class="markdown-preview-fullscreen-body">
          <MessageContent
            v-if="source.trim()"
            class="markdown-parse-preview markdown-parse-preview-fullscreen"
            :content="source"
          />
          <p v-else class="markdown-parse-empty">
            {{ t('agent.markdownParseEmpty') }}
          </p>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.markdown-parse-overlay {
  position: fixed;
  inset: 0;
  z-index: 2100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2.2rem;
  background: rgba(58, 54, 50, 0.32);
  backdrop-filter: blur(10px);
  -webkit-app-region: no-drag;
}

.markdown-parse-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.markdown-parse-modal {
  display: flex;
  flex-direction: column;
  width: min(1040px, calc(100vw - 4.4rem));
  height: min(650px, calc(100vh - 4.4rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-xl);
  background:
    linear-gradient(145deg, rgba(255, 253, 249, 0.98), rgba(248, 240, 230, 0.94)),
    var(--surface);
  box-shadow: var(--shadow-float), 0 30px 90px rgba(65, 50, 35, 0.26);
}

.markdown-parse-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 4rem;
  padding: 0 1.35rem 0 1.45rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.58);
  backdrop-filter: blur(12px);
}

.markdown-parse-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: var(--text-xl);
  font-weight: 850;
  letter-spacing: 0;
}

.markdown-parse-head h3 span {
  margin-left: 0.45rem;
  color: var(--text-muted);
  font-size: 14px;
  font-weight: 700;
}

.markdown-parse-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.1rem;
  height: 2.1rem;
  padding: 0 0 0.08rem;
  border: 1px solid transparent;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 23px;
  font-weight: 650;
  line-height: 1;
}

.markdown-parse-close:hover {
  border-color: rgba(184, 149, 106, 0.18);
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
  transform: none;
}

.markdown-parse-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  background: rgba(255, 255, 255, 0.36);
}

.markdown-parse-pane {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.markdown-parse-pane.source {
  border-right: 1px solid rgba(184, 149, 106, 0.16);
}

.markdown-parse-pane.preview {
  background: rgba(255, 252, 247, 0.48);
}

.markdown-parse-toolbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 3.25rem;
  padding: 0.15rem 1.45rem 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: 15.5px;
  font-weight: 850;
}

.markdown-parse-toolbar button {
  padding: 0.36rem 0.68rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.7);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
  font-size: var(--text-xs);
  font-weight: 800;
}

.markdown-parse-toolbar button:hover {
  border-color: rgba(184, 149, 106, 0.36);
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: translateY(-1px);
}

.markdown-parse-toolbar .markdown-parse-fullscreen-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
}

.markdown-parse-toolbar .markdown-parse-fullscreen-btn svg {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
}

/* 全屏预览层：铺满窗口，只渲染解析结果，正文宽度收在易读区间内。 */
.markdown-preview-fullscreen {
  position: fixed;
  inset: 0;
  z-index: 2150;
  display: flex;
  flex-direction: column;
  background:
    linear-gradient(145deg, rgba(255, 253, 249, 0.985), rgba(248, 240, 230, 0.96)),
    var(--surface);
  -webkit-app-region: no-drag;
}

.markdown-preview-fullscreen * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.markdown-preview-fullscreen-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 4rem;
  padding: 0 1.35rem 0 1.45rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.58);
  backdrop-filter: blur(12px);
}

.markdown-preview-fullscreen-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: var(--text-xl);
  font-weight: 850;
  letter-spacing: 0;
}

.markdown-preview-fullscreen-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 1.6rem clamp(1.45rem, 8vw, 12rem) 3.5rem;
}

.markdown-parse-preview-fullscreen {
  max-width: 1100px;
  margin: 0 auto;
  font-size: 15.5px;
}

.markdown-parse-textarea {
  flex: 1;
  min-height: 0;
  width: 100%;
  padding: 1.05rem 1.45rem;
  border: 0;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--text-reading);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 14px;
  font-weight: 550;
  line-height: 1.65;
  letter-spacing: 0;
  tab-size: 2;
}

.markdown-parse-textarea::placeholder {
  color: var(--text-faint);
  font-family: var(--font-ui);
  font-weight: 700;
}

.markdown-parse-foot {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 3.7rem;
  padding: 0.7rem 1.45rem 1rem;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 700;
}

.markdown-parse-live {
  color: var(--primary-hover);
}

.markdown-parse-result {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 1.05rem 1.45rem 1.5rem;
}

.markdown-parse-preview {
  color: var(--text-reading);
  font-size: 15px;
  line-height: 1.68;
  letter-spacing: 0;
}

.markdown-parse-preview :deep(input:disabled) {
  display: none;
}
.markdown-parse-preview :deep(img) {
  max-width: 100%;
}

.markdown-parse-empty {
  margin: 0;
  color: var(--text-faint);
  font-size: 14.5px;
  font-weight: 750;
}

.markdown-modal-fade-enter-active,
.markdown-modal-fade-leave-active {
  transition: opacity 0.18s ease;
}

.markdown-modal-fade-enter-active .markdown-parse-modal,
.markdown-modal-fade-leave-active .markdown-parse-modal {
  transition: transform 0.2s var(--ease-out), opacity 0.18s ease;
}

.markdown-modal-fade-enter-from,
.markdown-modal-fade-leave-to {
  opacity: 0;
}

.markdown-modal-fade-enter-from .markdown-parse-modal,
.markdown-modal-fade-leave-to .markdown-parse-modal {
  opacity: 0;
  transform: translateY(10px) scale(0.985);
}

@media (max-width: 720px) {
  .markdown-parse-overlay {
    padding: 0.75rem;
  }

  .markdown-parse-modal {
    width: calc(100vw - 1.5rem);
    height: calc(100vh - 1.5rem);
  }

  .markdown-parse-head h3 span {
    display: none;
  }

  .markdown-parse-body {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
  }

  .markdown-parse-pane.source {
    border-right: 0;
    border-bottom: 1px solid rgba(184, 149, 106, 0.16);
  }

  .markdown-parse-toolbar {
    min-height: 2.75rem;
    padding-inline: 1rem;
  }

  .markdown-parse-textarea,
  .markdown-parse-result {
    padding: 0.75rem 1rem;
  }

  .markdown-parse-foot {
    min-height: 2.5rem;
    padding: 0.35rem 1rem 0.65rem;
  }
}
</style>

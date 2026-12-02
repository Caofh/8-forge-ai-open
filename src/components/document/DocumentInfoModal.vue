<script setup lang="ts">
/**
 * 「文档详情」弹窗。
 *
 * 展示三行只读信息：创建时间、更新时间、来自 agent 会话。
 *
 * 数据来自主进程（`document:get-info`）而不是本组件自己拼：
 * 「来自 agent 会话」要显示「项目名 - 会话名」，而会话与项目都只存在于主进程存储
 * （sessions.sqlite / projects.json），渲染层没有直接读它们的接口。
 *
 * 时间在主进程只存 ISO 字符串，格式化成人类可读交给 `useLocale().formatDateTime`，
 * 与应用里其它时间展示（会话列表、消息时间）保持同一口径和同一语言。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { useLocale } from '@/i18n/composables/useLocale'
import type { DocumentInfo } from '@shared/documents/types'

const props = defineProps<{
  open: boolean
  /** 要查看详情的文档 id；为空时弹窗内只显示空态 */
  documentId: string
}>()

const emit = defineEmits<{
  close: []
}>()

const { t } = useI18n({ useScope: 'global' })
const { formatDateTime } = useLocale()

const info = ref<DocumentInfo | null>(null)
const loading = ref(false)
const error = ref('')

function reset() {
  info.value = null
  loading.value = false
  error.value = ''
}

/**
 * 拉取详情。
 *
 * 每次打开都重新请求，不做缓存：刚沉淀完就点开详情时，时间戳与会话标题都可能是
 * 刚刚才写下去的，缓存旧值只会显示过期信息。请求量极小（一次索引查询）。
 */
async function load() {
  const documentId = props.documentId
  if (!documentId) {
    reset()
    return
  }
  loading.value = true
  error.value = ''
  try {
    info.value = await bridge.document.getInfo(documentId)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

function close() {
  emit('close')
}

function handleKeydown(event: KeyboardEvent) {
  if (props.open && event.key === 'Escape') close()
}

watch(
  () => [props.open, props.documentId] as const,
  ([open]) => {
    if (!open) {
      reset()
      return
    }
    void load()
  },
)

onMounted(() => document.addEventListener('keydown', handleKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', handleKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="doc-info-fade">
      <div v-if="open" class="doc-info-overlay" @click.self="close">
        <section
          class="doc-info-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('document.infoTitle')"
        >
          <header class="doc-info-head">
            <div class="doc-info-head-text">
              <h3>{{ t('document.infoTitle') }}</h3>
              <p v-if="info?.title" class="doc-info-subtitle" :title="info.title">
                {{ info.title }}
              </p>
            </div>
            <button
              type="button"
              class="doc-info-close"
              :aria-label="t('common.close')"
              @click="close"
            >
              ×
            </button>
          </header>

          <div class="doc-info-body">
            <p v-if="loading" class="doc-info-hint">{{ t('common.loading') }}</p>
            <p v-else-if="error" class="doc-info-error">
              {{ t('document.infoLoadFailed', { message: error }) }}
            </p>
            <p v-else-if="!info" class="doc-info-hint">{{ t('document.noDocumentSelected') }}</p>

            <dl v-else class="doc-info-list">
              <div class="doc-info-row">
                <dt>{{ t('document.infoCreatedAt') }}</dt>
                <dd>{{ formatDateTime(info.createdAt) }}</dd>
              </div>
              <div class="doc-info-row">
                <dt>{{ t('document.infoUpdatedAt') }}</dt>
                <dd>{{ formatDateTime(info.updatedAt) }}</dd>
              </div>
              <div class="doc-info-row">
                <dt>{{ t('document.infoOrigin') }}</dt>
                <!--
                  来源会话没有时显示「-」：文案与「查不到来源」（会话被归档删除 /
                  项目被移除）故意保持同款 —— 两者对用户的意义一样，都是「追溯不到」。
                -->
                <dd class="doc-info-origin" :title="info.originLabel ?? undefined">
                  {{ info.originLabel || t('document.infoOriginNone') }}
                </dd>
              </div>
            </dl>
          </div>

          <footer class="doc-info-actions">
            <button type="button" class="doc-info-primary" @click="close">
              {{ t('common.close') }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.doc-info-overlay {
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

.doc-info-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.doc-info-modal {
  display: flex;
  flex-direction: column;
  width: min(520px, calc(100vw - 4rem));
  max-height: min(560px, calc(100vh - 4rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-xl);
  background:
    linear-gradient(145deg, rgba(255, 253, 249, 0.98), rgba(248, 240, 230, 0.94)),
    var(--surface);
  box-shadow: var(--shadow-float), 0 30px 90px rgba(65, 50, 35, 0.26);
}

.doc-info-head {
  flex-shrink: 0;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.1rem 1.3rem 0.95rem 1.4rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.58);
  backdrop-filter: blur(12px);
}

.doc-info-head-text {
  min-width: 0;
}

.doc-info-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: var(--text-xl);
  font-weight: 850;
}

.doc-info-subtitle {
  margin: 0.3rem 0 0;
  overflow: hidden;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-info-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.06rem;
  border: 1px solid transparent;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 22px;
  font-weight: 650;
  line-height: 1;
}

.doc-info-close:hover {
  border-color: rgba(184, 149, 106, 0.18);
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
}

.doc-info-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 1.05rem 1.4rem 1.2rem;
}

.doc-info-list {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  margin: 0;
}

.doc-info-row {
  display: flex;
  align-items: baseline;
  gap: 1rem;
  padding: 0.55rem 0;
  border-bottom: 1px dashed rgba(184, 149, 106, 0.2);
}

.doc-info-row:last-child {
  border-bottom: none;
}

.doc-info-row dt {
  flex: 0 0 8.5rem;
  color: var(--text-faint);
  font-size: 13px;
  font-weight: 800;
}

.doc-info-row dd {
  flex: 1;
  min-width: 0;
  margin: 0;
  color: var(--text);
  font-size: 13.5px;
  font-weight: 700;
  word-break: break-word;
}

/* 来源会话可能是「项目名 - 很长很长的会话名」：截断而不是撑破弹窗 */
.doc-info-origin {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-info-hint {
  margin: 0.6rem 0;
  color: var(--text-faint);
  font-size: 13.5px;
  font-weight: 700;
}

.doc-info-error {
  margin: 0.6rem 0;
  padding: 0.65rem 0.8rem;
  border: 1px solid rgba(199, 91, 91, 0.24);
  border-radius: 0.66rem;
  background: rgba(199, 91, 91, 0.09);
  color: #8a3b2f;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.7;
  white-space: pre-wrap;
}

.doc-info-actions {
  flex-shrink: 0;
  display: flex;
  justify-content: flex-end;
  padding: 0.9rem 1.4rem 1.1rem;
  border-top: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.5);
}

.doc-info-primary {
  min-height: 2.35rem;
  padding: 0 1.15rem;
  border: 1px solid rgba(154, 101, 48, 0.34);
  border-radius: 999px;
  background: linear-gradient(135deg, #d9a65b, #b98545);
  color: #fffaf5;
  font-size: var(--text-sm);
  font-weight: 850;
  box-shadow: 0 0.6rem 1.3rem rgba(184, 124, 62, 0.22);
}

.doc-info-primary:hover {
  background: linear-gradient(135deg, #e0af69, #aa793c);
}

.doc-info-fade-enter-active,
.doc-info-fade-leave-active {
  transition: opacity 0.18s ease;
}

.doc-info-fade-enter-active .doc-info-modal,
.doc-info-fade-leave-active .doc-info-modal {
  transition: transform 0.2s var(--ease-out), opacity 0.18s ease;
}

.doc-info-fade-enter-from,
.doc-info-fade-leave-to {
  opacity: 0;
}

.doc-info-fade-enter-from .doc-info-modal,
.doc-info-fade-leave-to .doc-info-modal {
  opacity: 0;
  transform: translateY(10px) scale(0.985);
}

@media (max-width: 720px) {
  .doc-info-overlay {
    padding: 0.75rem;
  }

  .doc-info-modal {
    width: calc(100vw - 1.5rem);
    max-height: calc(100vh - 1.5rem);
  }

  .doc-info-row dt {
    flex-basis: 6.5rem;
  }
}
</style>

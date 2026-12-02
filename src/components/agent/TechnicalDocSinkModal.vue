<script setup lang="ts">
/**
 * 「沉淀技术文档」弹窗。
 *
 * 交互链路（与需求一一对应）：
 *  1. 打开时读取「文档-写作」的办公空间列表，让用户选一个落点；
 *  2. 选定后调用模型总结当前会话，生成一篇 Markdown 技术文档（标题 + 正文都由模型给出）；
 *  3. 在该空间下新建文档并写入正文，然后由父级跳到文档模块打开它。
 *
 * 为什么生成与落库都在这里做：
 *  文档模块才持有「空间」概念，而会话事实在主进程。这里只做一次编排：
 *  `agent:generate-technical-doc` 拿草稿 → `document:create` / `document:save-content` 落库，
 *  父级（AgentPanel）只负责在 saved 之后发起跨模块跳转，不重复碰文档存储。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { useToast } from '@/composables/useToast'
import type { DocumentSpaceNode } from '@shared/documents/types'

const props = defineProps<{
  open: boolean
  /** 要沉淀的会话 id；为空时不允许提交 */
  sessionId: string
  /** 会话所属项目 id：与 sessionId 一起记入文档来源（详情弹窗据此显示「项目名 - 会话名」） */
  projectId?: string
  /** 会话标题：模型没给出标题时作为兜底，同时用于弹窗副标题 */
  sessionTitle?: string
}>()

const emit = defineEmits<{
  close: []
  /** 沉淀完成，携带新文档 id（父级据此跳转到文档模块） */
  saved: [documentId: string]
}>()

const { t } = useI18n({ useScope: 'global' })
const { show: showToast } = useToast()

const spaces = ref<DocumentSpaceNode[]>([])
const selectedSpaceId = ref('')
const loadingSpaces = ref(false)
const generating = ref(false)
const error = ref('')

function reset() {
  spaces.value = []
  selectedSpaceId.value = ''
  loadingSpaces.value = false
  generating.value = false
  error.value = ''
}

function messageFromError(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

async function loadSpaces() {
  loadingSpaces.value = true
  error.value = ''
  try {
    const tree = await bridge.document.listTree()
    spaces.value = tree
    // 默认选中「技术文档」空间（存在时），否则第一篇；让常见用法一键即可提交。
    const preferred = tree.find((node) => node.space.name.trim() === t('agent.techDocDefaultSpace'))
    selectedSpaceId.value = preferred?.space.id ?? tree[0]?.space.id ?? ''
  } catch (e) {
    error.value = t('agent.techDocLoadSpacesFailed', { message: messageFromError(e) })
  } finally {
    loadingSpaces.value = false
  }
}

/** 一个办公空间都没有时兜底创建一个，避免用户被卡在空列表里。 */
async function createFirstSpace() {
  if (loadingSpaces.value || generating.value) return
  loadingSpaces.value = true
  error.value = ''
  try {
    await bridge.document.createSpace(t('agent.techDocDefaultSpace'))
    await loadSpaces()
  } catch (e) {
    error.value = t('agent.techDocCreateSpaceFailed', { message: messageFromError(e) })
    loadingSpaces.value = false
  }
}

async function sinkDocument() {
  const spaceId = selectedSpaceId.value
  if (!spaceId || generating.value) return
  if (!props.sessionId) {
    error.value = t('agent.selectSessionFirst')
    return
  }

  generating.value = true
  error.value = ''
  try {
    const draft = await bridge.agent.generateTechnicalDoc(
      props.sessionId,
      (props.sessionTitle ?? '').trim() || undefined,
    )
    if (!draft?.content?.trim()) throw new Error(t('agent.errors.emptyResponse'))

    // 先建文档（标题由模型生成、为空时落回会话标题）再写正文：
    // 两步都成功才算沉淀完成，失败时不会在空间里留下半篇空文档以外的痕迹。
    //
    // 建文档时一并记下来源会话：详情弹窗要显示「项目名 - 会话名」。
    // 项目 id 缺失（极端情况）时只传会话，主进程会因为两列不全而当作「没有来源」，
    // 比落一条只有一半来源的脏记录好。
    const origin = props.projectId
      ? { projectId: props.projectId, sessionId: props.sessionId }
      : undefined
    const doc = await bridge.document.create(spaceId, draft.title, origin)
    await bridge.document.saveContent(doc.id, draft.content)

    const spaceName = spaces.value.find((node) => node.space.id === spaceId)?.space.name ?? ''
    showToast(t('agent.techDocSaved', { title: draft.title, space: spaceName }), 'success', 6000)
    emit('saved', doc.id)
    emit('close')
  } catch (e) {
    error.value = t('agent.techDocFailed', { message: messageFromError(e) })
  } finally {
    generating.value = false
  }
}

function close() {
  // 生成中不允许关闭：主进程请求已发出，关掉弹窗会让结果无处落地。
  if (generating.value) return
  emit('close')
}

function handleKeydown(event: KeyboardEvent) {
  if (props.open && event.key === 'Escape') close()
}

watch(
  () => props.open,
  (open) => {
    if (!open) return
    reset()
    void loadSpaces()
  },
)

onMounted(() => document.addEventListener('keydown', handleKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', handleKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="tech-doc-fade">
      <div v-if="open" class="tech-doc-overlay" @click.self="close">
        <section
          class="tech-doc-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('agent.techDocTitle')"
        >
          <header class="tech-doc-head">
            <div class="tech-doc-head-text">
              <h3>{{ t('agent.techDocTitle') }}</h3>
              <p v-if="sessionTitle" class="tech-doc-subtitle" :title="sessionTitle">
                {{ t('agent.techDocSubtitle', { title: sessionTitle }) }}
              </p>
            </div>
            <button
              type="button"
              class="tech-doc-close"
              :aria-label="t('common.close')"
              :disabled="generating"
              @click="close"
            >
              ×
            </button>
          </header>

          <div class="tech-doc-body">
            <div class="tech-doc-section-head">
              <span>{{ t('agent.techDocPickSpace') }}</span>
              <button
                v-if="!loadingSpaces && spaces.length"
                type="button"
                class="tech-doc-link"
                :disabled="generating"
                @click="loadSpaces"
              >
                {{ t('agent.techDocRefreshSpaces') }}
              </button>
            </div>

            <p v-if="loadingSpaces" class="tech-doc-hint">{{ t('common.loading') }}</p>

            <template v-else-if="!spaces.length">
              <p class="tech-doc-hint">{{ t('agent.techDocNoSpace') }}</p>
              <button
                type="button"
                class="tech-doc-secondary"
                :disabled="generating"
                @click="createFirstSpace"
              >
                {{ t('agent.techDocCreateSpace') }}
              </button>
            </template>

            <ul v-else class="tech-doc-space-list">
              <li v-for="node in spaces" :key="node.space.id">
                <button
                  type="button"
                  class="tech-doc-space"
                  :class="{ selected: node.space.id === selectedSpaceId }"
                  :disabled="generating"
                  @click="selectedSpaceId = node.space.id"
                >
                  <span class="tech-doc-space-radio" aria-hidden="true"></span>
                  <span class="tech-doc-space-name" :title="node.space.name">{{ node.space.name }}</span>
                  <span class="tech-doc-space-count">
                    {{ t('agent.techDocSpaceCount', { count: node.documents.length }) }}
                  </span>
                </button>
              </li>
            </ul>

            <p class="tech-doc-note">{{ t('agent.techDocNote') }}</p>
            <p v-if="error" class="tech-doc-error">{{ error }}</p>
          </div>

          <footer class="tech-doc-actions">
            <span v-if="generating" class="tech-doc-progress">
              <span class="tech-doc-spinner" aria-hidden="true"></span>
              {{ t('agent.techDocGenerating') }}
            </span>
            <span v-else class="tech-doc-progress-placeholder"></span>
            <div class="tech-doc-buttons">
              <button type="button" class="tech-doc-secondary" :disabled="generating" @click="close">
                {{ t('common.cancel') }}
              </button>
              <button
                type="button"
                class="tech-doc-primary"
                :disabled="!selectedSpaceId || generating || loadingSpaces"
                @click="sinkDocument"
              >
                {{ generating ? t('agent.techDocGenerating') : t('agent.techDocConfirm') }}
              </button>
            </div>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.tech-doc-overlay {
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

.tech-doc-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.tech-doc-modal {
  display: flex;
  flex-direction: column;
  width: min(560px, calc(100vw - 4rem));
  max-height: min(620px, calc(100vh - 4rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-xl);
  background:
    linear-gradient(145deg, rgba(255, 253, 249, 0.98), rgba(248, 240, 230, 0.94)),
    var(--surface);
  box-shadow: var(--shadow-float), 0 30px 90px rgba(65, 50, 35, 0.26);
}

.tech-doc-head {
  flex-shrink: 0;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.15rem 1.35rem 1rem 1.45rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.58);
  backdrop-filter: blur(12px);
}

.tech-doc-head-text {
  min-width: 0;
}

.tech-doc-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: var(--text-xl);
  font-weight: 850;
}

.tech-doc-subtitle {
  margin: 0.35rem 0 0;
  overflow: hidden;
  color: var(--text-muted);
  font-size: 13.5px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tech-doc-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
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

.tech-doc-close:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.18);
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
}

.tech-doc-close:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.tech-doc-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 1.1rem 1.45rem 1.25rem;
}

.tech-doc-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  color: var(--text-heading);
  font-size: 14.5px;
  font-weight: 850;
}

.tech-doc-link {
  padding: 0;
  border: none;
  background: transparent;
  color: var(--primary-hover);
  box-shadow: none;
  font-size: 13px;
  font-weight: 800;
}

.tech-doc-link:hover:not(:disabled) {
  color: var(--primary);
}

.tech-doc-link:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.tech-doc-space-list {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  margin: 0.75rem 0 0;
  padding: 0;
  list-style: none;
}

.tech-doc-space {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  width: 100%;
  padding: 0.62rem 0.8rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text);
  text-align: left;
  box-shadow: var(--shadow-raised-sm);
}

.tech-doc-space:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.42);
  background: rgba(255, 253, 248, 0.96);
}

.tech-doc-space.selected {
  border-color: rgba(184, 149, 106, 0.6);
  background: linear-gradient(145deg, rgba(255, 250, 240, 0.98), rgba(246, 234, 214, 0.94));
}

.tech-doc-space:disabled {
  cursor: not-allowed;
  opacity: 0.68;
}

.tech-doc-space-radio {
  position: relative;
  flex: 0 0 auto;
  width: 0.92rem;
  height: 0.92rem;
  border: 1.6px solid rgba(154, 125, 88, 0.5);
  border-radius: 50%;
  background: #fffdf9;
}

.tech-doc-space.selected .tech-doc-space-radio {
  border-color: var(--primary-hover);
}

.tech-doc-space.selected .tech-doc-space-radio::after {
  content: '';
  position: absolute;
  inset: 0.16rem;
  border-radius: 50%;
  background: var(--primary-hover);
}

.tech-doc-space-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-heading);
  font-size: 14.5px;
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tech-doc-space-count {
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 750;
}

.tech-doc-hint {
  margin: 0.85rem 0 0;
  color: var(--text-faint);
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.7;
}

.tech-doc-note {
  margin: 1rem 0 0;
  padding: 0.7rem 0.85rem;
  border: 1px dashed rgba(184, 149, 106, 0.34);
  border-radius: 0.7rem;
  background: rgba(255, 252, 246, 0.7);
  color: var(--text-muted);
  font-size: 12.8px;
  font-weight: 650;
  line-height: 1.75;
}

.tech-doc-error {
  margin: 0.85rem 0 0;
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

.tech-doc-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.95rem 1.45rem 1.15rem;
  border-top: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.5);
}

.tech-doc-progress {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  min-width: 0;
  color: var(--primary-hover);
  font-size: 13px;
  font-weight: 800;
}

.tech-doc-progress-placeholder {
  flex: 1;
}

.tech-doc-spinner {
  width: 0.85rem;
  height: 0.85rem;
  border: 2px solid rgba(154, 125, 88, 0.28);
  border-top-color: var(--primary-hover);
  border-radius: 999px;
  animation: tech-doc-spin 0.75s linear infinite;
}

@keyframes tech-doc-spin {
  to {
    transform: rotate(360deg);
  }
}

.tech-doc-buttons {
  display: inline-flex;
  align-items: center;
  gap: 0.6rem;
}

.tech-doc-secondary {
  min-height: 2.35rem;
  padding: 0 0.95rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 800;
  box-shadow: var(--shadow-raised-sm);
}

.tech-doc-secondary:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.42);
  background: var(--surface);
}

.tech-doc-primary {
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

.tech-doc-primary:hover:not(:disabled) {
  background: linear-gradient(135deg, #e0af69, #aa793c);
  color: #fffaf5;
}

.tech-doc-secondary:disabled,
.tech-doc-primary:disabled {
  cursor: not-allowed;
  opacity: 0.55;
  box-shadow: none;
}

.tech-doc-fade-enter-active,
.tech-doc-fade-leave-active {
  transition: opacity 0.18s ease;
}

.tech-doc-fade-enter-active .tech-doc-modal,
.tech-doc-fade-leave-active .tech-doc-modal {
  transition: transform 0.2s var(--ease-out), opacity 0.18s ease;
}

.tech-doc-fade-enter-from,
.tech-doc-fade-leave-to {
  opacity: 0;
}

.tech-doc-fade-enter-from .tech-doc-modal,
.tech-doc-fade-leave-to .tech-doc-modal {
  opacity: 0;
  transform: translateY(10px) scale(0.985);
}

@media (max-width: 720px) {
  .tech-doc-overlay {
    padding: 0.75rem;
  }

  .tech-doc-modal {
    width: calc(100vw - 1.5rem);
    max-height: calc(100vh - 1.5rem);
  }
}
</style>

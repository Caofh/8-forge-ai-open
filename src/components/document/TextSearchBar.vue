<script setup lang="ts">
/**
 * 内容搜索条（文档正文 / 右侧助手共用）。
 *
 * 只负责界面与键盘交互：输入、命中计数、「第 n / 共 m 个」、上下跳转、关闭。
 * 真正的检索与高亮由两个宿主面板各自实现 —— 文档正文有三条渲染路径
 * （富文本 / 源码 / 预览），助手区是普通 DOM，命中位置的计算方式并不相同。
 *
 * 快捷键对齐编辑器习惯：Enter 下一个、Shift+Enter 上一个、Esc 关闭。
 */
import { nextTick, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  query: string
  /** 命中总数 */
  count: number
  /** 当前命中序号，从 0 开始；无命中为 -1 */
  activeIndex: number
  placeholder: string
  /** 是否支持大小写敏感（默认支持，置 false 则隐藏该开关） */
  allowCaseSensitive?: boolean
  caseSensitive?: boolean
}>()

const emit = defineEmits<{
  'update:query': [query: string]
  'update:caseSensitive': [value: boolean]
  next: []
  prev: []
  close: []
}>()

const { t } = useI18n({ useScope: 'global' })

const inputRef = ref<HTMLInputElement | null>(null)

/** 「第 n / 共 m 个」；无命中且已输入时给出无结果提示。 */
function statusText(): string {
  if (!props.query.trim()) return ''
  if (!props.count) return t('document.searchNoResult')
  return `${props.activeIndex + 1}/${props.count}`
}

function onInput(event: Event) {
  emit('update:query', (event.target as HTMLInputElement).value)
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    if (event.shiftKey) emit('prev')
    else emit('next')
  }
}

/** 打开搜索条时聚焦并选中已有内容，方便直接覆盖输入。 */
async function focus() {
  await nextTick()
  inputRef.value?.focus()
  inputRef.value?.select()
}

onMounted(() => {
  void focus()
})

defineExpose({ focus })
</script>

<template>
  <div class="text-search" role="search">
    <svg class="text-search-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z"
      />
    </svg>

    <input
      ref="inputRef"
      class="text-search-input"
      :value="query"
      :placeholder="placeholder"
      :aria-label="placeholder"
      spellcheck="false"
      @input="onInput"
      @keydown="onKeydown"
    />

    <button
      v-if="query"
      type="button"
      class="text-search-btn"
      :title="t('common.clear')"
      :aria-label="t('common.clear')"
      @click="emit('update:query', '')"
    >
      ×
    </button>

    <button
      v-if="allowCaseSensitive"
      type="button"
      class="text-search-btn text-search-case"
      :class="{ active: caseSensitive }"
      :title="t('document.searchCaseSensitive')"
      :aria-pressed="Boolean(caseSensitive)"
      @click="emit('update:caseSensitive', !caseSensitive)"
    >
      Aa
    </button>

    <span class="text-search-status">{{ statusText() }}</span>

    <button
      type="button"
      class="text-search-btn"
      :disabled="!count"
      :title="t('document.searchPrev')"
      :aria-label="t('document.searchPrev')"
      @click="emit('prev')"
    >
      ↑
    </button>
    <button
      type="button"
      class="text-search-btn"
      :disabled="!count"
      :title="t('document.searchNext')"
      :aria-label="t('document.searchNext')"
      @click="emit('next')"
    >
      ↓
    </button>
    <button
      type="button"
      class="text-search-btn"
      :title="t('document.searchClose')"
      :aria-label="t('document.searchClose')"
      @click="emit('close')"
    >
      ✕
    </button>
  </div>
</template>

<style scoped>
.text-search {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-width: 0;
  padding: 0.15rem 0.35rem;
  border: 1px solid var(--border-strong);
  border-radius: 999px;
  background: var(--surface-raised);
  box-shadow: var(--shadow-raised-sm);
}

.text-search-icon {
  flex: 0 0 auto;
  width: 0.78rem;
  height: 0.78rem;
  color: var(--text-faint);
}

.text-search-input {
  min-width: 0;
  width: 9.5rem;
  height: 1.5rem;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-reading);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 700;
}

.text-search-input::placeholder {
  color: var(--text-faint);
  font-weight: 600;
}

.text-search-btn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.4rem;
  height: 1.4rem;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 0.7rem;
  font-weight: 800;
  line-height: 1;
}

.text-search-btn:hover:not(:disabled) {
  border-color: var(--border);
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
  transform: none;
}

.text-search-btn:active:not(:disabled) {
  transform: scale(0.94);
}

.text-search-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.text-search-case {
  width: auto;
  min-width: 1.4rem;
  padding: 0 0.3rem;
  font-size: 0.62rem;
  letter-spacing: -0.02em;
}

.text-search-case.active {
  border-color: var(--primary-ring);
  background: rgba(184, 149, 106, 0.2);
  color: var(--primary-hover);
}

.text-search-status {
  flex: 0 0 auto;
  min-width: 2.2rem;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 700;
  text-align: center;
  white-space: nowrap;
}
</style>

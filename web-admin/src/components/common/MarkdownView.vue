<script setup lang="ts">
import { computed } from 'vue'
import { renderMarkdown } from '@/utils/markdown'

/**
 * Markdown 渲染组件：给详情抽屉用。
 *
 * 空内容时给出占位说明而不是空白 —— 「详情是空的」本身是需要被看到的信息
 * （客户端详情弹窗里也会是空的）。
 */
const props = defineProps<{
  content?: string | null
  emptyText?: string
}>()

const html = computed(() => renderMarkdown(props.content))
const empty = computed(() => !html.value)
</script>

<template>
  <div v-if="empty" class="markdown-empty">
    {{ emptyText || '暂无详情内容' }}
  </div>
  <!-- eslint-disable-next-line vue/no-v-html -- 内容已过 DOMPurify，见 utils/markdown.ts -->
  <div v-else class="markdown-body" v-html="html" />
</template>

<style scoped>
.markdown-empty {
  padding: 28px 16px;
  text-align: center;
  font-size: 13px;
  color: var(--text-muted);
  background: var(--bg-elevated);
  border: 1px dashed var(--border);
  border-radius: var(--radius-md);
}
</style>

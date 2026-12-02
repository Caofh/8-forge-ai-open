<script setup lang="ts">
import { computed, ref, watchEffect } from 'vue'
import { bridge } from '@/bridge'
import { imageItemFromSrc, useImagePreview } from '@/composables/useImagePreview'
import { renderMarkdown } from '@/utils/markdown'
import { createStreamRenderState, renderMarkdownSegments } from '@/utils/markdown-stream'

const props = defineProps<{
  content: string
  /**
   * 内容是否仍在流式增长。
   *
   * 流式期间改用增量渲染（只重算尾部，已渲染部分直接复用），避免每个分片都对
   * 整篇内容重新做词法分析。流式结束后切回 `renderMarkdown`，走全量缓存路径，
   * 两条路径的 HTML 逐字节一致（见 `utils/markdown-stream.ts`）。
   */
  streaming?: boolean
}>()

const { open } = useImagePreview()

const root = ref<HTMLElement | null>(null)

/**
 * 增量渲染状态。挂在组件实例上，随组件卸载而丢弃：
 * 每个待回复消息都通过 `v-if="pendingLiveContent"` 挂载，新回合开始时
 * `liveContent` 会先被清空，因此新回合必定是新的实例、新的状态。
 */
const streamState = createStreamRenderState()

/**
 * 流式期间的分段渲染。
 *
 * 关键点：冻结节与尾部节点都用 `display: contents` 宿主（见样式），
 * 它们不产生盒模型，因此两段内容对外层布局完全透明——相邻块的 margin 折叠、
 * `:first-child` / `:last-child` 规则的行为都与「整篇渲染成一个容器」时一致，
 * 视觉上不会出现两段之间的多余间距。
 *
 * 同时用 `innerHTML` **命令式**写入而不是 `v-html`：Vue 不会去 patch 宿主的子节点，
 * 于是每帧只重建尾部那一段 DOM，冻结节（大正文的主体）在「新冻结一块」之前
 * 完全不动。若把两段拼成一整串交给 `v-html`，每帧都会重建整条消息的 DOM，
 * 增量渲染省下的时间会被这笔开销吃掉大半。
 */
const frozenHostEl = ref<HTMLElement | null>(null)
const tailHostEl = ref<HTMLElement | null>(null)
let lastFrozenHtml = ''
let lastTailHtml = ''

watchEffect(() => {
  if (!props.streaming) {
    // 退出流式后清空，避免实例复用时（流式 -> 定稿 -> 再流式）误判「内容未变」
    // 而跳过写入，导致内容空白。
    lastFrozenHtml = ''
    lastTailHtml = ''
    return
  }
  const segments = renderMarkdownSegments(props.content, streamState)
  // 与「上次写入的字符串」比对，避免为判等去读 DOM（读 innerHTML 是 O(正文长度)）。
  if (frozenHostEl.value && segments.frozen !== lastFrozenHtml) {
    frozenHostEl.value.innerHTML = segments.frozen
    lastFrozenHtml = segments.frozen
  }
  if (tailHostEl.value && segments.tail !== lastTailHtml) {
    tailHostEl.value.innerHTML = segments.tail
    lastTailHtml = segments.tail
  }
}, { flush: 'post' })

/** 非流式（定稿消息）走全量缓存路径。 */
const html = computed(() => (props.streaming ? '' : renderMarkdown(props.content)))

function isSafeHttpUrl(url: string) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function onContentClick(event: MouseEvent) {
  const target = event.target as HTMLElement
  const img = target.closest('img')
  if (img && root.value?.contains(img)) {
    const src = img.getAttribute('src')
    if (!src) return
    event.preventDefault()
    event.stopPropagation()
    open(imageItemFromSrc(src, img.getAttribute('alt') || 'image'))
    return
  }

  const anchor = target.closest('a')
  if (!anchor || !root.value?.contains(anchor)) return

  event.preventDefault()
  event.stopPropagation()

  const href = anchor.getAttribute('href')
  if (!href || !isSafeHttpUrl(href)) return

  void bridge.app.openExternal(href)
}
</script>

<template>
  <div
    ref="root"
    class="markdown-body"
    :class="{ streaming }"
    @click="onContentClick"
  >
    <!--
      流式：冻结段（几乎不变）+ 尾部（每帧变化）各自成宿主节点。
      两者 `display: contents`，对布局透明；内容由上面的 watchEffect 命令式写入。
    -->
    <template v-if="streaming">
      <div ref="frozenHostEl" class="markdown-segment" />
      <div ref="tailHostEl" class="markdown-segment" />
    </template>
    <div v-else class="markdown-segment" v-html="html" />
  </div>
</template>

<style scoped>
.markdown-body {
  font-family: var(--font-reading);
  font-size: var(--text-xl);
  font-weight: 500;
  line-height: 1.65;
  letter-spacing: 0.012em;
  word-break: break-word;
  color: var(--text-reading);
}

.markdown-body :deep(.markdown-segment) {
  display: block;
}

/* 首尾收紧：定稿消息仍是「整体首尾」，流式时改为「第一段的首元素 / 末段的尾元素」。 */
.markdown-body:not(.streaming) :deep(:first-child) {
  margin-top: 0;
}

.markdown-body:not(.streaming) :deep(:last-child) {
  margin-bottom: 0;
}

.markdown-body.streaming :deep(.markdown-segment:first-child > :first-child) {
  margin-top: 0;
}

.markdown-body.streaming :deep(.markdown-segment:last-child > :last-child) {
  margin-bottom: 0;
}

.markdown-body :deep(p) {
  margin: 0.5em 0;
}

.markdown-body :deep(h1),
.markdown-body :deep(h2),
.markdown-body :deep(h3),
.markdown-body :deep(h4) {
  margin: 1em 0 0.45em;
  font-family: var(--font-ui);
  font-weight: 750;
  line-height: 1.35;
  letter-spacing: -0.02em;
  color: var(--text-heading);
}

.markdown-body :deep(h1) { font-size: 1.35em; }
.markdown-body :deep(h2) { font-size: 1.2em; }
.markdown-body :deep(h3) { font-size: 1.08em; }
.markdown-body :deep(h4) { font-size: 1em; }

.markdown-body :deep(ul),
.markdown-body :deep(ol) {
  margin: 0.45em 0;
  padding-left: 1.35em;
}

.markdown-body :deep(li) {
  margin: 0.2em 0;
}

.markdown-body :deep(li > p) {
  margin: 0.2em 0;
}

.markdown-body :deep(blockquote) {
  margin: 0.6em 0;
  padding: 0.35em 0.85em;
  border-left: 3px solid var(--primary);
  background: var(--primary-light);
  color: var(--text-secondary);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
}

.markdown-body :deep(blockquote p) {
  margin: 0.25em 0;
}

.markdown-body :deep(hr) {
  margin: 0.85em 0;
  border: none;
  border-top: 1px solid var(--border);
}

.markdown-body :deep(a) {
  color: var(--text-link);
  text-decoration: none;
  cursor: pointer;
  font-weight: 650;
  border-bottom: 1px solid rgba(143, 107, 66, 0.28);
  transition: color 0.15s, border-color 0.15s;
}

.markdown-body :deep(a:not([href])) {
  cursor: auto;
}

.markdown-body :deep(a:hover) {
  color: var(--text-link-hover);
  border-bottom-color: var(--text-link-hover);
  text-decoration: none;
}

.markdown-body :deep(code) {
  padding: 0.15em 0.35em;
  border-radius: 4px;
  font-size: 0.88em;
  background: var(--code-bg);
  color: var(--code-text);
  font-weight: 650;
}

.markdown-body :deep(pre) {
  margin: 0.6em 0;
  padding: 0.75rem 0.9rem;
  border-radius: 8px;
  background: #2a2622e8;
  border: 1px solid var(--code-panel-text);
  /* box-shadow: var(--shadow-inset-sm); */
  overflow-x: auto;
}

.markdown-body :deep(pre code) {
  padding: 0;
  background: transparent;
  color: var(--code-panel-text);
  font-size: 13px;
  line-height: 1.5;
}

.markdown-body :deep(table) {
  width: 100%;
  margin: 0.6em 0;
  border-collapse: collapse;
  font-size: 0.88em;
}

.markdown-body :deep(th),
.markdown-body :deep(td) {
  padding: 0.45em 0.65em;
  border: 1px solid var(--border);
  text-align: left;
}

.markdown-body :deep(th) {
  background: var(--bg-deep);
  font-weight: 700;
}

.markdown-body :deep(tr:nth-child(even) td) {
  background: rgba(184, 149, 106, 0.06);
}

.markdown-body :deep(strong) {
  font-weight: 750;
  color: var(--text-heading);
}

.markdown-body :deep(p:has(> img:only-child)) {
  margin: 0.9em 0;
}

.markdown-body :deep(img) {
  display: block;
  width: auto;
  max-width: min(100%, 15rem);
  max-height: min(58vh, 34rem);
  margin: 0.8em 0;
  padding: 0.45rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 14px;
  background:
    linear-gradient(145deg, rgba(255, 255, 255, 0.96), rgba(250, 246, 239, 0.86)),
    repeating-conic-gradient(rgba(184, 149, 106, 0.08) 0% 25%, transparent 0% 50%) 50% / 18px 18px;
  object-fit: contain;
  cursor: zoom-in;
  user-select: none;
  /* box-shadow:
    0 14px 34px rgba(82, 68, 52, 0.14),
    0 2px 8px rgba(82, 68, 52, 0.08),
    inset 0 1px 0 rgba(255, 255, 255, 0.86); */
  transition:
    transform 0.18s var(--ease-out),
    box-shadow 0.18s var(--ease-out),
    border-color 0.18s ease;
}

.markdown-body :deep(img:hover) {
  border-color: rgba(184, 149, 106, 0.42);
  /* box-shadow:
    0 18px 44px rgba(82, 68, 52, 0.18),
    0 4px 12px rgba(82, 68, 52, 0.1),
    inset 0 1px 0 rgba(255, 255, 255, 0.92); */
  transform: translateY(-1px);
}
</style>

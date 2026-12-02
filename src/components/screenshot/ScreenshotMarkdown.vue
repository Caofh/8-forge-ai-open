<script setup lang="ts">
/**
 * 「问AI」回答的 Markdown 渲染。
 *
 * ── 为什么需要单独一个组件 ──────────────────────────────────────────────
 * 截图 / 划词小卡片里，翻译与提取文字的输出都是**纯文本**（模型被要求只给译文），
 * 但「问AI」的产物是**一段回答**：它会带标题、列表、加粗、行内代码、围栏代码块、
 * 表格。此前这块回答和译文共用同一个 `<pre>`，于是用户看到的是一屏 Markdown 源码
 * （`**1. 某条配置项**（JSON…）`、成对的 ``` 围栏、`- ` 列表符号原样显示）——
 * 这正是用户报的问题。
 *
 * 为什么不直接复用 `agent/MessageContent.vue`：那个组件的样式是为**浅色正文区**写的
 * （`--text-reading` 深色字压在米色底上）。这张卡片的底是 `rgba(28, 25, 22, 0.96)`
 * 的深色，直接套过来整段文字会变成深色压在深色上（看不见）。因此这里复用它的**渲染链路**
 * （同一份 `renderMarkdown` / 增量渲染 + 净化），样式另写一份深色主题。
 *
 * ── 流式 ────────────────────────────────────────────────────────────────
 * 卡片上的回答是打字机逐字出现的，`content` 每帧都在变长。每帧都整篇 `renderMarkdown`
 * 是 O(n²)（`markdown-stream.ts` 文件头有实测数据：128KB 单次 ≈10ms）。因此流式期间
 * 走「冻结前缀 + 只重算尾部」的增量路径，两条路径的 HTML 逐字节一致（同一份 log 逻辑）。
 *
 * 与 `MessageContent` 一样用 `innerHTML` **命令式**写入而不是 `v-html`：Vue 不 patch
 * 宿主的子节点，冻结段在「新冻结一块」之前完全不动，每帧只重建尾部那一小段 DOM。
 * 两个宿主都用 `display: contents`，对布局透明（相邻块的 margin 折叠、首尾收紧规则
 * 都与「整篇渲染成一个容器」时一致）。
 */
import { computed, ref, watchEffect } from 'vue'
import { bridge } from '@/bridge'
import { renderMarkdown } from '@/utils/markdown'
import { createStreamRenderState, renderMarkdownSegments } from '@/utils/markdown-stream'

const props = defineProps<{
  /** Markdown 源码（模型原样返回的回答）。 */
  content: string
  /**
   * 内容是否仍在流式增长（打字机还在往外吐）。
   *
   * 为 true 时走增量渲染；false 时走带缓存的全量渲染 —— 与 `MessageContent` 同一套取舍：
   * 定稿后再走增量没有收益（内容不再变化），而全量渲染有跨组件的 LRU 缓存可复用。
   */
  streaming?: boolean
}>()

/** 增量渲染状态：随组件实例存活，跨帧复用。 */
const streamState = createStreamRenderState()

const frozenHostEl = ref<HTMLElement | null>(null)
const tailHostEl = ref<HTMLElement | null>(null)
let lastFrozenHtml = ''
let lastTailHtml = ''

watchEffect(() => {
  if (!props.streaming) {
    // 退出流式后清空，避免实例复用时（流式 → 定稿 → 再流式）误判「内容未变」而跳过写入。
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

/** 非流式（定稿回答）走全量缓存路径。 */
const html = computed(() => (props.streaming ? '' : renderMarkdown(props.content)))

function isSafeHttpUrl(url: string) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 卡片里点到链接时的处理。
 *
 * 必须 `preventDefault`：这是 `v-html` 出来的 `<a>`，默认行为会让**整个面板窗口**
 * 导航到外站（面板是独立的 BrowserWindow，跳走之后用户连关都找不到地方点）。
 * 与 `MessageContent` / `FloatingTooltip` 同一口径：只放行 http/https，
 * 其余（`javascript:`、相对路径等）直接吞掉 —— 净化层已经滤过一遍，这里是第二道。
 */
function onClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null
  const anchor = target?.closest('a')
  if (!anchor) return

  event.preventDefault()
  event.stopPropagation()

  const href = anchor.getAttribute('href')
  if (!href || !isSafeHttpUrl(href)) return

  void bridge.app.openExternal(href)
}
</script>

<template>
  <div class="screenshot-markdown" @click="onClick">
    <template v-if="streaming">
      <div ref="frozenHostEl" class="screenshot-markdown-segment" />
      <div ref="tailHostEl" class="screenshot-markdown-segment" />
    </template>
    <div v-else class="screenshot-markdown-segment" v-html="html" />
  </div>
</template>

<style scoped>
/*
 * 深色主题的 Markdown 正文。
 *
 * 配色取自卡片既有的那几档（`#f6efe6` 正文、`rgba(255,255,255,.x)` 弱化、
 * `--primary` 暖棕点缀、`#2a2622` 代码块底），不引入新变量：这张卡片是独立窗口，
 * 不继承主界面的主题上下文，写死一组与卡片自身一致的数值最稳。
 */
.screenshot-markdown {
  margin: 0.45rem 0 0;
  color: #f6efe6;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 500;
  line-height: 1.7;
  word-break: break-word;
  overflow-wrap: anywhere;
  /* 回答允许选中复制（与整窗的 user-select:none 相反） */
  user-select: text;
  -webkit-user-select: text;
}

/*
 * `display: contents` 是这里的关键：两个宿主不产生盒模型，于是
 * 「首块的上边距 / 末块的下边距」直接作用于 .screenshot-markdown 的首尾，
 * 与整篇渲染成一个容器时的视觉完全一致，不会在两段拼接处多出一个间隙。
 */
.screenshot-markdown-segment {
  display: contents;
}

.screenshot-markdown :deep(:first-child) {
  margin-top: 0;
}

.screenshot-markdown :deep(:last-child) {
  margin-bottom: 0;
}

.screenshot-markdown :deep(p) {
  margin: 0.5em 0;
}

.screenshot-markdown :deep(h1),
.screenshot-markdown :deep(h2),
.screenshot-markdown :deep(h3),
.screenshot-markdown :deep(h4),
.screenshot-markdown :deep(h5),
.screenshot-markdown :deep(h6) {
  margin: 0.9em 0 0.4em;
  color: #fffaf2;
  font-family: var(--font-ui);
  font-weight: 750;
  line-height: 1.35;
  letter-spacing: -0.01em;
}

.screenshot-markdown :deep(h1) { font-size: 1.2em; }
.screenshot-markdown :deep(h2) { font-size: 1.12em; }
.screenshot-markdown :deep(h3) { font-size: 1.05em; }
.screenshot-markdown :deep(h4),
.screenshot-markdown :deep(h5),
.screenshot-markdown :deep(h6) { font-size: 1em; }

.screenshot-markdown :deep(ul),
.screenshot-markdown :deep(ol) {
  margin: 0.45em 0;
  padding-left: 1.35em;
}

.screenshot-markdown :deep(li) {
  margin: 0.22em 0;
}

.screenshot-markdown :deep(li > p) {
  margin: 0.2em 0;
}

/* 嵌套列表收紧：卡片只有 388px 内容宽，缩进多了正文会被挤成竖条 */
.screenshot-markdown :deep(li > ul),
.screenshot-markdown :deep(li > ol) {
  margin: 0.15em 0;
  padding-left: 1.1em;
}

.screenshot-markdown :deep(blockquote) {
  margin: 0.6em 0;
  padding: 0.35em 0.75em;
  border-left: 3px solid rgba(184, 149, 106, 0.55);
  border-radius: 0 var(--radius-sm, 6px) var(--radius-sm, 6px) 0;
  background: rgba(184, 149, 106, 0.12);
  color: rgba(246, 239, 230, 0.82);
}

.screenshot-markdown :deep(blockquote p) {
  margin: 0.25em 0;
}

.screenshot-markdown :deep(hr) {
  margin: 0.85em 0;
  border: none;
  border-top: 1px solid rgba(255, 255, 255, 0.12);
}

.screenshot-markdown :deep(a) {
  color: #e0b57e;
  font-weight: 650;
  text-decoration: none;
  border-bottom: 1px solid rgba(224, 181, 126, 0.4);
  cursor: pointer;
}

.screenshot-markdown :deep(a:not([href])) {
  cursor: auto;
}

.screenshot-markdown :deep(a:hover) {
  color: #f0cb99;
  border-bottom-color: #f0cb99;
}

.screenshot-markdown :deep(code) {
  padding: 0.12em 0.34em;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.1);
  color: #ffd9a8;
  font-family: var(--font-mono);
  font-size: 0.88em;
}

.screenshot-markdown :deep(pre) {
  margin: 0.6em 0;
  padding: 0.65rem 0.75rem;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
  background: #2a2622;
  overflow-x: auto;
}

/*
 * 代码块里的 `code` 必须把行内那套底色 / 字号清掉：否则每段代码都带一层高亮底，
 * 看起来像逐行选中过。
 */
.screenshot-markdown :deep(pre code) {
  padding: 0;
  background: transparent;
  color: #e6dfd4;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre;
}

.screenshot-markdown :deep(table) {
  width: 100%;
  margin: 0.6em 0;
  border-collapse: collapse;
  font-size: 0.92em;
}

.screenshot-markdown :deep(th),
.screenshot-markdown :deep(td) {
  padding: 0.4em 0.55em;
  border: 1px solid rgba(255, 255, 255, 0.14);
  text-align: left;
  word-break: break-word;
}

.screenshot-markdown :deep(th) {
  background: rgba(255, 255, 255, 0.07);
  font-weight: 700;
}

.screenshot-markdown :deep(tr:nth-child(even) td) {
  background: rgba(255, 255, 255, 0.03);
}

.screenshot-markdown :deep(strong) {
  color: #fffaf2;
  font-weight: 750;
}

.screenshot-markdown :deep(em) {
  font-style: italic;
}

.screenshot-markdown :deep(del) {
  color: rgba(246, 239, 230, 0.55);
}

.screenshot-markdown :deep(img) {
  display: block;
  max-width: 100%;
  max-height: min(46vh, 22rem);
  margin: 0.6em 0;
  border-radius: 8px;
  object-fit: contain;
}

/* 任务清单（GFM `- [ ]`）：`marked` 输出禁用的 input，颜色要跟深色底对齐 */
.screenshot-markdown :deep(input[type='checkbox']) {
  margin-right: 0.35em;
  accent-color: var(--primary, #b8956a);
}
</style>

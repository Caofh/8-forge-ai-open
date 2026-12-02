<script setup lang="ts">
/**
 * 左侧：模块库。
 *
 * 两个分区：
 *  - 内置模块 / 自定义模块（AI 生成的也在这里），按分类分组，可拖到中间画布；
 *  - 底部一个「AI 生成新模块」入口，一句话生成协议后直接注入这个列表。
 *
 * 拖拽用原生 HTML5 drag & drop：`dragstart` 里把协议 id 写进 dataTransfer，
 * 画布 `drop` 时读出来 —— 不在两个组件之间传响应式引用，避免「拖到一半
 * 拖拽源被过滤掉」造成的引用失效。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LowCodeCategory, LowCodeProtocol } from '@shared/lowcode/types'

const props = defineProps<{
  protocols: LowCodeProtocol[]
  /** 画布上已被使用的协议 id（用于标出"已使用"，仅作视觉提示，不禁止再用） */
  usedProtocolIds: string[]
  generating: boolean
}>()

const emit = defineEmits<{
  /** 拖拽开始 */
  dragStart: [protocolId: string]
  /** 双击 / 点击「+」直接追加到画布末尾 */
  add: [protocolId: string]
  /** 打开 AI 生成模块弹窗 */
  generate: []
  /** 删除自定义模块 */
  deleteProtocol: [protocol: LowCodeProtocol]
}>()

const { t } = useI18n({ useScope: 'global' })

const CATEGORY_LABEL: Record<LowCodeCategory, string> = {
  layout: '布局',
  text: '文本',
  data: '数据',
  media: '媒体',
  action: '交互',
  chart: '图表',
  custom: '自定义',
}

const search = ref('')
const collapsed = ref<Record<string, boolean>>({})

const filtered = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  if (!keyword) return props.protocols
  return props.protocols.filter((item) => {
    const haystack = `${item.name} ${item.description ?? ''} ${item.id}`.toLowerCase()
    return haystack.includes(keyword)
  })
})

/** 按分类分组，顺序固定（不随数据顺序跳动） */
const grouped = computed(() => {
  const order: LowCodeCategory[] = ['layout', 'text', 'data', 'chart', 'media', 'action', 'custom']
  const buckets = new Map<LowCodeCategory, LowCodeProtocol[]>()
  for (const protocol of filtered.value) {
    const list = buckets.get(protocol.category) ?? []
    list.push(protocol)
    buckets.set(protocol.category, list)
  }
  return order
    .filter((category) => buckets.has(category))
    .map((category) => ({
      category,
      label: CATEGORY_LABEL[category],
      items: buckets.get(category) ?? [],
    }))
})

function onDragStart(event: DragEvent, protocol: LowCodeProtocol) {
  if (!event.dataTransfer) return
  event.dataTransfer.effectAllowed = 'copy'
  event.dataTransfer.setData('text/x-lowcode-protocol', protocol.id)
  event.dataTransfer.setData('text/plain', protocol.id)
  emit('dragStart', protocol.id)
}

function toggle(category: string) {
  collapsed.value = { ...collapsed.value, [category]: !collapsed.value[category] }
}
</script>

<template>
  <aside class="lc-library">
    <header class="lc-library-head">
      <span class="lc-library-title">{{ t('lowcode.library') }}</span>
      <button
        type="button"
        class="lc-library-generate"
        :disabled="generating"
        :title="t('lowcode.generateModule')"
        @click="emit('generate')"
      >
        <span v-if="generating" class="lc-spinner" aria-hidden="true" />
        <span v-else aria-hidden="true">✦</span>
        <span>AI 生成</span>
      </button>
    </header>

    <div class="lc-library-search">
      <input v-model="search" type="search" :placeholder="t('lowcode.searchModule')" />
    </div>

    <div class="lc-library-body">
      <section v-for="group in grouped" :key="group.category" class="lc-group">
        <button type="button" class="lc-group-head" @click="toggle(group.category)">
          <svg
            class="lc-group-chevron"
            :class="{ collapsed: collapsed[group.category] }"
            viewBox="0 0 16 16"
            aria-hidden="true"
          >
            <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
          </svg>
          <span>{{ group.label }}</span>
          <em>{{ group.items.length }}</em>
        </button>
        <div v-show="!collapsed[group.category]" class="lc-group-body">
          <div
            v-for="protocol in group.items"
            :key="protocol.id"
            class="lc-protocol"
            :class="{ 'is-used': usedProtocolIds.includes(protocol.id) }"
            draggable="true"
            role="button"
            tabindex="0"
            :title="protocol.description"
            @dragstart="onDragStart($event, protocol)"
            @dblclick="emit('add', protocol.id)"
            @keydown.enter.prevent="emit('add', protocol.id)"
          >
            <span class="lc-protocol-icon" aria-hidden="true">{{ protocol.icon || '◆' }}</span>
            <span class="lc-protocol-text">
              <strong>{{ protocol.name }}</strong>
              <em>{{ protocol.description }}</em>
            </span>
            <button
              v-if="!protocol.builtin"
              type="button"
              class="lc-protocol-delete"
              :title="t('common.delete')"
              @click.stop="emit('deleteProtocol', protocol)"
            >
              ×
            </button>
            <button
              type="button"
              class="lc-protocol-add"
              :title="t('lowcode.addToCanvas')"
              @click.stop="emit('add', protocol.id)"
            >
              +
            </button>
          </div>
        </div>
      </section>

      <p v-if="!grouped.length" class="lc-library-empty">{{ t('lowcode.noModule') }}</p>
    </div>
  </aside>
</template>

<style scoped>
.lc-library {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--bg-base);
  border-right: 1px solid var(--border);
}

.lc-library-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.62rem 0.6rem 0.45rem;
}

.lc-library-title {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text-muted);
  letter-spacing: 0.02em;
}

.lc-library-generate {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.28rem 0.55rem;
  border-radius: 8px;
  border: 1px solid var(--primary-ring, rgba(184, 149, 106, 0.42));
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 700;
  box-shadow: none;
}

.lc-library-generate:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.24);
}

.lc-spinner {
  width: 0.7rem;
  height: 0.7rem;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: lc-spin 0.7s linear infinite;
}

@keyframes lc-spin {
  to { transform: rotate(360deg); }
}

.lc-library-search {
  padding: 0 0.6rem 0.5rem;
}

.lc-library-search input {
  width: 100%;
  padding: 0.34rem 0.5rem;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface);
  font-size: var(--text-sm);
}

.lc-library-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 0.8rem 0.8rem 0.8rem;
  /* 模块卡片按「容器宽度」自适应列数（见文件末尾 @container 规则）：
     窄 → 1 列，宽 → 2 列，永远不超过 2 列。 */
  container-type: inline-size;
  container-name: lc-library;
}

.lc-group {
  margin-bottom: 0.3rem;
  border: 1px solid #cccccc57;
  border-radius: 10px;
  padding: 10px;
}

.lc-group-head {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  width: 100%;
  padding: 0.28rem 0.2rem;
  border: none;
  background: transparent;
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--text-faint);
  text-align: left;
  padding: 6px 10px;
}
.lc-group-head:hover:not(:disabled) {
  box-shadow: none;
  transform: none;
  background: #00000012;
}
.lc-group-head:active:not(:disabled) {
  box-shadow: none;
  transform: none;
}

.lc-group-head em {
  margin-left: auto;
  font-style: normal;
  font-weight: 600;
  color: var(--text-faint);
}

.lc-group-chevron {
  width: 0.7rem;
  height: 0.7rem;
  transition: transform var(--transition-fast);
}

.lc-group-chevron.collapsed {
  transform: rotate(-90deg);
}

.lc-group-body {
  display: grid;
  /* 默认 1 列；容器够宽时由文件末尾的 @container 切成 2 列（最多 2 列）。 */
  grid-template-columns: minmax(0, 1fr);
  gap: 0.2rem 0.3rem;
  margin-top: 5px;
}

.lc-protocol {
  position: relative;
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.42rem 0.45rem;
  border: 1px solid transparent;
  border-radius: 9px;
  /* background: var(--surface); */
  background: #f0f0f0;
  cursor: grab;
  transition: border-color var(--transition-fast), background var(--transition-fast);
}

.lc-protocol:hover {
  border-color: rgba(184, 149, 106, 0.32);
  background: var(--surface-raised);
}

.lc-protocol:active {
  cursor: grabbing;
}

.lc-protocol.is-used {
  border-color: rgba(184, 149, 106, 0.22);
}

.lc-protocol-icon {
  flex: 0 0 auto;
  width: 1.45rem;
  height: 1.45rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: 0.78rem;
  font-weight: 700;
}

.lc-protocol-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.05rem;
}

.lc-protocol-text strong {
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lc-protocol-text em {
  font-style: normal;
  font-size: 10px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lc-protocol-add,
.lc-protocol-delete {
  flex: 0 0 auto;
  width: 1.15rem;
  height: 1.15rem;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  box-shadow: none;
  color: var(--text-faint);
  font-size: 0.8rem;
  line-height: 1;
  opacity: 0;
  transition: opacity var(--transition-fast), background var(--transition-fast);
}

.lc-protocol:hover .lc-protocol-add,
.lc-protocol:hover .lc-protocol-delete {
  opacity: 1;
}

.lc-protocol-add:hover { background: var(--primary-light); color: var(--primary-hover); }
.lc-protocol-delete:hover { background: var(--danger-light); color: var(--danger); }

.lc-library-empty {
  padding: 1rem 0.5rem;
  text-align: center;
  font-size: var(--text-sm);
  color: var(--text-faint);
}

/*
 * 模块卡片列数随左侧栏宽度自适应：默认 1 列，够宽才切 2 列，**最多 2 列**。
 *
 * 为什么用容器查询而不是媒体查询：列数取决于「这一栏被拖了多宽」，
 * 与窗口宽度无关 —— 用户拖左栏分割线时（SIDEBAR_MIN 168 → MAX 360），
 * 窗口大小不变也要立刻重排。
 *
 * 断点 265px 是「两列都还塞得下 图标 + 6 个汉字标题 + 常驻的 + 按钮」的临界值：
 *   单卡文本宽 ≈ 74px → 卡 ≈ 130px → 2 × 130 + 4.9（列间距）≈ 265
 * 量的是 .lc-library-body 内容盒（已扣掉左右各 0.8rem padding），
 * 对应面板宽 ≈ 283px —— 默认 220px 面板仍是 1 列，行为不变；
 * 拖到 283px 以上变 2 列，最多就 2 列（面板上限 360px 时两列各约 166px）。
 */
@container lc-library (min-width: 265px) {
  .lc-group-body {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  /* 两列时单卡更挤：图标略收、内边距略收，文本仍走 ellipsis 截断。 */
  .lc-protocol {
    gap: 0.35rem;
    padding: 0.4rem 0.4rem;
  }

  .lc-protocol-icon {
    width: 1.3rem;
    height: 1.3rem;
  }
}
</style>

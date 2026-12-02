<script setup lang="ts">
/**
 * 单个模块的渲染器。
 *
 * 一个 `LowCodeBlockInstance` + 它的协议 + 已解析的属性值 → 画面上的那一块。
 * 拆成独立组件（而不是在画布里 v-if 一长串）是因为「拖动预览」「属性面板里的
 * 实时预览」「画布本体」三处都要画同一个模块，共用一套渲染逻辑才不会走形。
 *
 * 两条渲染路径：
 *  - `render.engine === 'builtin'`：走下面这些模板分支，样式统一、行为可预测；
 *  - `render.engine === 'html'`：AI 生成的模块自带 HTML 模板，交给
 *    `renderTemplate()` 插值 + DOMPurify 净化后 v-html。
 */
import { computed } from 'vue'
import type { LowCodeProtocol } from '@shared/lowcode/types'
import { renderTemplate } from '@/utils/lowcode-template'
import { coerceArray, mappedField, columnsFromRows, applyFieldAliases } from '@shared/lowcode/utils'

const props = defineProps<{
  protocol: LowCodeProtocol
  /** 已解析的属性值（绑定已求值） */
  values: Record<string, unknown>
  /**
   * 行内字段映射（角色 → 接口字段名），由模块实例提供。
   *
   * 列表 / 时间轴 / 条形图从每一行里取字段时先用它；没配的落到 `mappedField`
   * 内置的自动兜底，所以老页面（没有 fieldMap）行为不变。
   */
  fieldMap?: Record<string, string>
  /** 是否处于画布选中态（用于隐藏交互元素的指针事件等） */
  selected?: boolean
}>()

/* ------------------------------------------------------------- 取值助手 */

function str(key: string, fallback = ''): string {
  const value = props.values[key]
  if (value == null) return fallback
  if (Array.isArray(value)) return value.join('、')
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function num(key: string, fallback = 0): number {
  const value = props.values[key]
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function bool(key: string, fallback = false): boolean {
  const value = props.values[key]
  if (typeof value === 'boolean') return value
  if (value == null || value === '') return fallback
  return value === 'true' || value === 1
}

function list(key: string): unknown[] {
  return coerceArray(props.values[key])
}

/* ------------------------------------------------------------- 分支数据 */

const builtinTemplate = computed(() =>
  props.protocol.render.engine === 'builtin' ? props.protocol.render.template : '',
)

/** AI 生成的 HTML 模板：插值 + 净化后直接 v-html */
const customHtml = computed(() => {
  if (props.protocol.render.engine !== 'html') return ''
  // 字段映射要先落到数据上，模板里的 `{{this.title}}` 才能取到 `type_name` 的值
  const values = applyFieldAliases(props.values, props.fieldMap)
  return renderTemplate(props.protocol.render.template, { props: values })
})

const headingTag = computed(() => {
  const level = String(props.values.level ?? '1')
  return level === '2' ? 'h2' : level === '3' ? 'h3' : 'h1'
})

/** 条形图：先算最大值做百分比，空数据时给一个占位 */
const barItems = computed(() => {
  const rows = list('items')
  const parsed = rows.map((row) => {
    if (row && typeof row === 'object') {
      const record = row as Record<string, unknown>
      const label = mappedField(row, 'label', props.fieldMap, ['title', 'label', 'name', 'key'])
      // 数值字段映射允许用户指定（如 `sort`），没指定时仍按 value/count/amount 兜底
      const mappedValue = props.fieldMap?.value ? record[props.fieldMap.value] : undefined
      const raw = mappedValue ?? record.value ?? record.count ?? record.amount ?? record.total
      const value = Number(raw)
      return { label: label || '-', value: Number.isFinite(value) ? value : 0 }
    }
    return { label: String(row ?? '-'), value: 0 }
  })
  const max = Math.max(1, ...parsed.map((item) => item.value))
  return parsed.map((item) => ({ ...item, percent: Math.round((item.value / max) * 100) }))
})

const tableRows = computed(() => coerceArray(props.values.rows))

const tableColumns = computed(() => {
  const raw = props.values.columns
  const configured = Array.isArray(raw)
    ? raw
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item) => ({ key: String(item.key ?? ''), label: String(item.label ?? item.key ?? '') }))
      .filter((item) => item.key)
    : []
  const rows = tableRows.value
  /**
   * 配的列和数据对不上时按真实字段自动出列。
   *
   * 判据是「第一行里有没有这个字段」：换接口以后旧列全是 `-`，用户只会以为没数据。
   * 只要配的列里没有一个命中，就认为这套列属于上一个接口，改用自动列。
   * 这样「手动配过列且仍然有效」的页面完全不受影响。
   */
  if (configured.length) {
    const first = rows[0]
    const keys = first && typeof first === 'object' ? Object.keys(first as Record<string, unknown>) : []
    if (!keys.length || configured.some((column) => keys.includes(column.key))) return configured
  }
  return columnsFromRows(rows)
})

const tagList = computed(() =>
  list('tags').map((item) => {
    if (item && typeof item === 'object') {
      return mappedField(item, 'title', props.fieldMap, ['title', 'label', 'name', 'text'], '')
    }
    return String(item ?? '')
  }).filter(Boolean),
)

const listRows = computed(() =>
  list('items').map((item) => {
    if (item && typeof item === 'object') {
      return {
        title: mappedField(item, 'title', props.fieldMap, ['title', 'label', 'name'], ''),
        desc: mappedField(item, 'desc', props.fieldMap, ['desc', 'description', 'sub', 'summary'], ''),
        tag: mappedField(item, 'tag', props.fieldMap, ['tag', 'badge', 'type', 'status'], ''),
      }
    }
    return { title: String(item ?? ''), desc: '', tag: '' }
  }),
)

/** 进度条：夹到 0~100，避免接口给了 1（当成 100%）或 812 时把布局撑破 */
const progressPercent = computed(() => {
  const raw = num('percent', 0)
  const normalized = raw > 0 && raw <= 1 ? raw * 100 : raw
  return Math.max(0, Math.min(100, Math.round(normalized)))
})

/** 时间轴：接口常见的命名都兜一遍（time/date/at、desc/description/content） */
const timelineRows = computed(() =>
  list('items').map((item) => {
    if (item && typeof item === 'object') {
      return {
        time: mappedField(item, 'time', props.fieldMap, ['time', 'date', 'at', 'timestamp'], ''),
        title: mappedField(item, 'title', props.fieldMap, ['title', 'name', 'label', 'event'], ''),
        desc: mappedField(item, 'desc', props.fieldMap, ['desc', 'description', 'content', 'summary'], ''),
      }
    }
    return { time: '', title: String(item ?? ''), desc: '' }
  }),
)
</script>

<template>
  <!--
    每个「有内容的元素」都带 `data-lc-el` —— 与 `preview-renderer.ts`、
    `dynamic-runtime.ts` 里的标记逐一对齐。事件面板靠它定位目标，
    画布上「点选元素」也靠它（见 LowCodeCanvas 的 pick 模式）。
    按行重复的元素额外带 `data-lc-row="序号"`，事件里能拿到那一行的数据。
  -->
  <!-- 标题 -->
  <div v-if="builtinTemplate === 'heading'" class="lc-heading">
    <component :is="headingTag" class="lc-heading-main" data-lc-el="heading.main">{{ str('text', '标题') }}</component>
    <p v-if="str('sub')" class="lc-heading-sub" data-lc-el="heading.sub">{{ str('sub') }}</p>
  </div>

  <!-- 文本段落 -->
  <p
    v-else-if="builtinTemplate === 'text'"
    class="lc-text"
    data-lc-el="text.body"
    :style="{ fontSize: `${num('size', 14)}px`, color: str('color', '#2c2722'), lineHeight: num('lineHeight', 1.7) }"
  >{{ str('text') }}</p>

  <!-- 指标卡 -->
  <div v-else-if="builtinTemplate === 'metric'" class="lc-metric" :style="{ borderColor: `${str('accent', '#b8956a')}33` }">
    <span class="lc-metric-label" data-lc-el="metric.label">{{ str('label', '指标') }}</span>
    <span class="lc-metric-value" data-lc-el="metric.value" :style="{ color: str('accent', '#b8956a') }">
      {{ str('value', '0') }}<em v-if="str('unit')" class="lc-metric-unit">{{ str('unit') }}</em>
    </span>
    <span
      v-if="str('trend')"
      class="lc-metric-trend"
      data-lc-el="metric.trend"
      :class="bool('trendUp', true) ? 'is-up' : 'is-down'"
    >{{ str('trend') }}</span>
  </div>

  <!-- 列表 -->
  <div v-else-if="builtinTemplate === 'list'" class="lc-list">
    <div v-if="str('title')" class="lc-block-title" data-lc-el="list.title">{{ str('title') }}</div>
    <div v-if="!listRows.length" class="lc-empty">暂无数据</div>
    <ul v-else class="lc-list-body" :class="{ 'is-dense': bool('dense') }">
      <li
        v-for="(row, index) in listRows"
        :key="index"
        class="lc-list-row"
        data-lc-el="list.row"
        :data-lc-row="index"
      >
        <span v-if="bool('showIndex')" class="lc-list-index">{{ index + 1 }}</span>
        <span class="lc-list-text">
          <strong data-lc-el="list.row.title">{{ row.title || '-' }}</strong>
          <em v-if="row.desc">{{ row.desc }}</em>
        </span>
        <span v-if="row.tag" class="lc-list-tag" data-lc-el="list.row.tag">{{ row.tag }}</span>
      </li>
    </ul>
  </div>

  <!-- 表格 -->
  <div v-else-if="builtinTemplate === 'table'" class="lc-table-wrap">
    <div v-if="str('caption')" class="lc-block-title" data-lc-el="table.caption">{{ str('caption') }}</div>
    <div v-if="!tableColumns.length || !tableRows.length" class="lc-empty">暂无数据</div>
    <table v-else class="lc-table" :class="{ 'is-compact': bool('compact'), 'is-striped': bool('striped', true) }">
      <thead data-lc-el="table.head">
        <tr>
          <th v-for="column in tableColumns" :key="column.key">{{ column.label }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(row, index) in tableRows" :key="index" data-lc-el="table.row" :data-lc-row="index">
          <td v-for="column in tableColumns" :key="column.key" data-lc-el="table.cell">
            {{ row && typeof row === 'object' ? (row as Record<string, unknown>)[column.key] ?? '-' : (index === 0 ? row : '-') }}
          </td>
        </tr>
      </tbody>
    </table>
  </div>

  <!-- 图片 -->
  <figure v-else-if="builtinTemplate === 'image'" class="lc-figure">
    <img
      v-if="str('src')"
      :src="str('src')"
      :alt="str('alt')"
      class="lc-image"
      data-lc-el="image.media"
      :style="{ borderRadius: `${num('radius', 12)}px`, objectFit: str('fit', 'cover') as 'cover' | 'contain', height: `${num('height', 180)}px` }"
    />
    <div v-else class="lc-image-placeholder" :style="{ height: `${num('height', 180)}px`, borderRadius: `${num('radius', 12)}px` }">
      未设置图片地址
    </div>
    <figcaption v-if="str('caption')" class="lc-figure-caption" data-lc-el="image.caption">{{ str('caption') }}</figcaption>
  </figure>

  <!-- 按钮 -->
  <div v-else-if="builtinTemplate === 'button'" class="lc-button-wrap">
    <a
      class="lc-button"
      data-lc-el="button.body"
      :class="[`is-${str('variant', 'primary')}`, { 'is-block': bool('fullWidth') }]"
      :href="str('href') || undefined"
      target="_blank"
      rel="noopener noreferrer"
    >{{ str('text', '按钮') }}</a>
  </div>

  <!-- 卡片容器 -->
  <div v-else-if="builtinTemplate === 'card'" class="lc-card" data-lc-el="card.body" :class="{ 'is-tinted': str('tone', 'plain') === 'tinted' }">
    <div class="lc-block-title" data-lc-el="card.title">{{ str('title', '卡片标题') }}</div>
    <p v-if="str('desc')" class="lc-card-desc" data-lc-el="card.desc">{{ str('desc') }}</p>
    <div v-if="str('footer')" class="lc-card-footer" data-lc-el="card.footer">{{ str('footer') }}</div>
  </div>

  <!-- 标签组 -->
  <div v-else-if="builtinTemplate === 'tag'" class="lc-tags">
    <div v-if="!tagList.length" class="lc-empty">暂无标签</div>
    <span
      v-for="(tag, index) in tagList"
      :key="index"
      class="lc-tag"
      data-lc-el="tag.item"
      :data-lc-row="index"
      :style="{ color: str('color', '#b8956a'), borderColor: `${str('color', '#b8956a')}44`, background: `${str('color', '#b8956a')}12` }"
    >{{ tag }}</span>
  </div>

  <!-- 分割线 -->
  <div v-else-if="builtinTemplate === 'divider'" class="lc-divider" :style="{ margin: `${num('margin', 16)}px 0` }">
    <span v-if="str('label')" class="lc-divider-label" data-lc-el="divider.label">{{ str('label') }}</span>
  </div>

  <!-- 条形图 -->
  <div v-else-if="builtinTemplate === 'bar-chart'" class="lc-bars">
    <div v-if="str('title')" class="lc-block-title" data-lc-el="bars.title">{{ str('title') }}</div>
    <div v-if="!barItems.length" class="lc-empty">暂无数据</div>
    <div v-else class="lc-bars-body">
      <div
        v-for="(item, index) in barItems"
        :key="index"
        class="lc-bar-row"
        data-lc-el="bars.row"
        :data-lc-row="index"
      >
        <span class="lc-bar-label">{{ item.label }}</span>
        <span class="lc-bar-track">
          <span
            class="lc-bar-fill"
            :style="{ width: `${item.percent}%`, background: str('color', '#b8956a') }"
          />
        </span>
        <span class="lc-bar-value">{{ item.value }}</span>
      </div>
    </div>
  </div>

  <!-- 进度条 -->
  <div v-else-if="builtinTemplate === 'progress'" class="lc-progress">
    <div v-if="str('label') || str('stage')" class="lc-progress-head">
      <span class="lc-progress-label" data-lc-el="progress.label">{{ str('label', '进度') }}</span>
      <span v-if="str('stage')" class="lc-progress-stage">{{ str('stage') }}</span>
    </div>
    <div class="lc-progress-track">
      <span
        class="lc-progress-fill"
        :style="{ width: `${progressPercent}%`, background: str('color', '#b8956a') }"
      />
    </div>
    <span v-if="bool('showValue', true)" class="lc-progress-value" data-lc-el="progress.value">{{ progressPercent }}%</span>
  </div>

  <!-- 时间轴 -->
  <div v-else-if="builtinTemplate === 'timeline'" class="lc-timeline">
    <div v-if="str('title')" class="lc-block-title" data-lc-el="timeline.title">{{ str('title') }}</div>
    <div v-if="!timelineRows.length" class="lc-empty">暂无数据</div>
    <ul v-else class="lc-timeline-body">
      <li
        v-for="(row, index) in timelineRows"
        :key="index"
        class="lc-timeline-row"
        data-lc-el="timeline.row"
        :data-lc-row="index"
      >
        <span class="lc-timeline-dot" :style="{ borderColor: str('color', '#b8956a') }" />
        <div class="lc-timeline-text">
          <div class="lc-timeline-head">
            <strong>{{ row.title || '-' }}</strong>
            <em v-if="row.time">{{ row.time }}</em>
          </div>
          <p v-if="row.desc">{{ row.desc }}</p>
        </div>
      </li>
    </ul>
  </div>

  <!-- AI / 自定义模块的 HTML 模板 -->
  <div v-else-if="protocol.render.engine === 'html'" class="lc-custom" v-html="customHtml" />

  <!-- 兜底：协议存在但模板不认识（例如内置协议缺失） -->
  <div v-else class="lc-empty">未识别的模块模板：{{ protocol.render.template }}</div>
</template>

<style scoped>
.lc-block-title {
  font-size: var(--text-base);
  font-weight: 700;
  color: var(--text-heading);
  margin-bottom: 0.5rem;
}

.lc-empty {
  padding: 1.1rem;
  border: 1px dashed var(--border);
  border-radius: 10px;
  text-align: center;
  font-size: var(--text-sm);
  color: var(--text-faint);
}

/* ---------- 标题 ---------- */
.lc-heading-main {
  margin: 0;
  font-family: var(--font-doc-display);
  font-size: 1.7rem;
  font-weight: 700;
  line-height: 1.3;
  color: var(--text-heading);
}

h2.lc-heading-main { font-size: 1.35rem; }
h3.lc-heading-main { font-size: 1.12rem; }

.lc-heading-sub {
  margin: 0.4rem 0 0;
  font-size: var(--text-base);
  color: var(--text-muted);
  line-height: 1.6;
}

/* ---------- 文本 ---------- */
.lc-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

/* ---------- 指标卡 ---------- */
.lc-metric {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding: 1rem 1.1rem;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface-raised);
}

.lc-metric-label {
  font-size: var(--text-sm);
  color: var(--text-muted);
  font-weight: 600;
}

.lc-metric-value {
  font-family: var(--font-doc-display);
  font-size: 1.9rem;
  font-weight: 700;
  line-height: 1.15;
}

.lc-metric-unit {
  font-size: 0.85rem;
  font-style: normal;
  margin-left: 0.2rem;
  color: var(--text-muted);
}

.lc-metric-trend {
  font-size: var(--text-sm);
  font-weight: 600;
}

.lc-metric-trend.is-up { color: #2f8a5b; }
.lc-metric-trend.is-down { color: #c2543f; }

/* ---------- 列表 ---------- */
.lc-list-body {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.lc-list-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.62rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-raised);
}

.lc-list-body.is-dense .lc-list-row { padding: 0.4rem 0.6rem; }

.lc-list-index {
  flex: 0 0 auto;
  width: 1.35rem;
  height: 1.35rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 10px;
  font-weight: 700;
}

.lc-list-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}

.lc-list-text strong {
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lc-list-text em {
  font-style: normal;
  font-size: var(--text-sm);
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lc-list-tag {
  flex: 0 0 auto;
  padding: 0.1rem 0.42rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: 10px;
  font-weight: 700;
}

/* ---------- 表格 ---------- */
.lc-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.lc-table th,
.lc-table td {
  padding: 0.55rem 0.7rem;
  border-bottom: 1px solid var(--border);
  text-align: left;
  color: var(--text-secondary);
}

.lc-table th {
  font-weight: 700;
  color: var(--text-muted);
  background: rgba(184, 149, 106, 0.07);
}

.lc-table.is-striped tbody tr:nth-child(even) {
  background: rgba(184, 149, 106, 0.04);
}

.lc-table.is-compact th,
.lc-table.is-compact td {
  padding: 0.32rem 0.5rem;
}

/* ---------- 图片 ---------- */
.lc-figure { margin: 0; }

.lc-image {
  display: block;
  width: 100%;
}

.lc-image-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px dashed var(--border-strong);
  color: var(--text-faint);
  font-size: var(--text-sm);
  background: rgba(184, 149, 106, 0.05);
}

.lc-figure-caption {
  margin-top: 0.4rem;
  font-size: var(--text-sm);
  color: var(--text-muted);
  text-align: center;
}

/* ---------- 按钮 ---------- */
.lc-button-wrap { display: flex; }

.lc-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0.5rem 1.1rem;
  border-radius: 10px;
  font-size: var(--text-base);
  font-weight: 650;
  text-decoration: none;
  transition: background var(--transition-fast), color var(--transition-fast);
}

.lc-button.is-block { width: 100%; }

.lc-button.is-primary {
  background: var(--primary);
  color: #fff;
}

.lc-button.is-primary:hover { background: var(--primary-hover); }

.lc-button.is-ghost {
  background: transparent;
  color: var(--primary-hover);
  box-shadow: inset 0 0 0 1px var(--primary-ring, rgba(184, 149, 106, 0.5));
}

/* ---------- 卡片 ---------- */
.lc-card {
  padding: 1rem 1.1rem;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface-raised);
}

.lc-card.is-tinted { background: rgba(184, 149, 106, 0.07); }

.lc-card-desc {
  margin: 0;
  font-size: var(--text-base);
  color: var(--text-muted);
  line-height: 1.65;
  white-space: pre-wrap;
}

.lc-card-footer {
  margin-top: 0.7rem;
  padding-top: 0.6rem;
  border-top: 1px dashed var(--border);
  font-size: var(--text-sm);
  color: var(--text-faint);
}

/* ---------- 标签 ---------- */
.lc-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.lc-tag {
  padding: 0.16rem 0.55rem;
  border: 1px solid transparent;
  border-radius: 999px;
  font-size: var(--text-sm);
  font-weight: 650;
}

/* ---------- 分割线 ---------- */
.lc-divider {
  position: relative;
  height: 1px;
  background: var(--border);
}

.lc-divider-label {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  padding: 0 0.6rem;
  background: var(--surface);
  font-size: var(--text-sm);
  color: var(--text-muted);
}

/* ---------- 条形图 ---------- */
.lc-bars-body {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.lc-bar-row {
  display: grid;
  grid-template-columns: 5.5rem 1fr 3rem;
  align-items: center;
  gap: 0.6rem;
}

.lc-bar-label {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lc-bar-track {
  height: 8px;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.13);
  overflow: hidden;
}

.lc-bar-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  transition: width var(--transition-base, 0.25s) ease;
}

.lc-bar-value {
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text-muted);
  text-align: right;
  font-variant-numeric: tabular-nums;
}

/* ---------- 进度条 ---------- */
.lc-progress {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.lc-progress-head {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}

.lc-progress-label {
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text);
}

.lc-progress-stage {
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.lc-progress-track {
  height: 9px;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.13);
  overflow: hidden;
}

.lc-progress-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  transition: width var(--transition-base, 0.25s) ease;
}

.lc-progress-value {
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

/* ---------- 时间轴 ---------- */
.lc-timeline-body {
  list-style: none;
  margin: 0;
  padding: 0 0 0 0.2rem;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.lc-timeline-row {
  position: relative;
  display: flex;
  gap: 0.6rem;
  padding-left: 0.4rem;
}

/* 竖线：只在非最后一项时向下延伸，避免末尾多出一截 */
.lc-timeline-row:not(:last-child)::before {
  content: '';
  position: absolute;
  left: calc(0.4rem + 4px);
  top: 0.85rem;
  bottom: -0.75rem;
  width: 1px;
  background: var(--border);
}

.lc-timeline-dot {
  flex: 0 0 auto;
  width: 9px;
  height: 9px;
  margin-top: 0.3rem;
  border: 2px solid var(--primary);
  border-radius: 999px;
  background: var(--surface);
}

.lc-timeline-text {
  flex: 1;
  min-width: 0;
}

.lc-timeline-head {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}

.lc-timeline-head strong {
  font-size: var(--text-base);
  font-weight: 650;
  color: var(--text);
}

.lc-timeline-head em {
  font-style: normal;
  font-size: var(--text-xs);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}

.lc-timeline-text p {
  margin: 0.15rem 0 0;
  font-size: var(--text-sm);
  color: var(--text-muted);
  line-height: 1.6;
}

/* ---------- 自定义 HTML ---------- */
.lc-custom :deep(a) { color: var(--text-link); }
.lc-custom :deep(img) { max-width: 100%; }
</style>

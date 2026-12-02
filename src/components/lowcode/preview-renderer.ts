/**
 * 「预览 / 导出」用的静态渲染器。
 *
 * 画布上的模块是由 `LowCodeBlockView.vue` 用 Vue 模板画出来的；这个文件把它
 * 再实现一遍，产出**一份自包含的 HTML 字符串** —— 只有一份文件，双击就能在任何
 * 浏览器里打开，不依赖 Electron、不依赖 IPC、不依赖应用样式表。
 *
 * ── 为什么浏览器里必须另写一套渲染 ────────────────────────────────────
 * 「在浏览器预览」不能直接把渲染包丢给浏览器：应用是 Electron 的 file:// 页面，
 * `<script type="module">` 在 file:// 下会被 CORS 拦掉，只会得到一张白屏。
 * 所以预览的产物必须是**已经算好的 HTML**（数据也是快照，内嵌进去），
 * 这样它跟一个普通的静态页面没有区别。
 *
 * ── 与 BlockView 的一致性怎么保证 ────────────────────────────────────
 * 1. DOM 结构与 class 名逐一对齐 `LowCodeBlockView.vue`（lc-heading / lc-list-row …），
 *    因此 `LOWCODE_PREVIEW_CSS` 里可以直接沿用同一批选择器；
 * 2. 取值兜底（列表行的 title/desc/tag、日历轴的 time、柱状图的 value…）同样复用
 *    `@shared/lowcode/utils` 的 `mappedField` / `coerceArray`，不各写一套；
 *    其中 `mappedField` 会先认模块实例上的字段映射（`block.fieldMap`），
 *    再回落到自动推断 —— 所以「用户把主标题映射到 type_name」这件事，画布与预览一致。
 * 3. 自定义（AI 生成）模块确实共用同一个 `renderTemplate()`，净化规则完全一致。
 *
 * 于是预览与画布唯一的差别是「没有选中框 / 悬浮工具条 / 隐藏态半透明」，
 * 这正是成品页面需要的。
 */

import type {
  LowCodeBlockInstance,
  LowCodePage,
  LowCodeProtocol,
} from '@shared/lowcode/types'
import {
  blockDataMode,
  coerceArray,
  mappedField,
  columnsFromRows,
  applyFieldAliases,
  activeExternalScripts,
  activeExternalStyles,
  hasDynamicBlocks,
  hasEvents,
  hasHttpVars,
  hasInitCode,
  hasHttpInitActions,
  hasAnyBlockInitCode,
} from '@shared/lowcode/utils'
import { renderTemplate } from '@/utils/lowcode-template'
import { buildRuntimePayload, RUNTIME_SCRIPT } from './dynamic-runtime'

export interface LowCodePreviewInput {
  page: LowCodePage
  protocols: LowCodeProtocol[]
  /** blockId → 已解析的属性值（绑定已求值），由 `useLowCodePage.resolvedProps` 提供 */
  values: Record<string, Record<string, unknown>>
}

/* --------------------------------------------------------------- 取值助手 */

function esc(value: unknown): string {
  if (value == null) return ''
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function asString(values: Record<string, unknown>, key: string, fallback = ''): string {
  const value = values[key]
  if (value == null) return fallback
  if (Array.isArray(value)) return value.join('、')
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function asNumber(values: Record<string, unknown>, key: string, fallback = 0): number {
  const value = values[key]
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function asBoolean(values: Record<string, unknown>, key: string, fallback = false): boolean {
  const value = values[key]
  if (typeof value === 'boolean') return value
  if (value == null || value === '') return fallback
  return value === 'true' || value === 1
}

function asList(values: Record<string, unknown>, key: string): unknown[] {
  return coerceArray(values[key])
}

/* --------------------------------------------------------------- 设计 token */

/**
 * 预览页的 CSS 变量。
 *
 * 刻意复制一份而不是引用 `src/style.css`：预览产物要能脱离应用单独打开，
 * 一旦引用外部样式表就不是「自包含」了。变量名与应用保持一致，
 * 下面的规则才能和 `LowCodeBlockView.vue` 的 `<style>` 逐条对齐。
 */
const PREVIEW_TOKENS = `
:root {
  --text-2xs: 12px;
  --text-xs: 12px;
  --text-sm: 12px;
  --text-base: 13px;
  --text-lg: 13px;
  --text-xl: 15px;
  --text-2xl: 17px;
  --font-ui: -apple-system, BlinkMacSystemFont, 'DM Sans', 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei', system-ui, sans-serif;
  --font-doc-display: 'Newsreader', 'Songti SC', 'Noto Serif SC', 'Source Han Serif SC', Georgia, serif;
  --bg-base: #faf9f6;
  --surface: #fdfcfa;
  --surface-raised: #ffffff;
  --text-heading: #1c1814;
  --text: #2c2722;
  --text-secondary: #5c544a;
  --text-muted: #857c72;
  --text-faint: #a39a90;
  --text-link: #8f6b42;
  --border: rgba(158, 142, 122, 0.2);
  --border-strong: rgba(138, 122, 102, 0.32);
  --primary: #b8956a;
  --primary-hover: #9a7d58;
  --primary-light: rgba(184, 149, 106, 0.14);
  --primary-ring: rgba(184, 149, 106, 0.38);
  --transition-fast: 0.15s ease;
  --transition-base: 0.25s ease;
}
`

/** 模块级样式：与 `LowCodeBlockView.vue` 的 `<style>` 一一对应（去掉 scoped 的 :deep） */
const BLOCK_CSS = `
*, *::before, *::after { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg-base);
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 14px;
  line-height: 1.52;
  font-weight: 500;
  -webkit-font-smoothing: antialiased;
}

.lc-page {
  --lc-gap: 16px;
  display: flex;
  flex-direction: column;
  min-height: 100vh;
}

.lc-page-inner {
  width: 100%;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-content: flex-start;
  gap: var(--lc-gap);
}

.lc-block {
  position: relative;
  box-sizing: border-box;
}

.lc-block.is-align-center { text-align: center; }
.lc-block.is-align-right { text-align: right; }

.lc-block-missing {
  padding: 0.8rem;
  border: 1px dashed #c2543f;
  border-radius: 10px;
  color: #c2543f;
  font-size: var(--text-sm);
}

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
.lc-metric-trend { font-size: var(--text-sm); font-weight: 600; }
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
.lc-table-wrap { overflow-x: auto; }
.lc-table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.lc-table th, .lc-table td {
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
.lc-table.is-striped tbody tr:nth-child(even) { background: rgba(184, 149, 106, 0.04); }
.lc-table.is-compact th, .lc-table.is-compact td { padding: 0.32rem 0.5rem; }

/* ---------- 图片 ---------- */
.lc-figure { margin: 0; }
.lc-image { display: block; width: 100%; }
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
.lc-button.is-primary { background: var(--primary); color: #fff; }
.lc-button.is-primary:hover { background: var(--primary-hover); }
.lc-button.is-ghost {
  background: transparent;
  color: var(--primary-hover);
  box-shadow: inset 0 0 0 1px var(--primary-ring);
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
.lc-tags { display: flex; flex-wrap: wrap; gap: 0.4rem; }
.lc-tag {
  padding: 0.16rem 0.55rem;
  border: 1px solid transparent;
  border-radius: 999px;
  font-size: var(--text-sm);
  font-weight: 650;
}

/* ---------- 分割线 ---------- */
.lc-divider { position: relative; height: 1px; background: var(--border); }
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
.lc-bars-body { display: flex; flex-direction: column; gap: 0.5rem; }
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
  /* 变量值本身就是完整的「时长 + 缓动」（见 PREVIEW_TOKENS 的 0.25s ease），
     后面再补一个 ease 会变成 width 0.25s ease ease —— 简写里缓动函数
     只能出现一次，多写一个整条声明就作废，条形图/进度条于是「瞬间到位」。
     画布那边写的是 var(--transition-base, 0.25s) ease（变量未定义时回落到时长），
     所以只有预览产物丢了过渡。 */
  transition: width var(--transition-base);
}
.lc-bar-value {
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text-muted);
  text-align: right;
  font-variant-numeric: tabular-nums;
}

/* ---------- 进度条 ---------- */
.lc-progress { display: flex; flex-direction: column; gap: 0.4rem; }
.lc-progress-head { display: flex; align-items: baseline; gap: 0.5rem; }
.lc-progress-label { font-size: var(--text-sm); font-weight: 650; color: var(--text); }
.lc-progress-stage { font-size: var(--text-xs); color: var(--text-faint); }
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
  /* 同上：变量已含缓动函数，不能再补一个 ease */
  transition: width var(--transition-base);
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
.lc-timeline-row { position: relative; display: flex; gap: 0.6rem; padding-left: 0.4rem; }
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
.lc-timeline-text { flex: 1; min-width: 0; }
.lc-timeline-head { display: flex; align-items: baseline; gap: 0.5rem; }
.lc-timeline-head strong { font-size: var(--text-base); font-weight: 650; color: var(--text); }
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
.lc-custom a { color: var(--text-link); }
.lc-custom img { max-width: 100%; }
`

/**
 * 运行时额外样式（toast / 事件交互态）。
 * 只有注入了脚本的页面才带上，静态页面的 <style> 保持原样。
 */
const RUNTIME_CSS = `
.lc-toast {
  position: fixed;
  left: 50%;
  bottom: 28px;
  transform: translateX(-50%);
  max-width: min(80vw, 480px);
  padding: 0.5rem 0.9rem;
  border-radius: 10px;
  background: rgba(28, 24, 20, 0.92);
  color: #fff;
  font-size: 13px;
  line-height: 1.5;
  opacity: 0;
  transition: opacity 0.2s ease;
  pointer-events: none;
  z-index: 9999;
}
.lc-block [data-lc-el] { cursor: pointer; }
`

/* ----------------------------------------------------------- 各模板渲染 */

/**
 * 元素标记：`data-lc-el` 是事件系统的抓手。
 *
 * 三处（画布 / 静态预览 / 浏览器运行时）都必须打同一套 key，否则用户在编辑器里
 * 挂的 `list.row` 点击，到了产物里就命中不到元素 —— 而这种失配在编辑器里看不出来。
 */
function el(key: string): string {
  return ` data-lc-el="${key}"`
}

function renderHeading(values: Record<string, unknown>): string {
  const level = String(values.level ?? '1')
  const tag = level === '2' ? 'h2' : level === '3' ? 'h3' : 'h1'
  const sub = asString(values, 'sub')
  return `<div class="lc-heading"><${tag} class="lc-heading-main"${el('heading.main')}>${esc(asString(values, 'text', '标题'))}</${tag}>${
    sub ? `<p class="lc-heading-sub"${el('heading.sub')}>${esc(sub)}</p>` : ''
  }</div>`
}

function renderText(values: Record<string, unknown>): string {
  const style = [
    `font-size:${asNumber(values, 'size', 14)}px`,
    `color:${esc(asString(values, 'color', '#2c2722'))}`,
    `line-height:${asNumber(values, 'lineHeight', 1.7)}`,
  ].join(';')
  return `<p class="lc-text"${el('text.body')} style="${style}">${esc(asString(values, 'text'))}</p>`
}

function renderMetric(values: Record<string, unknown>): string {
  const accent = asString(values, 'accent', '#b8956a')
  const unit = asString(values, 'unit')
  const trend = asString(values, 'trend')
  const trendClass = asBoolean(values, 'trendUp', true) ? 'is-up' : 'is-down'
  return `<div class="lc-metric" style="border-color:${esc(accent)}33">`
    + `<span class="lc-metric-label"${el('metric.label')}>${esc(asString(values, 'label', '指标'))}</span>`
    + `<span class="lc-metric-value"${el('metric.value')} style="color:${esc(accent)}">${esc(asString(values, 'value', '0'))}${
      unit ? `<em class="lc-metric-unit">${esc(unit)}</em>` : ''
    }</span>`
    + (trend ? `<span class="lc-metric-trend ${trendClass}"${el('metric.trend')}>${esc(trend)}</span>` : '')
    + '</div>'
}

function renderList(values: Record<string, unknown>, fieldMap?: Record<string, string>): string {
  const rows = asList(values, 'items').map((item) => {
    if (item && typeof item === 'object') {
      return {
        title: mappedField(item, 'title', fieldMap, ['title', 'label', 'name']),
        desc: mappedField(item, 'desc', fieldMap, ['desc', 'description', 'sub', 'summary']),
        tag: mappedField(item, 'tag', fieldMap, ['tag', 'badge', 'type', 'status']),
      }
    }
    return { title: String(item ?? ''), desc: '', tag: '' }
  })
  const title = asString(values, 'title')
  const dense = asBoolean(values, 'dense') ? ' is-dense' : ''
  const body = rows.length
    ? `<ul class="lc-list-body${dense}">${
      rows
        .map(
          (row, index) =>
            `<li class="lc-list-row"${el('list.row')} data-lc-row="${index}">`
            + (asBoolean(values, 'showIndex')
              ? `<span class="lc-list-index">${index + 1}</span>`
              : '')
            + `<span class="lc-list-text"><strong${el('list.row.title')}>${esc(row.title || '-')}</strong>${
              row.desc ? `<em>${esc(row.desc)}</em>` : ''
            }</span>`
            + (row.tag ? `<span class="lc-list-tag"${el('list.row.tag')}>${esc(row.tag)}</span>` : '')
            + '</li>',
        )
        .join('')
    }</ul>`
    : '<div class="lc-empty">暂无数据</div>'
  return `<div class="lc-list">${title ? `<div class="lc-block-title"${el('list.title')}>${esc(title)}</div>` : ''}${body}</div>`
}

function renderTable(values: Record<string, unknown>): string {
  const rows = asList(values, 'rows')
  const configured = Array.isArray(values.columns)
    ? values.columns
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item) => ({ key: String(item.key ?? ''), label: String(item.label ?? item.key ?? '') }))
      .filter((column) => column.key)
    : []
  /**
   * 与画布同一套规则：配的列在数据里一个都命中不到时，按真实字段自动出列。
   * 两处必须一致，否则「画布有表格、预览是空表」这种落差很难解释。
   */
  const columns = (() => {
    if (!configured.length) return columnsFromRows(rows)
    const first = rows[0]
    const keys = first && typeof first === 'object' ? Object.keys(first as Record<string, unknown>) : []
    if (!keys.length || configured.some((column) => keys.includes(column.key))) return configured
    return columnsFromRows(rows)
  })()
  const caption = asString(values, 'caption')
  const head = caption ? `<div class="lc-block-title"${el('table.caption')}>${esc(caption)}</div>` : ''
  if (!columns.length || !rows.length) {
    return `<div class="lc-table-wrap">${head}<div class="lc-empty">暂无数据</div></div>`
  }
  const className = ['lc-table']
  if (asBoolean(values, 'compact')) className.push('is-compact')
  if (asBoolean(values, 'striped', true)) className.push('is-striped')
  const headRow = `<thead${el('table.head')}><tr>${
    columns.map((column) => `<th>${esc(column.label)}</th>`).join('')
  }</tr></thead>`
  const body = `<tbody>${
    rows
      .map(
        (row, index) =>
          `<tr${el('table.row')} data-lc-row="${index}">${columns
            .map((column) => {
              const cell = row && typeof row === 'object'
                ? (row as Record<string, unknown>)[column.key] ?? '-'
                : (index === 0 ? row : '-')
              return `<td${el('table.cell')}>${esc(cell)}</td>`
            })
            .join('')}</tr>`,
      )
      .join('')
  }</tbody>`
  return `<div class="lc-table-wrap">${head}<table class="${className.join(' ')}">${headRow}${body}</table></div>`
}

function renderImage(values: Record<string, unknown>): string {
  const src = asString(values, 'src')
  const height = asNumber(values, 'height', 180)
  const radius = asNumber(values, 'radius', 12)
  const caption = asString(values, 'caption')
  const media = src
    ? `<img class="lc-image"${el('image.media')} src="${esc(src)}" alt="${esc(asString(values, 'alt'))}" style="border-radius:${radius}px;height:${height}px;object-fit:${esc(asString(values, 'fit', 'cover'))}">`
    : `<div class="lc-image-placeholder" style="height:${height}px;border-radius:${radius}px">未设置图片地址</div>`
  return `<figure class="lc-figure">${media}${
    caption ? `<figcaption class="lc-figure-caption"${el('image.caption')}>${esc(caption)}</figcaption>` : ''
  }</figure>`
}

function renderButton(values: Record<string, unknown>): string {
  const variant = asString(values, 'variant', 'primary')
  const full = asBoolean(values, 'fullWidth') ? ' is-block' : ''
  const href = asString(values, 'href')
  const attr = href ? ` href="${esc(href)}" target="_blank" rel="noopener noreferrer"` : ''
  return `<div class="lc-button-wrap"><a class="lc-button is-${esc(variant)}${full}"${el('button.body')}${attr}>${
    esc(asString(values, 'text', '按钮'))
  }</a></div>`
}

function renderCard(values: Record<string, unknown>): string {
  const tinted = asString(values, 'tone', 'plain') === 'tinted' ? ' is-tinted' : ''
  const desc = asString(values, 'desc')
  const footer = asString(values, 'footer')
  return `<div class="lc-card${tinted}"${el('card.body')}>`
    + `<div class="lc-block-title"${el('card.title')}>${esc(asString(values, 'title', '卡片标题'))}</div>`
    + (desc ? `<p class="lc-card-desc"${el('card.desc')}>${esc(desc)}</p>` : '')
    + (footer ? `<div class="lc-card-footer"${el('card.footer')}>${esc(footer)}</div>` : '')
    + '</div>'
}

function renderTag(values: Record<string, unknown>, fieldMap?: Record<string, string>): string {
  const color = asString(values, 'color', '#b8956a')
  const tags = asList(values, 'tags')
    .map((item) =>
      item && typeof item === 'object'
        ? mappedField(item, 'title', fieldMap, ['title', 'label', 'name', 'text'])
        : String(item ?? ''),
    )
    .filter(Boolean)
  if (!tags.length) return '<div class="lc-tags"><div class="lc-empty">暂无标签</div></div>'
  return `<div class="lc-tags">${
    tags
      .map(
        (tag) =>
          `<span class="lc-tag"${el('tag.item')} style="color:${esc(color)};border-color:${esc(color)}44;background:${esc(color)}12">${esc(tag)}</span>`,
      )
      .join('')
  }</div>`
}

function renderDivider(values: Record<string, unknown>): string {
  const label = asString(values, 'label')
  const margin = asNumber(values, 'margin', 16)
  return `<div class="lc-divider" style="margin:${margin}px 0">${
    label ? `<span class="lc-divider-label"${el('divider.label')}>${esc(label)}</span>` : ''
  }</div>`
}

function renderBarChart(values: Record<string, unknown>, fieldMap?: Record<string, string>): string {
  const parsed = asList(values, 'items').map((row) => {
    if (row && typeof row === 'object') {
      const record = row as Record<string, unknown>
      const mappedValue = fieldMap?.value ? record[fieldMap.value] : undefined
      const raw = mappedValue ?? record.value ?? record.count ?? record.amount ?? record.total
      const value = Number(raw)
      return {
        label: mappedField(row, 'label', fieldMap, ['title', 'label', 'name', 'key']) || '-',
        value: Number.isFinite(value) ? value : 0,
      }
    }
    return { label: String(row ?? '-'), value: 0 }
  })
  const max = Math.max(1, ...parsed.map((item) => item.value))
  const title = asString(values, 'title')
  const color = asString(values, 'color', '#b8956a')
  const body = parsed.length
    ? `<div class="lc-bars-body">${
      parsed
        .map((item, index) => {
          const percent = Math.round((item.value / max) * 100)
          return `<div class="lc-bar-row"${el('bars.row')} data-lc-row="${index}">`
            + `<span class="lc-bar-label">${esc(item.label)}</span>`
            + `<span class="lc-bar-track"><span class="lc-bar-fill" style="width:${percent}%;background:${esc(color)}"></span></span>`
            + `<span class="lc-bar-value">${esc(item.value)}</span>`
            + '</div>'
        })
        .join('')
    }</div>`
    : '<div class="lc-empty">暂无数据</div>'
  return `<div class="lc-bars">${title ? `<div class="lc-block-title"${el('bars.title')}>${esc(title)}</div>` : ''}${body}</div>`
}

function renderProgress(values: Record<string, unknown>): string {
  const raw = asNumber(values, 'percent', 0)
  const normalized = raw > 0 && raw <= 1 ? raw * 100 : raw
  const percent = Math.max(0, Math.min(100, Math.round(normalized)))
  const label = asString(values, 'label', '进度')
  const stage = asString(values, 'stage')
  const head = label || stage
    ? `<div class="lc-progress-head"><span class="lc-progress-label"${el('progress.label')}>${esc(label)}</span>${
      stage ? `<span class="lc-progress-stage">${esc(stage)}</span>` : ''
    }</div>`
    : ''
  return `<div class="lc-progress">${head}`
    + `<div class="lc-progress-track"><span class="lc-progress-fill" style="width:${percent}%;background:${esc(asString(values, 'color', '#b8956a'))}"></span></div>`
    + (asBoolean(values, 'showValue', true) ? `<span class="lc-progress-value"${el('progress.value')}>${percent}%</span>` : '')
    + '</div>'
}

function renderTimeline(values: Record<string, unknown>, fieldMap?: Record<string, string>): string {
  const rows = asList(values, 'items').map((item) => {
    if (item && typeof item === 'object') {
      return {
        time: mappedField(item, 'time', fieldMap, ['time', 'date', 'at', 'timestamp']),
        title: mappedField(item, 'title', fieldMap, ['title', 'name', 'label', 'event']),
        desc: mappedField(item, 'desc', fieldMap, ['desc', 'description', 'content', 'summary']),
      }
    }
    return { time: '', title: String(item ?? ''), desc: '' }
  })
  const title = asString(values, 'title')
  const color = asString(values, 'color', '#b8956a')
  const body = rows.length
    ? `<ul class="lc-timeline-body">${
      rows
        .map(
          (row, index) =>
            `<li class="lc-timeline-row"${el('timeline.row')} data-lc-row="${index}">`
            + `<span class="lc-timeline-dot" style="border-color:${esc(color)}"></span>`
            + '<div class="lc-timeline-text">'
            + `<div class="lc-timeline-head"><strong>${esc(row.title || '-')}</strong>${
              row.time ? `<em>${esc(row.time)}</em>` : ''
            }</div>`
            + (row.desc ? `<p>${esc(row.desc)}</p>` : '')
            + '</div></li>',
        )
        .join('')
    }</ul>`
    : '<div class="lc-empty">暂无数据</div>'
  return `<div class="lc-timeline">${title ? `<div class="lc-block-title"${el('timeline.title')}>${esc(title)}</div>` : ''}${body}</div>`
}

/** 协议 → 模块内部的 HTML（不含外层的宽度/底色容器） */
function renderBlockBody(
  protocol: LowCodeProtocol,
  values: Record<string, unknown>,
  fieldMap?: Record<string, string>,
): string {
  const template = protocol.render.template
  if (protocol.render.engine === 'html') {
    // 与画布共用同一个模板渲染器：插值规则与 DOMPurify 白名单完全一致。
    // 字段映射先落到数据上（`type_name` → `title`），模板里的 `{{this.title}}` 才有值。
    const aliased = applyFieldAliases(values, fieldMap)
    return `<div class="lc-custom">${renderTemplate(template, { props: aliased })}</div>`
  }
  switch (template) {
    case 'heading':
      return renderHeading(values)
    case 'text':
      return renderText(values)
    case 'metric':
      return renderMetric(values)
    case 'list':
      return renderList(values, fieldMap)
    case 'table':
      return renderTable(values)
    case 'image':
      return renderImage(values)
    case 'button':
      return renderButton(values)
    case 'card':
      return renderCard(values)
    case 'tag':
      return renderTag(values, fieldMap)
    case 'divider':
      return renderDivider(values)
    case 'bar-chart':
      return renderBarChart(values, fieldMap)
    case 'progress':
      return renderProgress(values)
    case 'timeline':
      return renderTimeline(values, fieldMap)
    default:
      return `<div class="lc-empty">未识别的模块模板：${esc(template)}</div>`
  }
}

/** 模块外层容器：宽度 / 对齐 / 间距 / 内边距 / 圆角 / 底色 / 描边 */
function renderBlockContainer(block: LowCodeBlockInstance, inner: string, gap: number): string {
  const style = block.style
  const half = `calc(50% - ${gap}px / 2)`
  const third = `calc(33.333% - ${gap}px * 2 / 3)`
  const width = style.width === 'half' ? half : style.width === 'third' ? third : '100%'
  const css = [
    `width:${width}`,
    `margin-top:${style.marginTop}px`,
    `padding:${style.padding}px`,
    `background:${style.background || 'transparent'}`,
    `border-radius:${style.radius}px`,
    `border:1px solid ${style.border ? 'rgba(158, 142, 122, 0.2)' : 'transparent'}`,
  ].join(';')
  /**
   * `data-lc-block` 是运行时定位模块的锚点，`data-lc-body` 是动态数据重绘的范围。
   * 静态模块也带上：事件要靠它反查「这个元素属于哪个模块」。
   */
  return `<section class="lc-block is-align-${style.align}" data-lc-block="${block.id}" style="${css}">`
    + `<div data-lc-body>${inner}</div>`
    + '</section>'
}

/* ------------------------------------------------------- 页面组装 */

/**
 * 动态模块的首屏值：**绑定的属性一律留空，只保留字面量**。
 *
 * 为什么不烘配置阶段的快照：`dynamic` 的含义是「产物自己去请求接口」，
 * 而 `values` 里那份数据是编辑器在配置阶段算出来的（上一次的接口结果）。
 * 把它烘进产物，接口还没回来页面上就已经有内容了 —— 用户看到的是
 * 「没请求到数据，怎么已经有数据了」，而且这份旧数据与本次请求结果不一致时
 * 还会先闪一下旧值再换成新值。
 *
 * 这里给一个空骨架，等 `RUNTIME_SCRIPT` 请求完成后一次性填上。
 * 用空串而不是 `undefined`：`asString()` 这类取值助手对 `undefined` 会回落到
 * 「标题」「按钮」这类设计期占位文案，那等于「没数据也显示内容」；
 * 空串的含义才是「这里现在是空的」。
 */
function pendingBoundValues(block: LowCodeBlockInstance): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(block.props ?? {})) {
    const entry = block.props[key]
    if (entry && entry.kind === 'binding') {
      out[key] = ''
      continue
    }
    out[key] = entry && entry.kind === 'literal' ? entry.value : undefined
  }
  return out
}

/**
 * 整份页面 → 自包含 HTML。
 *
 * 隐藏（`visible: false`）的模块不输出：画布上它是半透明的「留个位置」，
 * 但成品页面不该出现。
 *
 * ── 静态 / 动态 ────────────────────────────────────────────────────────
 * 每个模块可以单独选 `dataMode`：
 *  - `static`（默认）：属性值在配置阶段已经算好（`values`），直接烘成 DOM。
 *    产物里没有这段模块的脚本，双击打开就是最终样子。
 *  - `dynamic`：**不烘数据**，绑定的属性留空（字面量照旧），
 *    `RUNTIME_SCRIPT` 在浏览器里请求接口拿到结果后才填进去。
 *    也就是说「接口回来之前，这块是空的」——这正是动态模式该有的样子。
 *
 * 只要页面里有动态模块或有启用中的事件，就注入运行时脚本 ——
 * 纯静态页面完全不带 `<script>`，保持「双击就能看、没有任何执行风险」。
 */
export function buildPreviewHtml(input: LowCodePreviewInput): string {
  const { page, protocols, values } = input
  const protocolMap = new Map<string, LowCodeProtocol>()
  for (const protocol of protocols) protocolMap.set(protocol.id, protocol)

  const dynamic = hasDynamicBlocks(page)
  const events = hasEvents(page)
  /**
   * 声明了「接口数据全局变量」的模块也必须带运行时：变量本身就是那份接口数据，
   * 产物里不请求就永远是 undefined。少了这个判断会出现「预览/产物里事件代码
   * 读 articles 是空数组，但画布上一切正常」——最难查的一类问题。
   */
  const httpVars = hasHttpVars(page)
  /**
   * 页面配了初始化代码也必须带运行时：它就是「页面打开时最先跑的那段 JS」，
   * 哪怕整页没有一个动态模块 / 事件，用户写它也是有意义的（埋点、还原状态、
   * 往 window 上挂工具函数）。漏掉这一句的表现是「编辑器里跑得好好的，
   * 产物打开却什么都没发生」，而且完全没有报错可看。
   *
   * 初始化动作引用了接口，同样必须带运行时 —— 见 `hasHttpInitActions` 的说明。
   * 这是「接口 → 注入基座 → 模块读基座」那条主链路的产物形态，漏了它就是
   * 「产物里模块全空、编辑器画布上却好好的」。纯常量注入不算在内。
   */
  const initCode = hasInitCode(page)
  /**
   * 任一模块配了初始化代码，也必须带运行时 —— 否则产物里这段代码根本不会被执行
   * （静态模块的代码也不会在 HTML 里落下任何痕迹），表现就是「编辑器里有效，产物里无效」。
   */
  const blockInitCodeInUse = hasAnyBlockInitCode(page)
  const needRuntime =
    dynamic || events || httpVars || initCode || blockInitCodeInUse || hasHttpInitActions(page)

  const gap = Number(page.style.gap ?? 16)
  const blocks = (page.blocks ?? [])
    .filter((block) => block.visible !== false)
    .map((block) => {
      const protocol = protocolMap.get(block.protocolId)
      if (!protocol) {
        return renderBlockContainer(
          block,
          `<div class="lc-block-missing">模块协议不存在：${esc(block.protocolId)}</div>`,
          gap,
        )
      }
      /**
       * 动态模块的首屏只用「空骨架」：绑定值留空，等运行时请求回来再填。
       * 静态模块仍然用配置阶段算好的 `values` 烘进 DOM。
       */
      const blockValues = blockDataMode(block) === 'dynamic'
        ? pendingBoundValues(block)
        : (values[block.id] ?? {})
      return renderBlockContainer(block, renderBlockBody(protocol, blockValues, block.fieldMap), gap)
    })
    .join('\n')

  const pageStyle = [
    `background:${page.style.background || '#faf9f6'}`,
    `padding:${page.style.padding ?? 32}px`,
    `--lc-gap:${gap}px`,
  ].join(';')
  const innerStyle = page.style.maxWidth ? `max-width:${page.style.maxWidth}px` : ''

  /**
   * 需要把「烘焙值」下发给运行时的静态模块。
   *
   * 为什么需要这份底稿：静态模块在产物里没有实时数据（它选的就是静态），
   * 一旦有代码改了某个值触发重绘，实时求值路径会把**绑定**属性算成 undefined，
   * 整块内容刷成空白。带上底稿，重绘才能「只改该改的、其余保持原样」。
   *
   * 两个条件同时满足才带，避免产物无谓变大：
   *  1. 页面上存在会改数据的逻辑（页面代码 / 任一模块代码 / 任一条事件）——
   *     没有这些逻辑，永远不会有「重绘」这件事；
   *  2. 这个模块有**绑定**属性 —— 字面量属性在运行时算得出来，不需要底稿。
   */
  const anyDataLogic = Boolean(initCode) || blockInitCodeInUse || events
  const staticBaked: Record<string, Record<string, unknown>> = {}
  if (anyDataLogic) {
    for (const block of page.blocks ?? []) {
      if (block.visible === false) continue
      if (blockDataMode(block) === 'dynamic') continue
      const hasBinding = Object.values(block.props ?? {}).some(
        (entry) => entry && entry.kind === 'binding',
      )
      if (!hasBinding) continue
      const baked = values[block.id]
      if (baked && Object.keys(baked).length) staticBaked[block.id] = baked
    }
  }

  const runtimeTag = needRuntime
    ? [
      `<div id="lc-toast" class="lc-toast"></div>`,
      /**
       * `</script>` 必须转义，否则用户代码里出现这个串会把外层 script 提前截断，
       * 整页白屏。
       */
      `<script>window.__LC_PAGE__ = ${JSON.stringify(buildRuntimePayload(page, protocols, staticBaked))
        .replace(/</g, '\\u003c')};</script>`,
      `<script>${RUNTIME_SCRIPT}</script>`,
    ].join('\n')
    : ''

  /**
   * 页面级 script 外链 → `<head>` 里的 `<script src>`。
   *
   * 放在 `<head>`（不是 `</body>` 前）是有意的：这些库必须比产物里的运行时脚本
   * 先执行 —— 页面初始化代码、模块代码、事件代码都在运行时脚本里跑，
   * 而它们第一行往往就是 `$('.x')`。放在 body 末尾运气好也能过（浏览器按文档顺序），
   * 但只要有一条用 `defer` / `async` 就全乱了，所以干脆钉在 head 里。
   *
   * 不用 `defer`：`defer` 会改变「谁先执行」的语义，用户配的顺序就是唯一的真相。
   */
  const externalTags = activeExternalScripts(page)
    .map((item) => {
      const src = esc(item.src.trim())
      const typeAttr = item.type === 'module' ? ' type="module"' : ''
      return `<script src="${src}"${typeAttr}></script>`
    })
    .join('\n')

  /**
   * 页面级 CSS 外链 → `<head>` 里的 `<link rel="stylesheet">`。
   *
   * 放在内置 `<style>` **之后**：CSS 是层叠的，外链必须能覆盖内置样式
   * （用户配 Bootstrap 本来就是为了改掉默认观感），多条之间也是后面的胜出。
   * 这与编辑器画布里的顺序一致，所以「画布上看到的」和「产物里的」不会打架。
   *
   * 这里输出的是**原始** `<link>`，不像画布那样加作用域前缀 ——
   * 产物里没有别的界面需要保护，多加一层前缀只会改变特异度、让结果偏离预期。
   */
  const externalStyleTags = activeExternalStyles(page)
    .map((item) => `<link rel="stylesheet" href="${esc(item.href.trim())}">`)
    .join('\n')

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="8-forge-ai AI低代码">
<meta http-equiv="cache-control" content="no-store">
<title>${esc(page.name || '页面预览')}</title>
<style>${PREVIEW_TOKENS}${BLOCK_CSS}${needRuntime ? RUNTIME_CSS : ''}</style>
${externalStyleTags}
${externalTags}
</head>
<body>
<main class="lc-page" style="${pageStyle}">
<div class="lc-page-inner"${innerStyle ? ` style="${innerStyle}"` : ''}>
${blocks}
</div>
</main>
${runtimeTag}
</body>
</html>`
}

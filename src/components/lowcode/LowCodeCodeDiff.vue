<script setup lang="ts">
/**
 * 「AI 助手」里的「本次改动」：把「发请求时编辑器里的代码」与「AI 给出的代码」按行对比。
 *
 * 读法参照 agent 里 DiffView 的文件 diff（hunk 头 `@@ -a,b +c,d @@` + 红绿整行底色
 * + 左缘「AI 改」小标 + 右上角 `+n · -n` 统计），砍掉了三样：
 *  - 右键「在 VS Code / Cursor 里打开第 N 行」：这里的代码是低代码里的一段 JS / 协议 JSON，
 *    不属于工作区文件，没有可打开的真实路径；
 *  - ⌘F 搜索框：侧栏只有 240~330px，搜索框一放进去，标题就被挤没了；
 *  - 复制 patch：整段代码本来就在下面的「查看代码」里，能直接选。
 *
 * `mode` 两档：
 *  - `full`（默认）：hunk 分段 + 不折叠长段，用在气泡里那块「本次改动」——
 *    用户点完一句话就要知道「改的是第几行」，行号必须能和左边 Monaco 对上；
 *  - `compact`：未改动的行只留首尾几行、中间折成一行「省略 N 行」，
 *    留给更窄的位置（例如某些入口把两块并排时）。
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  buildCodeDiffRows,
  buildHunkCodeDiffRows,
  countCodeDiff,
  type CodeDiffRow,
} from '@/utils/lowcode-code-diff'

const props = withDefaults(
  defineProps<{
    /** 改之前（发请求那一刻编辑器里的代码） */
    before: string
    /** 改之后（AI 给出的代码） */
    after: string
    /** full：hunk 分段；compact：长段折叠成 gap */
    mode?: 'full' | 'compact'
    /** 改动周围保留几行上下文 */
    context?: number
    /** 面板最高高度（px），超出内部滚动 —— 不能把下面的应用按钮顶出视野 */
    maxHeight?: number
    /**
     * 是否处于「全屏查看」。
     *
     * 状态交给父级（LowCodeCodeAssistPane）托管而不是自己 `ref`：这里的浮层是
     * `position: fixed` 盖住整屏，而父组件的 Esc 监听是在「放大编辑」那一刻就挂上的
     * **捕获**监听 —— 本组件自己挂的 Esc 永远排在它后面，会被抢先折叠整层浮层。
     * 所以只能由父级在它自己的 Esc 处理里先问一句「现在有没有全屏 diff」。
     */
    fullscreen?: boolean
  }>(),
  { mode: 'full', context: 3, maxHeight: 220, fullscreen: false },
)

const emit = defineEmits<{
  'update:fullscreen': [value: boolean]
}>()

const { t } = useI18n()

const stats = computed(() => countCodeDiff(props.before, props.after))

const rows = computed<CodeDiffRow[]>(() => {
  if (!stats.value.changed) return []
  return props.mode === 'compact'
    ? buildCodeDiffRows(props.before, props.after, Math.min(props.context, 2))
    : buildHunkCodeDiffRows(props.before, props.after, props.context)
})
</script>

<template>
  <!--
    `is-fullscreen` 时整块变成视口级的浮层（Teleport 到 body，避开父级 overflow / 层叠上下文）：
    diff 一次几十上百行，240~330px 的侧栏里只能看到两三行改动，
    用户想「整段对一遍」时全靠滚。这一档交给全屏。
  -->
  <Teleport to="body" :disabled="!fullscreen">
    <div v-if="fullscreen" class="lc-diff-mask" @click="emit('update:fullscreen', false)" />
    <div class="lc-diff" :class="{ 'is-fullscreen': fullscreen }" role="dialog" :aria-modal="fullscreen">
      <div class="lc-diff-head">
        <span class="lc-diff-title">{{ t('lowcode.aiDiffTitle') }}</span>
        <span class="lc-diff-stats">
          <span v-if="stats.added" class="is-add">+{{ stats.added }}</span>
          <span v-if="stats.added && stats.removed" class="lc-diff-sep">·</span>
          <span v-if="stats.removed" class="is-remove">-{{ stats.removed }}</span>
        </span>
        <!--
          全屏按钮：只在外面（气泡里）出现时给「放大」；全屏之后由同位置的按钮收回。
          图标用的是「四角张开 / 四角收拢」，与编辑器那个「放大编辑」同一个心智。
        -->
        <button
          type="button"
          class="lc-diff-expand"
          :title="fullscreen ? t('lowcode.aiDiffExitFullTip') : t('lowcode.aiDiffFullTip')"
          :aria-label="fullscreen ? t('lowcode.aiDiffExitFull') : t('lowcode.aiDiffFull')"
          @mousedown.prevent
          @click="emit('update:fullscreen', !fullscreen)"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <template v-if="fullscreen">
              <path d="M9 4v5H4" />
              <path d="M15 20v-5h5" />
              <path d="M14 9l5-5" />
              <path d="M10 15l-5 5" />
            </template>
            <template v-else>
              <path d="M4 9V4h5" />
              <path d="M20 15v5h-5" />
              <path d="M4 4l6 6" />
              <path d="M20 20l-6-6" />
            </template>
          </svg>
        </button>
      </div>

      <p v-if="!stats.changed" class="lc-diff-empty">{{ t('lowcode.aiDiffSame') }}</p>

      <div
        v-else
        class="lc-diff-body"
        :style="fullscreen || maxHeight <= 0 ? undefined : { maxHeight: `${maxHeight}px` }"
      >
        <table class="lc-diff-table">
          <tbody>
            <tr v-for="row in rows" :key="row.key" :class="`is-${row.kind}`">
              <template v-if="row.kind === 'gap'">
                <td class="lc-diff-gap" colspan="5">{{ t('lowcode.aiDiffSkipped', { count: row.skipped ?? 0 }) }}</td>
              </template>
              <template v-else-if="row.kind === 'hunk'">
                <td class="lc-diff-hunk" colspan="5">{{ row.text }}</td>
              </template>
              <template v-else>
                <td class="lc-diff-badge-cell">
                  <span v-if="row.marked" class="lc-diff-badge">{{ t('lowcode.aiDiffBadge') }}</span>
                </td>
                <td class="lc-diff-no">{{ row.oldNo ?? '' }}</td>
                <td class="lc-diff-no">{{ row.newNo ?? '' }}</td>
                <td class="lc-diff-sign">{{ row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ' ' }}</td>
                <td class="lc-diff-text">{{ row.text || ' ' }}</td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.lc-diff {
  margin-top: 5px;
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
  background: var(--surface);
}

.lc-diff-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  padding: 3px 6px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-raised);
}

/*
 * 全屏按钮紧跟在 +n · -n 统计后面：它是这一块里唯一的动作，
 * 放右边会与统计数字抢位置；统计靠右、按钮再靠右，视觉上还算一条线。
 */
.lc-diff-expand {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  box-shadow: none;
  color: var(--text-faint);
  cursor: pointer;
}

.lc-diff-expand svg {
  width: 11px;
  height: 11px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.lc-diff-expand:hover {
  border-color: var(--primary-ring);
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

/* 全屏遮罩：与「放大编辑」同一档灰，压在浮层之下 */
.lc-diff-mask {
  position: fixed;
  inset: 0;
  z-index: 3200;
  background: rgba(30, 26, 22, 0.42);
}

/*
 * 全屏态：视口 90% 的一块白板。
 *
 * 层级比「放大编辑」浮层（3001）更高一档 —— 它是叠在那个浮层之上的第二层详情，
 * 用户点全屏时编辑器还在下面开着。
 */
.lc-diff.is-fullscreen {
  position: fixed;
  top: 5vh;
  left: 6vw;
  width: 88vw;
  height: 90vh;
  z-index: 3201;
  display: flex;
  flex-direction: column;
  margin: 0;
  border-radius: 12px;
  box-shadow: 0 28px 70px rgba(30, 26, 22, 0.32);
}

/* 全屏时表头跟着放大一档：不再是侧栏里那种 10px 的微缩字号 */
.lc-diff.is-fullscreen .lc-diff-head {
  padding: 6px 10px;
}

.lc-diff.is-fullscreen .lc-diff-title {
  font-size: var(--text-sm);
}

.lc-diff.is-fullscreen .lc-diff-stats {
  font-size: var(--text-xs);
}

.lc-diff.is-fullscreen .lc-diff-expand {
  width: 22px;
  height: 22px;
}

/* 全屏时表体吃掉剩下的高度、自己滚：表头固定不动，滚到底也能看到 +n · -n */
.lc-diff.is-fullscreen .lc-diff-body {
  flex: 1;
  min-height: 0;
  max-height: none;
}

.lc-diff.is-fullscreen .lc-diff-table {
  font-size: 11.5px;
  line-height: 1.6;
}

.lc-diff-title {
  font-size: 10px;
  font-weight: 700;
  color: var(--text-muted);
}

.lc-diff-stats {
  font-family: var(--font-mono, monospace);
  font-size: 9.5px;
  font-variant-numeric: tabular-nums;
}

.lc-diff-stats .is-add {
  color: #15803d;
}

.lc-diff-stats .is-remove {
  color: #b91c1c;
}

.lc-diff-sep {
  margin: 0 2px;
  color: var(--text-faint);
}

.lc-diff-empty {
  margin: 0;
  padding: 5px 7px;
  font-size: 10px;
  color: var(--text-faint);
}

/* 限高 + 可滚：一次给几百行会把下面的「查看代码 / 应用到编辑器」推出去 */
.lc-diff-body {
  overflow: auto;
}

.lc-diff-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  line-height: 1.5;
  table-layout: auto;
}

/* 左缘「AI 改」标：与 agent 的 DiffView 同一个心智（哪一段是 AI 动过的） */
.lc-diff-badge-cell {
  width: 0;
  padding: 0 0 0 2px;
  white-space: nowrap;
  user-select: none;
}

.lc-diff-badge {
  display: inline-block;
  padding: 0 3px;
  border-radius: 3px;
  background: rgba(184, 149, 106, 0.18);
  font-family: var(--font-sans, inherit);
  font-size: 8.5px;
  font-weight: 700;
  color: #8b6914;
}

.lc-diff-no {
  width: 2rem;
  padding: 0 3px;
  text-align: right;
  vertical-align: top;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  user-select: none;
}

.lc-diff-sign {
  width: 0.8rem;
  padding: 0;
  vertical-align: top;
  color: var(--text-faint);
  user-select: none;
}

.lc-diff-text {
  padding: 0 5px 0 0;
  vertical-align: top;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-secondary);
}

/* 整行底色（对齐 agent 文件 diff 的红绿），而不是只给文字上色 */
.lc-diff tr.is-add {
  background: rgba(34, 197, 94, 0.12);
}

.lc-diff tr.is-add .lc-diff-text,
.lc-diff tr.is-add .lc-diff-sign {
  color: #166534;
}

.lc-diff tr.is-remove {
  background: rgba(239, 68, 68, 0.1);
}

.lc-diff tr.is-remove .lc-diff-text,
.lc-diff tr.is-remove .lc-diff-sign {
  color: #991b1b;
}

/* hunk 头：`@@ -23,9 +23,9 @@`，与 agent 一致，方便把行号对到 Monaco */
.lc-diff-hunk {
  padding: 1px 6px;
  background: rgba(59, 130, 246, 0.08);
  font-size: 9.5px;
  color: #1d4ed8;
  user-select: none;
}

.lc-diff-gap {
  padding: 1px 6px;
  border-top: 1px dashed var(--border);
  border-bottom: 1px dashed var(--border);
  background: var(--bg-base);
  font-size: 9.5px;
  color: var(--text-faint);
  text-align: center;
}
</style>

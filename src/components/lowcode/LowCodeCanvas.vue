<script setup lang="ts">
/**
 * 中间：画布。
 *
 * 一块纵向流式容器 —— 与 Figma 那类自由定位不同，低代码页面要的是
 * 「模块从上到下排」，所以只做**插入位置排序**，不做像素级拖动。
 * 好处是生成的 JSON 简单（blocks 数组顺序即渲染顺序）、
 * 也让 AI 生成的模块天然可嵌入（不存在绝对坐标对不上）。
 *
 * 支持的操作：
 *  - 从左侧拖入（`drop` 到某个模块上方/下方，或拖到空白处追加到末尾）；
 *  - 点击选中 → 右侧属性面板跟着切；
 *  - 模块内上下移动 / 删除 / 显隐切换；
 *  - 半栏 / 三分之一栏宽度（同一行自动并排，靠 `flex-wrap` 实现）。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  LowCodeBlockInstance,
  LowCodePage,
  LowCodeProtocol,
} from '@shared/lowcode/types'
import { blockDataMode } from '@shared/lowcode/utils'
import LowCodeBlockView from './LowCodeBlockView.vue'

const props = defineProps<{
  page: LowCodePage
  protocols: LowCodeProtocol[]
  selectedBlockId: string | null
  /** 已解析的属性值：blockId → props */
  resolvedFor: (block: LowCodeBlockInstance) => Record<string, unknown>
  /**
   * 模块绑定的数据源失败时返回错误文案。
   *
   * 没有它的话，接口 500 与「真的没数据」在画布上都只显示「暂无数据」，
   * 用户会反复去改绑定路径 —— 而真正的原因（缺 token、地址写错）被吞掉了。
   */
  sourceErrorFor?: (block: LowCodeBlockInstance) => string | undefined
  /**
   * 数据源解析成功但有附注（典型：基座取值路径没命中）。
   *
   * 与 `sourceErrorFor` 分开：这类情况 `ok === true`，不是请求失败，
   * 但结果同样是空白。不给提示的话，用户会在「模块绑定写错了」这个错误方向上排查。
   */
  sourceNoticeFor?: (block: LowCodeBlockInstance) => string | undefined
  /**
   * 「点选元素」模式：右侧事件面板点了「在画布上选元素」后为 true。
   *
   * 此时画布不再响应模块选中，而是把鼠标下的 `data-lc-el` 上报出去 ——
   * 用户不用去翻元素目录，直接点屏幕上想挂事件的那块文字 / 那一行。
   */
  pickMode?: boolean
}>()

const emit = defineEmits<{
  select: [blockId: string | null]
  /** 把某个协议插入到指定下标（null = 追加到末尾） */
  insert: [protocolId: string, index: number | null]
  move: [blockId: string, direction: -1 | 1]
  remove: [blockId: string]
  toggleVisible: [blockId: string]
  /** 空画布上点「一键生成示例页」：由 Panel 造一组示例模块 + 数据源 */
  sample: []
  /** 点选模式下选中了某个模块内的元素 */
  pickElement: [blockId: string, elementKey: string]
}>()

const { t } = useI18n({ useScope: 'global' })

/** 拖拽悬停时的插入提示线位置（index 表示插到第几个之前） */
const dropIndex = ref<number | null>(null)

/** 点选模式下鼠标悬停的元素 key（用于高亮） */
const hoverElementKey = ref<string | null>(null)

const protocolMap = computed(() => {
  const map = new Map<string, LowCodeProtocol>()
  for (const protocol of props.protocols) map.set(protocol.id, protocol)
  return map
})

function protocolOf(block: LowCodeBlockInstance): LowCodeProtocol | undefined {
  return protocolMap.value.get(block.protocolId)
}

/**
 * 点选模式：从事件目标往上找最近的 `data-lc-el`。
 *
 * 取最近的（而不是最外层）是因为 `<strong data-lc-el="list.row.title">` 嵌在
 * `<li data-lc-el="list.row">` 里，用户点文字时想要的是更精确的那个。
 */
function onPickOver(event: MouseEvent) {
  if (!props.pickMode) return
  const target = event.target as HTMLElement | null
  const el = target?.closest?.('[data-lc-el]') as HTMLElement | null
  hoverElementKey.value = el?.getAttribute('data-lc-el') ?? null
}

function onPickClick(event: MouseEvent, block: LowCodeBlockInstance) {
  if (!props.pickMode) return
  event.stopPropagation()
  event.preventDefault()
  const target = event.target as HTMLElement | null
  const el = target?.closest?.('[data-lc-el]') as HTMLElement | null
  const key = el?.getAttribute('data-lc-el')
  if (!key) return
  emit('pickElement', block.id, key)
}

function onDragOver(event: DragEvent, index: number) {
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  // dragover 触发频率很高；避免无意义的响应式更新，也让提示状态稳定。
  if (dropIndex.value !== index) dropIndex.value = index
}

function onDragLeave(event: DragEvent) {
  // 只有真正离开画布容器时才清掉提示线：模块之间来回移动会连续触发 leave，
  // 直接清会让提示线疯狂闪烁。
  const related = event.relatedTarget as Node | null
  if (related && (event.currentTarget as HTMLElement).contains(related)) return
  dropIndex.value = null
}

function onDrop(event: DragEvent, index: number | null) {
  event.preventDefault()
  // drop 会从末尾放置区 / 模块冒泡到画布根节点。一次原生 drop 只能插入一次，
  // 否则同一处松手会同时命中子节点和画布，出现重复模块。
  event.stopPropagation()
  const protocolId =
    event.dataTransfer?.getData('text/x-lowcode-protocol') ||
    event.dataTransfer?.getData('text/plain') ||
    ''
  dropIndex.value = null
  if (!protocolId) return
  if (!protocolMap.value.has(protocolId)) return
  emit('insert', protocolId, index)
}

function onCanvasClick(event: MouseEvent) {
  // 点空白处取消选中；点模块本身由模块自己的 click 处理（并 stop 掉冒泡）
  if (event.target === event.currentTarget) emit('select', null)
}

const visibleBlocks = computed(() => props.page.blocks)
</script>

<template>
  <div class="lc-canvas-scroll">
    <div
      class="lc-canvas"
      :style="{
        background: page.style.background,
        padding: `${page.style.padding}px`,
        gap: `${page.style.gap}px`,
        '--lc-gap': `${page.style.gap}px`,
      }"
      @click="onCanvasClick"
      @dragover="onDragOver($event, page.blocks.length)"
      @dragleave="onDragLeave"
      @drop="onDrop($event, null)"
    >
      <div
        class="lc-canvas-inner"
        :style="{ maxWidth: page.style.maxWidth ? `${page.style.maxWidth}px` : 'none' }"
      >
        <!-- 空画布提示：同时也是拖放目标 -->
        <div v-if="!visibleBlocks.length" class="lc-canvas-empty">
          <span class="lc-canvas-empty-icon" aria-hidden="true">⤵</span>
          <strong>{{ t('lowcode.emptyCanvas') }}</strong>
          <p>{{ t('lowcode.emptyCanvasHint') }}</p>
          <button type="button" class="lc-canvas-sample-btn" @click.stop="emit('sample')">
            {{ t('lowcode.createSample') }}
          </button>
        </div>

        <template v-for="(block, index) in visibleBlocks" :key="block.id">
          <div
            class="lc-block"
            :class="{
              'is-selected': block.id === selectedBlockId,
              'is-hidden': !block.visible,
              'is-drop-target': dropIndex === index,
              'is-picking': pickMode,
              [`is-align-${block.style.align}`]: true,
            }"
            :style="{
              width: block.style.width === 'full' ? '100%' : block.style.width === 'half' ? 'calc(50% - var(--lc-gap, 16px) / 2)' : 'calc(33.333% - var(--lc-gap, 16px) * 2 / 3)',
              marginTop: `${block.style.marginTop}px`,
              padding: `${block.style.padding}px`,
              background: block.style.background,
              borderRadius: `${block.style.radius}px`,
              border: block.style.border ? '1px solid var(--border)' : '1px solid transparent',
            }"
            @click.stop="pickMode ? onPickClick($event, block) : emit('select', block.id)"
            @mousemove="onPickOver"
            @mouseleave="hoverElementKey = null"
            @dragover.stop="onDragOver($event, index)"
            @dragleave="onDragLeave"
            @drop.stop="onDrop($event, index)"
          >
            <div v-if="block.id === selectedBlockId" class="lc-block-badge" aria-hidden="true">
              {{ protocolOf(block)?.name || block.protocolId }}
              <!--
                自定义模块：与内置模块在画布上长得一样，但「能不能删、能不能改源码」
                完全不同 —— 不标出来，用户想改节点时会在内置模块身上找不到入口。
              -->
              <span v-if="protocolOf(block) && !protocolOf(block)?.builtin" class="lc-block-badge-tag">
                自定义
              </span>
              <!-- 动态数据：画布上标出来，避免「明明是动态却以为烘干进产物了」 -->
              <span v-if="blockDataMode(block) === 'dynamic'" class="lc-block-badge-dyn">动态</span>
            </div>

            <!-- 点选模式：把鼠标下的元素圈出来，点了就能挂事件 -->
            <div v-if="pickMode && hoverElementKey" class="lc-pick-hint" aria-hidden="true">
              选中元素：{{ hoverElementKey }}
            </div>

            <LowCodeBlockView
              v-if="protocolOf(block)"
              :protocol="protocolOf(block)!"
              :values="resolvedFor(block)"
              :field-map="block.fieldMap"
            />
            <div v-else class="lc-block-missing">
              模块协议不存在：{{ block.protocolId }}
            </div>

            <!-- 数据源失败：画布上直接说明原因，别让「暂无数据」掩盖真实错误 -->
            <div v-if="sourceErrorFor?.(block)" class="lc-block-error">
              <span aria-hidden="true">!</span>
              <span>{{ sourceErrorFor(block) }}</span>
            </div>

            <!--
              数据源「成功但有话要说」——最典型的是基座路径没命中。
              它不是失败（ok:true），但画布上会是一片空白，与「真没数据」一模一样；
              用较弱的样式单独一行提示，才不会掩盖真正的模块内容。
            -->
            <div v-else-if="sourceNoticeFor?.(block)" class="lc-block-notice">
              <span aria-hidden="true">i</span>
              <span>{{ sourceNoticeFor(block) }}</span>
            </div>

            <!-- 悬浮工具条 -->
            <div class="lc-block-tools" @click.stop>
              <button
                type="button"
                :title="t('lowcode.moveUp')"
                :disabled="index === 0"
                @click="emit('move', block.id, -1)"
              >↑</button>
              <button
                type="button"
                :title="t('lowcode.moveDown')"
                :disabled="index === visibleBlocks.length - 1"
                @click="emit('move', block.id, 1)"
              >↓</button>
              <button
                type="button"
                :title="block.visible ? t('lowcode.hide') : t('lowcode.show')"
                @click="emit('toggleVisible', block.id)"
              >{{ block.visible ? '◉' : '◌' }}</button>
              <button
                type="button"
                class="is-danger"
                :title="t('common.delete')"
                @click="emit('remove', block.id)"
              >×</button>
            </div>
          </div>
        </template>

        <!-- 末尾放一个可拖放区域，方便拖到最底部 -->
        <div
          class="lc-canvas-tail"
          :class="{ 'is-drop-target': dropIndex === visibleBlocks.length }"
          @dragover="onDragOver($event, visibleBlocks.length)"
          @dragleave="onDragLeave"
          @drop="onDrop($event, null)"
        >
          <span>{{ t('lowcode.dropHere') }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lc-canvas-scroll {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  background: var(--bg-subtle, #f2f0ea);
}

.lc-canvas {
  --lc-gap: 16px;
  display: flex;
  flex-direction: column;
  min-height: 100%;
  box-sizing: border-box;
}

.lc-canvas-inner {
  width: 100%;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-content: flex-start;
  gap: var(--lc-gap);
}

.lc-canvas-empty {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  min-height: 16rem;
  padding: 2rem;
  border: 1.5px dashed var(--border-strong);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.5);
  color: var(--text-faint);
  text-align: center;
}

.lc-canvas-empty-icon {
  font-size: 1.6rem;
  color: var(--primary);
  opacity: 0.7;
}

.lc-canvas-empty strong {
  font-size: var(--text-base);
  color: var(--text-muted);
}

.lc-canvas-empty p {
  margin: 0;
  font-size: var(--text-sm);
}

.lc-canvas-sample-btn {
  margin-top: 0.5rem;
  padding: 0.35rem 0.9rem;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  background: var(--surface);
  box-shadow: none;
  font-size: var(--text-sm);
  color: var(--text-muted);
  transition: background var(--transition-fast), color var(--transition-fast);
}

.lc-canvas-sample-btn:hover {
  background: var(--primary-light);
  color: var(--primary-hover);
}

.lc-block {
  position: relative;
  box-sizing: border-box;
  transition: box-shadow var(--transition-fast), border-color var(--transition-fast);
  cursor: pointer;
}

.lc-block:hover {
  border-color: rgba(184, 149, 106, 0.3) !important;
}

.lc-block.is-selected {
  border-color: var(--primary) !important;
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.22);
}

.lc-block.is-hidden {
  opacity: 0.4;
}

.lc-block.is-align-center { text-align: center; }
.lc-block.is-align-right { text-align: right; }

/* 点选模式：整个画布进入「点元素」状态，指针换成十字准星 */
.lc-block.is-picking { cursor: crosshair; }
.lc-block.is-picking [data-lc-el]:hover {
  outline: 2px dashed var(--primary);
  outline-offset: 1px;
  background: rgba(184, 149, 106, 0.12);
}

.lc-pick-hint {
  position: absolute;
  top: -0.7rem;
  right: 0.4rem;
  padding: 0.1rem 0.4rem;
  border-radius: 5px;
  background: var(--primary);
  color: #fff;
  font-size: 10px;
  font-family: var(--font-mono, monospace);
  pointer-events: none;
  z-index: 3;
}

.lc-block-badge-dyn {
  margin-left: 0.3rem;
  padding: 0 0.25rem;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.28);
}

/*
 * 「自定义」标签：与「动态」同为徽标内的小胶囊，但用**描边**而不是实底。
 *
 * 两者语义不同：「动态」是本次渲染的状态，需要一眼看到；「自定义」是这个模块的
 * 出身，属于长期属性。都用实底会让画布顶部堆两块亮色块，反而不清楚哪个在变。
 */
.lc-block-badge-tag {
  margin-left: 0.3rem;
  padding: 0 0.25rem;
  border-radius: 3px;
  border: 1px solid rgba(255, 255, 255, 0.55);
  font-weight: 650;
  letter-spacing: 0.02em;
}

.lc-block-badge {
  position: absolute;
  top: -0.62rem;
  left: 0.4rem;
  padding: 0.05rem 0.4rem;
  border-radius: 4px;
  background: var(--primary);
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.02em;
  pointer-events: none;
}

.lc-block-tools {
  position: absolute;
  top: -0.8rem;
  right: 0.3rem;
  display: none;
  align-items: center;
  gap: 0.1rem;
  padding: 0.12rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-raised);
  box-shadow: var(--shadow-sm, 0 1px 4px rgba(0, 0, 0, 0.08));
  z-index: 3;
}

.lc-block:hover .lc-block-tools,
.lc-block.is-selected .lc-block-tools {
  display: flex;
}

.lc-block-tools button {
  width: 1.25rem;
  height: 1.25rem;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  box-shadow: none;
  color: var(--text-muted);
  font-size: 0.72rem;
  line-height: 1;
}

.lc-block-tools button:hover:not(:disabled) {
  background: var(--primary-light);
  color: var(--primary-hover);
}

.lc-block-tools button.is-danger:hover {
  background: var(--danger-light);
  color: var(--danger);
}

.lc-block-tools button:disabled {
  opacity: 0.35;
}

.lc-block-missing {
  padding: 0.8rem;
  border: 1px dashed var(--danger);
  border-radius: 10px;
  color: var(--danger);
  font-size: var(--text-sm);
}

/*
 * 数据源错误条：贴在模块下沿，用浅红底而不是虚线框 ——
 * 模块本体可能仍然渲染出了标题 / 骨架，要和「整块坏掉」区分开。
 */
.lc-block-error {
  display: flex;
  align-items: flex-start;
  gap: 0.35rem;
  margin-top: 0.35rem;
  padding: 0.35rem 0.5rem;
  border-radius: 8px;
  background: var(--danger-light);
  color: var(--danger);
  font-size: 10px;
  line-height: 1.5;
  word-break: break-word;
}

.lc-block-error > span:first-child {
  flex: none;
  width: 1rem;
  height: 1rem;
  border-radius: 50%;
  background: var(--danger);
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  line-height: 1rem;
  text-align: center;
}

/*
 * 「成功但有附注」：比错误条弱一档（浅黄底、无实心圆点），
 * 目的是提示而不是警告 —— 数据源本身没坏，只是路径可能写错了。
 */
.lc-block-notice {
  display: flex;
  align-items: flex-start;
  gap: 0.35rem;
  margin-top: 0.35rem;
  padding: 0.35rem 0.5rem;
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: 10px;
  line-height: 1.5;
  word-break: break-word;
}

.lc-block-notice > span:first-child {
  flex: none;
  width: 1rem;
  height: 1rem;
  border-radius: 50%;
  border: 1px solid currentColor;
  font-size: 9px;
  font-weight: 700;
  line-height: 1rem;
  text-align: center;
}

.lc-canvas-tail {
  position: relative;
  width: 100%;
  min-height: 2.4rem;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px dashed transparent;
  border-radius: 10px;
  font-size: var(--text-xs);
  color: transparent;
  transition: border-color var(--transition-fast), color var(--transition-fast);
}

.lc-canvas-tail.is-drop-target {
  border-color: var(--primary);
  color: var(--text-faint);
}

/* 单一的悬浮插入线：不占布局空间，也不覆盖模块内容。 */
.lc-block.is-drop-target::before,
.lc-canvas-tail.is-drop-target::before {
  content: '';
  position: absolute;
  z-index: 4;
  left: 0;
  right: 0;
  top: -0.38rem;
  height: 0.18rem;
  border-radius: 999px;
  background: linear-gradient(90deg, transparent, var(--primary) 8%, #d9a85f 50%, var(--primary) 92%, transparent);
  box-shadow: 0 0 0.35rem rgba(184, 149, 106, 0.72), 0 0 0.9rem rgba(184, 149, 106, 0.28);
  pointer-events: none;
}

.lc-canvas-tail:hover {
  border-color: var(--border);
  color: var(--text-faint);
}

.lc-canvas-tail.is-drop-target:hover {
  border-color: var(--primary);
  color: var(--text-faint);
}
</style>

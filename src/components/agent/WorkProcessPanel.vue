<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ProcessBlock } from '@/bridge/runtime/process-types'
import ToolStep from '@/components/agent/ToolStep.vue'

/**
 * 工作过程面板（只负责过程卡片本身）。
 *
 * 「努力工作中… / 耗时 / 模型调用轮数」那条状态条**不在**这里：
 * 它由 `WorkProcessStatus.vue` 渲染，挂在整轮消息卡片之外的列表底部 ——
 * 卡片内部的位置会被正文挤出视野，见该组件的说明。
 *
 * ## 为什么把每个块拆成子组件
 *
 * 父级（AgentPanel）在流式期间会以约 20Hz 刷新，而 `blocks` 每次都是新数组。
 * 若把「推理块 / 工具块」都写在本组件的模板里，那么每来一个分片，本组件对
 * **全部**块的 VNode 都要重算一遍；工具块的详情格式化（JSON 解析 + 缩进重排）
 * 原本也随模板重新执行，是复杂任务下的主要 CPU 热点。
 *
 * 因此这里把工具块交给 `ToolStep`（详情走 `computed` memo + 展示截断），
 * 并让每个块以 `block.id` 作为稳定 key：块对象的**引用**在未变化时保持不变，
 * 于是 Vue 会整棵跳过「props 未变」的子组件（`shouldUpdateComponent` 判定），
 * 只有真正变化的那一个块需要重渲染。
 * 判断成本从「每次分片 × 全部块」降到「每次分片 × 有变化的块」。
 */
const props = withDefaults(defineProps<{
  blocks: ProcessBlock[]
  isProcessing?: boolean
  isStreamingContent?: boolean
  expanded?: boolean
}>(), {
  isProcessing: false,
  isStreamingContent: false,
  expanded: false,
})

const emit = defineEmits<{
  'update:expanded': [expanded: boolean]
  'open-search-settings': []
}>()

const { t } = useI18n({ useScope: 'global' })

const isExpanded = computed({
  get: () => props.expanded,
  set: (value: boolean) => emit('update:expanded', value),
})

const isOpen = computed(() => props.isProcessing || isExpanded.value)

const stepCount = computed(() => props.blocks.length)

const hasContent = computed(() => stepCount.value > 0 || props.isProcessing)

const hasRunningTool = computed(() =>
  props.blocks.some((b) => b.kind === 'tool' && b.status === 'running'),
)

const hasLiveReasoning = computed(() =>
  props.blocks.some((b) => b.kind === 'reasoning' && b.id === 'live-reasoning'),
)

const showStepLoader = computed(() =>
  props.isProcessing
  && !props.isStreamingContent
  && !hasRunningTool.value
  && !hasLiveReasoning.value,
)

/**
 * 工作过程历史上限：默认只渲染「最新一条」块的 DOM。
 *
 * ## 为什么要按 DOM 裁剪，以及为什么裁的是整个列表而不是推理块
 *
 * 一个长任务会沉淀大量过程块。用线上真实会话（`sessions.sqlite`）回放量过：
 *
 * | 场景 | 总块数 | 推理块 | 工具块 |
 * | --- | --- | --- | --- |
 * | 流式进行中 | 312 | 110 | 202 |
 * | 回合结束（持久化后） | 203 | **1** | 202 |
 *
 * 注意第二行：回合结束后 `reasoning` 被合并成**一整段**持久化，`blocksFromMessage`
 * 只会生成 1 条推理块。这正是面板标题里「203 步」的构成 —— 1 条推理 + 202 个工具，
 * 而工具块占了渲染体积的 89.8%（实测 662KB / 1024 个元素里，推理块只占 10.2%）。
 *
 * 因此裁剪必须以**整个块列表**为单位：若只盯推理块，完成态下 total 恒为 1，
 * 判定永远为假，既不省 DOM 也不出按钮。按列表裁剪则两种形态一致生效：
 * 折叠态只留最新一条（「现在在做什么」），展开态把历史块按原序补回。
 *
 * 注意：这里是用 `v-if` 把历史块判掉，让它们**不进入 DOM**，而不是 CSS 隐藏 ——
 * 后者仍要承担样式计算与布局测量成本，对这里的卡顿没有帮助。
 */
const showAllBlocks = ref(false)

/** 被折叠的历史块数（不含始终可见的最新一条）。 */
const hiddenBlockCount = computed(() => Math.max(0, props.blocks.length - 1))

/**
 * 实际参与渲染的块。
 *
 * 折叠态取尾部 1 条；展开态返回原数组，于是历史块天然出现在最新一条之前，
 * 顺序与完整列表一致，不需要额外的拼接或排序。
 */
const visibleBlocks = computed(() => {
  if (showAllBlocks.value || props.blocks.length <= 1) return props.blocks
  return props.blocks.slice(-1)
})

/** 只有确实存在被折叠的历史时才给按钮，单块面板不需要这个入口。 */
const canToggleAllBlocks = computed(() => hiddenBlockCount.value > 0)

function toggleAllBlocks() {
  showAllBlocks.value = !showAllBlocks.value
}

/*
 * 新一轮任务开始时（blocks 被清空后重新累积），「展开全部」状态不应沿用上一轮：
 * 否则上一轮展开过，这一轮一上来就会把历史全量灌回 DOM，正好抵消裁剪的意义。
 */
watch(
  () => props.blocks.length,
  (length) => {
    if (length === 0) showAllBlocks.value = false
  },
)

function toggleExpanded() {
  if (props.isProcessing) return
  isExpanded.value = !isExpanded.value
}

function isLiveReasoning(block: ProcessBlock) {
  return block.kind === 'reasoning' && block.id === 'live-reasoning'
}
</script>

<template>
  <div
    v-if="hasContent"
    class="work-process"
    :class="{ processing: isProcessing }"
  >
    <button
      type="button"
      class="work-process-header"
      :class="{ 'is-open': isOpen, processing: isProcessing }"
      :aria-expanded="isOpen"
      :disabled="isProcessing"
      @click.stop="toggleExpanded"
    >
      <span class="work-process-title-wrap">
        <span v-if="isProcessing" class="work-process-spinner" aria-hidden="true" />
        <span class="work-process-title">
          <template v-if="isProcessing">{{ t('agent.processInProgress') }}</template>
          <template v-else>{{ t('agent.processSteps', { count: stepCount }) }}</template>
        </span>
      </span>
      <span v-if="!isProcessing" class="work-process-chevron" aria-hidden="true">▸</span>
    </button>

    <Transition name="work-process-expand">
      <div v-if="isOpen" class="work-process-body">
        <template v-for="block in visibleBlocks" :key="block.id">
          <!--
            推理块：key 用块 id（保持实例稳定）。已定稿的推理块，其 `block.text`
            引用不会再变，Vue 会据此跳过该子树的 patch；只有「正在增长的那一条」
            需要重渲染。

            历史块已在 visibleBlocks 里被切掉，因此这里不需要再按 kind 判一次 ——
            被折叠的块是**不渲染**，而不是 CSS 隐藏，后者仍会承担样式计算与布局测量成本。
            点击底部按钮展开后，它们会按原始顺序补回（即出现在最新一条之前）。
          -->
          <div
            v-if="block.kind === 'reasoning'"
            class="process-step reasoning"
            :class="{ live: isLiveReasoning(block) }"
          >
            <div class="process-step-label">
              <span class="process-step-icon" aria-hidden="true">💭</span>
              {{ isLiveReasoning(block) ? t('agent.reasoningInProgress') : t('agent.reasoningTitle') }}
            </div>
            <pre class="process-step-content reasoning"><span>{{ block.text }}</span><span
              v-if="isLiveReasoning(block) && isProcessing"
              class="reasoning-cursor"
              aria-hidden="true"
            /></pre>
          </div>

          <!-- 工具块：独立子组件，详情格式化走 memo，详情展示做截断。 -->
          <ToolStep
            v-else-if="block.kind === 'tool'"
            :block="block"
            @open-search-settings="emit('open-search-settings')"
          />
        </template>

        <!--
          历史工作过程开关：默认折叠，使面板只保留最新一条块的 DOM。
          放在块列表之后（面板底部），不打断「当前在做什么」的阅读流。
          只有确实存在被折叠的历史时才出现，单块面板不需要这个入口。
        -->
        <button
          v-if="canToggleAllBlocks"
          type="button"
          class="work-process-more-reasoning"
          :aria-expanded="showAllBlocks"
          @click.stop="toggleAllBlocks"
        >
          <span class="work-process-more-reasoning-icon" aria-hidden="true">
            {{ showAllBlocks ? '▴' : '▾' }}
          </span>
          <span>
            {{
              showAllBlocks
                ? t('agent.hideAllProcessSteps')
                : t('agent.showAllProcessSteps', { count: hiddenBlockCount })
            }}
          </span>
        </button>

        <div v-if="showStepLoader" class="work-process-waiting">
          <span class="work-process-waiting-dots" aria-hidden="true">
            <span /><span /><span />
          </span>
          <span class="work-process-waiting-text">{{ t('agent.processWaiting') }}</span>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.work-process {
  margin-bottom: 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.25);
  border-radius: 0.55rem;
  background: rgba(252, 249, 244, 0.85);
  overflow: hidden;
}

.work-process.processing {
  border-color: rgba(184, 149, 106, 0.4);
  animation: process-border-pulse 2.4s ease-in-out infinite;
}

/*
 * 卡片内的装饰动画同样只以「本轮是否还在进行」为准（`isProcessing`）：
 * 卡片在回合结束后会切到完成态并停止脉冲，无需再按「正文是否非空」降级 ——
 * 那种降级的实际效果是让整轮后续（含工具等待）看起来像静止卡住，见状态条组件说明。
 */

.work-process-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 0.5rem 0.75rem;
  border: none;
  border-radius: 0;
  background: rgba(248, 240, 230, 0.6);
  box-shadow: none;
  font-size: inherit;
  font-weight: inherit;
  letter-spacing: inherit;
  color: inherit;
  cursor: pointer;
  text-align: left;
  transition: background 0.15s ease;
}

.work-process-header:hover:not(:disabled) {
  transform: none;
}

.work-process-header:active:not(:disabled) {
  transform: none;
  box-shadow: none;
}

.work-process-header.processing {
  cursor: default;
  background: rgba(248, 240, 230, 0.82);
}

.work-process-title-wrap {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  min-width: 0;
}

.work-process-spinner {
  flex-shrink: 0;
  width: 0.82rem;
  height: 0.82rem;
  border: 2px solid rgba(184, 149, 106, 0.22);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: process-spin 0.75s linear infinite;
}

.work-process-header:hover:not(.processing) {
  background: rgba(248, 240, 230, 0.95);
}

.work-process-title {
  font-family: var(--font-ui);
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--text-muted);
}

.work-process-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 1.35rem;
  height: 1.35rem;
  border-radius: 0.35rem;
  background: rgba(184, 149, 106, 0.12);
  font-size: 17px;
  font-weight: 700;
  line-height: 1;
  color: var(--primary);
  transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), background 0.18s ease;
}

.work-process-header.is-open .work-process-chevron {
  transform: rotate(90deg);
}

.work-process-body {
  border-top: 1px solid rgba(184, 149, 106, 0.15);
  transform-origin: top;
}

.work-process-expand-enter-active,
.work-process-expand-leave-active {
  overflow: hidden;
  transition:
    max-height 0.32s cubic-bezier(0.22, 1, 0.36, 1),
    opacity 0.22s ease,
    transform 0.32s cubic-bezier(0.22, 1, 0.36, 1);
}

.work-process-expand-enter-from,
.work-process-expand-leave-to {
  max-height: 0;
  opacity: 0;
  transform: translateY(-0.35rem) scaleY(0.98);
}

.work-process-expand-enter-to,
.work-process-expand-leave-from {
  max-height: 70vh;
  opacity: 1;
  transform: translateY(0) scaleY(1);
}

.process-step {
  padding: 0.55rem 0.75rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.1);
}

.process-step:last-child {
  border-bottom: none;
}

.process-step.live.reasoning {
  background: rgba(248, 240, 230, 0.35);
}

.process-step-label {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin-bottom: 0.35rem;
  min-width: 0;
  font-family: var(--font-ui);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
}

.process-step-icon {
  flex-shrink: 0;
  font-size: 13.5px;
  line-height: 1;
}

.process-step-content {
  margin: 0;
  padding: 0.5rem 0.6rem;
  border-radius: 0.35rem;
  background: rgba(255, 255, 255, 0.65);
  border: 1px solid rgba(184, 149, 106, 0.12);
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted);
  max-height: 14rem;
  overflow: auto;
}

.process-step-content.reasoning {
  font-family: var(--font-ui);
  font-size: 13px;
  height: 200px;
}

.reasoning-cursor {
  display: inline-block;
  width: 2px;
  height: 0.85em;
  margin-left: 1px;
  vertical-align: text-bottom;
  background: var(--primary);
  animation: reasoning-cursor-blink 1s step-end infinite;
}

.work-process-more-reasoning {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  width: 100%;
  padding: 0.45rem 0.75rem;
  border: none;
  /* border-top: 1px dashed rgba(184, 149, 106, 0.18); */
  border-radius: 0;
  background: rgba(248, 240, 230, 0.28);
  box-shadow: none;
  font-family: var(--font-ui);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-muted);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}

.work-process-more-reasoning:hover {
  transform: none;
  background: rgba(248, 240, 230, 0.72);
  color: var(--primary);
}

.work-process-more-reasoning:active {
  transform: none;
  box-shadow: none;
}

.work-process-more-reasoning-icon {
  flex-shrink: 0;
  font-size: 13px;
  line-height: 1;
  color: var(--primary);
}

.work-process-waiting {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.55rem 0.75rem;
  border-top: 1px dashed rgba(184, 149, 106, 0.22);
  background: rgba(248, 240, 230, 0.35);
}

.work-process-waiting-dots {
  display: flex;
  align-items: center;
  gap: 0.24rem;
  flex-shrink: 0;
}

.work-process-waiting-dots span {
  width: 0.34rem;
  height: 0.34rem;
  border-radius: 50%;
  background: var(--primary);
  opacity: 0.45;
  animation: waiting-dot-bounce 1.2s ease-in-out infinite;
}

.work-process-waiting-dots span:nth-child(2) {
  animation-delay: 0.15s;
}

.work-process-waiting-dots span:nth-child(3) {
  animation-delay: 0.3s;
}

.work-process-waiting-text {
  font-family: var(--font-ui);
  font-size: 12px;
  font-weight: 500;
  color: var(--text-muted);
  animation: waiting-text-pulse 2s ease-in-out infinite;
}

@keyframes process-spin {
  to { transform: rotate(360deg); }
}

@keyframes process-border-pulse {
  0%, 100% {
    border-color: rgba(184, 149, 106, 0.32);
    box-shadow: none;
  }
  50% {
    border-color: rgba(184, 149, 106, 0.52);
    box-shadow: 0 0 0 1px rgba(184, 149, 106, 0.08);
  }
}

@keyframes reasoning-cursor-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0; }
}

@keyframes waiting-dot-bounce {
  0%, 100% {
    opacity: 0.35;
    transform: translateY(0);
  }
  50% {
    opacity: 1;
    transform: translateY(-2px);
  }
}

@keyframes waiting-text-pulse {
  0%, 100% { opacity: 0.65; }
  50% { opacity: 1; }
}
</style>

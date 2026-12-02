<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowEdge, WorkflowNode, WorkflowNodeRunState, WorkflowRun } from '@shared/workflow/types'
import { getNodeTypeMeta } from '@shared/workflow/node-meta'
import { getStartWorkflowInputDisplay, getWorkflowRunInputDisplay } from '@/utils/workflow-run-output'
import WorkflowRunOutputView from './WorkflowRunOutputView.vue'

const props = defineProps<{
  run: WorkflowRun
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  running?: boolean
  activeNodeLabel?: string
}>()

const { t, te } = useI18n({ useScope: 'global' })
const expanded = defineModel<boolean>('expanded', { default: true })
const detailsEl = ref<HTMLElement | null>(null)

/**
 * 详情区「贴底 / 跟随」相关的常数。
 *
 * 运行结束时最后一个节点的输出（运行输入 / Markdown / 原始数据）是**在结束那一刻**才
 * 渲染进来的，只在结束瞬间滚一次会停在这些输出之前；而 Markdown、`<details>`、`<pre>`
 * 的实际高度又要等下一帧布局才算得准。因此贴底先等 `nextTick` + rAF 再发起滚动动画，
 * 动画期间每帧重新读一次「底部」，内容延迟定高也能跟上。
 */
const DETAILS_BOTTOM_THRESHOLD = 12

/**
 * 滚动缓动。
 *
 * 用 rAF 逐帧写 `scrollTop`，而不是 `behavior: 'smooth'`：原生平滑滚动的时长由浏览器
 * 决定（Mac 上普遍 200~300ms，短距离几乎一帧到位），既调不慢也对不上应用观感；
 * `scrollIntoView({ behavior: 'smooth' })` 同理。
 *
 * 缓动曲线取 `easeOutQuint`（`1 - (1 - t)^5`），与全局 `--ease-out`
 * （`cubic-bezier(0.22, 1, 0.36, 1)`）同族：起步快、收尾慢，距离越长越能看出缓动。
 * 时长随距离增长（0.9ms/px），下限 320ms、上限 900ms，避免长距离一掠而过、短距离黏滞。
 */
const SCROLL_MIN_MS = 320
const SCROLL_MAX_MS = 900
const SCROLL_MS_PER_PX = 0.9
/** 动画走完但内容又长高时的补滚时长（每次最多补一小段）。 */
const SCROLL_TOP_UP_MS = 240
/** 补滚次数上限，避免与持续增长的输出互相追逐。 */
const SCROLL_MAX_TOP_UPS = 3

function easeOutQuint(t: number) {
  const inv = 1 - t
  return 1 - inv * inv * inv * inv * inv
}

function scrollDurationFor(distance: number) {
  return Math.min(SCROLL_MAX_MS, Math.max(SCROLL_MIN_MS, distance * SCROLL_MS_PER_PX))
}

/** 是否让详情自动跟随到底（用户手动往上滚开即停止跟随，回到底部附近再恢复）。 */
const autoFollow = ref(true)
let pinFrame: number | null = null

/**
 * 程序化滚动进行中：期间忽略 scroll 事件。
 *
 * 缓动动画与 `scrollIntoView` 都会派发真实的 scroll 事件；动画在到达终点前必然要经过
 * 「远离底部」的中间位置，若不忽略，就会被误判成「用户自己滚开了」而关掉跟随。
 */
let programmaticScroll = false
let programmaticScrollTimer: number | null = null

/**
 * 滚动动画状态。
 *
 * `bottomPinned` 为真时每帧重新读一次真实的底部位置（而不是动画启动那一刻的目标），
 * 这样内容在动画途中继续长高也不会停在中途。
 */
let scrollFrame: number | null = null
let bottomPinned = false
let scrollAnimFrom = 0
let scrollAnimTarget = 0
let scrollAnimStart = 0
let scrollAnimDuration = 0
let scrollTopUps = 0

function markProgrammaticScroll(durationMs = 400) {
  programmaticScroll = true
  if (programmaticScrollTimer !== null) {
    window.clearTimeout(programmaticScrollTimer)
  }
  programmaticScrollTimer = window.setTimeout(() => {
    programmaticScrollTimer = null
    programmaticScroll = false
  }, durationMs)
}

/** 结束缓动：停帧并恢复对 scroll 事件的正常判定（用户此刻起可以接管滚动）。 */
function endDetailsScroll() {
  if (scrollFrame !== null) {
    window.cancelAnimationFrame(scrollFrame)
    scrollFrame = null
  }
  programmaticScroll = false
  if (programmaticScrollTimer !== null) {
    window.clearTimeout(programmaticScrollTimer)
    programmaticScrollTimer = null
  }
}

function cancelPinFrame() {
  if (pinFrame !== null) {
    window.cancelAnimationFrame(pinFrame)
    pinFrame = null
  }
}

function currentScrollTarget(el: HTMLElement) {
  return bottomPinned ? Math.max(0, el.scrollHeight - el.clientHeight) : scrollAnimTarget
}

function stepDetailsScroll(now: number) {
  scrollFrame = null
  const el = detailsEl.value
  if (!el) {
    endDetailsScroll()
    return
  }

  const target = currentScrollTarget(el)
  const elapsed = now - scrollAnimStart
  const progress = scrollAnimDuration <= 0 ? 1 : Math.min(1, elapsed / scrollAnimDuration)
  el.scrollTop = scrollAnimFrom + (target - scrollAnimFrom) * easeOutQuint(progress)

  if (progress < 1) {
    scrollFrame = window.requestAnimationFrame(stepDetailsScroll)
    return
  }

  const remaining = el.scrollHeight - el.clientHeight - el.scrollTop
  if (Math.abs(remaining) > 1 && bottomPinned && scrollTopUps < SCROLL_MAX_TOP_UPS) {
    scrollTopUps += 1
    startDetailsScroll('bottom', SCROLL_TOP_UP_MS)
    return
  }

  endDetailsScroll()
}

/**
 * 发起一次缓动滚动。
 *
 * `'bottom'` 表示「贴底」，目标位置每帧重算；数字表示固定目标 `scrollTop`
 * （用于把正在执行的节点卡片带进可视区）。已经在目标位置时不做动画，直接对齐。
 */
function startDetailsScroll(target: number | 'bottom', durationOverride?: number) {
  const el = detailsEl.value
  if (!el) return

  bottomPinned = target === 'bottom'
  if (target !== 'bottom') scrollAnimTarget = target
  scrollAnimFrom = el.scrollTop
  const distance = Math.abs(currentScrollTarget(el) - scrollAnimFrom)
  // 补滚是同一段动画的延续，不重置补滚计数（否则会与持续输出互相追逐）。
  if (durationOverride === undefined) scrollTopUps = 0
  scrollAnimDuration = durationOverride ?? scrollDurationFor(distance)
  scrollAnimStart = performance.now()
  markProgrammaticScroll(scrollAnimDuration + 200)

  if (distance < 1) {
    el.scrollTop = currentScrollTarget(el)
    endDetailsScroll()
    return
  }

  if (scrollFrame === null) {
    scrollFrame = window.requestAnimationFrame(stepDetailsScroll)
  }
}

function isDetailsNearBottom(el: HTMLElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= DETAILS_BOTTOM_THRESHOLD
}

/** 请求贴底：本帧末发起缓动动画，动画内部会在内容延迟定高时自行补滚。 */
function schedulePinDetailsToBottom() {
  cancelPinFrame()
  pinFrame = window.requestAnimationFrame(() => {
    pinFrame = null
    startDetailsScroll('bottom')
  })
}

/**
 * 等价于 `Element.scrollIntoView({ block: 'nearest' })` 的目标 `scrollTop`。
 *
 * 卡片比可视区还高时按「就近对齐」的规则（下方进来对齐顶边、上方出去对齐底边），
 * 因此不能直接用卡片底边减可视区高度。无需滚动时返回 `null`。
 */
function nearestScrollTargetFor(container: HTMLElement, node: HTMLElement) {
  const containerRect = container.getBoundingClientRect()
  const nodeRect = node.getBoundingClientRect()
  const nodeTop = container.scrollTop + (nodeRect.top - containerRect.top)
  const viewport = container.clientHeight
  const maxScroll = Math.max(0, container.scrollHeight - viewport)
  const clamp = (value: number) => Math.min(Math.max(value, 0), maxScroll)
  const nodeTallerThanViewport = nodeRect.height >= viewport

  if (nodeRect.bottom > containerRect.bottom) {
    return clamp(nodeTallerThanViewport ? nodeTop : nodeTop + nodeRect.height - viewport)
  }
  if (nodeRect.top < containerRect.top) {
    return clamp(nodeTallerThanViewport ? nodeTop + nodeRect.height - viewport : nodeTop)
  }
  return null
}

/** 用户手动滚动：离开底部就停止自动跟随，回到底部附近恢复跟随。 */
function handleDetailsScroll() {
  if (programmaticScroll) return
  const el = detailsEl.value
  if (!el) return
  autoFollow.value = isDetailsNearBottom(el)
}

/**
 * 用户主动想自己滚（滚轮 / 触摸 / 拖滚动条）：立刻交还滚动控制权，停止缓动。
 * 点在内容里（例如选中文字）不算，只有点在滚动条上才打断。
 */
function handleUserScrollIntent(event: Event) {
  const el = detailsEl.value
  if (event instanceof PointerEvent && el && event.offsetX < el.clientWidth) return
  endDetailsScroll()
}

const runNodes = computed(() =>
  props.nodes
    .map((node) => ({
      node,
      state: props.run.nodeStates[node.id],
    }))
    .filter((item): item is { node: WorkflowNode; state: WorkflowNodeRunState } => Boolean(item.state))
    .sort((a, b) => {
      const aTime = a.state.startedAt ?? ''
      const bTime = b.state.startedAt ?? ''
      return aTime.localeCompare(bTime)
    }),
)

watch(
  () => props.activeNodeLabel,
  async () => {
    if (!props.running || !detailsEl.value) return
    await nextTick()
    const container = detailsEl.value
    const active = container?.querySelector<HTMLElement>('.run-node-card.running')
    if (!container || !active) return
    const target = nearestScrollTargetFor(container, active)
    if (target === null) return
    startDetailsScroll(target)
  },
)

/**
 * 运行结束：把「最近运行」详情贴到底。
 *
 * 最后一个节点（这里是「结束」）的输出正是在这一刻才渲染出来的，只在结束瞬间滚一次
 * 会停在它之前；`schedulePinDetailsToBottom` 会在下一帧与布局稳定后各补一次，
 * 保证详情真正落在最底部。
 */
watch(
  () => props.running,
  (running, wasRunning) => {
    if (!wasRunning || running) return
    autoFollow.value = true
    void nextTick(() => schedulePinDetailsToBottom())
  },
)

/** 展开详情时同样贴底：收起→展开后用户看到的应是最后一次运行的末尾。 */
watch(expanded, async (isExpanded) => {
  if (!isExpanded) return
  autoFollow.value = true
  await nextTick()
  schedulePinDetailsToBottom()
})

/**
 * 运行过程中「新的节点卡片 / 新的输出」逐条进来时跟随到底。
 * 仅当用户没有主动往上滚（`autoFollow`）时才跟随，避免把正在翻历史的用户拽回去。
 */
watch(
  () => runNodes.value.length,
  async () => {
    if (!props.running || !autoFollow.value) return
    await nextTick()
    schedulePinDetailsToBottom()
  },
)

onBeforeUnmount(() => {
  cancelPinFrame()
  endDetailsScroll()
})

function nodeTypeLabel(type: WorkflowNode['type']) {
  const meta = getNodeTypeMeta(type)
  return meta ? t(meta.labelKey) : type
}

function statusClass(status: string) {
  return {
    completed: status === 'completed',
    failed: status === 'failed',
    running: status === 'running',
    cancelled: status === 'cancelled',
  }
}

function runStatusLabel(status: string) {
  const key = `workflow.runStatus.${status}`
  return te(key) ? t(key) : status
}

function showRunInputForNode(node: WorkflowNode) {
  return node.type !== 'start'
}

function showStartWorkflowInput(node: WorkflowNode) {
  return node.type === 'start'
}

function startWorkflowInputDisplay(state: WorkflowNodeRunState) {
  return getStartWorkflowInputDisplay(state, {
    runningHint: t('workflow.nodeRunningHint'),
    emptyHint: t('workflow.startRunInputEmpty'),
  })
}

function runInputDisplay(node: WorkflowNode, state: WorkflowNodeRunState) {
  return getWorkflowRunInputDisplay(node, state, {
    runningHint: t('workflow.nodeRunningHint'),
    emptyHint: t('workflow.runInputEmpty'),
  }, {
    nodes: props.nodes,
    edges: props.edges,
    nodeRunStates: props.run.nodeStates,
  })
}
</script>

<template>
  <section class="workflow-run-panel">
    <header class="workflow-run-header">
      <div class="workflow-run-summary">
        <strong>{{ running ? t('workflow.runProgress') : t('workflow.lastRun') }}</strong>
        <span class="run-status" :class="statusClass(run.status)">
          {{ running ? t('workflow.running') : runStatusLabel(run.status) }}
        </span>
        <span v-if="running && activeNodeLabel" class="run-current-step">
          {{ t('workflow.runningStep', { label: activeNodeLabel }) }}
        </span>
        <span v-else class="run-meta">
          {{ runNodes.length }} {{ t('workflow.nodesExecuted') }}
        </span>
      </div>
      <button type="button" class="run-toggle" @click="expanded = !expanded">
        {{ expanded ? t('workflow.runCollapse') : t('workflow.runDetails') }}
      </button>
    </header>

    <Transition name="workflow-run-details-fade">
      <div
        v-if="expanded"
        ref="detailsEl"
        class="workflow-run-details"
        @scroll.passive="handleDetailsScroll"
        @wheel.passive="handleUserScrollIntent"
        @touchstart.passive="handleUserScrollIntent"
        @pointerdown="handleUserScrollIntent"
      >
        <article
          v-for="{ node, state } in runNodes"
          :key="node.id"
          class="run-node-card"
          :class="statusClass(state.status)"
        >
        <header class="run-node-head">
          <div>
            <span class="run-node-type">{{ nodeTypeLabel(node.type) }}</span>
            <strong>{{ node.label }}</strong>
          </div>
          <span class="run-node-status" :class="statusClass(state.status)">{{ state.status }}</span>
        </header>
        <div
          v-if="showStartWorkflowInput(node)"
          class="run-node-input-wrap"
        >
          <p class="run-node-section-label">{{ t('workflow.startRunInput') }}</p>
          <WorkflowRunOutputView
            v-if="startWorkflowInputDisplay(state).mode !== 'empty'"
            :node="node"
            :state="state"
            :display="startWorkflowInputDisplay(state)"
            compact
          />
          <p v-else class="run-node-empty">{{ t('workflow.startRunInputEmpty') }}</p>
        </div>
        <div
          v-if="showRunInputForNode(node)"
          class="run-node-input-wrap"
        >
          <p class="run-node-section-label">{{ t('workflow.runInputTitle') }}</p>
          <WorkflowRunOutputView
            v-if="runInputDisplay(node, state).mode !== 'empty'"
            :node="node"
            :state="state"
            :display="runInputDisplay(node, state)"
            compact
          />
          <p v-else class="run-node-empty">{{ t('workflow.runInputEmpty') }}</p>
        </div>
        <div
          v-if="state.output || state.error || state.status === 'running'"
          class="run-node-output-wrap"
        >
          <p v-if="showRunInputForNode(node) || showStartWorkflowInput(node)" class="run-node-section-label">
            {{ t('workflow.runOutput') }}
          </p>
          <WorkflowRunOutputView
            :node="node"
            :state="state"
            :running-hint="t('workflow.nodeRunningHint')"
            :empty-hint="t('workflow.runNoOutput')"
            show-raw-data
          />
        </div>
        </article>
      </div>
    </Transition>
  </section>
</template>

<style scoped>
.workflow-run-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-top: none;
  background: rgba(184, 149, 106, 0.05);
}

.workflow-run-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.55rem 0.85rem;
  flex-shrink: 0;
}

.workflow-run-summary {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.65rem;
  min-width: 0;
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.run-status {
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  font-size: var(--text-xs);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.run-status.completed {
  background: var(--success-bg);
  color: var(--success-text);
}

.run-status.failed {
  background: var(--danger-light);
  color: var(--danger);
}

.run-status.running {
  background: rgba(184, 149, 106, 0.15);
  color: var(--primary-hover);
}

.run-status.cancelled {
  background: rgba(158, 142, 122, 0.14);
  color: var(--text-muted);
}

.run-current-step {
  font-size: var(--text-xs);
  color: var(--primary-hover);
}

.run-meta {
  color: var(--text-faint);
}

.run-toggle {
  flex-shrink: 0;
  padding: 0.25rem 0.55rem;
  font-size: var(--text-xs);
  box-shadow: none;
}

.workflow-run-details {
  display: grid;
  gap: 0.55rem;
  flex: 1;
  min-height: 0;
  padding: 0 0.85rem 0.75rem;
  overflow-y: auto;
}

.workflow-run-details-fade-enter-active,
.workflow-run-details-fade-leave-active {
  transition:
    opacity 0.22s var(--ease-out),
    transform 0.28s var(--ease-out),
    filter 0.24s var(--ease-out);
}

.workflow-run-details-fade-enter-from,
.workflow-run-details-fade-leave-to {
  opacity: 0;
  transform: translateY(0.45rem) scaleY(0.985);
  filter: blur(1px);
}

.workflow-run-details-fade-enter-to,
.workflow-run-details-fade-leave-from {
  opacity: 1;
  transform: translateY(0) scaleY(1);
  filter: blur(0);
}

.run-node-card {
  padding: 0.65rem 0.75rem;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--surface-raised);
  box-shadow: var(--shadow-raised-sm);
}

.run-node-card.completed {
  border-left: 3px solid var(--success-text);
}

.run-node-card.failed {
  border-left: 3px solid var(--danger);
}

.run-node-card.running {
  border-left: 3px solid var(--primary);
  border-color: rgba(184, 149, 106, 0.55);
  background: linear-gradient(160deg, var(--surface-raised) 0%, rgba(184, 149, 106, 0.08) 100%);
  animation: run-card-pulse 1.2s ease-in-out infinite;
}

.run-node-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.45rem;
}

.run-node-type {
  display: block;
  font-size: 10.5px;
  color: var(--text-faint);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.run-node-head strong {
  font-size: var(--text-sm);
  color: var(--text);
}

.run-node-status {
  flex-shrink: 0;
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  font-size: var(--text-2xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  background: var(--bg-deep);
}

.run-node-status.completed {
  background: var(--success-bg);
  color: var(--success-text);
  border: 1px solid var(--success-border);
}

.run-node-status.failed {
  background: var(--danger-light);
  color: var(--danger);
}

.run-node-status.running {
  background: rgba(184, 149, 106, 0.15);
  color: var(--primary-hover);
}

.run-node-input-wrap {
  margin-top: 0.15rem;
}

.run-node-section-label {
  margin: 0 0 0.35rem;
  font-size: var(--text-2xs);
  font-weight: 700;
  color: var(--text-muted);
  letter-spacing: 0.02em;
}

.run-node-empty {
  margin: 0;
  padding: 0.55rem 0.65rem;
  border-radius: 8px;
  border: 1px dashed var(--border);
  background: rgba(255, 255, 255, 0.55);
  font-size: var(--text-xs);
  color: var(--text-faint);
  text-align: center;
}

.run-node-output-wrap {
  margin-top: 0.55rem;
}

@keyframes run-card-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(184, 149, 106, 0.08); }
  50% { box-shadow: 0 0 0 4px rgba(184, 149, 106, 0.14); }
}
</style>

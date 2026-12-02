<script setup lang="ts">
/**
 * 「追问建议」按钮组（豆包式推断按钮）。
 *
 * 一条助手回答下面竖排几行短问题，点一行就等于用户自己打了这句话并发送。
 *
 * ── 为什么不是「猜你想问」那种可滚动的推荐列表 ──────────────────────────────
 * 它跟的是**这一条回答**的下一步，不是会话主题。因此条数固定很少（后端最多给 3 条），
 * 一列铺开、不做分页也不做横滑：用户扫一眼就能决定要不要点，多一步交互都是负担。
 *
 * ── 为什么按钮长得像输入框里的文字而不是按钮 ────────────────────────────────
 * 这是「替你写好了这句话」，不是「执行某个操作」。做成实心按钮会读成功能入口，
 * 做成带左边框的浅色胶囊则更接近「草稿」，与右侧的复制 / 删除这类动作按钮区分开。
 */
const props = withDefaults(defineProps<{
  suggestions?: string[]
  /** 会话正在跑：此时点下去也发不出去，禁用比默默丢弃更诚实。 */
  disabled?: boolean
}>(), {
  suggestions: () => [],
  disabled: false,
})

const emit = defineEmits<{
  select: [text: string]
}>()

function choose(text: string) {
  if (props.disabled) return
  const trimmed = text.trim()
  if (!trimmed) return
  emit('select', trimmed)
}
</script>

<template>
  <!--
    禁用时给整组一个 `aria-disabled`：单个按钮自己已是 disabled，
    读屏与样式都能拿到状态；这里只是把「这一组都不可用」说清楚。
  -->
  <div
    v-if="suggestions.length"
    class="follow-ups"
    role="group"
    :aria-disabled="disabled ? 'true' : undefined"
  >
    <button
      v-for="(item, index) in suggestions"
      :key="`${index}-${item}`"
      type="button"
      class="follow-up-item"
      :disabled="disabled"
      :title="item"
      @click.stop="choose(item)"
    >
      <span class="follow-up-text">{{ item }}</span>
      <span class="follow-up-arrow" aria-hidden="true">→</span>
    </button>
  </div>
</template>

<style scoped>
.follow-ups {
  display: flex;
  flex-direction: column;
  /*
   * 关键：按钮各自收缩到自己的文字宽度，左缘对齐。
   *
   * 从 `stretch` 改成 `flex-start` 之后，每条建议不再是「一整条横幅」，
   * 而是像一排贴着左墙的草稿条：长短不一但都从同一条线起头。
   * 之前所有按钮等宽铺满，读起来像一组功能入口，反倒看不出每条建议各自多长。
   */
  align-items: flex-start;
  gap: 0.4rem;
  margin-top: 0.75rem;
  /*
   * 容器本身仍占满气泡宽度（block 级默认 auto），只是内部按钮不跟着拉伸。
   *
   * 不能再给 `width: 100%` + 子项 `width: 100%`：所属气泡是
   * `width: fit-content`（见 ChatMessageList 的 .message.assistant），
   * 百分比宽度会参与同一个循环求解，实测会被解得很窄。
   * 这里容器不写宽度、按钮不写宽度，各自按内容算，循环自然解开。
   */
  max-width: 100%;
  box-sizing: border-box;
}

.follow-up-item {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 0.6rem;
  /*
   * 宽度自适应内容：`fit-content` = 「内容本来多宽就多宽，放不下才收窄」。
   * 短建议因此变成窄条，长建议最多铺到 `max-width: 100%`（即气泡内可用宽度）为止。
   */
  width: fit-content;
  max-width: 100%;
  box-sizing: border-box;
  padding: 0.5rem 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: var(--radius-sm);
  background: rgba(184, 149, 106, 0.045);
  color: var(--text-reading);
  font-family: var(--font-ui);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast),
    transform var(--transition-fast);
}

.follow-up-item:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.42);
  background: rgba(184, 149, 106, 0.1);
  transform: translateY(-1px);
}

.follow-up-item:focus-visible {
  outline: none;
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.18);
}

.follow-up-item:disabled {
  cursor: default;
  opacity: 0.55;
}

.follow-up-text {
  /*
   * 允许换行而不是省略号截断。
   *
   * 追问建议是一整句话，被截掉后半截等于用户根本不知道点了会问什么。
   * 配合按钮的 `width: fit-content`：短句本该一行，`max-content` 很小就取窄条；
   * 长句 `max-content` 超过 `max-width: 100%` 时才收到气泡宽度并折行。
   * 于是「按内容变宽、最宽到容器」和「文字不丢」两件事同时成立。
   *
   * 这里也不再用媒体查询判断窄屏：容器窄不窄取决于侧栏/并排卡片，而不是视口，
   * 用断点猜会有「视口宽、侧栏窄」时判错的情况。交给 `fit-content` 自己算更准。
   */
  flex: 1;
  min-width: 0;
  white-space: normal;
}

/* 箭头只在 hover 时才明确指向：常态下它是「这是可点的」的弱提示，不该抢文字注意力。 */
.follow-up-arrow {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--text-faint);
  opacity: 0.55;
  transition: opacity var(--transition-fast), transform var(--transition-fast);
}

.follow-up-item:hover:not(:disabled) .follow-up-arrow {
  opacity: 1;
  transform: translateX(2px);
}
</style>

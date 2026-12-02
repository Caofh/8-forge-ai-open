<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatDurationText } from '@/utils/duration'

/**
 * 本轮对话耗时的自增计时器。
 *
 * ## 为什么单独拆成一个子组件
 *
 * 计时需要每秒刷新一次文本。若把 `elapsedSeconds` 这个 ref 放进 `WorkProcessPanel`，
 * 每秒的自增都会让整个工作过程面板重新渲染一次（过程块列表与工具块详情都在
 * 那棵子树里），而这次刷新实际只改了几个字符，代价与收益严重不匹配。
 *
 * 因此把计时状态关在这里，父组件只在「处理中」时挂载本组件：每秒 patch 的范围
 * 被限制在下面这一个 `<span>`，与过程块、推理块的渲染完全隔离。
 *
 * ## 起点由父级给，本组件不自己起算
 *
 * 这里**不能**用「组件挂载时刻」当起点：进行中的消息卡片会随会话切换被卸载，
 * 切走再切回来会重建实例，耗时看起来就从 0 重来了，而任务其实一直在跑。
 * 因此起点由父级传入、与「哪一轮任务」绑定，组件只负责按这个起点持续刷新；
 * 组件不在场的那段时间不会被计入错误值——时间差是按绝对时间戳算的，
 * 重新挂载时直接得到「从现在到起点」的真实秒数。
 *
 * 拿不到起点（父级漏传）时退回挂载时刻，保证不出现 NaN 或 1970 年那种数字。
 */
const props = withDefaults(defineProps<{
  /** 本轮任务的开始时间（毫秒时间戳）；0 表示未知。 */
  startedAt?: number
}>(), {
  startedAt: 0,
})

const { t } = useI18n({ useScope: 'global' })

const origin = ref(props.startedAt > 0 ? props.startedAt : Date.now())

const elapsedSeconds = ref(0)

function sync() {
  elapsedSeconds.value = Math.max(0, Math.floor((Date.now() - origin.value) / 1000))
}

sync()

const timer = window.setInterval(sync, 1000)

onUnmounted(() => {
  clearInterval(timer)
})

/*
 * 起点变化要立即重算，不能等下一次 tick：切回一个已跑了 5 分钟的会话时，
 * 若等 1 秒才刷新，会先闪一下旧值再跳到正确值。
 */
watch(() => props.startedAt, (value) => {
  if (value <= 0) return
  origin.value = value
  sync()
})

/*
 * 耗时文案：单位随累加值变化，且保留低一级单位（分+秒 / 小时+分+秒）。
 * 计时场景下秒数必须一直在动——若进入「分」量级后只显示「n 分」，
 * 用户就分不清是卡住了还是在继续计时。
 */
const elapsedText = computed(() => formatDurationText(t, elapsedSeconds.value))
</script>

<template>
  <span class="process-elapsed">{{ elapsedText }}</span>
</template>

<style scoped>
/*
 * 进行中样式：与右侧「模型调用第 N 轮」徽标同款的药丸底 + 主色字，
 * 让「耗时正在跑」这件事在状态条里一眼可辨。
 *
 * 计时属于动态信息，故比轮数徽标多一层呼吸动画；纯 opacity 变化不触发
 * 布局与重排，代价仅是一次合成层重绘。本组件只在「本轮进行中」时挂载，
 * 因此不做任何按内容形态的降级：还在跑就一直呼吸，结束即整条消失。
 */
.process-elapsed {
  flex-shrink: 0;
  padding: 0.12rem 0.5rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary);
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  /* 定宽数字：秒数跳变时宽度不抖，右侧徽标不会被推来推去。 */
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  animation: elapsed-breathe 1.6s ease-in-out infinite;
}

@keyframes elapsed-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.55; }
}
</style>

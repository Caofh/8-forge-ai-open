<script setup lang="ts">
/**
 * 左侧标题锚点轨道（对齐飞书云文档 / Kun 的阅读型文档观感）。
 *
 * 刻度**自上而下等距排布**（第 n 个标题落在第 n 行），行距由父级测量后经
 * `rowStep` 传入。间距只由大纲序号决定，与各节篇幅无关 ——
 * 详见父级 `measureOutline` 的说明。
 *
 * 位置由父级测量后通过 `ticks[].top` 传入（`top` 是相对本组件顶边的偏移，
 * 与三种编辑器共用同一套坐标约定）。本组件只负责渲染与交互，不碰编辑器内部结构。
 *
 * 越界的刻度由父级标记 `visible: false`：轨道自身**不能**加 `overflow: hidden`
 * —— 那会把悬浮的标题标签一起裁掉，所以只能在数据层过滤。
 *
 * ── 视觉规范（本轮 UI 升级）────────────────────────────────────────────
 * 刻度是「一根靠右对齐的圆头短线」，整列右端共用一条对齐线：
 * 长度差异表达层级，而**右端对齐**才能让长短不一的线形成一条整洁的竖向刻度带；
 * 若左对齐，短刻度会从左边参差不齐地缩进去，看起来就是随手画的道道。
 *
 * 层级用长度 + 明度两重表达，且两个维度**方向一致**：
 *   H1 20px / H2 15px / H3 11px，越高级越实（不透明度 1 → 0.92 → 0.85）。
 * 注意必须「越高级越实」：上一版把 H1 写成 0.62，结果最该被看见的一级
 * 对比度只有 2.18:1（低于非文本控件 3:1 的下限），H1 在屏幕上最糊 ——
 * 层级的方向被写反了，长度和明度互相抵消。
 * 长度用 px 而不是 rem —— 刻度是标尺类固定视觉元件，跟随根字号放大会显得笨重。
 *
 * 动效刻意压到极小幅度（用户反馈「动效幅度大」）：
 *   - 按钮本体**不动**（不加位移、不加缩放）—— 位移会连带标签一起跳；
 *   - hover 只做两件几乎察觉不到的事：颜色加深一档 + 向右**伸长 1px**；
 *   - 过渡统一 0.12s，鼠标扫过时是「润」而不是「弹」。
 *
 * 可见的线是**真实元素**（`.doc-outline-bar`），不是 `::before`：
 * 真实元素的几何可以直接量出来（`getBoundingClientRect`），伪元素不行。
 * 上一版用伪元素 + `scaleX` 驱动伸缩，问题是 `scaleX` 会把 2px 的圆头端拉成椭圆
 * （线越短越明显），且无法被测量验证「右端是否真的对齐」。
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  /** 与正文标题一一对应的刻度，`top` 为相对轨道顶边的纵向偏移（px） */
  ticks: Array<{ index: number; text: string; level: 1 | 2 | 3; top: number; visible: boolean }>
  /** 当前所处小节（最后一个已越过分界线的标题）对应的**大纲下标**，-1 表示还未进入任何小节 */
  activeIndex: number
  /** 父级本次测量实际使用的行距（px），用于约束命中区高度 */
  rowStep: number
}>()

const emit = defineEmits<{
  /** 参数是**大纲下标**（不是刻度数组下标 —— 未匹配到 DOM 的标题不会产生刻度） */
  select: [outlineIndex: number]
}>()

const { t } = useI18n({ useScope: 'global' })

/**
 * 命中区高度：不超过一行，也不超过按钮的默认高度。
 *
 * 两者都取 `min` 的原因不同 ——
 *  - 不超过一行：相邻刻度的命中区必须**互不重叠**，否则点第 3 个刻度
 *    实际上命中第 2 个（标题密集、行距被压缩时必然出现）；
 *  - 不超过 1.35rem（21.6px）：行距宽松时也不必把命中区撑得过高，
 *    那样相邻按钮之间会出现大片重叠的透明区域，鼠标划过哪个都不明确。
 *
 * `max(..., 8)` 是兜底：行距被压到 6px 时仍给一个最小可点高度，
 * 那种极端下重叠已无法避免（标题实在太多），但要保证「至少能点到」。
 */
const hitHeight = computed(() => `${Math.max(Math.min(props.rowStep, 21.6), 8)}px`)
</script>

<template>
  <div class="doc-outline-rail" role="navigation" :aria-label="t('document.outline')">
    <button
      v-for="tick in props.ticks"
      v-show="tick.visible"
      :key="tick.index"
      type="button"
      class="doc-outline-tick"
      :class="[`level-${tick.level}`, { active: tick.index === props.activeIndex }]"
      :style="{ top: `${tick.top}px`, height: hitHeight }"
      :title="tick.text"
      :aria-current="tick.index === props.activeIndex ? 'true' : undefined"
      @click="emit('select', tick.index)"
    >
      <span class="doc-outline-bar"></span>
      <span class="doc-outline-label" :data-level="`H${tick.level}`">
        <span class="doc-outline-label-text">{{ tick.text }}</span>
      </span>
    </button>
  </div>
</template>

<style scoped>
.doc-outline-rail {
  position: relative;
  width: 100%;
  height: 100%;
}

/*
 * 刻度按钮 = **透明的命中区** + 右对齐的线。
 *
 * 命中区比可见的线宽得多（整条留白那么宽、1.35rem 高），鼠标不必压在 2px 细线上；
 * 可见的线是内部的 `.doc-outline-bar`，由 `justify-content: flex-end` 推到右端。
 */
.doc-outline-tick {
  position: absolute;
  /*
   * `left: 0` + `right`：把命中区撑满整条轨道的宽度，而不是由内容撑开。
   *
   * 轨道宽度就是正文左侧留白（`--doc-pad-x`），所以撑满也**不会**压到正文；
   * 反过来，若让按钮由内容撑开，留白收窄到比「刻度长 + 右偏移」还小时，
   * 刻度会从留白左侧溢出去压到目录栏上。
   */
  right: 3rem;
  left: 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  height: 1.35rem;
  padding: 0;
  border: none;
  background: transparent;
  /*
   * 中和全局 `button` 样式（src/style.css）。
   *
   * 全局有一段 `button:hover:not(:disabled) { transform: translateY(-1px) }`，
   * 而本元素靠 `transform: translateY(-50%)` 做**纵向居中**（让刻度对齐标题中线）。
   * 两者相撞时 hover 会把 -50% 整个换成 -1px —— 实测 transform 从 -8.707px
   * 一路动画到 -1px，表现为「鼠标一划过，整条刻度和标签向下跳 7.7px」，
   * 正是「动效幅度大」的真凶；同时刻度也不再对齐标题中线。
   *
   * 全局规则带 `:not(:disabled)`（类权重 2），本组件是 scoped 样式（额外 +1 类权重），
   * 所以下面这两条能稳定压过它 —— 但必须显式写 `:not(:disabled)`，否则权重不够。
   *
   * 自己的 transform 不参与过渡（`transition: none`）：视觉过渡只发生在内部的
   * 线与标签上，按钮本体保持静止 —— 这是「幅度小」的关键，位移类动效一律不加。
   */
  box-shadow: none;
  border-radius: 0;
  transform: translateY(-50%);
  transition: none;
  cursor: pointer;
}

/* hover / active 时把全局 `button` 的位移与阴影顶回去，保住 -50% 居中 */
.doc-outline-tick:hover:not(:disabled),
.doc-outline-tick:active:not(:disabled),
.doc-outline-tick:focus-visible:not(:disabled) {
  transform: translateY(-50%);
  box-shadow: none;
}

/*
 * 刻度线本体。
 *
 * `width` 直接用层级变量，由按钮的 `flex-end` 保证右端全部落在同一条竖线上。
 * 留白不足以容纳刻度时交给 flex 的 `flex-shrink` 自动收窄（默认值为 1），
 * 所以不需要额外的 `max-width` —— 线永远不可能越出轨道左缘。
 *
 * 颜色用 `--text-muted`（#857c72）而不是 `--border-strong`：
 * `--border-strong` 是 32% 透明度的暖灰，叠在 #fdfcfa 上实测对比度只有 1.44:1，
 * 1x 屏上几乎看不见 —— 一条「空白」的锚点轨道等于没有导航，用户会以为这里没做。
 * `--text-muted` 是约 4.0:1，达到非文本 UI 控件的最低可辨要求，仍然克制不抢正文。
 */
.doc-outline-bar {
  flex: 0 1 auto;
  width: var(--tick-w, 15px);
  height: 2px;
  border-radius: 999px;
  background: var(--text-muted);
  /*
   * 透明度按层级递减：H1 最实、H3 最淡。
   * 层级既靠长度也靠深浅，一眼就能分出主次，不必去数像素。
   */
  opacity: var(--tick-alpha, 1);
  transition:
    width var(--transition-fast),
    height var(--transition-fast),
    background var(--transition-fast),
    opacity var(--transition-fast);
}

/* 层级基准长度：20 / 15 / 11px，比例约 1 : 0.75 : 0.55；越高级越实 */
.level-1 .doc-outline-bar { --tick-w: 20px; --tick-alpha: 1; }
.level-2 .doc-outline-bar { --tick-w: 15px; --tick-alpha: 0.92; }
.level-3 .doc-outline-bar { --tick-w: 11px; --tick-alpha: 0.85; }

/*
 * hover：颜色加深一档 + 伸长 1px，幅度刻意压到最小。
 *
 * 1px 是「幅度小」的量化落点 —— 在 1x 屏上几乎只能感觉到「线活了一下」，
 * 不会像弹窗一样跳。除此之外不动任何几何（按钮位置、尺寸、线高都不变）。
 *
 * 颜色用一个**介于静止色与当前项之间**的暖灰 #6b6156（约 5.9:1）：
 * hover 的目标只是「比静止时清楚」，但它**不能**盖过当前项（#735535，约 6.7:1），
 * 否则鼠标扫过时会出现「悬浮项比当前项更醒目」的语义反转。
 * 直接用 `--text-secondary`（#5c544a）就会踩到这个坑 —— 它是 7.3:1，比当前项还深。
 *
 * 显式排除 `.active`：当前小节已经是高亮态，若让它也跟着 hover 变长，
 * 就会出现「悬浮项比当前项还长」的语义反转。而且两条规则若靠源码顺序分胜负，
 * 以后任何一次重排都可能悄悄改掉行为 —— 所以在这里写死，不依赖顺序。
 */
.doc-outline-tick:hover:not(.active) .doc-outline-bar,
.doc-outline-tick:focus-visible:not(.active) .doc-outline-bar {
  width: calc(var(--tick-w, 15px) + 1px);
}

.doc-outline-tick:hover .doc-outline-bar {
  background: #6b6156;
  opacity: 1;
}

/*
 * 当前小节：颜色 + 粗细 + 长度三重区分。
 *
 * 颜色必须比普通刻度**更深**，否则「当前项」看起来比邻居还弱，语义就反了。
 * 这里不能用 `--primary-hover`（#9a7d58）：它虽然更「暖」，但亮度更高，
 * 对比度反而低于普通刻度。改用调色板里最深的暖棕 #735535，既明显压过普通刻度，
 * 也仍在主色系里。
 *
 * 长度在**基准长**上加 6px（而不是改成固定长度）：保留三种层级的相对比例，
 * 否则短的 H3 一旦成为当前项，就会看起来比 H1 还长。+6px 也明显大于 hover 的
 * +1px，保证「当前项永远是这列里最长的」。
 */
.doc-outline-tick.active .doc-outline-bar {
  width: calc(var(--tick-w, 15px) + 6px);
  height: 3px;
  background: #735535;
  opacity: 1;
}

/*
 * 悬浮标签：一张小卡片，纵向与刻度居中对齐。
 *
 * 动效只做「淡入 + 横向 2px 归位」，且**不加缩放**：缩放会让标签从文字中心
 * 撑开，观感上比位移更跳。幅度刻意压到最小，鼠标扫过时不会像弹出一样。
 *
 * 省略号交给内部的 `.doc-outline-label-text`（普通块级元素）：标签本身是
 * flex 容器，而 `text-overflow: ellipsis` 在 flex 容器上**不生效**，
 * 长标题只会被硬裁掉、连省略号都不出现。
 */
.doc-outline-label {
  position: absolute;
  left: calc(100% + 0.5rem);
  top: 50%;
  display: flex;
  align-items: center;
  gap: 0.45rem;
  max-width: 16rem;
  padding: 0.28rem 0.6rem 0.28rem 0.28rem;
  border: 1px solid var(--border);
  border-radius: 0.55rem;
  /* 比浮动层用的阴影更收敛：标签是附属提示，不该像弹窗一样浮在正文之上 */
  box-shadow: 0 6px 18px rgba(82, 68, 52, 0.12);
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: 1.5;
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
  transform: translate(-2px, -50%);
  transition: opacity var(--transition-fast), transform var(--transition-fast);
}

/* 层级徽标：让「这是第几级标题」不依赖数刻度长度，一眼可读 */
.doc-outline-label::before {
  content: attr(data-level);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.05rem;
  height: 1.05rem;
  border-radius: 0.28rem;
  background: rgba(184, 149, 106, 0.15);
  color: var(--primary-hover);
  font-size: 9px;
  font-weight: 800;
  letter-spacing: -0.03em;
}

.doc-outline-label-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.doc-outline-tick:hover .doc-outline-label,
.doc-outline-tick:focus-visible .doc-outline-label {
  opacity: 1;
  transform: translate(0, -50%);
}

/* 当前项的标签也换成主色徽标，与刻度的高亮呼应 */
.doc-outline-tick.active .doc-outline-label::before {
  background: rgba(115, 85, 53, 0.14);
  color: #735535;
}
</style>

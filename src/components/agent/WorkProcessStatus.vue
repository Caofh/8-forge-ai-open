<script setup lang="ts">
/**
 * 本轮任务的进行中状态条：「努力工作中… + 耗时 + 模型调用轮数」。
 *
 * ## 为什么单独成一个组件，而不是留在 WorkProcessPanel 里
 *
 * 它原来挂在工作过程卡片内部充当底栏，位置落在卡片 body 的末尾 —— 而卡片下方
 * 还跟着 ask-me 卡片、流式正文、文件改动面板。于是这条状态在视觉上处在「中间偏上」，
 * 任务跑得久、正文一长，用户就看不到它了（反馈原文：文字多的话容易看不到现在的状态）。
 *
 * 因此把它抽出来，由 `ChatMessageList` 渲染在**整轮消息卡片之外、列表最下面**：
 * 卡片只负责过程内容，状态条独立成一条，永远贴在本轮任务的下沿。
 *
 * ## 位置约定
 *
 * 不 sticky：本轮内容始终自动贴底，这条就是最后一行，用户看正文时它一直在视野里。
 * 它也不再和过程面板共用一个盒子，因此过程块再多也顶不掉它
 * （此前它是过程面板的底栏，卡片自身 `overflow: hidden` 让 sticky 实际失效）。
 *
 * ## 为什么这里还要「请确定意图！」，而且它是可点的
 *
 * 模型停在 ask-me 卡片上等你做决定时，本回合并没有结束，状态条仍然显示「努力工作中…」，
 * 但那句话看不出「现在轮到你动手」。卡片本身可能在消息流里被滚到上面去，
 * 因此在本轮的常驻状态条上补一句：整轮最下方的这条永远在视野里，是提醒成本最低的位置。
 *
 * 然而「看得见提醒」不等于「找得到要点的东西」：选择框已经被过程块和正文顶到
 * 上面去了。所以这句话本身是个按钮 —— 点它把视野平滑带回那张卡片（滚动做实现在
 * `ChatMessageList`，它才知道列表里哪张卡在等作答）。
 *
 * ## 两个「干预本轮」的按钮（补充提示词 / 立即结束）
 *
 * 它们都不 abort 这一轮：中断会让已经跑完的工具结果全部作废，用户还得重新描述一遍
 * 需求。因此两者都走「投递箱」——
 *  - 补充提示词：内容在下一次模型调用前追加成一条 user 消息，模型带着新要求继续做；
 *  - 立即结束：下一次模型调用不给工具 + 一条「现在收尾」的指令，模型直接给结论。
 *
 * 状态条是本轮唯一的常驻位置，所以入口放在这里：用户不必先滚到输入框，也不会误以为
 * 「只能等它跑完」。请求是否真的被受理由主进程回执决定（回合可能刚好结束），
 * 所以两个动作都通过 `requestSupplement` / `requestFinish` 两个异步回调交出去，
 * 回执为真才把按钮切到结论态（已加入 / 已请求结束）——不乐观更新，
 * 否则回合刚好结束时用户会以为补充已经生效。
 *
 * ## 补充面板里可以粘贴截图
 *
 * 这一轮正在跑的时候，用户想说的往往是「你把这个地方改错了 / 我要的是这个样子」——
 * 最快的表达方式是截一张图贴进来，而不是再写一段话去描述它。因此补充面板的输入框
 * 支持 Cmd+V 粘贴截图（也支持只贴图不写字）。
 *
 * 截图必须与那句话进**同一条** user 消息：主进程把它作为一个 `TurnSupplement`
 * 存进投递箱，两个协议侧再用 `buildUserSupplementContent` 拼成多模态的
 * `text` + 图片分块。没有截图时那条消息仍然是纯字符串，请求体形状不变。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import ProcessElapsedTimer from '@/components/agent/ProcessElapsedTimer.vue'
import { translateError } from '@/i18n/utils/translate'
import {
  extractClipboardImageFiles,
  readImageFilesAsImageAttachments,
  revokeAttachmentPreviews,
  toMessageAttachments,
  type PendingAttachment,
} from '@/utils/attachments'
import type { MessageAttachment } from '@shared/agents/types'

const props = withDefaults(defineProps<{
  /** 本轮任务开始时间（毫秒时间戳），透传给计时器；0 表示未知。 */
  startedAt?: number
  /** 已发起的模型调用轮数；0 表示还没有数据。 */
  modelRound?: number
  /** 轮数上限；0 表示不限。 */
  modelRoundMax?: number
  /**
   * 本轮正停在 ask-me 卡片上等用户作答（模型没有在推进，卡在用户的决定上）。
   * 为真时在轮次信息后追加「请确定意图！」，把「该你动手了」摆到最显眼的位置。
   */
  awaitingInput?: boolean
  /** 已经为本轮投递过补充提示词（回执成功后的结论态，由上层回填）。 */
  supplemented?: boolean
  /** 已经请求本轮立即结束（回执成功后的结论态，由上层回填）。 */
  finishing?: boolean
  /**
   * 提交一条补充提示词，返回「主进程是否真的把它收进了本轮循环」。
   *
   * 第二个参数是随这条补充一起下发的截图（用户在这个面板里粘贴的）。
   * 用回调而不是 emit：结论态要等异步回执，emit 拿不到返回值，组件就得自己
   * 猜一个乐观状态 —— 而回合可能刚好在这一刻结束，猜错比不显示更糟。
   */
  requestSupplement?: (text: string, images?: MessageAttachment[]) => Promise<boolean>
  /** 请求本轮立即结束，同样返回主进程回执。 */
  requestFinish?: () => Promise<boolean>
}>(), {
  startedAt: 0,
  modelRound: 0,
  modelRoundMax: 0,
  awaitingInput: false,
  supplemented: false,
  finishing: false,
  requestSupplement: undefined,
  requestFinish: undefined,
})

const emit = defineEmits<{
  /** 点「请确定意图！」：把视野带回去那张正在等作答的卡片。 */
  'jump-to-ask': []
}>()

const i18n = useI18n({ useScope: 'global' })
const { t } = i18n

const modelRoundText = computed(() => {
  if (props.modelRound <= 0) return ''
  if (props.modelRoundMax > 0) {
    return t('agent.modelRoundWithMax', { round: props.modelRound, max: props.modelRoundMax })
  }
  return t('agent.modelRound', { round: props.modelRound })
})

/**
 * 补充提示词的输入面板是否展开。
 *
 * 就地展开而不是弹全局对话框：这条状态条本身就在视野里，输入框贴着它出现，
 * 用户不需要先切走视线；而且文本提交后要立刻回到「努力工作中…」的语境里。
 */
const supplementOpen = ref(false)
const supplementText = ref('')
const supplementInput = ref<HTMLTextAreaElement | null>(null)
/**
 * 随这条补充一起发出去的截图。
 *
 * 为什么这里也支持粘贴：这一轮正在跑的时候，用户看到的多半是「模型把某处改错了 /
 * 我要的是这个样子的界面」。此时最快的表达方式是截一张图贴进来，而不是再写一段
 * 描述去形容它。截图与文字一起进**同一条**补充消息（见 TurnSupplement），
 * 模型才能把「这句话」和「这张图」对应起来。
 */
const supplementImages = ref<PendingAttachment[]>([])
/** 正在把剪贴板里的图片读成附件（读盘 + 可能的重新编码）。 */
const supplementPasting = ref(false)
/** 提交中：避免 Enter 连按时重复投递同一句话。 */
const supplementSending = ref(false)
/** 粘贴/读取图片失败时的就地提示：不弹全局 toast，面板本身就在用户视线里。 */
const supplementError = ref('')

const canSubmitSupplement = computed(
  () =>
    (supplementText.value.trim().length > 0 || supplementImages.value.length > 0) &&
    !supplementSending.value &&
    !supplementPasting.value,
)

/** 已点「立即结束」但还在等下一次模型调用：按钮转成等待态，避免连点。 */
const finishPending = computed(() => props.finishing)

watch(supplementOpen, async (open) => {
  if (!open) return
  await nextTick()
  supplementInput.value?.focus()
})

/*
 * 组件卸载（本轮结束 → 上层 `v-if="isPending"` 把整条状态条摘掉）时，
 * 面板里的截图预览要跟着回收，否则它们的 data URL 会随组件实例一起被丢掉引用、
 * 却仍然占着内存 —— 全屏截图动辄几 MB，连跑几轮就明显了。
 */
onBeforeUnmount(() => {
  revokeAttachmentPreviews(supplementImages.value)
})

function openSupplement() {
  if (props.finishing) return
  supplementOpen.value = true
}

function closeSupplement() {
  supplementOpen.value = false
  supplementText.value = ''
  // 收起面板时把预览 URL 一并回收：只影响 blob:（读图失败回退时的形态），
  // data URL 不受影响，已提交的内容也已经拷贝成普通对象，不会被连带清掉。
  revokeAttachmentPreviews(supplementImages.value)
  supplementImages.value = []
  supplementError.value = ''
}

/**
 * 粘贴截图：只认剪贴板里的**图片**，普通文字粘贴保持浏览器默认行为。
 *
 * 不 preventDefault 非图片内容的粘贴，否则用户在这块输入框里粘贴一段文字也会被吞掉。
 */
async function onSupplementPaste(event: ClipboardEvent) {
  const clipboardData = event.clipboardData
  if (!clipboardData) return
  const files = extractClipboardImageFiles(clipboardData)
  if (!files.length) return
  event.preventDefault()
  supplementPasting.value = true
  supplementError.value = ''
  try {
    const picked = await readImageFilesAsImageAttachments(files, supplementImages.value.length)
    if (!picked.length) {
      supplementError.value = t('agent.turnSupplementImageUnreadable')
      return
    }
    supplementImages.value = [...supplementImages.value, ...picked]
  } catch (e) {
    supplementError.value = describeError(e)
  } finally {
    supplementPasting.value = false
  }
}

/** 点缩略图右上角的 ×：撤掉一张截图，同时回收它的 blob 预览。 */
function removeSupplementImage(id: string) {
  const target = supplementImages.value.find((item) => item.id === id)
  if (target) revokeAttachmentPreviews([target])
  supplementImages.value = supplementImages.value.filter((item) => item.id !== id)
}

function describeError(e: unknown) {
  const raw = e instanceof Error ? e.message : String(e)
  // 附件错误走 i18n key（`agent.errors.*`），这里复用全局的 translateError，
  // 与其它附件入口的报错文案保持一致。
  return translateError(i18n, raw)
}

async function submitSupplement() {
  if (!canSubmitSupplement.value) return
  const text = supplementText.value.trim()
  /*
   * 只贴了截图、没写字也允许提交：截图本身就是这条补充的全部内容。
   * 附件要转成普通对象再过 IPC —— 直接把响应式 proxy 塞进 invoke 会结构化克隆失败。
   */
  const images = toMessageAttachments(supplementImages.value)
  supplementSending.value = true
  try {
    const accepted = (await props.requestSupplement?.(text, images)) ?? false
    /*
     * 只有主进程确认「已放进本轮循环」才收起输入框并清空：
     * 回合刚好结束时输入要留着，用户可以直接改发一条正常消息，
     * 而不是发现自己写的那段话凭空消失。
     */
    if (accepted) closeSupplement()
  } finally {
    supplementSending.value = false
  }
}

function onSupplementKeydown(event: KeyboardEvent) {
  // Enter 提交、Shift+Enter 换行：与主输入框一致，用户不用学第二套操作。
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void submitSupplement()
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    closeSupplement()
  }
}

async function requestFinishNow() {
  if (props.finishing) return
  // 输入面板开着时点「立即结束」：用户显然不要那句补充了，一并收起，避免残留半句话。
  closeSupplement()
  await props.requestFinish?.()
}
</script>

<template>
  <div class="work-process-status-wrap">
    <!--
      补充提示词输入面板：贴在状态条上方，不遮挡下面正在滚动的正文。
      收起状态下完全不渲染（不留空盒子），状态条的高度与之前一致。
    -->
    <div v-if="supplementOpen" class="work-process-supplement">
      <textarea
        ref="supplementInput"
        v-model="supplementText"
        class="work-process-supplement-input"
        rows="2"
        :placeholder="t('agent.turnSupplementPlaceholder')"
        @keydown="onSupplementKeydown"
        @paste="onSupplementPaste"
      />
      <!--
        已粘贴的截图：缩略图条。与主输入框的附件预览同一种视觉语言（小图 + 右上角 ×），
        用户不用为这里学第二套操作。图片在 32%~ 宽度内等比缩略，长条截图也不会顶高面板。
      -->
      <div v-if="supplementImages.length" class="work-process-supplement-images">
        <div
          v-for="item in supplementImages"
          :key="item.id"
          class="work-process-supplement-image"
        >
          <img :src="item.previewUrl" :alt="item.name" />
          <button
            type="button"
            class="work-process-supplement-image-remove"
            :title="t('agent.removeAttachment')"
            :aria-label="t('agent.removeAttachment')"
            @click="removeSupplementImage(item.id)"
          >
            ×
          </button>
        </div>
      </div>
      <p v-if="supplementError" class="work-process-supplement-error">{{ supplementError }}</p>
      <div class="work-process-supplement-actions">
        <span class="work-process-supplement-hint">
          {{ supplementPasting ? t('agent.turnSupplementPasting') : t('agent.turnSupplementHint') }}
        </span>
        <button
          type="button"
          class="work-process-supplement-btn"
          @click="closeSupplement"
        >
          {{ t('agent.turnSupplementCancel') }}
        </button>
        <button
          type="button"
          class="work-process-supplement-btn is-primary"
          :disabled="!canSubmitSupplement"
          @click="submitSupplement"
        >
          {{ t('agent.turnSupplementSubmit') }}
        </button>
      </div>
    </div>

    <div class="work-process-status-row">
      <div
        class="work-process-status"
        :class="{ 'is-awaiting-input': awaitingInput }"
        aria-live="polite"
      >
        <span class="work-process-status-spinner" aria-hidden="true" />
        <span>{{ t('agent.processFooterInProgress') }}</span>
        <!--
          本轮对话耗时：抽成独立子组件，让每秒一次的自增只重渲染它自己的文本节点。
          计时起点由上层按「哪一轮任务」给出，因此切换 session 再切回来不会从 0 重算。
        -->
        <ProcessElapsedTimer :started-at="startedAt" />
        <span v-if="modelRoundText" class="work-process-status-round">{{ modelRoundText }}</span>
        <!--
          「请确定意图！」：轮次信息**之后**追加，紧挨着它 ——
          前面那几个片段读的是「它跑了多久、跑到第几轮」，这句读的是「现在该你动手了」，
          两者连在一行才不会让人以为模型还在自己往前跑。

          它是个按钮：提醒只说「该你了」，而真正要点的选择框往往已经被上面的过程块
          和正文顶出视野，所以点这句话直接把视野带回那张卡（平滑滚动，见 ChatMessageList）。
        -->
        <button
          v-if="awaitingInput"
          type="button"
          class="work-process-status-intent"
          :title="t('agent.processAwaitingIntentJump')"
          @click="emit('jump-to-ask')"
        >
          <span>{{ t('agent.processAwaitingIntent') }}</span>
          <svg class="work-process-status-intent-arrow" viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M8 12.5V4.2M4.4 7.6 8 4l3.6 3.6"
            />
          </svg>
        </button>
      </div>

      <!--
        两个「干预本轮」的入口：补充提示词（继续做，只加要求）、立即结束（收尾给结论）。
        都不中断这一轮，因此不会作废已经跑完的工具结果。

        它们排在状态药丸**之外**（同一行的右侧），而不是塞进药丸里：
        药丸读的是「这一轮跑到哪了」，是只读的陈述；这两个是可点的操作，
        混在一起按钮的可点感会被削弱。
      -->
      <span class="work-process-status-actions">
        <button
          type="button"
          class="work-process-status-action"
          :class="{ 'is-active': supplemented }"
          :disabled="finishPending"
          :title="t('agent.turnSupplementActionHint')"
          @click="openSupplement"
        >
          {{ t('agent.turnSupplementAction') }}
        </button>
        <button
          type="button"
          class="work-process-status-action is-finish"
          :class="{ 'is-pending': finishPending }"
          :disabled="finishPending"
          :title="t('agent.turnFinishActionHint')"
          @click="requestFinishNow"
        >
          {{ finishPending ? t('agent.turnFinishActionPending') : t('agent.turnFinishAction') }}
        </button>
      </span>
    </div>
  </div>
</template>

<style scoped>
/*
 * 状态条与其上的补充面板共用一个纵向容器：
 * 面板展开时把状态条往下顶，而不是浮在上面盖住正文（消息列表本来就是贴底的，
 * 一旦有浮层，正文最后几行会被挡住，用户看不到模型刚写完的那句话）。
 */
.work-process-status-wrap {
  align-self: flex-start;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  width: 100%;
  max-width: 100%;
  /* 往上挪一点，抵消消息列表的 gap，让它贴在本轮卡片下沿而不是隔开一大截。 */
  margin-top: -0.5rem;
}

/*
 * 一行两块：左边是只读的状态药丸，右边是两个干预按钮。
 *
 * 用 flex + 换行而不是绝对定位：窄面板（并行卡 / 侧栏子会话）里一行排不下时，
 * 按钮整体掉到下一行，仍然可点，也不会被右边裁掉。
 */
.work-process-status-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4rem 0.5rem;
  width: 100%;
}

/*
 * 卡片之外的独立状态条：整轮消息卡片**之下**的一行，左对齐。
 *
 * 不 sticky：本轮内容始终在自动贴底，这条就是「最后一行」，
 * 用户看正文的同时它一直在视野里；也不再和过程面板共用一个盒子，
 * 因此过程块再多也不会把它顶出屏幕。
 */
.work-process-status {
  align-self: flex-start;
  display: flex;
  align-items: center;
  /* 窄面板（并行/侧栏子会话）里一条排不下时换行，而不是把状态挤出可视区。 */
  flex-wrap: wrap;
  gap: 0.45rem;
  row-gap: 0.3rem;
  width: fit-content;
  max-width: 100%;
  padding: 0.4rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.3);
  border-radius: 0.45rem;
  background: rgba(248, 240, 230, 0.97);
  color: var(--text-muted);
  font-family: var(--font-ui);
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  box-shadow: 0 4px 12px rgba(91, 63, 37, 0.07);
}

/*
 * 停在提问上等作答时，整条状态也换成提醒色：
 * 此时模型没有在推进，「努力工作中…」若还是原来的灰调，容易被当成「还在自己跑」。
 * 只改边框与底色，不换布局，避免这一行的高度变化引起消息列表跳动。
 */
.work-process-status.is-awaiting-input {
  border-color: rgba(211, 122, 45, 0.45);
  background: rgba(255, 245, 233, 0.97);
}

/*
 * 动画只以「本轮是否还在进行」为准：
 * 本组件的挂载与卸载由上层 `v-if="isPending"` 决定，本轮一结束整条状态条就消失了，
 * 因此这里不需要（也不应该有）任何「按内容形态关掉动画」的降级规则 ——
 * 只要还看得见这条状态，圆圈就必须一直转、计时器就必须一直在呼吸，
 * 否则用户会误判成「停了 / 卡住了」（此前按「正文非空」关动画，正文一出现
 * 圆圈就在工具等待阶段一直静止，正是这个误判的来源）。
 */

.work-process-status-round {
  margin-left: 0.35rem;
  padding: 0.12rem 0.5rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary);
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

/*
 * 「请确定意图！」：和「第几轮」同一行，但视觉上要比它更响 ——
 * 轮次是背景信息，这句是当下唯一要做的事。
 * 用实心色块而不是描边，是因为下方正文/卡片都是浅色块，描边会被吃掉。
 *
 * 它是个真按钮（点击滚回选择框），因此补上 pointer / hover / focus-visible：
 * 光靠脉冲动画不足以表达「这里能点」。
 */
.work-process-status-intent {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  margin-left: 0.35rem;
  padding: 0.12rem 0.55rem;
  border: 1px solid rgba(211, 122, 45, 0.28);
  border-radius: 999px;
  background: rgba(211, 122, 45, 0.14);
  color: #b4600f;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.16s ease, border-color 0.16s ease, transform 0.16s ease;
  animation: status-intent-pulse 1.6s ease-in-out infinite;
}

.work-process-status-intent:hover {
  background: rgba(211, 122, 45, 0.24);
  border-color: rgba(211, 122, 45, 0.5);
}

.work-process-status-intent:active {
  transform: translateY(1px);
}

.work-process-status-intent:focus-visible {
  outline: 2px solid rgba(211, 122, 45, 0.65);
  outline-offset: 2px;
}

/* 小箭头：明示「点了会往上走」，不必额外写字。 */
.work-process-status-intent-arrow {
  flex-shrink: 0;
  width: 0.72rem;
  height: 0.72rem;
  opacity: 0.85;
}

/*
 * 两个干预按钮：描边胶囊，与「请确定意图！」的实心块区分开 ——
 * 那是「现在必须做」，这两个是「你可以随时插手」，权重不同。
 * 紧跟在状态药丸右侧（不属于药丸内部），因此药丸的浅底不会盖住按钮。
 */
.work-process-status-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding-left: 0.2rem;
}

.work-process-status-action {
  padding: 0.12rem 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.42);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--primary);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
}

.work-process-status-action:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.2);
  border-color: rgba(184, 149, 106, 0.68);
  transform: none;
}

.work-process-status-action:active:not(:disabled) {
  transform: translateY(1px);
}

.work-process-status-action:focus-visible {
  outline: 2px solid rgba(184, 149, 106, 0.6);
  outline-offset: 2px;
}

/* 已经补充过一次：保持一层浅底，让用户看得出「我这句已经交上去了」。 */
.work-process-status-action.is-active {
  background: rgba(90, 141, 106, 0.16);
  border-color: rgba(90, 141, 106, 0.45);
  color: #3f6b4f;
}

/* 「立即结束」是终局动作，用暖色描边把它与「补充提示词」区分开。 */
.work-process-status-action.is-finish {
  border-color: rgba(211, 122, 45, 0.42);
  color: #b4600f;
}

.work-process-status-action.is-finish:hover:not(:disabled) {
  background: rgba(211, 122, 45, 0.18);
  border-color: rgba(211, 122, 45, 0.68);
}

.work-process-status-action:disabled {
  cursor: default;
  opacity: 0.75;
}

/* 已请求结束：转成中性等待态，不再用「可点」的暖色。 */
.work-process-status-action.is-pending {
  border-color: rgba(184, 149, 106, 0.3);
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-muted);
}

/*
 * 补充提示词面板：整行铺开、与状态条同宽同调，视觉上属于这条状态而不是一个浮窗。
 */
.work-process-supplement {
  align-self: stretch;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding: 0.55rem 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.34);
  border-radius: 0.45rem;
  background: rgba(252, 248, 242, 0.98);
  box-shadow: 0 6px 16px rgba(91, 63, 37, 0.08);
}

.work-process-supplement-input {
  width: 100%;
  min-height: 3.1rem;
  max-height: 8rem;
  padding: 0.4rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 0.35rem;
  background: #fff;
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 12.5px;
  line-height: 1.5;
  resize: vertical;
}

.work-process-supplement-input:focus-visible {
  outline: 2px solid rgba(184, 149, 106, 0.5);
  outline-offset: 1px;
}

.work-process-supplement-actions {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.work-process-supplement-hint {
  margin-right: auto;
  color: var(--text-muted);
  font-family: var(--font-ui);
  font-size: 11px;
  letter-spacing: 0.02em;
}

/*
 * 已粘贴截图的缩略图条。
 *
 * 高度固定、图片 `object-fit: cover` 裁成正方形：截图常是超宽条（一个 3000×200 的
 * 报错横幅），按原比例铺开会把面板顶得很高；方形缩略图让面板高度可预期，
 * 点开看大图的能力本来也不需要在这里提供（这是「确认贴对了没有」，不是看图）。
 */
.work-process-supplement-images {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.work-process-supplement-image {
  position: relative;
  width: 3rem;
  height: 3rem;
  border: 1px solid rgba(184, 149, 106, 0.35);
  border-radius: 0.35rem;
  background: #fff;
  overflow: hidden;
}

.work-process-supplement-image img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/* 删除角标：默认半透明，hover 变实心，避免小图上被误当成装饰。 */
.work-process-supplement-image-remove {
  position: absolute;
  top: 0.05rem;
  right: 0.05rem;
  width: 1rem;
  height: 1rem;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: rgba(60, 42, 26, 0.62);
  color: #fff;
  font-family: inherit;
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  opacity: 0.85;
  transition: opacity 0.16s ease, background-color 0.16s ease;
}

.work-process-supplement-image-remove:hover {
  opacity: 1;
  background: rgba(60, 42, 26, 0.85);
}

/* 粘贴失败的就地提示：用暖色小字，不占按钮位置，也不弹全局 toast。 */
.work-process-supplement-error {
  margin: 0;
  color: #b4600f;
  font-family: var(--font-ui);
  font-size: 11.5px;
  line-height: 1.4;
}

.work-process-supplement-btn {
  padding: 0.16rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.4);
  border-radius: 0.3rem;
  background: #fff;
  color: var(--text-muted);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
  transition: background-color 0.16s ease, border-color 0.16s ease;
}

.work-process-supplement-btn:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.14);
}

.work-process-supplement-btn.is-primary {
  border-color: rgba(184, 149, 106, 0.55);
  background: var(--primary);
  color: #fff;
}

.work-process-supplement-btn.is-primary:hover:not(:disabled) {
  background: var(--primary-strong, var(--primary));
}

.work-process-supplement-btn:disabled {
  cursor: default;
  opacity: 0.5;
}

@keyframes status-intent-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.62; }
}

.work-process-status-spinner {
  flex-shrink: 0;
  width: 0.82rem;
  height: 0.82rem;
  border: 2px solid rgba(184, 149, 106, 0.22);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: status-spin 0.75s linear infinite;
}

@keyframes status-spin {
  to { transform: rotate(360deg); }
}

/* 减弱动态偏好下停掉一切装饰动画（含脉冲与转圈），只靠颜色区分状态。 */
@media (prefers-reduced-motion: reduce) {
  .work-process-status-intent,
  .work-process-status-spinner {
    animation: none;
  }
}
</style>

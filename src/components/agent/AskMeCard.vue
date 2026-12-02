<script setup lang="ts">
/**
 * 「ask-me」提问卡片。
 *
 * 模型在一次工具循环中停下来问用户时，这次工具调用的参数（已是归一化过的
 * `AgentAskRequest`）就交给这里渲染：问题 + 若干按钮 + 一行自由输入。
 *
 * ── 三种状态，全部由这一个组件表达 ────────────────────────────────────────
 * - `awaiting`：工具调用还在等（`tool_call_started` 之后、`tool_call_finished` 之前），
 *   按钮可点、输入可编辑。点按钮**立即**回传答案；自定义输入必须再点「确定」——
 *   这是需求里明确区分的两种交互：按钮是明确的一次选择，文字可能还没写完。
 * - `answered`：已经作答（点过按钮、或点过确定、或历史会话回放），
 *   此时高亮被选中的那一项，其余按钮禁用。
 * - `cancelled`：用户没答（超时 / 中断 / 页面关掉），只显示一句「未作答」。
 *
 * ── 为什么答案直接在这里发 IPC ────────────────────────────────────────────
 * 卡片出现在主会话、并行子会话、侧栏子会话三种消息列表里（都由 `ChatMessageList`
 * 渲染）。若把「点按钮」一路 emit 回 `AgentPanel`，这三条链路都要各接一遍，
 * 漏一条就会表现为「按钮点了没反应」。答案本身是「回这个 toolCallId」的纯数据，
 * 与宿主无关，因此这里直接走 `bridge.agent.resolveAsk`。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import type { AgentAskAnswer, AgentAskRequest } from '@shared/agents/ask-user'
import type { AskCardState } from '@/utils/ask-cards'

const props = withDefaults(defineProps<{
  request: AgentAskRequest
  state: AskCardState
  answer?: AgentAskAnswer
  /**
   * 超时之后这张卡还能不能点 —— 由宿主按「卡片下面有没有更新的对话」判定。
   *
   * 超时那一刻卡片是会话里最后一屏内容，用户随时可以回来补选；可一旦他
   * 没点卡片、而是自己又发了一句话（或某个回合已经跑起来了），这张卡就成了
   * **历史里的一句提问**，再让按钮可点会误导：点下去等于把几十条消息之前的问题
   * 又翻出来接上，模型看到的上下文与用户当下的意图完全对不上。
   * 因此只在「它仍是会话末尾、且没有回合在跑」时才允许补选。
   *
   * 默认 `false`（不开放补选）：宿主必须显式确认「它是末尾」才开放，
   * 将来新增渲染入口时漏传这一项，最坏也只是少一个补选入口，而不是让历史卡片
   * 突然又能点。
   */
  expiredActionable?: boolean
}>(), {
  expiredActionable: false,
})

/**
 * 「这张卡已经等超时了，用户现在点了某个选项」。
 *
 * 与 `bridge.agent.resolveAsk` 是两条不同的路：那条是「主进程还在等这次调用」时
 * 的作答回包；超时之后主进程早已收工（本回合已结束），没有任何等待中的调用可回。
 * 因此这里改成向上抛一个事件，由宿主把用户的选择当成**一条新消息**发出去，
 * 模型在下一回合接着把功能做完。
 */
const emit = defineEmits<{
  continue: [text: string]
}>()

const { t } = useI18n({ useScope: 'global' })

/**
 * 本地「已提交」标记 + 本地点下的答案。
 *
 * 点下按钮到主进程把 `tool_call_finished` 推回来之间有几十毫秒（模型还要继续跑，
 * 期间卡片仍挂在「进行中」的块上），若只信 `state` 会出现「点了没反应 → 又点一次」
 * 的错觉。这里把本地答案先当作已作答来画，等真正的块状态回来后再以块数据为准
 *（那时两者内容一致，视觉上不会跳）。
 */
const submitted = ref(false)
const localAnswer = ref<AgentAskAnswer | undefined>(undefined)
const customText = ref('')
const composing = ref(false)

const effectiveAnswer = computed(() => props.answer ?? localAnswer.value)

/**
 * 已经等超时（本回合结束）。是否**还能**点，取决于 `expiredActionable`：
 * 卡片仍是会话末尾时点下去会作为一条新消息继续；而用户自己又发了话之后，
 * 这张卡已经是历史，不再给补选入口。
 *
 * 只在 `expired` 状态下成立 —— `cancelled`（用户中止 / 上下文不可用）是真的作废，
 * 再点也没有意义，保持禁用。
 */
const expired = computed(() => props.state === 'expired')

/** 超时且会话已经往下走了：卡片只作展示，不再接受补选。 */
const expiredClosed = computed(() => expired.value && !props.expiredActionable)

/** 本地先答过就按「已作答」画，不必等主进程把工具结果推回来。 */
const effectiveState = computed<AskCardState>(() => (
  submitted.value && props.state === 'awaiting' ? 'answered' : props.state
))

const interactive = computed(() => (
  (props.state === 'awaiting' || (expired.value && props.expiredActionable)) && !submitted.value
))

/** 已选中的选项 id：按钮回答时来自答案，历史回放时来自解析出来的答案。 */
const chosenOptionId = computed(() => {
  const answer = effectiveAnswer.value
  return answer?.kind === 'option' ? answer.optionId : ''
})

const chosenCustomText = computed(() => {
  const answer = effectiveAnswer.value
  return answer?.kind === 'custom' ? answer.text : ''
})

/**
 * 已经点了按钮（而不是答文字）时收起输入框：选择已明确，留着空输入框
 * 只会让人以为还能改。`submitted` 也要看，因为点下到块状态更新之间 answer 还是本地的。
 */
const hideCustomInput = computed(() => (
  effectiveAnswer.value?.kind === 'option' && !!chosenOptionId.value
))

const customPlaceholder = computed(() => (
  props.request.customPlaceholder || t('agent.askCustomPlaceholder')
))

const footerText = computed(() => {
  if (effectiveState.value === 'awaiting') return t('agent.askWaiting')
  if (effectiveState.value === 'answered') return t('agent.askAnswered')
  const reason = effectiveAnswer.value?.kind === 'cancelled' ? effectiveAnswer.value.reason : ''
  if (reason === 'timeout') return t('agent.askCancelledTimeout')
  if (reason === 'aborted') return t('agent.askCancelledAborted')
  /*
   * 用户在状态条上点了「立即结束」：这张卡是被**主动收掉**的，不是没人管。
   * 不写清楚的话，卡片上那句「未作答，已跳过」会让人以为自己的提问被系统丢了。
   */
  if (reason === 'dismissed') return t('agent.askCancelledDismissed')
  return t('agent.askCancelled')
})

/**
 * 超时且用户还没补选、且这张卡仍是会话末尾时，底部的补充说明（告诉用户「现在点还来得及」）。
 *
 * 补选之后 `submitted` 为真、卡片切到已作答态，这句话就该消失 —— 否则会与
 * 「已提交你的选择」并列，看起来像还没生效。会话已经往下走了（`expiredClosed`）
 * 也一样不再提示：那时按钮已经禁用，再说「仍可点选」就是自相矛盾。
 */
const expiredHint = computed(() => (
  expired.value && props.expiredActionable && !submitted.value && !hideCustomInput.value
))

/**
 * 超时后点选项要发出去的那句话。
 *
 * 刻意写成「用户原话 + 上下文指路」：新回合里模型看到的历史只有 assistant 正文
 * （工具调用块不进入上下文），因此必须把「这是刚才那张卡的第几项」说清楚，
 * 否则它只看到一句「我选第一种」，无法对应到具体是哪次提问。
 */
function continueText(label: string, description?: string, optionId?: string) {
  const index = optionId ? Number(optionId) : 0
  const prefix = Number.isFinite(index) && index > 0
    ? t('agent.askContinueOption', { index })
    : t('agent.askContinueCustom')
  const body = `${prefix}${label}`
  return description ? `${body}\n\n${description}` : body
}

function send(answer: AgentAskAnswer) {
  if (!interactive.value) return
  localAnswer.value = answer
  submitted.value = true
  /*
   * 超时之后主进程已经没有等待中的调用了（本回合已结束），回包不会有接收方。
   * 改为把选择抛给宿主当一条新消息发出去，下一回合接着做完。
   */
  if (expired.value) {
    const text = answer.kind === 'option'
      ? continueText(answer.label, answer.description, answer.optionId)
      : answer.kind === 'custom'
        ? answer.text
        : ''
    if (text) emit('continue', text)
    return
  }
  bridge.agent.resolveAsk(props.request.id, answer)
}

function chooseOption(optionId: string) {
  if (!interactive.value) return
  const option = props.request.options.find((item) => item.id === optionId)
  if (!option) return
  send({
    kind: 'option',
    optionId: option.id,
    label: option.label,
    ...(option.description ? { description: option.description } : {}),
  })
}

function confirmCustom() {
  const text = customText.value.trim()
  if (!interactive.value || !text) return
  send({ kind: 'custom', text })
}

/**
 * Enter 提交自定义输入。
 *
 * 输入法组字期间的 Enter 是「确认候选词」而不是「提交」，因此必须用
 * `composing` 挡掉，否则中文用户每选一次词就会把半句话发出去。
 */
function handleCustomKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey) return
  if (composing.value || event.isComposing) return
  event.preventDefault()
  confirmCustom()
}

/** 卡片内容换了（同一位置出现了新问题）时，清掉上一张的本地状态。 */
watch(() => props.request.id, () => {
  submitted.value = false
  localAnswer.value = undefined
  customText.value = ''
})
</script>

<template>
  <section
    class="ask-card"
    :class="[`is-${effectiveState}`, { 'is-interactive': interactive }]"
    :aria-label="t('agent.askCardLabel')"
  >
    <header class="ask-card-head">
      <span class="ask-card-icon" aria-hidden="true">
        <svg viewBox="0 0 16 16" fill="none">
          <path
            d="M8 1.9c-3.1 0-5.6 2.1-5.6 4.7 0 1.4.7 2.6 1.9 3.5v2.3l2-1.1c.5.1 1.1.2 1.7.2 3.1 0 5.6-2.1 5.6-4.9S11.1 1.9 8 1.9Z"
            stroke="currentColor"
            stroke-width="1.25"
            stroke-linejoin="round"
          />
          <path
            d="M6.6 6.4a1.45 1.45 0 1 1 1.9 1.4c-.3.1-.5.4-.5.8v.4"
            stroke="currentColor"
            stroke-width="1.25"
            stroke-linecap="round"
          />
          <circle cx="8" cy="10.9" r="0.75" fill="currentColor" />
        </svg>
      </span>
      <p class="ask-card-question">{{ request.question }}</p>
    </header>

    <p v-if="request.detail" class="ask-card-detail">{{ request.detail }}</p>

    <ol v-if="request.options.length" class="ask-options">
      <li
        v-for="(option, index) in request.options"
        :key="option.id"
      >
        <!--
          按钮而不是 li 上的 click：整行可点、可聚焦、可用键盘选择，
          同时 `disabled` 能一次性表达「已经答过 / 正在提交」。
        -->
        <button
          type="button"
          class="ask-option"
          :class="{ 'is-chosen': chosenOptionId === option.id }"
          :disabled="!interactive"
          @click.stop="chooseOption(option.id)"
        >
          <span class="ask-option-index" aria-hidden="true">
            {{ chosenOptionId === option.id ? '✓' : index + 1 }}
          </span>
          <span class="ask-option-body">
            <span class="ask-option-label">
              {{ option.label }}
              <span v-if="option.recommended" class="ask-option-badge">
                {{ t('agent.askRecommended') }}
              </span>
            </span>
            <span v-if="option.description" class="ask-option-desc">{{ option.description }}</span>
          </span>
        </button>
      </li>
    </ol>

    <!--
      自由输入区：还在「等」或「答了文字」时保留；点过按钮或未作答则收起。
      点过按钮后收起是因为选择已经明确，留个空输入框只会让人以为还能改。
      超时且会话已经往下走（`expiredClosed`）时同样收起：这张卡不再接受补选，
      留一个禁用的输入框只会让人以为还能填。
    -->
    <div
      v-if="request.allowCustomInput && effectiveState !== 'cancelled' && !hideCustomInput && !expiredClosed"
      class="ask-custom"
    >
      <template v-if="effectiveState === 'answered' && chosenCustomText">
        <div class="ask-custom-done">
          <span class="ask-custom-done-label">{{ t('agent.askCustomAnswer') }}</span>
          <span class="ask-custom-done-text">{{ chosenCustomText }}</span>
        </div>
      </template>
      <template v-else>
        <span class="ask-custom-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none">
            <path
              d="M11.2 2.4a1.2 1.2 0 0 1 1.7 0l.7.7a1.2 1.2 0 0 1 0 1.7l-6.9 6.9-2.7.7.7-2.7 6.5-7.3Z"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linejoin="round"
            />
            <path
              d="m9.9 3.7 2.4 2.4"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linecap="round"
            />
          </svg>
        </span>
        <textarea
          v-model="customText"
          class="ask-custom-input"
          rows="1"
          :placeholder="customPlaceholder"
          :disabled="!interactive"
          @keydown="handleCustomKeydown"
          @compositionstart="composing = true"
          @compositionend="composing = false"
        />
        <button
          type="button"
          class="ask-custom-send"
          :disabled="!interactive || !customText.trim()"
          :aria-label="t('agent.askCustomConfirm')"
          :title="t('agent.askCustomConfirm')"
          @click.stop="confirmCustom"
        >
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M8 12.6V3.6M8 3.6 4.4 7.2M8 3.6l3.6 3.6"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
      </template>
    </div>

    <footer class="ask-card-foot" :class="{ waiting: effectiveState === 'awaiting' }">
      <span v-if="effectiveState === 'awaiting'" class="ask-card-foot-spinner" aria-hidden="true" />
      <span v-else class="ask-card-foot-mark" aria-hidden="true">{{ effectiveState === 'answered' ? '✓' : '–' }}</span>
      <span>{{ footerText }}</span>
    </footer>

    <!--
      超时之后补一句「现在点还来得及」：底部只写「已结束本回合」会让用户以为这张卡
      彻底作废，而实际上选项仍可点、点了就会作为新消息继续。
    -->
    <p v-if="expiredHint" class="ask-card-expired-hint">
      {{ t('agent.askExpiredHint') }}
    </p>
    <!--
      会话已经往下走之后反过来要点明「这张卡不再可点」：否则用户看到按钮是灰的，
      会以为是 bug。同时指路「直接在输入框里说」，那才是现在正确的做法。
    -->
    <p v-else-if="expiredClosed && !submitted" class="ask-card-expired-hint">
      {{ t('agent.askExpiredClosedHint') }}
    </p>
  </section>
</template>

<style scoped>
.ask-card {
  margin: 0.55rem 0 0.85rem;
  padding: 0.95rem 1rem 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.32);
  border-radius: 0.75rem;
  background: #fffdfa;
  box-shadow: 0 6px 18px rgba(58, 54, 50, 0.06);
}

.ask-card.is-interactive {
  border-color: rgba(184, 149, 106, 0.55);
}

.ask-card-head {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
}

.ask-card-icon {
  display: inline-flex;
  flex-shrink: 0;
  margin-top: 1px;
  color: var(--primary);
}

.ask-card-icon svg {
  width: 15px;
  height: 15px;
}

.ask-card-question {
  flex: 1;
  min-width: 0;
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.ask-card-detail {
  margin: 0.45rem 0 0 1.55rem;
  color: var(--text-secondary);
  font-family: var(--font-ui);
  font-size: 12.5px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}

.ask-options {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin: 0.75rem 0 0;
  padding: 0;
  list-style: none;
}

.ask-option {
  display: flex;
  align-items: flex-start;
  gap: 0.6rem;
  width: 100%;
  padding: 0.5rem 0.6rem;
  border: 1px solid transparent;
  border-radius: 0.5rem;
  background: transparent;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.ask-option:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.35);
  background: rgba(184, 149, 106, 0.07);
}

/* 已作答后按钮仍要能看清，只是不再可点：保留文字色、去掉手型。 */
.ask-option:disabled {
  cursor: default;
}

.ask-option.is-chosen {
  border-color: rgba(184, 149, 106, 0.5);
  background: rgba(184, 149, 106, 0.1);
}

.ask-option-index {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  margin-top: 1px;
  border: 1px solid rgba(158, 142, 122, 0.4);
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.9);
  color: var(--text-muted);
  font-family: var(--font-ui);
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
}

.ask-option.is-chosen .ask-option-index {
  border-color: transparent;
  background: linear-gradient(145deg, #c9a97a 0%, #b8956a 55%, #a68458 100%);
  color: #fff;
}

.ask-option-body {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
}

.ask-option-label {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
}

.ask-option-badge {
  flex-shrink: 0;
  padding: 0 0.32rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.5;
}

.ask-option-desc {
  color: var(--text-secondary);
  font-family: var(--font-ui);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.ask-custom {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  margin-top: 0.6rem;
  padding: 0.35rem 0.4rem 0.35rem 0.55rem;
  border: 1px solid rgba(158, 142, 122, 0.28);
  border-radius: 0.6rem;
  background: rgba(255, 255, 255, 0.85);
}

.ask-custom:focus-within {
  border-color: rgba(184, 149, 106, 0.55);
}

.ask-custom-icon {
  display: inline-flex;
  flex-shrink: 0;
  color: var(--text-muted);
}

.ask-custom-icon svg {
  width: 14px;
  height: 14px;
}

.ask-custom-input {
  flex: 1;
  min-width: 0;
  min-height: 1.6rem;
  max-height: 8rem;
  padding: 0.15rem 0;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: 13px;
  line-height: 1.55;
  resize: none;
  outline: none;
}

.ask-custom-input::placeholder {
  color: var(--text-muted);
}

.ask-custom-send {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  /* 全局 button 的 `padding: 0.5em 1em` 会把 24px 圆的内容区撑成 0 宽，
     14px 的图标被挤成一条线；这里必须显式归零。 */
  padding: 0;
  border: none;
  border-radius: 50%;
  background: linear-gradient(145deg, #c9a97a 0%, #b8956a 55%, #a68458 100%);
  color: #fff;
  box-shadow: none;
  cursor: pointer;
  transition: background 0.15s ease;
}

/*
 * 悬停 / 按下：必须在这里重新声明 `color`。
 * 全局 `button:hover:not(:disabled)` 会把文字色改成 --primary-hover（棕色），
 * 权重高于本文件的 `color: #fff`，结果是白箭头变成棕色、与金色底同色系而「看不见」。
 */
.ask-custom-send:hover:not(:disabled) {
  background: linear-gradient(145deg, #c3a273 0%, #b1915f 55%, #9d7c50 100%);
  color: #fff;
  box-shadow: none;
  transform: none;
}

.ask-custom-send:active:not(:disabled) {
  transform: scale(0.94);
  box-shadow: none;
}

/*
 * 禁用态（还没输入内容）：底色变浅后白图标就没对比度了，改用静音色的实心箭头；
 * 同时抵消全局 `button:disabled` 的 0.48 透明度，否则叠在浅底上依然看不见。
 */
.ask-custom-send:disabled {
  background: rgba(158, 142, 122, 0.22);
  color: var(--text-muted);
  opacity: 1;
  cursor: default;
  box-shadow: none;
}

.ask-custom-send svg {
  flex-shrink: 0;
  width: 14px;
  height: 14px;
}

.ask-custom-done {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  padding: 0.1rem 0;
  font-family: var(--font-ui);
  font-size: 13px;
}

.ask-custom-done-label {
  flex-shrink: 0;
  color: var(--text-muted);
  font-size: 12px;
}

.ask-custom-done-text {
  color: var(--text-heading);
  white-space: pre-wrap;
  word-break: break-word;
}

.ask-card-foot {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin-top: 0.55rem;
  color: var(--text-muted);
  font-family: var(--font-ui);
  font-size: 11.5px;
}

.ask-card-foot.waiting {
  color: var(--primary);
}

.ask-card-foot-spinner {
  width: 9px;
  height: 9px;
  border: 1.4px solid rgba(184, 149, 106, 0.3);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: ask-card-spin 0.9s linear infinite;
}

.ask-card-foot-mark {
  font-size: 11px;
  line-height: 1;
}

.ask-card-expired-hint {
  margin: 0.35rem 0 0;
  color: var(--text-muted);
  font-family: var(--font-ui);
  font-size: 11.5px;
  line-height: 1.5;
}

@keyframes ask-card-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ask-card-foot-spinner {
    animation: none;
  }
}
</style>

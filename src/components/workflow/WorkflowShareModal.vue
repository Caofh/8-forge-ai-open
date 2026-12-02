<script setup lang="ts">
/**
 * 「工作流分享」弹窗（两个模式共用一个弹窗，不做成两个组件）。
 *
 *  - `mode = 'send'`：展示当前工作流的分享秘钥，可复制、可重置、可把最新内容同步上去；
 *  - `mode = 'receive'`：输入朋友的秘钥，确定后把那条工作流复制到本机。
 *
 * 为什么共用一个组件：两者的骨架完全一致（标题 / 说明 / 中部内容 / 底部按钮 / Esc 关闭 / 遮罩
 * 点击关闭），差异只在中间那一块。拆成两个组件就要把「遮罩 + 关闭行为 + 键盘处理」复制两份，
 * 而这两处正是最容易改一漏一的地方（只修了一个弹窗的 Esc）。
 *
 * 与文档分享（DocumentShareModal）同款分工：**弹窗只负责展示与收集输入，动作在父级**。
 * 分享 / 重置 / 接收都要走主进程 IPC，需要持有「此刻画布上的完整工作流」与「本机工作流列表」，
 * 那些都在 WorkflowPanel 手上；这里通过 props 被动呈现结果，把用户动作 emit 回父级。
 *
 * 秘钥的形态规则（长度、字符集、归一化、四位分组）统一在 shared/workflow/share.ts，
 * 与服务端同一套 —— 这里只调用，不重新实现一份。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowMeta } from '@shared/workflow/types'
import {
  SHARE_KEY_LENGTH,
  findInvalidShareKeyChars,
  formatShareKey,
  normalizeShareKey,
} from '@shared/workflow/share'

const props = defineProps<{
  open: boolean
  mode: 'send' | 'receive'
  /** 分享给朋友：正在把工作流推到线上 */
  loading: boolean
  /** 当前已分享的秘钥（归一化形态）；为空表示这条工作流还没分享过 */
  shareKey: string
  /** 上一次推送成功的时间（ISO 串），没分享过时为空 */
  updatedAt: string
  /** true = 秘钥是本次新建的；false = 更新了此前分享出去的那一条（秘钥不变） */
  created: boolean
  /** 分享 / 重置的失败原因；与 shareKey 的成功态互斥 */
  error: string
  /** 正在重置秘钥 */
  resetting: boolean
  /** 接收成功后的新工作流（为空表示还没成功） */
  receivedWorkflowId: string
  receivedName: string
  /** 本机工作流列表，供接收弹窗「打开工作流」下拉选择 */
  workflows: WorkflowMeta[]
}>()

const emit = defineEmits<{
  close: []
  /** 分享给朋友：把此刻画布上的完整工作流推到线上 */
  send: []
  /** 重置秘钥（内容不动，旧秘钥立即失效） */
  reset: []
  /** 接收：按秘钥取回并新建成本机的一条工作流 */
  receive: [shareKey: string]
  /** 接收成功后再来一次（清掉成功态回到输入框） */
  'receive-again': []
  /** 打开某条本机工作流（接收成功后直接跳到新拿到的那条） */
  'open-workflow': [workflowId: string]
}>()

const { t } = useI18n({ useScope: 'global' })

/* ---------------------------------------------------------------- 展示用 */

/** 秘钥展示形态：四位一组，方便用户照抄 / 对比。 */
const formattedKey = computed(() => formatShareKey(props.shareKey))

/** 已分享过的秘钥展示块要不要出现。 */
const hasKey = computed(() => normalizeShareKey(props.shareKey).length === SHARE_KEY_LENGTH)

/**
 * 「上次同步」那一行的时间。
 *
 * 秘钥本身是静态的，但**线上那份内容会随着「同步最新内容」变化**，时间就是这两者之间
 * 唯一能对上的线索（收方看到的是哪一版？）。跟着 `updatedAt` 走，没有就整行不出现。
 * 用用户本机时区渲染：这是一个「本机发生过什么」的说明，不是要跨时区对齐的时间戳。
 */
const updatedAtLabel = computed(() => {
  if (!props.updatedAt) return ''
  const date = new Date(props.updatedAt)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString()
})

/**
 * 「刚刚推送成功」这一档提示的开关。
 *
 * 不能用 `props.created` 直接决定：打开弹窗时父级会回读一次记账（拿到已有的秘钥），
 * 那一刻并没有发生任何推送，但 `created` 是 false —— 照着它显示「秘钥没有变」会让人
 * 以为刚刚同步过一次。这里等一次真实的 loading 收边（true → false 且无错误）才算推送过。
 */
const pushedNow = ref(false)

/* ------------------------------------------------------------------ 接收 */

/**
 * 用户输入框里的秘钥，**归一化后**（去掉横线空格、转大写）的形态。
 *
 * 只在本地保存归一化结果、展示时再分组：用户粘贴的可能是 `abcd-efgh…`，也可能是
 * `ABCD EFGH …`，甚至是小写；把它们统统收成一种形态，输入框里就不会出现两种写法混排，
 * 校验也只需要判长度（归一化规则与服务端完全一致，见 shared/workflow/share.ts）。
 */
const keyDraft = ref('')
const keyInputRef = ref<HTMLInputElement | null>(null)

/** 输入框绑定值：分组展示，用户看到的是 `ABCD-EFGH-JKMN-PQRS`。 */
const keyDisplay = computed(() => formatShareKey(keyDraft.value))
const keyCount = computed(() => normalizeShareKey(keyDraft.value).length)
const keyComplete = computed(() => keyCount.value === SHARE_KEY_LENGTH)
/** 输入了 16 位但含字符集外字符（如把 J 抄成 0）：字符集外字符会被静默丢掉，必须单独说清。 */
const invalidChars = computed(() => findInvalidShareKeyChars(keyDraft.value))
/** 输入一点内容后才提示长度，空输入框不算错。 */
const keyTooShort = computed(() => keyDraft.value.length > 0 && !keyComplete.value)

const canSubmit = computed(() => keyComplete.value && !props.loading)

function onKeyInput(event: Event) {
  keyDraft.value = normalizeShareKey((event.target as HTMLInputElement).value)
}

function submitKey() {
  if (!canSubmit.value) return
  emit('receive', keyDraft.value)
}

/** 接收成功后再来一次：清掉成功态与上一次输入的秘钥，回到干净的空输入框。 */
function onReceiveAgain() {
  // 秘钥是本组件自己的草稿（不经过父级），所以这里也要自己清：
  // 留着上一把秘钥，用户很容易再点一次「确定」，白白多收一份同名工作流。
  keyDraft.value = ''
  emit('receive-again')
  void nextTick(() => keyInputRef.value?.focus())
}

/** 接收失败后重试：不必再打一遍秘钥，直接拿上一次那把重发。 */
function retryReceive() {
  if (!props.loading && keyDraft.value) emit('receive', keyDraft.value)
}

/** 接收成功后的「打开工作流」：默认选中刚拿到的那条，也允许改选本机其它工作流。 */
const openTargetId = ref('')

/* ------------------------------------------------------------ 一次性的反馈 */

const copied = ref(false)
const copyFailed = ref(false)
let copyResetTimer: number | null = null

/**
 * 重置秘钥的二次确认。
 *
 * 放在弹窗内部（一行确认条）而不是再叠一层遮罩：重置是个**不可逆**动作（旧秘钥当场失效，
 * 已经拿到旧秘钥的朋友立刻收不到），值得多问一句；但叠第二层弹窗会让层级与 Esc 的处理
 * 变复杂（关哪一层？），而这一步只需要一句话 + 两个按钮。
 */
const resetConfirmOpen = ref(false)

/**
 * 写入剪贴板。
 *
 * 与 DocumentShareModal / renderMd 落地页同款双通道：`navigator.clipboard` 在非安全上下文
 * 会被直接拒，此时退回 textarea + execCommand。
 */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.setAttribute('readonly', '')
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(textarea)
      return ok
    } catch {
      return false
    }
  }
}

async function copyKey() {
  if (!hasKey.value) return
  // 复制的是**归一化秘钥**（不带分组横线）：横线只是为了让人读得清，多带几个字符
  // 反而容易被下一个环节当成秘钥的一部分。
  const ok = await copyText(normalizeShareKey(props.shareKey))
  copied.value = ok
  copyFailed.value = !ok
  if (copyResetTimer) window.clearTimeout(copyResetTimer)
  copyResetTimer = window.setTimeout(() => {
    copied.value = false
    copyFailed.value = false
  }, 1800)
}

const copyLabel = computed(() => {
  if (copyFailed.value) return t('workflow.shareCopiedFailed')
  if (copied.value) return t('workflow.shareCopied')
  return t('workflow.shareCopy')
})

/* ------------------------------------------------------------------ 生命周期 */

function close() {
  emit('close')
}

function handleKeydown(event: KeyboardEvent) {
  if (!props.open || event.key !== 'Escape') return
  // 重置确认条开着时，Esc 先收掉它，而不是把整个弹窗一起关掉（否则用户以为「取消」了，
  // 其实连弹窗都没了，还得重新打开一次）。
  if (resetConfirmOpen.value) {
    resetConfirmOpen.value = false
    return
  }
  close()
}

/**
 * 每次打开 / 切换模式都把一次性状态复位。
 *
 * 不复位会串味：上一次「已复制」的绿字、上一次没发出去的秘钥、上一次的失败提示，
 * 都会在下次打开时冒充「这一次的结果」。这里是**唯一**的复位点，避免散落在多处漏掉某个字段。
 */
function resetTransientState() {
  copied.value = false
  copyFailed.value = false
  resetConfirmOpen.value = false
  pushedNow.value = false
  keyDraft.value = ''
}

watch(
  () => [props.open, props.mode],
  ([open]) => {
    if (!open) return
    resetTransientState()
    if (props.mode === 'receive') {
      void nextTick(() => keyInputRef.value?.focus())
    }
  },
)

/** 收到更新时把「打开工作流」的选择同步到默认值（刚接收的那条）。 */
watch(
  () => props.receivedWorkflowId,
  (id) => {
    openTargetId.value = id
  },
  { immediate: true },
)

/**
 * 推送成功的收边判定（见 `pushedNow` 的说明）。
 *
 * 只认「这一次打开弹窗之后发生的一次真实推送」：失败时不清空 keyDraft 之类的东西，
 * 也不把 `pushedNow` 置真 —— 失败态由父级透传的 `error` 表达。
 */
watch(
  () => props.loading,
  (loading, previous) => {
    if (previous && !loading && !props.error) pushedNow.value = true
  },
)

/** 秘钥重置成功后把 keyDraft 之类的接收态清掉（重置后弹窗仍停在 send 模式，秘钥换成新的）。 */
watch(
  () => props.shareKey,
  () => {
    resetConfirmOpen.value = false
  },
)

onMounted(() => document.addEventListener('keydown', handleKeydown))
onBeforeUnmount(() => {
  document.removeEventListener('keydown', handleKeydown)
  if (copyResetTimer) window.clearTimeout(copyResetTimer)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="share-fade">
      <div v-if="open" class="share-overlay" @click.self="close">
        <section
          class="share-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="mode === 'send' ? t('workflow.shareSendTitle') : t('workflow.shareReceiveTitle')"
        >
          <header class="share-head">
            <h3>{{ mode === 'send' ? t('workflow.shareSendTitle') : t('workflow.shareReceiveTitle') }}</h3>
            <button type="button" class="share-close" :aria-label="t('common.close')" @click="close">
              ×
            </button>
          </header>

          <!-- ---------------------------------------------------- 分享给朋友 -->
          <div v-if="mode === 'send'" class="share-body">
            <p class="share-desc">{{ t('workflow.shareSendDesc') }}</p>

            <!-- 还没分享过：先按钮生成秘钥（秘钥只能由服务端生成，见 shared/workflow/share.ts） -->
            <template v-if="!hasKey">
              <p v-if="loading" class="share-hint">
                <span class="share-spinner" aria-hidden="true" />
                {{ t('workflow.shareSending') }}
              </p>
              <p v-else-if="!error" class="share-hint share-hint-weak">
                {{ t('workflow.shareKeyPending') }}
              </p>
            </template>

            <!-- 已经有了秘钥：这是要发给朋友的那串字符 -->
            <div v-else class="share-key-row">
              <span class="share-key" :title="formattedKey">{{ formattedKey }}</span>
              <button type="button" class="share-copy" :aria-label="copyLabel" @click="copyKey">
                {{ copyLabel }}
              </button>
            </div>

            <p v-if="hasKey && updatedAtLabel" class="share-hint share-hint-weak">
              {{ t('workflow.shareUpdatedAt', { time: updatedAtLabel }) }}
            </p>
            <p v-if="hasKey && pushedNow" class="share-hint share-hint-weak">
              {{ created ? t('workflow.shareCreatedHint') : t('workflow.shareUpdatedHint') }}
            </p>
            <p v-if="hasKey" class="share-hint share-hint-weak">{{ t('workflow.shareSyncHint') }}</p>

            <p v-if="error" class="share-error">{{ t('workflow.shareFailed', { message: error }) }}</p>

            <!-- 重置确认条：一行问句 + 两个按钮，不再叠一层遮罩 -->
            <div v-if="resetConfirmOpen" class="share-reset-confirm">
              <p>{{ t('workflow.shareResetConfirm') }}</p>
              <div class="share-reset-actions">
                <button type="button" @click="resetConfirmOpen = false">
                  {{ t('common.cancel') }}
                </button>
                <button
                  type="button"
                  class="btn-warn"
                  :disabled="resetting"
                  @click="emit('reset')"
                >
                  {{ resetting ? t('workflow.shareResetting') : t('workflow.shareResetConfirmOk') }}
                </button>
              </div>
            </div>

            <footer class="share-actions">
              <button
                v-if="hasKey"
                type="button"
                class="btn-ghost-text"
                :disabled="loading || resetting"
                @click="resetConfirmOpen = true"
              >
                {{ t('workflow.shareReset') }}
              </button>
              <span class="share-actions-gap" />
              <button type="button" @click="close">{{ t('common.close') }}</button>
              <button
                type="button"
                class="btn-primary"
                :disabled="loading || resetting"
                @click="emit('send')"
              >
                {{ hasKey ? (loading ? t('workflow.shareUpdating') : t('workflow.shareUpdate')) : (loading ? t('workflow.shareSending') : t('workflow.shareCreate')) }}
              </button>
            </footer>
          </div>

          <!-- -------------------------------------------- 接收来自朋友的分享 -->
          <div v-else class="share-body">
            <p class="share-desc">{{ t('workflow.shareReceiveDesc') }}</p>

            <!-- 成功态：说清「拿到了哪条」，并给一个直接跳过去的按钮 -->
            <template v-if="receivedWorkflowId">
              <p class="share-success">{{ t('workflow.shareReceiveDone', { name: receivedName }) }}</p>
              <p class="share-hint share-hint-weak">{{ t('workflow.shareReceivedHint') }}</p>
              <label class="share-field">
                <span>{{ t('workflow.shareReceiveOpen') }}</span>
                <select v-model="openTargetId" class="share-select">
                  <option v-for="item in workflows" :key="item.id" :value="item.id">
                    {{ item.name }}
                  </option>
                </select>
              </label>
            </template>

            <template v-else>
              <label class="share-field">
                <span>{{ t('workflow.shareKeyLabel') }}</span>
                <input
                  ref="keyInputRef"
                  class="share-key-input"
                  type="text"
                  spellcheck="false"
                  autocomplete="off"
                  :value="keyDisplay"
                  :placeholder="t('workflow.shareKeyPlaceholder')"
                  :disabled="loading"
                  @input="onKeyInput"
                  @keydown.enter.prevent="submitKey"
                >
              </label>

              <!-- 字符集外字符：比「位数不对」更能定位问题（多半是把 J 抄成了 0） -->
              <p v-if="invalidChars.length" class="share-hint share-hint-weak">
                {{ invalidChars.join(' ') }}
              </p>
              <p v-else-if="keyTooShort" class="share-hint share-hint-weak">
                {{ t('workflow.shareKeyInvalid', { length: SHARE_KEY_LENGTH, count: keyCount }) }}
              </p>

              <p v-if="loading" class="share-hint">
                <span class="share-spinner" aria-hidden="true" />
                {{ t('workflow.shareReceiving') }}
              </p>
              <template v-else-if="error">
                <p class="share-error">{{ t('workflow.shareReceiveFailed', { message: error }) }}</p>
                <div class="share-retry">
                  <button type="button" @click="retryReceive">{{ t('workflow.shareRetry') }}</button>
                </div>
              </template>
            </template>

            <footer class="share-actions">
              <button type="button" @click="close">
                {{ receivedWorkflowId ? t('common.close') : t('common.cancel') }}
              </button>
              <button
                v-if="receivedWorkflowId"
                type="button"
                @click="onReceiveAgain"
              >
                {{ t('workflow.shareReceiveAgain') }}
              </button>
              <button
                v-if="receivedWorkflowId"
                type="button"
                class="btn-primary"
                :disabled="!openTargetId"
                @click="emit('open-workflow', openTargetId)"
              >
                {{ t('workflow.shareReceiveOpen') }}
              </button>
              <button
                v-else
                type="button"
                class="btn-primary"
                :disabled="!canSubmit"
                @click="submitKey"
              >
                {{ loading ? t('workflow.shareReceiving') : t('workflow.shareReceive') }}
              </button>
            </footer>
          </div>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.share-overlay {
  position: fixed;
  inset: 0;
  z-index: 2200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2.2rem;
  background: rgba(58, 54, 50, 0.32);
  backdrop-filter: blur(10px);
  -webkit-app-region: no-drag;
}

.share-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.share-modal {
  display: flex;
  flex-direction: column;
  width: min(520px, calc(100vw - 4rem));
  max-height: min(560px, calc(100vh - 4rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-xl);
  background:
    linear-gradient(145deg, rgba(255, 253, 249, 0.98), rgba(248, 240, 230, 0.94)),
    var(--surface);
  box-shadow: var(--shadow-float), 0 30px 90px rgba(65, 50, 35, 0.26);
}

.share-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.05rem 1.3rem 0.9rem 1.4rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.58);
  backdrop-filter: blur(12px);
}

.share-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: var(--text-xl);
  font-weight: 850;
}

.share-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.06rem;
  border: 1px solid transparent;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 22px;
  font-weight: 650;
  line-height: 1;
}

.share-close:hover {
  border-color: rgba(184, 149, 106, 0.18);
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
}

.share-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 1.15rem 1.4rem 1.2rem;
}

.share-desc {
  margin: 0 0 0.9rem;
  color: var(--text-secondary);
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.75;
}

/*
 * 秘钥行：与文档分享的「链接行」同一处理方式 —— 秘钥本身是主角（等宽字体、突出），
 * 复制按钮独立在右侧（长秘钥不该把弹窗撑破）。
 */
.share-key-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.5rem 0.5rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.72);
}

.share-key {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.06em;
  white-space: nowrap;
}

.share-copy {
  flex: 0 0 auto;
  min-height: 1.9rem;
  padding: 0 0.7rem;
  border: 1px solid rgba(154, 101, 48, 0.28);
  border-radius: 0.5rem;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 800;
}

.share-copy:hover {
  background: rgba(184, 149, 106, 0.22);
}

.share-hint {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0.7rem 0 0;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 700;
}

.share-hint-weak {
  color: var(--text-faint);
  font-weight: 600;
}

.share-error {
  margin: 0.7rem 0 0;
  color: var(--danger, #c75b5b);
  font-size: 13px;
  font-weight: 700;
  line-height: 1.6;
}

.share-success {
  margin: 0 0 0.2rem;
  color: var(--primary-hover);
  font-size: 14px;
  font-weight: 800;
  line-height: 1.6;
}

.share-field {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-top: 0.2rem;
}

.share-field > span {
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 800;
  letter-spacing: 0.08em;
}

.share-key-input,
.share-select {
  width: 100%;
  padding: 0.6rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.3);
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.8);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.06em;
}

.share-select {
  font-family: var(--font-ui);
  font-size: var(--text-base);
  letter-spacing: normal;
}

.share-key-input:focus-visible,
.share-select:focus-visible {
  outline: 2px solid var(--primary-ring);
  outline-offset: 1px;
}

.share-reset-confirm {
  margin-top: 0.9rem;
  padding: 0.7rem 0.8rem 0.75rem;
  border: 1px solid rgba(199, 91, 91, 0.34);
  border-radius: 0.7rem;
  background: rgba(199, 91, 91, 0.07);
}

.share-reset-confirm p {
  margin: 0;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 700;
  line-height: 1.65;
}

.share-reset-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 0.6rem;
}

.btn-warn {
  background: linear-gradient(145deg, #d46a6a 0%, #c75b5b 55%, #b04a4a 100%);
  color: #fff;
  border: none;
}

.btn-warn:hover:not(:disabled) {
  color: #fff;
}

.share-retry {
  display: flex;
  justify-content: flex-end;
  margin-top: 0.6rem;
}

.share-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 1.05rem;
}

/* 把「重置秘钥」推到最左、其它按钮留在右侧 */
.btn-ghost-text {
  background: transparent;
  border-color: transparent;
  box-shadow: none;
  color: var(--text-muted);
  font-weight: 600;
}

.btn-ghost-text:hover:not(:disabled) {
  color: var(--danger, #c75b5b);
  box-shadow: none;
  transform: none;
}

.share-actions-gap {
  flex: 1;
}

.btn-primary {
  background: linear-gradient(145deg, #c9a97a 0%, #b8956a 50%, #a68458 100%);
  color: #fff;
  border: none;
  box-shadow:
    4px 4px 14px rgba(140, 115, 85, 0.35),
    inset 0 1px 0 rgba(255, 255, 255, 0.35);
}

.btn-primary:hover:not(:disabled) {
  color: #fff;
  transform: translateY(-1px);
}

.share-spinner {
  flex: 0 0 auto;
  width: 0.85rem;
  height: 0.85rem;
  border: 2px solid rgba(184, 149, 106, 0.35);
  border-top-color: var(--primary-hover);
  border-radius: 50%;
  animation: share-spin 0.7s linear infinite;
}

@keyframes share-spin {
  to {
    transform: rotate(360deg);
  }
}

.share-fade-enter-active,
.share-fade-leave-active {
  transition: opacity 0.2s var(--ease-out);
}

.share-fade-enter-from,
.share-fade-leave-to {
  opacity: 0;
}
</style>

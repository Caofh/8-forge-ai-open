<script setup lang="ts">
import { computed, shallowRef, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ChatMessage, FileChangeRecord, MessageAttachment, TurnSupplementRecord } from '@shared/agents/types'
import type { ProcessBlock } from '@/bridge/runtime/process-types'
import { blocksFromMessage } from '@/bridge/runtime/process-store'
import { sleep } from '@/utils/async'
import {
  collectAiChangeLinesFromProcessBlocks,
  collectFileChanges,
  fileChangesFromProcessBlocks,
  fileChangesFromRecords,
  mergeFileChangeItems,
} from '@/utils/file-changes'
import { userMessageAnchorId } from '@/utils/message-anchors'
import { formatDurationText } from '@/utils/duration'
import { useLocale } from '@/i18n/composables/useLocale'
import { translateRole } from '@/i18n/utils/translate'
import MessageAttachments from '@/components/agent/MessageAttachments.vue'
import MessageContent from '@/components/agent/MessageContent.vue'
import WorkProcessPanel from '@/components/agent/WorkProcessPanel.vue'
import WorkProcessStatus from '@/components/agent/WorkProcessStatus.vue'
import FileChangesPanel from '@/components/agent/FileChangesPanel.vue'
import AskMeCard from '@/components/agent/AskMeCard.vue'
import FollowUpSuggestions from '@/components/agent/FollowUpSuggestions.vue'
import { askCardsFromProcessBlocks, askCardsFromToolRuns, isAskCardAtConversationTail, type AskCardItem } from '@/utils/ask-cards'

const props = withDefaults(defineProps<{
  messages?: ChatMessage[]
  isPending?: boolean
  emptyText: string
  pendingProcessBlocks?: ProcessBlock[]
  pendingLiveContent?: string
  pendingModelRound?: number
  pendingModelRoundMax?: number
  /**
   * 进行中这一轮的计时起点（毫秒时间戳），由上层按 session 维护。
   *
   * 必须从上层传进来：本组件会随会话切换整体重挂载，若让计时器自己起算，
   * 切走再切回来耗时就会从 0 重来。
   */
  pendingStartedAt?: number
  pendingFileChanges?: FileChangeRecord[]
  anchorUserMessages?: boolean
  editableMessageId?: string
  showDeleteMessage?: boolean
  projectRoot?: string
  projectId?: string
  /** 正在向上加载更早的消息。 */
  loadingEarlier?: boolean
  /**
   * 本轮是否已经投递过补充提示词（按钮结论态）。
   *
   * 状态按「回合」而不是按组件保存：本组件会随会话切换整体重挂载，
   * 而按钮的品牌色要跟着这个回合走，不能切走再回来就变回未点过。
   */
  pendingSupplemented?: boolean
  /** 本轮是否已请求立即结束（按钮结论态）。 */
  pendingFinishing?: boolean
  /**
   * 提交一条补充提示词，resolve 为「主进程是否真的收进了本轮循环」。
   * 第二个参数是随这条补充一起下发的截图。见 WorkProcessStatus 里为什么用回调而不是 emit。
   */
  requestTurnSupplement?: (text: string, images?: MessageAttachment[]) => Promise<boolean>
  /** 请求本轮立即结束，resolve 同上。 */
  requestTurnFinish?: () => Promise<boolean>
  isWorkProcessOpen: (messageId: string) => boolean
  messageCopyText: (message: ChatMessage) => string
}>(), {
  messages: () => [],
  isPending: false,
  pendingProcessBlocks: () => [],
  pendingLiveContent: '',
  pendingModelRound: 0,
  pendingModelRoundMax: 0,
  pendingStartedAt: 0,
  pendingFileChanges: () => [],
  anchorUserMessages: false,
  editableMessageId: '',
  showDeleteMessage: false,
  projectRoot: '',
  projectId: '',
  loadingEarlier: false,
  pendingSupplemented: false,
  pendingFinishing: false,
  requestTurnSupplement: undefined,
  requestTurnFinish: undefined,
})

const emit = defineEmits<{
  'update-work-process-open': [messageId: string, open: boolean]
  'copy-message': [message: ChatMessage]
  'edit-message': [message: ChatMessage]
  'delete-message': [message: ChatMessage]
  'open-search-settings': []
  'open-file': [item: MessageAttachment]
  'open-code-review': [item: MessageAttachment]
  'text-selection': [payload: { text: string; rect: { left: number; top: number; width: number; height: number } }]
  'clear-text-selection': []
  /** 超时后的答复：卡片已过期、主进程不再等待，把用户的选择当一条新消息继续。 */
  'continue-ask': [text: string]
  /** 点了一条追问建议：上层把它当一条新消息发出去。 */
  'select-follow-up': [text: string]
}>()

const i18n = useI18n({ useScope: 'global' })
const { t } = i18n
const { formatDateTime } = useLocale()
const rootRef = ref<HTMLElement | null>(null)
const expandedMessageContentIds = ref<Record<string, boolean>>({})

/**
 * 正在等待作答的卡片。
 *
 * 只从「待回复消息的过程块」里取：回合结束后这些块会带着工具输出进到
 * 正式的助手消息里（见 `buildMessageViewModel`），卡片随之切到「已作答」态，
 * 不会在这里重复渲染一遍。
 */
const pendingAskCards = computed(() => askCardsFromProcessBlocks(props.pendingProcessBlocks))

/**
 * 本轮是否正停在 ask-me 卡片上等用户作答。
 *
 * 只从进行中这轮的过程块里找 `awaiting` 状态的卡片：回合跑完之后卡片会带着
 * 工具输出进到正式消息里（状态变成 answered / expired），那时状态条本身也已经
 * 不再渲染，不需要在这里区分。
 *
 * 状态条据此在「第几轮」后面追加「请确定意图！」——模型此时并没有在推进，
 * 是停在用户的决定上，光看「努力工作中…」会让人以为它还在自己往前跑。
 */
const pendingAwaitingInput = computed(() =>
  pendingAskCards.value.some((card) => card.state === 'awaiting'),
)

/**
 * 最后一条助手回答的下标（`-1` 表示还没有任何回答）。
 *
 * 消息按时间正序排列，最后一条助手消息就是「最近一次回答」。
 * 追问建议的可用性以它为准，见 `followUpsDisabledAt`。
 */
const lastAnsweredAssistantIndex = computed(() => {
  for (let i = props.messages.length - 1; i >= 0; i -= 1) {
    if (props.messages[i].role === 'assistant') return i
  }
  return -1
})

/**
 * 某条回答的追问建议是否禁用。
 *
 * 两个来源：
 * 1. 本会话正有一轮在跑（`isPending`）—— 这时点下去也发不出去（上层会拦），
 *    与其让用户点完什么都没发生，不如直接把按钮按下去无效的样式摆出来；
 * 2. 这条回答**下面的那一轮已经回答完了** —— 也就是它已经不是最后一条回答。
 *    追问建议是「接着这条回答往下问」，一旦下一轮已经跑出结论，这句话就过期了：
 *    再点等于把话题拽回上一轮，答案还和屏幕上已有的一段重复。因此除最后一条
 *    回答之外，历史回答上的建议一律置灰不可点（仍然保留展示，方便回看当时
 *    模型在往哪个方向续）。
 *
 * 注意不能只判断「下一条是不是用户消息」：用户发完、回答还没跑完的那段，
 * 列表里没有助手消息，但 `isPending` 已经是 true，第 1 条就会拦住。
 */
function followUpsDisabledAt(index: number) {
  if (props.isPending) return true
  return index !== lastAnsweredAssistantIndex.value
}

/**
 * 卡片 DOM id 的实例前缀。
 *
 * 同一个页面里可能同时挂多个消息列表（主会话、并行子会话、侧栏子会话），
 * 卡片 id（toolCallId）在不同列表之间并不唯一，因此必须带实例前缀才敢用
 * `getElementById` 去找「本列表里那张卡」。
 *
 * 用 `useId()` 而不是模块级自增：`<script setup>` 的顶层代码会随组件实例各跑一遍，
 * 模块级计数器在这里拿不到唯一值；`useId` 由框架保证每个实例唯一且 SSR 友好。
 */
const listUid = useId()

function askCardDomId(cardId: string) {
  // useId 可能含冒号等 CSS 不友好字符，替换掉再用作 id。
  return `ask-card-${listUid.replace(/[^a-zA-Z0-9_-]/g, '')}-${cardId}`
}

/**
 * 离某个节点最近的可滚动祖先。
 *
 * 消息列表自身（`.messages`）不是滚动容器，真正滚动的是外层的 `.messages-container`；
 * 而这一层在三个宿主里各不相同（主会话 / 并行卡片 / 侧栏子会话），所以不写死选择器，
 * 顺着父链找第一个 `overflow-y` 可滚的节点。
 *
 * 只看样式、不看是否溢出：若再往上找，找到的会是窗口级滚动区，
 * 那就滚错容器了（表现为整页跳一下，聊天区纹丝不动）。
 */
function findScrollContainer(from: HTMLElement | null): HTMLElement | null {
  let node = from?.parentElement ?? null
  while (node) {
    const { overflowY } = window.getComputedStyle(node)
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return node
    node = node.parentElement
  }
  return null
}

/**
 * 把容器滚到 target 的顶部附近（留 16px 边距）。
 *
 * 滚到顶部而不是居中：卡片是按「问题 + 若干选项 + 输入框」从上往下读的，
 * 顶对齐能一次看到最多选项；居中在上方正文很长时反而会把标题切掉。
 */
function alignContainerTo(target: HTMLElement, container: HTMLElement, behavior: ScrollBehavior) {
  const containerRect = container.getBoundingClientRect()
  const targetRect = target.getBoundingClientRect()
  const nextTop = container.scrollTop + (targetRect.top - containerRect.top) - 16
  container.scrollTo({
    top: Math.max(0, Math.min(nextTop, container.scrollHeight - container.clientHeight)),
    behavior,
  })
}

function isFullyVisible(target: HTMLElement, container: HTMLElement) {
  const containerRect = container.getBoundingClientRect()
  const targetRect = target.getBoundingClientRect()
  return targetRect.top >= containerRect.top - 1 && targetRect.bottom <= containerRect.bottom + 1
}

/**
 * 点状态条上的「请确定意图！」：把视野平滑带回正在等作答的那张卡片。
 *
 * 之所以要滚：那条提醒常驻在本轮最下方，而选择框往往已经被过程块与正文顶到
 * 视野之外，用户看得见提醒却找不到要点的东西。
 *
 * 手动改滚动位置会让宿主的 `useChatScroll` 认为「用户往上翻了」，
 * 从而停止后续的自动贴底 —— 这正是期望的行为：此刻用户要看的就是那张卡。
 */
function scrollToAwaitingAskCard() {
  const awaiting = pendingAskCards.value.find((card) => card.state === 'awaiting')
  const target = awaiting ? document.getElementById(askCardDomId(awaiting.id)) : null
  if (!target) return

  const container = findScrollContainer(target)
  if (!container || container.scrollHeight - container.clientHeight <= 1) {
    // 没有可滚动的容器（内容本来就没溢出）时，交给原生居中滚动兜底。
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    return
  }

  // 已经在视野里就不动：否则每次都把它顶到顶部，会白跳一下。
  if (isFullyVisible(target, container)) return

  alignContainerTo(target, container, 'smooth')

  /*
   * 平滑滚动途中消息列表会继续排版 —— 每条消息都挂了 `content-visibility: auto`
   * + `contain-intrinsic-size: 220px`，屏幕外的消息只按估算高度参与布局，
   * 滚到那里后真实高度才补上，目标位置会再挪一次（多见于步骤很多的回合）。
   * 因此动画结束后补一次校正：还没对齐就直接瞬时对齐，不再接着做第二次动画。
   */
  window.setTimeout(() => {
    if (!target.isConnected) return
    const still = findScrollContainer(target)
    if (!still) return
    if (!isFullyVisible(target, still)) alignContainerTo(target, still, 'auto')
  }, 380)
}

/**
 * 会话里最后一条消息的 id。
 *
 * 用来判断一张「超时卡片」是否还处在会话末尾：只有末尾那张才有资格接受补选。
 */
const lastMessageId = computed(() => {
  const list = props.messages ?? []
  return list.length ? list[list.length - 1].id : ''
})

/**
 * 超时后的卡片还能不能补选。
 *
 * 规则见 `isAskCardAtConversationTail`：会话里没有回合在跑、且这张卡是最后一条
 * 消息里的最后一张卡，才认为它「仍在会话末尾」，点下去才是接着做同一件事。
 */
function isExpiredCardActionable(messageId: string, cards: AskCardItem[], index: number) {
  return isAskCardAtConversationTail({
    sessionPending: Boolean(props.isPending),
    inLastMessage: messageId === lastMessageId.value,
    isLastCardInMessage: index === cards.length - 1,
  })
}

function chipKindLabel(kind: string) {
  if (kind === 'skill') return 'Skill'
  if (kind === 'mcp') return 'MCP'
  if (kind === 'file') return 'File'
  if (kind === 'workflow') return 'Workflow'
  if (kind === 'document') return 'Doc'
  if (kind === 'session') return 'Session'
  return ''
}

function chipScopeLabel(scope?: string) {
  if (scope === 'project') return 'Project'
  if (scope === 'global') return 'Global'
  return ''
}

const COLLAPSE_MIN_CHARS = 900
const COLLAPSE_MIN_LINES = 18
const COLLAPSE_VISIBLE_MAX_CHARS = 1500

const conclusionHeadingPattern = /^(?:#{1,6}\s*)?(?:结论|总结|最终结论|完成内容|处理结果|验证|结果|建议|下一步|可能的解决方案|解决方案|排查建议|修复建议|Conclusion|Summary|Result|Results|Done|Validation|Next steps|Fix|Solution)\b/i

type MessageViewModel = {
  message: ChatMessage
  processBlocks: ProcessBlock[]
  /**
   * 这条消息里出现过的 ask-me 卡片。
   *
   * 挂在视图模型缓存上（键是消息对象引用），历史消息不会被反复重算；
   * 卡片本身按「工具输出」还原，因此刷新页面后仍显示当时选了哪一项。
   */
  askCards: AskCardItem[]
  fileChanges: ReturnType<typeof collectFileChanges>
  compact: ReturnType<typeof compactMessageContent>
}

function assistantProcessBlocks(message: ChatMessage) {
  return blocksFromMessage(message)
}

function assistantFileChanges(message: ChatMessage) {
  return collectFileChanges({
    fileChanges: message.fileChanges,
    toolRuns: message.toolRuns,
    content: message.content,
    prefix: message.id,
  })
}

function shouldCompactMessage(message: ChatMessage) {
  if (message.role !== 'assistant') return false
  const content = message.content.trim()
  if (!content) return false
  return content.length >= COLLAPSE_MIN_CHARS || content.split(/\r?\n/).length >= COLLAPSE_MIN_LINES
}

function paragraphFallbackStart(content: string) {
  const paragraphs = content.split(/\n{2,}/)
  let visible = ''
  for (let i = paragraphs.length - 1; i >= 0; i -= 1) {
    const next = visible ? `${paragraphs[i]}\n\n${visible}` : paragraphs[i]
    if (next.length > COLLAPSE_VISIBLE_MAX_CHARS && visible) break
    visible = next
    if (visible.length >= 360) break
  }
  const index = content.lastIndexOf(visible)
  return index > 0 ? index : Math.max(0, content.length - COLLAPSE_VISIBLE_MAX_CHARS)
}

function conclusionStartIndex(content: string) {
  const lines = content.split(/\r?\n/)
  let offset = 0
  let latest = -1
  for (const line of lines) {
    if (offset > content.length * 0.35 && conclusionHeadingPattern.test(line.trim())) {
      latest = offset
    }
    offset += line.length + 1
  }
  if (latest >= 0 && content.length - latest <= COLLAPSE_VISIBLE_MAX_CHARS) return latest
  return paragraphFallbackStart(content)
}

function compactMessageContent(message: ChatMessage) {
  const content = message.content.trim()
  if (!shouldCompactMessage(message)) {
    return { compact: false, hidden: '', visible: content }
  }
  const start = conclusionStartIndex(content)
  const hidden = content.slice(0, start).trim()
  const visible = content.slice(start).trim()
  if (hidden.length < 420 || visible.length < 80) {
    return { compact: false, hidden: '', visible: content }
  }
  return { compact: true, hidden, visible }
}

function buildMessageViewModel(message: ChatMessage): MessageViewModel {
  return {
    message,
    processBlocks: assistantProcessBlocks(message),
    askCards: askCardsFromToolRuns(message.toolRuns, message.id),
    fileChanges: assistantFileChanges(message),
    compact: compactMessageContent(message),
  }
}

/**
 * 已渲染消息的视图模型缓存。
 *
 * `blocksFromMessage` / `collectFileChanges`（含 patch 解析与变更行提取）都是
 * 按消息体量增长的同步计算，而流式期间 `props.messages` 会被反复替换。
 * 若把这些计算挂在对 `messages` 的 computed 上，每个分片都会重算整个会话——
 * 复杂任务下这一项就足以吃掉大半个核。
 *
 * 因此改为**增量维护**：以「消息对象引用」为标尺，只重算被替换过的消息
 * （流式中的待回复消息不会出现在 `messages` 里；这里命中的通常是回合结束时
 * 新追加的助手消息），其余消息沿用上次结果。重建成本与「本次变化的条数」成正比，
 * 而不是会话长度。
 *
 * 两个缓存都用 `shallowRef`：缓存内容本身是不可变替换的，无需深层响应式；
 * 若用深层 ref，Vue 会把每条消息的视图模型（含 patch 文本等大对象）逐层代理，
 * 反而制造额外开销。
 */
const messageSnapshots = shallowRef<Record<string, ChatMessage>>({})
const messageViewModelCache = shallowRef<Record<string, MessageViewModel>>({})

function refreshMessageViewModels(messages: ChatMessage[]) {
  const previousSnapshots = messageSnapshots.value
  const previousViewModels = messageViewModelCache.value
  const nextSnapshots: Record<string, ChatMessage> = {}
  const nextViewModels: Record<string, MessageViewModel> = {}
  for (const message of messages) {
    nextSnapshots[message.id] = message
    const cached = previousViewModels[message.id]
    // 引用未变 => 该消息自上次渲染以来没有被替换过，视图模型可直接复用。
    nextViewModels[message.id] = cached && previousSnapshots[message.id] === message
      ? cached
      : buildMessageViewModel(message)
  }
  messageSnapshots.value = nextSnapshots
  messageViewModelCache.value = nextViewModels
}

watch(
  () => props.messages,
  (messages) => refreshMessageViewModels(messages ?? []),
  { immediate: true },
)

function messageViewModel(message: ChatMessage): MessageViewModel {
  return messageViewModelCache.value[message.id] ?? buildMessageViewModel(message)
}

/**
 * 助手消息底部的「任务耗时」。
 *
 * 只对手里真的有 `durationMs` 的助手消息渲染：这些字段是后加的，
 * 历史会话里不存在，此时返回空串让整段（含分隔点）都不出现，而不是显示「耗时 0 秒」。
 *
 * 这里刻意不走 `messageViewModelCache`：该缓存以「消息对象引用」为键，
 * 而本函数依赖当前 locale，把它塞进缓存会导致切换语言后文案不刷新。
 */
function messageDurationText(message: ChatMessage) {
  if (message.role !== 'assistant') return ''
  const durationMs = message.durationMs
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return ''
  return t('agent.messageTaskDuration', { duration: formatDurationText(t, durationMs / 1000) })
}

/** 助手消息底部的「模型调用轮数」；同样对缺失该字段的历史消息不渲染。 */
function messageModelRoundsText(message: ChatMessage) {
  if (message.role !== 'assistant') return ''
  const rounds = message.modelRounds
  if (typeof rounds !== 'number' || !Number.isFinite(rounds) || rounds <= 0) return ''
  return t('agent.modelRoundsSummary', { count: rounds })
}

/* ------------------------------------------------------------ 本轮干预留痕 */

/**
 * 本条消息所属的那一轮被用户中途干预过吗？（补充提示词 / 立即结束）
 *
 * 这两个动作都意味着这一轮**不是自然跑完**的：用户要么追加了要求，要么直接让模型
 * 收口给结论。回看时如果没有任何标记，很容易把「我强行中断出来的半成品结论」
 * 当成模型自己完成的结果，所以要把标记和每次补充的原文都留下来。
 */
function messageIntervention(message: ChatMessage) {
  if (message.role !== 'assistant') return undefined
  const record = message.turnIntervention
  if (!record) return undefined
  if (!record.supplements.length && !record.finishNow) return undefined
  return record
}

/** 补充提示词的条数（用于 tag 文案）。 */
function interventionSupplementCount(message: ChatMessage) {
  return messageIntervention(message)?.supplements.length ?? 0
}

/**
 * 补充内容列表的展开状态。
 *
 * 为什么不默认展开：补充可能有三四条，全部铺开会把这条消息顶得很长，
 * 而正文才是用户当下要看的东西。默认收起，只在 tag 上给个数；
 * 想核对「我到底让它加做了什么」时再点开。
 */
const expandedInterventionIds = shallowRef<Record<string, boolean>>({})

function isInterventionExpanded(messageId: string) {
  return Boolean(expandedInterventionIds.value[messageId])
}

function toggleIntervention(messageId: string) {
  expandedInterventionIds.value = {
    ...expandedInterventionIds.value,
    [messageId]: !expandedInterventionIds.value[messageId],
  }
}

/** 一条补充在列表里的显示文本：只贴了截图没写字时给一句占位，避免出现空行。 */
function supplementText(item: TurnSupplementRecord) {
  const text = item.text.trim()
  if (text) return text
  return item.imageCount > 0
    ? t('agent.turnInterventionImageOnly', { count: item.imageCount })
    : t('agent.turnInterventionEmptySupplement')
}

/**
 * 「进行中」文件变更的增量门控。
 *
 * `pendingFileChangeItems` 的重算要对**全部**工具块重跑 patch 提取与变更行解析，
 * 成本随过程块数量线性增长。但这些信息只可能因「某个块的工具输出回填 / 状态变化」
 * 而改变，与推理分片、正文分片无关。因此下面用一组信号做门控：
 *  - `toolIdentitySig`：工具块的「顺序 + id + 输出长度 + 状态」签名，块结构或输出变化才变；
 *  - `pendingChangesSig`：工作区 diff 记录的签名。
 * 两者都不变时，本片分片（绝大多数）不再重算文件变更。
 */
const toolIdentitySig = computed(() => (props.pendingProcessBlocks ?? [])
  .map((block) => (
    block.kind === 'tool'
      ? `${block.id}\u0001${block.status}\u0001${block.output?.length ?? 0}`
      : block.kind
  ))
  .join('\u0002'))

const pendingChangesSig = computed(() => (props.pendingFileChanges ?? [])
  .map((record) => `${record.filePath}\u0001${record.patch.length}`)
  .join('\u0002'))

const pendingFileChangeItems = computed(() => {
  // 读取签名以建立依赖（签名不变则下面的重算不会发生）。
  void toolIdentitySig.value
  void pendingChangesSig.value
  return mergeFileChangeItems(
    // 工作区 diff 记录需挂上「工具块 patch」推导的 AI 锚点，否则进行中的子会话 diff 会缺 AI 标记。
    fileChangesFromRecords(
      props.pendingFileChanges,
      'live',
      collectAiChangeLinesFromProcessBlocks(props.pendingProcessBlocks),
    ),
    fileChangesFromProcessBlocks(props.pendingProcessBlocks, 'pending'),
  )
})

function isMessageContentExpanded(messageId: string) {
  return Boolean(expandedMessageContentIds.value[messageId])
}

function toggleMessageContent(messageId: string) {
  expandedMessageContentIds.value = {
    ...expandedMessageContentIds.value,
    [messageId]: !expandedMessageContentIds.value[messageId],
  }
}

function rangeBelongsToRoot(range: Range) {
  const root = rootRef.value
  if (!root) return false
  const commonAncestor = range.commonAncestorContainer
  const commonElement = commonAncestor.nodeType === Node.ELEMENT_NODE
    ? commonAncestor as Element
    : commonAncestor.parentElement
  return Boolean(commonElement && root.contains(commonElement))
}

async function emitSelectionFromWindow() {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) {
    emit('clear-text-selection')
    return
  }

  const range = selection.getRangeAt(0)
  if (!rangeBelongsToRoot(range)) {
    emit('clear-text-selection')
    return
  }

  // 等下一个事件循环再执行
  await sleep(0);

  const text = selection.toString().trim()
  if (!text) {
    emit('clear-text-selection')
    return
  }

  const rect = Array.from(range.getClientRects()).find((item) => item.width && item.height)
    ?? range.getBoundingClientRect()
  if (!rect.width && !rect.height) {
    emit('clear-text-selection')
    return
  }

  emit('text-selection', {
    text,
    rect: {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    },
  })
}
</script>

<template>
  <div
    ref="rootRef"
    class="messages"
    @mouseup="emitSelectionFromWindow"
    @touchend="emitSelectionFromWindow"
  >
    <p v-if="!messages.length && !isPending" class="empty-chat">
      {{ emptyText }}
    </p>

    <div
      v-if="messages.length && loadingEarlier"
      class="earlier-messages-hint"
      aria-live="polite"
    >
      {{ t('agent.loadingEarlierMessages') }}
    </div>

    <div
      v-for="(message, messageIndex) in messages"
      :key="message.id"
      :id="anchorUserMessages && message.role === 'user' ? userMessageAnchorId(message.id) : undefined"
      class="message"
      :class="message.role"
    >
      <div class="message-role">
        {{ translateRole(i18n, message.role) }}
      </div>
      <MessageAttachments
        :attachments="message.attachments"
        @open-file="emit('open-file', $event)"
        @open-code-review="emit('open-code-review', $event)"
      />
      <div v-if="message.slashChips?.length" class="message-slash-chips">
        <span
          v-for="chip in message.slashChips"
          :key="chip.key"
          class="message-slash-chip"
          :class="`message-slash-chip-${chip.kind}`"
        >
          <span class="message-slash-chip-label">{{ chip.label }}</span>
          <span v-if="chip.kind === 'session' && chip.projectName" class="message-slash-chip-project">
            {{ chip.projectName }}
          </span>
          <span class="message-slash-chip-kind">{{ chipKindLabel(chip.kind) }}</span>
          <span v-if="chip.kind === 'skill' && chip.scope" class="message-slash-chip-scope">
            {{ chipScopeLabel(chip.scope) }}
          </span>
        </span>
      </div>
      <WorkProcessPanel
        v-if="message.role === 'assistant' && messageViewModel(message).processBlocks.length"
        :key="`${message.id}-process`"
        :expanded="isWorkProcessOpen(message.id)"
        :blocks="messageViewModel(message).processBlocks"
        @update:expanded="emit('update-work-process-open', message.id, $event)"
        @open-search-settings="emit('open-search-settings')"
      />
      <!--
        ask-me 提问卡片：放在过程面板之后、正文之前。
        位置在正文之前是刻意的——模型回答的是「用户选完之后的事」，
        卡片是这轮对话的**因**，先看到问题再看到结论才读得顺。
      -->
      <AskMeCard
        v-for="(card, cardIndex) in messageViewModel(message).askCards"
        :key="`${message.id}-ask-${card.id}`"
        :request="card.request"
        :state="card.state"
        :answer="card.answer"
        :expired-actionable="isExpiredCardActionable(message.id, messageViewModel(message).askCards, cardIndex)"
        @continue="emit('continue-ask', $event)"
      />
      <div
        v-if="message.content && messageViewModel(message).compact.compact"
        class="message-content-stack"
      >
        <button
          type="button"
          class="message-compact-toggle"
          :aria-expanded="isMessageContentExpanded(message.id)"
          @click.stop="toggleMessageContent(message.id)"
        >
          <span>{{ isMessageContentExpanded(message.id) ? t('agent.hideEarlierContent') : t('agent.showEarlierContent') }}</span>
          <span class="message-compact-chevron" aria-hidden="true">
            {{ isMessageContentExpanded(message.id) ? '▾' : '▸' }}
          </span>
        </button>
        <MessageContent
          v-if="isMessageContentExpanded(message.id)"
          class="message-content message-content-earlier"
          :content="messageViewModel(message).compact.hidden"
        />
        <MessageContent
          class="message-content message-content-conclusion"
          :content="messageViewModel(message).compact.visible"
        />
      </div>
      <div
        v-else-if="message.role === 'user' && message.content"
        class="message-content message-content-plain"
      >
        {{ message.content }}
      </div>
      <MessageContent
        v-else-if="message.content"
        class="message-content"
        :content="message.content"
      />
      <FileChangesPanel
        v-if="messageViewModel(message).fileChanges.length"
        :changes="messageViewModel(message).fileChanges"
        :root-path="projectRoot"
        :project-id="projectId"
      />
      <!--
        本轮干预留痕：这一轮不是自然跑完的（补充过提示词 / 被要求立即结束）。
        放在正文与文件变更之后、时间戳之前 —— 它是对「这条结论怎么来的」的补充说明，
        读到结论再看到标记，顺序才自然。
      -->
      <div
        v-if="messageIntervention(message)"
        class="message-intervention"
        :class="{ 'is-expanded': isInterventionExpanded(message.id) }"
      >
        <div class="message-intervention-tags">
          <button
            v-if="interventionSupplementCount(message)"
            type="button"
            class="intervention-tag intervention-tag-supplement"
            :aria-expanded="isInterventionExpanded(message.id)"
            :title="t('agent.turnInterventionSupplementHint')"
            @click.stop="toggleIntervention(message.id)"
          >
            <span class="intervention-tag-dot" aria-hidden="true" />
            <span>
              {{ t('agent.turnInterventionSupplementTag', { count: interventionSupplementCount(message) }) }}
            </span>
            <span class="intervention-tag-chevron" aria-hidden="true">
              {{ isInterventionExpanded(message.id) ? '▾' : '▸' }}
            </span>
          </button>
          <span
            v-if="messageIntervention(message)?.finishNow"
            class="intervention-tag intervention-tag-finish"
            :title="t('agent.turnInterventionFinishHint')"
          >
            <span class="intervention-tag-dot" aria-hidden="true" />
            <span>{{ t('agent.turnInterventionFinishTag') }}</span>
          </span>
        </div>
        <!--
          每次补充的原文：默认收起，展开后逐条列出（带序号与提交时间）。
          用户补充的是「要求」，回看结论时需要能对照「我到底加了什么」。
        -->
        <ol
          v-if="interventionSupplementCount(message) && isInterventionExpanded(message.id)"
          class="intervention-supplements"
        >
          <li
            v-for="(item, itemIndex) in messageIntervention(message)?.supplements"
            :key="`${message.id}-supplement-${itemIndex}`"
            class="intervention-supplement"
          >
            <span class="intervention-supplement-index" aria-hidden="true">{{ itemIndex + 1 }}</span>
            <span class="intervention-supplement-body">{{ supplementText(item) }}</span>
            <time class="intervention-supplement-time">{{ formatDateTime(item.createdAt) }}</time>
          </li>
        </ol>
      </div>
      <!--
        追问建议：紧贴在这条回答下面。
        位置刻意在「干预留痕」之后、时间戳之前 —— 它属于这条回答的延伸，
        但优先级低于「本轮被改过要求」这类说明，因此排在它下面。
        进行中的那一轮不渲染（见下方 loading 卡片），避免按钮出现在还没写完的回答下面。
      -->
      <FollowUpSuggestions
        v-if="message.role === 'assistant' && message.followUps?.length"
        :suggestions="message.followUps"
        :disabled="followUpsDisabledAt(messageIndex)"
        @select="emit('select-follow-up', $event)"
      />
      <div class="message-time">
        <span>{{ formatDateTime(message.createdAt) }}</span>
        <!--
          任务耗时 / 模型调用轮数：仅在任务结束后由后端写入助手消息。
          历史会话没有这两个字段，对应片段自然不渲染（含分隔点）。
        -->
        <template v-if="messageDurationText(message)">
          <span class="message-time-sep" aria-hidden="true">·</span>
          <span>{{ messageDurationText(message) }}</span>
        </template>
        <template v-if="messageModelRoundsText(message)">
          <span class="message-time-sep" aria-hidden="true">·</span>
          <span>{{ messageModelRoundsText(message) }}</span>
        </template>
      </div>
      <div class="message-hover-actions">
        <button
          v-if="message.role === 'user' && message.id === editableMessageId"
          type="button"
          class="message-action-btn"
          :title="t('agent.editMessage')"
          @click.stop="emit('edit-message', message)"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M11.7 1.9a1.4 1.4 0 0 1 2 0l.4.4a1.4 1.4 0 0 1 0 2l-7.8 7.8-3 .7.7-3 7.7-7.9ZM10.8 4 5.1 9.8l-.25 1.05 1.05-.25 5.75-5.75L10.8 4ZM2.5 13h11v1.3h-11V13Z"
            />
          </svg>
          <span>{{ t('agent.editMessage') }}</span>
        </button>
        <button
          type="button"
          class="message-action-btn"
          :disabled="!messageCopyText(message)"
          @click.stop="emit('copy-message', message)"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M5 2.5A1.5 1.5 0 0 1 6.5 1h5A1.5 1.5 0 0 1 13 2.5v5A1.5 1.5 0 0 1 11.5 9H11V7.5h.5v-5h-5V3H5v-.5ZM3 5a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 11 5v7.5A1.5 1.5 0 0 1 9.5 14h-5A1.5 1.5 0 0 1 3 12.5V5Zm1.5 0v7.5h5V5h-5Z"
            />
          </svg>
          <span>{{ t('agent.copyMessage') }}</span>
        </button>
        <button
          v-if="showDeleteMessage"
          type="button"
          class="message-action-btn message-delete-btn"
          :aria-label="t('agent.deleteMessage')"
          :title="t('agent.deleteMessage')"
          @click.stop="emit('delete-message', message)"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M5.5 2.5A1.5 1.5 0 0 1 7 1h2a1.5 1.5 0 0 1 1.5 1.5H13a.5.5 0 0 1 0 1h-.65l-.66 9.24A2.5 2.5 0 0 1 9.2 15H6.8a2.5 2.5 0 0 1-2.49-2.26L3.65 3.5H3a.5.5 0 0 1 0-1h2.5Zm1 0h3A.5.5 0 0 0 9 2H7a.5.5 0 0 0-.5.5Zm-1.85 1 .65 9.17A1.5 1.5 0 0 0 6.8 14h2.4a1.5 1.5 0 0 0 1.5-1.33l.65-9.17h-6.7ZM7 5.5a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5Zm2 0a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5Z"
            />
          </svg>
          <span>{{ t('agent.deleteMessage') }}</span>
        </button>
      </div>
    </div>

    <div
      v-if="isPending"
      class="message assistant loading-msg"
      aria-live="polite"
      aria-busy="true"
    >
      <div class="message-role">{{ t('agent.roles.assistant') }}</div>
      <WorkProcessPanel
        key="pending-process"
        :blocks="pendingProcessBlocks"
        :is-processing="true"
        :is-streaming-content="!!pendingLiveContent"
        panel-key="pending"
        @open-search-settings="emit('open-search-settings')"
      />
      <!--
        进行中的提问卡片：必须渲染在正文**下方**（模型在等用户，正文还没出来），
        与过程面板紧邻，用户一眼就能看到「它在问我」。
      -->
      <AskMeCard
        v-for="card in pendingAskCards"
        :key="`pending-ask-${card.id}`"
        :id="askCardDomId(card.id)"
        :request="card.request"
        :state="card.state"
        :answer="card.answer"
        :expired-actionable="false"
        @continue="emit('continue-ask', $event)"
      />
      <MessageContent
        v-if="pendingLiveContent"
        class="message-content live-content"
        :content="pendingLiveContent"
        streaming
      />
      <FileChangesPanel
        v-if="pendingFileChangeItems.length"
        :changes="pendingFileChangeItems"
        :root-path="projectRoot"
        :project-id="projectId"
      />
    </div>

    <!--
      本轮进行中状态条：整轮消息卡片**之外**、消息列表最下面的一条。
      放在这里而不是卡片内部，是为了让「还在跑 / 第几轮 / 跑了多久」不被
      过程块与流式正文挤出视野（它原本是过程面板的底栏，正文一长就看不到了）。
    -->
    <WorkProcessStatus
      v-if="isPending"
      :started-at="pendingStartedAt"
      :model-round="pendingModelRound"
      :model-round-max="pendingModelRoundMax"
      :awaiting-input="pendingAwaitingInput"
      :supplemented="pendingSupplemented"
      :finishing="pendingFinishing"
      :request-supplement="requestTurnSupplement"
      :request-finish="requestTurnFinish"
      @jump-to-ask="scrollToAwaitingAskCard"
    />
  </div>
</template>

<style scoped>
.messages {
  padding: 1.35rem var(--content-gutter) 2rem;
  display: flex;
  flex-direction: column;
  gap: 1.1rem;
  width: 100%;
  /* max-width: var(--content-max-width); */
  /* min-height: 100%; */
  margin: 0 auto;
}

.empty-chat {
  margin: auto;
  font-family: var(--font-reading);
  color: var(--text-muted);
  font-size: var(--text-lg);
  font-weight: 500;
  font-style: italic;
  letter-spacing: 0.02em;
}

.earlier-messages-hint {
  align-self: center;
  padding: 0.32rem 0.8rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  font-weight: 700;
  letter-spacing: 0.02em;
}

.message {
  position: relative;
  content-visibility: auto;
  contain-intrinsic-size: 220px;
  padding: 0.85rem 1.1rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  transition:
    box-shadow var(--transition-normal),
    transform var(--transition-fast);
}

.message.user {
  align-self: flex-end;
  width: fit-content;
  min-width: 280px;
  max-width: min(80%, 42rem);
  background: linear-gradient(145deg, #faf6ef 0%, #f5ede2 100%);
  border-color: rgba(184, 149, 106, 0.25);
  box-shadow: var(--shadow-raised-sm);
  color: var(--text-reading);
}

.message.assistant {
  align-self: flex-start;
  width: fit-content;
  min-width: 280px;
  max-width: min(100%, 800px);
  background: var(--surface-raised);
  box-shadow: var(--shadow-raised-sm);
  color: var(--text-reading);
}

.message-role {
  font-family: var(--font-ui);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-faint);
  margin-bottom: 0.4rem;
}

.message.user .message-role {
  color: var(--text-muted);
}

.message-slash-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  margin-bottom: 0.5rem;
}

.message-slash-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.32rem;
  height: 1.5rem;
  padding: 0 0.32rem 0 0.42rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(250, 247, 241, 0.9);
  color: var(--primary-hover);
  font-size: 11.5px;
  font-weight: 800;
  line-height: 1;
}

.message-slash-chip-skill {
  border-color: rgba(63, 111, 89, 0.24);
  background: rgba(233, 245, 237, 0.92);
  color: #3f6f59;
}

.message-slash-chip-mcp {
  border-color: rgba(109, 75, 184, 0.24);
  background: rgba(242, 237, 252, 0.92);
  color: #6d4bb8;
}

.message-slash-chip-file {
  border-color: rgba(23, 107, 135, 0.24);
  background: rgba(233, 246, 250, 0.92);
  color: #176b87;
}

.message-slash-chip-workflow {
  border-color: rgba(166, 118, 42, 0.26);
  background: rgba(252, 245, 232, 0.94);
  color: #a6742a;
}

.message-slash-chip-document {
  border-color: rgba(52, 92, 154, 0.24);
  background: rgba(234, 241, 251, 0.94);
  color: #345c9a;
}

.message-slash-chip-session {
  border-color: rgba(122, 82, 40, 0.24);
  background: rgba(248, 241, 232, 0.94);
  color: #7a5228;
}

.message-slash-chip-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 12rem;
}

.message-slash-chip-kind {
  padding: 0.08rem 0.3rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: 9.5px;
  font-weight: 950;
  line-height: 1;
  letter-spacing: 0.02em;
}

.message-slash-chip-skill .message-slash-chip-kind {
  background: rgba(63, 111, 89, 0.14);
  color: #3f6f59;
}

.message-slash-chip-mcp .message-slash-chip-kind {
  background: rgba(109, 75, 184, 0.14);
  color: #6d4bb8;
}

.message-slash-chip-file .message-slash-chip-kind {
  background: rgba(23, 107, 135, 0.14);
  color: #176b87;
}

.message-slash-chip-workflow .message-slash-chip-kind {
  background: rgba(166, 118, 42, 0.14);
  color: #a6742a;
}

.message-slash-chip-document .message-slash-chip-kind {
  background: rgba(52, 92, 154, 0.14);
  color: #345c9a;
}

.message-slash-chip-session .message-slash-chip-kind {
  background: rgba(122, 82, 40, 0.14);
  color: #7a5228;
}

.message-slash-chip-scope {
  padding: 0.08rem 0.3rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-faint);
  font-size: 9.5px;
  font-weight: 900;
  line-height: 1;
}

/* 会话标签的项目名：比标签正文更淡，用于分辨同名会话 */
.message-slash-chip-project {
  min-width: 0;
  max-width: 9rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: rgba(122, 82, 40, 0.72);
  font-size: 10px;
  font-weight: 800;
  line-height: 1;
}

.message-content {
  font-family: var(--font-reading);
  font-size: var(--text-xl);
  font-weight: 500;
  line-height: 1.65;
  letter-spacing: 0.012em;
  color: var(--text-reading);
}

.message-content-plain {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.message-content-stack {
  display: flex;
  flex-direction: column;
  gap: 0.78rem;
}

.message-compact-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  align-self: flex-start;
  padding: 0.2rem 0.5rem;
  border: none;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text-muted);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 600;
  letter-spacing: 0.01em;
  cursor: pointer;
}

.message-compact-toggle:hover {
  color: var(--text-secondary);
  transform: none;
}

.message-compact-toggle:active {
  transform: none;
  box-shadow: none;
}

.message-compact-chevron {
  color: var(--text-faint);
  font-size: var(--text-xs);
}

.message-content-earlier {
  padding-bottom: 0.78rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.16);
  opacity: 0.86;
}

/*
 * 本轮干预留痕（补充提示词 / 立即结束）。
 *
 * 这两个动作都打断了「自然跑完」的过程，但结论仍然有用 —— 因此不做警告色的大块提示，
 * 只用一排小 tag 说明「这条结论是怎么来的」：
 *  - 补充：暖色（可点开看原文），因为它是用户加进来的东西；
 *  - 立即结束：用与「立即结束」按钮同一套暖橙描边，视觉上和当时点的那个动作对应。
 */
.message-intervention {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin-top: 0.6rem;
}

.message-intervention-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

.intervention-tag {
  display: inline-flex;
  align-items: center;
  gap: 0.34rem;
  padding: 0.16rem 0.5rem;
  border-radius: 999px;
  border: 1px solid rgba(184, 149, 106, 0.38);
  background: #fdf7ee;
  color: #8a6a3c;
  font-family: var(--font-ui);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.01em;
  line-height: 1.5;
}

/* 可点开的那一颗：只把「展开提示」的语义交给它，视觉与静态 tag 保持一致。 */
button.intervention-tag {
  cursor: pointer;
  box-shadow: none;
  transition: background var(--transition-fast), border-color var(--transition-fast);
}

button.intervention-tag:hover {
  background: #fbf0e0;
  border-color: rgba(184, 149, 106, 0.6);
}

.intervention-tag-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.75;
}

/* 「立即结束」：与状态条上那颗终局动作按钮同一套暖橙描边，形成对应关系。 */
.intervention-tag-finish {
  border-color: rgba(198, 118, 46, 0.42);
  background: #fdf3e8;
  color: #96601f;
}

.intervention-tag-chevron {
  font-size: 9px;
  opacity: 0.7;
}

/* 每次补充的原文列表：缩进 + 左侧竖线，读起来是「一段一段的要求」。 */
.intervention-supplements {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  margin: 0;
  padding: 0.55rem 0.7rem;
  list-style: none;
  border-radius: var(--radius-sm);
  border-left: 2px solid rgba(184, 149, 106, 0.5);
  background: rgba(184, 149, 106, 0.06);
}

.intervention-supplement {
  display: flex;
  align-items: baseline;
  gap: 0.45rem;
  font-size: var(--text-sm);
  line-height: 1.6;
  color: var(--text-reading);
}

.intervention-supplement-index {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.05rem;
  height: 1.05rem;
  border-radius: 50%;
  background: rgba(184, 149, 106, 0.18);
  color: #8a6a3c;
  font-family: var(--font-ui);
  font-size: 10px;
  font-weight: 700;
}

/* 补充正文：保留用户自己的换行，长词也允许断行，避免一条长串撑破卡片。 */
.intervention-supplement-body {
  flex: 1;
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.intervention-supplement-time {
  flex-shrink: 0;
  font-family: var(--font-ui);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-faint);
}

.message-time {
  margin-top: 0.4rem;
  padding-right: 4.2rem;
  font-family: var(--font-ui);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-faint);
}

/* 时间戳与「耗时 / 轮数」之间的分隔点：比正文再淡一档，避免读成同一句话。 */
.message-time-sep {
  margin: 0 0.28rem;
  opacity: 0.6;
}

.message-hover-actions {
  position: absolute;
  right: 0.65rem;
  bottom: 0.55rem;
  z-index: 3;
  display: flex;
  gap: 0.35rem;
  opacity: 0;
  transform: translateY(-2px);
  pointer-events: none;
  transition:
    opacity 0.14s ease,
    transform 0.14s ease;
}

.message:hover .message-hover-actions,
.message:focus-within .message-hover-actions {
  opacity: 1;
  transform: translateY(0);
  pointer-events: auto;
}

.message-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  padding: 0.24rem 0.52rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.94);
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 600;
  box-shadow: var(--shadow-raised-sm);
}

.message-action-btn:hover:not(:disabled) {
  color: var(--primary-hover);
  background: var(--surface);
  border-color: rgba(184, 149, 106, 0.36);
}

.message-delete-btn:hover:not(:disabled) {
  color: var(--danger);
  border-color: rgba(199, 91, 91, 0.3);
  background: var(--danger-light);
}

.message-action-btn svg {
  width: 0.78rem;
  height: 0.78rem;
}

.loading-msg {
  position: relative;
  border-color: rgba(184, 149, 106, 0.32);
  background: linear-gradient(145deg, #fdfbf7 0%, #f8f0e6 100%);
  box-shadow:
    var(--shadow-raised-sm),
    inset 0 1px 0 rgba(255, 255, 255, 0.8);
  animation:
    loading-enter 0.35s var(--ease-out),
    loading-glow 2.4s ease-in-out 0.35s infinite;
}

/*
 * 呼吸光晕同样只按「本轮是否还在跑」保留：
 * `.loading-msg` 本身就只在本轮进行中挂载（`v-if="isPending"`），
 * 回合结束即消失，因此不再按「正文是否非空」降级 ——
 * 那样会让正文一出现、整轮后续（含工具等待）都变成静止卡片，看起来像卡住。
 */

.live-content {
  opacity: 0.92;
}

@keyframes loading-enter {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes loading-glow {
  0%,
  100% {
    box-shadow:
      var(--shadow-raised-sm),
      inset 0 1px 0 rgba(255, 255, 255, 0.8),
      0 0 0 rgba(184, 149, 106, 0);
  }
  50% {
    box-shadow:
      var(--shadow-raised-sm),
      inset 0 1px 0 rgba(255, 255, 255, 0.8),
      0 0 18px rgba(184, 149, 106, 0.22);
  }
}

@media (max-width: 900px) {
  .messages {
    padding: 1rem;
  }

  .message.assistant,
  .message.user {
    max-width: 100%;
  }
}
</style>

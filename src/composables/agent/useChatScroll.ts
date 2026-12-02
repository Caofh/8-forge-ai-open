import { nextTick, onUnmounted, ref, watch, type ComputedRef, type Ref } from 'vue'
import { userMessageAnchorId } from '@/utils/message-anchors'

const SCROLL_BOTTOM_THRESHOLD = 10

/**
 * 流式滚动合并窗口（毫秒）。
 *
 * scrollToBottom 内部会 `await nextTick()` 再读 scrollHeight，也就是每次调用都要
 * 触发一次同步布局。模型流式输出期间，推理分片可以密集到数万次/回合，
 * 逐分片调用会把渲染主线程打满（表现为「思考时 CPU 100%+」）。
 * 这里把高频调用合并进 100ms 窗口：首次立即响应，窗口内的其余请求只做标记，
 * 窗口结束再补一次。布局次数从「按分片」降到「按时间」，滚动观感基本不变。
 */
const STREAM_SCROLL_MERGE_MS = 100

export interface UserMessageAnchor {
  id: string
  index: number
  preview: string
}

export function useChatScroll(options: {
  messagesEl: Ref<HTMLElement | null>
  messageAnchorsEl: Ref<HTMLElement | null> | ComputedRef<HTMLElement | null>
  currentSessionId: Ref<string | undefined>
  messageCount: Ref<number>
  userMessageAnchors: ComputedRef<UserMessageAnchor[]>
  userScrolledUp: Ref<boolean>
  onSessionSwitch?: () => void
}) {
  const {
    messagesEl,
    messageAnchorsEl,
    currentSessionId,
    messageCount,
    userMessageAnchors,
    userScrolledUp,
    onSessionSwitch,
  } = options

  const activeUserAnchorId = ref<string | null>(null)
  let autoScrolling = false
  /** 是否处于「切换会话后的贴底稳定期」。 */
  let settling = false
  /** 稳定期内最后一次贴底写入的 scrollTop（用于区分「内容变高」和「用户往上滚」）。 */
  let settlingTop = 0

  function isNearBottom(el: HTMLElement) {
    return (
      el.scrollHeight - el.scrollTop - el.clientHeight <= SCROLL_BOTTOM_THRESHOLD
    )
  }

  function computeActiveUserAnchor() {
    const container = messagesEl.value
    const anchors = userMessageAnchors.value
    if (!container || !anchors.length) {
      activeUserAnchorId.value = null
      return
    }

    const markerTop = container.getBoundingClientRect().top + 72
    let active = anchors[0].id

    for (const anchor of anchors) {
      const target = document.getElementById(userMessageAnchorId(anchor.id))
      // 消息窗口化渲染时，未挂载的锚点一定位于窗口上方（更早的消息），
      // 因此直接视为「已滚过」，否则高亮会一直停留在第一个渲染节点上。
      if (!target) {
        active = anchor.id
        continue
      }
      if (target.getBoundingClientRect().top <= markerTop) {
        active = anchor.id
      } else {
        break
      }
    }

    activeUserAnchorId.value = active
  }

  /**
   * 活动锚点的高亮计算。
   *
   * 该计算要为每个（已挂载的）锚点读取 `getBoundingClientRect`，属于强制同步布局；
   * 而它同时挂在 scroll 事件（最高 60Hz）与流式自动翻滚的回调上，同一帧内可能被
   * 触发多次。这里用 rAF 合并——一帧最多计算一次，读数不再叠加。
   */
  let anchorFrame: number | null = null

  function updateActiveUserAnchor() {
    if (anchorFrame !== null) return
    anchorFrame = window.requestAnimationFrame(() => {
      anchorFrame = null
      computeActiveUserAnchor()
    })
  }

  /** 立即计算活动锚点（会话切换等需要同步取值的路径）。 */
  function refreshActiveUserAnchorNow() {
    computeActiveUserAnchor()
  }

  function scrollToUserMessage(messageId: string) {
    const container = messagesEl.value
    const target = document.getElementById(userMessageAnchorId(messageId))
    if (!container || !target) return

    autoScrolling = true
    userScrolledUp.value = true
    activeUserAnchorId.value = messageId

    const containerRect = container.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    const nextTop =
      container.scrollTop + (targetRect.top - containerRect.top) - 16

    container.scrollTo({
      top: Math.max(0, nextTop),
      behavior: 'smooth',
    })

    window.setTimeout(() => {
      autoScrolling = false
      refreshActiveUserAnchorNow()
    }, 600)
  }

  function handleMessagesScroll() {
    if (autoScrolling) return
    const el = messagesEl.value
    if (!el) return
    if (settling) {
      // 稳定期内 scrollTop 是我们自己逐帧写到底的；消息真正排版后高度暴涨，
      // 这一刻「离底很远」并不代表用户想往上翻。只有用户真的把视口往上移过
      // （当前 scrollTop 比最后一次贴底位置更小）才交还滚动控制权。
      if (el.scrollTop < settlingTop - 4) {
        stopSessionSettle()
        userScrolledUp.value = true
      }
      updateActiveUserAnchor()
      return
    }
    userScrolledUp.value = !isNearBottom(el)
    updateActiveUserAnchor()
  }

  async function scrollMessageAnchorsToBottom() {
    await nextTick()
    requestAnimationFrame(() => {
      const el = messageAnchorsEl.value
      if (!el) return
      el.scrollTop = el.scrollHeight
    })
  }

  /**
   * 切换会话后的「贴底稳定期」。
   *
   * 消息列表为了少渲染，给每条消息挂了 `content-visibility: auto` +
   * `contain-intrinsic-size: 220px`（见 ChatMessageList 的 `.message`）。
   * 于是切换会话的第一帧里，屏幕外的消息只按 220px 的**估算值**参与布局，
   * 等它们真正排版完成后 `scrollHeight` 会突然变大——实测一条长会话能从
   * 1250px 涨到 7650px。此时视口还停在「旧高度」的底部，
   * 表现为「内容多的会话切换后滚不到最底部」。
   *
   * 所以不能只在切换那一帧写一次 scrollTop，而要连续贴底：
   *  - 逐帧写 `scrollTop = scrollHeight`，直到高度连续稳定（首屏布局收敛）；
   *  - 之后由 ResizeObserver 兜住「图片解码 / 继续展开更早消息」等后续变化；
   *  - 用户一旦自己往上滚（`userScrolledUp`）立刻停手，绝不抢滚动位置；
   *  - 稳定期最长 SESSION_SETTLE_MAX_MS，避免长期占用主线程。
   */
  const SESSION_SETTLE_MAX_MS = 1500
  const SESSION_SETTLE_STABLE_FRAMES = 3
  const SESSION_SETTLE_MAX_FRAMES = 30

  let settleToken = 0
  let settleFrame: number | null = null
  let settleTimeout: number | null = null
  let settleObserver: ResizeObserver | null = null
  let settleEl: HTMLElement | null = null

  /**
   * 用户自身的滚动意图（滚轮 / 触摸 / 键盘翻页）。
   *
   * 只靠「scrollTop 变小」来识别用户向上滚，在某些时序下会被我们自己的补底
   * 抢在前面（滚轮改了 scrollTop，但 rAF 里的 pin 又写回底部，scroll 事件读到的
   * 已是底部值）。这里直接监听输入事件，一有用户操作立刻退出稳定期。
   */
  function onSettleUserIntent() {
    if (!settling) return
    stopSessionSettle()
  }

  function stopSessionSettle() {
    settling = false
    settleToken += 1
    if (settleFrame !== null) {
      window.cancelAnimationFrame(settleFrame)
      settleFrame = null
    }
    if (settleTimeout !== null) {
      window.clearTimeout(settleTimeout)
      settleTimeout = null
    }
    settleObserver?.disconnect()
    settleObserver = null
    if (settleEl) {
      settleEl.removeEventListener('wheel', onSettleUserIntent)
      settleEl.removeEventListener('touchstart', onSettleUserIntent)
      settleEl.removeEventListener('keydown', onSettleUserIntent)
      settleEl = null
    }
  }

  function startSessionSettle() {
    stopSessionSettle()
    // stopSessionSettle 已经把 token 推进过了，这里取推进后的值作为本次的凭据。
    const token = settleToken
    const el = messagesEl.value
    if (!el) return

    settling = true
    settlingTop = el.scrollTop

    settleEl = el
    el.addEventListener('wheel', onSettleUserIntent, { passive: true })
    el.addEventListener('touchstart', onSettleUserIntent, { passive: true })
    el.addEventListener('keydown', onSettleUserIntent)

    const pin = () => {
      const target = messagesEl.value
      // 用户已经自己滚开：不再贴底，交还滚动控制权。
      if (!target || userScrolledUp.value) return false
      target.scrollTop = target.scrollHeight
      settlingTop = target.scrollTop
      return true
    }

    let frames = 0
    let stable = 0
    let lastHeight = -1

    const step = () => {
      settleFrame = null
      if (token !== settleToken) return
      if (!pin()) return
      frames += 1
      const height = messagesEl.value?.scrollHeight ?? 0
      stable = Math.abs(height - lastHeight) < 1 ? stable + 1 : 0
      lastHeight = height
      // 首屏布局已经稳定，剩下的交给 observer，不再逐帧占主线程。
      if (stable >= SESSION_SETTLE_STABLE_FRAMES) return
      if (frames >= SESSION_SETTLE_MAX_FRAMES) return
      settleFrame = window.requestAnimationFrame(step)
    }

    settleFrame = window.requestAnimationFrame(step)

    if (typeof ResizeObserver !== 'undefined') {
      // 观察内容容器（第一个子元素）而不是滚动容器本身：滚动容器的盒子不变，
      // 变的是内容高度，只有观察内容节点才能在「后续变高」时收到通知。
      const content = el.firstElementChild
      if (content) {
        settleObserver = new ResizeObserver(() => {
          if (token !== settleToken) return
          pin()
        })
        settleObserver.observe(content)
      }
    }

    settleTimeout = window.setTimeout(() => {
      settleTimeout = null
      // 收尾：稳定期结束前再贴一次底，兜住没有触发 observer 的细微变化。
      if (token === settleToken) pin()
      stopSessionSettle()
      refreshActiveUserAnchorNow()
    }, SESSION_SETTLE_MAX_MS)
  }

  function applyInstantMessagesScroll() {
    const el = messagesEl.value
    if (!el) return
    autoScrolling = true
    el.scrollTop = el.scrollHeight
    autoScrolling = false
    startSessionSettle()
    refreshActiveUserAnchorNow()
  }

  async function applyScrollToBottom(force: boolean) {
    await nextTick()
    // 合并到 rAF：同一帧内的多次「到底」请求只读取一次布局。
    scheduleScrollToBottom(force)
  }

  /**
   * 流式滚动请求的合并状态：
   *  - streamScrollInFlight：首次滚动正在 await nextTick 中（同一 tick 的后续请求直接合并）；
   *  - streamScrollTimer：合并窗口定时器；
   *  - streamScrollPending：窗口期内是否有被合并掉的请求。
   */
  let streamScrollInFlight = false
  let streamScrollTimer: number | null = null
  let streamScrollPending = false

  function clearStreamScrollState() {
    streamScrollInFlight = false
    streamScrollPending = false
    if (streamScrollTimer !== null) {
      window.clearTimeout(streamScrollTimer)
      streamScrollTimer = null
    }
    cancelScheduledFrame()
  }

  /**
   * 布局读取的帧内合并。
   *
   * `applyScrollToBottom` / `applyInstantMessagesScroll` 都要「先读 scrollHeight
   * 再写 scrollTop」。同步执行的读写会触发强制同步布局；若一个帧内有多次调用
   * （例如同一 tick 内既因流式分片又因消息数变化触发），重复读量还会叠加。
   * 这里把所有「滚动到底」请求合并到同一个 rAF：一帧最多读一次布局。
   */
  let scheduledFrame: number | null = null
  let scheduledForce = false

  function cancelScheduledFrame() {
    if (scheduledFrame !== null) {
      window.cancelAnimationFrame(scheduledFrame)
      scheduledFrame = null
    }
  }

  function commitScrollToBottom(force: boolean) {
    const el = messagesEl.value
    if (!el) return
    if (!force && userScrolledUp.value) return

    autoScrolling = true
    if (force) userScrolledUp.value = false

    // 同一帧内只读一次布局：读在前、写在后，避免 read-write 交替引发的强制同步布局。
    el.scrollTo({ top: el.scrollHeight })

    window.setTimeout(() => {
      autoScrolling = false
      if (el && isNearBottom(el)) userScrolledUp.value = false
      refreshActiveUserAnchorNow()
    }, 400)
  }

  function scheduleScrollToBottom(force: boolean) {
    scheduledForce = scheduledForce || force
    if (scheduledFrame !== null) return
    scheduledFrame = window.requestAnimationFrame(() => {
      scheduledFrame = null
      const nextForce = scheduledForce
      scheduledForce = false
      commitScrollToBottom(nextForce)
    })
  }

  /**
   * 滚动到底部。
   *
   * `force: true` 是关键路径（发消息、编辑重试、切换会话），始终立即执行；
   * 默认调用会被合并进 STREAM_SCROLL_MERGE_MS 窗口，避免流式分片逐条触发
   * 同步布局（`await nextTick()` + 读 scrollHeight）而打满主线程。
   */
  async function scrollToBottom(opts: { force?: boolean } = {}) {
    const { force = false } = opts

    if (force) {
      // clearStreamScrollState 内部已取消待执行的 rAF。
      clearStreamScrollState()
      await applyScrollToBottom(true)
      return
    }

    // 合并窗口内、或首次滚动尚未走完 nextTick 时，只登记不重复布局。
    if (streamScrollInFlight || streamScrollTimer !== null) {
      streamScrollPending = true
      return
    }

    streamScrollInFlight = true
    try {
      await applyScrollToBottom(false)
    } finally {
      streamScrollInFlight = false
    }

    streamScrollTimer = window.setTimeout(() => {
      streamScrollTimer = null
      if (!streamScrollPending) return
      streamScrollPending = false
      void applyScrollToBottom(false)
    }, STREAM_SCROLL_MERGE_MS)
  }

  onUnmounted(() => {
    clearStreamScrollState()
    stopSessionSettle()
  })

  watch(
    () => [currentSessionId.value, messageCount.value] as const,
    async ([sessionId, count], previous) => {
      const [prevSessionId, prevMessageCount] = previous ?? [undefined, undefined]

      if (!sessionId) {
        activeUserAnchorId.value = null
        return
      }

      if (sessionId !== prevSessionId) {
        activeUserAnchorId.value = null
        onSessionSwitch?.()
        await nextTick()
        applyInstantMessagesScroll()
        void scrollMessageAnchorsToBottom()
        return
      }

      if (count !== prevMessageCount) {
        scrollToBottom()
        nextTick(() => refreshActiveUserAnchorNow())
      }
    },
  )

  return {
    activeUserAnchorId,
    scrollToUserMessage,
    handleMessagesScroll,
    scrollMessageAnchorsToBottom,
    applyInstantMessagesScroll,
    scrollToBottom,
    updateActiveUserAnchor,
  }
}

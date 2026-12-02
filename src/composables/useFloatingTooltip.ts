import { onBeforeUnmount, onMounted, ref } from 'vue'

export type FloatingTooltipPlacement = 'top' | 'bottom' | 'left' | 'right'

export type FloatingTooltipVariant = 'branch-name'

export interface FloatingTooltipState {
  text: string
  x: number
  y: number
  placement?: FloatingTooltipPlacement
  variant?: FloatingTooltipVariant
  /** 是否在展示后继续跟随鼠标横向移动，默认不跟随 */
  followMouse?: boolean
}

export interface FloatingTooltipShowOptions {
  /** 指定 tooltip 样式变体。默认使用通用样式。 */
  variant?: FloatingTooltipVariant
  /**
   * 是否在展示第一帧就使用鼠标横坐标定位。
   * 默认 false：使用触发元素中心点，避免普通 tooltip 首帧跟随鼠标导致位置跳动。
   * 需要大段内容 tooltip / 弹窗随鼠标进入位置展开时，可显式开启。
   */
  followMouseOnShow?: boolean
  /**
   * 是否在展示后持续跟随鼠标横向移动。
   * 默认 false：即使组件绑定了 mousemove，也不会改变位置。
   */
  followMouse?: boolean
}

/** 元素当前是否被指针悬停（`:hover`）。 */
function isPointerHovering(el: HTMLElement | null | undefined): boolean {
  if (!el) return false
  try {
    return el.matches(':hover')
  } catch {
    return false
  }
}

/**
 * 这次 `focus` 是否属于「键盘焦点」。
 *
 * 为什么需要这个判据：点击按钮时 Chromium **也会**给 `<button>` 派发 `focus`
 * （顺序是 mousedown → focus → mouseup → click），而 `onGlobalMouseDown` 在按下那一刻
 * 就已经把 tooltip 关掉了 —— 紧接着这次 focus 又把它挂回去，表现就是
 * 「点了按钮 tooltip 还在」；会话区右下角那一列浮动图标按钮最明显。
 *
 * 更隐蔽的一路：截图 / 滚动截屏 / 划词翻译都会弹出独立的浮层窗口，主窗口先失去前台
 * （按钮 blur → hide），浮层收起后主窗口重新获得前台，**仍持有焦点的按钮会再收到一次
 * `focus`** —— tooltip 于是在动作结束后原地复活，并且因为指针还停在按钮上而一直挂着。
 *
 * 判据：
 *   1. 指针正悬停在该元素上 → 一定是鼠标场景，展示职责归 `mouseenter`；
 *   2. 否则看 `:focus-visible`（鼠标点击出来的焦点不匹配，键盘 Tab / 辅助技术匹配）。
 * 这样「键盘用户仍能看到提示」的无障碍能力不变，鼠标交互则完全交回 `mouseenter`。
 */
function isKeyboardFocus(event: Event) {
  if (event.type !== 'focus') return false
  const target = event.currentTarget
  if (!(target instanceof HTMLElement)) return false
  if (isPointerHovering(target)) return false
  try {
    return target.matches(':focus-visible')
  } catch {
    // 极老的引擎不支持 :focus-visible 时按键盘焦点处理（保持原有行为）
    return true
  }
}

export function useFloatingTooltip() {
  const tooltip = ref<FloatingTooltipState | null>(null)
  /** 当前 tooltip 由哪个元素拉起：点击时用它判断「指针是不是还停在这个按钮上」。 */
  let shownTrigger: HTMLElement | null = null
  /** 刚被点击过的触发元素：指针离开它之前不再展示 tooltip（见 onGlobalMouseDown）。 */
  let clickSuppressedTrigger: HTMLElement | null = null

  function show(
    event: Event,
    text: string,
    placement: FloatingTooltipPlacement = 'top',
    options: FloatingTooltipShowOptions = {},
  ) {
    // 鼠标点击带出来的 focus（含浮层窗口收起后的重新聚焦）不展示 tooltip。
    if (event.type === 'focus' && !isKeyboardFocus(event)) return

    const target = event.currentTarget
    if (!(target instanceof HTMLElement)) return

    /*
      点击后的「抑制期」：这个元素刚被按过、指针还停在它上面时，任何 mouseenter / focus
      都不再生效 —— 否则浮层窗口收起、主窗口重获前台 / 指针重新进入窗口时，
      tooltip 会立刻复活，看起来就是「点了不隐藏」。指针一旦离开（`:hover` 不再命中），
      抑制期就结束，下次真正悬浮照常提示。
    */
    if (clickSuppressedTrigger) {
      if (isPointerHovering(clickSuppressedTrigger)) {
        if (target === clickSuppressedTrigger) return
      }
      clickSuppressedTrigger = null
    }

    const gap = 14
    const rect = target.getBoundingClientRect()
    const shouldFollowMouseOnShow = options.followMouseOnShow === true
    const isPointerEvent = shouldFollowMouseOnShow && event instanceof MouseEvent && event.clientX > 0
    const centerX = isPointerEvent ? event.clientX : rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2

    let x = centerX
    let y = placement === 'bottom' ? rect.bottom + gap : rect.top - gap

    if (placement === 'right') {
      x = rect.right + gap
      y = centerY
    } else if (placement === 'left') {
      x = rect.left - gap
      y = centerY
    }

    shownTrigger = target
    tooltip.value = {
      text,
      x,
      y,
      placement,
      variant: options.variant,
      followMouse: options.followMouse === true,
    }
  }

  function moveX(event: Event) {
    if (
      !tooltip.value ||
      !tooltip.value.followMouse ||
      !(event instanceof MouseEvent) ||
      event.clientX <= 0
    ) return
    tooltip.value = {
      ...tooltip.value,
      x: event.clientX,
    }
  }

  function hide() {
    tooltip.value = null
    // 指针已经离开被抑制的触发元素时顺手解除抑制，保证下次悬浮仍能正常提示。
    if (clickSuppressedTrigger && !isPointerHovering(clickSuppressedTrigger)) {
      clickSuppressedTrigger = null
    }
  }

  function onGlobalMouseDown(e: MouseEvent) {
    if (!tooltip.value) return

    const target = e.target as HTMLElement | null
    if (target?.closest('.floating-tooltip')) return

    // 先记下「这次按下发生在哪个触发元素上」：click 处理函数里还会再调一次 hide()，
    // 那时 tooltip 已经为 null，拿不到这个信息了。
    const trigger = shownTrigger
    hide()

    // 按下位置就在触发元素上（指针仍悬停它），进入抑制期：
    // 接下来可能到来的 mouseenter / focus 都不能把 tooltip 再挂回来。
    if (trigger && isPointerHovering(trigger)) {
      clickSuppressedTrigger = trigger
    }
  }

  onMounted(() => {
    document.addEventListener('mousedown', onGlobalMouseDown, true)
  })

  onBeforeUnmount(() => {
    document.removeEventListener('mousedown', onGlobalMouseDown, true)
  })

  return { tooltip, show, moveX, hide }
}

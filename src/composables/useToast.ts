import { ref } from 'vue'

export type ToastType = 'success' | 'error' | 'info' | 'warning'

export interface ToastItem {
  id: number
  message: string
  type: ToastType
  /**
   * 业务标识：同 key 的 toast 只会存在一条（再次 show 时会先关掉旧的）。
   * 用于「某个会话执行完成」这类与实体绑定、需要被定点关闭的提示。
   */
  key?: string
  /** 点击整条提示时执行的动作（有动作的提示会拦截鼠标事件，整条可点） */
  onClick?: () => void
}

export interface ToastShowOptions {
  /** 业务标识，见 ToastItem.key */
  key?: string
  /** 点击整条提示时执行的动作，见 ToastItem.onClick */
  onClick?: () => void
}

/**
 * 同时最多显示几条。
 *
 * 提示条在右上角**纵向**堆叠（见 ToastHost 的 .toast-host），条数直接决定
 * 整列高度：实测单条 41~57px、顶栏高 68px，两条起就会往内容区延伸，
 * 而内容区右上角正是各模块的「删除 / 保存」这类主操作按钮。
 *
 * 因此除了「同文案不叠加」（见 show）之外，再限制并发条数：
 * 3 条以内整列约 160px，只压到内容区顶部那一行次要区域；再多就会压到按钮上。
 * 超出时挤掉最旧的一条 —— 用户最关心的是刚发生的事。
 */
const MAX_VISIBLE_TOASTS = 3

const toasts = ref<ToastItem[]>([])
let nextId = 0
const timers = new Map<number, ReturnType<typeof setTimeout>>()

export function useToast() {
  function dismiss(id: number) {
    const timer = timers.get(id)
    if (timer) {
      clearTimeout(timer)
      timers.delete(id)
    }
    toasts.value = toasts.value.filter((item) => item.id !== id)
  }

  /** 重排某条提示的自动关闭计时（同一条提示再次触发时用）。 */
  function restartTimer(id: number, duration: number) {
    const timer = timers.get(id)
    if (timer) {
      clearTimeout(timer)
      timers.delete(id)
    }
    if (duration > 0) {
      timers.set(id, setTimeout(() => dismiss(id), duration))
    }
  }

  /**
   * duration <= 0 表示常驻（不自动关闭），需要用户手动关闭或点击动作关闭。
   */
  function show(
    message: string,
    type: ToastType = 'success',
    duration = 5000,
    options: ToastShowOptions = {},
  ) {
    const { key, onClick } = options
    // 同 key 覆盖：同一实体（例如同一个会话）只保留最新一条提示，
    // 避免连续多轮结束把右上角堆满。
    if (key) dismissByKey(key)

    /*
     * 同文案同类型视为同一条：搬到最后（纵向排列里「最新」在最下面）并重新计时。
     *
     * 为什么要合并：提示条现在是纵向堆叠的，而「校验没过」这类提示会因为用户
     * 反复点同一颗按钮而连续触发 —— 不做合并时看到的就是三行一模一样的字
     *（实测连点三次「进行中」＝三条「必须先填写开始时间」），既挡内容又没信息量。
     * 合并后同一句话始终只占一行，且每次重触发都重新计时，
     * 用户看到的是「它还在提醒我」，而不是「它在不断堆积」。
     */
    const duplicate = toasts.value.find(
      (item) => item.message === message && item.type === type && item.key === key,
    )
    if (duplicate) {
      restartTimer(duplicate.id, duration)
      // 重新排到最后：纵向排列下最下面那条就是最新的一条。
      // 顺带刷新 onClick（同一条提示再次触发时，动作可能指向新的目标）。
      toasts.value = [
        ...toasts.value.filter((item) => item.id !== duplicate.id),
        { ...duplicate, onClick },
      ]
      return duplicate.id
    }

    const id = ++nextId
    toasts.value = [...toasts.value, { id, message, type, key, onClick }]
    restartTimer(id, duration)

    // 超出上限：挤掉最旧的，避免整列无限变长压住下面的操作区。
    while (toasts.value.length > MAX_VISIBLE_TOASTS) {
      dismiss(toasts.value[0].id)
    }
    return id
  }

  /** 按业务 key 关闭提示（切换会话时用它定点关掉对应会话的提示）。 */
  function dismissByKey(key: string) {
    const target = toasts.value.find((item) => item.key === key)
    if (target) dismiss(target.id)
  }

  /** 按 key 前缀批量关闭（例如某个模块卸载时收掉它自己那一类提示）。 */
  function dismissByKeyPrefix(prefix: string) {
    const targets = toasts.value.filter((item) =>
      item.key?.startsWith(prefix),
    )
    for (const target of targets) dismiss(target.id)
  }

  return { toasts, show, dismiss, dismissByKey, dismissByKeyPrefix }
}

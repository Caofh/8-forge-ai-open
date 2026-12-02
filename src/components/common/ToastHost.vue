<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useToast } from '@/composables/useToast'

const { toasts, dismiss } = useToast()
const hoveredToastId = ref<number | null>(null)

/** 点击整条提示：执行它绑定的跳转动作（例如切到目标会话），随后关闭这条提示。 */
function handleToastClick(toast: { id: number; onClick?: () => void }) {
  const action = toast.onClick
  dismiss(toast.id)
  action?.()
}

function handlePointerMove(event: PointerEvent) {
  const { clientX, clientY } = event
  let nextHoveredToastId: number | null = null

  document.querySelectorAll<HTMLElement>('.toast-item').forEach((toastElement) => {
    const rect = toastElement.getBoundingClientRect()
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      nextHoveredToastId = Number(toastElement.dataset.toastId)
    }
  })

  hoveredToastId.value = nextHoveredToastId
}

onMounted(() => window.addEventListener('pointermove', handlePointerMove))
onBeforeUnmount(() => window.removeEventListener('pointermove', handlePointerMove))
</script>

<template>
  <Teleport to="body">
    <div v-if="toasts.length" class="toast-host" aria-live="polite">
      <div
        v-for="toast in toasts"
        :key="toast.id"
        class="toast-item"
        :class="[
          toast.type,
          {
            'is-hovered': hoveredToastId === toast.id,
            'is-clickable': Boolean(toast.onClick),
          },
        ]"
        :data-toast-id="toast.id"
        :role="toast.onClick ? 'button' : 'status'"
        :tabindex="toast.onClick ? 0 : undefined"
        @click="toast.onClick && handleToastClick(toast)"
        @keydown.enter="toast.onClick && handleToastClick(toast)"
      >
        <span class="toast-message">{{ toast.message }}</span>
        <button
          type="button"
          class="toast-close"
          aria-label="Close"
          @click.stop="dismiss(toast.id)"
        >
          ×
        </button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.toast-host {
  position: fixed;
  /*
   * 提示条压进顶栏（全局工具带）这条带子里，多条时**纵向**依次往下排。
   *
   * 为什么要上移到顶栏：顶栏下方紧挨着的是各模块自己的操作按钮
   *（需求详情的「删除」实测在 89px 处、文档的「保存」、列表的「新建」同理），
   * 过去提示条从顶栏下方 12px 处出现，正好盖住用户下一步要点的那颗按钮。
   *
   * 为什么是纵向而不是横向：横向排列时多条提示会并肩排成一长条，
   * 读起来像一句话被切成几截，也分不清「哪条是新的」。纵向排列符合
   * 用户对「又有新提示进来」的直觉：最新一条在最下面。
   *
   * 纵向堆叠会往顶栏下方的内容区延伸（实测单条 41~57px、顶栏 68px，两条起就会越界），
   * 因此做了两道收口，避免又变成「盖住按钮」：
   *  1. 同文案同类型的提示不再叠加，改为刷新原有那一条并重新计时
   *     （见 useToast.show）—— 连点三次同一个按钮只会看到一条；
   *  2. 同时最多保留 MAX_VISIBLE_TOASTS 条，超出时挤掉最旧的一条。
   * 仍然存在的代价：确实有多条**不同**提示同时出现时，越靠下那几条会临时压住
   * 顶栏右侧的「备份 / 刷新 / 语言」，这几颗是全局低频入口且提示条带 × 可立即关掉。
   *
   * 纵向位置由 App.vue 的 syncToastPosition 按顶栏实测 rect 写入。
   */
  top: var(--toast-top, 4.5rem);
  right: var(--toast-right, 1.25rem);
  z-index: 9999;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  /* 纵向堆叠要尽量短，所以间距比横向排列时更紧（0.45rem → 0.35rem）。 */
  gap: 0.35rem;
  max-width: calc(100vw - 2.5rem);
  /*
   * 关键：提示条不拦截鼠标事件。
   *
   * 多条纵向堆叠时，靠下那几条必然会伸到顶栏下方（顶栏 68px、单条 34~53px）。
   * 即使视觉上盖住了模块的「删除 / 保存」，因为这里是 pointer-events: none，
   * 点击仍会穿透到下面的按钮上 —— 只有带动作的提示（is-clickable）才拦截事件。
   */
  pointer-events: none;
  /*
   * 提示条现在落在顶栏带内（见 App.vue 的 syncToastPosition），而顶栏整体是
   * -webkit-app-region: drag 的窗口拖拽区 —— 拖拽区会抢走 mousedown，
   * 叠在上面的「可点提示」就点不动了。这里显式声明为 no-drag 让出点击能力。
   */
  -webkit-app-region: no-drag;
}

.toast-item {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  width: fit-content;
  max-width: 260px;
  padding: 0.55rem 0.65rem 0.55rem 0.75rem;
  border-radius: 10px;
  border: 1px solid var(--border-strong);
  background: #ffffff;
  box-shadow: var(--shadow-float);
  font-size: var(--text-sm);
  color: var(--text-secondary);
  /* Toast 内容不拦截底层页面的鼠标事件；仅关闭按钮在下方显式恢复点击能力。 */
  pointer-events: none;
  /* 与 .toast-host 同理：提示条压在顶栏的窗口拖拽区上，必须让出点击 / 拖拽命中 */
  -webkit-app-region: no-drag;
  opacity: 1;
  transition: opacity 0.16s ease;
  animation: toast-in 0.22s var(--ease-out);
}

.toast-item.is-hovered {
  opacity: 0.85;
}

/* 带动作的提示（例如「某会话执行完成，点击进入」）：整条可点，需要拦截鼠标事件 */
.toast-item.is-clickable {
  pointer-events: auto;
  cursor: pointer;
}

.toast-item.is-clickable:hover {
  opacity: 0.92;
  box-shadow: var(--shadow-float), 0 0 0 1px rgba(184, 149, 106, 0.28);
}

.toast-item.success {
  border-color: var(--success-border);
  background: #edf5ee;
  color: var(--success-text);
}

.toast-item.error {
  border-color: rgba(199, 91, 91, 0.38);
  background: #fff4f4;
  color: var(--danger);
}

.toast-item.info {
  border-color: rgba(184, 149, 106, 0.35);
  background: #fffbf6;
  color: var(--primary-hover);
}

/*
 * warning：用于「校验没过，但还没写库」这类提示（例如状态缺时间）。
 * 与 error 区分开 —— 它不代表操作失败，只是「先补一步再继续」。
 */
.toast-item.warning {
  border-color: rgba(196, 138, 46, 0.42);
  background: #fff8e8;
  color: #8a6015;
}

.toast-message {
  flex: 1;
  min-width: 0;
  line-height: 1.45;
  /*
   * 最多两行。
   *
   * 提示条是纵向排列的，条数越多整列越长、越容易压到顶栏下方的内容区，
   * 因此单条不能太长：实测 1 行 41px、2 行 57px、3 行约 100px。
   * 完整信息模块里本来就能看到，提示条只需说清「发生了什么」。
   */
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.toast-close {
  flex-shrink: 0;
  width: 1.35rem;
  height: 1.35rem;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font-size: 16px;
  line-height: 1;
  opacity: 0.65;
  box-shadow: none;
  cursor: pointer;
  pointer-events: auto;
}

.toast-close:hover {
  opacity: 1;
  background: rgba(0, 0, 0, 0.06);
}

@keyframes toast-in {
  from {
    opacity: 0;
    transform: translateX(0.65rem);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}
</style>

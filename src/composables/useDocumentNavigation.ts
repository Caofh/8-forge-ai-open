import { ref } from 'vue'

/**
 * 「从其它模块跳到文档-写作并打开某篇文档」的跨模块导航。
 *
 * 场景：Ai-agent 的「沉淀技术文档」生成并落库后，需要把用户带到「文档-写作」模块
 * 并直接打开刚生成的那篇文档。
 *
 * 为什么用「挂起目标 + 全局事件」而不是 props / store：
 *  - 目标产生时文档模块的组件还没挂载（App.vue 里各模块是 v-if 切换的），
 *    实例 ref 拿不到；挂起目标能让组件挂载后自行消费。
 *  - 全局事件负责让 App.vue 完成模块切换，与「内置代码编辑器」同款机制
 *    （见 useBuiltinCodeEditor），保持两处导航行为一致。
 */

export interface PendingDocumentTarget {
  documentId: string
  seq: number
}

const pendingDocumentTarget = ref<PendingDocumentTarget | null>(null)
let seq = 0

/** App.vue 监听该事件切到「文档-写作」模块。 */
export const OPEN_DOCUMENT_EVENT = 'forge:open-document'

export function requestOpenDocument(documentId: string) {
  if (!documentId) return null
  const target: PendingDocumentTarget = { documentId, seq: ++seq }
  pendingDocumentTarget.value = target
  try {
    window.dispatchEvent(new CustomEvent<PendingDocumentTarget>(OPEN_DOCUMENT_EVENT, { detail: target }))
  } catch {
    // 非浏览器环境忽略
  }
  return target
}

/** 读取并清空待打开目标（供 DocumentPanel 挂载 / 事件触发时使用）。 */
export function takePendingDocumentTarget() {
  const target = pendingDocumentTarget.value
  pendingDocumentTarget.value = null
  return target
}

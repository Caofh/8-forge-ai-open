import { ref } from 'vue'

export interface BuiltinCodeEditorTarget {
  rootPath: string
  filePath: string
  line?: number
  seq: number
}

export interface ConsumedBuiltinCodeEditorTarget extends BuiltinCodeEditorTarget {
  sessionId: string
}

const pendingTarget = ref<BuiltinCodeEditorTarget | null>(null)
const consumedTarget = ref<ConsumedBuiltinCodeEditorTarget | null>(null)
let seq = 0

/** 派发全局事件，请求切换到 Agent 区（App.vue 监听）。 */
function dispatchOpenBuiltinCodeEditorEvent(target: BuiltinCodeEditorTarget) {
  try {
    window.dispatchEvent(
      new CustomEvent<BuiltinCodeEditorTarget>('forge:open-builtin-code-editor', { detail: target }),
    )
  } catch {
    // 非浏览器环境忽略
  }
}

/**
 * 请求在"内置侧边栏代码编辑器"中打开指定文件（可选定位到行）。
 * 任意组件（DiffView / GitTreePanel / 聊天选区菜单等）都可调用。
 *
 * - 若当前已在 Agent 区，AgentPanel 会直接打开代码编辑器 tab 并定位到行。
 * - 若当前在其它区（如 Git-tree），会派发全局事件，由 App.vue 切回 Agent 区，
 *   再交由 AgentPanel 消费 pendingTarget。
 */
export function requestOpenBuiltinCodeEditor(payload: { rootPath: string; filePath: string; line?: number }) {
  if (!payload?.filePath) return null
  const target: BuiltinCodeEditorTarget = {
    rootPath: payload.rootPath ?? '',
    filePath: payload.filePath,
    line: payload.line,
    seq: ++seq,
  }
  pendingTarget.value = target
  dispatchOpenBuiltinCodeEditorEvent(target)
  return target
}

/** 读取并清空待消费的目标（供 AgentPanel 挂载/事件触发时使用）。 */
export function takePendingBuiltinCodeEditorTarget() {
  const target = pendingTarget.value
  pendingTarget.value = null
  return target
}

/** 标记已消费目标（携带所在 session）。 */
export function markBuiltinCodeEditorConsumed(target: BuiltinCodeEditorTarget, sessionId: string) {
  consumedTarget.value = { ...target, sessionId }
}

export function useBuiltinCodeEditorRequest() {
  return { pendingTarget, consumedTarget }
}

export const OPEN_BUILTIN_CODE_EDITOR_EVENT = 'forge:open-builtin-code-editor'

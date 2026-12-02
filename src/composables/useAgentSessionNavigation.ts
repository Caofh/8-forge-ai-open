import { ref } from 'vue'

/**
 * 「从其它模块跳到 Ai-agent 并打开某个会话」的跨模块导航。
 *
 * 场景：需求管理里绑定了多个会话，用户点其中一条要跳回 Ai-agent 打开它。
 *
 * 与 useDocumentNavigation 同一套机制、同一个理由：
 *  - 目标产生时 Ai-agent 组件可能还没挂载（App.vue 里各模块是 v-if 切换的），
 *    拿不到实例 ref，所以用「挂起目标 + 全局事件」；
 *  - 全局事件负责让 App.vue 完成模块切换。
 *
 * 与文档那条的区别：这里的会话可能属于**当前未激活的项目**。
 * 因此目标里带上 projectId，由 AgentPanel 先把 activeProjectId 切过去再选中会话 ——
 * 否则会出现「切到了 Ai-agent，但左侧停在上一个项目的会话列表」。
 */

export interface PendingAgentSessionTarget {
  sessionId: string
  projectId: string
  seq: number
}

const pendingAgentSessionTarget = ref<PendingAgentSessionTarget | null>(null)
let seq = 0

/** App.vue 监听该事件切到 Ai-agent 模块。 */
export const OPEN_AGENT_SESSION_EVENT = 'forge:open-agent-session'

export function requestOpenAgentSession(sessionId: string, projectId = '') {
  if (!sessionId) return null
  const target: PendingAgentSessionTarget = { sessionId, projectId, seq: ++seq }
  pendingAgentSessionTarget.value = target
  try {
    window.dispatchEvent(
      new CustomEvent<PendingAgentSessionTarget>(OPEN_AGENT_SESSION_EVENT, { detail: target }),
    )
  } catch {
    // 非浏览器环境忽略
  }
  return target
}

/** 读取并清空待打开目标（供 AgentPanel 挂载 / 事件触发时使用）。 */
export function takePendingAgentSessionTarget() {
  const target = pendingAgentSessionTarget.value
  pendingAgentSessionTarget.value = null
  return target
}

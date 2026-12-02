import { bridgeClient } from '../client'
import type {
  WorkflowDefinition,
  WorkflowLibraryChange,
  WorkflowNodeTemplate,
  WorkflowRunProgress,
} from '@shared/workflow/types'
import type {
  WorkflowShareRecord,
  WorkflowShareReceiveResult,
  WorkflowSharePublishResult,
} from '@shared/workflow/share'

export type {
  WorkflowShareRecord,
  WorkflowShareReceiveResult,
  WorkflowSharePublishResult,
}

/** IPC 只能传递可序列化纯对象，需剥离 Vue reactive proxy */
function cloneForIpc<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

export const workflowApi = {
  list() {
    return bridgeClient.invoke('workflow:list')
  },

  get(id: string) {
    return bridgeClient.invoke('workflow:get', id)
  },

  create(name: string) {
    return bridgeClient.invoke('workflow:create', name)
  },

  duplicate(sourceId: string, name: string) {
    return bridgeClient.invoke('workflow:duplicate', sourceId, name)
  },

  createFromSample(sampleId: string, name: string) {
    return bridgeClient.invoke('workflow:create-from-sample', sampleId, name)
  },

  save(workflow: WorkflowDefinition, bumpVersion = false) {
    return bridgeClient.invoke('workflow:save', cloneForIpc(workflow), bumpVersion)
  },

  delete(id: string) {
    return bridgeClient.invoke('workflow:delete', id)
  },

  listVersions(id: string) {
    return bridgeClient.invoke('workflow:list-versions', id)
  },

  getVersion(id: string, version: number) {
    return bridgeClient.invoke('workflow:get-version', id, version)
  },

  run(workflow: WorkflowDefinition, input: Record<string, unknown> = {}) {
    return bridgeClient.invoke('workflow:run', cloneForIpc(workflow), { ...input })
  },

  abortRun(runId: string) {
    return bridgeClient.invoke('workflow:abort-run', runId)
  },

  onRunProgress(callback: (payload: WorkflowRunProgress) => void) {
    return bridgeClient.on('workflow:run-progress', callback)
  },

  /**
   * 工作流库被 AI 工具改动（新建 / 修改 / 删除）。
   *
   * 只用于「重读列表」：这些改动发生在主进程、绕过了画布，
   * 当前打开的画布可能有用户未保存的改动，不能被替掉。
   */
  onLibraryChanged(callback: (payload: WorkflowLibraryChange) => void) {
    return bridgeClient.on('workflow:library-changed', callback)
  },

  getRun(workflowId: string, runId: string) {
    return bridgeClient.invoke('workflow:get-run', workflowId, runId)
  },

  listNodeTemplates() {
    return bridgeClient.invoke('workflow:list-node-templates')
  },

  saveNodeTemplate(template: WorkflowNodeTemplate) {
    return bridgeClient.invoke('workflow:save-node-template', cloneForIpc(template))
  },

  /**
   * 分享给朋友：把工作流整体推到线上并拿回秘钥。
   *
   * 传的是**渲染层此刻的完整工作流**而不是 id：用户可能刚挪了节点 / 改了配置还没保存
   * （见 WorkflowShareModal 的说明），发送出去的必须是他此刻看到的那一份。
   * 已分享过的走同一条线上记录（秘钥不变），`created` 区分这两种情况。
   */
  share(workflow: WorkflowDefinition) {
    return bridgeClient.invoke('workflow:share', cloneForIpc(workflow))
  },

  /** 重置分享秘钥（内容不动，旧秘钥立即失效），返回新秘钥。 */
  resetShareKey(workflowId: string) {
    return bridgeClient.invoke('workflow:reset-share-key', workflowId)
  },

  /** 读取该工作流的已分享状态；从未分享过返回 null。 */
  getShare(workflowId: string) {
    return bridgeClient.invoke('workflow:get-share', workflowId)
  },

  /** 接收来自朋友的分享：按秘钥取回并新建成本机的一条工作流。 */
  receiveShare(shareKey: string) {
    return bridgeClient.invoke('workflow:receive-share', shareKey)
  },
}

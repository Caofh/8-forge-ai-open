import { WorkflowErrors } from '../../shared/workflow/errors'
import { instantiateWorkflowSample } from '../../shared/workflow/sample-workflows'
import type { WorkflowDefinition, WorkflowNodeTemplate } from '../../shared/workflow/types'
import { getRun, runWorkflow, validateWorkflowGraph, abortWorkflowRun as abortActiveWorkflowRun } from './executor'
import {
  getWorkflowShare,
  publishWorkflowShare,
  receiveWorkflowShare,
  resetWorkflowShareKey,
} from './online-share'
import {
  createWorkflow,
  deleteWorkflow,
  duplicateWorkflow,
  getNodeTemplate,
  getWorkflow,
  getWorkflowVersion,
  listNodeTemplates,
  listWorkflowVersions,
  listWorkflows,
  saveNodeTemplate,
  saveWorkflow,
} from './storage'

export const workflowService = {
  listWorkflows() {
    return listWorkflows()
  },

  getWorkflow(id: string) {
    return getWorkflow(id)
  },

  createWorkflow(name: string) {
    return createWorkflow(name)
  },

  duplicateWorkflow(sourceId: string, name: string) {
    return duplicateWorkflow(sourceId, name)
  },

  createFromSample(sampleId: string, name: string) {
    const workflow = instantiateWorkflowSample(sampleId, name)
    if (!workflow) throw new Error(WorkflowErrors.SAMPLE_NOT_FOUND)
    const graphError = validateWorkflowGraph(workflow)
    if (graphError) throw new Error(WorkflowErrors.INVALID_GRAPH)
    return saveWorkflow(workflow, false)
  },

  saveWorkflow(workflow: WorkflowDefinition, bumpVersion = false) {
    const error = validateWorkflowGraph(workflow)
    if (error) throw new Error(WorkflowErrors.INVALID_GRAPH)
    return saveWorkflow(workflow, bumpVersion)
  },

  deleteWorkflow(id: string) {
    deleteWorkflow(id)
  },

  listVersions(id: string) {
    return listWorkflowVersions(id)
  },

  getVersion(id: string, version: number) {
    const workflow = getWorkflowVersion(id, version)
    if (!workflow) throw new Error(WorkflowErrors.NOT_FOUND)
    return workflow
  },

  async runWorkflow(workflow: WorkflowDefinition, input: Record<string, unknown> = {}, signal?: AbortSignal) {
    const error = validateWorkflowGraph(workflow)
    if (error) throw new Error(WorkflowErrors.INVALID_GRAPH)
    return runWorkflow(workflow, input, signal)
  },

  abortWorkflowRun(runId: string) {
    abortActiveWorkflowRun(runId)
  },

  getRun(workflowId: string, runId: string) {
    const run = getRun(workflowId, runId)
    if (!run) throw new Error(WorkflowErrors.RUN_NOT_FOUND)
    return run
  },

  listNodeTemplates() {
    return listNodeTemplates()
  },

  saveNodeTemplate(template: WorkflowNodeTemplate) {
    return saveNodeTemplate(template)
  },

  getNodeTemplate(id: string) {
    const template = getNodeTemplate(id)
    if (!template) throw new Error(WorkflowErrors.TEMPLATE_NOT_FOUND)
    return template
  },

  /* ------------------------------------------------------------ 分享 */

  /**
   * 分享给朋友：把工作流整体推到线上、拿回秘钥（已分享过则更新同一条，秘钥不变）。
   *
   * 用 `workflow` 而不是 id 去回读：用户可能刚在画布上挪了节点、改了节点配置，
   * 这些改动**还没保存**。分享出去的必须是他此刻看到的那一份（与文档分享同款取舍），
   * 否则收方打开发现少了几个节点，而分享方这边一切正常，两边都说不出问题在哪。
   */
  shareWorkflow(workflow: WorkflowDefinition) {
    const error = validateWorkflowGraph(workflow)
    if (error) throw new Error(WorkflowErrors.INVALID_GRAPH)
    return publishWorkflowShare(workflow)
  },

  /** 重置分享秘钥（内容与线上记录都不动，旧秘钥立即失效）。 */
  resetWorkflowShareKey(workflowId: string) {
    return resetWorkflowShareKey(workflowId)
  },

  /** 读取已分享状态（弹窗据此决定展示「已有秘钥」还是「先分享一次」）。 */
  getWorkflowShare(workflowId: string) {
    return getWorkflowShare(workflowId)
  },

  /** 接收来自朋友的分享：按秘钥把工作流取回并新建成本机的一条。 */
  receiveWorkflowShare(shareKey: string) {
    return receiveWorkflowShare(shareKey)
  },
}

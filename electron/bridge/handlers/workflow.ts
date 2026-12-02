import { ipcMain } from 'electron'
import type { WorkflowDefinition, WorkflowNodeTemplate } from '../../../shared/workflow/types'
import { workflowService } from '../../workflow/service'

export function registerWorkflowHandlers() {
  ipcMain.handle('workflow:list', () => workflowService.listWorkflows())

  ipcMain.handle('workflow:get', (_, id: string) => workflowService.getWorkflow(id))

  ipcMain.handle('workflow:create', (_, name: string) => workflowService.createWorkflow(name))

  ipcMain.handle('workflow:duplicate', (_, sourceId: string, name: string) => {
    return workflowService.duplicateWorkflow(sourceId, name)
  })

  ipcMain.handle('workflow:create-from-sample', (_, sampleId: string, name: string) => {
    return workflowService.createFromSample(sampleId, name)
  })

  ipcMain.handle('workflow:save', (_, workflow: WorkflowDefinition, bumpVersion?: boolean) => {
    return workflowService.saveWorkflow(workflow, bumpVersion ?? false)
  })

  ipcMain.handle('workflow:delete', (_, id: string) => {
    workflowService.deleteWorkflow(id)
  })

  ipcMain.handle('workflow:list-versions', (_, id: string) => workflowService.listVersions(id))

  ipcMain.handle('workflow:get-version', (_, id: string, version: number) => {
    return workflowService.getVersion(id, version)
  })

  ipcMain.handle('workflow:run', (_, workflow: WorkflowDefinition, input?: Record<string, unknown>) => {
    return workflowService.runWorkflow(workflow, input ?? {})
  })

  ipcMain.handle('workflow:abort-run', (_, runId: string) => {
    workflowService.abortWorkflowRun(runId)
  })

  ipcMain.handle('workflow:get-run', (_, workflowId: string, runId: string) => {
    return workflowService.getRun(workflowId, runId)
  })

  ipcMain.handle('workflow:list-node-templates', () => workflowService.listNodeTemplates())

  ipcMain.handle('workflow:save-node-template', (_, template: WorkflowNodeTemplate) => {
    return workflowService.saveNodeTemplate(template)
  })

  /**
   * 分享给朋友：渲染层把「此刻（含未保存改动）的完整工作流」传进来，返回秘钥。
   *
   * 与文档分享同一个理由不按 id 回读：分享出去的必须是用户此刻看到的那一份。
   */
  ipcMain.handle('workflow:share', (_, workflow: WorkflowDefinition) => {
    return workflowService.shareWorkflow(workflow)
  })

  ipcMain.handle('workflow:reset-share-key', (_, workflowId: string) => {
    return workflowService.resetWorkflowShareKey(String(workflowId ?? '').trim())
  })

  ipcMain.handle('workflow:get-share', (_, workflowId: string) => {
    return workflowService.getWorkflowShare(String(workflowId ?? '').trim())
  })

  ipcMain.handle('workflow:receive-share', (_, shareKey: string) => {
    return workflowService.receiveWorkflowShare(String(shareKey ?? ''))
  })
}

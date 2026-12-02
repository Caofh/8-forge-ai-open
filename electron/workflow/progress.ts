import { BrowserWindow } from 'electron'
import type { WorkflowRun, WorkflowRunProgress } from '../../shared/workflow/types'
import { snapshotRun } from './storage'

export function publishWorkflowRunProgress(
  run: WorkflowRun,
  activeNodeId: string | null,
  activeNodeLabel: string,
) {
  const payload: WorkflowRunProgress = {
    run: snapshotRun(run),
    activeNodeId,
    activeNodeLabel,
  }

  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('workflow:run-progress', payload)
    }
  }
}

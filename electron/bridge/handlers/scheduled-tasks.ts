import { ipcMain } from 'electron'
import type { ScheduledTaskDraft } from '../../../shared/scheduled-tasks/types'
import { scheduledTaskService } from '../../scheduled-tasks/service'

export function registerScheduledTaskHandlers() {
  ipcMain.handle('scheduled-tasks:list', () => scheduledTaskService.listTasks())

  ipcMain.handle('scheduled-tasks:create', (_, draft: ScheduledTaskDraft) => {
    return scheduledTaskService.createTask(draft)
  })

  ipcMain.handle('scheduled-tasks:update', (_, id: string, draft: ScheduledTaskDraft) => {
    return scheduledTaskService.updateTask(id, draft)
  })

  ipcMain.handle('scheduled-tasks:delete', (_, id: string) => {
    scheduledTaskService.deleteTask(id)
  })

  ipcMain.handle('scheduled-tasks:list-run-logs', (_, taskId?: string) => {
    return scheduledTaskService.listRunLogs(taskId)
  })

  ipcMain.handle('scheduled-tasks:run-now', (_, id: string) => {
    return scheduledTaskService.runTaskNow(id)
  })
}

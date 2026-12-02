import { bridgeClient } from '../client'
import type { ScheduledTaskDraft } from '@shared/scheduled-tasks/types'

export const scheduledTasksApi = {
  list() {
    return bridgeClient.invoke('scheduled-tasks:list')
  },

  create(draft: ScheduledTaskDraft) {
    return bridgeClient.invoke('scheduled-tasks:create', { ...draft })
  },

  update(id: string, draft: ScheduledTaskDraft) {
    return bridgeClient.invoke('scheduled-tasks:update', id, { ...draft })
  },

  delete(id: string) {
    return bridgeClient.invoke('scheduled-tasks:delete', id)
  },

  listRunLogs(taskId?: string) {
    return bridgeClient.invoke('scheduled-tasks:list-run-logs', taskId)
  },

  runNow(id: string) {
    return bridgeClient.invoke('scheduled-tasks:run-now', id)
  },

  onChanged(callback: (payload: import('@shared/scheduled-tasks/types').ScheduledTasksChangedPayload) => void) {
    return bridgeClient.on('scheduled-tasks:changed', callback)
  },

  onAgentPromptCompleted(
    callback: (payload: import('@shared/scheduled-tasks/types').ScheduledTaskAgentPromptCompletedPayload) => void,
  ) {
    return bridgeClient.on('scheduled-tasks:agent-prompt-completed', callback)
  },
}

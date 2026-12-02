export { bridgeClient } from './client'
export { appApi } from './api/app'
export { demoApi } from './api/demo'
export { agentApi } from './api/agent'
export { workflowApi } from './api/workflow'
export { lowCodeApi } from './api/lowcode'
export { terminalApi } from './api/terminal'
export { scheduledTasksApi } from './api/scheduled-tasks'
export { documentApi } from './api/document'
export { requirementApi } from './api/requirement'
export { screenshotApi } from './api/screenshot'
export { musicApi } from './api/music'
export { useBridgeEvent } from './composables/useBridgeEvent'

import { appApi } from './api/app'
import { demoApi } from './api/demo'
import { agentApi } from './api/agent'
import { workflowApi } from './api/workflow'
import { lowCodeApi } from './api/lowcode'
import { terminalApi } from './api/terminal'
import { scheduledTasksApi } from './api/scheduled-tasks'
import { documentApi } from './api/document'
import { requirementApi } from './api/requirement'
import { screenshotApi } from './api/screenshot'
import { musicApi } from './api/music'

/** 组件统一从此入口调用，按业务域分组 */
export const bridge = {
  app: appApi,
  demo: demoApi,
  agent: agentApi,
  workflow: workflowApi,
  lowcode: lowCodeApi,
  terminal: terminalApi,
  scheduledTasks: scheduledTasksApi,
  document: documentApi,
  requirement: requirementApi,
  screenshot: screenshotApi,
  music: musicApi,
}

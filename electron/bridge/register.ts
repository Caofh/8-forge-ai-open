import { registerAppHandlers } from './handlers/app'
import { registerDemoHandlers } from './handlers/demo'
import { registerAgentHandlers } from './handlers/agent'
import { registerWorkflowHandlers } from './handlers/workflow'
import { registerLowCodeHandlers } from './handlers/lowcode'
import { registerTerminalHandlers } from './handlers/terminal'
import { registerScheduledTaskHandlers } from './handlers/scheduled-tasks'
import { registerDocumentHandlers } from './handlers/document'
import { registerRequirementHandlers } from './handlers/requirement'
import { registerScreenshotHandlers } from './handlers/screenshot'
import { registerMusicHandlers } from './handlers/music'
import { registerTerminalControlTool } from '../agents/tools/terminal-control'
import { registerSidebarControlTool } from '../agents/tools/sidebar-control'

export function registerBridgeHandlers() {
  registerAppHandlers()
  registerDemoHandlers()
  registerAgentHandlers()
  registerWorkflowHandlers()
  registerLowCodeHandlers()
  registerTerminalHandlers()
  registerScheduledTaskHandlers()
  registerDocumentHandlers()
  registerRequirementHandlers()
  registerScreenshotHandlers()
  registerMusicHandlers()
  registerTerminalControlTool()
  registerSidebarControlTool()
}

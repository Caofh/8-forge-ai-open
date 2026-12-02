import { BrowserWindow } from 'electron'
import type { WorkflowLibraryChange } from '../../shared/workflow/types'

/**
 * 「工作流库被改动了」的广播（新建 / 修改 / 删除）。
 *
 * 唯一的生产者是 Ai-agent 的四个工作流工具（`agents/tools/workflow-manage`）：
 * 它们直接改磁盘，绕过了画布 —— 不通知的话，侧边栏列表停在打开时的样子，
 * 用户会以为「AI 说建好了，其实没建」。
 *
 * 渲染层只按这个信号**重读列表**，不碰当前打开的画布：用户可能正在画布上有
 * 未保存的改动，替他把 `workflow.value` 换掉等于悄悄丢掉那些改动。
 */
export function publishWorkflowLibraryChanged(change: WorkflowLibraryChange) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('workflow:library-changed', change)
    }
  }
}

/**
 * 应用重启的唯一入口（多处都会用到：数据导入、安装更新、用户手动重启）。
 *
 * 为什么不直接 `app.relaunch(); app.exit(0)`：
 *  1. 退出前要主动让渲染进程有机会收到通知（例如导入结果提示、重启中的蒙层），
 *     这需要一个「先通知、再退出」的统一节奏，而不是让界面被硬切掉；
 *  2. `app.exit()` 会跳过正常退出流程，进程里还缓冲着的运行时事件需要先显式落盘
 *     （否则最后一批文字 / 事件会凭空消失）。
 *
 * 本模块只负责重启，不负责判断是否允许重启。
 */
import { app, BrowserWindow } from 'electron'
import type { AppRestartingPayload } from '@shared/bridge/ipc'
import { flushRuntimeEventWriter } from '../agents/sql-DB/session-db'
import { flushRendererEvents } from '../agents/runtime/recorder'

/** 重启前给渲染层推送事件的频道（界面据此显示「正在重启…」并停止交互）。 */
export const APP_RESTARTING_CHANNEL = 'bridge:restarting'

/** 等待渲染进程处理完「即将重启」事件的时间（毫秒）。 */
const NOTIFY_GRACE_MS = 400

function notifyRenderers(reason: AppRestartingPayload['reason']): void {
  const payload: AppRestartingPayload = { reason }
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue
    try {
      const contents = window.webContents
      if (contents.isDestroyed()) continue
      contents.send(APP_RESTARTING_CHANNEL, payload)
    } catch {
      // 单个窗口推送失败不能影响整体重启
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 退出前把缓冲中的数据收尾（失败不阻断重启：用户按下的就是重启）。 */
function flushPendingWrites(): void {
  try {
    flushRuntimeEventWriter()
  } catch (error) {
    console.warn('[app-restart] failed to flush runtime events before restart:', error)
  }
  try {
    flushRendererEvents()
  } catch (error) {
    console.warn('[app-restart] failed to flush renderer events before restart:', error)
  }
}

/**
 * 重启应用：通知界面 → 等待一帧 → 落盘缓冲 → `app.relaunch()` + `app.exit(0)`。
 *
 * 成功后该函数不会返回（进程会退出）；`relaunch` 本身失败时抛出，由调用方决定如何提示。
 */
export async function relaunchApp(
  reason: AppRestartingPayload['reason'] = 'restart',
): Promise<void> {
  notifyRenderers(reason)
  await delay(NOTIFY_GRACE_MS)
  flushPendingWrites()
  // 显式传 execPath / argv：打包后 execPath 是应用可执行文件，开发环境 argv[1] 是入口脚本，
  // 不传的话 relaunch() 在部分场景会拉起错误的目标。
  app.relaunch({ execPath: process.execPath, args: process.argv.slice(1) })
  app.exit(0)
}

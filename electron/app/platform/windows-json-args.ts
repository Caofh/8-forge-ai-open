/**
 * Windows 上「工具参数里的反斜杠」补救 —— 主进程侧的薄封装。
 *
 * 真正的判定逻辑在 `shared/agents/backslash-json.ts`：渲染层（工作流面板的
 * JSON 编辑器）与主进程（工具执行、工作流插值）必须用同一套规则，否则会出现
 * 「编辑器显示得对、执行时却丢了参数」这种两端口径不一致的问题。
 *
 * 这里只负责一件事：**是否启用**。非 Windows 上恒返回 `null`，调用点保持
 * 原有的「解析失败就当空对象」行为，macOS / Linux 一字不变。
 */

import { IS_WINDOWS } from './index'
import { repairBackslashJson } from '../../../shared/agents/backslash-json'

/**
 * 尝试把一段「反斜杠没转义」的 JSON 修好。
 *
 * @param options.isWindows 仅供测试注入；生产调用点不传，取 `IS_WINDOWS`。
 * @returns 修好且能 `JSON.parse` 的文本；非 Windows、或修不好时返回 `null`。
 */
export function repairWindowsBackslashJson(
  text: string,
  options: { isWindows?: boolean } = {},
): string | null {
  if (!(options.isWindows ?? IS_WINDOWS)) return null
  return repairBackslashJson(text)
}

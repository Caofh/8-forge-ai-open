import { bridgeClient } from '../client'
import type {
  ScreenshotEditorRequestPayload,
  ScreenshotPinRequestPayload,
  ScreenshotRequestPayload,
  ScreenshotTaskActivityPayload,
  ScreenshotTaskProgressPayload,
  ScreenshotTaskResultPayload,
} from '@shared/bridge/ipc'
import type { AgentScreenshotTask } from '@shared/agents/types'
import type { ScreenshotTargetLanguageId } from '@shared/agents/screenshot-languages'

/**
 * 截图浮层的渲染层入口。
 *
 * 独立成一个 api 文件而不是并入 appApi：截图的四个通道（capture / close /
 * run-task / open-screen-permission）只服务于浮层窗口，混进 appApi 会让
 * 「窗口管理」那一组接口里混进一条依赖模型的业务链路。
 */
export const screenshotApi = {
  /** 拉起系统截图并打开浮层；用户取消或未授权时返回 null。 */
  capture(): Promise<ScreenshotRequestPayload | null> {
    return bridgeClient.invoke('screenshot:capture')
  },

  /**
   * 滚动截屏（长截图）：框一块区域，边滚边抓帧，最后拼成一张长图
   * （进剪贴板 + 打开截图编辑器）。
   *
   * 与 `capture()` 并列而不是复用它：产物完全不同（长图 vs 译文小卡片），
   * 也不需要渲染层再渲染一次，因此只返回「有没有截成」。
   */
  scrollCapture(): Promise<boolean> {
    return bridgeClient.invoke('screenshot:scroll-capture')
  },

  /**
   * 划词翻译：读取当前选中的文字并打开同一个浮层。
   *
   * 返回 null 表示「没读成 / 不支持」——但注意主进程在「读不到文字」时**仍会打开面板**
   * 并在载荷里带上 `selectionFailure`，因为快捷键没有可见反馈的话，用户无法判断是
   * 快捷键没生效还是自己没选中。null 只出现在真正无法继续的情形（平台不支持等）。
   */
  translateSelection(): Promise<ScreenshotRequestPayload | null> {
    return bridgeClient.invoke('screenshot:selection')
  },

  /** 关闭当前截图面板。 */
  close() {
    return bridgeClient.invoke('screenshot:close')
  },

  /**
   * 对截图执行「提取文字」（ocr）或「AI翻译」（translate），或临时问 AI（ask）。
   *
   * `targetLanguage` 只对翻译生效：面板上的语言下拉框改了就立刻生效，因此每次翻译
   * 都把当前值带上（缺省时主进程按默认语言＝简体中文处理）。
   *
   * `text` 的含义随 `task` 变：`ocr` / `translate` 时它是「划词翻译」的原文（有值时
   * 主进程走纯文本任务、忽略 `dataUrl`，见 runSelectionTask）；`ask` 时它是**用户的
   * 问题**，与可选的 `dataUrl` 一起下发（见 runAskTask）。三个来源共用这一条通道，
   * 是因为流式增量、结果回推、错误处理三者完全一致，没必要开第二条。
   *
   * `extraImages` 只对 `ask` 有意义：问AI 页可以贴多张图（需求 2026-10-23
   * 「可上传多张图片，不限制张数」）。多出来的那些单独走这个字段，而不是把
   * `dataUrl` 改成数组 —— 后者会让 ocr / translate 两条既有的单图链路一起改，
   * 而它们本来就只有一张图。
   */
  runTask(
    task: AgentScreenshotTask,
    dataUrl: string,
    runId?: string,
    targetLanguage?: ScreenshotTargetLanguageId,
    text?: string,
    extraImages?: string[],
  ): Promise<ScreenshotTaskResultPayload> {
    return bridgeClient.invoke('screenshot:run-task', {
      task,
      dataUrl,
      runId,
      targetLanguage,
      text,
      extraImages,
    })
  },

  /** 把卡片内容高度报给主进程，让面板窗口跟着内容长高（超长则内部滚动）。 */
  resizePanel(contentHeight: number) {
    return bridgeClient.invoke('screenshot:resize-panel', contentHeight)
  },

  /**
   * 停止正在跑的问答（卡片上的「停止」按钮）。
   *
   * 返回值只说明「主进程里还有没有这条任务」，属于诊断信息。渲染层**不**用它决定
   * 是否显示「已停止」：模型刚好答完的那一瞬间这里也会返回 true，用它判断会在一条
   * 完整回答下面挂一句「已停止生成」（见 ScreenshotOverlay.vue 的 stopAsk）。
   *
   * `runId` 必须与发起时一致：面板会被复用成新的一次截图，按窗口停会让用户
   * 掐掉自己**刚发出**的那一问。
   */
  abortTask(task: AgentScreenshotTask, runId?: string): Promise<boolean> {
    return bridgeClient.invoke('screenshot:abort-task', { task, runId })
  },

  /** 打开系统「屏幕录制」权限设置页。 */
  openScreenPermission() {
    return bridgeClient.invoke('screenshot:open-screen-permission')
  },

  /**
   * 打开系统权限设置页（划词翻译读不到选中文字时的引导出口）。
   *
   * 为什么不在渲染层直接 `openExternal`：与「屏幕录制」保持同一个口径 —— 权限相关的
   * 地址只在主进程定义一处（见 electron/screenshot/service.ts 的常量），
   * 免得系统设置页的锚点在两个地方各写一份、升级 macOS 后只改了其中一处。
   */
  openSelectionPermission() {
    return bridgeClient.invoke('screenshot:open-selection-permission')
  },

  /** 主进程把「本次要处理的截图」推给面板（面板就绪后触发）。 */
  onRequest(callback: (payload: ScreenshotRequestPayload) => void) {
    return bridgeClient.on('screenshot:request', callback)
  },

  onTaskResult(callback: (payload: ScreenshotTaskResultPayload) => void) {
    return bridgeClient.on('screenshot:task-result', callback)
  },

  /**
   * 任务进行中的流式增量（打字机效果）。
   *
   * 与 onTaskResult 分开订阅：增量的语义是「把这段追加到结果里」，而结果事件的语义是
   * 「这份文本就是最终答案」（渲染层直接覆盖）。两者混在一条通道里就得靠额外字段区分，
   * 而调用方真正关心的差异恰恰是「追加还是覆盖」。
   */
  onTaskProgress(callback: (payload: ScreenshotTaskProgressPayload) => void) {
    return bridgeClient.on('screenshot:task-progress', callback)
  },

  /**
   * 「问AI」正在跑哪个工具（`tool` 为空串表示这一轮工具结束）。
   *
   * 与 `onTaskProgress` 分开而不是复用：那条通道的 `delta` 是回答正文，
   * 渲染层会把它拼进回答逐字演出来，混入工具名会让用户读到 `read_file` 这种字样。
   */
  onTaskActivity(callback: (payload: ScreenshotTaskActivityPayload) => void) {
    return bridgeClient.on('screenshot:task-activity', callback)
  },

  onTaskError(callback: (message: string) => void) {
    return bridgeClient.on('screenshot:task-error', callback)
  },

  /**
   * 打开截图编辑器（面板上的「编辑截图」）。
   *
   * `dataUrl` 可以省略：主进程缓存了最近一次截图，面板刚拿到图就点编辑的常态不需要
   * 再把几 MB 的像素回传一遍。返回 false = 当前没有可编辑的图。
   */
  openEditor(dataUrl?: string): Promise<boolean> {
    return bridgeClient.invoke('screenshot:open-editor', dataUrl ? { dataUrl } : undefined)
  },

  /** 关闭编辑器；`copy` 为真时先把 `dataUrl` 写进剪贴板（对号），否则什么都不做（叉号）。 */
  closeEditor(payload?: { copy?: boolean; dataUrl?: string }): Promise<boolean> {
    return bridgeClient.invoke('screenshot:close-editor', payload)
  },

  /** 「下载图片」：返回落盘路径，用户取消时为 null。 */
  downloadEditorImage(dataUrl: string, name?: string): Promise<string | null> {
    return bridgeClient.invoke('screenshot:editor-download', { dataUrl, name })
  },

  /**
   * 「固定到屏幕」：主进程开一扇独立置顶小窗。
   *
   * `locale` 是那扇小窗的关闭按钮 title 用的（页面由主进程拼出来，拿不到 vue-i18n）。
   */
  pinEditorImage(payload: ScreenshotPinRequestPayload): Promise<boolean> {
    return bridgeClient.invoke('screenshot:editor-pin', payload)
  },

  /** 主进程推给编辑器的「这次要画哪张图」。 */
  onEditorRequest(callback: (payload: ScreenshotEditorRequestPayload) => void) {
    return bridgeClient.on('screenshot:editor-request', callback)
  },
  /**
   * 编辑器里的 ⌘Z（**主进程拦下来**的那一下）。
   *
   * 渲染层自己也监听了 ⌘Z（见 onKeydown），但 macOS 上应用的 Edit → Undo 菜单加速键
   * 会先吃掉这一下，页面收不到事件。因此主进程在 `before-input-event` 里拦下并回推，
   * 这条订阅是「键盘撤回」在打包版里唯一可靠的路径。两条路径都调同一个 undo()。
   */
  onEditorUndo(callback: () => void) {
    return bridgeClient.on('screenshot:editor-undo', callback)
  },

  /**
   * 同步「编辑器里的文字输入框是否正在被输入」。
   *
   * 主进程拦 ⌘Z 时会 `preventDefault()`，那是为了绕开菜单加速键；但正在打字的文本框
   * 需要自己原生的撤销，因此输入框获得 / 失去焦点时各同步一次状态（见 editor.ts 的
   * `installUndoShortcut`）。
   */
  setEditorTyping(typing: boolean): Promise<void> {
    return bridgeClient.invoke('screenshot:editor-typing', typing)
  },
}

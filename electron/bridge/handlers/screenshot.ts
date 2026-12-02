import { ipcMain, nativeImage } from 'electron'
import type { AgentScreenshotTask } from '../../../shared/agents/types'
import { AgentErrors } from '../../../shared/agents/errors'
import type { ScreenshotTargetLanguageId } from '../../../shared/agents/screenshot-languages'
import type { ScreenshotPinRequestPayload, ScreenshotPinResizePayload } from '../../../shared/bridge/ipc'
import { agentService } from '../../agents/service'
import {
  closeScreenshot,
  getLastCapture,
  openSelectionPermissionSettings,
  openScreenCaptureSettings,
  triggerScrollCapture,
  triggerScreenshotCapture,
  triggerSelectionTranslate,
} from '../../screenshot/service'
import { handleScrollToolbarAction } from '../../screenshot/scroll'
import {
  closePinnedWindow,
  closeScreenshotEditor,
  copyEditorImage,
  downloadEditorImage,
  openScreenshotEditor,
  pinScreenshotImage,
  resizePinnedWindow,
  setEditorTyping,
} from '../../screenshot/editor'
import { cancelPickerSelection, confirmPickerSelection } from '../../screenshot/picker'
import {
  flushScreenshotTaskProgress,
  resizeScreenshotPanel,
  sendScreenshotTaskActivity,
  sendScreenshotTaskError,
  sendScreenshotTaskProgress,
  sendScreenshotTaskResult,
} from '../../screenshot/window'

/**
 * 截图面板的 IPC 入口。
 *
 * 为什么单独一个 handler 文件、而不是塞进 app.ts / agent.ts：截图跨了「系统命令
 * （screencapture）+ 窗口（面板）+ 模型（视觉任务）」三块，塞进任一边都会让那个
 * 文件同时承担它原本不该知道的职责（app.ts 不该懂模型，agent.ts 不该懂窗口）。
 */
export function registerScreenshotHandlers() {
  /**
   * 正在跑的「问AI」任务：key = `<runId>\0<task>`，value = 该任务的中止控制器。
   *
   * ── 为什么按 runId 而不是按窗口 ─────────────────────────────────────────
   * 面板窗口是被复用的：用户按 ⌥F 问一句、不等它答完又按一次 ⌥F，同一个 webContents
   * 里可能同时有两次任务的残留事件。停止按钮只该掐掉**当前这一条**，按窗口存会让
   * 「停上一次」变成「停掉我刚刚发出的这一问」。
   *
   * ── 为什么 task 也在 key 里 ─────────────────────────────────────────────
   * 同一次截图下，翻译与问AI 可以先后发起（切页会补跑识别、随后又发问）。带上 task
   * 才不会把正在跑的翻译误当成问答掐掉。
   */
  const activeAskTasks = new Map<string, AbortController>()
  const askTaskKey = (runId: string | undefined, task: string) => `${runId ?? ''}\u0000${task}`

  /**
   * 掐掉所有正在跑的面板任务。只在「面板即将被关掉」时用（打开编辑器 / 面板自己收尾）。
   *
   * 渲染层的 `closeOverlay()` 也会中止当前那条问答，但那只覆盖「用户点关闭」与
   * 「点编辑截图」这两条**由渲染层发起**的路径。一旦面板在渲染层还没准备好时就先关
   *（页面还在加载、IPC 抛错、组件已卸载），那条中止就不会发生，模型会一路跑到超时。
   * 主进程这一层是兜底，且它是唯一能确定「这条任务属于一扇即将消失的窗口」的地方。
   */
  const abortAllPanelTasks = () => {
    for (const controller of activeAskTasks.values()) {
      controller.abort(new Error(AgentErrors.ABORTED))
    }
    activeAskTasks.clear()
  }

  /**
   * 拉起系统框选并打开结果面板。
   *
   * 返回 payload（而不是 void）是为了让渲染层的按钮也能触发同一条链路——
   * 快捷键那边不需要返回值，但两条入口共用实现，返回值顺带就有了。
   * 用户按 Esc 取消 / 未授权时返回 null（不抛错），调用方据此静默结束。
   */
  ipcMain.handle('screenshot:capture', async () => {
    return triggerScreenshotCapture()
  })

  /**
   * 划词翻译：读取当前选中的文字并打开同一个面板。
   *
   * 与 `screenshot:capture` 并列而不是合成一条：两条链路的**取词方式**完全不同
   * （系统框选 vs 辅助功能/剪贴板），但落点（同一个面板、同一套任务）是同一个。
   * 合成一条就得在里面分支「这次到底是图还是文字」，反而更难读。
   */
  ipcMain.handle('screenshot:selection', async () => {
    return triggerSelectionTranslate()
  })

  /**
   * 滚动截屏（长截图）。与 `screenshot:capture` 是并列两条链路，见 scroll.ts 的文件头。
   *
   * 返回 boolean 而不是 payload：它的产物是一张长图（直接进剪贴板 + 编辑器），
   * 不需要在渲染层再渲染一次 → 渲染层只关心「有没有截成」，用来决定要不要给提示。
   */
  ipcMain.handle('screenshot:scroll-capture', async () => {
    return triggerScrollCapture()
  })

  /**
   * 滚动截屏工具栏上的动作（完成 / 取消 / 放大 / 滚轮转发）。
   *
   * 只接受来自**当前那次滚动截屏工具栏**的消息：`handleScrollToolbarAction` 内部按
   * `event.sender.id` 与活动会话比对，别处 invoke 无效（与 picker 的确认通道同一套做法）。
   */
  ipcMain.handle(
    'screenshot:scroll-action',
    (event, payload: { action: 'finish' | 'cancel' | 'zoom' | 'forward-wheel'; zoom?: boolean; deltaY?: number }) => {
      handleScrollToolbarAction(event.sender.id, payload)
    },
  )

  ipcMain.handle('screenshot:close', () => {
    closeScreenshot()
  })

  /**
   * 面板把卡片内容高度报上来，窗口跟着长高。
   *
   * 为什么不让主进程自己算：译文长度完全由模型决定，主进程拿不到；渲染层用
   * ResizeObserver 观察真实 DOM 高度最直接（见 window.ts 的 resizeScreenshotPanel）。
   */
  ipcMain.handle('screenshot:resize-panel', (_, contentHeight: number) => {
    resizeScreenshotPanel(contentHeight)
  })

  /**
   * 执行截图任务（提取文字 / AI翻译），或把用户的一句话交给模型（问AI）。
   *
   * 结果既有返回值、也走事件回推：
   *  - 返回值给「直接 await 的调用方」用（简单、可 catch）；
   *  - 事件给面板用，保证结果一定落在**当前那个**面板窗口上，而不是当初发起
   *    调用的渲染进程——面板可能已被关掉重开，此时 `send` 会静默丢弃，
   *    不会把异常抛回一个已不存在的页面。
   *
   * `runId` 原样透传：连按两次 ⌘⇧S 时，第一次的任务可能还在跑，带上它才能让
   * 晚到的结果回落到它该在的那一次截图（渲染层据此丢弃不匹配的结果）。
   *
   * `targetLanguage` 同样透传：面板上的语言下拉框改了语言就要立刻生效，因此每次
   * 「AI翻译」都带上当前选中的值；主进程再做一次归一化（非法值回落简体中文），
   * 不信任渲染层传来的字符串能直接进提示词。
   *
   * 多带一个字段不会破坏旧调用方：`targetLanguage` 是可选参数，缺省时按默认语言
   * （简体中文）翻译，也就是「旧行为里选中文的那一半」。
   *
   * 流式（2026-10 新增）：任务内部走 SSE，增量经 `screenshot:task-progress` 推给面板，
   * 让结果区有打字机效果；**返回值仍是完整文本**，两条路都保留 ——
   * 事件服务于「看着它在写」，返回值服务于「await 拿最终结果」这一确定语义。
   * 增量一律带上 runId，理由与结果回推相同（见上面的说明）。
   */
  ipcMain.handle(
    'screenshot:run-task',
    async (_, payload: {
      task: AgentScreenshotTask
      dataUrl: string
      /**
       * `text` 的含义随 `task` 变：`ocr` / `translate` 时是划词原文（有值走**纯文本**
       * 任务，`dataUrl` 可以为空串）；`ask` 时是**用户写的问题**，`dataUrl` 是可选上下文。
       * 三条路共用同一套流式与去壳逻辑，只是「user 消息里放什么」不同。
       */
      text?: string
      runId?: string
      targetLanguage?: ScreenshotTargetLanguageId
      /**
       * 额外的图片（`ask` 专用）：`dataUrl` 是主图，这里放第二张起的那些。
       * 见 shared/bridge/ipc.ts 的同名字段说明。
       */
      extraImages?: string[]
    }) => {
      try {
        /**
         * 三条任务的落点（顺序有意义）：
         *   1. `ask`（问AI）：`text` 是**用户写的问题**，`dataUrl` 是可选的截图上下文，
         *      两者可以同时存在。必须先判，否则会被下面的「有 text 就走划词翻译」吃掉；
         *   2. 有 `text` 无图 → 划词翻译（纯文本任务）；
         *   3. 其余 → 截图任务（OCR / AI翻译）。
         */
        if (payload.task === 'ask') {
          /*
           * 每次问答一个 controller：停止按钮经 `screenshot:abort-task` 找到它。
           *
           * 为什么在这里建而不是在 service 里：controller 的生命周期就是「这一次 IPC
           * 调用」，它属于通道而不是模型层；service 只接收一个 signal，不该知道
           * 「谁在什么时机取消我问的」。
           */
          const key = askTaskKey(payload.runId, payload.task)
          const controller = new AbortController()
          // 同 key 上一条若还在跑（理论上不该发生）：先收掉，避免 map 泄漏。
          activeAskTasks.get(key)?.abort(new Error(AgentErrors.ABORTED))
          activeAskTasks.set(key, controller)
          try {
            const askResult = await agentService.runAskTask(
              payload.text ?? '',
              payload.dataUrl,
              (delta) => sendScreenshotTaskProgress({
                task: 'ask',
                delta,
                runId: payload.runId,
              }),
              payload.extraImages,
              // 工具在进行中时先报出名字：一次「读文件 → 改 → 跑测试」十几秒不吐字，
              // 卡片上若只有一句「正在查询…」，用户分辨不出在干活还是卡死。
              (tool) => sendScreenshotTaskActivity({ task: 'ask', tool, runId: payload.runId }),
              controller.signal,
            )
            const withRunId = { ...askResult, runId: payload.runId }
            sendScreenshotTaskResult(withRunId)
            return withRunId
          } finally {
            // 只有自己仍是当前那一条时才删：否则会把后来者的 controller 删掉，
            // 那个任务的停止按钮从此失效。
            if (activeAskTasks.get(key) === controller) activeAskTasks.delete(key)
          }
        }

        const result = payload.text
          ? await agentService.runSelectionTask(
            payload.text,
            payload.targetLanguage,
            (delta) => sendScreenshotTaskProgress({
              task: 'translate',
              delta,
              runId: payload.runId,
            }),
          )
          : await agentService.runScreenshotTask(
            payload.task,
            payload.dataUrl,
            payload.targetLanguage,
            (delta) => sendScreenshotTaskProgress({
              task: payload.task,
              delta,
              runId: payload.runId,
            }),
          )
        const withRunId = { ...result, runId: payload.runId }
        sendScreenshotTaskResult(withRunId)
        return withRunId
      } catch (error) {
        // IPC 只能回传可序列化的错误，这里统一转成字符串；渲染层用 translateError 还原文案。
        const message = error instanceof Error ? error.message : String(error)
        /*
         * 用户主动停止：**不**推 `screenshot:task-error`。
         * 那条通道会让卡片上出现一行红色错误（「已停止生成」在这里读起来像出错了）。
         * 停止是用户自己点的正常收尾，渲染层自己会收掉「回答中」状态。
         */
        if (message !== AgentErrors.ABORTED) {
          sendScreenshotTaskError(message)
        } else {
          /*
           * 停止：把缓冲区里最后 40ms 的正文推出去再抛。
           * 渲染层要靠这些增量拼出「已写出的半段」并留在结果区（见 submitAsk 的 catch），
           * 丢掉它们会让界面停在上一次 flush 的位置。
           */
          flushScreenshotTaskProgress()
        }
        throw new Error(message)
      }
    },
  )

  /**
   * 停止正在跑的问答。
   *
   * 返回 boolean 只表示「主进程里有没有找到这条任务」，属于诊断信息：
   * 渲染层**不**用它决定是否显示「已停止」—— 那个判断必须来自请求真的以
   * `agent.errors.aborted` 结束（模型刚好答完的那一瞬间，这里会返回 true 但任务其实是
   * 正常成功的，见 ScreenshotOverlay.vue 的 stopAsk）。
   */
  ipcMain.handle('screenshot:abort-task', (_, payload: { task: AgentScreenshotTask; runId?: string }) => {
    const controller = activeAskTasks.get(askTaskKey(payload.runId, payload.task))
    if (!controller) return false
    controller.abort(new Error(AgentErrors.ABORTED))
    return true
  })

  ipcMain.handle('screenshot:open-screen-permission', () => {
    openScreenCaptureSettings()
  })

  /** 划词翻译的取词依赖「辅助功能」授权，这条通道给面板上的引导按钮用。 */
  ipcMain.handle('screenshot:open-selection-permission', () => {
    openSelectionPermissionSettings()
  })

  /**
   * 面板上的「编辑截图」：打开编辑器窗口并把图推过去，然后**关掉面板**。
   *
   * 图的来源有两条，优先级明确：
   *   1. 渲染层显式传来的 `dataUrl`（面板可能已经对图做过处理，以它为准）；
   *   2. 主进程缓存的「最近一次截图」（用户刚框完就点编辑的常态，省一次几 MB 的跨进程搬运）。
   * 两者都没有时返回 false —— 此时面板上没有任何可编辑的像素。
   *
   * ── 为什么关面板放在主进程，而不是等渲染层自己调 closeOverlay ────────────
   * 渲染层确实也会调（见 ScreenshotOverlay.vue 的 openEditor），但那是**异步的一跳**：
   * 编辑器窗口先 `show()` + `focus()` 抢到前台，面板的 `close()` 才排到队列里。实测在
   * 编辑器铺满工作区的那一瞬间，面板（alwaysOnTop 的 420px 卡片）仍浮在编辑器之上 ——
   * 也就是需求图 6 里「原 AI 翻译弹窗没有取消」的样子；用户若不点面板上的叉，
   * 它会一直压着编辑器。
   *
   * 顺序改成：先关面板，再开编辑器。两边都关是刻意的 —— 主进程这一下保证「点完编辑
   * 截图，屏幕上不会再留着那张卡片」，渲染层那一下保证「面板内的定时器 / 中止逻辑
   * 也走了一遍」（closeScreenshotOverlay 对已关闭的窗口是空操作，重复调用无害）。
   *
   * 中止在跑的任务同样放在关窗之前：面板一消失，它推回来的增量就没人接了。
   */
  ipcMain.handle('screenshot:open-editor', (_, payload?: { dataUrl?: string }) => {
    const cached = getLastCapture()
    const dataUrl = payload?.dataUrl?.trim() || cached?.dataUrl || ''
    if (!dataUrl) return false
    /**
     * 尺寸优先用缓存里那份：它是 `nativeImage` 报的**真实像素**尺寸。
     * 渲染层传来的图若被压缩过（面板压体积是为了发模型），尺寸与之不符时窗口会算错大小。
     */
    const image = cached && cached.dataUrl === dataUrl ? cached : null
    const size = image
      ? { width: image.width, height: image.height }
      : measureDataUrl(dataUrl)
    if (!size.width || !size.height) return false

    /*
     * 先建编辑器、确认它真的开起来了，再关面板 —— 顺序不能反过来。
     * 反过来的话，`loadURL` 失败（dev server 挂了 / index.html 缺失）时用户会看到
     * 「面板没了、编辑器也没出来」，什么都没了。`openScreenshotEditor` 是同步建窗、
     * 同步返回的，因此这一步拿到的是「窗口建出来了没有」，而不是「页面加载完了没有」。
     */
    const opened = openScreenshotEditor({
      dataUrl,
      width: size.width,
      height: size.height,
      // 编辑器落在「用户刚框的那块屏」上：多屏时把它甩到主屏会很突兀。
      anchor: cached?.anchor,
    })
    if (!opened) return false
    /*
     * 关面板放到下一轮事件循环：`ipcMain.handle` 的返回值（也就是渲染层那个
     * `await openEditor()`）是在 handler **返回之后**才发回去的。若在这里同步
     * 销毁调用方的窗口，这条回复就发不到一个还活着的 webContents 上，
     * 渲染层那个 await 会一直悬着。`setImmediate` 让回复先发出去、窗口再关，
     * 几毫秒的差别在观感上仍然是「同时」。
     */
    setImmediate(() => {
      abortAllPanelTasks()
      closeScreenshot()
    })
    return true
  })

  /**
   * 编辑器的两个收尾动作：叉号（什么都不做，直接关）与对号（先写剪贴板再关）。
   *
   * 写剪贴板放在主进程：渲染层的 `navigator.clipboard.write` 在 Electron 里写图片不可靠
   * （与 src/utils/image-copy.ts 的结论一致），而 `copy` 为真时窗都要关了，
   * 渲染层再等一次异步返回没有意义。
   *
   * ── 复制失败时**不关窗** ─────────────────────────────────────────────────
   * 返回值就是「复制成功了没有」。渲染层拿到 false 时保持窗口开着并提示一句
   *（见 ScreenshotEditor.vue 的 confirmAndClose）：关掉之后用户既不知道失败、
   * 也没法重试，而这次编辑的标注全在内存里，一关就没了。
   * 叉号（`copy` 不为真）永远返回 true —— 那是「什么都别做，直接关」。
   */
  ipcMain.handle('screenshot:close-editor', (_, payload?: { copy?: boolean; dataUrl?: string }) => {
    if (!payload?.copy) {
      closeScreenshotEditor()
      return true
    }
    const copied = payload.dataUrl ? copyEditorImage(payload.dataUrl) : false
    if (!copied) return false
    closeScreenshotEditor()
    return true
  })

  /** 「下载图片」：返回落盘路径，取消时为 null。 */
  ipcMain.handle('screenshot:editor-download', (_, payload: { dataUrl: string; name?: string }) => {
    return downloadEditorImage(payload.dataUrl, payload.name)
  })

  /**
   * 「固定到屏幕」：开一扇独立置顶小窗（`locale` 决定那扇窗里关闭按钮的文案）。
   *
   * `closeEditor` 为真时（编辑器的按钮就是这么调的），钉住成功之后顺手关掉编辑器 ——
   * 见 ScreenshotPinRequestPayload 里那段说明。关窗放在**本次调用内**，因此渲染层
   * 不需要再补一跳 IPC，也不存在「固定窗已出现、编辑器还压在上面」的中间态。
   */
  ipcMain.handle('screenshot:editor-pin', async (_, payload: ScreenshotPinRequestPayload) => {
    const pinned = await pinScreenshotImage(payload)
    /*
     * 关编辑器放到下一轮事件循环，理由与 `screenshot:open-editor` 里那段相同：
     * 在 handler 返回之前销毁调用方窗口，这次 IPC 的返回值就发不回去了（渲染层的
     * `await pinEditorImage(...)` 会一直悬着）。固定窗此时已经显示出来了，晚几毫秒
     * 关掉编辑器在观感上仍然是「同时」。
     */
    if (pinned && payload.closeEditor) setImmediate(() => closeScreenshotEditor())
    return pinned
  })

  /**
   * 固定窗上的关闭按钮：按发起者找到那扇窗并销毁。
   *
   * 页面不能自己 `window.close()`（见 ipc.ts 里的说明），因此这条通道是关闭按钮唯一
   * 生效的路径。用 `event.sender` 而不是「关掉所有固定窗」：用户可以同时钉好几张图，
   * 点哪张的关闭按钮就只关哪张。
   */
  ipcMain.handle('screenshot:editor-pin-close', (event) => {
    closePinnedWindow(event.sender.id)
  })

  /**
   * 固定窗上的拖角缩放：按 `event.sender` 找到那扇窗，改它的窗口矩形。
   *
   * 一次性动作，返回值没有意义（页面不需要知道结果），因此返回 void ——
   * 让渲染层 `invoke` 之后不必等一个有意义的值。
   */
  ipcMain.handle('screenshot:editor-pin-resize', (event, payload: ScreenshotPinResizePayload) => {
    resizePinnedWindow(event.sender.id, payload)
  })

  /** 编辑器文字输入框的焦点状态（主进程据此决定要不要拦 ⌘Z，见 editor.ts 的说明）。 */
  ipcMain.handle('screenshot:editor-typing', (_, typing: boolean) => {
    setEditorTyping(typing)
  })

  /**
   * 选择层页面回报「选中了这块」。
   *
   * 由 picker.ts 校验 `event.sender.id` 是否属于当前选择层窗口 —— 只有选择层自己
   * 能确认选区，别处一调不能替用户「确认」掉。
   */
  ipcMain.handle('screenshot:picker-confirm', (event, payload: { displayId: number; rect: { x: number; y: number; width: number; height: number } }) => {
    if (!payload || typeof payload.displayId !== 'number' || !payload.rect) return
    confirmPickerSelection(event.sender.id, payload.displayId, payload.rect)
  })

  /** 选择层页面回报「取消」（Esc / 关窗）。 */
  ipcMain.handle('screenshot:picker-cancel', (event) => {
    cancelPickerSelection(event.sender.id)
  })
}

/**
 * 读一张 dataURL 的真实像素尺寸。
 *
 * 主进程没有 DOM，但 `nativeImage` 能直接解 PNG：
 * 只用来「不知道图多大时算窗口大小」，解不出来就返回 0（调用方据此拒绝打开编辑器），
 * 不去猜一个默认尺寸 —— 猜出来的窗口要么裁掉图，要么四周一圈空白。
 */
function measureDataUrl(dataUrl: string): { width: number; height: number } {
  try {
    const comma = dataUrl.indexOf(',')
    if (comma < 0) return { width: 0, height: 0 }
    const image = nativeImage.createFromBuffer(Buffer.from(dataUrl.slice(comma + 1), 'base64'))
    if (image.isEmpty()) return { width: 0, height: 0 }
    return image.getSize()
  } catch {
    return { width: 0, height: 0 }
  }
}

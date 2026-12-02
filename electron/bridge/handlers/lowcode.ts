import { ipcMain } from 'electron'
import type {
  LowCodeCodeAssistRequest,
  LowCodeDataSourceRequest,
  LowCodeExportRequest,
  LowCodeGenerateProtocolRequest,
  LowCodePage,
  LowCodePreviewRequest,
  LowCodeProtocol,
} from '../../../shared/lowcode/types'
import { resolveDataSource, testDataSource } from '../../lowcode/data-source'
import { generateProtocol } from '../../lowcode/ai'
import { assistLowCodeCode } from '../../lowcode/code-assist'
import { listLowCodeModels } from '../../lowcode/model'
import { openLowCodePreview } from '../../lowcode/preview'
import { exportLowCodePage } from '../../lowcode/export'
import { exportComponent, inspectReferenceProject } from '../../lowcode/component-export'
import {
  createPage,
  deletePage,
  deleteProtocol,
  getPage,
  listAllProtocols,
  listPages,
  savePage,
  saveProtocol,
} from '../../lowcode/storage'

/**
 * 「AI 低代码」模块 IPC。
 *
 * 与「文档」「工作流」同款：主进程只做存储 / 发请求 / 调模型，
 * 一切与页面状态相关的判断（选中哪个模块、拖到第几个位置）都在渲染层。
 */
export function registerLowCodeHandlers() {
  ipcMain.handle('lowcode:list-protocols', () => listAllProtocols())

  ipcMain.handle('lowcode:save-protocol', (_, protocol: LowCodeProtocol) => saveProtocol(protocol))

  ipcMain.handle('lowcode:delete-protocol', (_, id: string) => deleteProtocol(id))

  ipcMain.handle(
    'lowcode:generate-protocol',
    async (_, request: LowCodeGenerateProtocolRequest, modelId?: string) => {
      return generateProtocol(request ?? { description: '' }, modelId)
    },
  )

  /**
   * 代码编辑器的 AI 助手（放大编辑右栏）。
   *
   * 与生成模块的区别：这里改的是**已经写在编辑器里**的那一段，
   * 产物还是代码，不做 normalize（用户要的就是自己那套写法被改好）。
   */
  ipcMain.handle(
    'lowcode:assist-code',
    async (_, request: LowCodeCodeAssistRequest) => {
      return assistLowCodeCode(request ?? { prompt: '', code: '', surface: 'code' })
    },
  )

  ipcMain.handle('lowcode:list-pages', () => listPages())

  ipcMain.handle('lowcode:get-page', (_, id: string) => getPage(id))

  ipcMain.handle('lowcode:create-page', (_, name: string) => createPage(name))

  ipcMain.handle('lowcode:save-page', (_, page: LowCodePage) => savePage(page))

  ipcMain.handle('lowcode:delete-page', (_, id: string) => deletePage(id))

  ipcMain.handle('lowcode:resolve-data-source', (_, request: LowCodeDataSourceRequest) => {
    /**
     * 两个入口共用一个 IPC 通道，用 `test` 区分语义：
     *  - 普通解析（模块绑定 / 初始化动作 / 全局变量）：只认 `request` 覆盖；
     *  - 试跑：强制用接口定义上的 `testRequest`，与模块调用互不干扰。
     */
    if (request?.test) return testDataSource(request.dataSource, request.baseData)
    return resolveDataSource(
      request.dataSource,
      request.baseData,
      request?.request,
      request?.blockVars,
    )
  })

  ipcMain.handle('lowcode:list-models', () => listLowCodeModels())

  /**
   * 在系统默认浏览器里预览当前页面。
   *
   * 渲染层把「已算好数据的自包含 HTML」交给主进程，主进程只做两件事：
   * 落到系统临时目录、用默认浏览器打开。为什么不直接在渲染层 window.open：
   * Electron 的 file:// 页面里打开 file:// 会被 Chromium 拦掉，只会得到一张白屏。
   */
  ipcMain.handle('lowcode:preview-page', (_, request: LowCodePreviewRequest) => {
    return openLowCodePreview(request?.html ?? '', request?.pageName ?? 'page')
  })

  /**
   * 把当前页面导出成 .html 文件。
   *
   * 与预览同一份 HTML，差别只在「写到用户选的目录」「可选压缩」「不自动打开」。
   * 目标路径由渲染层在弹窗里选好（含目录与文件名），主进程只做落盘；
   * 传空目录时兜底到系统下载目录，避免用户没选路径就点确定时报错。
   */
  ipcMain.handle('lowcode:export-page', (_, request: LowCodeExportRequest) => {
    return exportLowCodePage(request ?? { html: '' })
  })

  ipcMain.handle('lowcode:inspect-reference-project', (_, rootPath: string) => inspectReferenceProject(rootPath))

  ipcMain.handle('lowcode:export-component', (_, request) => exportComponent(request))
}

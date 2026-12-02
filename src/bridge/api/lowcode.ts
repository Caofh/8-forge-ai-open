import { bridgeClient } from '../client'
import type {
  LowCodeCodeAssistRequest,
  LowCodeDataSource,
  LowCodeDataSourceResult,
  LowCodeExportRequest,
  LowCodeGenerateProtocolRequest,
  LowCodeGenerateProtocolResult,
  LowCodePage,
  LowCodePageMeta,
  LowCodeProtocol,
  LowCodeRequestOverride,
  LowCodeComponentExportRequest,
} from '@shared/lowcode/types'

/**
 * 「AI 低代码」模块渲染层 API。
 *
 * 只做 IPC 转发，不含任何业务判断：页面状态（当前选中的模块、拖拽位置）
 * 由 `LowCodePanel` 持有，这里保持薄薄一层。
 */
export const lowCodeApi = {
  listProtocols() {
    return bridgeClient.invoke('lowcode:list-protocols')
  },

  saveProtocol(protocol: LowCodeProtocol) {
    return bridgeClient.invoke('lowcode:save-protocol', protocol)
  },

  deleteProtocol(id: string) {
    return bridgeClient.invoke('lowcode:delete-protocol', id)
  },

  generateProtocol(request: LowCodeGenerateProtocolRequest, modelId?: string) {
    return bridgeClient.invoke('lowcode:generate-protocol', request, modelId)
  },

  /**
   * 放大编辑右栏 AI 助手：按用户要求改编辑器里当前的这段代码。
   *
   * 与 `generateProtocol` 分开：那条是「从零造模块」，这条是「改已有代码」，
   * 主进程的提示词与产物（代码 vs 协议 JSON）都不同。
   */
  assistCode(request: LowCodeCodeAssistRequest) {
    return bridgeClient.invoke('lowcode:assist-code', request)
  },

  listPages() {
    return bridgeClient.invoke('lowcode:list-pages')
  },

  getPage(id: string) {
    return bridgeClient.invoke('lowcode:get-page', id)
  },

  createPage(name: string) {
    return bridgeClient.invoke('lowcode:create-page', name)
  },

  savePage(page: LowCodePage) {
    return bridgeClient.invoke('lowcode:save-page', page)
  },

  deletePage(id: string) {
    return bridgeClient.invoke('lowcode:delete-page', id)
  },

  resolveDataSource(
    dataSource: LowCodeDataSource,
    baseData?: Record<string, unknown>,
    request?: LowCodeRequestOverride,
    test?: boolean,
    blockVars?: Record<string, unknown>,
    blockId?: string,
  ) {
    return bridgeClient.invoke('lowcode:resolve-data-source', {
      dataSource,
      baseData,
      request,
      test,
      blockVars,
      blockId,
    })
  },

  listModels() {
    return bridgeClient.invoke('lowcode:list-models')
  },

  /**
   * 在系统默认浏览器里预览页面。
   *
   * 传的是渲染层算好的自包含 HTML（数据是快照，已内嵌），主进程只负责落盘 + 打开。
   * 这个能力在浏览器里跑 vite 预览时不可用（没有 IPC），由调用方降级处理。
   */
  previewPage(html: string, pageName: string) {
    return bridgeClient.invoke('lowcode:preview-page', { html, pageName })
  },

  /**
   * 导出为 .html 文件（与预览同一份产物，额外可选压缩）。
   *
   * `targetDir` 由导出弹窗里的「选择目录」拿到；留空由主进程兜底到下载目录。
   * 返回的是最终路径（同名文件会被加 (2) 后缀而不是覆盖）。
   */
  exportPage(request: LowCodeExportRequest) {
    return bridgeClient.invoke('lowcode:export-page', request)
  },

  inspectReferenceProject(rootPath: string) {
    return bridgeClient.invoke('lowcode:inspect-reference-project', rootPath)
  },

  exportComponent(request: LowCodeComponentExportRequest) {
    return bridgeClient.invoke('lowcode:export-component', request)
  },
}

export type {
  LowCodeDataSource,
  LowCodeDataSourceResult,
  LowCodeGenerateProtocolRequest,
  LowCodeGenerateProtocolResult,
  LowCodePage,
  LowCodePageMeta,
  LowCodeProtocol,
}

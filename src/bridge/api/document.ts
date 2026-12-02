import { bridgeClient } from '../client'
import type { MessageAttachment } from '@shared/agents/types'
import type {
  DocumentChangeSummary,
  DocumentChatAppliedBlock,
  DocumentChatApplyState,
  DocumentChatApplyUpdate,
  DocumentChatMessageRecord,
  DocumentChatModelOption,
  DocumentChatProgressEvent,
  DocumentChatRequest,
  DocumentChatResult,
  DocumentDetail,
  DocumentFeishuShare,
  DocumentInfo,
  DocumentLibraryChangePayload,
  DocumentMeta,
  DocumentOrigin,
  DocumentPublishResult,
  DocumentSessionReference,
  DocumentShare,
  DocumentSharingAccess,
  DocumentSpace,
  DocumentSpaceNode,
  DocumentStorageInfo,
  FeishuChannelStatus,
  FeishuConfigInitResult,
  FeishuDryRunResult,
  FeishuLoginStartResult,
  FeishuLoginStatus,
  FeishuPublishResult,
} from '@shared/documents/types'

/** 「文档」模块渲染层 API：空间 / 文档 CRUD + 文档 AI 助手。 */
export const documentApi = {
  listTree() {
    return bridgeClient.invoke('document:list-tree')
  },

  /**
   * 文档库的物理位置（目录 / 文件名 / 绝对路径 / ~ 展示形式）。
   *
   * Ai-agent 的「引入文档」标签要用它告诉模型正文存在哪：文档正文在 SQLite 里、
   * 不在工作区，模型的 read_file 读不到，只能靠 `run_command` + sqlite3 回查。
   * 目录由主进程按运行环境解析（线上 ~/8-forge-ai、本地开发 ~/8-forge-ai-dev），
   * 独立文档窗口还会指回主实例的 sql-DB，所以不能由渲染层自己拼。
   */
  getStorage() {
    return bridgeClient.invoke('document:get-storage')
  },

  createSpace(name: string) {
    return bridgeClient.invoke('document:create-space', name)
  },

  renameSpace(spaceId: string, name: string) {
    return bridgeClient.invoke('document:rename-space', spaceId, name)
  },

  deleteSpace(spaceId: string) {
    return bridgeClient.invoke('document:delete-space', spaceId)
  },

  /**
   * 新建文档。`origin` 只在「从 agent 会话沉淀技术文档」时传入，
   * 手工新建 / 导入不传（详情弹窗的「来自 agent 会话」将显示「-」）。
   */
  create(spaceId: string, title?: string, origin?: DocumentOrigin) {
    return bridgeClient.invoke('document:create', spaceId, title, origin)
  },

  get(documentId: string) {
    return bridgeClient.invoke('document:get', documentId)
  },

  /** 「文档详情」：创建 / 更新时间 + 来源 agent 会话（项目名 - 会话名） */
  getInfo(documentId: string) {
    return bridgeClient.invoke('document:get-info', documentId)
  },

  rename(documentId: string, title: string) {
    return bridgeClient.invoke('document:rename', documentId, title)
  },

  saveContent(documentId: string, content: string) {
    return bridgeClient.invoke('document:save-content', documentId, content)
  },

  move(documentId: string, spaceId: string, position?: number) {
    return bridgeClient.invoke('document:move', documentId, spaceId, position)
  },

  remove(documentId: string) {
    return bridgeClient.invoke('document:delete', documentId)
  },

  listChatMessages(documentId: string) {
    return bridgeClient.invoke('document:list-chat-messages', documentId)
  },

  appendChatMessage(
    documentId: string,
    role: 'user' | 'assistant',
    content: string,
    attachments: MessageAttachment[] = [],
    references: DocumentSessionReference[] = [],
  ) {
    return bridgeClient.invoke('document:append-chat-message', documentId, role, content, attachments, references)
  },

  /** 标记某条助手消息的文档块「已写回正文」 */
  markChatMessageApplied(documentId: string, messageId: string, update: DocumentChatApplyUpdate) {
    return bridgeClient.invoke('document:mark-chat-message-applied', documentId, messageId, update)
  },

  deleteChatMessage(documentId: string, messageId: string) {
    return bridgeClient.invoke('document:delete-chat-message', documentId, messageId)
  },

  clearChatMessages(documentId: string) {
    return bridgeClient.invoke('document:clear-chat-messages', documentId)
  },

  listChatModels() {
    return bridgeClient.invoke('document:list-chat-models')
  },

  runChat(request: DocumentChatRequest) {
    return bridgeClient.invoke('document:run-chat', request)
  },

  abortChat(runId: string) {
    return bridgeClient.invoke('document:abort-chat', runId)
  },

  onChatProgress(callback: (event: DocumentChatProgressEvent) => void) {
    return bridgeClient.on('document:chat-progress', callback)
  },

  /**
   * 文档库被本窗口之外的写入方（Ai-agent 的文档工具）改动。
   *
   * 面板收到后只需重拉目录树：正文始终以库为准，本地不缓存第二份。
   */
  onLibraryChanged(callback: (event: DocumentLibraryChangePayload) => void) {
    return bridgeClient.on('document:library-changed', callback)
  },

  /** 导入本地 .md 文件为新文档（用户取消返回 null） */
  importMarkdown(spaceId: string) {
    return bridgeClient.invoke('document:import-markdown', spaceId)
  },

  /** 导出文档为本地 .md 文件，返回最终路径（用户取消返回 null） */
  exportMarkdown(payload: { title: string; content: string }) {
    return bridgeClient.invoke('document:export-markdown', payload)
  },

  /**
   * 分享到线上：把 Markdown 源码（与标题）推到 8ForgeAi 的 md 文档接口，返回可直接打开的链接。
   *
   * 源码与标题都由调用方传入而不是主进程回库读：用户可能刚打完字、内容还在防抖窗口里没落库，
   * 分享出去的必须是他此刻看到的那一份。已分享过的文档在原记录上更新（链接不变）。
   * 正文里的本地图片会先被主进程上传到云端图床、地址替换成公开 URL 后再推 md
   * （私有协议原样推上去，别人打开链接只会看到破图），结果见返回体的 `images`。
   * `fallbackTitle` 仅在标题为空时兜底（主进程按服务端 `varchar(255)` 上限截断）。
   *
   * `persistRewrittenContent` 默认 true：图片地址被换掉时由主进程把那份正文写回文档库。
   * 传 false 表示**调用方自己**用返回的 `imageReplacements` 改写并落库 —— 编辑器那条路径要这样做，
   * 因为它持有「编辑代数」，只有一个写入方才能避免覆盖用户刚打的字
   * （见 `DocumentPanel.runShare` 的说明）。
   */
  publishOnline(payload: {
    documentId: string
    content: string
    title?: string
    fallbackTitle?: string
    forceNew?: boolean
    persistRewrittenContent?: boolean
  }) {
    return bridgeClient.invoke('document:publish-online', payload)
  },

  /** 取消分享：删掉线上那条文档（线上已不存在时同样按成功处理） */
  unpublishOnline(documentId: string) {
    return bridgeClient.invoke('document:unpublish-online', documentId)
  },

  /** 读取分享状态；从未分享过返回 null */
  getShare(documentId: string) {
    return bridgeClient.invoke('document:get-share', documentId)
  },

  /**
   * 读取线上文档的访问权限（是否设了密码）。
   *
   * 入参是线上 id（先 `getShare` 拿到的那个）。接口会把密码哈希一起直出，
   * 主进程只回「是否设置」这一位 —— 渲染层拿不到、也不需要密文。
   */
  getSharingAccess(id: number) {
    return bridgeClient.invoke('document:get-sharing-access', id)
  },

  /**
   * 设置 / 取消线上文档的访问密码（独立于分享的一次 update，不改动正文与标题）。
   *
   * `isSetPassword = true` 时 `password` 传明文，服务端自行加盐哈希后入库。
   */
  updateSharingAccess(payload: { id: number; isSetPassword: boolean; password?: string }) {
    return bridgeClient.invoke('document:update-sharing-access', payload)
  },

  /* ------------------------------------------------------------ 飞书通道 */

  /**
   * 探测飞书通道是否可用、会以什么身份推送。
   *
   * 打开「推送到飞书」面板时调一次。**身份必须显示给用户**：以应用身份（bot）
   * 创建出来的文档归属应用，用户在自己的飞书里打开会看到「没有权限访问」——
   * 这不是失败，是权限模型，所以要在动手之前说清楚（见 `FeishuChannelStatus`）。
   */
  feishuStatus() {
    return bridgeClient.invoke('document:feishu-status')
  },

  /**
   * 切换 lark-cli 的应用身份：等价于在终端里执行 `lark-cli config init` 再输入 appId / appSecret。
   *
   * 与终端里那条命令的差别只有一处：secret 经 stdin 传给 CLI（不进 argv）。
   * 调用后**必须**重新 `feishuStatus()` —— 身份与应用 id 都由 CLI 现读，本地不缓存。
   *
   * 注意返回体的 `ok`：凭据不对时这是**正常返回**（`ok:false` + 已回滚配置），
   * 不会 reject，因此调用方要判 `ok` 而不是只 catch。
   */
  feishuConfigInit(payload: { appId: string; appSecret: string }) {
    return bridgeClient.invoke('document:feishu-config-init', payload)
  },

  /**
   * 发起 lark-cli 登录授权，返回需要用户在浏览器里打开的地址。
   *
   * 等价于终端里的 `lark-cli auth login --scope "docx:document:readonly"`，但那一条会
   * **阻塞到用户在浏览器里点完授权**。这里只拿链接就返回，等待由主进程后台进行，
   * 调用方随后用 `feishuLoginStatus()` 轮询结果。
   */
  feishuLoginStart() {
    return bridgeClient.invoke('document:feishu-login-start')
  },

  /** 读取登录授权进展（`pending` / `success` / `failed` / `idle`）。 */
  feishuLoginStatus() {
    return bridgeClient.invoke('document:feishu-login-status')
  },

  /**
   * 取消当前这次登录授权（停止等待）。
   *
   * 主进程会杀掉那条阻塞中的子进程并清掉会话，因此下次 `feishuLoginStart()`
   * 会拿到一条**新**链接 —— 不会把用户刚放弃的那条再交回去。
   */
  feishuLoginCancel() {
    return bridgeClient.invoke('document:feishu-login-cancel')
  },

  /**
   * 把文档推到飞书云文档。
   *
   * 与 `publishOnline` 同款：源码与标题由调用方传入（用户此刻看到的那一份），
   * 已绑定过的文档在原记录上更新（链接不变）。`targetUrl` 用于「推到指定的已有文档」——
   * 那种情况下只覆盖正文，不改标题。
   *
   * `persistRewrittenContent` 默认 true；编辑器那条路径传 false（见 `publishOnline` 的说明）。
   */
  publishFeishu(payload: {
    documentId: string
    content: string
    title?: string
    fallbackTitle?: string
    targetUrl?: string
    forceNew?: boolean
    persistRewrittenContent?: boolean
  }) {
    return bridgeClient.invoke('document:publish-feishu', payload)
  },

  /** 空跑一次飞书推送（无副作用），用于在动手前确认身份与目标文档。 */
  feishuDryRun(payload: {
    documentId: string
    content: string
    title?: string
    fallbackTitle?: string
    targetUrl?: string
    forceNew?: boolean
  }) {
    return bridgeClient.invoke('document:feishu-dry-run', payload)
  },

  /** 读取飞书绑定；从未推送过返回 null */
  getFeishuShare(documentId: string) {
    return bridgeClient.invoke('document:get-feishu-share', documentId)
  },

  /** 解除飞书绑定（只删本地记账，线上那篇飞书文档不受影响） */
  unbindFeishuShare(documentId: string) {
    return bridgeClient.invoke('document:unbind-feishu-share', documentId)
  },
}

export type {
  DocumentChangeSummary,
  DocumentChatAppliedBlock,
  DocumentChatApplyState,
  DocumentChatApplyUpdate,
  DocumentChatMessageRecord,
  DocumentChatModelOption,
  DocumentDetail,
  DocumentFeishuShare,
  DocumentInfo,
  DocumentLibraryChangePayload,
  DocumentMeta,
  DocumentOrigin,
  DocumentSpace,
  DocumentSpaceNode,
  DocumentStorageInfo,
  DocumentChatResult,
  FeishuChannelStatus,
  FeishuConfigInitResult,
  FeishuDryRunResult,
  FeishuLoginStartResult,
  FeishuLoginStatus,
  FeishuPublishResult,
}
export type { MessageAttachment }

import { BrowserWindow, dialog, ipcMain } from 'electron'
// 注意用 node:fs/promises：node:fs 的默认导出是回调式 API，
// 用 `await fs.writeFile(path, data, 'utf-8')` 会把编码字符串当成 callback
// 而抛出 ERR_INVALID_ARG_TYPE（导入 / 导出都受影响）。
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { MessageAttachment } from '../../../shared/agents/types'
import type {
  DocumentChatApplyUpdate,
  DocumentChatRequest,
  DocumentOrigin,
  DocumentPublishResult,
  DocumentSessionReference,
  DocumentShare,
} from '../../../shared/documents/types'
import {
  appendDocumentChatMessage,
  clearDocumentChatMessages,
  createDocument,
  createDocumentSpace,
  deleteDocument,
  deleteDocumentChatMessage,
  deleteDocumentSpace,
  ensureDefaultDocumentLibrary,
  getDocument,
  getDocumentInfo,
  getDocumentStorageInfo,
  listDocumentChatMessages,
  listDocumentSpaceNodes,
  moveDocument,
  renameDocument,
  renameDocumentSpace,
  saveDocumentContent,
  markDocumentChatMessageApplied,
} from '../../documents/db'
import { abortDocumentChat, listDocumentChatModels, runDocumentChat } from '../../documents/chat'
import {
  getDocumentShare,
  getDocumentSharingAccess,
  publishDocumentOnline,
  setDocumentSharingAccess,
  unpublishDocumentOnline,
} from '../../documents/online-document'
import {
  cancelFeishuLogin,
  dryRunDocumentToFeishu,
  getDocumentFeishuShare,
  getFeishuLoginStatus,
  getFeishuStatus,
  initFeishuConfig,
  publishDocumentToFeishu,
  startFeishuLogin,
  unbindDocumentFeishuShare,
} from '../../documents/online-feishu'

/**
 * 「文档」模块 IPC：空间 / 文档 CRUD 与文档 AI 助手对话。
 *
 * 首次读取目录树时准备默认空间与文档，避免用户第一次打开文档窗口是空列表。
 * 这里用「首次读树触发」而非启动时初始化：文档模块之外的实例（如 git-tree 独享窗口）
 * 不需要，也不应该被创建一份空文档库。
 */
let libraryEnsured = false

function ensureLibraryOnce() {
  if (libraryEnsured) return
  libraryEnsured = true
  try {
    ensureDefaultDocumentLibrary()
  } catch (error) {
    console.warn('[documents] failed to prepare default library:', error)
  }
}

export function registerDocumentHandlers() {
  ipcMain.handle('document:list-tree', () => {
    ensureLibraryOnce()
    return listDocumentSpaceNodes()
  })

  /** 文档库的物理位置（Ai-agent「引入文档」提示词用；不打开库、不建空库）。 */
  ipcMain.handle('document:get-storage', () => getDocumentStorageInfo())

  ipcMain.handle('document:create-space', (_event, name: string) => createDocumentSpace(name))

  ipcMain.handle('document:rename-space', (_event, spaceId: string, name: string) => {
    return renameDocumentSpace(spaceId, name)
  })

  ipcMain.handle('document:delete-space', (_event, spaceId: string) => {
    deleteDocumentSpace(spaceId)
  })

  ipcMain.handle('document:create', (_event, spaceId: string, title?: string, origin?: DocumentOrigin) => {
    return createDocument(spaceId, title, origin)
  })

  ipcMain.handle('document:get', (_event, documentId: string) => getDocument(documentId))

  /** 「文档详情」：创建 / 更新时间 + 来源 agent 会话的可读名称 */
  ipcMain.handle('document:get-info', (_event, documentId: string) => getDocumentInfo(documentId))

  ipcMain.handle('document:rename', (_event, documentId: string, title: string) => {
    return renameDocument(documentId, title)
  })

  ipcMain.handle('document:save-content', (_event, documentId: string, content: string) => {
    return saveDocumentContent(documentId, content)
  })

  ipcMain.handle('document:move', (_event, documentId: string, spaceId: string, position?: number) => {
    return moveDocument(documentId, spaceId, position)
  })

  ipcMain.handle('document:delete', (_event, documentId: string) => {
    deleteDocument(documentId)
  })

  ipcMain.handle('document:list-chat-messages', (_event, documentId: string) => {
    return listDocumentChatMessages(documentId)
  })

  ipcMain.handle(
    'document:append-chat-message',
    (
      _event,
      documentId: string,
      role: 'user' | 'assistant',
      content: string,
      attachments: MessageAttachment[] = [],
      references: DocumentSessionReference[] = [],
    ) => {
      return appendDocumentChatMessage(documentId, role, content, attachments, references)
    },
  )

  ipcMain.handle(
    'document:mark-chat-message-applied',
    (_event, documentId: string, messageId: string, update: DocumentChatApplyUpdate) => {
      markDocumentChatMessageApplied(documentId, messageId, update)
    },
  )

  ipcMain.handle('document:delete-chat-message', (_event, documentId: string, messageId: string) => {
    deleteDocumentChatMessage(documentId, messageId)
  })

  ipcMain.handle('document:clear-chat-messages', (_event, documentId: string) => {
    clearDocumentChatMessages(documentId)
  })

  ipcMain.handle('document:list-chat-models', () => listDocumentChatModels())

  ipcMain.handle('document:run-chat', (_event, request: DocumentChatRequest) => runDocumentChat(request))

  ipcMain.handle('document:abort-chat', (_event, runId: string) => {
    abortDocumentChat(runId)
  })

  /**
   * 导入本地 .md 文件为一个新文档。
   *
   * 走主进程的 dialog 而不是渲染层拖拽：拖拽拿不到可靠路径（沙箱下 File.path 不可用），
   * 而文档库与文件系统都在主进程侧，读文件后直接落库最省一次 IPC 往返。
   */
  ipcMain.handle('document:import-markdown', async (event, spaceId: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showOpenDialog(win ?? undefined, {
      properties: ['openFile'],
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }],
    })
    if (picked.canceled || !picked.filePaths[0]) return null
    const filePath = picked.filePaths[0]
    const raw = await fsp.readFile(filePath, 'utf-8')
    // 去掉 BOM，避免首个标题被解析成普通文本。
    const content = raw.replace(/^\uFEFF/, '')
    const fallbackTitle = path.basename(filePath, path.extname(filePath))
    const document = createDocument(spaceId, fallbackTitle)
    const meta = saveDocumentContent(document.id, content)
    return { ...document, content, charCount: meta.charCount, updatedAt: meta.updatedAt }
  })

  /** 导出文档为本地 .md 文件：把正文写盘，返回最终路径（用户取消返回 null）。 */
  ipcMain.handle('document:export-markdown', async (event, payload: { title: string; content: string }) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const safeName = (payload?.title || '未命名文档').replace(/[/\\:*?"<>|]/g, '-').trim() || '未命名文档'
    const result = await dialog.showSaveDialog(win ?? undefined, {
      defaultPath: `${safeName}.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
    if (result.canceled || !result.filePath) return null
    await fsp.writeFile(result.filePath, payload?.content ?? '', 'utf-8')
    return result.filePath
  })

  /**
   * 分享到线上：把 Markdown 源码推到 8ForgeAi 的 md 文档接口，回分享链接。
   *
   * 源码与标题都由渲染层传进来（它才是「用户此刻看到的内容」的持有者，还没落库的编辑也在里面），
   * 主进程只负责记账、截断标题与网络：已分享过的文档更新原记录（链接不变），否则新建一条。
   *
   * `persistRewrittenContent`（默认 true）决定「图片地址被换成线上地址之后那份正文」
   * 是否由主进程写回文档库。只有一种情况要传 false：渲染层打算用返回的
   * `imageReplacements` 自己把正文同步回编辑器并落库（它才有「编辑代数」来避免覆盖用户
   * 刚打的字），此时主进程再写一次就成了两条路径改同一份正文。
   */
  ipcMain.handle(
    'document:publish-online',
    (
      _event,
      payload: {
        documentId: string
        content: string
        title?: string
        fallbackTitle?: string
        forceNew?: boolean
        persistRewrittenContent?: boolean
      },
    ): Promise<DocumentPublishResult> => {
      const documentId = (payload?.documentId ?? '').trim()
      if (!documentId) throw new Error('缺少文档 id')
      return publishDocumentOnline(
        documentId,
        String(payload?.content ?? ''),
        String(payload?.title ?? ''),
        String(payload?.fallbackTitle ?? ''),
        Boolean(payload?.forceNew),
        { persistRewrittenContent: payload?.persistRewrittenContent !== false },
      )
    },
  )

  /** 取消分享：删掉线上那条文档（线上已不存在时按成功处理，不打扰用户）。 */
  ipcMain.handle('document:unpublish-online', (_event, documentId: string) => {
    return unpublishDocumentOnline(String(documentId ?? '').trim())
  })

  /**
   * 读取分享状态：分享按钮据此决定文案是「分享」还是「更新分享链接」。
   */
  ipcMain.handle('document:get-share', (_event, documentId: string): DocumentShare | null => {
    const id = String(documentId ?? '').trim()
    if (!id) return null
    const record = getDocumentShare(id)
    if (!record) return null
    /*
     * `title` / `images` / `imageReplacements` 都给「什么都没发生」的值：它们都只是
     * **本次发布的结果快照**，不参与记账。弹窗副标题始终用本地标题（那才是用户此刻看到
     * 的那一份），图片处理结果会在下一次分享完成时由主进程重新算出来，而正文里待替换的
     * 图片地址则由渲染层按 `imageReplacements`（空对象 = 无需改动）自己处理。
     *
     * 这里要满足 `DocumentShare`（继承自 `DocumentPublishResult`），直白给一个空值好过把
     * 字段标成可选、让每个消费点都去判一次 undefined。
     */
    return {
      documentId: id,
      id: record.id,
      url: record.url,
      updatedAt: record.updatedAt,
      created: false,
      title: '',
      images: { total: 0, uploaded: 0, skipped: 0, failed: 0, issues: [] },
      imageReplacements: {},
    }
  })

  /**
   * 读取线上文档的访问权限（是否设了密码）。
   *
   * 入参是**线上 id** 而不是本地文档 id：权限是线上那条记录的属性，与本地这一篇的
   * 对应关系由记账文件维持（渲染层先 get-share 拿到 id 再问这里）。
   *
   * 不做「记账里有没有这个 id」的校验：`get` 接口本身没有用户维度，任何 id 都能查；
   * 在这里加一道本地校验，只会让「换台机器打开同一条分享记录」这种场景莫名失败。
   */
  ipcMain.handle('document:get-sharing-access', (_event, id: number) => {
    return getDocumentSharingAccess(Number(id))
  })

  /**
   * 设置 / 取消线上文档的访问密码。
   *
   * 明文密码只在这一次 IPC 调用里穿过去，主进程转手就交给接口（服务端自行加盐哈希）；
   * 另外**加密记在本机一份**用于回显（见 online-document.ts 的「密码回显存储」）——
   * 服务端存的是不可逆哈希，本机不记就再也拿不回那串明文。密文不进日志、不回传哈希。
   */
  ipcMain.handle(
    'document:update-sharing-access',
    (_event, payload: { id: number; isSetPassword: boolean; password?: string }) => {
      return setDocumentSharingAccess(
        Number(payload?.id),
        Boolean(payload?.isSetPassword),
        String(payload?.password ?? ''),
      )
    },
  )

  /* ------------------------------------------------------------ 飞书通道 */

  /**
   * 探测飞书通道。
   *
   * 每次打开分享面板都会调，因此这里**不做缓存**：身份是「用户随时可能去终端里
   * `lark-cli auth login` 一下」的状态，缓存住只会让登录生效不了、用户以为没生效。
   * 代价是一次 `lark-cli auth status` 子进程（实测几十毫秒级）。
   */
  ipcMain.handle('document:feishu-status', () => getFeishuStatus())

  /**
   * 切换 lark-cli 的应用身份（等价于终端里跑 `lark-cli config init` 并填入 appId / appSecret）。
   *
   * secret 只在这一次 IPC 里穿过去，主进程转手经 **stdin** 交给 CLI（不进 argv，
   * 因此不会出现在进程列表里）；失败时会把 `~/.lark-cli/config.json` 回滚成调用前的那一份
   * （原因见 `initFeishuConfig` 的说明），返回体的 `restored` 说明回滚是否成功。
   */
  ipcMain.handle(
    'document:feishu-config-init',
    (_event, payload: { appId: string; appSecret: string }) => {
      return initFeishuConfig({
        appId: String(payload?.appId ?? ''),
        appSecret: String(payload?.appSecret ?? ''),
      })
    },
  )

  /**
   * 发起 lark-cli 登录授权（等价于 `lark-cli auth login --scope "docx:document:readonly"`）。
   *
   * 刻意**不**在这里等授权完成：那条命令会一直阻塞到用户在浏览器里点完，IPC 挂十分钟
   * 是绝不能接受的。这里只拿到 `verification_url` 就返回，等待交给后台子进程，
   * 界面随后轮询 `document:feishu-login-status`。
   */
  ipcMain.handle('document:feishu-login-start', () => startFeishuLogin())

  /**
   * 读取登录授权进展。界面在等待期间轮询这一条（**不缓存**：
   * 每次都读主进程内存里的会话状态，几十微秒级）。
   */
  ipcMain.handle('document:feishu-login-status', () => getFeishuLoginStatus())

  /** 取消当前这次登录授权：杀掉后台等待的子进程并清掉会话。 */
  ipcMain.handle('document:feishu-login-cancel', () => cancelFeishuLogin())

  /**
   * 推送到飞书云文档。
   *
   * 与自建服务通道（`document:publish-online`）同款分工：正文与标题由渲染层传入
   * （它才是「用户此刻看到的内容」的持有者，尚未落库的编辑也在里面），
   * 主进程只负责记账、云端写入与身份判读。
   *
   * `persistRewrittenContent` 与自建服务侧同义：默认 true（主进程把「图片地址已换成
   * 线上地址」的那份正文写回文档库）；传 false 表示渲染层会自己用返回的
   * `imageReplacements` 改写编辑器并落库，主进程不再写一次。
   */
  ipcMain.handle(
    'document:publish-feishu',
    (
      _event,
      payload: {
        documentId: string
        content: string
        title?: string
        fallbackTitle?: string
        targetUrl?: string
        forceNew?: boolean
        persistRewrittenContent?: boolean
      },
    ) => {
      const documentId = (payload?.documentId ?? '').trim()
      if (!documentId) throw new Error('缺少文档 id')
      return publishDocumentToFeishu({
        documentId,
        markdown: String(payload?.content ?? ''),
        title: String(payload?.title ?? ''),
        fallbackTitle: String(payload?.fallbackTitle ?? ''),
        targetUrl: String(payload?.targetUrl ?? ''),
        forceNew: Boolean(payload?.forceNew),
        persistRewrittenContent: payload?.persistRewrittenContent !== false,
      })
    },
  )

  /** 空跑一次推送：只回答「会以什么身份、发到哪一篇、请求长什么样」，无副作用。 */
  ipcMain.handle(
    'document:feishu-dry-run',
    (
      _event,
      payload: {
        documentId: string
        content: string
        title?: string
        fallbackTitle?: string
        targetUrl?: string
        forceNew?: boolean
      },
    ) => {
      return dryRunDocumentToFeishu({
        documentId: String(payload?.documentId ?? '').trim(),
        markdown: String(payload?.content ?? ''),
        title: String(payload?.title ?? ''),
        fallbackTitle: String(payload?.fallbackTitle ?? ''),
        targetUrl: String(payload?.targetUrl ?? ''),
        forceNew: Boolean(payload?.forceNew),
      })
    },
  )

  /**
   * 读取飞书绑定。
   *
   * 与 `document:get-share` 一样只读本地记账文件（快、离线也能答）：
   * 它决定的是菜单/面板上的文案（「推送到飞书」还是「更新飞书文档」），
   * 没必要为了一个文案去问线上。
   */
  ipcMain.handle('document:get-feishu-share', (_event, documentId: string) => {
    const id = String(documentId ?? '').trim()
    if (!id) return null
    return getDocumentFeishuShare(id)
  })

  /** 解除飞书绑定（只删本地记账；线上那篇飞书文档不动，见 IPC 契约里的说明）。 */
  ipcMain.handle('document:unbind-feishu-share', (_event, documentId: string) => {
    return unbindDocumentFeishuShare(String(documentId ?? '').trim())
  })
}

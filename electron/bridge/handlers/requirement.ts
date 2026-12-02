import { ipcMain } from 'electron'
import {
  addRequirementAttachment,
  bindRequirementDocuments,
  bindRequirementSessions,
  createRequirement,
  deleteRequirement,
  getRequirement,
  listRequirementCandidateDocuments,
  listRequirementCandidateSessions,
  listRequirements,
  removeRequirementAttachment,
  unbindRequirementDocument,
  unbindRequirementSession,
  updateRequirement,
} from '../../requirements/db'
import type {
  RequirementAttachmentInput,
  RequirementCandidateSessionQuery,
  RequirementDraft,
} from '../../../shared/requirements/types'

/**
 * 「需求管理」IPC。
 *
 * 与文档模块同一套定位：需求库是**应用级共享资源**（不属于某个 workspace 项目），
 * 数据落在 sql-DB 目录，因此这里不加任何「当前项目」过滤 —— 需求天然跨项目。
 *
 * 这里的每个 handler 都只做「转发 + 参数兜底」：真正的读写逻辑在
 * electron/requirements/db.ts，避免两处各写一份校验。
 */
export function registerRequirementHandlers() {
  ipcMain.handle('requirement:list', () => listRequirements())

  ipcMain.handle('requirement:get', (_event, id: string) => getRequirement(String(id ?? '')))

  ipcMain.handle('requirement:create', (_event, draft?: RequirementDraft) =>
    createRequirement(draft && typeof draft === 'object' ? draft : {}),
  )

  ipcMain.handle('requirement:update', (_event, id: string, draft: RequirementDraft) => {
    /*
     * 只透传白名单字段：渲染层误把整个需求记录传进来时，绑定数组 / 项目名等
     * 非本接口职责的字段不会被顺手写进库里。
     */
    const safe = draft && typeof draft === 'object' ? draft : {}
    const patch: RequirementDraft = {}
    if (safe.title !== undefined) patch.title = String(safe.title ?? '')
    if (safe.description !== undefined) patch.description = String(safe.description ?? '')
    if (safe.status !== undefined) patch.status = safe.status
    if (safe.priority !== undefined) patch.priority = safe.priority
    if (safe.startedAt !== undefined) patch.startedAt = String(safe.startedAt ?? '')
    if (safe.endedAt !== undefined) patch.endedAt = String(safe.endedAt ?? '')
    return updateRequirement(String(id ?? ''), patch)
  })

  ipcMain.handle('requirement:delete', (_event, id: string) => deleteRequirement(String(id ?? '')))

  ipcMain.handle('requirement:bind-sessions', (_event, id: string, sessionIds: string[]) =>
    bindRequirementSessions(
      String(id ?? ''),
      Array.isArray(sessionIds) ? sessionIds.map((value) => String(value ?? '')) : [],
    ),
  )

  ipcMain.handle('requirement:unbind-session', (_event, id: string, sessionId: string) =>
    unbindRequirementSession(String(id ?? ''), String(sessionId ?? '')),
  )

  /*
   * 候选会话的过滤与分页都在主进程做：渲染层只传 query。
   * 这里把 query 收窄成白名单字段再往下传，避免渲染层误传大对象
   * （例如把整个需求记录塞进来）导致主进程做无意义的字符串化。
   */
  ipcMain.handle(
    'requirement:list-candidate-sessions',
    (_event, query?: RequirementCandidateSessionQuery) => {
      const safe = query && typeof query === 'object' ? query : {}
      return listRequirementCandidateSessions({
        requirementId: safe.requirementId ? String(safe.requirementId) : undefined,
        keyword: safe.keyword ? String(safe.keyword) : undefined,
        tab: safe.tab === 'archived' ? 'archived' : 'active',
        page: Number(safe.page) || 1,
        pageSize: Number(safe.pageSize) || 20,
      })
    },
  )

  ipcMain.handle(
    'requirement:bind-documents',
    (_event, id: string, documents: Array<{ documentId: string; spaceId?: string }>) =>
      bindRequirementDocuments(
        String(id ?? ''),
        Array.isArray(documents)
          ? documents
              .filter((item) => item && typeof item === 'object')
              .map((item) => ({
                documentId: String(item.documentId ?? ''),
                spaceId: String(item.spaceId ?? ''),
              }))
          : [],
      ),
  )

  ipcMain.handle('requirement:unbind-document', (_event, id: string, documentId: string) =>
    unbindRequirementDocument(String(id ?? ''), String(documentId ?? '')),
  )

  ipcMain.handle('requirement:list-candidate-documents', (_event, requirementId?: string) =>
    listRequirementCandidateDocuments(requirementId ? String(requirementId) : undefined),
  )

  /*
   * 附件：文件本体在渲染层读成 base64 传上来，主进程负责落盘。
   * 这里同样做字段收窄 —— 渲染层误把整个 MessageAttachment（带 previewUrl 等）
   * 传进来时只取落库需要的四项。
   */
  ipcMain.handle(
    'requirement:add-attachment',
    (_event, id: string, input: RequirementAttachmentInput) => {
      const safe = input && typeof input === 'object' ? input : ({} as RequirementAttachmentInput)
      return addRequirementAttachment(String(id ?? ''), {
        name: String(safe.name ?? ''),
        mimeType: String(safe.mimeType ?? ''),
        data: String(safe.data ?? ''),
        source: safe.source === 'paste' ? 'paste' : 'file',
      })
    },
  )

  ipcMain.handle('requirement:remove-attachment', (_event, id: string, attachmentId: string) =>
    removeRequirementAttachment(String(id ?? ''), String(attachmentId ?? '')),
  )
}

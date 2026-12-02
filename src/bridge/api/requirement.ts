import { bridgeClient } from '../client'
import type {
  RequirementAttachmentInput,
  RequirementCandidateDocumentGroup,
  RequirementCandidateSessionPage,
  RequirementCandidateSessionQuery,
  RequirementDraft,
  RequirementRecord,
} from '@shared/requirements/types'

/** 「需求管理」渲染层 API：需求的增删改查 + 会话 / 文档关联。 */
export const requirementApi = {
  list() {
    return bridgeClient.invoke('requirement:list')
  },

  get(id: string) {
    return bridgeClient.invoke('requirement:get', id)
  },

  create(draft?: RequirementDraft) {
    return bridgeClient.invoke('requirement:create', draft)
  },

  update(id: string, draft: RequirementDraft) {
    return bridgeClient.invoke('requirement:update', id, draft)
  },

  remove(id: string) {
    return bridgeClient.invoke('requirement:delete', id)
  },

  bindSessions(id: string, sessionIds: string[]) {
    return bridgeClient.invoke('requirement:bind-sessions', id, sessionIds)
  },

  unbindSession(id: string, sessionId: string) {
    return bridgeClient.invoke('requirement:unbind-session', id, sessionId)
  },

  /**
   * 候选会话（按页签 + 关键字在服务端分页）。
   *
   * `query` 必须是**纯对象**：Vue 的响应式对象是 Proxy，直接交给
   * ipcRenderer.invoke 会在结构化克隆时抛 `An object could not be cloned`。
   * 调用方（RequirementSessionPicker）每次都会现拼一个新对象，这里再兜一层浅拷贝。
   */
  listCandidateSessions(query: RequirementCandidateSessionQuery): Promise<RequirementCandidateSessionPage> {
    return bridgeClient.invoke('requirement:list-candidate-sessions', { ...query })
  },

  bindDocuments(id: string, documents: Array<{ documentId: string; spaceId?: string }>) {
    return bridgeClient.invoke(
      'requirement:bind-documents',
      id,
      // 深拷贝成纯对象数组：同上，Proxy 数组过不了结构化克隆。
      documents.map((item) => ({ documentId: item.documentId, spaceId: item.spaceId ?? '' })),
    )
  },

  unbindDocument(id: string, documentId: string) {
    return bridgeClient.invoke('requirement:unbind-document', id, documentId)
  },

  listCandidateDocuments(requirementId?: string): Promise<RequirementCandidateDocumentGroup[]> {
    return bridgeClient.invoke('requirement:list-candidate-documents', requirementId)
  },

  /** 新增附件（正文粘贴的截图 / 「+」添加的本地文件）；返回整条需求记录 */
  addAttachment(id: string, input: RequirementAttachmentInput) {
    return bridgeClient.invoke('requirement:add-attachment', id, {
      name: input.name,
      mimeType: input.mimeType,
      data: input.data,
      source: input.source,
    })
  },

  removeAttachment(id: string, attachmentId: string) {
    return bridgeClient.invoke('requirement:remove-attachment', id, attachmentId)
  },
}

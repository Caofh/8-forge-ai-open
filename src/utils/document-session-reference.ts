/**
 * 渲染层对「引用 agent 会话快照」的入口。
 *
 * 实现放在 `@shared/documents/session-reference`：主进程在重建旧版本快照时
 * 要用完全同一套压缩逻辑（否则升级后的老文档会拿到一份格式不同的记录）。
 * 这里只做一次转发，让渲染层的引用路径保持 `@/utils/document-session-reference`。
 */
export {
  SESSION_REFERENCE_CONTENT_MAX,
  SESSION_REFERENCE_CONTENT_VERSION,
  buildSessionReference,
  buildSessionReferenceContent,
  isStaleSessionReference,
} from '@shared/documents/session-reference'

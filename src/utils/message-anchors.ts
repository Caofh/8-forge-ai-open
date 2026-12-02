import type { ChatMessage } from '@shared/agents/types'

export const ANCHOR_PREVIEW_MAX = 180

export function userMessageAnchorId(messageId: string) {
  return `user-message-${messageId}`
}

export function truncateAnchorPreview(text: string) {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= ANCHOR_PREVIEW_MAX) return normalized
  return `${normalized.slice(0, ANCHOR_PREVIEW_MAX).trim()}…`
}

export function buildUserMessageAnchorPreview(
  message: ChatMessage,
  labels: {
    attachments: (names: string) => string
    empty: string
  },
) {
  const text = message.content.trim()
  if (text) return truncateAnchorPreview(text)
  const attachments = message.attachments ?? []
  if (attachments.length) {
    const names = attachments.map((item) => item.name).join(', ')
    return truncateAnchorPreview(labels.attachments(names))
  }
  return labels.empty
}

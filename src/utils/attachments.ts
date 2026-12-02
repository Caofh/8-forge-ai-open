import { AgentErrors } from '@shared/agents/errors'
import {
  isPersistedImageAttachment,
  isSupportedAttachmentFile,
  isTextLikeFile,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from '@shared/agents/attachments'
import type { MessageAttachment } from '@shared/agents/types'

export interface PendingAttachment extends MessageAttachment {
  previewUrl?: string
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsDataURL(file)
  })
}

function readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result)
        return
      }
      reject(new Error('read failed'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsArrayBuffer(file)
  })
}

function decodeText(bytes: Uint8Array) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // Windows 中文文本常见为 GBK/GB18030，UTF-8 解码失败时再回退。
    return new TextDecoder('gb18030').decode(bytes)
  }
}

function arrayBufferToBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

function dataUrlToBase64(dataUrl: string) {
  const comma = dataUrl.indexOf(',')
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
}

/** 从剪贴板提取所有文件（图片、文本文件、PDF、Excel 等任意文件） */
export function extractClipboardFiles(clipboardData: DataTransfer): File[] {
  const results: File[] = []
  let index = 0

  for (const item of clipboardData.items) {
    if (item.kind !== 'file') continue
    const blob = item.getAsFile()
    if (!blob) continue
    const type = blob.type || 'application/octet-stream'
    const name = blob.name || `clipboard-file-${Date.now()}-${index++}`
    // 保留原始 File 对象以保持 Electron 的 .path / webUtils 路径属性
    results.push(blob instanceof File && blob.name ? blob : new File([blob], name, { type }))
  }

  if (results.length) return results

  for (const file of clipboardData.files) {
    const type = file.type || 'application/octet-stream'
    const name = file.name || `clipboard-file-${Date.now()}-${index++}`
    results.push(file.name ? file : new File([file], name, { type }))
  }

  return results
}

/** 从剪贴板提取截图/图片（macOS Cmd+V 粘贴截图） */
export function extractClipboardImageFiles(clipboardData: DataTransfer): File[] {
  const results: File[] = []
  let index = 0

  for (const item of clipboardData.items) {
    if (item.kind !== 'file') continue
    const type = item.type
    if (!type.startsWith('image/')) continue
    const blob = item.getAsFile()
    if (!blob) continue

    const ext = type.split('/')[1] || 'png'
    const name = blob.name && !/^image\.\w+$/i.test(blob.name)
      ? blob.name
      : `screenshot-${Date.now()}-${index++}.${ext}`
    results.push(new File([blob], name, { type }))
  }

  if (results.length) return results

  for (const file of clipboardData.files) {
    const type = file.type || 'image/png'
    if (!type.startsWith('image/')) continue
    const ext = type.split('/')[1] || 'png'
    const name = file.name && !/^image\.\w+$/i.test(file.name)
      ? file.name
      : `screenshot-${Date.now()}-${index++}.${ext}`
    results.push(file.name ? file : new File([file], name, { type }))
  }

  return results
}

export async function readClipboardAsAttachments(
  clipboardData: DataTransfer,
  existingCount = 0,
): Promise<PendingAttachment[]> {
  const files = extractClipboardFiles(clipboardData)
  if (!files.length) return []
  return readFilesAsAttachments(files, existingCount)
}

/** 提取 Electron File 对象的本地文件系统路径（沙箱兼容，通过 preload/webUtils 注入） */
function electronFilePath(file: File): string | undefined {
  if (typeof window.getFilePathForFile === 'function') {
    return window.getFilePathForFile(file) ?? undefined
  }
  const path = (file as unknown as Record<string, unknown>).path
  return typeof path === 'string' && path.trim() ? path.trim() : undefined
}

export async function readFilesAsAttachments(
  files: FileList | File[],
  existingCount = 0,
): Promise<PendingAttachment[]> {
  const list = Array.from(files)
  if (!list.length) return []

  if (existingCount + list.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(AgentErrors.ATTACHMENT_TOO_MANY)
  }

  const results: PendingAttachment[] = []

  for (const file of list) {
    const mimeType = file.type || 'application/octet-stream'
    const filePath = electronFilePath(file)

    if (!isSupportedAttachmentFile(file.name)) {
      throw new Error(AgentErrors.ATTACHMENT_TYPE_UNSUPPORTED)
    }

    if (file.name.toLowerCase().endsWith('.png')) {
      const dataUrl = await readFileAsDataUrl(file)
      results.push({
        id: crypto.randomUUID(),
        kind: 'image',
        name: file.name,
        mimeType: 'image/png',
        data: dataUrlToBase64(dataUrl),
        size: file.size,
        ...(filePath ? { filePath } : {}),
        previewUrl: dataUrl,
      })
      continue
    }

    if (isTextLikeFile(file.name)) {
      const buffer = await readFileAsArrayBuffer(file)
      const bytes = new Uint8Array(buffer)
      results.push({
        id: crypto.randomUUID(),
        kind: 'file',
        name: file.name,
        mimeType,
        data: arrayBufferToBase64(buffer),
        textContent: decodeText(bytes),
        ...(filePath ? { filePath } : {}),
        size: file.size,
      })
      continue
    }

    const dataUrl = await readFileAsDataUrl(file)
    results.push({
      id: crypto.randomUUID(),
      kind: 'file',
      name: file.name,
      mimeType,
      data: dataUrlToBase64(dataUrl),
      ...(filePath ? { filePath } : {}),
      size: file.size,
    })
  }

  return results
}

export function revokeAttachmentPreviews(attachments: PendingAttachment[]) {
  for (const item of attachments) {
    if (item.previewUrl?.startsWith('blob:')) {
      URL.revokeObjectURL(item.previewUrl)
    }
  }
}

/**
 * 粘贴截图的重编码阈值。
 *
 * 全屏 Retina 截图 PNG 常到 4~8MB，base64 之后过一层 IPC 会明显卡顿，
 * 网关侧对超长边与总体积也有上限（常见 8000px / 20MB 直接 400）。
 * 只在「确实过大」时重编码成 JPEG，小图原样保留，避免无谓画质损失。
 */
const PASTED_IMAGE_MAX_BYTES = 1.2 * 1024 * 1024
const PASTED_IMAGE_MAX_EDGE = 1600
const PASTED_IMAGE_QUALITY = 0.86

/**
 * 剪贴板里的图片 → **图片**附件（不是 file 附件）。
 *
 * 为什么不复用 `readFilesAsAttachments`：那条路径只把 `.png` 认成图片，
 * 其余 mime 一律落进 `kind: 'file'` 分支，最终只会以一行「附件: xxx」的文字
 * 出现在提示词里 —— 用户贴了截图，模型却根本看不见。这里的语义很明确：
 * 进来说 image，出去必须是 image。
 */
export async function readImageFilesAsImageAttachments(
  files: FileList | File[],
  existingCount = 0,
): Promise<PendingAttachment[]> {
  const list = Array.from(files).filter((file) => file.type.trim().toLowerCase().startsWith('image/'))
  if (!list.length) return []

  if (existingCount + list.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(AgentErrors.ATTACHMENT_TOO_MANY)
  }

  const results: PendingAttachment[] = []
  for (const file of list) {
    const rawUrl = await readFileAsDataUrl(file)
    // FileReader 偶发返回空图（`data:,`）：这种贴进去只会让模型收到一张废图
    if (!rawUrl.startsWith('data:image/')) continue
    const { dataUrl, mimeType } = await shrinkPastedImage(file, rawUrl)
    const comma = dataUrl.indexOf(',')
    if (comma < 0 || comma === dataUrl.length - 1) continue
    const filePath = electronFilePath(file)
    results.push({
      id: crypto.randomUUID(),
      kind: 'image',
      name: file.name || `screenshot-${Date.now()}.${mimeType.split('/')[1] || 'png'}`,
      mimeType,
      data: dataUrlToBase64(dataUrl),
      size: file.size,
      ...(filePath ? { filePath } : {}),
      previewUrl: dataUrl,
    })
  }

  return results
}

/** 把过大的截图等比缩到 1600px 内并转 JPEG；小图或解码失败时原样返回。 */
async function shrinkPastedImage(
  file: File,
  dataUrl: string,
): Promise<{ dataUrl: string; mimeType: string }> {
  const fallback = { dataUrl, mimeType: file.type.trim().toLowerCase() }
  if (file.size <= PASTED_IMAGE_MAX_BYTES) return fallback
  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, PASTED_IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) return fallback
    context.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
    const shrunk = canvas.toDataURL('image/jpeg', PASTED_IMAGE_QUALITY)
    // toDataURL 在极少数构建里会返回 `data:,`：此时宁可发原图也不要发空图
    if (!shrunk.startsWith('data:image/')) return fallback
    return { dataUrl: shrunk, mimeType: 'image/jpeg' }
  } catch {
    return fallback
  }
}

/**
 * 直接调用 `extractClipboardImageFiles` + `readImageFilesAsImageAttachments` 的组合，
 * 供「粘贴截图」这类入口一行调用。
 */
export async function readClipboardImagesAsAttachments(
  clipboardData: DataTransfer,
  existingCount = 0,
): Promise<PendingAttachment[]> {
  const files = extractClipboardImageFiles(clipboardData)
  if (!files.length) return []
  return readImageFilesAsImageAttachments(files, existingCount)
}

/**
 * 放弃「编辑上一条提问」时，撤掉当初由原提问回填进输入框的那批附件。
 *
 * 只按 id 精确剔除，用户在这之后自己追加的附件原样保留；
 * 返回新数组而不是原地 splice，方便直接赋回 ref / draft 字段触发响应式更新。
 */
export function discardEditingReplacedAttachments(
  attachments: PendingAttachment[],
  replacedIds: string[],
): PendingAttachment[] {
  if (!replacedIds.length) return attachments
  const idSet = new Set(replacedIds)
  const removed = attachments.filter((item) => idSet.has(item.id))
  if (!removed.length) return attachments
  revokeAttachmentPreviews(removed)
  return attachments.filter((item) => !idSet.has(item.id))
}

/**
 * 历史消息附件 → 回复/编辑输入框的待发附件。
 *
 * 用于「编辑」已有提问：把该条用户消息上的附件一并回填进输入框，
 * 让预览区、发送（含编辑重发）与普通粘贴附件完全走同一条链路。
 *
 * 与 `cloneMessageAttachmentsAsPending`（AgentPanel 内部版本）行为一致：
 * 逐字段拷贝成普通对象，图片补一个 data URL 预览（编辑场景不需要 blob —— 用 blob
 * 的话，一旦被别处 `revokeAttachmentPreviews` 回收，输入框里的缩略图就会白掉）。
 *
 * 已有 base64 的图片才生成预览；历史里被压缩成占位符的图片（`isPersistedImageAttachment`
 * 为 false）不生成预览，但对象本身照常回填，此时界面的降级表现与历史消息卡片一致。
 */
export function toPendingAttachments(
  attachments: MessageAttachment[] | undefined,
): PendingAttachment[] {
  return (attachments ?? []).map((item) => {
    const pending: PendingAttachment = {
      id: item.id,
      kind: item.kind,
      name: item.name,
      mimeType: item.mimeType,
      data: item.data,
      size: item.size,
    }
    if (item.textContent !== undefined) pending.textContent = item.textContent
    if (item.filePath !== undefined) pending.filePath = item.filePath
    if (item.rootPath !== undefined) pending.rootPath = item.rootPath
    if (item.kind === 'image' && isPersistedImageAttachment(item)) {
      pending.previewUrl = `data:${item.mimeType};base64,${item.data}`
    }
    return pending
  })
}

/**
 * 待发附件 → 可发送的普通对象。
 *
 * 必须**逐字段拷贝成新对象**，不能只靠 `{ previewUrl, ...rest }` 解构：
 * `rest` 仍指向 Vue 响应式数组里的同一批 proxy 对象，一旦它被塞进
 * `ipcRenderer.invoke` 的入参（或作为历史消息再进 `runChat`），
 * 结构化克隆就会失败并抛出 `An object could not be cloned.`。
 * 这里显式产出普通对象，渲染层后续任何一次 IPC 都不会再踩到这个坑。
 */
export function toMessageAttachments(attachments: PendingAttachment[]): MessageAttachment[] {
  return attachments.map((item) => {
    const attachment: MessageAttachment = {
      id: item.id,
      kind: item.kind,
      name: item.name,
      mimeType: item.mimeType,
      data: item.data,
      size: item.size,
    }
    if (item.textContent !== undefined) attachment.textContent = item.textContent
    if (item.filePath !== undefined) attachment.filePath = item.filePath
    if (item.rootPath !== undefined) attachment.rootPath = item.rootPath
    return attachment
  })
}

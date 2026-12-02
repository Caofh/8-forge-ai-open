import { bridge } from '@/bridge'

export interface LocalMarkdownImageResult {
  path: string
  url: string
  markdown: string
}

function extensionFromMime(mimeType: string) {
  const ext = mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '').toLowerCase()
  return ext || 'png'
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result || '')
      resolve(result.includes(',') ? result.split(',')[1] : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'))
    reader.readAsDataURL(blob)
  })
}

async function saveImageBlob(blob: Blob, name?: string) {
  const mimeType = blob.type || 'image/png'
  const data = await blobToBase64(blob)
  return bridge.app.saveMarkdownImage({
    name: name || `screenshot.${extensionFromMime(mimeType)}`,
    mimeType,
    data,
  })
}

export async function saveMarkdownImagesFromClipboard(event: ClipboardEvent): Promise<LocalMarkdownImageResult[]> {
  const items = Array.from(event.clipboardData?.items ?? [])
  const imageItems = items.filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
  const files = imageItems
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file))

  if (!files.length) return []
  return Promise.all(files.map((file) => saveImageBlob(file, file.name)))
}

export async function saveMarkdownImagesFromDrop(event: DragEvent): Promise<LocalMarkdownImageResult[]> {
  const files = Array.from(event.dataTransfer?.files ?? []).filter((file) => file.type.startsWith('image/'))
  if (!files.length) return []
  return Promise.all(files.map((file) => saveImageBlob(file, file.name)))
}

export function insertTextAtTextarea(textarea: HTMLTextAreaElement | null, value: string, text: string) {
  if (!textarea) return `${value}${value.endsWith('\n') || !value ? '' : '\n'}${text}`
  const start = textarea.selectionStart ?? value.length
  const end = textarea.selectionEnd ?? value.length
  const before = value.slice(0, start)
  const after = value.slice(end)
  const prefix = before && !before.endsWith('\n') ? '\n' : ''
  const suffix = after && !text.endsWith('\n') ? '\n' : ''
  const next = `${before}${prefix}${text}${suffix}${after}`
  const cursor = before.length + prefix.length + text.length
  requestAnimationFrame(() => {
    textarea.focus()
    textarea.setSelectionRange(cursor, cursor)
  })
  return next
}

export function markdownImageBlock(results: Array<{ markdown: string }>) {
  return results.map((item) => item.markdown).join('\n')
}

import { ref } from 'vue'

export interface ImagePreviewItem {
  src: string
  name: string
  mimeType: string
  /** base64 payload without data: prefix */
  data?: string
}

const active = ref<ImagePreviewItem | null>(null)

export function useImagePreview() {
  function open(item: ImagePreviewItem) {
    active.value = item
  }

  function close() {
    active.value = null
  }

  return { active, open, close }
}

export function imageItemFromAttachment(item: {
  name: string
  mimeType: string
  data: string
}): ImagePreviewItem {
  return {
    src: `data:${item.mimeType};base64,${item.data}`,
    name: item.name,
    mimeType: item.mimeType,
    data: item.data,
  }
}

export function imageItemFromSrc(src: string, name = 'image'): ImagePreviewItem {
  const dataMatch = src.match(/^data:([^;]+);base64,(.+)$/)
  if (dataMatch) {
    const mimeType = dataMatch[1]
    const ext = mimeType.split('/')[1] || 'png'
    const fileName = name.includes('.') ? name : `${name}.${ext}`
    return {
      src,
      name: fileName,
      mimeType,
      data: dataMatch[2],
    }
  }

  const fileName = name.includes('.') ? name : `${name}.png`
  return { src, name: fileName, mimeType: 'image/png' }
}

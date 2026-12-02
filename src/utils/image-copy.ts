/**
 * 图片复制：把任意 <img> 的来源写进系统剪贴板。
 *
 * 与 Ai-agent 右键「复制图片」（AgentPanel.copyContextImage）保持同一套实现：
 *  - Electron 运行时走主进程 IPC（bridge:copy-image → nativeImage + clipboard.writeImage），
 *    渲染进程的 navigator.clipboard.write 在 Electron 里写图片不可靠；
 *  - 纯浏览器运行时退回 ClipboardItem。
 *
 * 之所以独立成工具：文档模块（图片附件 / 正文 Markdown 图片 / 放大预览）需要同一能力，
 * 但两边都不应互相依赖对方组件。
 */
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'

/** 与 AgentPanel / App.vue 中的同名判定口径一致。 */
export function isElectronImageCopyRuntime() {
  return /Electron/i.test(navigator.userAgent) && isIpcAvailable()
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result ?? '')
      resolve(result.includes(',') ? result.split(',')[1] ?? '' : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('图片读取失败'))
    reader.readAsDataURL(blob)
  })
}

/**
 * 取图片二进制。
 *
 * data: / blob: / http(s) / forge-markdown-image:// 都能 fetch（该自定义协议在
 * electron/main/index.ts 注册时已开启 supportFetchAPI）。
 * 非 PNG 统一转 PNG：主进程 clipboard.writeImage 只认位图。
 */
export async function blobFromImageSrc(src: string): Promise<Blob> {
  const response = await fetch(src)
  const blob = await response.blob()
  if (blob.type === 'image/png') return blob

  const image = new Image()
  image.crossOrigin = 'anonymous'
  const loaded = new Promise<void>((resolve, reject) => {
    image.onload = () => resolve()
    image.onerror = () => reject(new Error('图片加载失败'))
  })
  image.src = src
  await loaded

  const canvas = document.createElement('canvas')
  canvas.width = image.naturalWidth || image.width
  canvas.height = image.naturalHeight || image.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('当前环境不支持 Canvas')
  context.drawImage(image, 0, 0)

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((pngBlob) => {
      if (pngBlob) resolve(pngBlob)
      else reject(new Error('图片格式转换失败'))
    }, 'image/png')
  })
}

export async function copyImageToClipboard(src: string): Promise<void> {
  const blob = await blobFromImageSrc(src)
  const mimeType = blob.type || 'image/png'
  if (isElectronImageCopyRuntime()) {
    await bridge.app.copyImage({
      mimeType,
      data: await blobToBase64(blob),
    })
    return
  }
  await navigator.clipboard.write([new ClipboardItem({ [mimeType]: blob })])
}

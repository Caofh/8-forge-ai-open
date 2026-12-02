import { bridge } from '@/bridge'

/**
 * 「文档」正文的本地图片（⌘/Ctrl+V 粘贴截图、拖入图片文件）。
 *
 * 与项目描述 / 预置任务那条链路（`utils/markdown-images.ts`）刻意分开成两个模块：
 * 两者落盘的**根目录与协议都不同**（`~/document-images` + `forge-document-image://`
 * 对比 `~/markdown-images` + `forge-markdown-image://`），共用一个函数势必要多传一个
 * 「去哪」的开关；分开之后各自只有一条语义，调用方也不会误把文档配图写进项目目录。
 *
 * 图片本体交由主进程落盘（渲染层只给 base64）：这样磁盘上的文件是**真实文件**，
 * 用户能在访达里看到、能直接拷走，而不是嵌在 Markdown 里的一长串 data URI。
 */

export interface LocalDocumentImageResult {
  /** 磁盘上的绝对路径 */
  path: string
  /** 图片所在目录名（document-images / 开发环境同名的应用数据目录下） */
  dir: string
  /** 渲染用的自定义协议地址（forge-document-image://local/...） */
  url: string
  /** 可直接插入正文的 Markdown 片段 */
  markdown: string
}

/** 从 MIME 推扩展名；拿不到时按 png 处理（截图绝大多数是 png）。 */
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

async function saveImageBlob(blob: Blob, name?: string): Promise<LocalDocumentImageResult> {
  const mimeType = blob.type || 'image/png'
  const data = await blobToBase64(blob)
  return bridge.app.saveDocumentImage({
    name: name || `screenshot.${extensionFromMime(mimeType)}`,
    mimeType,
    data,
  })
}

/** 剪贴板里的图片项（截图粘贴走这条）。纯文本粘贴不受影响，返回空数组。 */
function clipboardImageFiles(clipboardData: DataTransfer | null | undefined): File[] {
  const items = Array.from(clipboardData?.items ?? [])
  const fromItems = items
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file))

  if (fromItems.length) return fromItems

  // 少数粘贴来源（如从访达复制图片文件）只出现在 files 里，items 拿不到。
  return Array.from(clipboardData?.files ?? []).filter((file) => file.type.startsWith('image/'))
}

/** 剪贴板里拖入的图片文件。 */
function droppedImageFiles(dataTransfer: DataTransfer | null | undefined): File[] {
  return Array.from(dataTransfer?.files ?? []).filter((file) => file.type.startsWith('image/'))
}

/** 剪贴板里**是否**有图片：用于决定要不要 preventDefault（没有就放行原生粘贴）。 */
export function clipboardHasImage(clipboardData: DataTransfer | null | undefined): boolean {
  return clipboardImageFiles(clipboardData).length > 0
}

export function dropHasImage(dataTransfer: DataTransfer | null | undefined): boolean {
  return droppedImageFiles(dataTransfer).length > 0
}

/** 粘贴：返回落盘结果（无图片时返回空数组，调用方据此放行默认行为）。 */
export async function saveDocumentImagesFromClipboard(
  event: ClipboardEvent,
): Promise<LocalDocumentImageResult[]> {
  const files = clipboardImageFiles(event.clipboardData)
  if (!files.length) return []
  return Promise.all(files.map((file) => saveImageBlob(file, file.name)))
}

/** 拖入：返回落盘结果（无图片时返回空数组）。 */
export async function saveDocumentImagesFromDrop(
  event: DragEvent,
): Promise<LocalDocumentImageResult[]> {
  const files = droppedImageFiles(event.dataTransfer)
  if (!files.length) return []
  return Promise.all(files.map((file) => saveImageBlob(file, file.name)))
}

/** 多张图拼成一段 Markdown：每张之间留一个空行，落成独立的图片块。 */
export function documentImageMarkdownBlock(results: Array<{ markdown: string }>): string {
  return results.map((item) => item.markdown).join('\n\n')
}

/** 落盘后用来提示「存到哪」的目录描述（用户能直接对上访达里的位置）。 */
export function documentImageDirectoryLabel(results: LocalDocumentImageResult[]): string {
  return results[0]?.dir || 'document-images'
}

/**
 * 把正文里**已经上传到图床**的本地图片地址换成线上地址（分享成功后调用）。
 *
 * `replacements` 是主进程回传的「正文里的原样地址 → 线上地址」，只含本次上传成功的
 * 那几张；其余地址（外链、被跳过 / 上传失败的本地图）一律原样保留 —— 它们没有线上地址
 * 可换，而静默删掉引用等于改掉用户的正文。
 *
 * ## 与主进程那份改写的关系（必须逐字一致）
 *
 * 同一段正文会被改两次：主进程改的是**落库**的那一份，这里改的是**编辑器里**的那一份
 * （主进程不知道用户此刻有没有继续打字，见 `DocumentPanel.runShare`）。两处各写一份
 * 实现是不得已（`electron/` 与 `src/utils/document-image-markdown.ts` 之间没有共享层，
 * 而那份属性语法模块会拖进 marked 依赖，主进程不该引它），因此这里刻意与
 * `electron/documents/online-images.ts` 的 `replaceImageSources` 保持**同一种重建写法**：
 * 只替换圆括号里的地址，alt / title 原样拼回。
 *
 * 两处的产出必须逐字相同，否则本地库（渲染层经编辑器写回的）与线上（主进程直接推的）
 * 会各持一份不等价的正文。因此本地库与线上必须指向**同一个图床文件**（地址逐字相同）。
 */
export function rewriteUploadedDocumentImageSources(
  markdown: string,
  replacements: Record<string, string>,
): string {
  return markdown.replace(
    /!\[([^\]]*)\]\(\s*([^\s)]*)(?:\s+["']([^"']*)["'])?\s*\)/g,
    (whole, alt: string, src: string, title?: string) => {
      const next = replacements[src]
      if (!next) return whole
      const titleAttr = title === undefined ? '' : ` "${title}"`
      return `![${alt}](${next}${titleAttr})`
    },
  )
}

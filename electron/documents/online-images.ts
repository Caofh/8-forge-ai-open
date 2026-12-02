import fs from 'node:fs'
import path from 'node:path'
import type { DocumentPublishImages } from '../../shared/documents/types'
import { getDocumentImagesDir, getMarkdownImagesDir } from '../app/paths'
import { IMAGE_UPLOAD_API as IMAGE_UPLOAD_ENDPOINT } from '../../shared/config/endpoints'

/**
 * 「文档分享」的前置步骤：把正文里的**本地图片**传到云端图床，并把正文里的地址换成线上地址。
 *
 * 接口：服务端 `common/img` 控制器的 `uploadImg`
 * （路由 app/router.js 第 17 行 `POST /common/uploadImg`，**没有**挂 tokenParse 中间件）
 *
 *   POST <图床接口>   multipart/form-data，字段名 `file`
 *     → { data: { filename: "xxx.png", url: "<图片公开前缀>/img/saveImg/xxx.png" } }
 *
 * ## 为什么必须做这一步（不做就等于分享出去一堆破图）
 *
 * 正文里的图片在本地是 `forge-document-image://local/<文件名>`，
 * 那是**应用自己的私有协议**：只有本机的主进程能解析（见 electron/main/index.ts 的
 * `configureLocalDocumentImageProtocol`）。把这样的 Markdown 直接推到云端，
 * 别人打开 `renderMd?id=…` 只会看到一个空图片框 —— 落地页既没有这个协议，
 * 也没有这些文件。所以分享前必须先上传、再把正文里的地址替换掉。
 *
 * ## 接口实测结论（以下每条都验过，不是从代码猜的）
 *
 * 1. 字段名必须是 `file`（`ctx.getFileStream()` 只认第一个文件字段）。
 * 2. **文件后缀必须在 egg-multipart 的默认白名单里**，否则 multipart 解析阶段就返回
 *    400（HTML 而非 JSON）。图片里可用的是：jpg/jpeg/png/gif/bmp/wbmp/webp/tif/psd/svg。
 *    没有后缀、或 `.txt` / `.ppt` 之类的后缀一律 400。见下面的 `ALLOWED_IMAGE_EXTENSIONS`。
 * 3. 大小上限是 **8MB**，而且是**反代（nginx）先拦**的，不是 egg 的 10MB 默认值：
 *    实测 7.990MB → 200，8.000MB → 413（HTML 错误页，不是 JSON）。
 *    所以本模块既在本地先按 8MB 预筛（避免白跑一次上传），也把 413 当成明确原因。
 * 4. 返回的 `data.url` 是**公开可读**的静态地址（实测 GET 返回 200 + image/png），
 *    因此落地页直接用这个地址即可，不需要任何鉴权。
 * 5. 接口**不校验内容是不是图片**（实测把一段文本当 `fake.png` 传上去依然成功），
 *    所以「后缀白名单」是唯一的类型闸门，客户端不额外做魔数校验。
 * 6. 接口**不记录**用户维度（表 `imgs_list` 只有图片地址），所以无法「按用户查已上传的图」。
 *    不过这不等于「同一张图一定会被反复上传」：上传成功的地址会被写回正文
 *    （见 `PreparedDocumentImages.replacements` 与 `publishDocumentOnline`），
 *    下一次分享时正文里已经没有本地地址可收集，于是**不会重复上传**。
 *    真正的重复只发生在「被跳过 / 上传失败」的那几张上（它们没有线上地址可写回）。
 *
 * ## 与分享主流程的关系
 *
 * 上传失败**不阻断**分享：md 仍然会推上去，只是那几张图在落地页上是破的。这不是偷懒，
 * 而是「宁可给出半成品链接，也不要让用户点了分享却什么都没发生」。失败明细通过
 * `DocumentPublishImages` 回给分享弹窗原文摊出来，用户能自己决定要不要重发
 * （重发时会对**还没上去的那几张**重新收集、重新上传，失败的有机会补上）。
 */

/**
 * 图床地址。允许用 `8_FORGE_UPLOAD_IMAGE_API` 覆盖，只为**联调 / 验证脚本**服务
 * （与 `electron/documents/online-document.ts` 里 `8_FORGE_MD_DOCUMENT_API` 同一个用途）。
 * 生产运行时该变量不存在，走的就是线上地址。
 */
const UPLOAD_IMAGE_API = (process.env['8_FORGE_UPLOAD_IMAGE_API'] || '').trim()
  || IMAGE_UPLOAD_ENDPOINT

/**
 * 服务端收得下的图片后缀。
 *
 * 抄自 egg-multipart 的默认白名单（node_modules/egg-multipart/app.js），只保留其中的
 * **图片**那一组：白名单里还有 .js / .json / .html 等，那是给别的上传场景用的，
 * 这里不接受 —— 正文里引用的「图片」不该是脚本或网页文件。
 *
 * 必须**先**过滤再上传：后缀不在白名单里时接口返回的是 400 + HTML 页面（不是 JSON），
 * 与其让用户看到一句「接口返回的不是合法 JSON」，不如在本地就说清楚原因。
 */
const ALLOWED_IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.wbmp', '.webp', '.tif', '.psd', '.svg',
])

/**
 * 服务端实际收得下的最大体积：**8MB**（实测 7.990MB 通过、8.000MB 返回 413）。
 *
 * 这个数不是 egg 的 `multipart.fileSize`（默认 10MB），而是**反代 nginx 先于应用拦下的**：
 * 413 的响应体是 nginx 的错误页，说明请求根本没进到 egg。本地先按同一个数预筛，
 * 用户就不必等一次注定失败的上传（8MB 在移动网络上要好几秒）。
 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

/** 单张图片的上传超时（接口侧同事实测 200ms 级，10s 足够覆盖大图与移动网络）。 */
const UPLOAD_TIMEOUT_MS = 30000

/**
 * 并发上限。
 *
 * 用户要求「并行替换」（见需求），但并行度必须封顶：一篇图多的文档（几十张截图）一次性
 * 发几十个请求，既容易被服务端限流，也会让 Electron 主进程同时持有几十份图片 Buffer。
 * 6 是本机实测的折中：一张 200KB 的图约 200~400ms，6 路并行时整体耗时基本等于
 * 「串行耗时 / 6」且没有出现失败。
 */
const UPLOAD_CONCURRENCY = 6

/**
 * Markdown 图片：`![alt](src "title")` —— 与 src/utils/document-image-markdown.ts 的头部正则同形。
 *
 * 用「取新实例」的函数而不是共享一个 `/g` 常量：带 `g` 的正则是有状态的（`lastIndex`），
 * `matchAll` 会读它、`replace` 会改它 —— 两处调用顺序一变就会静默漏掉前半篇图片。
 * 返回值每次都是全新实例，就没有这个隐患。
 */
function markdownImagePattern(): RegExp {
  return /!\[([^\]]*)\]\(\s*([^\s)]*)(?:\s+["']([^"']*)["'])?\s*\)/g
}

type ImageDirName = 'document-images' | 'markdown-images'

/** 正文里引用的一张本地图片。 */
interface LocalImageEntry {
  /** 图片所在目录名（决定去哪个根目录取文件） */
  dir: ImageDirName
  /** 文件名（已解码，无路径分隔符） */
  filename: string
  /** 磁盘绝对路径（去重与读取都用它） */
  absolutePath: string
  /** 正文里指向这张图的**全部**写法（协议地址 / 绝对路径），替换时逐个命中 */
  sources: string[]
}

/* -------------------------------------------------------------- 地址识别与收集 */

/**
 * 把正文里的图片地址解析成「本地图片」，不是本地图片返回 null。
 *
 * 认三种写法（与渲染层的 `normalizeLocalDocumentImageUrls` 认的三种一致）：
 *  1. `forge-document-image://local/1.png` / `forge-markdown-image://local/1.png`（规范形态）
 *  2. `file:///Users/you/8-forge-ai/document-images/1.png`
 *  3. `/Users/you/8-forge-ai/document-images/1.png`（绝对路径）
 *
 * 只认这两个目录名：正文里的 `https://…/x.png`、`./assets/x.png` 都不动它 ——
 * 前者本来就能被外部打开，后者是相对路径，语义不明确（可能指仓库里的文件），
 * 上传它反而是错的。
 */
function parseLocalImageSource(src: string): { dir: ImageDirName; filename: string } | null {
  /*
   * 已经是 http(s) 的地址一律不是「本地图片」，**先**排除掉。
   *
   * 这条不只是省事：下面的路径匹配只认目录名，一个远端地址若恰好含
   * `/document-images/x.png`（别人的图床目录、或用户自己写的 URL）会被误判成本地图片，
   * 进而把本机同名文件传上去、并把这个外链改写成图床地址 —— 改掉一条本来就能打开的地址。
   * 这也正是「已经是 https 的地址不做任何处理」这条需求的唯一落点：收集与就地替换
   * 都经过这里判定。
   */
  if (/^https?:\/\//i.test(src.trim())) return null
  const protocol = /^forge-(document|markdown)-image:\/\/local\/(.+)$/i.exec(src)
  if (protocol) {
    const dir: ImageDirName = protocol[1].toLowerCase() === 'document' ? 'document-images' : 'markdown-images'
    const filename = decodeFilename(protocol[2])
    return filename ? { dir, filename } : null
  }
  const filePath = /^(?:file:\/\/)?(?:[^\s?"'#]*\/)?(document-images|markdown-images)\/([^?"'#]+)$/i.exec(src)
  if (!filePath) return null
  const filename = decodeFilename(filePath[2])
  return filename ? { dir: filePath[1].toLowerCase() as ImageDirName, filename } : null
}

/**
 * 解码文件名；解不开或解出一个「不安全的文件名」时返回空串（= 当作不是本地图片）。
 *
 * 这里必须防的是**目录穿越**：源码（尤其是从别处粘进来的 Markdown）完全可以写成
 * `forge-document-image://local/../../../../etc/passwd`。若不拦，这一条会让主进程
 * 读任意文件并上传到公开服务器 —— 那是实打实的数据外泄，而不只是显示错乱。
 * 因此只接受「纯文件名」：不含分隔符、不含 `..`、不是绝对路径。
 */
function decodeFilename(raw: string): string {
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    // 含非法百分号转义（如 `%zz`）：按原样处理，后面的安全检查仍会生效。
  }
  const name = decoded.trim()
  if (!name) return ''
  if (name.includes('/') || name.includes('\\')) return ''
  if (name === '.' || name === '..' || name.includes('..')) return ''
  return name
}

/** 目录名 → 磁盘根目录（与应用内两个图片协议指向的目录严格一致）。 */
function resolveImageDir(dir: ImageDirName): string {
  return dir === 'markdown-images' ? getMarkdownImagesDir() : getDocumentImagesDir()
}

/**
 * 收集正文里引用到的本地图片（按磁盘绝对路径去重，保留首次出现的顺序）。
 *
 * 去重是必须的：同一张截图在正文里出现两次（复制粘贴很常见），上传两次既浪费
 * 一次网络往返，也会在图床上留两份一模一样的文件。
 */
function collectLocalImages(markdown: string): LocalImageEntry[] {
  const byPath = new Map<string, LocalImageEntry>()
  for (const match of markdown.matchAll(markdownImagePattern())) {
    const source = match[2]
    if (!source) continue
    const parsed = parseLocalImageSource(source)
    if (!parsed) continue
    const absolutePath = path.join(resolveImageDir(parsed.dir), parsed.filename)
    const existing = byPath.get(absolutePath)
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source)
      continue
    }
    byPath.set(absolutePath, { ...parsed, absolutePath, sources: [source] })
  }
  return [...byPath.values()]
}

/* ------------------------------------------------------------------ 上传 */

function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return run(controller.signal).finally(() => clearTimeout(timer))
}

/** 从上传响应里取图片地址；取不到就抛（错误信息直接来自接口，便于用户定位）。 */
async function readUploadedUrl(response: Response): Promise<string> {
  const text = await response.text()
  // 413 由反代直接回，响应体是 HTML 错误页；在解析 JSON 之前先给出人能读懂的原因。
  if (response.status === 413) throw new Error('图片超过 8MB，服务端拒收')
  let payload: { data?: { url?: unknown }; msg?: unknown; status?: unknown }
  try {
    payload = JSON.parse(text) as typeof payload
  } catch {
    // 后缀不在白名单时接口返回 400 + HTML（不是 JSON），这里给出可读的原因。
    throw new Error(`图床接口返回异常（HTTP ${response.status}）`)
  }
  const url = typeof payload?.data?.url === 'string' ? payload.data.url : ''
  if (payload?.status !== 'success' || !url) {
    const message = typeof payload?.msg === 'string' && payload.msg ? payload.msg : `HTTP ${response.status}`
    throw new Error(String(message))
  }
  if (!/^https?:\/\//i.test(url)) throw new Error('图床返回的地址不是 http(s) 链接')
  return url
}

/**
 * 上传单张图片，返回线上地址。
 *
 * 文件名**保持原名**（不额外加时间戳）：接口自己会生成随机前缀，且保留原名让用户在
 * 图床上认得出是哪张图，排查问题时能对上。
 */
async function uploadImage(entry: LocalImageEntry): Promise<string> {
  const buffer = await fs.promises.readFile(entry.absolutePath)
  const form = new FormData()
  // Blob 的第三个参数（文件名）决定服务端 `stream.filename`，白名单校验的就是它的后缀。
  form.append('file', new Blob([buffer]), entry.filename)
  return withTimeout(async (signal) => {
    const response = await fetch(UPLOAD_IMAGE_API, { method: 'POST', body: form, signal })
    return readUploadedUrl(response)
  }, UPLOAD_TIMEOUT_MS)
}

/**
 * 把图片按「要不要走网络」分成两组：能上传的与只需记账的。
 *
 * 分开的理由是本地就能判定的问题（文件不存在、后缀不支持、超过 8MB）不该走网络：
 * 它们的结果是确定的「跳过」，而网络失败是「失败」—— 弹窗里这两类的措辞不同
 * （跳过 = 这张图本来就传不了；失败 = 可以重试）。
 */
interface UploadPlan {
  pending: LocalImageEntry[]
  issues: Array<{ name: string; reason: string }>
}

async function planUploads(entries: LocalImageEntry[]): Promise<UploadPlan> {
  const pending: LocalImageEntry[] = []
  const issues: Array<{ name: string; reason: string }> = []
  for (const entry of entries) {
    // 后缀先判：即便文件不存在，格式不支持也比「文件不存在」更值得说
    // （用户可能正是想从别处换一张图进来）。
    const ext = path.extname(entry.filename).toLowerCase()
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      issues.push({ name: entry.filename, reason: ext ? `格式不支持（${ext}）` : '文件没有后缀' })
      continue
    }
    let size = 0
    try {
      const stat = await fs.promises.stat(entry.absolutePath)
      if (!stat.isFile()) throw new Error('not a file')
      size = stat.size
    } catch {
      issues.push({ name: entry.filename, reason: '本地文件不存在' })
      continue
    }
    // 体积判在本地：这类图注定被服务端拒（见 MAX_IMAGE_BYTES），没必要真发一次请求。
    if (size > MAX_IMAGE_BYTES) {
      issues.push({
        name: entry.filename,
        reason: `图片 ${(size / 1024 / 1024).toFixed(1)}MB，超过服务端 8MB 上限`,
      })
      continue
    }
    pending.push(entry)
  }
  return { pending, issues }
}

/** 按固定并发度跑一批任务，保持结果下标与入参一一对应。 */
async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<Array<{ ok: true; value: R } | { ok: false; error: unknown }>> {
  const results = new Array<{ ok: true; value: R } | { ok: false; error: unknown }>(items.length)
  let cursor = 0
  const workers = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      try {
        results[index] = { ok: true, value: await run(items[index]) }
      } catch (error) {
        results[index] = { ok: false, error }
      }
    }
  })
  await Promise.all(workers)
  return results
}

/* ------------------------------------------------------------------ 对外动作 */

/** 分享前把正文里的本地图片上传并替换后的结果（见 shared/documents/types.ts 的说明）。 */
export interface PreparedDocumentImages {
  /** 替换过图片地址的正文（没有本地图片时原样返回） */
  markdown: string
  /** 处理报告 */
  images: DocumentPublishImages
  /**
   * 「这张图的本地地址 → 上传后的线上地址」，key 是正文里出现过的**原样字符串**。
   *
   * 两个用途，都是「分享成功后把本地地址换掉」这条需求的一部分：
   *  1. 用这份映射去改写**已落库的正文**（主进程侧，见 `publishDocumentOnline`）；
   *  2. 渲染层拿到它之后，用共享的改写函数改写**编辑器里的正文** ——
   *     渲染层只需要「原样字符串 → 线上地址」这一个信息，不必重新做一遍
   *     「哪些地址算本地图片」的判定（那是主进程的规则，见 `parseLocalImageSource`）。
   *
   * 两者合起来让「本地地址 → 线上地址」的替换是**幂等**的：第二次分享时正文里已经没有
   * 本地地址可命中，同一张图不会再被上传一遍（见 `DocumentPublishImages` 的接口侧约束）。
   *
   * 只有上传成功的图才会出现在这里；被跳过的（文件不存在 / 格式不支持 / 超过 8MB）
   * 与上传失败的都不进来 —— 它们没有线上地址可换。
   */
  replacements: Record<string, string>
}

/** 全部图片都处理成功、且没有跳过任何一张时，界面不需要任何额外提示。 */
export function isDocumentImagesClean(images: DocumentPublishImages): boolean {
  return images.failed === 0 && images.skipped === 0
}

/**
 * 上传正文里的本地图片并把地址替换成线上地址（分享流程的第一步）。
 *
 * 调用顺序由 `publishDocumentOnline` 保证：**先**走完这里，**再**推 md —— 反过来的话
 * 云端会先存下一份带本地协议的正文，用户点开链接看到破图，几秒后刷新才正常。
 *
 * 同时把「哪些地址被换成了什么」记进 `PreparedDocumentImages.replacements`：调用方用它
 * 改写**已经落库的正文**（见 `publishDocumentOnline`）与**编辑器里的正文**（见
 * `DocumentPanel.runShare`）。这一步是「同一张图不再被重复上传」的支点：
 * 本地正文里的本地地址被换成线上地址之后，下一次分享就没有本地图片可收集了。
 */
export async function uploadLocalDocumentImages(markdown: string): Promise<PreparedDocumentImages> {
  const entries = collectLocalImages(markdown)
  if (!entries.length) {
    return {
      markdown,
      images: { total: 0, uploaded: 0, skipped: 0, failed: 0, issues: [] },
      replacements: {},
    }
  }

  const { pending, issues } = await planUploads(entries)
  const outcomes = await runWithConcurrency(pending, UPLOAD_CONCURRENCY, (entry) => uploadImage(entry))

  /** 源地址 → 线上地址（同一张图的多种写法都指向同一个结果）。 */
  const replacements = new Map<string, string>()
  let uploaded = 0
  let failed = 0
  outcomes.forEach((outcome, index) => {
    const entry = pending[index]
    if (outcome.ok) {
      uploaded += 1
      for (const source of entry.sources) replacements.set(source, outcome.value)
      return
    }
    failed += 1
    const reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
    issues.push({ name: entry.filename, reason: `上传失败：${reason}` })
    console.warn(`[documents] upload image failed: ${entry.filename}`, outcome.error)
  })

  return {
    markdown: replaceImageSources(markdown, (source) => replacements.get(source) ?? null),
    images: { total: entries.length, uploaded, skipped: entries.length - pending.length, failed, issues },
    replacements: Object.fromEntries(replacements),
  }
}

/**
 * 按 src 替换正文里的图片地址；`resolve` 返回 null 表示保留原样。
 *
 * 重建图片语法而不是字符串替换：`alt` 与 `title` 必须原样保留（用户写的图注不能被吞），
 * 而直接对整段做 `replace(src, url)` 会误伤正文里恰好同名的普通文本。
 *
 * 返回原样的另一类情形是「已经是线上地址」：`resolve` 只对本次上传成功的本地地址给出
 * 结果，外链一律返回 null。这让替换是**幂等**的 —— 第二次分享时正文里已经没有本地地址
 * 可命中，同一张图不会再被上传一遍（见 `DocumentPublishImages` 的接口侧约束）。
 */
function replaceImageSources(markdown: string, resolve: (src: string) => string | null): string {
  return markdown.replace(markdownImagePattern(), (whole, alt: string, src: string, title?: string) => {
    const next = resolve(src)
    if (!next) return whole
    const titleAttr = title === undefined ? '' : ` "${title}"`
    return `![${alt}](${next}${titleAttr})`
  })
}

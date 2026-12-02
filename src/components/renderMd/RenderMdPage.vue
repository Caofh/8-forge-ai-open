<script setup lang="ts">
/**
 * renderMd 落地页：把 Markdown 源码渲染成一页可阅读、可放大的展示页。
 *
 * 触发方式（与 /introduction 门户同级的「路由」判定，见 App.vue）：
 *   URL 的 pathname 以 `renderMd` 结尾时挂载本组件，例如
 *     /renderMd?id=13
 *     /renderMd?source=https://example.com/a.md
 *     /renderMd?markdown=%23%20%E6%A0%87%E9%A2%98
 *     /8-forge-ai/renderMd?id=13
 *
 * 为什么用 query 参数而不是路由表：本应用没有引入 vue-router，门户页
 * （`/introduction`）也是「看 pathname 决定挂哪个组件」，这里沿用同一套约定，
 * 静态部署（`dist` 直传服务器）不需要额外的 history fallback 配置。
 *
 * 内容来源优先级：
 *   1. `?id=` —— 按 id 从 8ForgeAi 文档接口取线上 md 源码（见 ./document-api.ts）；
 *   2. `?source=` / `?src=` / `?url=` —— 远程 markdown（只允许 http / https）；
 *   3. `?markdown=` / `?md=` / `?content=` —— 直接把源码塞进 URL（适合短文档 / 分享）；
 *   4. 都没有 —— 空态：支持「粘贴源码 / 拖入或选择 .md 文件」本地渲染，页面自身即演示。
 *
 * hero 标题的优先级（与内容来源无关，只看拿到了什么）：
 *   `?title=` > 接口返回的 `title` > 正文顶部首个 `# 标题` > 兜底名。
 * 接口那条是分享方写进去的，最贴近「作者对这个文档的称呼」；正文 h1 只是兜底 ——
 * 不是每篇文档都以 h1 开头（早期分享的线上记录 title 为 null，就走这条老路）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import brandLogoUrl from '@/assets/images/logo-128*128.png'
import { truncateMdDocumentTitle } from '@shared/documents/md-document-title'
import { createExternalLinkHandlers } from '@/utils/external-link'
import { fetchMdDocument, MD_DOCUMENT_API, type MdDocumentResult } from './document-api'
import { mdDocumentPasswordHash } from './password-hash'
import { extractHeadings, renderRenderMdMarkdown, type RenderMdHeading } from './markdown'

type PageStatus = 'loading' | 'ready' | 'error' | 'empty'
/** 受限内容（带密码的线上文档）的解锁状态。 */
type GateStatus = 'idle' | 'checking' | 'denied'
/** 当前挂在界面上的内容属于哪一类读者可见范围。 */
type ContentVisibility = 'public' | 'restricted'

interface LightboxImage {
  src: string
  caption: string
}

/** 顶栏高度 + 呼吸位：锚点跳转与「当前小节」判定的统一偏移量。 */
const HEADING_OFFSET_PX = 88

const pageRef = ref<HTMLElement | null>(null)
const articleRef = ref<HTMLElement | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)

const status = ref<PageStatus>('loading')
const errorMessage = ref('')
const sourceMarkdown = ref('')
const bodyHtml = ref('')
const docTitle = ref('')
/** 文档接口返回的线上文档 id / 更新时间（非 id 来源时为空串）。 */
const remoteDocId = ref('')
const remoteUpdatedAt = ref('')
/**
 * 当前这篇线上文档是「受访问密码保护的内容」。
 *
 * 解锁前为 false（内容还没进来，徽标/说明不该出现）；解锁后连同正文一起置 true ——
 * 让读者知道「这篇是拿密码换来的」，撤回访问不会让文章变得公开：**哈希就在接口响应里**，
 * 任何拿到链接的人都能离线爆破（见 ./password-hash.ts 的说明）。
 */
const remotePasswordProtected = ref(false)
/**
 * 接口返回的线上标题（api 侧写入，见 document-api.ts）。
 *
 * 单独用一个 ref 而不是直接塞进 `docTitle`：`docTitle` 是「最终显示的那一个」，
 * 由 参数 / 接口 / 正文 h1 三方择优得出，而这份原始值在重试、切数据源时都要能被清掉。
 */
const remoteDocTitle = ref('')
/** hero 标题的锚点（正文首个 h1 已被抽走，它的 id 挂到 hero 上供目录命中）。 */
const heroAnchorId = ref('')
const headings = ref<RenderMdHeading[]>([])
const activeHeadingId = ref('')
/** 阅读进度 0~1，驱动顶部进度条与「回到顶部」按钮。 */
const progress = ref(0)
/** 窄屏下的目录抽屉。 */
const tocOpen = ref(false)
/** 内容来源标签（域名 / 文件名），展示在 hero 的元信息里。 */
const sourceLabel = ref('')

const draftMarkdown = ref('')
const copiedSource = ref(false)
const copiedLink = ref(false)
/** 空态里的「按 id 打开」输入框。 */
const draftDocumentId = ref('')

/* ---------------------------------------------------------------- 访问密码闸门 */

/**
 * 当前**已经挂到界面上**的内容属于哪一类。
 *
 * 为什么需要这个字段而不是只看 `passwordGate`：`passwordGate` 是「这篇线上文档是否要
 * 密码」，内容是**后一步**才决定的。中间那一步（校验通过、内容还没渲染出来）如果按
 * `passwordGate` 判定，正文会先从弹窗背后露出一下再被盖住（实测就是这个观感：解锁后
 * 闪一帧未渲染的空文档）。内容可见性必须由「内容自己的来源」决定。
 */
const contentVisibility = ref<ContentVisibility>('public')
/** 待解锁的线上文档（校验通过后交给 applyMarkdown 渲染的那个）。 */
const pendingDocument = ref<MdDocumentResult | null>(null)
/** 受限文档的标题：弹窗背后只露标题，正文一概不渲染。 */
const pendingDocumentTitle = ref('')
/** 弹窗输入的明文密码（只在内存里，校验完立刻清掉）。 */
const passwordInput = ref('')
const passwordGate = ref(false)
const gateStatus = ref<GateStatus>('idle')
/** 校验失败提示；「服务端根本没存密码」这类放行原因也借用这一行显示。 */
const passwordError = ref('')
/** 受限文档被解锁后，允许再用同一篇文档的 URL 直接进入（刷新不重复问）。 */
const unlockedDocumentId = ref('')
const passwordInputRef = ref<HTMLInputElement | null>(null)

const images = ref<LightboxImage[]>([])
const lightboxIndex = ref<number | null>(null)
const zoom = ref(1)
const rotation = ref(0)
const panX = ref(0)
const panY = ref(0)
/** 拖动中：关闭 transform 过渡，避免跟手延迟。 */
const panning = ref(false)

/** 标题元素缓存：滚动时判定「当前小节」，避免每帧查询 DOM。 */
let headingElements: HTMLElement[] = []
let pressOrigin = { x: 0, y: 0, panX: 0, panY: 0 }
let panMoved = false
let copyResetTimer: number | null = null
let pendingHash = ''
const previousDocumentTitle = typeof document === 'undefined' ? '' : document.title

const params = new URLSearchParams(window.location.search)
/**
 * `?id=`：从线上接口取源码，优先级最高（分享链接的主用法）。
 *
 * 用 ref 而不是常量：空态里「按文档 id 打开」会就地改写 URL 再加载，
 * 不重新挂载组件，常量会一直停在初始值（按钮 / 错误态提示都依赖它）。
 */
const documentId = ref((params.get('id') ?? '').trim())
const remoteSource = (params.get('source') ?? params.get('src') ?? params.get('url') ?? '').trim()
const inlineSource = params.get('markdown') ?? params.get('md') ?? params.get('content') ?? ''
const explicitTitle = (params.get('title') ?? '').trim()

/** 加载中的请求句柄：切数据源 / 卸载时中止，避免旧请求把新内容覆盖掉。 */
let abortController: AbortController | null = null

/** 外链统一交给系统浏览器：预览区是 v-html，`<a>` 若不管会让整个窗口导航到外站。 */
const { onLinkPointerDown, onLinkClick } = createExternalLinkHandlers()

/* ------------------------------------------------------------------ 派生状态 */

const charCount = computed(() => sourceMarkdown.value.replace(/\s+/g, '').length)
const readingMinutes = computed(() => Math.max(1, Math.round(charCount.value / 400)))
const progressPercent = computed(() => `${Math.round(progress.value * 100)}%`)
const currentImage = computed(() =>
  lightboxIndex.value === null ? null : images.value[lightboxIndex.value] ?? null,
)
const lightboxTransform = computed(
  () => `translate3d(${panX.value}px, ${panY.value}px, 0) scale(${zoom.value}) rotate(${rotation.value}deg)`,
)
const zoomLabel = computed(() => `${Math.round(zoom.value * 100)}%`)
/** 接口返回的 update_time：`2026-10-09T03:12:55.000Z` → `2026-10-09 11:12`（本地时区）。 */
const updatedAtLabel = computed(() => {
  if (!remoteUpdatedAt.value) return ''
  const date = new Date(remoteUpdatedAt.value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
})

/* ------------------------------------------------------------------ 载入 / 渲染 */

function fallbackTitle(): string {
  if (remoteSource) {
    const last = remoteSource.split(/[?#]/)[0].split('/').filter(Boolean).pop()
    if (last) {
      try {
        return decodeURIComponent(last)
      } catch {
        return last
      }
    }
  }
  return 'Markdown 预览'
}

/**
 * 把正文里顶部的第一个 `# 标题` 抽出来做 hero 标题的兜底。
 *
 * **抽不抽走，取决于 hero 最终会不会用它**：
 *  - hero 用的就是这一行（没有 `?title=`、也没有线上标题，或线上标题与它逐字相同）
 *    → 抽走，把这枚 h1 的 id 交出去挂到 hero 上，正文里不留重复的同一行标题；
 *  - hero 用的是别的标题（`?title=` / 线上标题与它不同）→ **原样留在正文里**。
 *
 * 这里以前是无条件抽走（只要「没有显式参数」或「文本对得上」），于是
 * 「文档正文第一行是 H1、而文档标题是另一个名字」的分享链接在落地页上会平白少一整行：
 * hero 显示的是线上标题，被抽走的那行谁也没渲染 —— 用户看到的就是「第一行不见了」。
 * 正文的每一行都该在页面上出现：要么当 hero 标题，要么留在正文原来的位置。
 *
 * `authoritativeTitle` 传的是**已经按服务端列宽收口过**的线上标题（与 hero 上显示的那份同一个值），
 * 逐字比较才准。
 */
function splitLeadingTitle(
  html: string,
  titleParam: string,
  authoritativeTitle = '',
): { title: string; h1Id: string; content: string } {
  const doc = new DOMParser().parseFromString(`<div id="md-root">${html}</div>`, 'text/html')
  const root = doc.getElementById('md-root')
  if (!root) return { title: '', h1Id: '', content: html }

  const first = root.firstElementChild
  let title = ''
  let h1Id = ''
  if (first && first.tagName === 'H1') {
    const text = (first.textContent ?? '').trim()
    // 这一行始终是 hero 的兜底候选（抽不抽走都返回它，交给外层择优）。
    title = text
    // hero 最终会用哪个标题：`?title=` > 线上 title > 这一行。
    const heroTitle = titleParam || authoritativeTitle
    if (!heroTitle || heroTitle === text) {
      // 只有真的把这枚 h1 抽走，才把它的 id 交出去挂到 hero 上：
      // 不抽走时正文里还留着同一个 id，hero 再挂一次就出现重复 id 了。
      h1Id = first.getAttribute('id') ?? ''
      first.remove()
    }
  }
  return { title, h1Id, content: root.innerHTML }
}

async function loadPage() {
  if (documentId.value) {
    await loadDocumentById(documentId.value)
    return
  }
  if (remoteSource) {
    await loadRemoteMarkdown(remoteSource)
    return
  }
  if (inlineSource.trim()) {
    sourceLabel.value = 'URL 参数'
    applyMarkdown(inlineSource)
    return
  }
  status.value = 'empty'
}

/** 从接口加载中（重试时按钮态用）。 */
const reloading = ref(false)

/**
 * 按 id 从线上接口取 md 源码（`?id=13`）。
 *
 * 与「重新取一次」共用：重试按钮走的就是这个方法，所以每次都会真的重新请求
 * ——接口侧的缓存已在 fetch 里用 `cache: 'no-store'` 关掉（原因见 document-api.ts）。
 */
async function loadDocumentById(id: string) {
  abortController?.abort()
  const controller = new AbortController()
  abortController = controller

  status.value = 'loading'
  reloading.value = Boolean(remoteDocId.value)
  errorMessage.value = ''
  closePasswordGate()
  try {
    const doc = await fetchMdDocument(id, controller.signal)
    if (controller.signal.aborted) return
    revealDocument(doc)
  } catch (error) {
    if (controller.signal.aborted) return
    remoteDocId.value = ''
    remoteUpdatedAt.value = ''
    remoteDocTitle.value = ''
    remotePasswordProtected.value = false
    status.value = 'error'
    errorMessage.value = error instanceof Error ? error.message : String(error)
  } finally {
    if (abortController === controller) abortController = null
    reloading.value = false
  }
}

/**
 * 决定「取回的文档」怎么呈现：带密码的先进闸门，其余直接渲染。
 *
 * 闸门存的是**整份文档对象**（而不是把源码先渲染好再遮住）：正文在解锁之前根本不会
 * 进 `bodyHtml`，DOM 里也就没有 `md_text` —— 否则「先渲染再盖遮罩」只是观感上的遮蔽，
 * 打开 DevTools 就能看到全文。
 *
 * ⚠️ 参数名一律用 `doc`，**绝不要叫 `document`**。
 *
 * `document` 是浏览器全局对象，而本函数与下面两个「放行」函数是分享链路里唯一要写
 * 窗口标题的地方（`document.title = …`）。一旦把入参命名成 `document`，函数体里的
 * `document` 全部指向入参 —— 那行赋值不再改窗口标题，而是**给接口返回的对象挂上一个
 * `title` 属性**。不报错、不抛异常，`vue-tsc` 也拦不住（对象本来就有 `title`）。
 *
 * 后果不是「窗口标题没改」这么轻，而是**接口返回的文档标题被就地污染**：
 *   ① 闸门态那句 `document.title = `${docTitle} · renderMd`` 把入参对象改成了
 *      `{ id, title: '抖音装修 · renderMd', markdown }`（实测确认）；
 *   ② 解锁时 `revealFetchedDocument` 读 `doc.title` → `remoteDocTitle` 拿到的是
 *      「标题 + · renderMd」，而不是接口给的「抖音装修」；
 *   ③ `applyMarkdown` 的 hero 择优 `explicitTitle || 线上 title || 正文 h1 || 兜底`
 *      照这个值渲染 → hero 与顶栏显示 `抖音装修 · renderMd`，
 *      窗口标题再叠一层变成 `抖音装修 · renderMd · renderMd`。
 * 所以看到的是「标题里的渲染器后缀」，根源是取到了被改坏的字段，不是排版问题。
 */
function revealDocument(doc: MdDocumentResult) {
  // 已解锁同一篇（同一个标签页内刷新 / 重复点「刷新」）：不再拦一次。
  const unlocked = doc.passwordProtected && unlockedDocumentId.value === String(doc.id)
  if (!doc.passwordProtected || unlocked) {
    clearPasswordGateAndReveal(doc)
    return
  }

  cancelPendingReveal()
  // 只把标题透给弹窗背后，正文一律不渲染。
  pendingDocument.value = doc
  pendingDocumentTitle.value = doc.title
  docTitle.value = doc.title
  headings.value = []
  bodyHtml.value = ''
  sourceMarkdown.value = ''
  remoteDocId.value = String(doc.id)
  remoteUpdatedAt.value = ''
  remoteDocTitle.value = ''
  remotePasswordProtected.value = false
  contentVisibility.value = 'restricted'
  sourceLabel.value = `文档 #${doc.id}`
  images.value = []
  headingElements = []
  activeHeadingId.value = ''
  progress.value = 0
  passwordInput.value = ''
  passwordError.value = ''
  gateStatus.value = 'idle'
  passwordGate.value = true
  status.value = 'ready'
  // 与正文路径保持一致：标题进窗口标题、滚动位置回到顶部（上一篇可能停在半中间）。
  document.title = docTitle.value ? `${docTitle.value} · renderMd` : 'renderMd'
  pageRef.value?.scrollTo({ top: 0 })

  // 每次重新请求都先自动聚焦：用户的第一动作一定是输密码。
  void nextTick(() => passwordInputRef.value?.focus())
}

/**
 * 放行并渲染（已通过校验 / 本来就无需密码 / 脏数据降级）。
 *
 * 请求返回「标记了密码但库里没有合法哈希」时也走这里，与「本来就无需密码」同一条路：
 * 那种数据拦不住任何人（连作者自己都算不出要输入什么），见 document-api.ts 的说明。
 */
function clearPasswordGateAndReveal(doc: MdDocumentResult) {
  cancelPendingReveal()
  if (doc.passwordProtected && doc.passwordHash) {
    unlockedDocumentId.value = String(doc.id)
  }
  pendingDocument.value = null
  pendingDocumentTitle.value = ''
  passwordInput.value = ''
  contentVisibility.value = 'public'
  passwordGate.value = false
  gateStatus.value = 'idle'
  passwordError.value = ''
  revealFetchedDocument(doc)
}

/** 关闭闸门并清掉待渲染内容（取消 / 换一篇 / 请求失败时用）。 */
function cancelPendingReveal() {
  pendingDocument.value = null
  pendingDocumentTitle.value = ''
  passwordInput.value = ''
  passwordError.value = ''
  gateStatus.value = 'idle'
  passwordGate.value = false
}

function closePasswordGate() {
  cancelPendingReveal()
  contentVisibility.value = 'public'
}

/**
 * 校验输入并解锁。
 *
 * 比对的是 `md5(输入 + 固定盐)`（见 ./password-hash.ts）与接口一并返回的哈希 ——
 * **本地算、本地比**，不产生任何请求：服务端没有「校验密码」的接口，而且它本来就把
 * 哈希一起给了。
 */
async function submitDocumentPassword() {
  const pending = pendingDocument.value
  if (!pending || gateStatus.value === 'checking') return

  const attempt = passwordInput.value
  if (!attempt) {
    passwordError.value = '请输入访问密码'
    passwordInputRef.value?.focus()
    return
  }

  gateStatus.value = 'checking'
  passwordError.value = ''
  try {
    const hash = await mdDocumentPasswordHash(attempt)
    /*
     * 每次 await 之后都要重新确认「还在给同一篇文档校验」：
     * 校验期间用户可能点了刷新 / 取消（pendingDocument 会被换成 null 或另一篇），
     * 此时用旧的 hash 结果去放行会把新文档的正文按旧文档的密码放出来。
     */
    if (pendingDocument.value !== pending) return
    if (hash === pending.passwordHash) {
      clearPasswordGateAndReveal(pending)
      return
    }
    gateStatus.value = 'denied'
    passwordError.value = '密码不正确，请重试'
    passwordInput.value = ''
    passwordInputRef.value?.focus()
  } finally {
    if (pendingDocument.value === pending) {
      if (gateStatus.value === 'checking') gateStatus.value = 'idle'
    }
  }
}

/**
 * 弹窗里「关闭」/ Esc：**收起弹窗但保留待解锁的文档**，落到正文位置的「锁定页」。
 *
 * 早先的实现是「关闭即清空、退回空态」，结果是：锁定页那段 UI 永远到不了（死代码），
 * 而读者一关弹窗就丢失了「我正在看哪一篇」这个上下文。现在两种状态各司其职 ——
 * 弹窗负责输入，锁定页负责「说明为什么看不到 + 给回输入口」。
 */
function dismissPasswordGate() {
  if (gateStatus.value === 'checking') return
  passwordGate.value = false
  passwordError.value = ''
  passwordInput.value = ''
  gateStatus.value = 'idle'
}

/** 锁定页上的「输入访问密码」：重新打开闸门（文档已在手，不必再请求一次）。 */
function reopenPasswordGate() {
  if (!pendingDocument.value) return
  passwordInput.value = ''
  passwordError.value = ''
  gateStatus.value = 'idle'
  passwordGate.value = true
  void nextTick(() => passwordInputRef.value?.focus())
}

/**
 * 把「已取回的文档」渲染出来 —— `?id=` 那条唯一的呈现入口。
 *
 * ⚠️ 顺序不能颠倒：applyMarkdown 里会复位 docId / updatedAt / 线上标题（避免本地内容继承
 * 上一篇接口文档的元信息），所以这三个值必须在它**之后**赋值。线上标题也要先落到 ref 上，
 * 而 `remotePasswordProtected` 只能在这里赋值 —— applyMarkdown 会把它清成 false。
 */
function revealFetchedDocument(doc: MdDocumentResult) {
  remoteDocTitle.value = doc.title
  applyMarkdown(doc.markdown)
  remoteDocId.value = String(doc.id)
  remoteUpdatedAt.value = doc.updateTime
  remotePasswordProtected.value = doc.passwordProtected
}

async function loadRemoteMarkdown(url: string) {
  status.value = 'loading'
  errorMessage.value = ''
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('只支持 http / https 链接')
    }
    const response = await fetch(url, { headers: { Accept: 'text/markdown,text/plain,*/*' } })
    if (!response.ok) throw new Error(`请求失败：HTTP ${response.status}`)
    const text = await response.text()
    if (!text.trim()) throw new Error('链接内容为空')
    sourceLabel.value = parsed.hostname
    applyMarkdown(text)
  } catch (error) {
    status.value = 'error'
    errorMessage.value = error instanceof Error ? error.message : String(error)
  }
}

function applyMarkdown(markdown: string) {
  sourceMarkdown.value = markdown
  // 能走到这里的内容一定是要渲染给读者看的（闸门路径不经过本方法）。
  contentVisibility.value = 'public'
  const html = renderRenderMdMarkdown(markdown)
  if (!html.trim()) {
    bodyHtml.value = ''
    headings.value = []
    remoteDocId.value = ''
    remoteUpdatedAt.value = ''
    remoteDocTitle.value = ''
    remotePasswordProtected.value = false
    status.value = 'empty'
    return
  }

  // ① 先复位上一轮的接口文档元信息：本地内容 / 另一篇远程文档不该继承上一篇的 id 与时间。
  //    （`?id=` 加载时调用方会在这之后重新赋上真实值，见 loadDocumentById。）
  remoteDocId.value = ''
  remoteUpdatedAt.value = ''
  remotePasswordProtected.value = false
  const apiTitle = remoteDocTitle.value
  remoteDocTitle.value = ''

  /*
   * 线上 title 按服务端上限收口（现为 255 字，见 shared/documents/md-document-title.ts）：
   * 这个值来自云端，虽然库列本身就是 `varchar(255)`、正常取不到更长的值，但落地页自己再收一道
   * 才能保证排版不被超长标题撑坏 —— 不依赖「服务端一定没被直接写库改过」这个外部前提。
   *
   * 收口要放在 splitLeadingTitle 之前：它决定正文首个 h1 抽不抽走，必须与 hero 上
   * 真正显示的那份标题逐字比较（否则「长标题被截断」时会被判成两张不同的标题）。
   */
  const cloudTitle = truncateMdDocumentTitle(apiTitle)

  const { title, h1Id, content } = splitLeadingTitle(html, explicitTitle, cloudTitle)
  bodyHtml.value = content
  // ② 正文首个 h1 被抽到 hero 后，把它的 id 一并挂过去：正文里若有 `[回到开头](#标题)`
  //    这类锚点仍能命中（目录本身不含这个 h1，故不影响首屏高亮判定）。
  heroAnchorId.value = h1Id
  /* ③ hero 标题择优：`?title=` > 线上 title > 正文首个 h1 > 兜底名。 */
  docTitle.value = explicitTitle || cloudTitle || title || fallbackTitle()
  headings.value = extractHeadings(content)
  activeHeadingId.value = headings.value[0]?.id ?? ''
  errorMessage.value = ''
  status.value = 'ready'

  void nextTick(() => {
    decorateArticle()
    document.title = docTitle.value ? `${docTitle.value} · renderMd` : 'renderMd'
    if (pendingHash) {
      const hash = pendingHash
      pendingHash = ''
      scrollToHeading(hash)
    }
  })
}

/**
 * 渲染后的一次性 DOM 加工。
 *
 * v-html 的内容不参与编译，因此「图片升级为 figure」「代码块复制按钮」
 * 「表格横向滚动容器」这三处需要真实 DOM 的地方在这里补；用 `data-*` 标记
 * 做幂等，重复进入（重试 / 重新渲染）不会叠加。
 */
function decorateArticle() {
  const root = articleRef.value
  if (!root) return

  upgradeLooseImages(root)

  root.querySelectorAll<HTMLPreElement>('pre.md-code').forEach((pre) => {
    if (pre.querySelector('[data-md-copy]')) return
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'md-copy'
    button.setAttribute('data-md-copy', '')
    button.textContent = '复制'
    pre.appendChild(button)
  })

  root.querySelectorAll<HTMLTableElement>('table').forEach((table) => {
    if (table.parentElement?.classList.contains('md-table-wrap')) return
    const wrapper = document.createElement('div')
    wrapper.className = 'md-table-wrap'
    table.parentNode?.insertBefore(wrapper, table)
    wrapper.appendChild(table)
  })

  images.value = Array.from(root.querySelectorAll<HTMLElement>('[data-md-image]'))
    .map((element) => ({
      src: element.getAttribute('data-md-image') ?? '',
      caption: element.getAttribute('title')
        ?? element.querySelector('figcaption')?.textContent?.trim()
        ?? '',
    }))
    .filter((item) => Boolean(item.src))

  headingElements = Array.from(root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))
  // hero 标题上有被抽走的那个 h1 的 id（`?id=` 类文档的正文首行标题）：它不在目录里，
  // 但正文里的锚点链接可能指向它，所以查找目标时要把它算进去。
  const heroAnchor = heroAnchorId.value ? document.getElementById(heroAnchorId.value) : null
  if (heroAnchor && !headingElements.includes(heroAnchor)) headingElements.unshift(heroAnchor)
}

/**
 * 把「独占一段的图片」升级成 `<figure>` + `<figcaption>`。
 *
 * 为什么不在 marked 的 image renderer 里直接输出 `<figure>`：图片在 markdown 里是
 * **行内**元素，marked 会把它包进 `<p>`，而 `<figure>` 是块级元素 —— 浏览器解析这段
 * HTML 时会把 `<p>` 提前闭合，正文里就多出成对的空 `<p></p>`（实测每个图片多两个）。
 * 在真实 DOM 上做这一步既没有解析分叉，也能稳妥区分「独占一段」与「行内小图标」：
 * 只有 `p` 里除空白外只有这一个 `img` 时才升级。
 */
function upgradeLooseImages(root: HTMLElement) {
  root.querySelectorAll<HTMLImageElement>('img[data-md-image]').forEach((img) => {
    if (img.closest('figure')) return
    const parent = img.parentElement
    if (!parent || parent.tagName !== 'P') return
    if ((parent.textContent ?? '').trim() || parent.querySelectorAll('img').length !== 1) return

    const caption = img.getAttribute('title') ?? img.getAttribute('alt') ?? ''
    const figure = document.createElement('figure')
    figure.className = 'md-figure'
    figure.setAttribute('data-md-image', img.getAttribute('data-md-image') ?? '')
    if (caption) figure.setAttribute('title', caption)

    const clone = img.cloneNode(true) as HTMLImageElement
    // data-md-image 提到 figure 上（灯箱从 figure 取），img 上留不留都不影响点击：
    // closest('[data-md-image]') 会先命中 figure。
    clone.removeAttribute('data-md-image')
    figure.appendChild(clone)
    if (caption) {
      const figcaption = document.createElement('figcaption')
      // figcaption.textContent = caption
      figcaption.textContent = ''
      figure.appendChild(figcaption)
    }
    parent.replaceWith(figure)
  })
}

/* ------------------------------------------------------------------ 阅读进度 / 目录 */

function onScroll() {
  const container = pageRef.value
  if (!container) return
  const max = container.scrollHeight - container.clientHeight
  progress.value = max > 0 ? Math.min(1, Math.max(0, container.scrollTop / max)) : 0
  updateActiveHeading()
}

/**
 * 「当前小节」判定用 getBoundingClientRect 而不是 offsetTop：
 * offsetTop 依赖 offsetParent，中间任何一层被加上 position 都会让结果整体偏移。
 */
function updateActiveHeading() {
  const container = pageRef.value
  if (!container || !headingElements.length) {
    activeHeadingId.value = ''
    return
  }
  const containerTop = container.getBoundingClientRect().top
  let current = headingElements[0]
  for (const element of headingElements) {
    const top = element.getBoundingClientRect().top - containerTop
    if (top - HEADING_OFFSET_PX <= 0) current = element
    else break
  }
  activeHeadingId.value = current.id || ''
}

function scrollToHeading(id: string) {
  const container = pageRef.value
  const target = document.getElementById(id)
  if (!container || !target) return
  const offset = target.getBoundingClientRect().top
    - container.getBoundingClientRect().top
    + container.scrollTop
    - HEADING_OFFSET_PX
  // 滚动容器不是根滚动容器（页面是 `position: fixed` 的自滚动 div），
  // 但历史遗留的 `#hash` 仍会落到根滚动容器上，这里顺手复位掉。
  if (document.documentElement.scrollTop || document.documentElement.scrollLeft) {
    window.scrollTo(0, 0)
  }
  container.scrollTo({ top: Math.max(0, offset), behavior: 'smooth' })
  // hash 同步进 URL：落地页里复制地址栏即可分享到具体小节（pathname 不变，不影响路由判定）。
  try {
    window.history.replaceState(null, '', `#${encodeURIComponent(id)}`)
  } catch {
    /* file:// 等场景下 replaceState 可能被拒，忽略即可 */
  }
  tocOpen.value = false
}

function scrollToTop() {
  pageRef.value?.scrollTo({ top: 0, behavior: 'smooth' })
}

/* ------------------------------------------------------------------ 正文交互（事件委托） */

function onArticleClick(event: MouseEvent) {
  const target = event.target
  if (target instanceof Element) {
    const copyButton = target.closest<HTMLElement>('[data-md-copy]')
    if (copyButton) {
      void copyCodeBlock(copyButton)
      return
    }

    const imageTarget = target.closest<HTMLElement>('[data-md-image]')
    if (imageTarget) {
      openLightbox(imageTarget.getAttribute('data-md-image') ?? '')
      return
    }

    const anchor = target.closest<HTMLAnchorElement>('a[href^="#"]')
    if (anchor) {
      const raw = (anchor.getAttribute('href') ?? '').slice(1)
      if (raw) {
        event.preventDefault()
        let id = raw
        try {
          id = decodeURIComponent(raw)
        } catch {
          /* 非法转义就用原文 */
        }
        scrollToHeading(id)
        return
      }
    }
  }
  // 其余链接走统一出口：http/https 交系统浏览器，其它协议保持默认行为。
  onLinkClick(event)

  // 转成静态站（纯浏览器、没有 Electron IPC）时的兜底：上面的出口拿不到 bridge
  // 会静默返回，链接点了没反应。这里只在确认没被拦截时接管 `target="_blank"` 外链。
  if (event.defaultPrevented || !(event.target instanceof Element)) return
  const external = event.target.closest<HTMLAnchorElement>('a[href]')
  if (!external || external.target !== '_blank') return
  const href = external.getAttribute('href') ?? ''
  if (!/^https?:\/\//i.test(href)) return
  event.preventDefault()
  window.open(href, '_blank', 'noopener,noreferrer')
}

/** 图片加载失败时降级为占位样式，避免出现破图图标。 */
function onArticleImageError(event: Event) {
  const target = event.target
  if (!(target instanceof HTMLImageElement)) return
  target.classList.add('md-image-broken')
  target.closest('.md-figure')?.classList.add('md-image-broken')
}

/* ------------------------------------------------------------------ 复制 */

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.setAttribute('readonly', '')
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(textarea)
      return ok
    } catch {
      return false
    }
  }
}

async function copyCodeBlock(button: HTMLElement) {
  const text = button.closest('pre')?.querySelector('code')?.textContent ?? ''
  if (!text.trim()) return
  const ok = await copyText(text)
  button.textContent = ok ? '已复制' : '复制失败'
  button.classList.toggle('is-copied', ok)
  if (copyResetTimer) window.clearTimeout(copyResetTimer)
  copyResetTimer = window.setTimeout(() => {
    button.textContent = '复制'
    button.classList.remove('is-copied')
  }, 1600)
}

async function copySourceMarkdown() {
  if (!sourceMarkdown.value) return
  const ok = await copyText(sourceMarkdown.value)
  copiedSource.value = ok
  if (copyResetTimer) window.clearTimeout(copyResetTimer)
  copyResetTimer = window.setTimeout(() => {
    copiedSource.value = false
  }, 1600)
}

/**
 * 复制「按 id 更新内容」后的分享链接。
 *
 * 落地页的定位是「把线上文档变成一页展示页」，真正要分享的是**这条链接**而不是
 * markdown 源码；线上内容改了，打开同一个链接就能看到新版（接口每次都重新取）。
 */
async function copyDocumentLink() {
  if (!remoteDocId.value) return
  const url = new URL(window.location.href)
  url.searchParams.set('id', remoteDocId.value)
  // 分享链接只保留 id：带上 markdown / source 之类的旧参数会让接收方看到别的内容。
  url.searchParams.delete('markdown')
  url.searchParams.delete('md')
  url.searchParams.delete('content')
  url.searchParams.delete('source')
  url.searchParams.delete('src')
  url.searchParams.delete('url')
  url.hash = ''
  const ok = await copyText(url.toString())
  copiedLink.value = ok
  if (copyResetTimer) window.clearTimeout(copyResetTimer)
  copyResetTimer = window.setTimeout(() => {
    copiedLink.value = false
  }, 1600)
}

/* ------------------------------------------------------------------ 图片灯箱 */

function openLightbox(src: string) {
  if (!src) return
  const index = images.value.findIndex((item) => item.src === src)
  lightboxIndex.value = index >= 0 ? index : 0
  resetLightboxView()
}

function closeLightbox() {
  lightboxIndex.value = null
  resetLightboxView()
}

function resetLightboxView() {
  zoom.value = 1
  rotation.value = 0
  panX.value = 0
  panY.value = 0
  panMoved = false
}

function zoomBy(delta: number) {
  zoom.value = Math.min(8, Math.max(0.4, Number((zoom.value + delta).toFixed(2))))
}

function rotateImage() {
  rotation.value = (rotation.value + 90) % 360
}

function stepImage(delta: number) {
  if (!images.value.length) return
  const total = images.value.length
  const current = lightboxIndex.value ?? 0
  lightboxIndex.value = (current + delta + total) % total
  resetLightboxView()
}

function toggleZoom() {
  zoom.value = zoom.value > 1.05 ? 1 : 2
  panX.value = 0
  panY.value = 0
}

function onStagePointerDown(event: PointerEvent) {
  if (event.button !== 0) return
  panning.value = true
  panMoved = false
  pressOrigin = { x: event.clientX, y: event.clientY, panX: panX.value, panY: panY.value }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}

function onStagePointerMove(event: PointerEvent) {
  if (!panning.value) return
  const dx = event.clientX - pressOrigin.x
  const dy = event.clientY - pressOrigin.y
  if (!panMoved && Math.abs(dx) + Math.abs(dy) > 3) panMoved = true
  panX.value = pressOrigin.panX + dx
  panY.value = pressOrigin.panY + dy
}

function onStagePointerUp(event: PointerEvent) {
  panning.value = false
  try {
    ;(event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId)
  } catch {
    /* 指针已释放时忽略 */
  }
}

function onStageClick(event: MouseEvent) {
  // 拖动结束的那一下 click 不该当成「点空白关闭」。
  if (panMoved) {
    panMoved = false
    return
  }
  if (event.target instanceof HTMLImageElement) return
  closeLightbox()
}

function onStageWheel(event: WheelEvent) {
  event.preventDefault()
  zoomBy(event.deltaY > 0 ? -0.15 : 0.15)
}

function openCurrentImageExternally() {
  const src = currentImage.value?.src
  if (!src || !/^https?:\/\//i.test(src)) return
  window.open(src, '_blank', 'noopener,noreferrer')
}

/* ------------------------------------------------------------------ 空态：本地渲染 / 按 id 打开 */

/**
 * 空态里「按文档 id 打开」：不清空输入框，只把 id 同步进 URL 再取内容。
 * 同步 URL 是为了让用户能直接复制浏览器地址分享（pathname 不变，路由判定不受影响）。
 */
function openDocumentById() {
  const id = draftDocumentId.value.trim()
  if (!id) return
  documentId.value = id
  try {
    const url = new URL(window.location.href)
    url.searchParams.set('id', id)
    url.searchParams.delete('markdown')
    url.searchParams.delete('md')
    url.searchParams.delete('content')
    url.searchParams.delete('source')
    url.searchParams.delete('src')
    url.searchParams.delete('url')
    url.hash = ''
    window.history.replaceState(null, '', url.toString())
  } catch {
    /* file:// 等场景下 replaceState 可能被拒，忽略即可 */
  }
  void loadDocumentById(id)
}

/**
 * 切到本地内容时把 `?id=` 摘掉。
 *
 * 本地粘贴 / 选文件后，地址栏若还挂着 `?id=13`，刷新会跳回线上那篇；
 * 顶部也会多出一个指向它的「重新取一次」按钮，与当前看到的内容对不上。
 */
function clearDocumentIdQuery() {
  documentId.value = ''
  try {
    const url = new URL(window.location.href)
    url.searchParams.delete('id')
    url.hash = ''
    window.history.replaceState(null, '', url.toString())
  } catch {
    /* file:// 等场景下 replaceState 可能被拒，忽略即可 */
  }
}

function renderDraft() {
  const value = draftMarkdown.value
  if (!value.trim()) return
  clearDocumentIdQuery()
  sourceLabel.value = '本地粘贴'
  applyMarkdown(value)
}

function resetToEmpty() {
  abortController?.abort()
  abortController = null
  closePasswordGate()
  sourceMarkdown.value = ''
  bodyHtml.value = ''
  headings.value = []
  headingElements = []
  images.value = []
  docTitle.value = ''
  heroAnchorId.value = ''
  remoteDocId.value = ''
  remoteUpdatedAt.value = ''
  remoteDocTitle.value = ''
  remotePasswordProtected.value = false
  unlockedDocumentId.value = ''
  draftDocumentId.value = ''
  sourceLabel.value = ''
  activeHeadingId.value = ''
  progress.value = 0
  pageRef.value?.scrollTo({ top: 0 })
  status.value = 'empty'
  document.title = previousDocumentTitle || '8-forge-ai'
  // 清掉 URL 上的数据源参数：否则「换一篇」之后地址栏仍写着 ?id=13，
  // 刷新会又跳回那篇文档，且顶部「重新取一次」会莫名其妙地指向它。
  documentId.value = ''
  try {
    const url = new URL(window.location.href)
    ;['id', 'markdown', 'md', 'content', 'source', 'src', 'url'].forEach((key) => url.searchParams.delete(key))
    url.hash = ''
    window.history.replaceState(null, '', url.toString())
  } catch {
    /* file:// 等场景下 replaceState 可能被拒，忽略即可 */
  }
}

async function readMarkdownFile(file: File) {
  try {
    const text = await file.text()
    if (!text.trim()) {
      errorMessage.value = '文件内容为空'
      status.value = 'error'
      return
    }
    clearDocumentIdQuery()
    sourceLabel.value = file.name
    applyMarkdown(text)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error)
    status.value = 'error'
  }
}

function onPickFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  // 先清空 value：否则连续选择同一个文件不会再次触发 change。
  input.value = ''
  if (file) void readMarkdownFile(file)
}

function onDropFile(event: DragEvent) {
  const file = event.dataTransfer?.files?.[0]
  if (file) void readMarkdownFile(file)
}

/* ------------------------------------------------------------------ 生命周期 */

function onWindowKeydown(event: KeyboardEvent) {
  // 闸门优先：它盖住整个页面，此时 Esc 不该去关目录抽屉。
  if (passwordGate.value) {
    if (event.key === 'Escape') dismissPasswordGate()
    return
  }
  if (lightboxIndex.value !== null) {
    switch (event.key) {
      case 'Escape':
        closeLightbox()
        break
      case 'ArrowLeft':
        stepImage(-1)
        break
      case 'ArrowRight':
        stepImage(1)
        break
      case '+':
      case '=':
        zoomBy(0.25)
        break
      case '-':
      case '_':
        zoomBy(-0.25)
        break
      case '0':
        resetLightboxView()
        break
      default:
        return
    }
    event.preventDefault()
    return
  }
  if (event.key === 'Escape' && tocOpen.value) tocOpen.value = false
}

onMounted(() => {
  // 带 hash 的深链：等渲染完成后再定位（bodyHtml 此时还没出来）。
  pendingHash = window.location.hash ? decodeURIComponent(window.location.hash.slice(1)) : ''
  window.addEventListener('keydown', onWindowKeydown)
  void loadPage()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKeydown)
  if (copyResetTimer) window.clearTimeout(copyResetTimer)
  abortController?.abort()
  abortController = null
  headingElements = []
  document.title = previousDocumentTitle || '8-forge-ai'
})
</script>

<template>
  <div
    ref="pageRef"
    class="render-md-page"
    :class="{ 'is-locked': lightboxIndex !== null }"
    @scroll.passive="onScroll"
  >
    <header class="md-topbar">
      <div class="md-topbar-inner">
        <div class="md-brand">
          <img :src="brandLogoUrl" alt="" aria-hidden="true" />
          <span>{{ docTitle || 'renderMd' }}</span>
        </div>

        <div class="md-topbar-actions">
          <button
            v-if="headings.length"
            type="button"
            class="md-btn md-btn-toc"
            @click="tocOpen = true"
          >
            目录
          </button>
          <button
            v-if="status === 'ready' && remoteDocId"
            type="button"
            class="md-btn"
            @click="copyDocumentLink"
          >
            {{ copiedLink ? '已复制链接' : '复制链接' }}
          </button>
          <button
            v-if="status === 'ready' && contentVisibility === 'public'"
            type="button"
            class="md-btn"
            @click="copySourceMarkdown"
          >
            {{ copiedSource ? '已复制源码' : '复制源码' }}
          </button>
          <button
            v-if="status === 'ready' && documentId"
            type="button"
            class="md-btn"
            title="重新从线上接口取一次内容"
            @click="loadDocumentById(documentId)"
          >
            {{ reloading ? '加载中…' : '刷新' }}
          </button>
          <!-- <button
            v-if="status === 'ready' && documentId"
            type="button"
            class="md-btn"
            title="重新从线上接口取一次内容"
            @click="loadDocumentById(documentId)"
          >
            {{ reloading ? '取回中…' : '重新取一次' }}
          </button>
          <button
            v-if="status === 'ready'"
            type="button"
            class="md-btn"
            @click="resetToEmpty"
          >
            换一篇
          </button> -->
        </div>
      </div>
      <div class="md-progress-track" aria-hidden="true">
        <div class="md-progress-bar" :style="{ width: progressPercent }" />
      </div>
    </header>

    <div class="md-shell">
      <main class="md-main">
        <!-- 加载中：与正文节奏对齐的骨架屏，避免布局跳动 -->
        <div v-if="status === 'loading'" class="md-skeleton" aria-busy="true">
          <div class="md-skeleton-title" />
          <div class="md-skeleton-meta" />
          <div v-for="index in 6" :key="index" class="md-skeleton-line" />
        </div>

        <section v-else-if="status === 'error'" class="md-state">
          <p class="md-state-kicker">渲染失败</p>
          <h1>{{ documentId ? '这份文档没能取到' : '这份 Markdown 没能取到' }}</h1>
          <p class="md-state-desc">{{ errorMessage || '请检查链接是否可访问后重试。' }}</p>
          <p v-if="documentId" class="md-state-desc md-state-api">
            接口：<code>{{ `${MD_DOCUMENT_API}?id=${documentId}&test=1` }}</code>
          </p>
          <div class="md-state-actions">
            <button type="button" class="md-btn md-btn-primary" @click="loadPage">重试</button>
            <button type="button" class="md-btn" @click="resetToEmpty">改用本地内容</button>
          </div>
        </section>

        <!-- 空态：页面自身即演示，按 id 取线上文档 / 粘贴 / 拖入 / 选文件都能渲染 -->
        <section v-else-if="status === 'empty'" class="md-state md-state-empty">
          <p class="md-state-kicker">renderMd</p>
          <h1>把 Markdown 源码变成一页展示页</h1>
          <p class="md-state-desc">
            在地址后拼接参数即可渲染：<code>?id=13</code> 直接读取线上文档，
            <code>?markdown=源码</code> 或 <code>?source=https://…/a.md</code> 也可以。
          </p>

          <form class="md-id-form" @submit.prevent="openDocumentById()">
            <label class="md-id-label" for="md-doc-id">按文档 id 打开</label>
            <div class="md-id-row">
              <input
                id="md-doc-id"
                v-model="draftDocumentId"
                class="md-id-input"
                type="text"
                inputmode="numeric"
                autocomplete="off"
                spellcheck="false"
                placeholder="例如 13"
              >
              <button type="submit" class="md-btn md-btn-primary" :disabled="!draftDocumentId.trim()">
                打开文档
              </button>
            </div>
            <p class="md-dropzone-hint">内容由接口实时返回，线上更新后刷新即可看到最新版本</p>
          </form>

          <div class="md-dropzone" @dragover.prevent @drop.prevent="onDropFile">
            <textarea
              v-model="draftMarkdown"
              class="md-textarea"
              spellcheck="false"
              placeholder="# 标题&#10;&#10;在这里粘贴 Markdown 源码…&#10;&#10;![图片](https://…/a.png) 支持点击放大"
            />
            <div class="md-dropzone-actions">
              <button
                type="button"
                class="md-btn md-btn-primary"
                :disabled="!draftMarkdown.trim()"
                @click="renderDraft"
              >
                渲染
              </button>
              <button type="button" class="md-btn" @click="fileInputRef?.click()">
                选择 .md 文件
              </button>
              <span class="md-dropzone-hint">或把 .md 文件拖到这里</span>
            </div>
          </div>
          <input
            ref="fileInputRef"
            class="md-file-input"
            type="file"
            accept=".md,.markdown,.mdx,.txt,text/markdown"
            @change="onPickFile"
          >
        </section>

        <template v-else>
          <section class="md-hero">
            <p class="md-hero-kicker">Markdown 文档</p>
            <h1 v-if="contentVisibility === 'public'" :id="heroAnchorId || undefined">{{ docTitle }}</h1>
            <!--
              受限内容：标题是唯一的预告（正文一概不渲染），给一张「私人文档」的样子，
              让人知道这不是加载失败、而是需要身份。
            -->
            <h1 v-else>
              {{ pendingDocumentTitle || docTitle || '受访问密码保护的文档' }}
              <span class="md-lock-chip" aria-hidden="true">🔒</span>
            </h1>
            <div class="md-meta">
              <span v-if="sourceLabel">{{ sourceLabel }}</span>
              <span v-if="updatedAtLabel">更新于 {{ updatedAtLabel }}</span>
              <span v-if="contentVisibility === 'public'">{{ charCount }} 字</span>
              <span v-if="contentVisibility === 'public'">约 {{ readingMinutes }} 分钟</span>
              <span v-if="contentVisibility === 'public' && headings.length">{{ headings.length }} 个小节</span>
              <span v-if="contentVisibility === 'public' && images.length">{{ images.length }} 张图（可点击放大）</span>
              <span v-if="remotePasswordProtected" class="md-meta-flag">访问密码已解锁</span>
            </div>

            <!--
              密码说明。只出现在「真的校验通过」之后：解锁前说这句话等于告诉读者
              「这里有密码」但不给输入口；而没设密码的文档更不该挂着一句废话。
              也不谎称「服务端会拦」—— 服务端不校验，拦截是落地页自己做的（见 document-api.ts）。
            -->
            <p v-if="remotePasswordProtected" class="md-access-note">
              这篇文档设置了访问密码，已在本地校验通过后解锁。请只在可信范围内分享这条链接。
            </p>
          </section>

          <!-- 受限内容：正文位置放一把锁，而不是「什么都没有」 -->
          <section v-if="contentVisibility === 'restricted'" class="md-locked" aria-live="polite">
            <p class="md-locked-icon" aria-hidden="true">🔒</p>
            <h2 class="md-locked-title">这篇文档需要访问密码</h2>
            <p class="md-locked-desc">
              正文已从链接上锁，输入正确密码后才会渲染。如果你有密码，点下面的按钮重新打开输入框。
            </p>
            <button type="button" class="md-btn md-btn-primary" @click="reopenPasswordGate">
              输入访问密码
            </button>
          </section>

          <article
            v-else
            ref="articleRef"
            class="md-article"
            @mousedown="onLinkPointerDown"
            @click="onArticleClick"
            @error.capture="onArticleImageError"
            v-html="bodyHtml"
          />

          <footer class="md-footer">
            <span>由 8-forge-ai renderMd 渲染</span>
            <button type="button" class="md-btn" @click="scrollToTop">回到顶部</button>
          </footer>
        </template>
      </main>

      <aside v-if="status === 'ready' && contentVisibility === 'public' && headings.length" class="md-toc-rail">
        <p class="md-toc-title">目录</p>
        <nav class="md-toc-list">
          <a
            v-for="heading in headings"
            :key="heading.id"
            class="md-toc-item"
            :class="{ 'is-active': heading.id === activeHeadingId }"
            :style="{ paddingLeft: `${(Math.min(heading.level, 4) - 1) * 0.7 + 0.7}rem` }"
            :href="`#${heading.id}`"
            @click.prevent="scrollToHeading(heading.id)"
          >{{ heading.text }}</a>
        </nav>
      </aside>
    </div>

    <Transition name="md-fab">
      <button
        v-if="status === 'ready' && progress > 0.06"
        type="button"
        class="md-fab"
        aria-label="回到顶部"
        @click="scrollToTop"
      >
        ↑
      </button>
    </Transition>

    <!-- 窄屏目录抽屉：复用同一份 headings，不重复计算 -->
    <Teleport to="body">
      <Transition name="md-fade">
        <div v-if="tocOpen" class="md-drawer-mask" @click.self="tocOpen = false">
          <aside class="md-drawer">
            <div class="md-drawer-head">
              <p class="md-toc-title">目录</p>
              <button type="button" class="md-btn" @click="tocOpen = false">关闭</button>
            </div>
            <nav class="md-toc-list">
              <a
                v-for="heading in headings"
                :key="heading.id"
                class="md-toc-item"
                :class="{ 'is-active': heading.id === activeHeadingId }"
                :style="{ paddingLeft: `${(Math.min(heading.level, 4) - 1) * 0.7 + 0.7}rem` }"
                :href="`#${heading.id}`"
                @click.prevent="scrollToHeading(heading.id)"
              >{{ heading.text }}</a>
            </nav>
          </aside>
        </div>
      </Transition>
    </Teleport>

    <!-- 访问密码闸门：整页遮罩，正文在通过校验前不会被渲染 -->
    <Teleport to="body">
      <Transition name="md-fade">
        <div
          v-if="passwordGate"
          class="md-gate-mask"
          role="dialog"
          aria-modal="true"
          aria-labelledby="md-gate-title"
        >
          <div class="md-gate-card">
            <p class="md-gate-kicker">受保护的文档</p>
            <h2 id="md-gate-title" class="md-gate-title">
              {{ pendingDocumentTitle || '这篇文档需要访问密码' }}
            </h2>
            <p class="md-gate-desc">输入作者设置的访问密码后，才会渲染正文。</p>

            <form class="md-gate-form" @submit.prevent="submitDocumentPassword()">
              <label class="md-gate-label" for="md-gate-input">访问密码</label>
              <div class="md-gate-row">
                <input
                  id="md-gate-input"
                  ref="passwordInputRef"
                  v-model="passwordInput"
                  class="md-gate-input"
                  type="password"
                  autocomplete="current-password"
                  spellcheck="false"
                  placeholder="请输入访问密码"
                  :disabled="gateStatus === 'checking'"
                >
                <button
                  type="submit"
                  class="md-btn md-btn-primary"
                  :disabled="gateStatus === 'checking' || !passwordInput"
                >
                  {{ gateStatus === 'checking' ? '校验中…' : '解锁' }}
                </button>
              </div>
            </form>

            <p v-if="passwordError" class="md-gate-error" role="alert">{{ passwordError }}</p>
            <p v-else class="md-gate-hint">
              忘记密码请联系文档作者；密码只在本机比对，不会发送到服务器。
            </p>

            <div class="md-gate-actions">
              <button type="button" class="md-btn" @click="dismissPasswordGate">关闭</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- 图片灯箱：点击正文图片放大，支持缩放 / 旋转 / 平移 / 上下张 -->
    <Teleport to="body">
      <Transition name="md-fade">
        <div
          v-if="currentImage"
          class="md-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
        >
          <div class="md-lightbox-head">
            <p class="md-lightbox-caption">{{ currentImage.caption || '图片预览' }}</p>
            <button type="button" class="md-btn md-lightbox-close" @click="closeLightbox">
              关闭
            </button>
          </div>

          <div
            class="md-lightbox-stage"
            :class="{ 'is-panning': panning }"
            @pointerdown="onStagePointerDown"
            @pointermove="onStagePointerMove"
            @pointerup="onStagePointerUp"
            @pointercancel="onStagePointerUp"
            @click="onStageClick"
            @wheel="onStageWheel"
            @dblclick="toggleZoom"
          >
            <img
              class="md-lightbox-image"
              :src="currentImage.src"
              :alt="currentImage.caption"
              :style="{ transform: lightboxTransform }"
              draggable="false"
            >
          </div>

          <div class="md-lightbox-bar">
            <div class="md-lightbox-group">
              <button type="button" class="md-btn" aria-label="缩小" @click="zoomBy(-0.25)">－</button>
              <span class="md-lightbox-zoom">{{ zoomLabel }}</span>
              <button type="button" class="md-btn" aria-label="放大" @click="zoomBy(0.25)">＋</button>
              <button type="button" class="md-btn" @click="resetLightboxView">重置</button>
              <button type="button" class="md-btn" @click="rotateImage">旋转</button>
            </div>
            <div v-if="images.length > 1" class="md-lightbox-group">
              <button type="button" class="md-btn" @click="stepImage(-1)">上一张</button>
              <span class="md-lightbox-counter">
                {{ (lightboxIndex ?? 0) + 1 }} / {{ images.length }}
              </span>
              <button type="button" class="md-btn" @click="stepImage(1)">下一张</button>
            </div>
            <div class="md-lightbox-group">
              <button
                v-if="/^https?:\/\//i.test(currentImage.src)"
                type="button"
                class="md-btn"
                @click="openCurrentImageExternally"
              >
                浏览器打开原图
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
/* ------------------------------------------------------------------ 页面骨架 */

.render-md-page {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100vh;
  overflow-x: hidden;
  overflow-y: auto;
  scroll-behavior: smooth;
  /* 灯箱打开时锁定背景滚动；scrollbar-gutter 保证锁定时不横跳。 */
  scrollbar-gutter: stable;
  color: var(--text);
  font-family: var(--font-ui);
  background:
    radial-gradient(circle at 10% 6%, rgba(255, 255, 255, 0.92), transparent 26rem),
    radial-gradient(circle at 88% 2%, rgba(184, 149, 106, 0.16), transparent 24rem),
    radial-gradient(circle at 50% 104%, rgba(210, 190, 165, 0.2), transparent 30rem),
    var(--bg-base);
}

.render-md-page.is-locked {
  overflow: hidden;
}

.md-shell {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2rem;
  width: min(1180px, calc(100% - 2rem));
  margin: 0 auto;
  padding: 2.4rem 0 4rem;
}

@media (min-width: 1180px) {
  .md-shell {
    grid-template-columns: minmax(0, 1fr) 236px;
    align-items: start;
  }
}

.md-main {
  min-width: 0;
}

/* ------------------------------------------------------------------ 顶栏 */

.md-topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  backdrop-filter: blur(14px) saturate(140%);
  background: rgba(250, 249, 246, 0.82);
  border-bottom: 1px solid var(--border);
}

.md-topbar-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  width: min(1180px, calc(100% - 2rem));
  height: 3.5rem;
  margin: 0 auto;
}

.md-brand {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  min-width: 0;
  color: var(--text-heading);
  font-weight: 800;
  letter-spacing: 0.01em;
}

.md-brand img {
  width: 1.6rem;
  height: 1.6rem;
  border-radius: 0.5rem;
  box-shadow: var(--shadow-raised-sm);
}

.md-brand span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.md-topbar-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 0.45rem;
}

.md-progress-track {
  height: 2px;
  background: rgba(184, 149, 106, 0.14);
}

.md-progress-bar {
  height: 100%;
  width: 0;
  border-radius: 0 99px 99px 0;
  background: linear-gradient(90deg, var(--primary) 0%, #8f6746 100%);
  transition: width 0.12s linear;
}

/* ------------------------------------------------------------------ 按钮
 * 全局 `button` 规则带凹凸阴影（工作台风格），落地页改用扁平胶囊；
 * 选择器写成 `:hover:not(:disabled)` 是为了压过 style.css 里的
 * `button:hover:not(:disabled)`（同权重下后加载者胜，这里靠权重赢）。
 */

.md-btn {
  padding: 0.4rem 0.8rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 252, 247, 0.72);
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 700;
  white-space: nowrap;
}

.md-btn:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.42);
  background: rgba(255, 255, 255, 0.92);
  box-shadow: 0 6px 16px rgba(82, 68, 52, 0.12);
  color: var(--primary-hover);
  transform: translateY(-1px);
}

.md-btn:active:not(:disabled) {
  box-shadow: none;
  transform: translateY(0) scale(0.97);
}

.md-btn:disabled {
  opacity: 0.5;
  box-shadow: none;
  cursor: not-allowed;
}

.md-btn-primary {
  border-color: rgba(154, 125, 88, 0.24);
  background: linear-gradient(135deg, var(--primary) 0%, #8f6746 100%);
  color: #fffaf2;
  box-shadow: 0 14px 30px rgba(143, 103, 70, 0.22);
}

.md-btn-primary:hover:not(:disabled) {
  color: #000000;
  box-shadow: 0 16px 34px rgba(143, 103, 70, 0.3);
}

/* 窄屏下顶栏只保留「目录」，其余动作收进 hero/footer 已有入口 */
@media (max-width: 640px) {
  .md-btn-toc {
    display: inline-flex;
  }
}

@media (min-width: 1180px) {
  .md-btn-toc {
    display: none;
  }
}

/* ------------------------------------------------------------------ hero */

.md-hero {
  padding: 2.2rem 0 1.6rem;
  border-bottom: 1px solid var(--border);
}

.md-hero-kicker,
.md-state-kicker {
  margin: 0 0 0.7rem;
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 800;
  letter-spacing: 0.16em;
  text-transform: uppercase;
}

.md-hero h1 {
  margin: 0;
  color: #211a14;
  font-family: var(--font-display);
  font-size: clamp(30px, 3.6vw, 48px);
  font-weight: 750;
  line-height: 1.16;
  letter-spacing: -0.02em;
  text-wrap: balance;
}

.md-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 1.15rem;
}

.md-meta span {
  padding: 0.34rem 0.68rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.6);
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

/* 密码标记：与其它元信息同一排，但用琥珀色拎出来，避免被当成普通统计数字 */
.md-meta-flag {
  border-color: rgba(199, 130, 60, 0.42) !important;
  background: rgba(199, 130, 60, 0.12) !important;
  color: #8a5a2f !important;
}

.md-access-note {
  margin: 0.85rem 0 0;
  padding: 0.6rem 0.85rem;
  border: 1px solid rgba(199, 130, 60, 0.32);
  border-left-width: 3px;
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  background: rgba(199, 130, 60, 0.08);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.7;
}

/* ------------------------------------------------------------------ 正文排版 */

.md-article {
  padding: 0.6rem 0 2rem;
  color: var(--text-reading);
  font-family: var(--font-reading);
  font-size: 16px;
  font-weight: 500;
  line-height: 1.85;
  letter-spacing: 0.006em;
  word-wrap: break-word;
}

/* 标题：正文标题比 hero 小一档，保持层次但不抢主角 */
.md-article :deep(h1),
.md-article :deep(h2),
.md-article :deep(h3),
.md-article :deep(h4),
.md-article :deep(h5),
.md-article :deep(h6) {
  margin: 2.6rem 0 1rem;
  color: var(--text-heading);
  font-family: var(--font-display);
  font-weight: 750;
  line-height: 1.3;
  letter-spacing: -0.012em;
  scroll-margin-top: 5.5rem;
}

.md-article :deep(h1) {
  font-size: 30px;
}

/*
 * 正文以 h1 开头（且这枚 h1 没有被抽到 hero 上）时，去掉它上面那 2.6rem 的小节间距：
 * 它紧跟在 hero 的分隔线之后，是全篇的第一块内容，再顶一段空白只会显得断开。
 * 只针对「首个子元素就是 h1」这一种情况，其余标题间距不变。
 */
.md-article > :deep(h1:first-child) {
  margin-top: 0.4rem;
}

.md-article :deep(h2) {
  font-size: 25px;
  padding-bottom: 0.5rem;
  border-bottom: 1px solid var(--border);
}

.md-article :deep(h3) {
  font-size: 20px;
}

.md-article :deep(h4) {
  font-size: 17.5px;
}

.md-article :deep(h5),
.md-article :deep(h6) {
  font-size: 16px;
  letter-spacing: 0.02em;
}

.md-article :deep(p) {
  margin: 1.05rem 0;
}

.md-article :deep(a) {
  color: var(--text-link);
  text-decoration: none;
  border-bottom: 1px solid rgba(143, 107, 66, 0.32);
  transition: color var(--transition-fast), border-color var(--transition-fast);
}

.md-article :deep(a:hover) {
  color: var(--text-link-hover);
  border-bottom-color: var(--text-link-hover);
}

.md-article :deep(strong) {
  font-weight: 750;
  color: var(--text-heading);
}

.md-article :deep(em) {
  font-style: italic;
}

.md-article :deep(del) {
  color: var(--text-faint);
}

.md-article :deep(mark) {
  padding: 0.1em 0.3em;
  border-radius: 5px;
  background: rgba(240, 173, 78, 0.32);
  color: var(--text-heading);
}

.md-article :deep(kbd) {
  padding: 0.15em 0.45em;
  border: 1px solid var(--border-strong);
  border-bottom-width: 2px;
  border-radius: 6px;
  background: var(--surface-raised);
  font-family: var(--font-mono);
  font-size: 0.82em;
}

.md-article :deep(hr) {
  height: 1px;
  margin: 2.6rem 0;
  border: 0;
  background: linear-gradient(90deg, transparent, var(--border-strong), transparent);
}

.md-article :deep(ul),
.md-article :deep(ol) {
  margin: 1.05rem 0;
  padding-left: 1.35rem;
}

.md-article :deep(li) {
  margin: 0.45rem 0;
}

.md-article :deep(li::marker) {
  color: var(--primary);
}

/* GFM 任务列表：去掉圆点，复选框跟随主题色 */
.md-article :deep(li:has(> input[type='checkbox'])) {
  list-style: none;
  margin-left: -1.2rem;
}

.md-article :deep(input[type='checkbox']) {
  width: 0.95em;
  height: 0.95em;
  margin-right: 0.45em;
  accent-color: var(--primary);
  vertical-align: -0.08em;
}

.md-article :deep(blockquote) {
  margin: 1.5rem 0;
  padding: 0.85rem 1.15rem;
  border-left: 3px solid var(--primary);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  background: rgba(184, 149, 106, 0.08);
  color: var(--text-secondary);
}

.md-article :deep(blockquote > :first-child) {
  margin-top: 0;
}

.md-article :deep(blockquote > :last-child) {
  margin-bottom: 0;
}

.md-article :deep(details) {
  margin: 1.3rem 0;
  padding: 0.85rem 1.1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.6);
}

.md-article :deep(summary) {
  cursor: pointer;
  color: var(--text-heading);
  font-weight: 700;
}

/* 表格：外层包一层横向滚动容器（decorateArticle 注入） */
.md-article :deep(.md-table-wrap) {
  margin: 1.6rem 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.6);
  overflow-x: auto;
}

.md-article :deep(table) {
  width: 100%;
  min-width: 460px;
  border-collapse: collapse;
  font-family: var(--font-ui);
  font-size: var(--text-base);
}

.md-article :deep(th),
.md-article :deep(td) {
  padding: 0.62rem 0.9rem;
  border-bottom: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
}

.md-article :deep(thead th) {
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-heading);
  font-weight: 800;
  white-space: nowrap;
}

.md-article :deep(tbody tr:last-child td) {
  border-bottom: 0;
}

.md-article :deep(tbody tr:hover td) {
  background: rgba(184, 149, 106, 0.06);
}

.md-article :deep(td > p),
.md-article :deep(th > p) {
  margin: 0;
}

/* 行内代码 */
.md-article :deep(code) {
  padding: 0.16em 0.42em;
  border-radius: 6px;
  background: var(--code-bg);
  color: var(--code-text);
  font-family: var(--font-mono);
  font-size: 0.85em;
  font-weight: 600;
}

/* 代码块：深色卡片 + 顶部语言标签 + 右上角复制按钮 */
.md-article :deep(pre.md-code) {
  position: relative;
  margin: 1.6rem 0;
  padding: 0 0 1rem;
  border: 1px solid var(--code-panel-border);
  border-radius: var(--radius-md);
  background: var(--code-panel-bg);
  color: var(--code-panel-text);
  overflow: hidden;
}

.md-article :deep(pre.md-code[data-language])::before {
  content: attr(data-language);
  display: block;
  margin-bottom: 0.85rem;
  padding: 0.5rem 1rem;
  border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  color: rgba(230, 223, 212, 0.62);
  font-family: var(--font-ui);
  font-size: var(--text-2xs);
  font-weight: 800;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.md-article :deep(pre.md-code code) {
  display: block;
  padding: 0 1rem;
  background: none;
  color: inherit;
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.75;
  white-space: pre;
  overflow-x: auto;
}

.md-article :deep(pre.md-code code::before) {
  /* 无语言标签时也要有上边距，避免代码贴住卡片顶 */
  content: none;
}

.md-article :deep(pre.md-code:not([data-language])) {
  padding-top: 1rem;
}

.md-article :deep(pre.md-code:not([data-language]) code) {
  padding: 0 1rem;
}

.md-article :deep(.md-copy) {
  position: absolute;
  top: 0.42rem;
  right: 0.55rem;
  padding: 0.22rem 0.6rem;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  box-shadow: none;
  color: rgba(230, 223, 212, 0.82);
  font-size: var(--text-2xs);
  font-weight: 700;
}

.md-article :deep(.md-copy:hover:not(:disabled)) {
  border-color: rgba(255, 255, 255, 0.34);
  background: rgba(255, 255, 255, 0.16);
  box-shadow: none;
  color: #fff;
}

.md-article :deep(.md-copy.is-copied) {
  border-color: rgba(129, 199, 132, 0.5);
  color: #a5d6a7;
}

/* 行内引用代码在深色卡片里要单独反色（上面的 `code` 规则是浅色的） */
.md-article :deep(pre code code) {
  padding: 0;
  background: none;
  color: inherit;
}

/* 图片：可点击放大 */
.md-article :deep(.md-figure),
.md-article :deep(figure) {
  margin: 1.8rem 0;
  /*
   * ⚠️ 这里刻意**不**写 `text-align: center`。
   *
   * 图片是行内元素，盒子的水平位置由容器的 `text-align` 决定 —— 这一层居中之后，
   * 下面是三条 `img[data-align='…']` 规则全都命中不了实际位置设置（`margin: auto`
   * 只在块级盒子上生效，行内盒子上的 auto 会被算成 0），于是「左 / 中 / 右」在这条
   * 链路上**全都显示为居中**。原先只有「中、右」看着对，是因为它们本来就该居中；
   * 「左」没有判据、又落在被这一行占住的默认分支上，就露了馅。
   *
   * 图注的居中改由 `figcaption` 自己承担（见下一条）：它是块级、宽度占满整栏，
   * 不需要父级的 `text-align` 就居中得一样准。
   */
}

.md-article :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: var(--radius-md);
  box-shadow: 0 14px 36px rgba(82, 68, 52, 0.16);
  cursor: zoom-in;
  transition: transform 0.25s var(--ease-out), box-shadow 0.25s var(--ease-out);
}

.md-article :deep(.md-figure:hover img) {
  transform: translateY(-2px);
  box-shadow: 0 20px 44px rgba(82, 68, 52, 0.22);
}

/*
 * 图片水平位置：来自正文的 `{align=…}` 扩展语法（见 utils/document-image-markdown.ts）。
 *
 * 三条规则里**每一条都带 `display: block`**（分别是 left / center / right）：
 * 图片是行内元素时，`margin-left/right: auto` 会被算成 0，位置只能由父级
 * `text-align` 决定 —— 那样三条规则谁都不生效。改成块级盒子之后 `margin: auto`
 * 才有意义。图片因此在落地页上恒为块级（独占一行，后面不会跟文字）：
 * 落地页的定位是「读一篇文章」，正文配图都是自己一段，这个观感与 `<figure>`
 * 的升级逻辑（`upgradeLooseImages` 只处理独占一段的图）本来就是一致的。
 *
 * 选择器写成「三条并列」而不是 `img[data-align] { display: block }` + 三条只给
 * margin：`data-align` 现在恒有值（见 markdown.ts 的 resolveDocumentImageAlign），
 * 两者等价，但并列写法不依赖「属性一定有值」这个前提 —— 少一个将来会被改坏的隐含约定。
 *
 * 左侧的 `margin-right: auto` 留着（而不是只写 `margin: 0`）：与另外两条同形，
 * 三条规则彼此只差 margin 的取值，改的时候容易一眼看出差异。
 */
.md-article :deep(img[data-align='left']) {
  display: block;
  margin-left: 0;
  margin-right: auto;
}

.md-article :deep(img[data-align='center']) {
  display: block;
  margin-left: auto;
  margin-right: auto;
}

.md-article :deep(img[data-align='right']) {
  display: block;
  margin-left: auto;
  margin-right: 0;
}

/*
 * 图注跟随上图居中。
 *
 * 原先这条居中写在父级 `.md-figure` 的 `text-align` 上，同时把图片也一起居中了
 * （见上面那条的说明）。挪到这里之后：figcaption 是块级、宽度占满整栏，`text-align`
 * 只影响它内部的文字 —— 图片的位置仍由它自己的 `data-align` 决定，图注则与改动前
 * 一样居中，两端都不丢。
 */
.md-article :deep(figcaption) {
  margin-top: 0.6rem;
  color: var(--text-muted);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  font-weight: 600;
  text-align: center;
}

.md-article :deep(img.md-image-broken) {
  display: block;
  width: 100%;
  min-height: 8rem;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-md);
  background: repeating-linear-gradient(
    135deg,
    rgba(184, 149, 106, 0.08) 0 8px,
    transparent 8px 16px
  );
  box-shadow: none;
  cursor: default;
}

.md-article :deep(.md-figure.md-image-broken)::after {
  content: '图片加载失败';
  display: block;
  margin-top: 0.5rem;
  color: var(--text-faint);
  font-family: var(--font-ui);
  font-size: var(--text-2xs);
}

/* ------------------------------------------------------------------ 目录 */

.md-toc-rail {
  position: sticky;
  top: 4.6rem;
  display: none;
  max-height: calc(100vh - 6rem);
  padding: 1rem 0.9rem 1.1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: rgba(255, 252, 247, 0.7);
  box-shadow: var(--shadow-raised-sm);
  overflow-y: auto;
}

@media (min-width: 1180px) {
  .md-toc-rail {
    display: block;
  }
}

.md-toc-title {
  margin: 0 0 0.7rem;
  padding-left: 0.7rem;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 800;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.md-toc-list {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.md-toc-item {
  padding: 0.36rem 0.7rem;
  border-left: 2px solid transparent;
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.4;
  text-decoration: none;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  transition: color var(--transition-fast), background var(--transition-fast), border-color var(--transition-fast);
}

.md-toc-item:hover {
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-heading);
}

.md-toc-item.is-active {
  border-left-color: var(--primary);
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-weight: 800;
}

/* 窄屏抽屉 */
.md-drawer-mask {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  justify-content: flex-end;
  background: rgba(44, 39, 34, 0.36);
  backdrop-filter: blur(4px);
}

.md-drawer {
  width: min(320px, 82vw);
  height: 100%;
  padding: 1.1rem 1rem;
  background: var(--bg-base);
  box-shadow: -18px 0 48px rgba(82, 68, 52, 0.2);
  overflow-y: auto;
}

.md-drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
  margin-bottom: 0.5rem;
}

/* ------------------------------------------------------------------ 空态 / 错误态 */

.md-state {
  padding: 3rem 0 2rem;
  max-width: 46rem;
}

.md-state h1 {
  margin: 0;
  color: #211a14;
  font-family: var(--font-display);
  font-size: clamp(27px, 3.2vw, 40px);
  font-weight: 750;
  line-height: 1.2;
  letter-spacing: -0.02em;
}

.md-state-desc {
  margin: 1rem 0 0;
  color: var(--text-secondary);
  font-size: 15px;
  line-height: 1.75;
}

.md-state-desc code {
  padding: 0.15em 0.45em;
  border-radius: 6px;
  background: var(--code-bg);
  color: var(--code-text);
  font-family: var(--font-mono);
  font-size: 0.86em;
  font-weight: 600;
}

.md-state-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  margin-top: 1.5rem;
}

/* 错误态里把接口地址也摊出来：`?id=` 取不到内容时，用户能直接拿这条 URL 复现 */
.md-state-api {
  margin-top: 0.7rem;
  font-size: var(--text-xs);
}

.md-state-api code {
  word-break: break-all;
}

/* 空态：按文档 id 打开 */
.md-id-form {
  margin-top: 1.6rem;
  padding: 1rem 1rem 0.9rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: rgba(255, 255, 255, 0.6);
  box-shadow: var(--shadow-raised-sm);
}

.md-id-label {
  display: block;
  margin-bottom: 0.55rem;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.md-id-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
}

.md-id-input {
  flex: 1 1 12rem;
  min-width: 0;
  padding: 0.5rem 0.85rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-raised);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 600;
}

.md-id-input:focus-visible {
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow: var(--shadow-inset-sm), 0 0 0 2px var(--primary-ring);
}

.md-id-form .md-dropzone-hint {
  display: block;
  margin-top: 0.6rem;
}

.md-dropzone {
  margin-top: 1.6rem;
  padding: 1rem;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-lg);
  background: rgba(255, 255, 255, 0.6);
  box-shadow: var(--shadow-raised-sm);
}

.md-textarea {
  width: 100%;
  min-height: 12rem;
  padding: 0.85rem 0.95rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 13px;
  line-height: 1.7;
  resize: vertical;
}

.md-textarea:focus-visible {
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow: var(--shadow-inset-sm), 0 0 0 2px var(--primary-ring);
}

.md-dropzone-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.6rem;
  margin-top: 0.85rem;
}

.md-dropzone-hint {
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 600;
}

.md-file-input {
  display: none;
}

/* ------------------------------------------------------------------ 访问密码闸门 */

/* 锁定页：正文位置放一把锁，保持与正文相同的阅读宽度节奏 */
.md-locked {
  margin: 2.4rem 0 1.6rem;
  padding: 2.4rem 1.6rem;
  border: 1px dashed rgba(184, 149, 106, 0.45);
  border-radius: var(--radius-lg);
  background: rgba(255, 255, 255, 0.55);
  box-shadow: var(--shadow-raised-sm);
  text-align: center;
}

.md-locked-icon {
  margin: 0;
  font-size: 34px;
  line-height: 1;
}

.md-locked-title {
  margin: 0.9rem 0 0;
  color: var(--text-heading);
  font-family: var(--font-display);
  font-size: 22px;
  font-weight: 750;
}

.md-locked-desc {
  max-width: 30rem;
  margin: 0.7rem auto 1.4rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.75;
}

/* hero 标题旁的锁：受限内容一眼能认出来 */
.md-lock-chip {
  margin-left: 0.5rem;
  font-size: 0.62em;
  vertical-align: 0.12em;
  filter: saturate(0.85);
}

.md-gate-mask {
  position: fixed;
  inset: 0;
  z-index: 1900;
  display: grid;
  place-items: center;
  padding: 1.4rem;
  background: rgba(44, 39, 34, 0.42);
  backdrop-filter: blur(6px);
}

.md-gate-card {
  width: min(26rem, 100%);
  padding: 1.5rem 1.5rem 1.2rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg-base);
  box-shadow: 0 30px 70px rgba(52, 44, 36, 0.28);
}

.md-gate-kicker {
  margin: 0;
  color: var(--primary-hover);
  font-size: var(--text-2xs);
  font-weight: 800;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.md-gate-title {
  margin: 0.55rem 0 0;
  color: var(--text-heading);
  font-family: var(--font-display);
  font-size: 22px;
  font-weight: 750;
  line-height: 1.3;
  /* 标题来自线上接口，可能包含超长英文串；允许换行避免把卡片撑破 */
  word-break: break-word;
}

.md-gate-desc {
  margin: 0.6rem 0 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.7;
}

.md-gate-form {
  margin-top: 1.15rem;
}

.md-gate-label {
  display: block;
  margin-bottom: 0.45rem;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.md-gate-row {
  display: flex;
  gap: 0.5rem;
}

.md-gate-input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 0.5rem 0.85rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-raised);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 600;
}

.md-gate-input:focus-visible {
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow: var(--shadow-inset-sm), 0 0 0 2px var(--primary-ring);
}

.md-gate-input:disabled {
  opacity: 0.6;
}

.md-gate-error,
.md-gate-hint {
  margin: 0.7rem 0 0;
  font-size: var(--text-xs);
  font-weight: 600;
  line-height: 1.6;
}

.md-gate-error {
  color: var(--danger);
}

.md-gate-hint {
  color: var(--text-faint);
}

.md-gate-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 1.1rem;
  padding-top: 0.9rem;
  border-top: 1px solid var(--border);
}

/* ------------------------------------------------------------------ 骨架屏 */

.md-skeleton {
  padding: 2.2rem 0;
}

.md-skeleton-title,
.md-skeleton-meta,
.md-skeleton-line {
  border-radius: var(--radius-md);
  background: linear-gradient(
    90deg,
    rgba(184, 149, 106, 0.1) 25%,
    rgba(184, 149, 106, 0.2) 37%,
    rgba(184, 149, 106, 0.1) 63%
  );
  background-size: 400% 100%;
  animation: md-skeleton-shimmer 1.4s ease infinite;
}

.md-skeleton-title {
  width: min(24rem, 70%);
  height: 2.6rem;
}

.md-skeleton-meta {
  width: 14rem;
  height: 1.1rem;
  margin-top: 1.2rem;
}

.md-skeleton-line {
  height: 0.85rem;
  margin-top: 0.9rem;
}

.md-skeleton-line:nth-child(odd) {
  width: 92%;
}

@keyframes md-skeleton-shimmer {
  0% {
    background-position: 100% 50%;
  }
  100% {
    background-position: 0 50%;
  }
}

/* ------------------------------------------------------------------ 页脚 / 悬浮按钮 */

.md-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
  margin-top: 1.5rem;
  padding-top: 1.1rem;
  border-top: 1px solid var(--border);
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 600;
}

.md-fab {
  position: fixed;
  right: 1.6rem;
  bottom: 1.6rem;
  z-index: 40;
  display: grid;
  place-items: center;
  width: 2.6rem;
  height: 2.6rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  background: rgba(255, 252, 247, 0.9);
  box-shadow: var(--shadow-float);
  color: var(--primary-hover);
  font-size: 15px;
  font-weight: 800;
}

.md-fab:hover:not(:disabled) {
  transform: translateY(-2px);
}

/* ------------------------------------------------------------------ 灯箱 */

.md-lightbox {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  flex-direction: column;
  background: rgba(26, 22, 18, 0.9);
  backdrop-filter: blur(10px);
}

.md-lightbox-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.85rem 1.1rem;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.md-lightbox-caption {
  margin: 0;
  color: rgba(255, 252, 247, 0.86);
  font-size: var(--text-base);
  font-weight: 700;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.md-lightbox-close {
  border-color: rgba(255, 255, 255, 0.2);
  background: rgba(255, 255, 255, 0.1);
  color: rgba(255, 252, 247, 0.9);
}

.md-lightbox-close:hover:not(:disabled) {
  border-color: rgba(255, 255, 255, 0.4);
  background: rgba(255, 255, 255, 0.18);
  color: #fff;
}

.md-lightbox-stage {
  position: relative;
  display: grid;
  flex: 1;
  place-items: center;
  padding: 1.2rem;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
}

.md-lightbox-stage.is-panning {
  cursor: grabbing;
}

.md-lightbox-image {
  max-width: 92vw;
  max-height: 74vh;
  border-radius: var(--radius-sm);
  box-shadow: 0 30px 80px rgba(0, 0, 0, 0.55);
  transform-origin: center center;
  transition: transform 0.18s var(--ease-out);
  user-select: none;
  -webkit-user-drag: none;
}

.md-lightbox-stage.is-panning .md-lightbox-image {
  transition: none;
}

.md-lightbox-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 1.1rem;
  padding: 0.85rem 1.1rem 1.1rem;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}

.md-lightbox-group {
  display: flex;
  align-items: center;
  gap: 0.45rem;
}

.md-lightbox-bar .md-btn {
  border-color: rgba(255, 255, 255, 0.2);
  background: rgba(255, 255, 255, 0.1);
  color: rgba(255, 252, 247, 0.9);
}

.md-lightbox-bar .md-btn:hover:not(:disabled) {
  border-color: rgba(255, 255, 255, 0.4);
  background: rgba(255, 255, 255, 0.18);
  color: #fff;
}

.md-lightbox-zoom,
.md-lightbox-counter {
  min-width: 3.6rem;
  color: rgba(255, 252, 247, 0.72);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-weight: 700;
  text-align: center;
}

/* ------------------------------------------------------------------ 过渡 */

.md-fade-enter-active,
.md-fade-leave-active {
  transition: opacity 0.2s var(--ease-out);
}

.md-fade-enter-from,
.md-fade-leave-to {
  opacity: 0;
}

.md-fab-enter-active,
.md-fab-leave-active {
  transition: opacity 0.2s var(--ease-out), transform 0.2s var(--ease-spring);
}

.md-fab-enter-from,
.md-fab-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.9);
}
</style>

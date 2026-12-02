<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, nextTick, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { translateError } from '@/i18n/utils/translate'
import { copyImageToClipboard } from '@/utils/image-copy'
import ScreenshotMarkdown from '@/components/screenshot/ScreenshotMarkdown.vue'
import { AgentErrors } from '@shared/agents/errors'
import type { ScreenshotRequestPayload } from '@shared/bridge/ipc'
import type { AgentScreenshotTask } from '@shared/agents/types'
import {
  SCREENSHOT_TARGET_LANGUAGES,
  DEFAULT_SCREENSHOT_TARGET_LANGUAGE,
  type ScreenshotTargetLanguageId,
} from '@shared/agents/screenshot-languages'

/**
 * 截图翻译的**结果面板**（小卡片，方案 B）。
 *
 * ── 这一版和上一版的根本区别 ────────────────────────────────────────────
 * 上一版整窗就是「铺满屏幕的截图 + 框选交互 + 底部操作条」，因为它承担了「框选」这件事。
 * 现在框选由系统 `screencapture -i` 完成（见 electron/screenshot/service.ts），
 * 这里拿到的 `payload.dataUrl` **已经是用户框出来的那一块**，于是：
 *   - 不再需要整屏画布、暗色遮罩、八个缩放手柄、命中测试、DPR 坐标换算；
 *   - 窗口只有 420px 宽，别的东西照常运行、照常点得到（这正是需求里要的形态）。
 *
 * ── 只剩两件事 ─────────────────────────────────────────────────────────
 *   1. 体积：选区图仍要压到「长边 ≤ CROP_MAX_EDGE」再发给模型（省上传耗时）；
 *   2. 任务：默认自动跑一次 AI 翻译（`payload.autoRun`），同时保留两个按钮
 *      让用户能再手动跑「提取文字」或重跑翻译。
 *
 * ── 同一张卡片也承载「划词翻译」（source = 'selection'）──────────────────
 * 需求（2026-10）：「在其他软件选中一段文字，按 option + f，出现跟截图翻译一样的
 * 小窗口，只不过翻译的内容变成选中的这段文字」。因此**不新建组件、不新建窗口**，
 * 只按 `payload.source` 分叉两处：
 *   - 发给模型的是 `payload.text` 而不是压缩后的图（见 runTask / encodeForModel）；
 *   - 卡片自身没有「一块像素」，所以「复制到剪贴板（图片）」这个按钮在划词模式下不出现，
 *     标题换成「划词翻译」。
 * 其余（目标语言、流式打字机、复制译文、Esc 关闭、高度自适应）完全共用 ——
 * 两份实现迟早会走样，而这两个功能对这个面板的需求本来就是同一套。
 *
 * 为什么「一次结果只属于一次截图」要显式配对（runId）：连按两次 ⌘⇧S 时，第一次的
 * 翻译可能还在请求中，第二次的面板已经开了。把 runId 带上，晚到的结果就不会
 * 串到新面板里。
 */

const i18n = useI18n({ useScope: 'global' })
const { t } = i18n

/** 主进程推来的本次截图 / 划词；未到达前不渲染任何内容（避免闪一个空卡片）。 */
const request = ref<ScreenshotRequestPayload | null>(null)
/**
 * 本次面板的来源：截图（缺省）还是划词选中的文字。
 *
 * 用 computed 而不是在每处读 `request.value?.source`：模板里要用它做多处 v-if，
 * 且「旧载荷没有 source 字段」这件事必须只归一化一次（缺省就是 screenshot）。
 */
const isSelectionMode = computed(() => request.value?.source === 'selection')
/**
 * 划词来源的原文（已 trim）。
 *
 * 截图模式下恒为空串：这里的语义是「用户选中的那段文字」，不是「从图里识别出来的文字」。
 * 每次重译都重新读一次 `request`，是为了让「面板被复用成新一段选区」时不会把上一段的
 * 原文又发一遍（`runTask` 里对 runId 的校验管的是结果配对，管不到请求体）。
 */
const originalText = computed(() => (request.value?.text ?? '').trim())
/**
 * 这次面板是否真的有可翻译的内容。
 *
 * 截图模式下看有没有图；划词模式下看有没有读到文字（取词失败时为空）。
 * 没有输入时上方任务按钮要禁用、结果区不渲染：点下去只会得到一个「内容不能为空」的报错，
 * 而真正该做的事写在下面的提示行里（去授权 / 先选中）。
 *
 * 放在这么靠前是因为 `visibleResults` 也要用它（懒求值，但声明顺序读起来更顺）。
 */
const hasInput = computed(() =>
  isSelectionMode.value ? Boolean(originalText.value) : Boolean(request.value?.dataUrl),
)

/**
 * 当前标签页：`translate`（AI翻译）、`ocr`（提取文字）、`ask`（问AI）。
 *
 * ── 为什么把原来那排动作按钮改成标签页 ─────────────────────────────────
 * 需求（2026-10）：「在『AI翻译』那一行扩展一个 tab 功能：问AI」。原来那排是三个**平级
 * 动作按钮**（AI翻译 / 提取文字 / 保存到剪贴板），点哪个都只是「对这张图做一个动作」，
 * 结果区里三个结果块是并列堆着的。加了「问AI」之后，第三种东西出现了：它不是对材料
 * 的固定变换，而是一个**独立视图**（有一块输入框、一个发送按钮、一段回答）。
 * 平级按钮装不下这种「视图级」差异，所以改成标签页：一个标签 = 一块内容区。
 *
 * 「保存到剪贴板」仍然留在同一行，但它是动作而不是视图 —— 它不参与切换，只是被推到
 * 行尾（见模板里的 `.screenshot-copy-image-btn`）。
 */
const activeTab = ref<AgentScreenshotTask>('translate')

/**
 * 「问AI」输入框的内容。
 *
 * ── 为什么要自动预填原文，而不是留空 ──────────────────────────────────
 * 需求：「点击后，自动注入原文内容，但是用户可以继续修改」。这个入口的典型用法是
 * 「选中一段看不懂的东西 → 问它到底是什么」，用户脑子里要问的话通常紧贴着那段原文
 * （「这是什么时间戳？」）。预填之后他只需要往后补一句，不必再复制一遍。
 *
 * ── 为什么它是一份独立状态，而不是直接复用 `originalText` ────────────────
 * 用户可以改它（需求明确要求可编辑），而 `originalText` 是「这次载荷里的原文」，
 * 是翻译/提取任务的输入，不能被用户改动的草稿污染 —— 改了它，切换回翻译标签页
 * 就会用一段被改过的文字去翻译。
 */
const askInput = ref('')
/** 输入框：切到「问AI」标签页时要把焦点放进去，用户可以直接开始打字。 */
const askTextareaRef = ref<HTMLTextAreaElement | null>(null)

/**
 * 「问AI」当前正在执行的工具名（空串 = 没在跑工具）。
 *
 * 只用于提示行的一句状态文案。工具名本身是英文标识符（read_file / run_command），
 * 不做翻译：用户要认的就是这几个词，翻成「读取文件」反而对不上主界面里看到的名字。
 */
const activeTool = ref('')

/**
 * 「问AI」页当前附带的图片列表（缩略图、放大预览、发送三处共用的**唯一**数据源）。
 *
 * ── 为什么需要它（截图来源已经有图了）──────────────────────────────────
 * 需求：「可以传截图」。两种场景它都是唯一的图来源：
 *   1. 划词来源（⌥F）根本没有图，用户想把「另一张截图」一起问进来；
 *   2. 截图来源虽然有一张图，但用户常常想再补一张（比如「这张图里的按钮，
 *      和刚才那张图里的报错是不是同一个问题」）。
 *
 * ── 为什么是列表，且不设张数上限（需求 2026-10-23）────────────────────────
 * 需求：「可上传多张图片，不限制张数」。真实用法就是要连着贴好几张 ——
 * 「这几张报错截图是不是同一个原因」「对比一下这三版界面」。粘贴一次就追加，
 * 不做「只能一张、新图替换旧图」的隐式覆盖：那样用户贴第二张时第一张会突然消失。
 *
 * 刻意**不**设数量上限：这个面板是「随手问一句」，贴几张是用户的判断；真正的
 * 体积约束已经落在每张图各自的压缩上（长边 ≤1600 + JPEG，见 compressImageDataUrl），
 * 一张 Retina 整屏截图压完约 0.2MB。硬加一个「最多 N 张」的闸门只会在用户
 * 正需要贴第 N+1 张时把他挡住，而那时他能做的只有删图重问。
 *
 * ── 为什么本次截图也放进这个列表（而不是「有粘贴图就把它挤掉」）───────────
 * 单图时代粘贴一张只能替换：那时候列表里只有一个位置。现在有多张了，替换反而
 * 变成一种隐形丢图 —— 用户截了一张报错、又贴了一张相关日志，本来两张都该在，
 * 而替换会让「模型看到什么」和「卡片上写着什么」对不上。
 * 因此本次截图进来时**先占一个位置**，粘贴的图追加在后面；不想要哪张就点掉哪张
 * （包括本次截图，见 removeAskImage）。
 */
const askImages = ref<AskImageItem[]>([])

/** 粘贴图的 key 自增序号：缩略图要用稳定 key（`v-for` 按 key 复用 DOM）。 */
let askImageSeq = 0

/**
 * 放大预览的图片下标（`null` = 没在预览）。
 *
 * 下标指向 `askImages`，因此「本次截图」那张同样能点开放大 —— 用户点开它最常见的
 * 动机就是「确认模型看到的是不是我框的那块」。
 *
 * ── 为什么预览做在卡片内部（流内），而不是弹一层全屏浮层 ──────────────────
 * 这扇窗口只有 420px 宽（见 window.ts 的 PANEL_CONTENT_WIDTH），一层 `position: fixed`
 * 的浮层在这里也就 420px 见方，还得自己处理「盖住卡片内容」；而放进流内则由既有的
 * 高度上报机制把窗口撑开（PANEL_MAX_HEIGHT 之前都能长），图片按 388px 内容宽 + 上限
 * 高度等比缩放到能看清文字的程度。同一个理由贯穿本文件：绝对定位的浮层会被窗口边界
 * 与 `.screenshot-scroll` 的 overflow 一起裁掉（见语言列表那段说明）。
 */
const previewIndex = ref<number | null>(null)

/** 附件列表里的一张小图。 */
interface AskImageItem {
  /** 稳定的 v-for key：本次截图固定 `screenshot`，粘贴图按自增序号。 */
  key: string
  /** dataURL（粘贴图是原图，本次截图是载荷里的 PNG）。 */
  src: string
  /**
   * 是否来自「本次截图」。
   *
   * 用途不是文案，而是**压缩**：本次截图的那张在 DOM 里有一份已解码的隐藏 img
   * （见模板里的 `.screenshot-source`），压缩时直接复用它，省掉一次完整解码。
   */
  fromScreenshot: boolean
}

/** 正在预览的那张图（下标越界 / 已移除时退回 null，不会渲染空预览）。 */
const previewAttachment = computed(() => {
  const index = previewIndex.value
  if (index === null) return null
  return askImages.value[index] ?? null
})

/** 读一个图片文件成 dataURL；读不出来（非图片 / 解码失败）时返回空串，由调用方过滤。 */
function readImageFile(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      resolve(typeof result === 'string' && result.startsWith('data:image/') ? result : '')
    }
    // 剪贴板里偶尔会有「声明成 image/* 但内容读不出来」的项，不能让它变成未捕获异常。
    reader.onerror = () => resolve('')
    reader.readAsDataURL(file)
  })
}

/**
 * 把一批图片追加到附件列表末尾。
 *
 * 追加而不是替换：用户是「一张一张贴」的，每次粘贴都该保留之前的那些。
 * 读完之后一次性替换整个数组（而不是逐个 push）：一次粘贴多张时，同时触发多次
 * 高度上报会把窗口连推好几次。
 */
async function appendAskImages(files: File[]) {
  if (!files.length) return
  const sources = (await Promise.all(files.map(readImageFile))).filter(Boolean)
  if (!sources.length) return
  askImages.value = [
    ...askImages.value,
    ...sources.map((src) => ({ key: `paste-${(askImageSeq += 1)}`, src, fromScreenshot: false })),
  ]
  // 新图到达时收掉预览：预览下标是按旧列表算的，留着会指向另一张图。
  previewIndex.value = null
}

/**
 * 粘贴收图：图片体裁的数据全部收下（可多张），文本体裁则交给默认行为。
 *
 * ── 为什么挂在 window 上而不是 textarea 上 ──────────────────────────────
 * 粘贴事件只会派给**当前获得焦点**的元素。用户点过缩略图、点过「收起预览」之后，
 * 焦点可能落在卡片任意位置（按钮），这时再按 ⌘V 贴第二张图本该照收 —— 而挂在
 * textarea 上时这次粘贴会整个丢失，且没有任何提示（用户只会以为「粘贴坏了」）。
 * 「再贴一张」恰恰是这个页最高频的动作，因此把监听提到 window 上，并用
 * `activeTab` 把关：别的标签页的粘贴（例如往别处粘文字）不受影响。
 *
 * 不 `preventDefault()` 处理纯文本粘贴：那会让「粘一段文字来问」失效。
 * 一次粘贴里既有图又有文字时，图收下、文字仍照常落进当前焦点元素 —— 两者都要。
 */
function onAskPaste(event: ClipboardEvent) {
  // 只有问AI 页需要收图；其余标签页完全放过（也不 preventDefault）。
  if (activeTab.value !== 'ask') return
  const items = event.clipboardData?.items
  if (!items) return
  const files: File[] = []
  for (const item of items) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  if (!files.length) return
  event.preventDefault()
  void appendAskImages(files)
}

/**
 * 移除列表中第 index 张图。
 *
 * 本次截图那张也可以移除：既然多图时列表本身就代表「这一轮要发给模型的全部材料」，
 * 能不能删就该由用户决定，而不是由「它是不是截出来的」决定。
 * 移除只影响「问AI」这一页，不会动别的标签页的输入（翻译照旧用那张图）。
 */
function removeAskImage(index: number) {
  askImages.value = askImages.value.filter((_, current) => current !== index)
  // 预览收起：被移除的可能正是正在预览的那张，直接按新列表重算更省心。
  previewIndex.value = null
}

/**
 * 点缩略图：放大预览（再点一次同一张则收起，便于来回看）。
 *
 * 展开后把预览块滚进视野：卡片可能已经贴着窗口高度上限（长译文 + 多张缩略图很常见），
 * 此时新插入的预览会落在可视区之外 —— 用户点了一下缩略图，却看不到任何变化。
 */
function toggleAskPreview(index: number) {
  const next = previewIndex.value === index ? null : index
  previewIndex.value = next
  if (next === null) return
  void nextTick(() => {
    previewElement.value?.scrollIntoView({ block: 'nearest' })
  })
}
/** 放大预览块的元素引用：展开后需要把它滚进视野（见 toggleAskPreview）。 */
const previewElement = ref<HTMLElement | null>(null)

/** 图像解码完成的源图：压体积时要把它的像素画进 canvas。 */
const imageElement = ref<HTMLImageElement | null>(null)
const imageReady = ref(false)
/** 当前正在跑的任务；null 表示空闲。用来禁用按钮并显示 loading。 */
const runningTask = ref<AgentScreenshotTask | null>(null)
/** 结果按任务分开存，便于「提取文字」与「翻译」对照着看。 */
const results = ref<Partial<Record<AgentScreenshotTask, string>>>({})
/**
 * 流式**已到达**的增量文本（打字机的输入队列，不是「已展示」的文本）。
 *
 * 为什么不直接往 `results` 里追加：`results` 的语义是「这份文本就是最终答案」，
 * 它要被最终结果整体覆盖（去壳、去尾部围栏后的权威版本）。若把增量也写进同一个字段，
 * 「重译」时新流的增量就会追加到旧译文后面 —— 用户看到两段译文首尾相接。
 * 分开存之后，显示层取「有增量就用增量、没有就退回上一次的完整结果」，
 * 于是重译开始时旧译文还在，第一段新内容一到就被自然替换掉。
 */
const streaming = ref<Partial<Record<AgentScreenshotTask, string>>>({})
/**
 * 每个任务「已经展示到第几个字符」。与 `streaming`（已到达）配合，差值就是待演出的积压。
 *
 * ── 为什么必须有这一层（这是「明明模型在流式、看着却像一次性出结果」的根因）──────
 * 实测本机模型（deepseek-v4-flash-vision-exp，reasoning_effort=high）跑一次截图翻译：
 *   0.0 ~ 1.8s   模型先输出思考（reasoning 通道，本就被丢弃）→ 结果区**一直空着**
 *   1.8s         正文首个 token 到达
 *   1.8 ~ 2.6s   全部 350~420 字符吐完（约 165~187 个 token 级分片）
 * 也就是说：正文段本身只持续 **0.7~0.9 秒**。分片确实是一小块一小块到的（每片 1~4 字符），
 * 但以 165 片 / 0.8s ≈ 每秒 200 字的速率涌进来，再经主进程 40ms 合帧（≈25 帧/秒、
 * 每帧 15~40 字）贴进结果区 —— 肉眼看到的仍是一坨一坨「刷」地出来。
 * 这不是前端伪造流式，恰恰相反：**模型的流式是真的，只是快到看不出是流式**。
 *
 * 因此这里做「到达 / 展示」解耦：主进程推来的增量全部进 `streaming`，界面按固定节奏
 * 把 `revealedChars` 往前赶（见 tickTypewriter）。模型慢的时候队列常年是空的，
 * 界面就完全跟随模型（真流式观感）；模型一次性吐完时，界面仍逐字演完。
 */
const revealedChars = ref<Partial<Record<AgentScreenshotTask, number>>>({})
const errorMessage = ref('')
const copiedTask = ref<AgentScreenshotTask | null>(null)
/**
 * 「复制到剪贴板」按钮的完成态。
 *
 * 与 `copiedTask` 分开：那个是「复制译文文字」的完成态（每个结果块各一个），
 * 这个是「复制这张截图」的完成态（全卡片只有一个按钮）。共用一份状态时，
 * 复制图片成功后译文块的按钮也会跟着变成「已复制」，那是假的反馈。
 */
const copiedImage = ref(false)
/** 复制截图过程是否在进行中：按钮据此显示禁用态，避免连点。 */
const copyingImage = ref(false)
/**
 * 错误行里当前显示的是不是「复制截图失败」。
 *
 * 复用普通变量而非 ref：它只决定「下一次复制成功时要不要收掉这条错误」，
 * 不参与渲染。加它的原因：错误行是共用的（任务失败与复制失败都写这里），
 * 若不加区分地清空，一次成功的复制会把「模型服务繁忙」这类任务错误也一起抹掉；
 * 反过来若从不清空，一次复制失败后那条提示会永远挂在卡片上。
 */
let copyImageErrorActive = false

/**
 * 目标语言：面板上语言下拉框选中的值。
 *
 * 默认简体中文（需求：「默认中文」），**每次截图都重置回默认**而不是记住上次选择：
 * 这个面板是「临时浮起来看一段看不懂的文字」，把上一次的语言留到下一次很容易造成
 * 「我以为它译中文，其实它译日语」这类说不清的错译。要换方向就在这一张图上现选，
 * 改动立即生效（见 watch 里对已有译文的自动重译）。
 */
const targetLanguage = ref<ScreenshotTargetLanguageId>(DEFAULT_SCREENSHOT_TARGET_LANGUAGE)
/** 下拉框选项：id / 界面文案 key / 该语言自己的写法都来自 shared 的同一份清单。 */
const targetLanguageOptions = SCREENSHOT_TARGET_LANGUAGES

/**
 * 语言下拉是否展开。
 *
 * ── 为什么不用原生 `<select>`（这是「全屏软件前面 options 不出现」的根因）────────────
 * 原生 select 展开时，Chromium 会为选项列表创建一扇**独立的 NSWindow**（不是页面内的层）。
 * 实测（`CGWindowListCopyWindowInfo`，原生 select 展开的瞬间）：
 *
 *   layer=3   owner=Electron  name=<面板>  rect=559,321,440,200   ← 我们的面板
 *   layer=101 owner=Electron  name=        rect=892,346,106,318   ← select 的弹出窗
 *
 * 关键在第二行：那扇弹出窗是**另一个窗口对象**，它不会继承面板窗口的
 * `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`（见 window.ts 的
 * `ScreenshotPanelPlacement`）。于是当前台是别的应用的 native fullscreen（它有自己的
 * 独立 Space）时：面板被我们主动放进了那个全屏 Space，而弹出窗落在原来那块桌面上 ——
 * 用户看到的就是「卡片正常、点下拉什么都不出现」。
 * 这就是「后面不是全屏软件时能正常展示、是全屏软件时就不出现」的全部原因，
 * 与深色样式、`appearance: none`、z-index 都无关（那些只影响外观）。
 *
 * 因此改成**同一窗口内自绘**的下拉：选项列表是卡片里的普通 DOM，和面板同属一扇窗口，
 * 层级与 Space 归属天然一致，不再有任何跨窗口依赖。
 *
 * ── 为什么列表在流内（把内容往下推）而不是绝对定位浮在译文上 ──────────────────
 * 卡片的高度就是窗口的高度（见 reportHeight / PANEL_MIN_HEIGHT 的说明），窗口不会比内容高。
 * 绝对定位的浮层会被窗口边界与 `.screenshot-scroll` 的 overflow 一起裁掉 —— 那等于
 * 把「看不见选项」换成「选项被切掉一半」。放进流内则由既有的高度上报机制把窗口撑开，
 * 列表永远完整可见。
 */
const languageMenuOpen = ref(false)
/** 触发按钮：选择后要把焦点还回来（列表项会被移除，焦点不能留在上面）。 */
const languageTriggerRef = ref<HTMLButtonElement | null>(null)

/** 触发按钮上显示的当前语言名（auto 也显示「自动选择」，明示当前方向）。 */
const currentLanguageLabel = computed(() => {
  const matched = targetLanguageOptions.find(
    (option) => option.id === targetLanguage.value,
  )
  return t((matched ?? targetLanguageOptions[0]).labelKey)
})

function toggleLanguageMenu() {
  languageMenuOpen.value = !languageMenuOpen.value
}

/**
 * 选中某个语言：收起列表并改值。
 *
 * 改值本身会触发 `watch(targetLanguage)` 去重译（见那里的三种走向），
 * 这里只负责「收起 + 把焦点还给触发按钮」，避免焦点留在已被移除的列表项上。
 */
function chooseLanguage(id: ScreenshotTargetLanguageId) {
  languageMenuOpen.value = false
  targetLanguage.value = id
  languageTriggerRef.value?.focus()
}

/** 点卡片其它地方收起列表。用 click 而不是 pointerdown，触发按钮上可以用 @click.stop 挡掉。 */
function onDocumentClickForLanguage() {
  if (!languageMenuOpen.value) return
  languageMenuOpen.value = false
}

/**
 * 当前译文**实际**使用的目标语言的 i18n key（不是下拉框当前值）。
 *
 * 为什么要单独存：用户改了下拉框、重译还在路上时，下拉框已经显示新语言，
 * 而结果区里的文字仍是旧语言的。若标题跟着下拉框走，就会出现「标题写日语、
 * 正文是中文」这种自相矛盾的画面；按「产出这份译文时用的语言」显示则始终一致。
 *
 * 存 key 而不是译好的文案：界面语言切换时标题要跟着变（与下拉框口径一致）。
 */
const translateResultLanguageKey = ref('')

/** 目标语言 id → i18n key；auto 返回空串（「自动选择」没有可展示的语言名）。 */
function languageKeyFor(id: ScreenshotTargetLanguageId | undefined) {
  const matched = targetLanguageOptions.find(
    (option) => option.id === (id ?? DEFAULT_SCREENSHOT_TARGET_LANGUAGE),
  )
  return matched && matched.id !== 'auto' ? matched.labelKey : ''
}

/**
 * 重译过程中用户又换了语言时的补偿标记。
 *
 * 不补偿的话，watch 会因为「有任务在跑」直接返回，用户看到的最后一张译文永远是
 * 他中途选的那几个语言的第一个 —— 也就是「改了语言没生效」。
 * 标记用普通变量而非 ref：它只影响控制流，不该参与渲染。
 */
let retranslatePending = false

/**
 * 发给模型的选区图：最长边上限（设备像素）与 JPEG 质量。
 *
 * 为什么不能直接把选区按原尺寸编码成 PNG：原来就是 `toDataURL('image/png')`，
 * 主屏 @2x 上一个 700×450 的选区就是 1400×900 设备像素的**无损** PNG。
 * 实测（合成图 3024×1964 屏 + 1400×900 选区）：
 *   PNG 原尺寸      1.89MB   编码 23ms
 *   JPEG 1600 长边  约 0.2MB 编码 约 10ms
 * 而视觉请求真正的耗时大头是「上传 + 网关侧处理」这一份体积，所以先把体积压下来，
 * 比在主进程/子进程之间搬架构更直接。
 *
 * 1600 这个上限的取法：视觉模型对图片内部会再做一次缩放（长边通常落在 1.1k~1.6k），
 * 超过这个量级的像素本来就到不了模型，只是白占带宽；而 OCR 的字高在 1600 长边下
 * 仍然足够（实测同一张图缩放后 OCR 结果与原始 PNG 一致）。
 */
const CROP_MAX_EDGE = 1600
const CROP_JPEG_QUALITY = 0.85

/**
 * 复制成功到自动关闭面板之间的延时。
 *
 * 需求：「点击 复制到剪贴板，1.5s后关闭截屏小窗口」。
 *
 * 为什么要有这 1.5 秒（而不是复制完立刻关）：复制的下一步是「切到别的应用粘贴」，
 * 但网络/编码是异步的，用户需要一眼确认**这次真的复制成功了**（按钮变成「已复制」）。
 * 关得太快，用户会怀疑「刚才那下点到了吗」，然后重新截一遍。
 *
 * 为什么是 1.5s 而不是更长：复制的下一步就是粘贴，卡片多留一秒就多挡一秒目标位置。
 * 与结果块「已复制」的 1600ms 反馈时长基本一致，用户感知到的节奏是一样的。
 */
const COPY_CLOSE_DELAY_MS = 0

/**
 * 运行环境是否支持 JPEG 编码。
 *
 * `canvas.toDataURL('image/jpeg')` 在极少数构建里会返回 `data:,`（空图）而不是抛错，
 * 直接用它会让模型收到一张空图、表现为「识别不出内容」这种最难排查的失败。
 * 因此探测一次并缓存，不支持时退回原来的 PNG 路径。
 */
let jpegEncodingSupported: boolean | null = null
function supportsJpegEncoding(): boolean {
  if (jpegEncodingSupported === null) {
    try {
      const probe = document.createElement('canvas')
      probe.width = 1
      probe.height = 1
      jpegEncodingSupported = probe.toDataURL('image/jpeg').startsWith('data:image/jpeg')
    } catch {
      jpegEncodingSupported = false
    }
  }
  return jpegEncodingSupported
}

/**
 * 结果区要渲染的块。
 *
 * ── 改成标签页之后只剩「当前标签页那一块」──────────────────────────────
 * 原来三个动作按钮时会同时堆出「AI 翻译结果」「提取文字结果」两块，让用户对照着看。
 * 现在它们是**互斥的标签页**（一次只做一件事），堆在一起反而会让人分不清自己点的是哪个。
 *
 * 翻译块**始终**渲染（正文与「复制」由 `text` 是否为空决定），原因有两个：
 *   1. 它的标题行里放着「目标语言」下拉框 —— 翻译失败时用户唯一想做的事就是换个
 *      语言重试，控件不能正好在这一刻消失；翻译跑着时也要能改（改完由 watch 补跑）；
 *   2. 「还没有译文」时先亮出「AI 翻译结果 · 目标语言」，比只留一句提示更好懂
 *      （用户一眼知道结果会落在哪里）。
 * 「提取文字」「问AI」两块没有这类常驻控件，仍然只在真有结果时才渲染。
 */
const visibleResults = computed(() => {
  /*
   * 没读到文字（划词取词失败）时翻译 / 提取一块都不渲染：那时结果区里只剩「AI 翻译结果 ·
   * 中文简体」和语言下拉，而这两样在没有输入的情况下都是空控件。
   * 截图模式不走这条分支（hasInput 在载荷到达后恒为 true）。
   *
   * 「问AI」不受这条约束：它的输入是用户自己写的字（或粘贴的图），与取词成不成功无关 ——
   * 取词失败时恰好是这个页最有用（用户干脆把手上的问题打进去问）。
   */
  if (activeTab.value === 'ask') {
    const answer = displayTextFor('ask')
    return answer ? [{ task: 'ask' as AgentScreenshotTask, text: answer }] : []
  }
  if (!hasInput.value) return []
  if (activeTab.value === 'translate') {
    return [{ task: 'translate' as AgentScreenshotTask, text: displayTextFor('translate') }]
  }
  const text = displayTextFor(activeTab.value)
  return text ? [{ task: activeTab.value, text }] : []
})

/** 三个任务的固定枚举（打字机要遍历它们推进展示游标）。 */
const SCREENSHOT_TASKS: AgentScreenshotTask[] = ['translate', 'ocr', 'ask']

/**
 * 该显示哪几个标签页。
 *
 * 划词来源下没有「提取文字」这一页：那段选中的内容本来就是文本，再让模型「识别」
 * 一遍没有意义（而且模型可能顺手改写，见 runSelectionTask 的说明）。
 * 翻译与问AI 两页在两种来源下都成立 —— 问AI 的输入是纯文字，不需要图。
 */
const visibleTabs = computed<AgentScreenshotTask[]>(() =>
  isSelectionMode.value
    ? SCREENSHOT_TASKS.filter((task) => task !== 'ocr')
    : SCREENSHOT_TASKS,
)

/**
 * 某个任务当前该显示什么文本。
 *
 * 优先取流式增量（它更新鲜，且「有增量」就意味着这一轮还没出最终结果）；
 * 没有增量时退回上一次的完整结果。这样「重译」一开场旧译文仍然可见，
 * 而新流的第一段内容一到就把它顶掉，中间不会出现空白。
 *
 * 有增量时**只暴露已展示到 `revealedChars` 的那一段**（而不是整段增量）：
 * 增量是「已到达」、`revealedChars` 是「已展示」，两者解耦后打字机才成立
 *（原因见 `revealedChars` 与 `tickTypewriter` 的说明）。
 */
function displayTextFor(task: AgentScreenshotTask) {
  const arrived = streaming.value[task]
  if (arrived === undefined) return results.value[task] ?? ''
  return arrived.slice(0, revealedChars.value[task] ?? 0)
}

/**
 * 某个任务此刻的正文是否**还在增长**（供 Markdown 渲染选择增量 / 全量路径）。
 *
 * 判据是「展示游标还没追上已到达的长度」，而不是「`streaming` 里有没有条目」：
 *   - 打字机追平之后，`streaming` 里**仍然留着**这个条目（见 settleTypewriter：
 *     只有 `runningTask` 也结束时才删），此时正文一帧都不再变化，继续走增量渲染
 *     等于每帧白测一次边界 —— 切回带 LRU 缓存的全量渲染才是省的那一边；
 *   - 反过来「有条目但已追平」也不是流式，视觉上正文已经静止。
 *
 * 为什么不用 `runningTask === task`：工具轮（读文件 / 跑命令）期间模型一个字都还没吐，
 * 文案是空的，Markdown 组件压根没被渲染；而正文一旦开始逐字出现就算「在长」，
 * 与模型那侧是否还在生成无关（模型一口气吐完、界面还在演，同样应该走增量）。
 */
function isStreamingTask(task: AgentScreenshotTask) {
  const arrived = streaming.value[task]
  if (arrived === undefined) return false
  return (revealedChars.value[task] ?? 0) < arrived.length
}

/**
 * 丢掉某个任务的流式残留，让结果区回到「上一次的完整结果」。
 *
 * 用 `delete` 而不是赋空串：显示层取值的判据是「有没有 streaming 条目」，
 * 赋 '' 会让结果区立刻变空 —— 而重译时用户期望的是「旧译文先留着，新译文一到达就替换」。
 *
 * `revealedChars` 必须一起清：它是「这一轮增量展示到第几个字符」，
 * 留到下一轮会让新一轮的正文一上来就整段跳到上次的位置。
 */
function resetStreaming(task: AgentScreenshotTask) {
  if (!(task in streaming.value)) return
  const next = { ...streaming.value }
  delete next[task]
  streaming.value = next
  const nextRevealed = { ...revealedChars.value }
  delete nextRevealed[task]
  revealedChars.value = nextRevealed
  stopTypewriterIfIdle()
}

/**
 * 打字机节奏：每秒推进多少字符。
 *
 * ── 为什么不是固定速率 ──────────────────────────────────────────────────
 * 固定速率在两种极端下都不成立：
 *   - 积压很大（模型一口气吐完 2000+ 字）→ 按最低速率要演几十秒，用户早就想去复制了；
 *   - 积压很小（模型真的在慢慢思考着写）→ 按固定速率去追，反而会在模型停顿处「追空」，
 *     表现为「字先跳一段再等」。
 * 因此速率随积压线性增长（`MIN + 积压 × CATCHUP`，上限 MAX）：积压越大越快。
 * 积压接近 0 时（模型真在慢慢写）界面完全跟随模型，不做额外演出。
 *
 * ── 这组数字怎么定的 ────────────────────────────────────────────────────
 * 拿实测到达时间线（165~187 个分片）代入 `tickTypewriter` 的同一套算法做参数扫描，
 * 取「演出时长 / 模型送达跨度」落在 1.2~1.7 倍的一组 —— 既看得出逐字推进，
 * 又不会比模型慢太多（慢太多会让用户以为卡住了）：
 *   小选区（367 字 / 模型 0.83s）→ 演出约 1.4s（1.7 倍）
 *   整屏  （2207 字 / 模型 3.5s）→ 演出约 4.4s（1.27 倍）
 *   极短  （  80 字 / 模型 0.2s）→ 演出约 0.45s
 * 相对改动前「0.8 秒整段刷出」：现在是一眼可辨的逐字推进。
 */
const TYPEWRITER_MIN_CPS = 140
const TYPEWRITER_MAX_CPS = 1200
const TYPEWRITER_CATCHUP = 1.6

function typewriterRate(backlog: number) {
  return Math.min(TYPEWRITER_MAX_CPS, TYPEWRITER_MIN_CPS + backlog * TYPEWRITER_CATCHUP)
}

/** 打字机的 rAF 句柄与「上一次推进时刻」（用于按真实流逝时间算该吐多少字）。 */
let typewriterFrame: number | null = null
let typewriterLastAt = 0

/**
 * 推进一步打字机：把每个任务的展示游标按「流逝时间 × 当前速率」往前赶。
 *
 * 按**流逝时间**而不是「每帧固定加几个字」：掉帧时（面板置顶小窗、系统繁忙）
 * 固定加字会让演出明显变慢，按时间算则始终跟得上真实节奏。
 *
 * 单帧推进量做 `Math.max(1, …)` 兜底：极低速 + 极短帧间隔时四舍五入可能得到 0，
 * 那样游标会永远停在原地（看起来像卡死）。
 */
function tickTypewriter(now: number) {
  typewriterFrame = null
  const elapsed = typewriterLastAt ? Math.min(now - typewriterLastAt, 250) : 16
  typewriterLastAt = now

  const nextRevealed = { ...revealedChars.value }
  let changed = false
  let stillBusy = false

  for (const task of SCREENSHOT_TASKS) {
    const arrived = streaming.value[task]
    if (arrived === undefined) continue
    const shown = nextRevealed[task] ?? 0
    const backlog = arrived.length - shown
    if (backlog > 0) {
      const gain = Math.max(1, Math.round((typewriterRate(backlog) * elapsed) / 1000))
      nextRevealed[task] = Math.min(arrived.length, shown + gain)
      changed = true
      if (arrived.length - nextRevealed[task] > 0) stillBusy = true
    }
  }

  if (changed) revealedChars.value = nextRevealed
  if (stillBusy) {
    scheduleTypewriter()
    return
  }

  typewriterLastAt = 0
  // 演出结束：此时才把权威结果换上来（见 settleTypewriter）。
  for (const task of SCREENSHOT_TASKS) settleTypewriter(task)
}

function scheduleTypewriter() {
  if (typewriterFrame !== null) return
  if (typeof window.requestAnimationFrame !== 'function') {
    // 没有 rAF（测试环境 / 极旧内核）时退化成一次性落完：宁可不做打字机，
    // 也不能让结果区永远停在半句上。
    const arrived = { ...streaming.value }
    const done: Partial<Record<AgentScreenshotTask, number>> = {}
    for (const task of SCREENSHOT_TASKS) {
      if (arrived[task] !== undefined) done[task] = arrived[task].length
    }
    revealedChars.value = { ...revealedChars.value, ...done }
    return
  }
  typewriterFrame = window.requestAnimationFrame(tickTypewriter)
}

/** 停止打字机（没有 streaming 条目时无需继续跑帧）。 */
function stopTypewriterIfIdle() {
  const busy = SCREENSHOT_TASKS.some((task) => {
    const arrived = streaming.value[task]
    return arrived !== undefined && arrived.length > (revealedChars.value[task] ?? 0)
  })
  if (busy) return
  if (typewriterFrame !== null && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(typewriterFrame)
  }
  typewriterFrame = null
  typewriterLastAt = 0
}

/**
 * 演出结束、且该任务确实已经跑完时，收掉流式层，让结果区回到**权威结果**。
 *
 * 为什么不在这之前就换：`screenshot:task-result` 到的时刻与最后一批增量几乎同一瞬间
 *（实测正文整段只有 0.8 秒），若一到就覆盖，打字机立刻被整段文本顶掉 —— 等于白做。
 * 因此结果先存进 `results`（不当场展示），等展示游标追平「已到达」的长度后再换过来。
 *
 * 换过来时会有一处细微差异：流式过程中展示的是模型原始分片（尾部的 ``` 围栏只在
 * 最终结果里被去掉）。因此只有在**追平之后**才换，避免中途换文本造成正文跳变。
 */
function settleTypewriter(task: AgentScreenshotTask) {
  const arrived = streaming.value[task]
  if (arrived === undefined) return
  if ((revealedChars.value[task] ?? 0) < arrived.length) return
  // 任务仍在跑：后续还会有增量，不能收（收掉会让下一段增量从空字符串开始重演）。
  if (runningTask.value === task) return
  const nextStreaming = { ...streaming.value }
  delete nextStreaming[task]
  streaming.value = nextStreaming
  const nextRevealed = { ...revealedChars.value }
  delete nextRevealed[task]
  revealedChars.value = nextRevealed
}

/**
 * 标签页文案。`ask` 是需求新增的「问AI」入口（第二行、原「AI翻译」右侧）。
 *
 * 为什么不复用原来那两个「按钮进度文案」computed（AI翻译 → 翻译中…）：
 * 标签页名字是**位置**的名字，切过去之后进度由内容区里的提示行与标签上的小点表达。
 * 让标签自己改名会让人以为位置变了。
 */
function tabLabel(tab: AgentScreenshotTask) {
  if (tab === 'ocr') return t('screenshot.extractText')
  if (tab === 'ask') return t('screenshot.askTab')
  return t('screenshot.aiTranslate')
}

/**
 * 切到某个标签页。
 *
 * ── 为什么「切到翻译页时要有译文才跑」──────────────────────────────────
 * 点击标签页在语义上是「我要看这块内容」，不是「对当前材料再执行一次」。
 * 若切到「AI翻译」就无条件重跑一次，用户在翻译页 ↔ 问AI 页之间来回看时
 * 会反复触发请求（每次都要钱、要等）。
 *
 * 但仍有两种情形要在切换时补跑：
 *   - 「提取文字」：它是懒加载的（载荷不会自动跑它），第一次切过去必须跑一次，
 *     否则用户看到的是一个空块 —— 那是「点了没反应」；
 *   - 「AI翻译」且还没有译文（例如自动翻译失败 / 用户从问AI页切回来想再试一次）：
 *     这时不跑也一样是空块。已有译文则不重跑，保留原来那份。
 *
 * ── 再点一次当前页 = 重新执行 ─────────────────────────────────────────
 * 这是原来「点按钮重新翻译」的那个用法，改成标签页之后不能丢：用户点自己已经站在的
 * 那个标签，本意只能是「再来一次」（换语言由下拉框负责，那条路走 watch 自动重译）。
 * 问AI 页例外：它的「再来一次」要靠发送按钮，而且这里也不该替他重发上一条问题。
 */
function selectTab(tab: AgentScreenshotTask) {
  const wasActive = activeTab.value === tab
  if (!wasActive) {
    activeTab.value = tab
    // 切页时收起语言列表：它是「这份译文的方向」，切到别的页还开着会很怪。
    languageMenuOpen.value = false
  }

  if (tab === 'ask') {
    /*
     * 注入原文（需求：「点击后，自动注入原文内容，但是用户可以继续修改」）。
     * 放在切换时而不是载荷到达时：用户可能根本不打开这个页，提前填没有意义；
     * 而且填得太早（面板刚出现）会让「输入框里已经有字」这件事看起来像是别人的草稿。
     * 已经在问AI页时（重复点击）不再注入 —— 那会把用户正在写的问题顶掉，
     * 但仍然把焦点还回输入框（用户刚点了标签，焦点从按钮上掉了）。
     */
    if (!wasActive) {
      injectAskSource()
      // 从别的页切回来时不要把上一轮的放大预览又弹出来：那一层是「我刚才正看着的图」，
      // 跨页保留会让用户以为卡片自己打开了一张图。重复点击当前页时不动它（那是「不关」）。
      previewIndex.value = null
      // 截图来源没有现成文字：这时「原文」要现识别（见 ensureAskSource）。
      ensureAskSource()
    }
    void nextTick(() => focusAskInput())
    return
  }

  if (!hasInput.value || runningTask.value) return
  /*
   * 切到「还没结果」的页，或点自己已经在的那一页（= 再来一次），才发请求。
   * 已有结果时不重跑：用户只是在两个页之间来回看，重复请求既费钱又要重新等。
   */
  if (!displayTextFor(tab) || wasActive) void runTask(tab)
}

/** 把焦点放进「问AI」输入框，并把光标停在文末（预填的原文之后）。 */
function focusAskInput() {
  const element = askTextareaRef.value
  if (!element) return
  element.focus()
  const end = element.value.length
  try {
    element.setSelectionRange(end, end)
  } catch {
    // 极少数情况下（元素刚被移除）会抛错，忽略即可：焦点已在输入框里。
  }
}

/**
 * 「问AI」页的输入框要注入什么。
 *
 * 优先级：划词原文（`originalText`）→ 截图识别出的文字（OCR 结果）→ 空。
 *
 * ── 为什么截图来源也要注入 ─────────────────────────────────────────────
 * 需求说的是「自动注入原文内容」。截图来源没有「划词原文」这种现成文本，但它有一份
 * 等价材料：OCR 出来的文字（用户点过「提取文字」时才有）。
 * **不**注入译文：译文已经不是「原文」了，拿一段中文译文去问「这是什么意思」没有意义。
 * 两者都没有（截图刚打开、还没识别）时留空 —— 这时图本身就是上下文（见 askAttached），
 * 硬塞一段占位符只会让模型与用户都困惑。
 *
 * 注意「还没有 OCR 结果」不等于「永远没有」：截图来源切到这一页时会自动补跑一次识别，
 * 结果到了再由 watch 回填进来（见 ensureAskSource）。
 */
function injectAskSource() {
  if (askInput.value.trim()) return
  const text = originalText.value || (results.value.ocr ?? '').trim()
  if (!text) return
  askInput.value = text
  /*
   * 回填时输入框可能正被聚焦（用户在问AI 页等着）：程序赋值会把光标留在开头，
   * 用户接着打字就会写在那段原文前面 —— 那不是「往后补一句」的意思。
   * 只在它确实是焦点时才动光标，否则会把焦点从用户刚点的别处抢回来。
   */
  const element = askTextareaRef.value
  if (element && document.activeElement === element) {
    const end = element.value.length
    try {
      element.setSelectionRange(end, end)
    } catch {
      // 元素刚被移除时会抛错，忽略：下次聚焦时 focusAskInput 会重新放到文末。
    }
  }
}

/**
 * 本次载荷是否已经为「问AI」页自动补跑过识别。
 *
 * 用普通变量而不是 ref：它只影响控制流（避免重复请求），不该参与渲染。
 * 每次新载荷到达时复位（见 onRequest）。
 */
let askSourceAutoRequested = false

/**
 * 确保「问AI」页的输入框里有原文可以改（需求：「点击后，自动注入原文内容」）。
 *
 * ── 为什么截图来源需要这一步 ───────────────────────────────────────────
 * 划词的原文随载荷就来了，`injectAskSource()` 一次填好。截图没有文字，它那份「原文」
 * 只存在于图里的像素上 —— 而识别（`runTask('ocr')`）此前是**纯手动**的：用户不点
 * 「提取文字」就永远没有文字。于是「截图翻译 → 问AI」切过去看到的是一个空输入框，
 * 与「自动注入原文」正好相反。这里补上那一次识别。
 *
 * ── 三条不触发的情形 ───────────────────────────────────────────────────
 *   - 划词来源：原文已经在输入框里了；
 *   - 输入框已有内容（用户自己在写，或上一次已注入）：不能覆盖用户正在写的问题，
 *     同时也把这次标记为「处理过」，免得用户清空输入框后又被填回来；
 *   - 已经为这次载荷处理过一次（`askSourceAutoRequested`）：用户在问AI 页与别的页之间
 *     来回切时不该每次都重跑一次识别。
 *
 * ── 为什么在「有任务在跑」时直接返回（而不是排队 ─ 但由 watch 补上）────────
 * `runningTask` 是单值，翻译正在进行时再发一次识别会让两个任务的 loading / 打字机互相
 * 干扰（见 runTask 的 finally）。因此这里只在空闲时发；翻译跑完那一刻由下面的
 * `watch(runningTask)` 再调一次 —— 用户不需要做任何事，输入框自己就填上了。
 */
function ensureAskSource() {
  if (isSelectionMode.value) return
  /*
   * 一张图只自动处理一次：否则用户发完问题、把输入框清空之后，`watch(runningTask)`
   * 会在回答完成那一刻再填一次「原文」进来（那是他刚删掉的东西，会莫名其妙地回来）。
   */
  if (askSourceAutoRequested) return
  if (askInput.value.trim()) {
    // 用户自己在写（或上一次已注入）：这次不再动输入框，也别再花一次识别请求。
    askSourceAutoRequested = true
    return
  }
  if ((results.value.ocr ?? '').trim()) {
    // 识别结果已经在手（用户点过「提取文字」）：直接填，不必再花一次请求。
    askSourceAutoRequested = true
    injectAskSource()
    return
  }
  // 别的任务在跑：等它跑完由 `watch(runningTask)` 补这一次（见下面的说明）。
  if (runningTask.value) return
  askSourceAutoRequested = true
  void runTask('ocr')
}

/**
 * 识别结果到达后回填到「问AI」输入框。
 *
 * 只在「用户还站在问AI 页、且输入框仍然是空的」时填：
 * 已经打了字说明他在写自己的问题，任何自动填入都会把它顶掉。
 * 走到这里时 `injectAskSource()` 内部那句 `if (askInput.value.trim()) return` 就是这层保护。
 *
 * 只盯 `ocr` 这一条：问AI 自己的回答也会落在 `results` 里，若按整个对象监听，
 * 用户发完问题、把输入框清空后，回答一到就会把一段「原文」塞回输入框。
 */
watch(() => results.value.ocr, () => {
  if (activeTab.value !== 'ask') return
  if (askInput.value.trim()) return
  injectAskSource()
})

/**
 * 翻译跑完、面板空闲下来的那一刻补跑「自动识别」。
 *
 * 与 `ensureAskSource` 里的 `runningTask` 判断配对：那一条负责「现在就能跑就现在跑」，
 * 这一条负责「刚才被占用，现在轮到了」。`activeTab` 必须仍是问AI 页 —— 用户切走了就
 * 不该为了别人的页面花一次模型调用。
 */
watch(runningTask, (current) => {
  if (current) return
  if (activeTab.value !== 'ask') return
  /*
   * 刚被用户停掉这一次问答：不要顺手补跑识别。
   *
   * 「能跑就现在跑」那条逻辑是为「截图打开时自动翻译占着位、等它跑完补一次识别」设计的。
   * 而停止也是从这个 watcher 的路口经过的（`runningTask` 变成 null）—— 不挡住的话，
   * 用户点了停止，紧接着输入框下面出现「正在识别图中的文字…」，等于「我刚停了一件事，
   * 它自己又起了一件」。
   */
  if (askStopped.value) return
  ensureAskSource()
})

/**
 * 「问AI」发送按钮的可用条件。
 *
 * 判据里包含 `runningTask`（而不是「只看自己这页在不在跑」）：面板一次只跑一个任务
 *（`runningTask` 是单值），截图打开时会自动跑一次翻译，那几秒里点「发送」若看起来可点
 * 却什么都不发生，用户只会以为按钮坏了。因此这里直接禁用 —— 等译文出完（约 2s）就能发。
 */
const canSendAsk = computed(() => Boolean(askInput.value.trim()) && !runningTask.value)

/**
 * 用户是否刚刚按下了「停止」（用于提示行显示「已停止生成」）。
 *
 * 不直接把 `AgentErrors.ABORTED` 塞进 `errorMessage`：停止是用户自己发起的**正常收尾**，
 * 用红色错误行表达会让人以为服务坏了。这里单独一个状态，提示行走中性文案。
 */
const askStopped = ref(false)
/**
 * 停止时是否留下了可用的半截回答（决定提示行说「已停止生成」还是「以上是已写出的部分」）。
 *
 * 单独一个标记而不是「看 results.ask 在不在」：连问第二次时 `results.ask` 里本来就是
 * 上一条回答（见 submitAsk），那个判据会把「这次一个字都没写出来」误报成有半截。
 */
const askStoppedWithPartial = ref(false)

/** 停止请求是否正在路上：防止连点（连点会重复发中止，也没有任何额外效果）。 */
const stoppingAsk = ref(false)

/**
 * 当前这一问的 runId（发起时的那一份）。
 *
 * 不能直接用 `request.value?.runId`：面板会被复用成新的一次截图，那时 `request`
 * 已经指向新的一次，而正在跑的仍是上一问 —— 拿新 runId 去停，主进程会找不到任务
 * （返回 false），用户点了停止却什么都没发生。
 */
const askRunId = ref<string | undefined>(undefined)

/**
 * 停止正在跑的这一问。
 *
 * ── 为什么只是「发一个中止信号」而不在这里改状态 ─────────────────────────
 * 真正收尾的位置是 `submitAsk` 的 catch/finally：那边才知道「已经收到了多少正文」，
 * 也只有那边能保证 `runningTask` 一定被清掉。
 *
 * ── 「已停止」标记为什么只由 catch 置 ─────────────────────────────────────
 * 有一个很窄的窗口：模型刚好答完、`runAskTask` 已 resolve，但 IPC 的 `finally`
 * 还没来得及把 controller 从 map 里删掉 —— 此时 `abortTask` 仍返回 true，
 * 而这一次问答其实会**成功**收尾。这里若置标记，一条完整回答下面就会挂一句
 * 「已停止生成」。catch 是唯一「确定真的被打断」的地方。
 */
async function stopAsk() {
  if (runningTask.value !== 'ask' || stoppingAsk.value) return
  stoppingAsk.value = true
  try {
    await bridge.screenshot.abortTask('ask', askRunId.value)
  } catch {
    // 通道本身失败（理论上不该发生）：当作没停成，界面保持「回答中」。
  } finally {
    stoppingAsk.value = false
  }
}

/**
 * 发送一个问题给模型（临时询问，不记录）。
 *
 * 与 `runTask` 分开的原因：那个函数围绕「材料 → 固定变换」设计（会拼 targetLanguage、
 * 会走 encodeForModel 压图），而这里的输入是**用户的文字**，图只是可选上下文。
 * 硬塞进 `runTask` 会让它内部到处是 `if (task === 'ask')` 的分支。
 */
async function submitAsk() {
  const source = request.value
  const question = askInput.value.trim()
  if (runningTask.value || !question) return

  /*
   * `runId` 取当前载荷：它只用于「结果回推时配对」，没有载荷时（理论上不该发生）
   * 就退化成不带 runId —— 渲染层的事件过滤在两侧都为空时视为匹配，问答照样能落地。
   * 停止按钮也用它来定位主进程里的那条任务（见 stopAsk），因此必须是**发起时**的
   * 那一份：中途面板被复用成新截图时，不能拿新 runId 去停旧任务。
   */
  const taskRunId = source?.runId
  askRunId.value = taskRunId
  runningTask.value = 'ask'
  errorMessage.value = ''
  askStopped.value = false
  askStoppedWithPartial.value = false
  copiedTask.value = null
  // 上一轮的工具活动提示不能留到这一轮：否则新问题一发出就显示「正在执行 run_command…」。
  activeTool.value = ''
  // 清掉上一轮回答的流式残留，让这一轮从空开始演（`results` 不动：旧回答留到新内容到达）。
  resetStreaming('ask')
  try {
    /**
     * 发出去的图 = 附件列表里的全部图片，按卡片上显示的顺序。
     *
     * ── 为什么不再区分「粘贴图优先」────────────────────────────────────────
     * 单图时代列表里只有一个位置，粘贴一张必然替换掉本次截图，于是「以粘贴这张为准」
     * 是唯一可行的解释。多图之后这个解释不再成立：用户截了一张报错、又贴了一张相关
     * 日志，两张都该发出去。**卡片上显示几张，就发几张** —— 这是用户唯一能验证的口径，
     * 也避免「缩略图有 3 张、实际只发了 2 张」这种无从排查的差异。
     *
     * ── 每一张都要压体积（长边 ≤1600 + JPEG）──────────────────────────────
     * 粘贴图是剪贴板里的**原尺寸 PNG**：一张 Retina 整屏截图 base64 后能到 7MB，
     * 直接上传会把这次「随手问一句」拖成十几秒；贴三张就是三倍。
     * 本次截图那张复用已经解码好的隐藏 img（`encodeForModel`），省一次完整解码。
     *
     * 串行压缩（`for await`）而不是 `Promise.all`：解一张图就要一次性分配一份
     * 全尺寸位图，几张 Retina 截图同时解会在面板窗口里顶出一个很高的瞬时内存峰值，
     * 而这几张图的压缩总耗时本来就是几百毫秒量级，串行带来的差别感知不到。
     */
    const images: string[] = []
    for (const item of askImages.value) {
      const compressed = item.fromScreenshot && !isSelectionMode.value
        ? await encodeForModel()
        : await compressImageDataUrl(item.src)
      // 压缩失败（解析不出尺寸）时会退回原图；连原图都为空才跳过这张。
      if (compressed) images.push(compressed)
    }
    const result = await bridge.screenshot.runTask(
      'ask',
      images[0] ?? '',
      taskRunId,
      undefined,
      question,
      // 第二张起单独传：`dataUrl` 保持「主图」的原语义，已有的调用方与主进程
      // 单图分支都不必改；多出来的那些只在这一条链路上使用。
      images.slice(1),
    )
    if (request.value?.runId === (result.runId ?? taskRunId)) {
      results.value = { ...results.value, ask: result.text }
    }
  } catch (error) {
    /*
     * 用户点了「停止」：`ABORTED` 走正常收尾，不进错误行。
     *
     * ── 为什么保留已收到的前半段 ────────────────────────────────────────────
     * 停止时流里往往已经有一两百字了（长回答尤其如此）。全部清掉等于「我停了它，
     * 顺便把已经看到的内容也收了」—— 用户想停的是继续消耗，不是丢掉结果。
     * 因此这里把已有的流式增量落到 `results.ask`，让它留下来可复制，
     * 只把 `askStopped` 标上，提示行说一句「已停止生成」。
     *
     * ── 为什么**不**清流式层（只在完全没内容时清）──────────────────────────
     * 打字机可能正演到一半（模型一口气吐完、界面还在追）。清掉会让已经显示出来的
     * 那半段突然消失，然后被 `results` 里同一段文本重新顶上来 —— 视觉上就是闪一下。
     * 留着它，演完后 `settleTypewriter` 自然回退到 `results.ask`（内容相同）。
     */
    const message = error instanceof Error ? error.message : String(error)
    const aborted = message === AgentErrors.ABORTED
      || message.includes(AgentErrors.ABORTED)
    if (aborted) {
      /*
       * 先让「停止前的最后一批增量」落地再取半段文本。
       *
       * 主进程在抛错前会 flush 一次进度缓冲（见 handlers/screenshot.ts），但那条事件与
       * 本次 `invoke` 的失败回执是两条独立的 IPC 消息。理论上同一条管道是 FIFO，
       * 但这里多等一拍的成本几乎为零（用户刚点完停止，本来就有一个收尾的空档），
       * 而漏掉最后一个分片的代价是「停止后少了最后几个字」——那是最不该丢的位置。
       * 中止之后主进程不会再产生任何增量，因此这一次等待不会与后续事件抢顺序。
       */
      await new Promise<void>((resolve) => setTimeout(resolve, 60))
      const partial = streaming.value.ask ?? ''
      if (partial.trim()) {
        results.value = { ...results.value, ask: partial }
        askStoppedWithPartial.value = true
        /*
         * 把打字机的展示游标直接推到已到达的末尾（而不是留给 rAF 慢慢追）。
         *
         * 用户点了停止，看到的字还在继续往外冒是最糟的反馈 —— 那读起来像「停止没生效」。
         * 推平之后 `finally` 里的 `settleTypewriter` 立刻收掉流式层，界面换到
         * `results.ask`（内容与 partial 完全相同），视觉上就停在这一刻。
         */
        revealedChars.value = { ...revealedChars.value, ask: partial.length }
      } else {
        resetStreaming('ask')
      }
      askStopped.value = true
    } else {
      resetStreaming('ask')
      errorMessage.value = translateError(i18n, message)
    }
  } finally {
    if (runningTask.value === 'ask') runningTask.value = null
    // 回答结束（成功或失败）都要清掉工具提示：失败时留着「正在执行 run_command…」
    // 会与错误行同时显示，看起来像还在跑。
    activeTool.value = ''
    settleTypewriter('ask')
  }
}

/**
 * 「问AI」输入框的键盘：Enter 发送，Shift+Enter 换行。
 *
 * 与全局 Esc 关闭不冲突（那个只在 key === 'Escape' 时动作）；
 * 输入法组字期间（`isComposing`）必须放过 Enter —— 否则中文输入法里「选词确认」
 * 会被当成发送，用户刚打的字连同一次请求一起飞出去。
 */
function onAskKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey) return
  // 输入法组字期间必须放过 Enter：否则中文输入法里「选词确认」会被当成发送，
  // 用户刚打的字连同一次请求一起飞出去。
  if (event.isComposing) return
  /*
   * 发不出去（还没输入 / 别的任务在跑）时**不** preventDefault：
   * 那样回车会变成「什么也不发生」，用户会以为输入框坏了。让它照常换行，
   * 用户至少能继续写；发送按钮的禁用态也在说明原因。
   */
  if (!canSendAsk.value) return
  event.preventDefault()
  void submitAsk()
}

/**
 * 结果区标题。
 *
 * 翻译结果在标题后带上目标语言（「AI 翻译结果 · 中文简体」）：一眼确认这次译的是哪个
 * 方向。「自动选择」没有可展示的语言名（方向由内容决定），退回原名。
 *
 * 语言名优先取 `translateResultLanguageKey`（`runTask` 在**请求发出时**记下的那个语言，
 * 而不是「返回时的下拉框值」）。没记录时只在**没有正在跑的翻译**的情况下退回下拉框
 * 当前值 —— 有翻译在飞时退回下拉框会撒谎：用户中途改了语言，而结果其实是旧语言译的，
 * 此时标题宁可只写「AI 翻译结果」，也不写一个可能错的语言名。
 *
 * 用方法而不是 computed：`v-for` 里每个任务都要算一次，computed 只适合单值。
 */
function resultTitle(task: AgentScreenshotTask) {
  if (task === 'ocr') return t('screenshot.resultOcr')
  if (task === 'ask') return t('screenshot.resultAsk')
  const key = translateResultLanguageKey.value
    || (runningTask.value ? '' : languageKeyFor(targetLanguage.value))
  return key
    ? `${t('screenshot.resultTranslate')} · ${t(key)}`
    : t('screenshot.resultTranslate')
}

/**
 * 操作区下方的提示语：跑任务时说「正在…」，否则说「译文会自动出现…」。
 *
 * 为什么不再用「有没有结果」来判断：结果区现在**始终**有翻译块（见 visibleResults），
 * 「没结果就不提示」那个条件永远不会成立，会把 idle 提示永远藏起来。
 */
const hintText = computed(() => {
  /*
   * 问AI 页的提示语与别的页不同，且**优先于** `runningTask` 的判断：
   * 那个分支说的是「正在识别文字并翻译」，用在问答上明显不对（用户在问AI 页时
   * 正在进行的是「回答中」，那件事已经写在发送按钮上了，这里只保留「不记录」这句）。
   *
   * 为什么要常驻这句：这个页的输入框与主界面的 Agent 输入框长得几乎一样，
   * 用户会默认「问过的东西也进了会话历史」。而需求明确要求不记录 ——
   * 把这件事明说，才不会有人回头去会话里翻那条问答。
   */
  if (activeTab.value === 'ask') {
    /*
     * 截图来源切到这一页时会自动补跑一次识别、把图里的文字填进输入框（见 ensureAskSource）。
     * 那几秒里必须说明正在做什么：否则用户看到的是一个空输入框 + 一个空标签页，
     * 只会以为「点了没反应」。
     * 提示语优先于 `runningTask` 那句通用文案（「正在识别文字并翻译」用在问答上不对）。
     */
    if (runningTask.value === 'ocr') return t('screenshot.askPreparing')
    /*
     * 回答还没开始吐字（模型可能先去联网查天气/新闻，或者正在跑工具轮）时，
     * 结果区是空的 —— 用户会以为「发送没生效」。这里说明正在查。
     *
     * 判据用 `streaming.ask` 而不是 `displayTextFor('ask')`：后者在连问第二次时
     * 仍指向上一条回答（`results.ask` 是故意留着的，见 submitAsk），会让这句提示
     * 永远不出现。
     */
    if (runningTask.value === 'ask' && streaming.value.ask === undefined) {
      /*
       * 正在跑工具：说出具体在做什么（读文件 / 跑命令 / 搜网页）。
       * 比统一的「正在查询…」准确 —— 工具集现在与主 Agent 一致，跑的未必是搜索。
       */
      if (activeTool.value) return t('screenshot.askRunningTool', { tool: activeTool.value })
      return t('screenshot.askSearching')
    }
    /*
     * 刚刚被用户停掉：说清楚「停在哪」。
     * 这句话放在「不记录」那句之前 —— 停止是这个瞬间最需要被确认的事实，
     * 而「不会记入会话」是常驻信息，任何时候都能看到。
     */
    if (askStopped.value) {
      return askStoppedWithPartial.value
        ? t('screenshot.askStoppedPartial')
        : t('screenshot.askStopped')
    }
    return t('screenshot.askHint')
  }
  if (runningTask.value) return t('screenshot.hintWorking')
  if (displayTextFor('translate') || displayTextFor('ocr')) return ''
  // 划词模式没有「提取文字」按钮，不能沿用那句「也可以点上方按钮提取原文字」。
  return t(isSelectionMode.value ? 'screenshot.hintIdleSelection' : 'screenshot.hintIdle')
})

/**
 * 划词模式下，卡片顶部那一段「原文预览」（截图模式恒为空串，不渲染）。
 *
 * 为什么要显示原文：划词翻译的输入来自别的应用，用户按完快捷键后视线已经移到卡片上，
 * 卡片里若只有「AI 翻译结果 · 中文简体」和一段译文，他没有任何办法确认这次翻译的是
 * 刚才那段文字（尤其连按两次、或选区被别的应用改过时）。
 *
 * 这里刻意也允许选中：用户常常要「原文对照着看」，能直接选一半复制走最省事。
 */
const selectionPreview = computed(() => (isSelectionMode.value ? originalText.value : ''))

/**
 * 截图模式下，卡片里要展示的「截图内容」（划词模式恒为空串，不渲染）。
 *
 * ── 为什么要显示（需求 2026-10-23：「截图翻译，把截图内容显示出来」）──────
 * 这张卡片此前从头到尾都没有那块像素：用户框完一块屏幕，看到的只有「AI 翻译结果」
 * 和一段译文，没有任何东西能确认「刚才框的是不是这块」。译文一旦认错（框到相邻的
 * 另一行、或框进去一段无关的报错），界面上没有任何线索可对照。
 *
 * 图本来就一直躺在 DOM 里（`.screenshot-source`，零尺寸 + 透明，见那里的说明），
 * 但它的唯一用途是给编码读像素。这里另起一个**可见**的 `<img>`，而不是把那个源图
 * 改成可见：源图必须在任何标签页下都存在（问AI 页也要用它压体积，见 encodeForModel），
 * 而可见的这块在问AI 页要收起来 —— 那里已经有附件缩略图，两份重复只会把输入区顶下去。
 *
 * 高度封顶（见 `.screenshot-shot-image`）：卡片是小窗口，一整屏的长截图若按原比例
 * 铺满，译文会被挤到看不见的地方；封顶后按 `object-fit: contain` 等比缩放，
 * 至少能认出「框的是哪一块」，要读细节点「展开」（见 shotExpanded）。
 */
const shotPreview = computed(() => (isSelectionMode.value ? '' : (request.value?.dataUrl ?? '')))

/**
 * 「截图内容」是否已展开成大图（点一下缩小、再点一下收起）。
 *
 * 与问AI 页的 `previewIndex` 同一套思路，但这里是**单图**，所以用布尔量而不是下标：
 * 截图来源永远只有一张图，多张那种情况只在问AI 页（粘贴的图）出现。
 *
 * 为什么不直接给一个大高度了事：卡片窗口最高 560px（PANEL_MAX_HEIGHT），
 * 常驻大图会把译文挤到必须滚动才看得到，而来这张卡片的目的是看译文。
 * 默认小图（7rem）足以确认「框的对不对」，想读细节再点开。
 */
const shotExpanded = ref(false)
/** 「截图内容」块的元素引用：展开后需要把它滚进视野（见 toggleShotExpanded）。 */
const shotBlockElement = ref<HTMLElement | null>(null)
function toggleShotExpanded() {
  shotExpanded.value = !shotExpanded.value
  if (!shotExpanded.value) return
  /*
   * 展开后滚进视野：卡片可能已经贴着窗口高度上限（长译文很常见），
   * 此时变高的图片会有一部分落在可视区之外 —— 用户点了一下「展开」，却看不到它变高。
   */
  void nextTick(() => {
    shotBlockElement.value?.scrollIntoView({ block: 'nearest' })
  })
}

/**
 * 划词模式下取词失败的原因文案（成功时为空串）。
 *
 * 四种 failure 给的是**不同的人该做的下一步**：
 *   - no-permission → 去系统设置勾选辅助功能（面板里给一个直达按钮）；
 *   - no-selection  → 先选中文字再按 ⌥F；
 *   - key-held      → ⌥ 按着没松，松开再按一次；
 *   - failed        → 重试。
 * 直接显示在错误行里（与任务失败同一处），不另开提示通道 —— 卡片只有这么大。
 */
const selectionFailureText = computed(() => {
  if (!isSelectionMode.value || originalText.value) return ''
  switch (request.value?.selectionFailure) {
    case 'no-permission':
      return t('screenshot.selectionNoPermission')
    case 'key-held':
      return t('screenshot.selectionKeyHeld')
    case 'failed':
      return t('screenshot.selectionFailed')
    case 'no-selection':
    default:
      return t('screenshot.selectionNoSelection')
  }
})

/** 取词失败里唯一「有救」的那一种：缺权限，给用户一个直达系统设置的入口。 */
const showPermissionShortcut = computed(
  () => isSelectionMode.value && !originalText.value && request.value?.selectionFailure === 'no-permission',
)

function openSelectionPermission() {
  void bridge.screenshot.openSelectionPermission()
}

/**
 * 真正发给模型的图：按「长边 ≤ CROP_MAX_EDGE」压体积并转 JPEG。
 *
 * 缩放放在**同一张 canvas 的一次 drawImage 里**完成（源矩形 → 目标矩形尺寸不同即缩放），
 * 而不是「先裁出原尺寸、再缩一遍」：后者会多一次全尺寸像素的拷贝与一次额外的画布分配，
 * 而这条链路本身就是要提速的。
 *
 * `readyImage` 是已经解码好的元素（截图链路的隐藏 img）；不传时按 dataUrl 现解一张，
 * 供「问AI」页里用户粘贴进来的图片使用（那张图没有常驻 DOM 元素）。
 */
async function compressImageDataUrl(dataUrl: string, readyImage?: HTMLImageElement | null): Promise<string> {
  if (!dataUrl) return ''

  let image = readyImage ?? null
  if (!image) {
    // 粘贴进来的图片：现造一个 Image 解码。解码失败时退回原图（宁可发大的，也不发空图）。
    image = new Image()
    image.src = dataUrl
  }
  // 图片还没解码完时 drawImage 会得到空白：显式等待，避免把黑图发给模型。
  if (!image.complete) {
    await image.decode().catch(() => undefined)
  }
  if (!image.naturalWidth) return dataUrl

  const sourceWidth = image.naturalWidth
  const sourceHeight = image.naturalHeight
  // 只缩不放：选区本来就比上限小时保持原样，避免把清晰的小图插值糊掉。
  const scale = Math.min(1, CROP_MAX_EDGE / Math.max(sourceWidth, sourceHeight))
  const targetWidth = Math.max(1, Math.round(sourceWidth * scale))
  const targetHeight = Math.max(1, Math.round(sourceHeight * scale))
  // 尺寸已经是目标尺寸（小图）且无需转码时，直接回原图，省一次全像素重绘。
  if (scale === 1 && jpegEncodingSupported === false) return dataUrl

  const canvas = document.createElement('canvas')
  canvas.width = targetWidth
  canvas.height = targetHeight
  const context = canvas.getContext('2d')
  if (!context) return dataUrl

  // JPEG 没有透明通道：不铺白底时，透明像素会被编码成黑色，截图里带透明的区域会变脏。
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, targetWidth, targetHeight)
  // 缩小时开平滑（缩小本来就需要抗锯齿）；不放大，所以不用担心糊。
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(image, 0, 0, sourceWidth, sourceHeight, 0, 0, targetWidth, targetHeight)

  if (supportsJpegEncoding()) {
    const jpeg = canvas.toDataURL('image/jpeg', CROP_JPEG_QUALITY)
    // 兜底：万一 JPEG 分支返回了空图，宁可回退到无损 PNG，也不能把空图发给模型。
    if (jpeg.startsWith('data:image/jpeg') && jpeg.length > 128) return jpeg
  }
  return canvas.toDataURL('image/png')
}

/** 截图链路专用入口：用常驻的那张隐藏 img 当已解码源。 */
async function encodeForModel(): Promise<string> {
  const source = request.value
  if (!source) throw new Error(AgentErrors.SCREENSHOT_FAILED)
  return compressImageDataUrl(source.dataUrl, imageElement.value)
}

/**
 * 跑一次识别 / 翻译。
 *
 * `runId` 取自本次截图载荷：结果回推时靠它判断「这条结果属不属于当前这一张图」。
 *
 * 翻译时把当前选中的目标语言一起带给主进程：主进程只负责按语言名拼提示词，
 * 「用户选了什么」这件事只有渲染层知道。
 */
async function runTask(task: AgentScreenshotTask) {
  const source = request.value
  /*
   * 「问AI」不走这条路：它的输入是用户在输入框里写的问题，而不是「当前材料」本身
   * （见 submitAsk）。这里显式挡住，避免将来有人从别处调 `runTask('ask')` 时
   * 误把原文当成问题发出去。
   */
  if (task === 'ask') return
  // 没有输入（划词取词失败 / 图还没到）时不发请求：主进程只会返回一个「内容为空」的错误。
  if (!source || runningTask.value || !hasInput.value) return
  const taskRunId = source.runId
  // 本次请求就该用这个语言：中途用户再改下拉框，也不会改变这次请求的语义。
  const requestedLanguage = targetLanguage.value
  runningTask.value = task
  errorMessage.value = ''
  copiedTask.value = null
  /*
   * 清掉本任务上一次的流式残留：本次要么重新流一遍（增量会覆盖显示），
   * 要么失败（此时该退回上一次的完整结果，而不是留一段半截的旧增量挂着）。
   * 放在这里而不是 finally 里，是为了让「重译刚开始」这一刻界面仍是上一版译文 ——
   * 清的是增量缓存，不是 results。
   */
  resetStreaming(task)
  try {
    /*
     * 划词模式下没有图：直接把主进程读到的选中文字当输入。
     * `encodeForModel()` 对空 `dataUrl` 只会退回空串，因此这里必须显式分支，
     * 否则会把一张「不存在的图」发给模型。
     */
    const dataUrl = isSelectionMode.value ? '' : await encodeForModel()
    // 结果既有返回值、也走事件回推；这里用返回值即可（事件路径服务于「面板重开」场景）。
    const result = await bridge.screenshot.runTask(
      task,
      dataUrl,
      taskRunId,
      task === 'translate' ? requestedLanguage : undefined,
      // 划词来源的原文随请求带上：主进程据此走纯文本任务（见 runSelectionTask）。
      isSelectionMode.value ? originalText.value : undefined,
    )
    if (request.value?.runId === (result.runId ?? taskRunId)) {
      /*
       * 结果只**落库**、不当场展示：`screenshot:task-result` 与最后一批增量几乎同时到达
       *（实测正文整段只有 0.8 秒），此刻若直接覆盖，打字机刚演到一半就被整段文本顶掉。
       * 因此这里只写进 `results`，展示仍由打字机按 `streaming` 推进；等展示游标追平后
       * 由 settleTypewriter 把权威文本换上来（那时才做去壳 / 去尾部围栏的收尾）。
       */
      results.value = { ...results.value, [result.task]: result.text }
      // 标题跟着「这份译文实际用的语言」走，而不是跟着下拉框当前值。
      if (result.task === 'translate') {
        translateResultLanguageKey.value = languageKeyFor(requestedLanguage)
      }
    }
  } catch (error) {
    /*
     * 失败时立刻清增量（而不是让打字机把半截演完）：主进程在抛错前已经把缓冲区发了出来，
     * 半截译文留在结果区会让人以为「这就是结果」。清掉后退回上一次的完整结果（或空），
     * 错误行则给出真正的失败原因。
     */
    resetStreaming(task)
    const message = error instanceof Error ? error.message : String(error)
    errorMessage.value = translateError(i18n, message)
  } finally {
    // 只有「当前这次」跑完才清 loading：否则连按时旧请求结束会把新请求的进度抹掉。
    if (runningTask.value === task) runningTask.value = null
    /*
     * 收尾判定放在清 loading **之后**：settleTypewriter 要求「任务已不在跑」才肯收掉
     * 流式层（跑着的时候收掉，下一段增量会从空字符串重新演一遍）。
     * 这一句兜的是「打字机先演完、结果后到」这种极短文本的情形 —— 那时 tick 循环已经停了，
     * 没有它就只能等下一次增量才会有人来收尾（等于永远收不掉）。
     */
    settleTypewriter(task)
    /*
     * 补偿「任务在跑时用户又换了语言」：清掉 loading 之后再跑一次，这次一定拿得到最新选择。
     * 放在 finally 里（而不是 then / catch 里）是为了让**上一次失败**也照样补跑 ——
     * 用户在这时改语言，本意就是「换一种试法」，不该因为上一轮报错而静默吞掉。
     * 补跑只会发生一次（标记随即清零），不存在失败重试的死循环。
     */
    if (retranslatePending && request.value?.runId === taskRunId) {
      retranslatePending = false
      void runTask('translate')
    }
  }
}

/**
 * 换目标语言后立即按新语言重译一次。
 *
 * 为什么不是「等用户再点一次翻译」：语言下拉框就摆在译文上方，用户改它的唯一理由
 * 就是「这段译文不是我要的语言」。此时让他再点一次按钮属于多余动作，而且很容易
 * 误以为「改了语言没生效」。
 *
 * 三种走向：
 *   - 任务在跑：只有在「与译文有关」时才记标记，跑完按最新选择补一次
 *     —— 正在跑翻译（首次自动翻译或上一次重译）时必然要补，否则会出现
 *     「用户明明选了日语，拿到的却是中文」；正在跑「提取文字」时，若已有译文也要补，
 *     若还没有译文则什么都不用做（等下次翻译自然用新语言）；
 *   - 空闲且有译文（或上一轮报错）→ 立刻重译 / 重试；
 *   - 空闲、没有译文也没报错（用户还没触发过翻译）→ 不动，等他点按钮或 `autoRun`。
 *
 * 重译期间旧译文要留着（这里是 `results` 不删、只是被新结果覆盖），
 * 界面因此不会先空掉再回来。
 */
watch(targetLanguage, (next, previous) => {
  if (next === previous) return
  if (!request.value) return
  if (runningTask.value) {
    if (runningTask.value === 'translate' || results.value.translate) retranslatePending = true
    return
  }
  if (!results.value.translate && !errorMessage.value) return
  void runTask('translate')
})

/**
 * 把**这张截图**（原图，不是译文）复制进系统剪贴板。
 *
 * 为什么要这个按钮：这个面板的典型用法是「截一块看不懂的文字 → 得到译文」，
 * 但紧接着常常还要把这块图本身贴到别处（发给同事、贴进笔记、写进 issue）。
 * 此前只能手动再截一次，或者先把译文复制出来 —— 而用户要的就是那块像素。
 *
 * ── 为什么用 `request.dataUrl`（截取的原图）而不是给模型的那张压缩图 ─────
 * 压缩图（encodeForModel：长边 ≤1600 + JPEG）是**为模型省带宽**做的有损处理，
 * 用户拿去粘贴时看到的是被重压过的一张图，文字边缘会发糊。剪贴板里放的应当是
 * 「用户框选出来的那一块」本身（主进程 `nativeImage.toDataURL()` 产出的 PNG）。
 *
 * ── 为什么走 `copyImageToClipboard` 而不直接 `navigator.clipboard.write` ──
 * Electron 里渲染进程写图片不可靠，那个工具函数已经封好了正确路径
 * （bridge:copy-image → 主进程 nativeImage + clipboard.writeImage，见 electron/
 * bridge/handlers/app.ts），且与 Ai-agent「复制图片」用的是同一套实现。
 *
 * ── 复制成功后自动关窗 ─────────────────────────────────────────────────
 * 复制成功后再等 COPY_CLOSE_DELAY_MS 关掉面板（需求）。
 * 这里**只关「复制成功」这一条路**：复制失败时要留着卡片把失败信息给用户看，
 * 否则面板一关，用户既不知道复制失败、也没法重试。
 */
async function copyScreenshot() {
  const source = request.value
  if (!source || copyingImage.value) return
  /*
   * 记下本次截图标识：图片编码 + 跨进程写剪贴板是异步的，期间用户可能又按了一次 ⌘⇧S。
   * 那时「复制成功」的反馈不该落到新面板上（他还没点新面板的按钮），
   * 失败信息同理。与 runTask 里对 runId 的处理是同一套口径。
   */
  const copyRunId = source.runId
  copyingImage.value = true
  try {
    await copyImageToClipboard(source.dataUrl)
    if (request.value?.runId !== copyRunId) return
    copiedImage.value = true
    window.setTimeout(() => {
      if (request.value?.runId === copyRunId) copiedImage.value = false
    }, 1600)
    // 上一次复制失败留下的提示，在这一次成功后要收掉（否则界面上一直挂着一条过期的错误）。
    // 只收「复制自己写的那条」：错误行也可能正显示着任务失败信息，那条不该被复制动作抹掉。
    if (copyImageErrorActive) {
      copyImageErrorActive = false
      errorMessage.value = ''
    }
    scheduleCloseAfterCopy(copyRunId)
  } catch (error) {
    if (request.value?.runId !== copyRunId) return
    const message = error instanceof Error ? error.message : String(error)
    /*
     * 失败信息落到结果区的错误行（与任务失败同一处）：
     * 卡片是小窗口，没有多余的地方再开一条提示通道。
     * 这里**不**走 translateError：错误来自剪贴板 / 图像编码，不是 AgentErrors 那套 key，
     * 硬套只会在词典里查不到而原样回显。
     */
    errorMessage.value = message
    copyImageErrorActive = true
  } finally {
    copyingImage.value = false
  }
}

/**
 * 「编辑截图」：打开独立的大窗口编辑器（见 electron/screenshot/editor.ts）。
 *
 * ── 为什么图不走渲染层 ──────────────────────────────────────────────────
 * 主进程缓存了最近一次截图（`lastCapture`），因此这里**不传** dataUrl：省掉把几 MB
 * base64 从渲染层再搬回主进程（而主进程本来就有原图）。参数留空即表示「用最近这一张」。
 *
 * ── 打开成功后要关掉本面板 ──────────────────────────────────────────────
 * 上一版的注释写的是「不关面板，用户改完回来继续看译文」，但实测体验相反：编辑器是
 * 铺满工作区的大窗口，面板（420px 卡片）被它压在下面 —— 用户看得见的只有编辑器，
 * 而面板仍占着一个窗口、挡在编辑器旁边（见需求图 6 的截图：翻译卡片与编辑器同时存在）。
 * 因此改成「编辑器开起来之后，把这张卡片收掉」：两者的生命周期本来就是同一条
 * 「这次截图」，用户点了编辑就是在说「这一张我要去改」，不是「两件事并行」。
 *
 * 顺序很重要：先确认编辑器真的开起来了（`opened === true`）再关面板，
 * 否则编辑器失败 + 面板已关 = 用户什么都没了。
 */
const openingEditor = ref(false)
/**
 * 「编辑失败」这条错误是不是本函数写的（与 copyImageErrorActive 同一套口径）：
 * 只收自己写的那条，别把结果区正在显示的「任务失败」误抹掉。
 */
let editImageErrorActive = false
async function openEditor() {
  if (!request.value || openingEditor.value) return
  openingEditor.value = true
  try {
    const opened = await bridge.screenshot.openEditor()
    if (!opened) {
      errorMessage.value = t('screenshot.editImageFailed')
      editImageErrorActive = true
      return
    }
    /*
     * 上一轮的提示（尤其「打开失败」）在这一次成功打开后要收掉。
     * 这一步的必要性在于「失败后再点一次成功」：错误文案在结果区，不主动清就会一直挂着。
     */
    if (editImageErrorActive) {
      editImageErrorActive = false
      errorMessage.value = ''
    }
    /*
     * 面板**由主进程关掉**（见 electron/bridge/handlers/screenshot.ts 的
     * `screenshot:open-editor`）。这里不再调 closeOverlay：那条路径会让渲染层先跑一遍
     * 「中止任务 + close()」，而主进程也已经关了一次 —— 重复调用虽然无害，但会让
     * 「到底谁负责收尾」变得有歧义。主进程那一下还额外保证了「渲染层来不及执行
     * 关窗就被销毁」的场合也不会留下一张孤零零的卡片（需求图 6 的原始现象）。
     */
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error)
    editImageErrorActive = true
  } finally {
    openingEditor.value = false
  }
}

/**
 * 复制成功后的自动关闭计时器。
 *
 * 为什么要留着这个句柄而不是 fire-and-forget：这段延时是 1.5s，期间用户完全可能
 * 再截一张（面板被复用到新图上）或自己点关闭。不取消的话，旧计时器会在**新面板**上
 * 触发一次 `close()`，表现是「刚截完还没看清新图，面板自己关了」。
 */
let closeAfterCopyTimer: number | null = null

/** 取消待执行的自动关闭（新截图进来、或组件卸载时调用）。 */
function cancelCloseAfterCopy() {
  if (closeAfterCopyTimer === null) return
  window.clearTimeout(closeAfterCopyTimer)
  closeAfterCopyTimer = null
}

/**
 * 安排一次「复制成功后自动关闭」。
 *
 * ── 为什么要校验 runId ─────────────────────────────────────────────────
 * 与 `copyScreenshot` 里那处校验同一套口径：这 1.5s 里用户可能又按了一次 ⌘⇧S，
 * 面板会加载**新的一张图**。此时该关的是「已经复制完的那张」对应的面板，而面板
 * 窗口是同一个 —— 所以判据只能是「当前 request 还是复制时那一张」：
 *   - 还是同一张 → 关掉它（用户的意图就是「复制完就走」）；
 *   - 已经换成新图 → 不关（新图用户还没看）。
 * 注意这里**不能**用「有没有新 request」来判断，只能比对 runId。
 */
function scheduleCloseAfterCopy(copyRunId: string) {
  cancelCloseAfterCopy()
  closeAfterCopyTimer = window.setTimeout(() => {
    closeAfterCopyTimer = null
    if (request.value?.runId !== copyRunId) return
    closeOverlay()
  }, COPY_CLOSE_DELAY_MS)
}

async function copyResult(task: AgentScreenshotTask) {
  // 取「当前显示的那份文本」：流式进行中作者要复制的就是他眼前看到的内容，
  // 而不是等最终结果落库后才可复制（那时译文可能还在往外蹦，用户已经想先贴一部分了）。
  const text = displayTextFor(task)
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    copiedTask.value = task
    window.setTimeout(() => {
      if (copiedTask.value === task) copiedTask.value = null
    }, 1600)
  } catch {
    // 剪贴板不可用时退化成「把结果选中」，至少让用户能手动复制。
    errorMessage.value = text
  }
}

/** 任务结果事件：与 runTask 的返回值二选一都能落地（面板重开时只有事件到达）。 */
const unsubscribeTaskResult = bridge.screenshot.onTaskResult((payload) => {
  // runId 不匹配说明这是上一次截图的结果（用户已经重新截了一张），丢弃。
  if (payload.runId && request.value?.runId && payload.runId !== request.value.runId) return
  /*
   * 这里**不**记录「这次结果是用哪个语言译的」：事件载荷里没有这个信息，只能猜当前
   * 下拉框的值，而重译过程中用户可能已经改了语言 —— 猜错就会让标题与正文语言不一致。
   * 标题的取值见 `resultTitle`：优先用 `runTask` 写入的准确值，没有时退回当前下拉框
   *（面板重开这一路上两条都指向默认语言，因此不会不一致）。
   *
   * 同样**不**在这里清掉流式增量（与 `runTask` 的返回值路径同一套口径）：
   * 事件与最后一批增量几乎同时到达，当场覆盖会把打字机顶掉。结果只写进 `results`，
   * 由 settleTypewriter 在展示游标追平后再换上来。
   */
  results.value = { ...results.value, [payload.task]: payload.text }
  settleTypewriter(payload.task)
})

/**
 * 流式增量：把主进程合帧后的片段追加到该任务的增量文本里。
 *
 * 这里的 `runId` 校验与结果事件同一套口径，且**更严格**：
 * 结果是「权威覆盖」，晚到的旧结果最多让内容回退一版；而增量是**追加**，
 * 一旦串了就会把上一张图的译文拼进新面板，形成一段谁也没写过的文本。
 * 因此 runId 只要对不上（含「载荷没带 runId 而当前面板有」这种缺省情形）就丢弃。
 */
const unsubscribeTaskProgress = bridge.screenshot.onTaskProgress((payload) => {
  if (request.value?.runId !== payload.runId) return
  /*
   * 正文开始流了 = 工具轮已经结束、模型在写答案。此时清掉工具提示，
   * 否则「AI 回答」已经在逐字出现，上面却还挂着「正在执行 run_command…」。
   */
  if (payload.task === 'ask') activeTool.value = ''
  streaming.value = {
    ...streaming.value,
    [payload.task]: (streaming.value[payload.task] ?? '') + payload.delta,
  }
  // 投放完再排帧：先让「已到达」变长，打字机下一帧就按新的积压量算速率。
  scheduleTypewriter()
})

const unsubscribeTaskError = bridge.screenshot.onTaskError((message) => {
  errorMessage.value = translateError(i18n, message)
})

/**
 * 「问AI」正在跑哪个工具。
 *
 * 工具集与主 Agent 一致之后，一次提问可能要跑好几轮工具（读文件 → 改 → 跑测试），
 * 十几秒里一个字的正文都没有。没有这条状态时，卡片上从头到尾只有一句「正在查询…」：
 * 那句话既不准确（它并没有在查），也不随时间变化 —— 用户分不清是在干活还是卡死了。
 *
 * `tool` 为空串表示这一轮工具结束了（模型该开始写答案了），此时清空即可，
 * 不必保留上一个工具名：留着会让「回答已经在吐字」和「还在跑那个工具」同时成立。
 */
const unsubscribeTaskActivity = bridge.screenshot.onTaskActivity((payload) => {
  if (request.value?.runId !== payload.runId) return
  if (payload.task !== 'ask') return
  activeTool.value = payload.tool
})

/**
 * 主进程在面板就绪后推来本次截图。
 *
 * 收到后：清掉上一张图的所有状态 → 等图片解码完 → **自动跑一次翻译**（`autoRun`）。
 * 自动跑放在解码之后，是因为编码要读 `naturalWidth`；不等解码会让第一次请求
 * 落到「没有尺寸」的分支上，退回未压缩的原图。
 */
const unsubscribeRequest = bridge.screenshot.onRequest((payload) => {
  request.value = payload
  imageReady.value = false
  results.value = {}
  // 流式增量同属上一张图：不清的话新图会先显示上一张的译文，直到首次增量到达才被顶掉。
  streaming.value = {}
  // 展示游标同理：它是「上一张图的增量已经演到第几个字符」，留着会让新图一开场就跳到那个位置。
  revealedChars.value = {}
  errorMessage.value = ''
  copiedTask.value = null
  // 「复制到剪贴板」的状态同属上一张图：新截图进来时一律复位。
  copiedImage.value = false
  copyImageErrorActive = false
  /* 上一张图复制成功后安排的自动关闭也要作废：那张图的面板已经被复用成这一张了，
   * 旧计时器再触发一次 close() 就会把用户刚截的新图关掉。 */
  cancelCloseAfterCopy()
  runningTask.value = null
  // 上一张图可能还有未演完的打字机帧：停掉，避免它在下一张图上继续推进游标。
  stopTypewriterIfIdle()
  // 每张新图都回到默认目标语言（简体中文），不让上一次的选择跨图生效：
  // 否则「上一张选了日语」会静默影响下一张的译文方向。赋值前不需要比较，
  // 同值时 watch 不会被触发（Vue 对相同值不作响应）。
  targetLanguage.value = DEFAULT_SCREENSHOT_TARGET_LANGUAGE
  // 结果标题的语言名与「补跑」标记同理：都属于上一张图的状态。
  translateResultLanguageKey.value = ''
  retranslatePending = false
  // 语言列表展开状态同属上一张图：新截图进来时列表不该还开着（它不是「跨图的偏好设置」）。
  languageMenuOpen.value = false
  /*
   * 「问AI」页的状态同属上一张图：当前页回到「AI翻译」、问题草稿清空。
   *
   * 为什么草稿也要清：面板被复用成新的一次划词时，上一段原文导出的问题已经毫无意义，
   * 留着等于让用户拿着别的内容去问。而 activeTab 回到翻译页，是因为截图/划词的默认动作
   * 仍然是翻译（`payload.autoRun`），落在别的页上会让人看不到正在跑的译文。
   *
   * ── 例外：划过词但没取到文字时，直接落在「问AI」页（需求 2026-10-23）────────
   * 这种情况下整张卡片没有任何材料可翻译：停留的翻译页只有一块空结果 + 一句
   * 「没有读到选中的文字」，用户在那里除了读一句失败原因什么也做不了。而「问AI」
   * 立刻就是可用的 —— 按 ⌥F 的人常常是「手上有问题想问，但顺手也选了下文字」，
   * 取词失败不该把他挡在一个空页上。截图来源不受影响：它总有图，默认仍是翻译。
   */
  /*
   * ── 再例外：只有「确实没选中文字」才落问AI（用户反馈 2026-10-23）────────────
   * 上面那条的理由只对 `no-selection` 成立：用户手上确实没选区，翻译页没什么可看。
   *
   * 其余三种失败（`no-permission` / `key-held` / `failed`）不落问AI，因为它们都属于
   * 「这个功能这次没读到」，而用户按 ⌥F 的目的就是翻译 —— 他要的答案是「为什么没读到
   * + 下一步怎么办」。这三句话都长在翻译页上（`selectionFailureText` 与那个
   * 「打开权限设置」按钮），而问AI 页**刻意不显示**失败原因（见模板里的说明）。
   * 落过去等于把唯一能解释问题的文字藏起来，只剩一个空输入框。
   *
   * 用户实测踩到的就是这一种：取词失败（非 no-selection）→ 落到问AI 页 → 那一页什么都不
   * 解释；同时「AI翻译」标签当时被 `!hasInput` 禁用，于是他既看不懂、也切不回去。
   * 标签的禁用已去掉（见模板），这里再把落页收紧到只认 `no-selection`。
   *
   * 另一种情形属同一个坑：用户点完「打开权限设置」、改好授权、再按一次 ⌥F 时，
   * 他最想确认的是「这次翻的是什么」，而不是又被打到问答页。
   */
  const selectionHasNoText = isSelectionMode.value && !originalText.value
  const selectionMissedSelection = request.value?.selectionFailure === 'no-selection'
  activeTab.value = selectionHasNoText && selectionMissedSelection ? 'ask' : 'translate'
  askInput.value = ''
  /*
   * 「为问AI 页自动补跑识别」的标记同属上一张图：新的一次进来时它必须是「还没跑过」，
   * 否则用户切到问AI 页时会看到一个空输入框（上一张图的标记把这次请求挡掉了）。
   */
  askSourceAutoRequested = false
  // 「截图内容」的展开态同属上一张图：新图进来时回到小图（那一层是「我刚才展开的那张」）。
  shotExpanded.value = false
  /*
   * 附件列表同属上一张图：新的一次划词 / 截图进来时，它要重置成「这一次的材料」。
   *
   * 本次截图那张**要放进来**（而不是清空）：这一页默认就附带本次截图（见 askImages
   * 的说明），用户切过去点开缩略图就能确认「模型看到的是不是我框的那块」。
   * 划词来源没有图，列表就是空的。
   */
  askImageSeq = 0
  askImages.value = payload.source !== 'selection' && payload.dataUrl
    ? [{ key: 'screenshot', src: payload.dataUrl, fromScreenshot: true }]
    : []
  // 放大预览同属上一张图：新的一次进来时预览必须收起（它指向的那张图已经不在了）。
  previewIndex.value = null
  /*
   * 高度上报的「上次值」也要复位：新图的内容通常和上一张不同，但主进程那边窗口已经被
   * 复原到 PANEL_MIN_HEIGHT（openScreenshotOverlay 里重置 panelHeight）。
   * 若这里留着上一张图的高度值，而新图恰好算出同一个数字，就会被「没变化」挡掉，
   * 窗口停在最小高度、内容被裁 —— 这正是 reportHeight 里那个去重分支的副作用面。
   */
  lastReportedHeight = 0

  // 上一张图的工具活动提示同属上一张图：新请求进来时必须是空的。
  activeTool.value = ''
  /*
   * 「已停止」标记同属上一次问答：新的一次进来时必须是空的。
   * 留着的话，新图一打开提示行就写着「已停止生成」—— 用户此时什么都没做。
   */
  askStopped.value = false
  askStoppedWithPartial.value = false
  stoppingAsk.value = false
  askRunId.value = undefined

  /*
   * 自动落在「问AI」页时把焦点放进输入框。
   *
   * 这条路径与「用户点标签」不同：那时 focusAskInput 由 selectTab 调用；这里是面板
   * 一出现就已经停在问AI 页，没有任何点击动作会把焦点带过去。不主动聚焦的话，
   * 用户对着输入框敲字会全部落空（卡片此时还没成为 key window，第一次点击也会被
   * 系统吃掉一半），体验上就是「这一页打不了字」。
   */
  if (activeTab.value === 'ask') void nextTick(() => focusAskInput())

  if (!payload.autoRun) return
  void nextTick(async () => {
    const image = imageElement.value
    if (image && !image.complete) await image.decode().catch(() => undefined)
    // 用户可能在解码期间又按了一次快捷键：只有「还是这一张」才自动跑。
    if (request.value?.runId !== payload.runId) return
    void runTask(payload.autoRun as AgentScreenshotTask)
  })
})

function closeOverlay() {
  /*
   * 关窗时若还有问答在跑，先中止它。
   *
   * 卡片关掉之后渲染层已经没有任何接收方，但主进程那边的工具（`run_command`、
   * `open_terminal`、MCP 子进程）并不知道自己已经没人要了 —— 它们会一路跑到
   * 各自的超时（run_command 是 20 分钟）。用户关窗口的意图显然是「这件事不做了」。
   *
   * 不等返回值：关窗要立刻发生，中止是尽力而为（进程退出前主进程仍会收到这次 IPC）。
   */
  if (runningTask.value === 'ask') {
    void bridge.screenshot.abortTask('ask', askRunId.value)
  }
  void bridge.screenshot.close()
}

function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  event.preventDefault()
  /*
   * Esc 分四级：截图内容展开 → 图片放大预览 → 语言列表 → 关闭面板。
   *
   * 为什么不做成「一次 Esc 直接关窗」：用户点开语言列表 / 放大了一张图之后想放弃
   * 那一步时，第一反应就是 Esc；若直接关掉整个面板，他刚看到的译文也跟着没了 ——
   * 而这只是「收起我刚才打开的那一层」，不是「结束这次翻译」。
   */
  if (shotExpanded.value) {
    shotExpanded.value = false
    return
  }
  if (previewIndex.value !== null) {
    previewIndex.value = null
    return
  }
  if (languageMenuOpen.value) {
    languageMenuOpen.value = false
    languageTriggerRef.value?.focus()
    return
  }
  closeOverlay()
}

/**
 * 卡片「需要多高」回报给主进程。
 *
 * 译文长度完全不可预知（一行 vs 二十行），窗口高度必须跟着内容走，否则要么空一大块、
 * 要么把结果截断。主进程据此算窗口高度，超过上限（PANEL_MAX_HEIGHT）的部分由
 * `.screenshot-scroll` 内部滚动。
 *
 * ── 为什么不能量卡片自己的 getBoundingClientRect().height ────────────────
 * 这条链路此前是**死的**：实测窗口恒为 158、卡片恒为 138，而内容其实需要 176。
 *   1. 卡片上有 `max-height: calc(100vh - 20px)`，而 `100vh` 就是**当前窗口高度**，
 *      于是量到的是「被窗口夹住之后的高度」，窗口不先变大就永远量不到真实需求；
 *   2. 主进程拿到这个数再加回留白，恰好等于当前窗口高度 → `next === panelHeight`
 *      → 直接 return。窗口不生长，卡片也就长不大 —— 两边互相等对方先动。
 * 所以这里改成量**内容本身的自然高度**：`.screenshot-body` 是滚动容器里的一层
 * 「不设高度约束」的包装，它的 offsetHeight 只由内容决定，窗口给多高都不影响。
 * 于是长译文把窗口撑开、译文变短也能把窗口收回去（双向都通）。
 */
const cardElement = ref<HTMLElement | null>(null)
const barElement = ref<HTMLElement | null>(null)
const bodyElement = ref<HTMLElement | null>(null)
let resizeObserver: ResizeObserver | null = null

/**
 * 高度上报的合帧节流句柄与「最后上报值」。
 *
 * 流式输出让内容高度每几十毫秒就变一次（一条译文可能触发上百次 ResizeObserver），
 * 而每次上报都会走一次 IPC 并让主进程 `setBounds` 改窗口几何 —— 逐次上报的表现是
 * 窗口边缘持续抖动（macOS 上每次改尺寸都要重新合成）。因此把上报压到每帧一次：
 * 一帧之内多次变更只发一次，肉眼看到的仍是「跟着内容长」。
 *
 * 同时记住最后一次上报值：ResizeObserver 的内容高度没变时（例如只是文本重排后
 * 又回到同一高度）可以直接跳过，省掉一次无意义的跨进程调用。
 */
let heightReportFrame: number | null = null
let lastReportedHeight = 0

/** 真正算高度并上报；由 reportHeight 在下一帧调用。 */
function commitHeightReport() {
  heightReportFrame = null
  const card = cardElement.value
  const bar = barElement.value
  const body = bodyElement.value
  if (!card || !bar || !body) return
  /*
   * 逐项把「卡片 border-box 高度」算出来，全部读计算样式而不是写死数值 ——
   * 以后调内边距 / 行间距 / 边框粗细，都不用记得回来同步这个算式。
   *
   * 为什么连 1px 边框也要算：窗口高度 = 回报值 + 上下留白，而卡片的
   * `max-height: calc(100vh - 20px)` 恰好也是「窗口高度 - 留白」。少算 2px
   * 边框就会让卡片永远差 2px 装不下内容，长出一个 2px 的滚动条。
   */
  const cardStyle = window.getComputedStyle(card)
  const px = (value: string) => Number.parseFloat(value) || 0
  const chrome =
    px(cardStyle.borderTopWidth) +
    px(cardStyle.borderBottomWidth) +
    px(cardStyle.paddingTop) +
    px(cardStyle.paddingBottom)
  const gap = px(cardStyle.rowGap || cardStyle.gap)
  /*
   * 状态栏用负上外边距顶到卡片上沿（做通栏标题栏），这笔负值必须原样加进来，
   * 否则会把「卡片需要的高度」多算 0.9rem，窗口比内容高一截。
   */
  const barMarginTop = px(window.getComputedStyle(bar).marginTop)
  // bar.offsetHeight 已含它的内边距与下边框；body 没有高度约束，是内容自然高度。
  const needed = chrome + barMarginTop + bar.offsetHeight + gap + body.offsetHeight
  const rounded = Math.ceil(needed)
  if (rounded === lastReportedHeight) return
  lastReportedHeight = rounded
  void bridge.screenshot.resizePanel(rounded)
}

/**
 * 请求一次高度上报（本帧内多次调用只会真正上报一次）。
 *
 * 为什么这里用 requestAnimationFrame 而不是 setTimeout(…, 50)：
 * rAF 的回调恰好落在「浏览器准备绘制」的时刻，量到的高度就是即将被绘制的那一版，
 * 因此窗口生长与文字增长在同一帧里完成，不会出现「先长字、再长窗」的错位感。
 * 而固定延时在流式下会积累成一个肉眼可见的滞后。
 *
 * 没有 rAF 时（测试环境 / 极旧内核）退化成同步上报：宁可有抖动，也不能不上报
 * （不上报就是窗口永远停在最小高度，长译文被裁掉）。
 */
function reportHeight() {
  if (typeof window.requestAnimationFrame !== 'function') {
    commitHeightReport()
    return
  }
  if (heightReportFrame !== null) return
  heightReportFrame = window.requestAnimationFrame(commitHeightReport)
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  // 问AI 页的粘贴收图：挂在 window 上而不是 textarea 上（理由见 onAskPaste）。
  // 容器级监听会在「焦点不在输入框时」丢掉这次粘贴，而「再贴一张图」是这一页最高频的动作。
  window.addEventListener('paste', onAskPaste)
  // 语言列表的「点外部收起」：列表与触发按钮都用 @click.stop 挡住冒泡，
  // 因此这里收到的一定是卡片其它位置的点击。
  window.addEventListener('click', onDocumentClickForLanguage)
  // 观察状态栏与内容区，而不是卡片：卡片的高度被窗口夹住，观察它等于观察窗口本身。
  const targets = [barElement.value, bodyElement.value].filter(
    (element): element is HTMLElement => Boolean(element),
  )
  if (targets.length && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => reportHeight())
    targets.forEach((element) => resizeObserver?.observe(element))
    reportHeight()
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('paste', onAskPaste)
  window.removeEventListener('click', onDocumentClickForLanguage)
  // 待执行的自动关闭也要清：卸载后 request 已无意义，留着只会空跑一次 close()。
  cancelCloseAfterCopy()
  // 打字机帧同理：卸载后组件已无 DOM，回调里对 ref 的写入没有任何接收方。
  if (typewriterFrame !== null && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(typewriterFrame)
  }
  typewriterFrame = null
  resizeObserver?.disconnect()
  resizeObserver = null
  // 未执行的高度上报也要取消：卸载后组件已无 DOM，回调里取值全是 null（虽然会安全返回，
  // 但留着一次无意义的 rAF 调度没有意义）。
  if (heightReportFrame !== null) {
    window.cancelAnimationFrame(heightReportFrame)
    heightReportFrame = null
  }
  unsubscribeRequest()
  unsubscribeTaskResult()
  unsubscribeTaskProgress()
  unsubscribeTaskActivity()
  unsubscribeTaskError()
})
</script>

<template>
  <div class="screenshot-root">
    <!--
      卡片。整窗外围留了一圈 10px 透明边（主进程的 PANEL_SHADOW_PADDING），
      投影画在卡片自己身上，这样圆角外不会露出直角阴影。

      卡片**不设** max-height / overflow：它的高度就是「状态栏 + 内容」的自然高度，
      由窗口来适配它（而不是反过来）。这样长译文能真的把卡片撑开，
      短译文也能让窗口收回去。超长时由内部的 .screenshot-scroll 滚动。
    -->
    <div ref="cardElement" class="screenshot-card">
      <!--
        状态栏：整条都是拖动区（-webkit-app-region: drag），右侧一个关闭图标。
        拖动区必须声明在状态栏自己身上：整卡可拖会让「选中译文文字」变成「把窗口拖走」。
      -->
      <header ref="barElement" class="screenshot-bar">
        <svg class="screenshot-bar-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M4 8V6.6A2.6 2.6 0 0 1 6.6 4H8M16 4h1.4A2.6 2.6 0 0 1 20 6.6V8M20 16v1.4a2.6 2.6 0 0 1-2.6 2.6H16M8 20H6.6A2.6 2.6 0 0 1 4 17.4V16"
            fill="none"
            stroke="currentColor"
            stroke-linecap="round"
            stroke-width="1.7"
          />
        </svg>
        <span class="screenshot-bar-title">{{ t(isSelectionMode ? 'screenshot.selectionTitle' : 'screenshot.title') }}</span>
        <button
          type="button"
          class="screenshot-close-btn"
          :title="t('common.close')"
          :aria-label="t('common.close')"
          @click="closeOverlay"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="m6 6 12 12M18 6 6 18"
              fill="none"
              stroke="currentColor"
              stroke-linecap="round"
              stroke-width="1.8"
            />
          </svg>
        </button>
      </header>

      <!--
        内容区：唯一允许滚动的部分。里面再包一层 .screenshot-body，
        它的高度只由内容决定，供 reportHeight() 量取真实需求（不受窗口高度影响）。
      -->
      <div class="screenshot-scroll">
        <div ref="bodyElement" class="screenshot-body">
          <div class="screenshot-actions">
            <!--
              标签页行：AI翻译 / 提取文字 / 问AI。

              ── 为什么从「动作按钮」改成「标签页」────────────────────────────────
              见 `<script setup>` 里 `activeTab` 的说明：问AI 不是「对材料做一次变换」，
              而是一块独立视图（输入框 + 发送 + 回答），平级按钮装不下这种差异。

              ── 为什么连当前页也允许点 ────────────────────────────────────────
              点自己已经站在的标签 = 「再跑一次」，这是原来按钮的用法（见 selectTab）。
              因此这里**不**给当前项加 disabled。
            -->
            <div class="screenshot-tabs" role="tablist">
              <!--
                ⚠️ 所有标签页**一律可点**，不要按「有没有输入」去禁用。

                曾经的写法是 `:disabled="!hasInput && tab !== 'ask'"`，本意是「没有材料就别
                让他点翻译」。代价是：划词取词失败（没授权 / 没选中）时「AI翻译」被禁用，
                而那一轮又恰好默认落在问AI 页 —— 两个可点的页只剩一个，用户被锁死在问AI 上，
                点「AI翻译」毫无反应，看起来就是「切不回来」。用户当场报的就是这个。

                切换标签是**零成本**动作（不发请求、不花钱），不需要门禁。没材料时切过去
                只是看到一块空结果 + 一句「为什么没有内容」，那正是他需要的回答
                （失败原因就写在那页，见 selectionFailureText）；要不要跑任务由 selectTab 判。
              -->
              <button
                v-for="tab in visibleTabs"
                :key="tab"
                type="button"
                class="screenshot-tab"
                :class="{ 'is-active': activeTab === tab }"
                role="tab"
                :aria-selected="activeTab === tab"
                @click="selectTab(tab)"
              >
                {{ tabLabel(tab) }}
                <!-- 正在跑这个页的任务：标签上加一个小点，用户切到别的页也知道它还在跑 -->
                <span v-if="runningTask === tab" class="screenshot-tab-dot" aria-hidden="true"></span>
              </button>
            </div>

            <!--
              「复制到剪贴板」：把**这张截图本身**复制进系统剪贴板（不是译文）。

              为什么不和结果块里的「复制」合并成一个：那两件事的产物完全不同 ——
              结果块的「复制」拿走的是文字，这里拿走的是那块像素（贴到微信 / 笔记 / issue 里）。
              用户的需求常常两个都要，合成一个按钮就必须先问「要文字还是图」。

              为什么留在这一行而不是结果区：它与「要不要翻译」无关，截图一到手就可用，
              因此不该依赖任何任务结果 —— 放在这里时，即使模型报错、或用户切到了问AI页，
              按钮照样能点。它是动作，不参与标签切换，用 `margin-left: auto` 推到行尾。

              划词模式下**不渲染**：那一轮没有「一块像素」，按钮点下去只会复制空内容。
              用户要的是译文，用下面结果块上的「复制」即可。
            -->
            <button
              v-if="!isSelectionMode"
              type="button"
              class="screenshot-action-btn screenshot-edit-image-btn"
              :disabled="!request || openingEditor"
              :title="t('screenshot.editImageHint')"
              @click="openEditor"
            >
              {{ t('screenshot.editImage') }}
            </button>
            <button
              v-if="!isSelectionMode"
              type="button"
              class="screenshot-action-btn screenshot-copy-image-btn"
              :disabled="!request || copyingImage"
              :title="t('screenshot.copyImageHint')"
              @click="copyScreenshot"
            >
              {{ copiedImage ? t('screenshot.copyImageDone') : t('screenshot.copyImage') }}
            </button>
          </div>

          <!--
            ── 问AI 页的输入区（仅在 activeTab === 'ask' 时渲染）───────────────
            预填内容由 selectTab 注入（原文 / OCR 结果 / 空串），用户可自由修改后再发送。

            粘贴监听没有挂在这里，而是挂在 window 上（见 onMounted）：粘贴事件只会派给
            **当前获得焦点**的元素，而用户点过缩略图、点过「收起预览」之后焦点可能落在
            卡片任意位置 —— 那时再 ⌘V 一张图本该照收（「再贴一张」正是这个页最高频的动作）。
            window 级监听由 activeTab 把关，别的页不受影响。

            这里不需要 `-webkit-app-region: no-drag`：拖动区只有状态栏（见 `.screenshot-bar`），
            内容区本来就不可拖。
          -->
          <div v-if="activeTab === 'ask'" class="screenshot-ask">
            <textarea
              ref="askTextareaRef"
              v-model="askInput"
              class="screenshot-ask-input"
              rows="3"
              :placeholder="t('screenshot.askPlaceholder')"
              @keydown="onAskKeydown"
            ></textarea>
            <!--
              附件缩略图行（2026-10-23：支持多张、不设张数上限）。
              缩略图一律是**按钮**：点一下把它放大到下面那块预览区，再点一次收起。
              用户贴进来的往往是一张带小字的报错图，不放大就确认不了「贴对没贴对」。
              存在这一行的唯一理由就是确认，因此每张都能移除（本次截图那张也能）。
            -->
            <div v-if="askImages.length" class="screenshot-ask-attachments">
              <div
                v-for="(attachment, index) in askImages"
                :key="attachment.key"
                class="screenshot-ask-attachment"
              >
                <button
                  type="button"
                  class="screenshot-ask-thumb-btn"
                  :class="{ 'is-active': previewIndex === index }"
                  :title="t('screenshot.askZoomImage')"
                  :aria-label="t('screenshot.askZoomImage')"
                  @click="toggleAskPreview(index)"
                >
                  <img
                    class="screenshot-ask-thumb"
                    :src="attachment.src"
                    alt=""
                    draggable="false"
                  >
                </button>
                <!--
                  每张都能移除：列表代表「这一轮要发给模型的全部材料」，
                  包含本次截图那张 —— 用户可能只想就贴进来的那张图提问。
                -->
                <button
                  type="button"
                  class="screenshot-ask-thumb-remove"
                  :title="t('screenshot.askRemoveImage')"
                  :aria-label="t('screenshot.askRemoveImage')"
                  @click="removeAskImage(index)"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      d="m5 5 6 6M11 5l-6 6"
                      fill="none"
                      stroke="currentColor"
                      stroke-linecap="round"
                      stroke-width="1.6"
                    />
                  </svg>
                </button>
              </div>
            </div>
            <!--
              放大预览：做在**流内**而不是浮层，理由见 `previewIndex` 的说明
              （420px 宽的窗口里浮层没有意义，流内则由既有高度上报把窗口撑开）。
              宽度撑满内容区（388px），高度封顶 16rem 后等比缩放：既比缩略图看得清，
              又不会把发送按钮推出视野。
            -->
            <div v-if="previewAttachment" ref="previewElement" class="screenshot-ask-preview">
              <img :src="previewAttachment.src" alt="" draggable="false">
              <!--
                收起按钮放在图片**下方**单独一行，不再浮在图上：
                浮在右下角时会压住图片内容（截图右下角往往正好是报错行/文件路径），
                而这块预览存在的唯一意义就是让用户看清细节。
              -->
              <div class="screenshot-ask-preview-foot">
                <button
                  type="button"
                  class="screenshot-copy-btn screenshot-ask-preview-close"
                  @click="previewIndex = null"
                >
                  {{ t('screenshot.askZoomClose') }}
                </button>
              </div>
            </div>
            <div class="screenshot-ask-foot">
              <!--
                附件状态：截图来源下模型会同时看到图与问题，用户必须知道这件事，
                否则他会疑惑「我问的是文字，怎么答案里提到了图里的东西」。
                有图时给出张数（多图时「几张」是有用信息：模型会按顺序指代它们）；
                全部移除后不说「已附带本次截图」—— 那会与眼前的事实相反。
              -->
              <span class="screenshot-ask-meta">
                <template v-if="!askImages.length && !isSelectionMode">
                  {{ t('screenshot.askAttachNone') }}
                </template>
                <template v-else-if="askImages.length === 1 && !askImages[0]?.fromScreenshot">
                  {{ t('screenshot.askPasted') }}
                </template>
                <template v-else-if="askImages.length === 1">{{ t('screenshot.askAttached') }}</template>
                <template v-else-if="askImages.length > 1">
                  {{ t('screenshot.askAttachedMulti', { count: askImages.length }) }}
                </template>
              </span>
              <button
                v-if="runningTask === 'ask'"
                type="button"
                class="screenshot-action-btn screenshot-action-btn-stop"
                :disabled="stoppingAsk"
                :title="t('screenshot.askStopHint')"
                :aria-label="t('screenshot.askStop')"
                @click="stopAsk"
              >
                {{ stoppingAsk ? t('screenshot.askStopping') : t('screenshot.askStop') }}
              </button>
              <button
                type="button"
                class="screenshot-action-btn screenshot-action-btn-primary"
                :disabled="!canSendAsk"
                @click="submitAsk"
              >
                {{ runningTask === 'ask' ? t('screenshot.askSending') : t('screenshot.askSend') }}
              </button>
            </div>
          </div>

          <!--
            截图模式下先给出「截图内容」：用户框完一块屏幕，必须能一眼确认这次译的是哪块像素。
            与下面「选中的原文」同一套排版（弱底色、小字号标题），因为两者都是**输入**，
            译文才是产物 —— 视觉权重要拉开，否则小块卡片里会分不清哪段是要看的结果。

            问AI 页不渲染：那里已经有附件缩略图（同一张图），两份重复只会把输入区顶下去；
            要放大确认就在那一页点缩略图（见 previewIndex）。
          -->
          <div
            v-if="shotPreview && activeTab !== 'ask'"
            ref="shotBlockElement"
            class="screenshot-selection"
          >
            <div class="screenshot-selection-head">
              <span>{{ t('screenshot.shotOriginal') }}</span>
              <!--
                展开/收起：默认只给 7rem 高的小图（够确认框的对不对），点一下放大到能读细节。
                这与问AI 页点缩略图放大是同一套交互，用户不用学第二遍。
              -->
              <button
                type="button"
                class="screenshot-copy-btn screenshot-shot-toggle"
                @click="toggleShotExpanded"
              >
                {{ shotExpanded ? t('screenshot.askZoomClose') : t('screenshot.askZoomImage') }}
              </button>
            </div>
            <!--
              高度封顶 + contain：卡片是小窗口，长截图按原比例铺满会把译文挤没；
              封顶后仍能认出「框的是哪一块」，要读细节就展开（见 shotExpanded）。
              展开时同样封顶（24rem）：再高就顶到窗口上限，译文要靠滚动才找得到。
            -->
            <img
              class="screenshot-shot-image"
              :class="{ 'is-expanded': shotExpanded }"
              :src="shotPreview"
              alt=""
              draggable="false"
            >
          </div>

          <!--
            划词模式下先给出「原文预览」：用户按完 ⌥F 后视线落在卡片上，
            必须能一眼确认这次翻的就是刚才选中的那段文字（见 selectionPreview 的说明）。
            与译文块同一套排版，但用更弱的底色与更矮的行高，避免抢了译文的注意力。

            问AI 页不显示它：那段原文已经**注入到上面的输入框里**了，同一块卡片上再摆
            一份一模一样的文字，会让人以为它是另一个待处理对象（还会把输入区顶下去）。
          -->
          <div v-if="selectionPreview && activeTab !== 'ask'" class="screenshot-selection">
            <div class="screenshot-selection-head">
              <span>{{ t('screenshot.selectionOriginal') }}</span>
            </div>
            <pre class="screenshot-selection-text">{{ selectionPreview }}</pre>
          </div>

          <p v-if="errorMessage" class="screenshot-error">{{ errorMessage }}</p>
          <!--
            取词失败（没选中 / 没授权）与任务失败要分开表达：前者不是「模型出错」，
            而是「这次没有输入」。因此优先显示取词原因，并在缺辅助功能时给一个直达入口。

            问AI 页不显示这两条：那一页的可用性跟取词成不成功无关（用户直接打字就能问），
            而「没有读到选中的文字，请先选中再按 ⌥F」摆在输入框正下方只会让人以为这一页
            也用不了。取词失败时问AI 页会成为默认页，因此这条分支必须让开，否则默认页
            第一眼就是一句失败提示。
          -->
          <p v-else-if="selectionFailureText && activeTab !== 'ask'" class="screenshot-error">{{ selectionFailureText }}</p>
          <p v-else-if="hintText" class="screenshot-hint">{{ hintText }}</p>

          <!--
            缺权限时唯一的可操作项：直达系统设置。
            `-webkit-app-region: no-drag` 由 .screenshot-action-btn 一族保证（按钮区不是拖动区），
            这里的按钮沿用同一套样式，视觉上与上方按钮行一致。
          -->
          <div v-if="showPermissionShortcut" class="screenshot-permission">
            <button
              type="button"
              class="screenshot-action-btn"
              @click="openSelectionPermission"
            >
              {{ t('screenshot.selectionOpenPermission') }}
            </button>
          </div>

          <div
            v-for="item in visibleResults"
            :key="item.task"
            class="screenshot-result"
          >
            <div class="screenshot-result-head">
              <span class="screenshot-result-title">{{ resultTitle(item.task) }}</span>

              <!--
                目标语言：翻译方向由用户显式指定，默认简体中文（需求：「默认中文」）。

                位置就在「AI 翻译结果」这一行的标题与「复制」之间（与这行同属一份译文），
                不额外占一行 —— 卡片是小窗口，纵向空间要省。
                为什么挂在**结果块**里而不是按钮行里：这个下拉就是「这份译文的语言」，
                紧挨着译文，用户看到译文不对时视线不用移动就能改；改完由 watch 补跑一次，
                用新语言覆盖掉这一份译文（见 retranslatePending）。

                这也是翻译块在「还没译文 / 上一轮报错」时也要渲染标题行的原因
                （见 visibleResults）：报错时用户唯一想做的事就是换个语言重试，
                控件不能正好在这一刻消失。

                为什么不像按钮那样带一个可见的「目标语言」字样：这一行只有 388px 可用宽度
                （卡片 420 − 左右各 1rem 内边距），中文标题 + 4 字标签 + 下拉 + 复制刚好占满，
                英文界面（"Target language"）就会把标题挤成省略号。下拉里显示的
                「中文简体」本身已经说明了它是语言选择器，因此字样改挂在
                aria-label 与 tooltip 上（见 ScreenshotOverlay 的 select 属性），
                靠读屏软件与悬停提示仍然可得知。
              -->
              <div v-if="item.task === 'translate'" class="screenshot-language">
                <!--
                  语言选择器：**自绘**的按钮 + 列表，不用原生 select。
                  根因见 `languageMenuOpen` 的说明：原生 select 的选项列表是独立的 NSWindow，
                  不会继承面板「浮在全屏之上」的能力，于是别的应用全屏时点了没反应。
                  触发按钮留在标题行里（横向空间只有这一处），选项列表放到下面、
                  作为结果块的独立一行（见紧随 `.screenshot-result-head` 的那个 div）。
                -->
                <button
                  ref="languageTriggerRef"
                  type="button"
                  class="screenshot-language-select"
                  :aria-label="t('screenshot.targetLanguage')"
                  :aria-expanded="languageMenuOpen"
                  aria-haspopup="listbox"
                  :title="t('screenshot.targetLanguageHint')"
                  @click.stop="toggleLanguageMenu"
                >
                  <span class="screenshot-language-current">{{ currentLanguageLabel }}</span>
                  <!-- 原生箭头在深色卡片上是浅色描边，与自绘底色不搭，自己画一个 -->
                  <svg
                    class="screenshot-language-chevron"
                    :class="{ 'is-open': languageMenuOpen }"
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                  >
                    <path fill="currentColor" d="M4 6.2 8 10.2l4-4z" />
                  </svg>
                </button>
              </div>

              <!-- 还没拿到结果（正在跑 / 上一轮失败）时不显示「复制」：没内容可复制 -->
              <button
                v-if="item.text"
                type="button"
                class="screenshot-copy-btn"
                @click="copyResult(item.task)"
              >
                {{ copiedTask === item.task ? t('screenshot.copied') : t('screenshot.copy') }}
              </button>
            </div>

            <!--
              语言选项列表。

              位置在标题行之下、译文之上，且**在流内**（不用绝对定位浮层）：卡片的高度就是窗口
              的高度，浮层会被窗口边界与 `.screenshot-scroll` 的 overflow 一起裁掉；
              放进流内则由既有的高度上报把窗口撑开，14 个选项永远完整可见（可滚动）。

              展开时把译文整体下推，用户不会因此看丢当前译文 —— 他正在做的正是「换个语言重译」。
            -->
            <div
              v-if="item.task === 'translate' && languageMenuOpen"
              class="screenshot-language-menu"
              role="listbox"
              :aria-label="t('screenshot.targetLanguage')"
            >
              <button
                v-for="option in targetLanguageOptions"
                :key="option.id"
                type="button"
                class="screenshot-language-option"
                :class="{ 'is-active': option.id === targetLanguage }"
                role="option"
                :aria-selected="option.id === targetLanguage"
                :title="option.native"
                @click.stop="chooseLanguage(option.id)"
              >
                <span class="screenshot-language-option-label">{{ t(option.labelKey) }}</span>
                <svg
                  v-if="option.id === targetLanguage"
                  class="screenshot-language-check"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path fill="currentColor" d="M6.2 11.1 3.4 8.3l1-1 1.8 1.8 4.4-4.4 1 1-5.4 5.4z" />
                </svg>
              </button>
            </div>

            <!--
              「问AI」的回答按 Markdown 渲染，其余两块（翻译 / 提取文字）仍是纯文本。

              ── 为什么必须分开 ────────────────────────────────────────────────
              模型对「翻译 / 提取文字」被要求只给正文，`<pre>` 保真地呈现出它（换行、缩进
              都不能被解释成格式）；但「问AI」的产物是**一段回答**，天然带 `**加粗**`、
              `- 列表`、``` 围栏、表格。此前两者共用同一个 `<pre>`，于是问答页呈现给用户的
              是一屏 **Markdown 源码**（用户报的问题）。

              这里不走 `v-html` 直出，而是交给 `ScreenshotMarkdown`：它复用主对话那条
              渲染链路（`renderMarkdown` + `sanitizeMarkdownHtml` 净化 + 流式增量），
              样式另写一份深色主题 —— 主对话的 `.markdown-body` 是浅底深字，搬到这张
              深色卡片上会看不见。

              `streaming` 判据给的是「**还在长**」而不是「有没有 streaming 条目」：
              打字机追平之后正文不再变化，从增量切回带缓存的全量渲染更省。
            -->
            <ScreenshotMarkdown
              v-if="item.text && item.task === 'ask'"
              :content="item.text"
              :streaming="isStreamingTask('ask')"
            />
            <pre v-else-if="item.text" class="screenshot-result-text">{{ item.text }}</pre>
          </div>

          <!--
            截图本身不展示（面板要小、要能看别的东西），但把它留在 DOM 里：
            编码时要用它的已解码像素画进 canvas。尺寸归零 + 不可见，不影响布局与朗读。
            划词模式没有图，不能渲染这个 img：空 `src` 会让浏览器去加载当前页面地址。
          -->
          <img
            v-if="request && !isSelectionMode"
            ref="imageElement"
            class="screenshot-source"
            :class="{ 'is-ready': imageReady }"
            :src="request.dataUrl"
            alt=""
            draggable="false"
            @load="imageReady = true"
          >
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/*
 * 外层：整窗透明，只有卡片有底色。
 * 四周留白 = 主进程 PANEL_SHADOW_PADDING（10px），两处必须一致，否则投影会被裁掉。
 */
.screenshot-root {
  width: 100%;
  height: 100%;
  padding: 10px;
  box-sizing: border-box;
  background: transparent;
  user-select: none;
  -webkit-user-select: none;
}

.screenshot-card {
  display: flex;
  flex-direction: column;
  width: 420px;
  /*
   * 上限 = 窗口内容区高度（整窗减去四周 10px 留白），也就是「窗口给卡片留的空间」。
   * 它的作用只是**封顶**，不是量高度的依据：内容比它高时由 .screenshot-scroll 滚动，
   * 内容比它矮时卡片就按内容高度收缩（不会撑满、也不会留空）。
   *
   * ⚠️ 这个 max-height 曾经是「高度自适应完全不动」的元凶，但根因不在它本身，
   * 而在于渲染层当时量的正是**被它夹住之后**的卡片高度（`getBoundingClientRect().height`）：
   *   卡片被夹在 138 → 主进程算 138 + 20 = 158 = 当前窗口高度 → 判定「没变化」直接返回
   *   → 窗口不长大 → 卡片继续被夹在 138。两边互相等对方先动。
   * 现在渲染层改成量 .screenshot-body 的**内容自然高度**（它不受窗口约束，
   * 始终是 176 这样的真实需求），窗口于是能正常生长，这个 max-height 就回归了它本来的职责：
   * 封顶 + 让内部容器成为滚动者。改动时**两件事必须一起动**，否则又会退回那个死循环。
   */
  max-height: calc(100vh - 20px);
  padding: 0.9rem 1rem;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 1rem;
  /*
   * 底不透明、且**不用 backdrop-filter**：
   *   卡片浮在用户自己的屏幕内容上，blur 会把「用户正要对照的那块像素」糊掉，
   *   而且每一帧都要重算大面积背景模糊。底色不透明度 0.96 的可读性更稳。
   * 投影也一并收了：此前是 `0 1.4rem 3.4rem rgba(0,0,0,0.42)`（模糊 54px），
   * 在深色背景上会拖出一大团灰，与「清淡」相反。
   */
  background: rgba(28, 25, 22, 0.96);
  box-shadow: 0 0.6rem 1.6rem rgba(0, 0, 0, 0.32);
}

/*
 * 状态栏：拖动区 + 标题 + 关闭图标。
 *
 * 为什么状态栏要「通栏」——负外边距吃掉卡片内边距，再补回自己的内边距：
 * 卡片左右各有 1rem 内边距，若状态栏只占内容宽度，那条拖动区就浮在卡片中间，
 * 左右两侧 1rem 都不是拖动区（拖到那儿没反应）。通栏之后整条上沿都能拖，
 * 与系统标题栏的行为一致。下面的分隔线也随之通栏，视觉上就是一条标题栏。
 */
.screenshot-bar {
  display: flex;
  /* 不参与压缩：状态栏必须整条可见，被压扁的话拖动区和关闭图标都会变形。 */
  flex: 0 0 auto;
  align-items: center;
  gap: 0.55rem;
  margin: -0.9rem -1rem 0;
  padding: 0.45rem 0.6rem 0.45rem 0.9rem;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  /*
   * 只有状态栏是拖动区，按钮区与结果区不能被拖走 ——
   * 整卡可拖会让「想选中译文文字」变成「把窗口拖走了」。
   */
  -webkit-app-region: drag;
}

.screenshot-bar button {
  -webkit-app-region: no-drag;
}

.screenshot-bar-icon {
  flex-shrink: 0;
  width: 14px;
  height: 14px;
  color: rgba(214, 139, 60, 0.78);
}

.screenshot-bar-title {
  flex: 1;
  color: rgba(255, 255, 255, 0.66);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  font-weight: 700;
  letter-spacing: 0.02em;
}

/*
 * 内容区：卡片里唯一可滚动的层。
 *
 * `flex: 1 1 auto` + `min-height: 0` 让它在「内容比窗口矮」时按内容高度收缩、
 * 在「内容超过窗口上限」时被压缩并自己滚动（flex 子项默认 min-height:auto 会顶住，
 * 必须显式归零，否则超长内容会把卡片撑破而不是出滚动条）。
 */
.screenshot-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}

/*
 * 内容本体：只由内容决定高度，供 reportHeight() 量取真实需求。
 * 它**不能**设高度、也不能是滚动容器，否则量到的又是「被夹住的结果」。
 * 卡片原有的 0.7rem 行间距搬到这里（卡片自己不再是 flex 容器）。
 */
.screenshot-body {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
}

/*
 * 按钮 / 标签页行。
 *
 * `flex-wrap: wrap` 是兜底：这一行现在装「标签页组 + 保存到剪贴板」，中文下
 * （AI翻译 64 + 提取文字 76.8 + 问AI 约 55 + 组内间距 + 保存到剪贴板 100.8）合计约 320px，
 * 英文下（AI Translate + Extract Text + Ask AI + Copy to clipboard）约 390px ——
 * 英文已经贴到 388px 内容宽的上限，文案再长一点就会溢出。留着 wrap，最坏只是折行
 * （高度由 reportHeight 量内容自然高度，不用额外处理），而不是把最后一个按钮裁掉一半。
 */
.screenshot-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.7rem;
  padding-top: 0.6rem;
}

/*
 * 标签页组：AI翻译 / 提取文字 / 问AI。
 *
 * 做成「一段浅色底 + 选中项亮起」的形式（而不是三个独立按钮）：
 * 三个按钮并排时它们看起来像「可以点三次的三个动作」，而这里要表达的是「三块互斥的内容区」。
 * 同一个容器 + 一个高亮项，是标签页最经济的表达方式，也省下每个按钮各自的描边宽度。
 */
.screenshot-tabs {
  display: flex;
  flex: 0 1 auto;
  min-width: 0;
  align-items: center;
  gap: 0.15rem;
  padding: 0.15rem;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.04);
}

/*
 * 单个标签页。
 *
 * 与 `.screenshot-action-btn` 同一套「压掉全局 neumorphic 阴影」的处理（见那处的说明）：
 * 全局 `button` 规则会给每个标签套浮雕白影，三个叠在一起会糊成一片。
 * 也**不加** `min-height: 2.2rem`（那是给文字按钮定的）：标签比按钮矮一点才像标签。
 */
.screenshot-tab {
  position: relative;
  min-height: 1.75rem;
  padding: 0 0.6rem;
  border: none;
  border-radius: 0.55rem;
  background: transparent;
  color: rgba(255, 255, 255, 0.62);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  font-weight: 700;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: none;
  transform: none;
  transition:
    background-color var(--transition-fast),
    color var(--transition-fast);
}

.screenshot-tab:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.9);
  box-shadow: none;
  transform: none;
}

.screenshot-tab:active:not(:disabled) {
  box-shadow: none;
  transform: none;
}

/* 选中项：暖色底 + 亮字，与主操作按钮同一色系（一眼看出「我现在在哪一页」） */
.screenshot-tab.is-active {
  background: rgba(214, 139, 60, 0.24);
  color: #f7e8d2;
}

.screenshot-tab:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.screenshot-tab:focus-visible {
  outline: 2px solid rgba(255, 255, 255, 0.72);
  outline-offset: 2px;
}

/*
 * 标签上的「正在跑」小点。
 *
 * 为什么要有它：切到别的页之后，当前页的请求仍在跑（比如提取文字还在识别），
 * 若没有任何指示，用户会以为那次操作没生效、再点一次。
 * 绝对定位在文字右上角，不参与行高，因此不会让标签在被点亮的瞬间跳高。
 */
.screenshot-tab-dot {
  position: absolute;
  top: 0.1rem;
  right: 0.1rem;
  width: 0.32rem;
  height: 0.32rem;
  border-radius: 999px;
  background: rgba(214, 139, 60, 0.95);
}

/*
 * 「保存到剪贴板」跟在「编辑截图」右边（不再是行内第一个动作，行尾由 `.screenshot-edit-image-btn`
 * 的 `margin-left: auto` 负责 —— 两处都写 auto 会把这一行拆成左右两簇）。
 */
.screenshot-copy-image-btn {
  flex: 0 0 auto;
}

/*
 * 「编辑截图」（2026-11 需求：截图面板红框处加一个入口，点了进复杂编辑器）。
 *
 * 与「保存到剪贴板」同属**动作**（不依赖任何任务结果，图一到手就能点），因此两者
 * 一起推到行尾：`margin-left: auto` 挂在**编辑**这颗上（它是行内第一个动作），
 * 「保存到剪贴板」跟在它右边用普通间距 —— 反过来会让两颗按钮被拉开成两个角落。
 *
 * 描边而不是实心：这一行的主操作是「看译文」，编辑只是顺手做的事；
 * 实心按钮会把视线从结果区抢走。
 */
.screenshot-edit-image-btn {
  margin-left: auto;
  border-color: rgba(214, 139, 60, 0.42);
  color: #f0d0a6;
}

/*
 * 问AI 页的输入区。
 *
 * 底色比卡片更暗一点（rgba 白 0.04 叠在深底上），让它读起来像「可以写字的凹槽」；
 * 与结果块一样是卡片内的独立块，不改动卡片本身的底色。
 */
.screenshot-ask {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

/*
 * 问题输入框。
 *
 * ── 为什么固定 `rows=3` 且不自动长高 ────────────────────────────────────
 * 卡片高度跟着内容走（reportHeight），输入框若能自动长高，用户每打一行窗口就长一截，
 * 在别的应用窗口旁边会显得一直在动。三行足够写一两句问题（需要更多时它会内部滚动）。
 *
 * ── 为什么 `resize: none` ───────────────────────────────────────────────
 * 这是无边框透明窗口，textarea 的原生拖角手柄是个系统控件，在这种窗口里拖拽会与
 * 窗口自身的拖动/边界判定打架（实测拖出一半后松手，卡片与被拖的框会错位）。
 */
.screenshot-ask-input {
  width: 100%;
  min-height: 3.6rem;
  padding: 0.5rem 0.6rem;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 0.6rem;
  background: rgba(255, 255, 255, 0.05);
  color: #f6efe6;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  line-height: 1.6;
  resize: none;
  /* 输入框必须能选中/编辑：整窗是 user-select:none，这里要显式打开 */
  user-select: text;
  -webkit-user-select: text;
  box-shadow: none;
}

.screenshot-ask-input::placeholder {
  color: rgba(255, 255, 255, 0.34);
}

.screenshot-ask-input:focus {
  border-color: rgba(214, 139, 60, 0.5);
  background: rgba(255, 255, 255, 0.07);
  outline: none;
}

/*
 * 输入框**不随任务禁用**：翻译在跑时用户完全可以先写自己的问题（面板一次只跑一个任务，
 * 但「写」与「跑」不冲突）。真正需要挡的是发送动作，那个由发送按钮的禁用态负责。
 */

/* 输入框下面那一行：左侧状态说明、右侧发送按钮 */
.screenshot-ask-foot {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.screenshot-ask-meta {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: rgba(255, 255, 255, 0.42);
  font-size: var(--text-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

/*
 * 附件缩略图行（2026-10-23：多图）。
 *
 * 换行（`flex-wrap`）而不是横向滚动：张数不设上限，横向滚动条在这么窄的卡片里
 * 既难拖又看不出还有几张；换行则一眼看全，行数多了由卡片高度上报自然把窗口撑高。
 */
.screenshot-ask-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

/* 一张缩略图 + 它右上角的移除按钮（移除按钮要相对它定位）。 */
.screenshot-ask-attachment {
  position: relative;
  flex: 0 0 auto;
}

/*
 * 缩略图本体是个按钮（点它 = 放大预览）。
 *
 * 3rem 而不是原来 1.5rem：既然现在能点开放大，它就要先让人看清「这是哪张图」——
 * 1.5rem 见方只够分辨颜色。3rem 下四张一行仍能放下，且不会顶高输入区太多。
 */
.screenshot-ask-thumb-btn {
  display: block;
  width: 3rem;
  height: 3rem;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 0.4rem;
  background: rgba(255, 255, 255, 0.04);
  cursor: zoom-in;
  overflow: hidden;
  /* 全局 button 样式带投影与 hover 位移，在这张卡片里必须显式清零（同 .screenshot-copy-btn） */
  box-shadow: none;
  transform: none;
}

.screenshot-ask-thumb-btn.is-active {
  border-color: rgba(214, 139, 60, 0.85);
  /* 正在预览的那张给一圈外发光：否则用户分不清下面那张大图对应的是谁。 */
  box-shadow: 0 0 0 1px rgba(214, 139, 60, 0.55);
}

/*
 * 全局 `button:hover` 的阴影 + `translateY(-1px)` 会把这排缩略图在悬停时抬起来，
 * 与「一整排固定的小方块」不符，且位移会让点击目标跳动。显式覆盖掉。
 * 选择器要与全局那条同形（含 `:hover:not(:disabled)`）才盖得住，见 .screenshot-copy-btn。
 */
.screenshot-ask-thumb-btn:hover:not(:disabled),
.screenshot-ask-thumb-btn:active:not(:disabled) {
  border-color: rgba(214, 139, 60, 0.7);
  color: inherit;
  box-shadow: none;
  transform: none;
}

.screenshot-ask-thumb-btn.is-active:hover:not(:disabled) {
  box-shadow: 0 0 0 1px rgba(214, 139, 60, 0.55);
}

.screenshot-ask-thumb {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/*
 * 移除按钮：压在缩略图右上角**之内**（不是挂在外面）。
 *
 * 为什么不做成「浮在缩略图外侧」（那更像系统的关闭点）：外扩会越过内容区右边界，
 * 被 `.screenshot-scroll` 的 `overflow-x: hidden` 裁掉一半 —— 最右那一张图的按钮
 * 就点不到了。放在内侧只遮住图片一个角（缩略图的边角通常没有内容），并且
 * 用半透明深底 + 描边把它和图片区分开。
 */
.screenshot-ask-thumb-remove {
  position: absolute;
  top: 0.1rem;
  right: 0.1rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 0.95rem;
  height: 0.95rem;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.3);
  border-radius: 999px;
  background: rgba(20, 18, 16, 0.82);
  color: rgba(255, 255, 255, 0.85);
  cursor: pointer;
}

.screenshot-ask-thumb-remove:hover:not(:disabled) {
  border-color: rgba(214, 139, 60, 0.8);
  color: #f0b06a;
  /* 同缩略图：全局 hover 的投影与位移在这里必须清零，否则小圆点会跳 */
  box-shadow: none;
  transform: none;
}

.screenshot-ask-thumb-remove svg {
  width: 0.62rem;
  height: 0.62rem;
}

/*
 * 放大预览（流内）。
 *
 * 宽度撑满内容宽（388px），高度封顶一个**固定像素**（16rem ≈ 256px）后由
 * `object-fit: contain` 等比缩放：既比 3rem 的缩略图看得清正文，又不会把
 * 「发送」按钮推出视野之外。展开后内容若超过窗口上限（PANEL_MAX_HEIGHT），
 * 由已有的 `.screenshot-scroll` 内部滚动 —— 与长译文的表现一致，不算特例。
 *
 * ⚠️ 高度刻意用 rem 而不是 vh：这张卡片的窗口高度是**跟着内容长**的（reportHeight），
 * 用 `40vh` 会形成正反馈 —— 窗口长高 → 40vh 变大 → 内容更高 → 窗口继续长，
 * 一路顶到 PANEL_MAX_HEIGHT 才停，用户会看到「点开一张图，窗口自己涨满」。
 *
 * 底色用卡片里最暗的一层，让图片边界一眼可辨（深色图不会和卡片融成一片）。
 */
.screenshot-ask-preview {
  position: relative;
  display: flex;
  /* 图片在上、按钮行在下：竖排之后按钮不再与图片共用一层像素 */
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.3rem;
  padding: 0.35rem;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 0.6rem;
  background: rgba(0, 0, 0, 0.32);
}

.screenshot-ask-preview img {
  display: block;
  max-width: 100%;
  /* 比原来少 1rem，把下面按钮行占掉的高度还给图片总高 */
  max-height: 15rem;
  border-radius: 0.35rem;
  object-fit: contain;
}

/*
 * 按钮行：撑满宽度，按钮右对齐 —— 与原来「右下角」的视觉位置一致，
 * 只是不再叠在图片上（截图右下角常常正好是报错行/文件路径，被压住就看不清了）。
 */
.screenshot-ask-preview-foot {
  display: flex;
  justify-content: flex-end;
  width: 100%;
}

/*
 * 按钮曾经是绝对定位的浮层，现在回到流内；选择器仍带 `.screenshot-ask-preview`
 * 前缀以抬高特异性：它同时带着 `.screenshot-copy-btn`，而那一族的样式在本文件里
 * **后面**才出现（`background: transparent`），同特异性会被后者盖掉，
 * 按钮就变成全透明、几乎看不见。
 */
.screenshot-ask-preview .screenshot-ask-preview-close {
  background: rgba(28, 25, 22, 0.86);
}

.screenshot-ask-preview .screenshot-ask-preview-close:hover:not(:disabled) {
  background: rgba(46, 42, 38, 0.95);
}

/*
 * 目标语言：结果标题行里的「翻译方向」控件（标题与「复制」之间）。
 *
 * 它靠 `.screenshot-result-title { flex: 1 }` 被推到行尾，「复制」紧随其后。
 * 这里是 `flex: 0 0 auto`，宽度完全由下面那个固定宽度的触发器决定。
 *
 * 为什么没有可见的文字标签：这一行可用宽度只有 388px
 *（卡片 420 − 左右各 1rem 内边距），中文标题 + 「目标语言」4 字 + 下拉 + 「复制」
 * 刚好占满，英文界面的 "Target language" 会把标题挤成省略号。
 * 下拉里显示的「中文简体」本身就说明了它是语言选择器，标签改挂在 aria-label
 * 与 tooltip 上（见模板里的按钮属性）。
 *
 * 不再需要 `position: relative`：自绘箭头现在挂在触发按钮**内部**（见
 * `.screenshot-language-select`），不再由这一层定位。
 */
.screenshot-language {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  margin-left: 0.5rem;
  margin-right: 0.5rem;
}

/*
 * 语言触发按钮。
 *
 * ── 为什么它现在是 `button` 而不是 `select` ─────────────────────────────────
 * 原因不在样式，而在窗口层级：原生 select 展开时 Chromium 会创建一扇独立的 NSWindow，
 * 那扇窗口拿不到本面板「浮在全屏之上」的能力，于是别的应用全屏时选项列表不出现。
 * 完整实测记录见 `<script setup>` 里 `languageMenuOpen` 的说明。
 *
 * 因此这里保留原来的外观数值（宽度、描边、圆角、深色底），只把「原生控件」换成
 * 「普通按钮 + 下面那个自绘列表」。因为按钮会吃到 `src/style.css:231` 给所有 button
 * 套的 neumorphic 浮雕阴影，`box-shadow: none` 在这里是必须的（同 `.screenshot-action-btn`）。
 *
 * 宽度给固定 `6.6rem`：结果标题行里同时有标题、下拉、复制三样东西，而卡片只有 420px
 *（内容区 388px）。固定宽度让下拉的宽度与选项文案无关，切换语言时「复制」不会左右跳；
 * 宽度也要够放下「中文简体」「阿拉伯语」这类中文名（最长 5 字），
 * 英文界面下的 "Traditional Chinese" 会靠省略号收尾 —— 完整名在 title 里可见。
 */
.screenshot-language-select {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 6.6rem;
  min-width: 0;
  min-height: 1.7rem;
  padding: 0 1.4rem 0 0.55rem;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 0.5rem;
  background: rgba(255, 255, 255, 0.06);
  color: rgba(255, 255, 255, 0.88);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
  box-shadow: none;
}

/* hover / active 也要显式压掉全局那条（见 `.screenshot-action-btn` 里对特异性的说明） */
.screenshot-language-select:hover:not(:disabled) {
  border-color: rgba(255, 255, 255, 0.24);
  background: rgba(255, 255, 255, 0.1);
  color: rgba(255, 255, 255, 0.88);
  transform: none;
  box-shadow: none;
}

.screenshot-language-select:active:not(:disabled) {
  transform: none;
  box-shadow: none;
}

.screenshot-language-select:focus-visible {
  outline: 2px solid rgba(255, 255, 255, 0.72);
  outline-offset: 2px;
}

.screenshot-language-select:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

/* 当前语言名：选项名过长（英文界面 "Traditional Chinese"）时省略，不把行撑破 */
.screenshot-language-current {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/*
 * 展开后的选项列表。
 *
 * 两个关键点：
 *   1. **在流内**，不是绝对定位浮层 —— 卡片高度就是窗口高度，浮层会被窗口边界与
 *      `.screenshot-scroll` 的 overflow 裁掉；流内则由既有的高度上报把窗口撑开。
 *   2. 自身 `max-height` + 内部滚动 —— 14 个选项约 336px，加上卡片其余内容会超过
 *      窗口上限（PANEL_MAX_HEIGHT，或屏幕太矮时的工作区高度）。到上限时列表自己滚，
 *      而不是把卡片顶出屏幕。
 *
 * 底色用不透明深色（不是 rgba 半透明）：它盖在译文之上（视觉上压住下方内容），
 * 半透明会让底下的文字透出来，14 行选项会糊成一片。
 */
.screenshot-language-menu {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  max-height: 13.5rem;
  margin-top: 0.5rem;
  padding: 0.3rem;
  overflow-y: auto;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 0.6rem;
  background: #1c1916;
}

/*
 * 单个选项。
 *
 * 与触发按钮同一套 `box-shadow: none` + `transform: none` 处理（全局 button 规则会
 * 给每一条都套上浮雕阴影与 hover 位移，14 条叠在一起会明显跳动）。
 */
.screenshot-language-option {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.32rem 0.5rem;
  border: none;
  border-radius: 0.4rem;
  background: transparent;
  color: rgba(255, 255, 255, 0.86);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  font-weight: 600;
  line-height: 1.4;
  text-align: left;
  cursor: pointer;
  box-shadow: none;
}

.screenshot-language-option:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.09);
  color: #fff;
  box-shadow: none;
  transform: none;
}

.screenshot-language-option:active:not(:disabled) {
  transform: none;
  box-shadow: none;
}

/* 当前选中的那条：底色 + 勾选图标双标记，不靠颜色单独区分 */
.screenshot-language-option.is-active {
  background: rgba(214, 139, 60, 0.18);
  color: #f6efe6;
}

.screenshot-language-option-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.screenshot-language-check {
  flex: 0 0 auto;
  width: 0.75rem;
  height: 0.75rem;
  color: rgba(214, 139, 60, 0.95);
}

/* 自绘箭头：绝对定位在触发按钮右端，pointer-events 关掉以免挡住点击 */
.screenshot-language-chevron {
  position: absolute;
  right: 0.5rem;
  width: 0.75rem;
  height: 0.75rem;
  color: rgba(255, 255, 255, 0.6);
  pointer-events: none;
  transition: transform var(--transition-fast);
}

/* 展开时箭头翻转，让「列表开着」这件事有视觉反馈 */
.screenshot-language-chevron.is-open {
  transform: rotate(180deg);
}

/*
 * 按钮样式。
 *
 * 为什么这里必须显式写 `box-shadow: none`：
 *   `src/style.css:231` 给**所有** button 套了 neumorphic 浮雕阴影，
 *   `--shadow-raised-sm` 里的 `rgba(255, 252, 247, 0.92)` 就是那圈白影。它是为
 *   「大面积浅奶油底按钮」设计的，放到深色半透明卡片上只会糊出一圈脏白边。
 *   而这些 scoped 规则此前只覆盖了 background / border / color —— 特异性再高也没用，
 *   因为**这里根本没声明 box-shadow**，浏览器自然采用全局那条。实测（可用态）：
 *     box-shadow = rgba(168,150,130,.24) 4px 4px 12px, rgba(255,252,247,.92) -4px -4px 12px
 *   全局还有两条同属性规则会被带到卡片上，必须一并压住：
 *     button:hover:not(:disabled)  (0,2,1) → 更重的白影 + translateY(-1px)（按钮会跳一下）
 *     button:active:not(:disabled) (0,2,1) → 内阴影
 *   本文件同名规则带上 :hover / :active 后特异性为 (0,3,0)（scoped 还会再加一个属性
 *   选择器），足以覆盖。
 *
 * ⚠️ 断言这类样式时，必须先把按钮切到**可用态**：`button:disabled { box-shadow: none }`
 *    会在禁用态把问题完全掩盖掉，从而得到「已经没阴影了」的假通过。
 */
.screenshot-action-btn,
.screenshot-close-btn {
  min-height: 2.2rem;
  padding: 0 0.9rem;
  border-radius: 0.7rem;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 600;
  cursor: pointer;
  box-shadow: none;
  /* 反馈不用 transform：全局 hover 的 translateY(-1px) 也要一起归零 */
  transform: none;
  transition:
    background-color var(--transition-fast),
    border-color var(--transition-fast),
    color var(--transition-fast);
}

/* 反馈只靠底色/边框的轻微提亮，保持清淡 */
.screenshot-action-btn:hover:not(:disabled),
.screenshot-close-btn:hover:not(:disabled) {
  box-shadow: none;
  transform: none;
}

.screenshot-action-btn:active:not(:disabled),
.screenshot-close-btn:active:not(:disabled) {
  box-shadow: none;
  transform: none;
}

.screenshot-action-btn {
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.06);
  color: rgba(255, 255, 255, 0.88);
}

.screenshot-action-btn:hover:not(:disabled) {
  border-color: rgba(255, 255, 255, 0.24);
  background: rgba(255, 255, 255, 0.12);
  color: #ffffff;
}

.screenshot-action-btn:active:not(:disabled) {
  background: rgba(255, 255, 255, 0.16);
}

/*
 * 主操作（AI翻译）：只比另一个多一点暖色倾向，不再用实心渐变。
 * 放在 .screenshot-action-btn 之后 —— 两者特异性相同（0,2,0 / 0,3,0），靠文档顺序取胜。
 */
.screenshot-action-btn-primary {
  border-color: rgba(214, 139, 60, 0.46);
  background: rgba(214, 139, 60, 0.2);
  color: #f5e2c6;
}

.screenshot-action-btn-primary:hover:not(:disabled) {
  border-color: rgba(214, 139, 60, 0.62);
  background: rgba(214, 139, 60, 0.3);
  color: #fdf3e4;
}

.screenshot-action-btn-primary:active:not(:disabled) {
  background: rgba(214, 139, 60, 0.36);
}

/*
 * 停止按钮（「问AI」回答中时出现在发送按钮左侧）。
 *
 * ── 为什么是中性灰而不是红色 ────────────────────────────────────────────────
 * 红色在这张卡片上是「出错」的语义（错误行用的就是红调）。而停止是用户自己的
 * 正常动作，答案并没有失败 —— 让它看起来像报错，用户会以为服务坏了。
 * 这里沿用普通按钮的底色，只把边框调得偏冷、略亮一点：既能在旁边那颗暖色
 * 主操作（「回答中…」）边上被看见，又不会被读成警告。
 *
 * ── 为什么与发送按钮同一行、且在它左边 ──────────────────────────────────────
 * 回答中时发送按钮变成「回答中…」并禁用，用户的手已经在那个位置附近；
 * 停止放在紧邻它的左侧，是「打断正在发生的事」最直觉的位置。
 */
.screenshot-action-btn-stop {
  flex: 0 0 auto;
  border-color: rgba(150, 190, 230, 0.4);
  background: rgba(150, 190, 230, 0.12);
  color: #dbe8f6;
}

.screenshot-action-btn-stop:hover:not(:disabled) {
  border-color: rgba(150, 190, 230, 0.62);
  background: rgba(150, 190, 230, 0.2);
  color: #f2f8ff;
}

.screenshot-action-btn:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.screenshot-action-btn:disabled:not([disabled='true']) {
  cursor: wait;
}

/*
 * 关闭按钮：状态栏里的方形图标按钮。
 *
 * 为什么要覆盖上面那条共用规则里的 min-height / padding：
 *   共用规则是按「文字按钮」定的（min-height 2.2rem、左右各 0.9rem 内边距），
 *   套到一个纯图标按钮上会变成一个 2.2rem 高的横条，比状态栏还高。
 * 这里的规则与共用规则特异性相同（都是单个类选择器），靠**文档顺序**取胜，
 * 因此必须写在共用规则之后。
 */
.screenshot-close-btn {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 1.55rem;
  min-width: 1.55rem;
  height: 1.55rem;
  min-height: 1.55rem;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 0.45rem;
  background: transparent;
  color: rgba(255, 255, 255, 0.7);
}

.screenshot-close-btn svg {
  width: 0.85rem;
  height: 0.85rem;
}

.screenshot-close-btn:hover:not(:disabled) {
  border-color: rgba(255, 255, 255, 0.26);
  background: rgba(255, 255, 255, 0.08);
  color: #ffffff;
}

/* 补上 active：只写 hover 的话「关闭」按下时毫无变化（实测 bg 恒为 transparent）。 */
.screenshot-close-btn:active:not(:disabled) {
  background: rgba(255, 255, 255, 0.14);
}

.screenshot-hint {
  margin: 0;
  color: rgba(255, 255, 255, 0.58);
  font-size: var(--text-xs);
}

.screenshot-error {
  margin: 0;
  padding: 0.5rem 0.7rem;
  border: 1px solid rgba(199, 91, 91, 0.36);
  border-radius: 0.6rem;
  background: rgba(199, 91, 91, 0.16);
  color: #f0b8ae;
  font-size: var(--text-xs);
}

.screenshot-result {
  border-top: 1px solid rgba(255, 255, 255, 0.1);
  padding-top: 0.6rem;
}

/*
 * 划词模式下「选中的原文」预览块。
 *
 * 为什么用比译文更弱的底色与更矮的行高：它是**输入**（用户刚选过、已经见过一遍），
 * 译文才是这次要看的产物。两者视觉权重相同的话，小块卡片里会立刻分不清哪段是结果。
 * 上边框与译文块同一条（`.screenshot-result`），因此这里不再加 border-top。
 *
 * `max-height` + 内部滚动是关键：用户可能选了一整页（几十行），若让它自然撑开，
 * 卡片会被这段「已经看过的文字」占满，译文反而要往下滚才看得到。
 */
.screenshot-selection {
  padding: 0.5rem 0.6rem;
  border: 1px solid rgba(255, 255, 255, 0.07);
  border-radius: 0.6rem;
  background: rgba(255, 255, 255, 0.03);
}

.screenshot-selection-head {
  display: flex;
  align-items: center;
  color: rgba(255, 255, 255, 0.42);
  font-size: var(--text-xs);
  font-weight: 700;
}

.screenshot-selection-text {
  margin: 0.35rem 0 0;
  max-height: 5.6rem;
  overflow-y: auto;
  color: rgba(246, 239, 230, 0.62);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  /* 原文也允许选中：用户常常想对照着复制一半走 */
  user-select: text;
  -webkit-user-select: text;
}

/*
 * 截图内容块里的那幅图。
 *
 * 与上方的「选中的原文」共用 .screenshot-selection 的容器样式（同一类东西：都是这一次的
 * **输入**），这里只补图自己的两条约束：
 *
 *   - `max-height` 封顶 7rem：卡片窗口最高 560px（PANEL_MAX_HEIGHT），译文随时可能很长；
 *     让长截图按原比例铺满会把译文挤出可视区，而用户来这张卡片的目的是看译文。
 *     7rem 足以认出「框的是哪一块」，要读细节就去问AI 页点缩略图放大。
 *     ⚠️ 用 rem 而不是 vh：窗口高度是跟着内容长的（reportHeight），vh 会形成正反馈。
 *   - `object-fit: contain` + `width: 100%`：竖长图与横宽图都不裁切，也不留白边错位。
 */
.screenshot-shot-image {
  display: block;
  width: 100%;
  max-height: 7rem;
  margin-top: 0.35rem;
  border-radius: 0.35rem;
  /* 深色截图直接压在深色卡片上会糊成一片，给一条极淡的描边界定边界 */
  outline: 1px solid rgba(255, 255, 255, 0.06);
  outline-offset: -1px;
  /*
   * 底色：`object-fit: contain` 在极窄高的图（竖条状选区）左右会留出空白，
   * 没有底色的那块和卡片融成一片，会让人以为图被切掉了一块。
   */
  background: rgba(255, 255, 255, 0.03);
  object-fit: contain;
  -webkit-user-drag: none;
}

/*
 * 展开态：24rem。
 *
 * 为什么封在 24rem 而不是「按比例铺满」：窗口上限 560px（PANEL_MAX_HEIGHT），
 * 再高就只剩一屏图、译文要滚很远才看得到。24rem 刚好占到窗口的一半上下 ——
 * 主体仍留在视野里，同时足够读到截图里的小字。
 * 同样用 rem 不用 vh（窗口高度随内容长，vh 会形成正反馈，见上面的说明）。
 */
.screenshot-shot-image.is-expanded {
  max-height: 24rem;
}

/*
 * 「展开 / 收起」按钮：挂在标题行行尾（`margin-left: auto`）。
 *
 * 沿用 `.screenshot-copy-btn` 的小尺寸描边样式，尺寸再收一档：
 * 它是这一行的附属动作，不该比标题更抢眼。行高与基线对齐由父级的 `align-items: center` 保证。
 *
 * 选择器带父级前缀是为了抬高特异性：本文件里 `.screenshot-copy-btn` 的规则在后面出现，
 * 同特异性会把这里的 padding / font-size 盖回它自己那套（同 .screenshot-ask-preview-close 的理由）。
 */
.screenshot-selection-head .screenshot-shot-toggle {
  margin-left: auto;
  padding: 0.1rem 0.45rem;
  font-size: var(--text-2xs);
}

/*
 * 取词失败时的「打开辅助功能设置」按钮所在行。
 *
 * 单独一层而不直接塞进按钮行：上方那排按钮（翻译 / 提取文字）在没有输入时点了也没用，
 * 把它们与「去授权」并排会让用户以为两者等价。这一行只在缺权限时出现，语义唯一。
 */
.screenshot-permission {
  display: flex;
}

.screenshot-result-head {
  display: flex;
  align-items: center;
  color: rgba(255, 255, 255, 0.62);
  font-size: var(--text-xs);
  font-weight: 700;
}

/* 标题吃掉剩余宽度：语言下拉与「复制」因此被推到行尾，不会浮在标题旁边 */
.screenshot-result-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.screenshot-copy-btn {
  padding: 0.15rem 0.5rem;
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: 999px;
  background: transparent;
  color: rgba(255, 255, 255, 0.7);
  font-size: var(--text-xs);
  font-weight: 600;
  cursor: pointer;
  /* 与上方按钮同因：全局按钮阴影必须显式清零（禁用态会掩盖，见那处注释） */
  box-shadow: none;
  transform: none;
  transition:
    background-color var(--transition-fast),
    border-color var(--transition-fast),
    color var(--transition-fast);
}

.screenshot-copy-btn:hover:not(:disabled) {
  border-color: rgba(255, 255, 255, 0.32);
  background: rgba(255, 255, 255, 0.08);
  color: #ffffff;
  box-shadow: none;
  transform: none;
}

.screenshot-copy-btn:active:not(:disabled) {
  background: rgba(255, 255, 255, 0.14);
  box-shadow: none;
  transform: none;
}

/*
 * 去掉阴影后，键盘焦点只靠全局那条 `outline: 2px solid var(--primary-ring)`。
 * 主色环（--primary-ring 是暖棕）压在深色卡片上对比偏低，这里换成亮一档的描边，
 * 保证「无阴影」不等于「无焦点指示」。
 */
.screenshot-action-btn:focus-visible,
.screenshot-close-btn:focus-visible,
.screenshot-copy-btn:focus-visible {
  outline: 2px solid rgba(255, 255, 255, 0.72);
  outline-offset: 2px;
}

.screenshot-result-text {
  margin: 0.45rem 0 0;
  color: #f6efe6;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
  /* 结果允许选中复制（与整窗的 user-select:none 相反） */
  user-select: text;
  -webkit-user-select: text;
}

/*
 * 截图源图：只用于编码时读取像素，不参与视觉。
 *
 * 不能 `display: none` / `visibility: hidden`：某些 Chromium 版本对不可见 img 会推迟
 * 解码，`drawImage` 就可能画不出内容。用「零尺寸 + 不透明度 0」保证它仍被解码。
 */
.screenshot-source {
  display: block;
  width: 0;
  height: 0;
  opacity: 0;
  pointer-events: none;
  -webkit-user-drag: none;
}
</style>

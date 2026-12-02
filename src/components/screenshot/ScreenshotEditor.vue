<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import jsQR from 'jsqr'
import { bridge } from '@/bridge'
import type { ScreenshotEditorRequestPayload } from '@shared/bridge/ipc'

/**
 * 截图编辑器（独立窗口，`forge_mode=screenshot-editor`）。
 *
 * ── 形态 ────────────────────────────────────────────────────────────────
 * 顶部一条拖拽条（标题 + 关闭），中间一块可滚动 / 自适应的画布，底部一条工具条。
 * 与结果面板（420px 小卡片）是**两扇不同的窗口**，理由见 electron/screenshot/editor.ts 文件头。
 *
 * ── 渲染模型：模型层 + 一张画布，而不是「每次操作都直接改像素」───────────
 * 所有标注都是一条**可重放的矢量化指令**（`Annotation`）：矩形、箭头、文字、马赛克……
 * 都记在 `annotations` 数组里，任何一次变化（新增 / 撤回 / 拖动中）都重画一遍：
 *
 *     drawImage(底图) → 逐条 drawAnnotation() → 交付
 *
 * 这样「撤回」= 从数组里弹掉最后一条（不需要保存历史位图，内存与实现都简单），
 * 「下载 / 复制 / 固定到屏幕」= 用同一套绘制函数把结果画进一张离屏画布（所见即所得，
 * 不会出现「导出的图与屏幕上不一样」这类经典问题）。
 *
 * ── 坐标系：一切以**图像像素**为准 ──────────────────────────────────────
 * 画布在 CSS 里被缩放（图比窗口大时缩小显示），但内部宽高恒等于图像像素尺寸。
 * 因此鼠标事件要先除以 `viewScale` 再记账，标注的线宽 / 字号也只在绘制时乘以 viewScale，
 * 而不是把「显示像素」混进模型 —— 否则同一张标注在不同窗口大小下会被烙成不同粗细。
 *
 * ── 保存到剪贴板 ────────────────────────────────────────────────────────
 * 走主进程 `nativeImage` + `clipboard.writeImage`（渲染层的 `navigator.clipboard.write`
 * 在 Electron 里写图片不可靠，与 src/utils/image-copy.ts 同一结论）。
 */

const { t, locale } = useI18n()

/**
 * 交给主进程拼的临时页面（固定到屏幕的小窗）用的语言。
 *
 * 那个页面是主进程直接写出来的 HTML，拿不到 vue-i18n，只能由这里把当前语言递过去；
 * 主进程侧按 `TEMP_PAGE_TEXTS` 取文案（英 / 中两套）。除英文外一律按简体中文，
 * 与本应用支持的两种语言一致。
 */
const tempPageLocale = computed<'zh-CN' | 'en'>(() => (locale.value === 'en' ? 'en' : 'zh-CN'))

/** 工具条上的工具 id。顺序即视觉顺序，与截图工具（Snipaste / 微信）的习惯一致。 */
type ToolId =
  | 'rect'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'pen'
  | 'text'
  | 'tag'
  | 'mosaic'
  | 'highlight'
  | 'watermark'

const TOOLS: Array<{ id: ToolId; labelKey: string; shortcut?: string }> = [
  { id: 'rect', labelKey: 'screenshot.editor.tools.rect', shortcut: 'R' },
  { id: 'ellipse', labelKey: 'screenshot.editor.tools.ellipse', shortcut: 'O' },
  { id: 'line', labelKey: 'screenshot.editor.tools.line', shortcut: 'L' },
  { id: 'arrow', labelKey: 'screenshot.editor.tools.arrow', shortcut: 'A' },
  { id: 'pen', labelKey: 'screenshot.editor.tools.pen', shortcut: 'P' },
  { id: 'text', labelKey: 'screenshot.editor.tools.text', shortcut: 'T' },
  { id: 'tag', labelKey: 'screenshot.editor.tools.tag', shortcut: 'N' },
  { id: 'mosaic', labelKey: 'screenshot.editor.tools.mosaic', shortcut: 'M' },
  { id: 'highlight', labelKey: 'screenshot.editor.tools.highlight', shortcut: 'H' },
  { id: 'watermark', labelKey: 'screenshot.editor.tools.watermark' },
]

/** 可选的标注颜色（与深色画布对比度都足够）。 */
const COLORS = ['#ff5a4d', '#f5a623', '#ffd60a', '#3ddc84', '#3aa0ff', '#c86bff', '#ffffff', '#111111'] as const
const STROKE_WIDTHS = [2, 3, 5, 8] as const

/**
 * 一条标注。
 *
 * 用「扁平结构 + 少数字段」而不是每种标注一个类型：重放时只需一个 switch，
 * 序列化（撤回栈 / 未来的保存草稿）也就没有判别联合的麻烦。
 */
interface Annotation {
  tool: ToolId
  color: string
  /** 线宽（图像像素）；text / tag / watermark 用它的 1/2 作为视觉粗细。 */
  width: number
  /** 起点 / 终点（图像像素）。矩形与椭圆取这两点的包围盒。 */
  x1: number
  y1: number
  x2: number
  y2: number
  /** 画笔的轨迹点（仅 pen 使用，图像像素）。 */
  points?: Array<{ x: number; y: number }>
  /** 文本内容（text / tag / watermark）。 */
  text?: string
  /** 马赛克的块尺寸（图像像素）；缺省按线宽推算。 */
  block?: number
}

const rootElement = ref<HTMLElement | null>(null)
const stageElement = ref<HTMLElement | null>(null)
const canvasElement = ref<HTMLCanvasElement | null>(null)
const textInputElement = ref<HTMLTextAreaElement | null>(null)

/** 当前工具与样式。 */
const tool = ref<ToolId>('rect')
const color = ref<string>(COLORS[0])
/**
 * 默认线宽取第三档（5px）。
 *
 * 第一档（2px）在高分屏的截图上细得几乎看不见，第二档（3px）也只是勉强 ——
 * 而「框一块东西」是编辑器的第一个动作，默认值必须一落笔就看得清，因此取第二档。
 */
const strokeWidth = ref<number>(STROKE_WIDTHS[1])
/** 马赛克的尺寸档（块越大越模糊）。 */
const mosaicStrength = ref(12)
/** 水印文案（可编辑，默认就是产品名）。 */
const watermarkText = ref('8-forge-ai')
/**
 * 标签文案（工具条上的「自定义标签」，可留空）。
 *
 * 留空 = 这个输入框不预填任何内容（新增标签时默认内容为空字符串，需求），用户直接在
 * 输入框里写；工具条上填了值则预填成它 —— 需求明确要求「标签不能只会递增数字」，
 * 版本号 / 章节名 / 关键字都要能写。
 *
 * 留空提交 = 什么都不落下（见 `commitText`）。早先这里有个「留空兜底成递增编号」的
 * 逻辑，但需求明确要求「没有内容就默认关闭输入框」，因此那条兜底已经去掉。
 */
const tagText = ref('')

/** 底图（编辑器加载的那张截图）。 */
let baseImage: HTMLImageElement | null = null
/** 图像像素尺寸。 */
const imageWidth = ref(0)
const imageHeight = ref(0)
/** 画布在窗口里的显示缩放比（1 = 原始大小）。 */
const viewScale = ref(1)
/**
 * 缩放模式。
 *
 *   · `'fit'`    —— 跟随窗口（默认，只缩不放，见 fitToStage）；
 *   · `'manual'` —— 用户自己定过比例（按钮 / ⌘+ / 滚轮 / 捏合），此后窗口变大变小时
 *                  **不再**自动改比例 —— 否则「我放大到 200% 看细节，顺手把窗口拉宽
 *                  一点，图又缩回 60%」会立刻破坏刚才的观察位置。
 *
 * 两种模式共用同一个 `viewScale`：缩放只改「画布在屏幕上多大」，
 * `annotations` 里的坐标始终是图像像素（见文件头的坐标系说明），因此
 * 矩形 / 文本等标注与底图的相对位置在任何比例下都天然一致 —— 不需要也不应该
 * 为标注另存一份「显示坐标」。
 */
const zoomMode = ref<'fit' | 'manual'>('fit')
/** 缩放上下限：10% 足够把整张长截图缩成缩略图，800% 足够看清单个像素。 */
const ZOOM_MIN = 0.1
const ZOOM_MAX = 8
/** 已提交的标注（重放的唯一数据源）。 */
const annotations = ref<Annotation[]>([])
/** 正在画的那一条（未提交，重放时追加在末尾）。 */
const draft = ref<Annotation | null>(null)
/**
 * 当前选中的标注下标（`annotations` 里的位置）。
 *
 * 「选中」在截图编辑器里同时是两件事的入口：
 *   1. 拖拽移动 —— 按住已画好的图形可以挪位置（需求：「再次点击的话，可以拖拽改变矩形的位置」）；
 *   2. 退格删除 —— 刚画完的那条默认就是选中的，按退格 / Delete 立刻撤掉
 *      （需求：「可以点击键盘上的退格按钮去删除刚才追加的标记」）。
 *
 * 用下标而不是对象引用：`annotations` 每次变化都换成新数组（Vue 才能感知），
 * 对象引用会失效，而下标在「只追加 / 只删末尾」这两种最常见的变化里仍然指向同一条。
 * 变化幅度大（撤回、换图）时由 `undo()` / `applyEditorRequest` 直接置空。
 */
const selectedIndex = ref<number | null>(null)
/** 是否有图（没图时工具条与画布都不可用）。 */
const hasImage = ref(false)
/** 状态条提示（保存成功 / 识别结果等）。 */
const statusText = ref('')
/** 文字输入框是否可见（text / tag 工具点下之后）。 */
const textEditing = ref(false)
const textValue = ref('')
const textAnchor = ref({ x: 0, y: 0 })
/**
 * 输入框在**视口**里的落点（px）。
 *
 * ── 为什么不用「按画布中心算百分比」那一套 ──────────────────────────────
 * 上一版是 `left: calc(50% - 画布宽/2 + x * viewScale)`：它默认「画布中心 = 容器中心」，
 * 但画布区是 `overflow: auto` 的滚动容器（图比窗口大时），一旦用户滚过，或者出现滚动条
 * 改变了容器宽度，输入框就会落到离点击处很远的地方 —— 表现就是「点了文本工具，
 * 却看不到输入框」。现在改成点击时直接用 `canvas.getBoundingClientRect()` 换算成视口
 * 坐标（`position: fixed`），与滚动、缩放、容器内边距全部解耦。
 */
const textEditorPos = ref({ left: 0, top: 0 })
/** 编辑器窗口的准备状态：加载中时显示一层蒙层，避免用户对着空白窗口乱点。 */
const loading = ref(true)

/** 历史记录：每提交一条就压栈。撤回只回退**标注**，不改底图。 */
const history: Annotation[][] = []

const canUndo = computed(() => annotations.value.length > 0)
const activeToolLabel = computed(() => {
  const found = TOOLS.find((item) => item.id === tool.value)
  return found ? t(found.labelKey) : ''
})
/** 文字类工具点一下就要弹输入框（它们是「点哪里写哪里」，不靠拖拽）。 */
const isTextTool = computed(() => tool.value === 'text' || tool.value === 'tag')
/** 输入框的款式：标签小一点、文本宽一点。 */
const textEditorStyle = computed(() => ({
  left: `${textEditorPos.value.left}px`,
  top: `${textEditorPos.value.top}px`,
}))

function toast(message: string) {
  statusText.value = message
  window.setTimeout(() => {
    if (statusText.value === message) statusText.value = ''
  }, 2400)
}

/* ─────────────────────────── 画布与绘制 ─────────────────────────── */

/**
 * 重画整块画布。
 *
 * 顺序：底图 → 已提交标注 → 草稿（正在画的那条最后，永远在最上面）。
 * 拖动过程中每次 pointermove 都会调它一次 —— 在中等尺寸的截图（~2M 像素）上
 * 一次全量重绘是 2~4ms，比「只重绘变化区域」的实现风险低得多（后者要维护脏矩形，
 * 一旦算漏就会出现「画完一条线，前一条被擦掉一半」）。
 */
function redraw() {
  const canvas = canvasElement.value
  const ctx = canvas?.getContext('2d')
  if (!canvas || !ctx || !baseImage) return
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(baseImage, 0, 0, imageWidth.value, imageHeight.value)
  /*
   * 拖动 / 缩放已有标注时**不需要**特殊处理：`onPointerMove` 已经把
   * `annotations[drag.index]` 换成了变换后的版本，因此这里照常逐条绘制就是
   *「手指上的那一条」。
   */
  for (const item of annotations.value) drawAnnotation(ctx, item, false)
  if (draft.value) drawAnnotation(ctx, draft.value, true)
  /*
   * 选中框：只在「没有新图形正在画」时显示。
   * 画新图形时那一圈虚线是多余的（图形本身已经在跟着指针走），
   * 还可能让人误以为它已经落盘了。
   */
  if (!draft.value) {
    const selected = selectedIndex.value === null ? null : annotations.value[selectedIndex.value]
    if (selected) drawSelectionBox(ctx, selected)
  }
}

/** 画一条标注。`preview` 为真时（草稿）跳过马赛克的实际采样，改用半透明灰示意。 */
function drawAnnotation(ctx: CanvasRenderingContext2D, item: Annotation, preview: boolean) {
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = item.color
  ctx.fillStyle = item.color
  ctx.lineWidth = item.width

  switch (item.tool) {
    case 'rect': {
      const rect = normalizeRect(item)
      ctx.strokeRect(rect.x, rect.y, rect.width, rect.height)
      break
    }
    case 'ellipse': {
      const rect = normalizeRect(item)
      ctx.beginPath()
      ctx.ellipse(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
        Math.max(rect.width / 2, 0.5),
        Math.max(rect.height / 2, 0.5),
        0,
        0,
        Math.PI * 2,
      )
      ctx.stroke()
      break
    }
    case 'line': {
      ctx.beginPath()
      ctx.moveTo(item.x1, item.y1)
      ctx.lineTo(item.x2, item.y2)
      ctx.stroke()
      break
    }
    case 'arrow': {
      drawArrow(ctx, item)
      break
    }
    case 'pen': {
      const points = item.points ?? []
      if (points.length < 2) break
      ctx.beginPath()
      ctx.moveTo(points[0]!.x, points[0]!.y)
      for (let index = 1; index < points.length; index += 1) {
        ctx.lineTo(points[index]!.x, points[index]!.y)
      }
      ctx.stroke()
      break
    }
    case 'text': {
      drawText(ctx, item)
      break
    }
    case 'tag': {
      drawTag(ctx, item)
      break
    }
    case 'highlight': {
      /*
       * 高亮：半透明宽笔画。
       *
       * 用 `multiply` 混合而不是直接叠一层黄：截图底色多半是浅色，直接叠加会把文字
       * 盖得更淡；multiply 等价于「荧光笔压过去」，字仍然清楚。
       */
      const rect = normalizeRect(item)
      ctx.globalCompositeOperation = 'multiply'
      ctx.globalAlpha = 0.45
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height)
      break
    }
    case 'mosaic': {
      const rect = normalizeRect(item)
      if (preview || item.x1 === item.x2) {
        // 草稿阶段不做像素采样（每次 move 都重采样会很卡），先给个示意块。
        ctx.globalAlpha = 0.35
        ctx.fillStyle = '#8a8a8a'
        ctx.fillRect(rect.x, rect.y, rect.width, rect.height)
        break
      }
      applyMosaic(ctx, rect, item.block ?? mosaicStrength.value)
      break
    }
    case 'watermark': {
      drawWatermark(ctx, item)
      break
    }
    default:
      break
  }
  ctx.restore()
}

function normalizeRect(item: Annotation) {
  const x = Math.min(item.x1, item.x2)
  const y = Math.min(item.y1, item.y2)
  return { x, y, width: Math.abs(item.x2 - item.x1), height: Math.abs(item.y2 - item.y1) }
}

/* ─────────────────── 选中 / 命中测试 / 移动 ─────────────────── */

/**
 * 文字宽度的真实测量（离屏 2D context，懒建一次）。
 *
 * 上一版是按「每个字符 0.62em」硬算的：那对英文大致成立，但截图里绝大多数是中文，
 * 一个汉字实际就是 1em —— 估出来的盒比文字窄将近 40%。后果不只是「选中框比字短一截」，
 * 更实际的：四角手柄钉在盒子的角上，拖右下手柄时用户以为拖的是文字右下角，
 * 实际上离文字还有一段距离，放大缩小的比例也就跟着算偏。
 *
 * 拿不到 context（极早期 / 测试环境）时退回按字符宽度估算，仍然比固定 0.62 准：
 * CJK 与全角符号按 1em，其余按 0.6em。
 */
let measureContext: CanvasRenderingContext2D | null = null

function textWidthOf(content: string, fontSize: number, weight = 600): number {
  if (!content) return 0
  /*
   * 建这个 context 可能失败（离屏 canvas 不可用 / 非浏览器环境），因此整段包在
   * try 里：`typeof document` 只是第一道闸，`getContext` 返回 null 或直接抛错都见过。
   * 失败之后 `measureContext` 保持 null，下面走估算分支 —— 不留一个「每帧都再试一次
   * 再抛一次」的路径。
   */
  if (!measureContext && typeof document !== 'undefined') {
    try {
      measureContext = document.createElement('canvas').getContext('2d')
    } catch {
      measureContext = null
    }
  }
  if (measureContext) {
    measureContext.font = `${weight} ${fontSize}px -apple-system, "PingFang SC", "Helvetica Neue", sans-serif`
    return measureContext.measureText(content).width
  }
  let width = 0
  for (const char of content) {
    // CJK / 全角标点（码点 > 0x2E7F）按一个字宽算，其余按西文比例。
    width += char.codePointAt(0)! > 0x2e7f ? fontSize : fontSize * 0.6
  }
  return width
}

/**
 * 标签的几何（图像像素）：绘制、命中、选中框共用这一份，三者不会再各算一套。
 *
 * ── 为什么不再按「1~2 字画圆」切分 ────────────────────────────────────────
 * 上一版把「两字以内」一律画成直径 = 1.9em 的**实心圆**。对默认序号（`1`）没问题，
 * 但对两个汉字就塌了：字号 18 时圆直径 34px，而「方法」实测 31px —— 左右各只剩
 * 1.5px，字几乎贴着边走，看着像被裁过；同一个圆里的「1」左右各有 14px 空白。
 * 留白 = (1.9em − 文字宽) / 2，内容越宽留白越少，所以问题恰好只在「两字」这一档
 * 暴露（三字以上走的是胶囊，左右固定 0.7em，反而正常）。
 *
 * 现在两种形状统一成**胶囊**：左右留白固定 TAG_PADDING_EM，宽度随内容走。
 * 但宽度不小于高度，于是单个字符仍然落在「直径 1.9em 的圆」里 —— 默认序号的
 * 外观和之前完全一致，只有「内容宽到快顶边」的那些标签会横向长出圆角。
 *
 * 胶囊的圆角半径 = 半高，因此：宽度 = 高度 时就是正圆，稍宽时是胶囊，语义连续。
 */
const TAG_HEIGHT_EM = 1.9
/** 单侧留白。0.62em ≈ 一个 18px 标签左右各 11px，对汉字与西文都够。 */
const TAG_PADDING_EM = 0.62

function tagGeometryOf(content: string, fontSize: number, measuredWidth?: number) {
  const height = Math.round(fontSize * TAG_HEIGHT_EM)
  const padding = Math.round(fontSize * TAG_PADDING_EM)
  const textWidth = measuredWidth ?? textWidthOf(content, fontSize, 700)
  // 下限 = height：短内容（`1`、`8`、`方`）保持原来的圆形尺寸，不被缩水。
  const width = Math.max(height, Math.round(textWidth) + padding * 2)
  return { width, height }
}

/**
 * 一条标注的包围盒（图像像素），用于画选中框与命中测试。
 *
 * 文本与标签的宽度用 `textWidthOf` 实测（理由见它自己的说明）；文本取**行里最宽的
 * 那一行**，多行文本的选中框才会把整段包住。
 */
function boundsOf(item: Annotation): Box {
  switch (item.tool) {
    case 'text': {
      const fontSize = textFontSize(item)
      const lines = (item.text ?? '').split('\n')
      const widest = Math.max(...lines.map((line) => textWidthOf(line, fontSize)), 1)
      return {
        x: item.x1,
        y: item.y1,
        width: widest,
        height: lines.length * fontSize * 1.34,
      }
    }
    case 'tag': {
      // 与 drawTag 共用同一份几何（tagGeometryOf）：画出来的胶囊/圆有多大，选中框就是多大。
      const { width, height } = tagGeometryOf((item.text ?? '').trim() || '1', textFontSize(item))
      return { x: item.x1 - width / 2, y: item.y1 - height / 2, width, height }
    }
    case 'pen': {
      const points = item.points ?? []
      if (!points.length) return normalizeRect(item)
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const point of points) {
        minX = Math.min(minX, point.x)
        minY = Math.min(minY, point.y)
        maxX = Math.max(maxX, point.x)
        maxY = Math.max(maxY, point.y)
      }
      return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
    }
    case 'watermark':
      // 水印铺满整张图，永远不该被「点中」拖走（见 hitTest 里的排除）。
      return { x: 0, y: 0, width: imageWidth.value, height: imageHeight.value }
    default:
      return normalizeRect(item)
  }
}

/** 一条标注的包围盒（图像像素）。 */
interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** 四个角柄。顺序 = 视觉顺序（左上、右上、左下、右下）。 */
const CORNERS = ['nw', 'ne', 'sw', 'se'] as const
type Corner = (typeof CORNERS)[number]

/**
 * 四个角柄的落点（图像像素），**严格落在包围盒的四个角上**。
 *
 * 为什么不往外撑几个像素（上一版用 pad = 4）：角柄一旦越出画布，就会被 canvas 裁掉
 * 并且再也点不中 —— 而截图标注常常贴着图片边缘画，那正是最需要拖角的地方。
 * 落在角上时，最坏情况也只有半个方块被裁，仍然可点。
 */
function handlesOf(item: Annotation): Array<{ corner: Corner; x: number; y: number }> {
  const box = boundsOf(item)
  return [
    { corner: 'nw', x: box.x, y: box.y },
    { corner: 'ne', x: box.x + box.width, y: box.y },
    { corner: 'sw', x: box.x, y: box.y + box.height },
    { corner: 'se', x: box.x + box.width, y: box.y + box.height },
  ]
}

/**
 * 角柄的半边长（图像像素）。
 *
 * ── 为什么要除以 viewScale ──────────────────────────────────────────────
 * 画布内部坐标是**图像像素**，整块又被 CSS 缩放到 viewScale（图为窗口的 2 倍时只有 50%）。
 * 写死固定像素的手柄在 40% 缩放的高分屏上会缩到看不见、也点不中，
 * 而需求要的正是「拖四个角」。因此手柄按**屏幕像素**给尺寸，再换算回图像像素：
 * 每一帧都重画，视觉上始终一样大。
 *
 * 尺寸取 3.5 屏幕像素（边长 7px）：上一版是 5（边长 10px），四个角压在标注本身上，
 * 小图形（比如一句话、一个标签）几乎被角柄盖住。缩小 30% 后仍明显粗于选中虚线的
 * 线宽（1.4px），位置照样看得出来。
 * 点不点得中由 hitHandle 的**独立热区**保证（恒定 7 屏幕像素，比视觉尺寸宽得多），
 * 因此视觉上可以细一点，不必为了好点而画大。
 *
 * ── 去掉的 `Math.max(4, …)` 下限 ──────────────────────────────────────
 * 原式是 `Math.max(4, 5 / scale)`，但 viewScale 由
 * `Math.min(1, 可用宽 / 图宽, 可用高 / 图高)` 得出（见 computeViewScale），**永远 ≤ 1**，
 * 于是 `5 / scale ≥ 5 > 4`，那个下限一次都没生效过 —— 删掉它不改变任何行为，
 * 只是别再让人误以为「放大后手柄会变大」。真正生效的换算就是「屏幕像素 / scale」。
 */
const HANDLE_RADIUS_SCREEN = 3.5

function handleHalfSize(): number {
  return HANDLE_RADIUS_SCREEN / (viewScale.value || 1)
}

/** 选中框上「描边 / 手柄边框」的线宽：1.4 屏幕像素，换算回图像像素。 */
function hairline(): number {
  return 1.4 / (viewScale.value || 1)
}

/**
 * 选中框：一圈虚线 + 四角可拖拽的方块手柄。
 *
 * 虚线画在包围盒**外侧 4 图像像素**（不压住图形本身的线），手柄则钉在包围盒四角 ——
 * 两者刻意不重合：虚线只是「这条被选中了」的提示，手柄是真正能拖的热区，
 * 让它们的几何位置一致才不会出现「看着拖到了角上、实际没点中」。
 */
function drawSelectionBox(ctx: CanvasRenderingContext2D, item: Annotation) {
  const box = boundsOf(item)
  const pad = 4
  ctx.save()
  ctx.setLineDash([6, 4])
  ctx.lineWidth = hairline()
  ctx.strokeStyle = 'rgba(240, 193, 132, 0.95)'
  ctx.strokeRect(box.x - pad, box.y - pad, box.width + pad * 2, box.height + pad * 2)
  ctx.setLineDash([])

  const half = handleHalfSize()
  ctx.fillStyle = '#fffdf9'
  ctx.strokeStyle = 'rgba(240, 193, 132, 1)'
  ctx.lineWidth = hairline()
  // 四角手柄不加投影：扁平化视觉，避免在大图上拖拽时四个角糊成一团看不清边界。
  // （此处不受 ctx.save() 之外的历史阴影影响，手柄自身只靠白底 + 描边区分层次。）
  for (const handle of handlesOf(item)) {
    ctx.beginPath()
    ctx.rect(handle.x - half, handle.y - half, half * 2, half * 2)
    ctx.fill()
    ctx.stroke()
  }
  ctx.restore()
}

/**
 * 点是否压在选中项的某个角柄上。
 *
 * ── 热区**不再跟着视觉尺寸走** ─────────────────────────────────────────
 * 上一版是「半边长 × 1.6」，而半边长会跟着 viewScale 换算：屏幕上恒为
 * `5 / scale × 1.6 × scale = 8px`。手柄画小了以后如果继续用这个倍率，热区会缩到
 * 5.6px（3.5 × 1.6），比原来更难命中。因此热区单独按**屏幕像素**给（恒定 7px 半径），
 * 与手柄画多大解耦：视觉上做小、手感基本不变，也顺手把「改手柄尺寸就悄悄改了命中」
 * 这个耦合拆掉了。
 * 7px 是相对手柄视觉半径 3.5px 的 2 倍，仍然很好点；比原来的 8px 略小，
 * 恰好少一点「想选中标注却命中角柄」的误触。
 *
 * ── 为什么返回**最近**的那个角，而不是第一个落在热区里的 ────────────────
 * 图形很小（比如一条 2px 的短矩形、或者缩到很小的标签）时，四个角柄的热区会互相
 * 重叠。按固定顺序（nw 在前）返回的话，用户拖右下角会被认成左上角 —— 拖放大小时
 * 图形会朝反方向长。取最近的那个，至少在热区中心附近总是「拖哪儿算哪儿」。
 */
const HANDLE_HIT_RADIUS_SCREEN = 7

function hitHandle(point: { x: number; y: number }, index: number): Corner | null {
  const item = annotations.value[index]
  if (!item) return null
  const tolerance = HANDLE_HIT_RADIUS_SCREEN / (viewScale.value || 1)
  let best: Corner | null = null
  let bestDistance = Infinity
  for (const handle of handlesOf(item)) {
    const dx = point.x - handle.x
    const dy = point.y - handle.y
    const distance = Math.hypot(dx, dy)
    if (distance <= tolerance && distance < bestDistance) {
      best = handle.corner
      bestDistance = distance
    }
  }
  return best
}

/**
 * 按「拖动的角 + 当前指针位置」算出新包围盒。
 *
 * 以**对角**为锚点（拖右下角时左上角不动）：这是所有绘图工具的共同手感，
 * 也让「缩放时图形整体跑掉」这种问题根本不会发生。
 *
 * 边长有 6px 下限：没有下限时把角拖过锚点会把包围盒压成一条线，
 * 之后无论往哪个方向拖都只剩一条线，看上去像「图形消失了」。
 */
function boxFromDrag(startBox: Box, corner: Corner, point: { x: number; y: number }): Box {
  const anchorX = corner === 'nw' || corner === 'sw' ? startBox.x + startBox.width : startBox.x
  const anchorY = corner === 'nw' || corner === 'ne' ? startBox.y + startBox.height : startBox.y
  const rawWidth = point.x - anchorX
  const rawHeight = point.y - anchorY
  const width = Math.max(6, Math.abs(rawWidth))
  const height = Math.max(6, Math.abs(rawHeight))
  return {
    x: rawWidth >= 0 ? anchorX : anchorX - width,
    y: rawHeight >= 0 ? anchorY : anchorY - height,
    width,
    height,
  }
}

/**
 * 按包围盒的变化缩放一条标注（拖角柄时用）。
 *
 * ── 图形类（矩形 / 椭圆 / 线 / 箭头 / 高亮 / 画笔）──────────────────────
 * 坐标按 `fx` / `fy` 双向映射，因此可以拉成任意长宽比；**线宽保持不变** ——
 * 缩放的是「框多大」，不是「笔多粗」，线宽跟着放大只会让图形变成一坨。
 *
 * ── 文字类（文本 / 标签）────────────────────────────────────────────────
 * 它们的尺寸由字号决定，而字号 = `width * 6`（见 textFontSize），因此缩放只能是**等比**的：
 * 拖哪个角都是「整块变大变小」，不会把字压扁（字号本来也没有第二个维度可比扁）。
 * 系数取**变化更大的那一轴**：取两轴的几何平均会让「只往右拖」只放大 √fx 倍 ——
 * 鼠标走了一半、字只大一点点，手感发滞。
 *
 * 水印不参与（它铺满整张图，由 applyWatermark 维护，见 boundsOf 的说明）。
 */
function scaleAnnotation(item: Annotation, from: Box, to: Box): Annotation {
  const fx = from.width >= 1 ? to.width / from.width : 1
  const fy = from.height >= 1 ? to.height / from.height : 1
  const mapX = (value: number) => to.x + (value - from.x) * fx
  const mapY = (value: number) => to.y + (value - from.y) * fy
  const uniform = clamp(Math.sqrt(Math.max(fx, 0.0001) * Math.max(fy, 0.0001)), 0.2, 12)

  if (item.tool === 'text' || item.tool === 'tag') {
    /*
     * 字号只能等比，因此取主导轴当系数；位置仍然走两个轴各自的映射 ——
     * 这样「拖左边」时字的**左沿**跟着指针走（而不是中心对称地变），
     * 与拖矩形边框的直觉一致。
     */
    const dominant = Math.abs(fx - 1) >= Math.abs(fy - 1) ? fx : fy
    const factor = clamp(dominant, 0.2, 12)
    return {
      ...item,
      width: clamp(item.width * factor, 1.2, 80),
      x1: mapX(item.x1),
      y1: mapY(item.y1),
    }
  }

  const scaled: Annotation = {
    ...item,
    x1: mapX(item.x1),
    y1: mapY(item.y1),
    x2: mapX(item.x2),
    y2: mapY(item.y2),
    ...(item.points ? { points: item.points.map((point) => ({ x: mapX(point.x), y: mapY(point.y) })) } : {}),
    ...(item.tool === 'mosaic' ? { block: Math.max(4, Math.round((item.block ?? mosaicStrength.value) * uniform)) } : {}),
  }
  return scaled
}

/**
 * 命中测试：返回**最上面**那条被点中的标注下标（后画的盖住先画的，因此倒序找）。
 *
 * ── 为什么按工具分别判断，而不是统一用包围盒 ─────────────────────────────
 * 包围盒对「填充型」标注（高亮 / 马赛克）正合适，但对**空心**的矩形 / 椭圆就成了灾难：
 * 它会把整个内部都算成「点中」—— 用户想在已有的大矩形里再框一小块，结果每次都被
 * 判成「拖动那个大矩形」。截图编辑里「在框里面再框一个」是极常见的动作，
 * 因此：
 *   · 矩形 / 椭圆：只有点到**边线附近**才算选中（与 Snipaste / 微信截图的手感一致）；
 *   · 高亮 / 马赛克：点到内部即选中（它们本来就是一块色块）；
 *   · 线 / 箭头 / 画笔：按点到线段 / 轨迹的距离；
 *   · 文本 / 标签：按包围盒。
 * 水印不参与命中（它铺满整张图，一选中就等于「点哪儿都选中它」，而且它只有一层、
 * 靠输入框改文案即可）。
 */
function hitTest(point: { x: number; y: number }): number | null {
  /*
   * 命中容差 8 **屏幕**像素，换算回图像像素。
   *
   * 写死 8 图像像素在 40% 缩放时只剩 3 个屏幕像素：一像素宽的线几乎点不中，
   * 表现就是「标注重叠在一起时点谁都不对」。按屏幕像素给，缩放到任何比例都还是
   *「手指容易落在线上」的那个距离。
   */
  const tolerance = 8 / (viewScale.value || 1)
  for (let index = annotations.value.length - 1; index >= 0; index -= 1) {
    const item = annotations.value[index]!
    if (item.tool === 'watermark') continue
    const box = boundsOf(item)
    switch (item.tool) {
      case 'line':
      case 'arrow':
        if (distanceToSegment(point, item.x1, item.y1, item.x2, item.y2) <= tolerance + item.width / 2) return index
        break
      case 'pen': {
        const points = item.points ?? []
        for (let i = 1; i < points.length; i += 1) {
          if (distanceToSegment(point, points[i - 1]!.x, points[i - 1]!.y, points[i]!.x, points[i]!.y) <= tolerance + item.width / 2) {
            return index
          }
        }
        break
      }
      case 'rect': {
        const nearLeft = Math.abs(point.x - box.x) <= tolerance
        const nearRight = Math.abs(point.x - (box.x + box.width)) <= tolerance
        const nearTop = Math.abs(point.y - box.y) <= tolerance
        const nearBottom = Math.abs(point.y - (box.y + box.height)) <= tolerance
        const insideX = point.x >= box.x - tolerance && point.x <= box.x + box.width + tolerance
        const insideY = point.y >= box.y - tolerance && point.y <= box.y + box.height + tolerance
        if (((nearLeft || nearRight) && insideY) || ((nearTop || nearBottom) && insideX)) return index
        /*
         * 已选中的矩形额外接受「点内部」：需求里「增加了一个矩形，再次点击可以拖拽」，
         * 而用户点回去的时候很难正好压在 1px 的边线上。未选中的矩形通道仍然是「只有边线
         * 可点」，因此「在大框里再画一个小框」只需要先点一下空白处（那一下只会取消选中，
         * 不会留下任何标注 —— 见 onPointerUp 里的误触判断）。
         */
        if (index === selectedIndex.value && insideX && insideY) return index
        break
      }
      case 'ellipse': {
        const cx = box.x + box.width / 2
        const cy = box.y + box.height / 2
        const rx = Math.max(box.width / 2, 0.5)
        const ry = Math.max(box.height / 2, 0.5)
        /*
         * 归一化椭圆距离（<1 在内、>1 在外）换算成「离边线大约几像素」：
         * 乘以两轴里较短的那个半径就够了 —— 只用于判「是不是压在线上」，
         * 不需要精确的垂距。
         */
        const normalized = Math.hypot((point.x - cx) / rx, (point.y - cy) / ry)
        if (Math.abs(normalized - 1) * Math.min(rx, ry) <= tolerance) return index
        // 与矩形同一条规则：只有已选中的椭圆接受「点内部」拖动。
        if (index === selectedIndex.value && normalized <= 1) return index
        break
      }
      default:
        if (
          point.x >= box.x - tolerance &&
          point.x <= box.x + box.width + tolerance &&
          point.y >= box.y - tolerance &&
          point.y <= box.y + box.height + tolerance
        ) {
          return index
        }
        break
    }
  }
  return null
}

/** 点到线段的最短距离（用于线 / 箭头 / 画笔的命中）。 */
function distanceToSegment(point: { x: number; y: number }, x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1
  const dy = y2 - y1
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared === 0) return Math.hypot(point.x - x1, point.y - y1)
  const t = clamp(((point.x - x1) * dx + (point.y - y1) * dy) / lengthSquared, 0, 1)
  return Math.hypot(point.x - (x1 + t * dx), point.y - (y1 + t * dy))
}

/** 整体平移一条标注（拖动时用；画笔要连轨迹一起平移，否则笔迹会断在原地）。 */
function translateAnnotation(item: Annotation, dx: number, dy: number): Annotation {
  return {
    ...item,
    x1: item.x1 + dx,
    y1: item.y1 + dy,
    x2: item.x2 + dx,
    y2: item.y2 + dy,
    ...(item.points ? { points: item.points.map((point) => ({ x: point.x + dx, y: point.y + dy })) } : {}),
  }
}

/**
 * 拖动中的状态（null = 没有在拖动已有标注）。
 *
 * 与「画新图形」的 `dragging` / `draft` 分开：两者在指针按下时的分支互斥，
 * 合在一处会让 onPointerMove 里到处判断「这条草稿是新画的还是拖来的」。分开之后，
 * 拖动只改 `annotations[index]`，不动 `draft`，撤回栈的语义也就仍然干净。
 *
 * `startAnnotations` 保存按下那一刻的快照：拖动过程中每次 move 都从这份快照重新平移，
 * 而不是在上一帧的结果上累加 —— 后者会因浮点误差与「每次 move 都加一次」而漂移。
 *
 * ── 两种手势共用这一份状态 ────────────────────────────────────────────────
 * `mode: 'move'`（拖图形本身）与 `mode: 'resize'`（拖四个角柄）只差「怎么从快照算出
 * 新的一条」，而「按下快照 / 每帧重算 / 抬笔才压历史栈」这三件事完全相同。
 * 因此不新开一套状态，只多一个 `mode` 与缩放要用的 `startBox` / `corner`：
 * 两份平行的拖动状态会带来「拖动中又点到角柄」这类要额外处理的交叉情况。
 */
type DragState =
  | { mode: 'move'; index: number; startAnnotations: Annotation[]; origin: { x: number; y: number } }
  | {
      mode: 'resize'
      index: number
      startAnnotations: Annotation[]
      startBox: Box
      corner: Corner
      origin: { x: number; y: number }
    }

let drag: DragState | null = null

/** 箭头：主体一条线 + 两撇箭头（大小随线宽增长，短箭头也不会退化成三角形）。 */
function drawArrow(ctx: CanvasRenderingContext2D, item: Annotation) {
  const dx = item.x2 - item.x1
  const dy = item.y2 - item.y1
  const length = Math.hypot(dx, dy)
  if (length < 1) return
  const angle = Math.atan2(dy, dx)
  const head = Math.min(length * 0.32, Math.max(10, item.width * 4.2))
  ctx.beginPath()
  ctx.moveTo(item.x1, item.y1)
  ctx.lineTo(item.x2, item.y2)
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(item.x2, item.y2)
  ctx.lineTo(item.x2 - head * Math.cos(angle - Math.PI / 7), item.y2 - head * Math.sin(angle - Math.PI / 7))
  ctx.moveTo(item.x2, item.y2)
  ctx.lineTo(item.x2 - head * Math.cos(angle + Math.PI / 7), item.y2 - head * Math.sin(angle + Math.PI / 7))
  ctx.stroke()
}

/** 文本的字号：取 `width * 6`（线宽 3 → 18px），与线宽档位联动（调粗 = 更醒目）。 */
function textFontSize(item: Annotation) {
  return Math.max(14, item.width * 6)
}

/**
 * 文本：按 `\n` 分行绘制。
 *
 * 描一圈阴影而不是完整外描边：截图底色深浅不定，纯色文字容易与背景融在一起；
 * 完整外描边（8 个方向各画一遍）在小字上会糊成一团，阴影成本低且足够。
 */
function drawText(ctx: CanvasRenderingContext2D, item: Annotation) {
  const content = item.text ?? ''
  if (!content) return
  const fontSize = textFontSize(item)
  ctx.font = `600 ${fontSize}px -apple-system, "PingFang SC", "Helvetica Neue", sans-serif`
  ctx.textBaseline = 'top'
  const lineHeight = fontSize * 1.34
  const lines = content.split('\n')
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)'
  ctx.shadowBlur = Math.max(2, fontSize * 0.18)
  ctx.fillStyle = item.color
  lines.forEach((line, index) => {
    ctx.fillText(line, item.x1, item.y1 + index * lineHeight)
  })
}

/**
 * 标签：一律画胶囊（圆角 = 半高，宽度 = 高度时即正圆）。
 *
 * 形状与留白由 `tagGeometryOf` 决定，绘制 / 命中 / 选中框共用同一份几何，因此
 * 「画出来的框」和「点得中的范围」不会错位。
 */
function drawTag(ctx: CanvasRenderingContext2D, item: Annotation) {
  const content = (item.text ?? '').trim() || '1'
  const fontSize = textFontSize(item)
  ctx.font = `700 ${fontSize}px -apple-system, "PingFang SC", sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = item.color

  /*
   * 宽度直接用**当前 context 的 measureText**，而不是再走一次离屏测量：
   * 这里 ctx.font 已经设好，两者理应一致，但用同一个 context 能保证「画的时候
   * 字多宽」就是「盒子按多宽算」，省掉一次字体回退差异带来的错位风险。
   */
  const { width, height } = tagGeometryOf(content, fontSize, ctx.measureText(content).width)
  // 以点击点为**中心**（与「点了哪里就标在哪里」的直觉一致），因此整体左移半个宽、上移半高。
  const left = item.x1 - width / 2
  const top = item.y1 - height / 2
  const radius = height / 2

  ctx.beginPath()
  if (width === height) {
    // 正方形 = 正圆，用 arc 画比 roundRect 的抗锯齿更好。
    ctx.arc(item.x1, item.y1, radius, 0, Math.PI * 2)
  } else if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(left, top, width, height, radius)
  } else {
    // 老内核没有 roundRect：退回普通矩形，宁可直角也不要画不出来。
    ctx.rect(left, top, width, height)
  }
  ctx.fill()

  ctx.save()
  ctx.fillStyle = '#ffffff'
  ctx.fillText(content, item.x1, item.y1 + 0.5)
  ctx.restore()
}

/**
 * 马赛克：把区域按块取平均色再整块填充。
 *
 * 与「高斯模糊」的区别：马赛克是对**原文遮挡**最可靠的一种（模糊在足够算法下可能被还原，
 * 而块平均丢掉了块内所有结构）。因此这里用块平均，而不是给 canvas 上 filter: blur()。
 *
 * 采样直接从**当前画布**读（而不是从底图读）：这样「在马赛克上再画马赛克」也是像素级的，
 * 且不会把底下已有的标注漏过去。
 */
function applyMosaic(ctx: CanvasRenderingContext2D, rect: { x: number; y: number; width: number; height: number }, block: number) {
  const size = Math.max(4, Math.round(block))
  const x0 = Math.max(0, Math.floor(rect.x))
  const y0 = Math.max(0, Math.floor(rect.y))
  const x1 = Math.min(imageWidth.value, Math.ceil(rect.x + rect.width))
  const y1 = Math.min(imageHeight.value, Math.ceil(rect.y + rect.height))
  if (x1 <= x0 || y1 <= y0) return

  const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0)
  const pixels = data.data
  const width = data.width

  for (let by = 0; by < data.height; by += size) {
    for (let bx = 0; bx < width; bx += size) {
      const blockWidth = Math.min(size, width - bx)
      const blockHeight = Math.min(size, data.height - by)
      let r = 0
      let g = 0
      let b = 0
      let count = 0
      for (let py = 0; py < blockHeight; py += 1) {
        for (let px = 0; px < blockWidth; px += 1) {
          const offset = ((by + py) * width + (bx + px)) * 4
          r += pixels[offset]!
          g += pixels[offset + 1]!
          b += pixels[offset + 2]!
          count += 1
        }
      }
      if (!count) continue
      r = Math.round(r / count)
      g = Math.round(g / count)
      b = Math.round(b / count)
      for (let py = 0; py < blockHeight; py += 1) {
        for (let px = 0; px < blockWidth; px += 1) {
          const offset = ((by + py) * width + (bx + px)) * 4
          pixels[offset] = r
          pixels[offset + 1] = g
          pixels[offset + 2] = b
        }
      }
    }
  }
  ctx.putImageData(data, x0, y0)
}

/**
 * 水印：斜向平铺的浅色文案，铺满整张图。
 *
 * 与「文本」的区别在于它铺满整张图且半透明 —— 用于「这张图别外传」这类标记。
 * 水印**始终只有一层**（由 `applyWatermark` 维护），因为它描述的是「整张图的归属」，
 * 叠第二层既没有意义，也会让图越来越糊。
 */
function drawWatermark(ctx: CanvasRenderingContext2D, item: Annotation) {
  const content = (item.text ?? '').trim()
  if (!content) return
  const fontSize = Math.max(16, Math.round(imageWidth.value / 26))
  ctx.save()
  ctx.globalAlpha = 0.16
  ctx.fillStyle = item.color
  ctx.font = `700 ${fontSize}px -apple-system, "PingFang SC", sans-serif`
  ctx.rotate(-Math.PI / 8)
  const stepX = ctx.measureText(content).width + fontSize * 2.4
  const stepY = fontSize * 3.2
  // 以旋转后的坐标铺满：范围多留一圈，保证旋转后四个角也覆盖到。
  const spanX = imageWidth.value * 1.6
  const spanY = imageHeight.value * 1.6
  for (let y = -spanY; y < spanY; y += stepY) {
    for (let x = -spanX; x < spanX; x += stepX) {
      ctx.fillText(content, x, y)
    }
  }
  ctx.restore()
}

/* ─────────────────────────── 指针交互 ─────────────────────────── */

/** 指针是否正在拖拽（与 `draft` 配合，但拖动期间 draft 一定是非空的）。 */
let dragging = false
/** 画笔的最后一个采样点距离过滤（避免高频 move 把点全塞进轨迹）。 */
let lastPenPoint: { x: number; y: number } | null = null

/** 把窗口坐标换算成**图像像素**坐标（画布被 CSS 缩放过，必须除以 viewScale）。 */
function toImagePoint(event: PointerEvent | MouseEvent) {
  const canvas = canvasElement.value
  if (!canvas) return { x: 0, y: 0 }
  const rect = canvas.getBoundingClientRect()
  const scaleX = imageWidth.value / rect.width || 1
  const scaleY = imageHeight.value / rect.height || 1
  return {
    x: clamp((event.clientX - rect.left) * scaleX, 0, imageWidth.value),
    y: clamp((event.clientY - rect.top) * scaleY, 0, imageHeight.value),
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

function pushHistory() {
  history.push(annotations.value.map((item) => ({ ...item })))
  // 100 步足够覆盖真实编辑（再多只是内存），超出后丢最老的。
  if (history.length > 100) history.shift()
}

/** 指针悬停在角柄上时换成缩放光标（对角线双箭头，指向与拖拽方向一致）。 */
const CURSOR_BY_CORNER: Record<Corner, string> = {
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
}

function onPointerDown(event: PointerEvent) {
  if (!hasImage.value) return
  if (event.button !== 0) return
  const canvas = canvasElement.value
  if (!canvas) return
  /*
   * 输入框开着时点画布：先把上一段落下去（这一下不算「接着写」）。
   *
   * 输入框自己有 `@blur` 兜底，但那一下是在本函数**之后**才发生的（点击画布 → 默认
   * 行为让输入框失焦），而本函数会立刻改写 `textAnchor` / `textValue`，于是上一条文字
   * 会被写到新位置、或者干脆被清空。先在这里显式提交，顺序就确定了。
   *
   * ── `justCommitted` 是需求（1）的落点 ─────────────────────────────────────
   * 需求：「当输入框存在时，点击空白处，也不新增一个新的输入框。只有没有输入框、且没有
   * 选中的标注时，才会新增输入框。」
   *
   * 提交之后 `textEditing` 立刻变 false、选中项也被清掉，于是文字 / 标签分支会看到
   * 「没有输入框 + 没有选中」而当场 `openTextEditor()` —— 表现就是「点了空白处，输入框
   * 在旧位置消失又在新位置冒出来」，用户想结束输入却永远结束不了。把「这一下不是新开
   * 输入框」记在局部变量里，交给下面的分支判断。
   *
   * 不在这里直接 return，是因为点到的可能是**已画好的标注**（那时仍然应该选中并拖动
   * 它）—— 早退会把这件正常操作也吞掉。
   *
   * 顺带清掉「自动选中刚写的那条」：这一下的意图是「这段字就放在这儿」，而不是
   * 「选中刚写的那条」。`commitText()` 会自动选中新文字（需求：写完直接可拖 / 退格删），
   * 若不清掉，那份选中会被下面的文字 / 标签分支当成「已有选中项」。
   */
  let justCommitted = false
  if (textEditing.value) {
    commitText()
    selectedIndex.value = null
    justCommitted = true
  }
  const point = toImagePoint(event)

  /*
   * ── 分支顺序即优先级 ────────────────────────────────────────────────────
   * 1. 已选中项的四角手柄 → 缩放；
   * 2. 已画好的标注 → 选中 + 拖动（**任何工具下都成立**，包括文本 / 标签工具）；
   * 3a. 文本 / 标签工具 + 已有选中项 → 只取消选中（不要顺手开新输入框）；
   * 3b. 文本 / 标签工具 + 没有选中项 → 弹输入框；
   * 4. 水印工具 → 应用水印；
   * 5. 其余 → 画新图形。
   *
   * 上一版把 3 放在最前面，于是「文本 / 标签工具下点回自己刚加的那条」永远走到
   * 「再开一个输入框」，表现就是需求里说的「无法选中已添加的标记并拖拽，点击后又来一个
   * 新的」—— 标注不是选不中，而是根本没轮到命中测试。
   */
  if (selectedIndex.value !== null) {
    const corner = hitHandle(point, selectedIndex.value)
    if (corner) {
      event.preventDefault()
      canvas.setPointerCapture(event.pointerId)
      const snapshot = annotations.value[selectedIndex.value]!
      drag = {
        mode: 'resize',
        index: selectedIndex.value,
        startAnnotations: annotations.value.map((item) => ({ ...item })),
        startBox: boundsOf(snapshot),
        corner,
        origin: point,
      }
      return
    }
  }

  /*
   * 点在已画好的标注上 = 选中并拖动它，而不是在它上面再画一个新的。
   *
   * 用户点回自己刚画的矩形，期望的是「挪一下」，而不是再压一个矩形上去
   *（那样两个人眼看起来一模一样，却谁也删不掉）。想在同一位置画新东西时，
   * 先按 Esc / 点空白处取消选中即可 —— 空白处的点击本来就走「画新图形」。
   */
  const hitIndex = hitTest(point)
  if (hitIndex !== null) {
    event.preventDefault()
    selectedIndex.value = hitIndex
    canvas.setPointerCapture(event.pointerId)
    drag = {
      mode: 'move',
      index: hitIndex,
      startAnnotations: annotations.value.map((item) => ({ ...item })),
      origin: point,
    }
    redraw()
    return
  }

  /*
   * 文字类工具是「点一下 → 弹输入框 → 提交」，不进入拖拽分支。
   *
   * ── 什么时候**不**弹输入框 ───────────────────────────────────────────────
   * 需求（本轮）：「当输入框存在时，点击空白处，也不新增一个新的输入框。只有没有输入框、
   * 且没有选中的标注时，才会新增输入框。」
   *
   * 于是「弹输入框」的成立条件是三条同时为真：
   *   1. 这一下没有刚落下一个输入框（`justCommitted` —— 刚把上一段提交掉）；
   *   2. 当前没有选中项（有选中 = 这一下是「取消选中」，见上一轮需求）；
   *   3. 没有点到已画好的标注（点到了就走上面 `hitTest` 的选中 + 拖动，更轮不到这里）。
   *
   * 第 3 条由分支顺序保证；这里守 1、2。
   *
   * 否则一条常见的连续操作会崩：选中「方法」想改改位置 → 点空白处取消选中 →
   * 空白处立刻冒出一个新输入框，还得再按 Esc 关掉，两下点击变成三个动作。
   * 同理「写完一段点别处收尾」→ 输入框关了又在落点处重新开一个，永远收不了尾。
   *
   * 注意这条判断必须排在 `hitTest` **之后**：点在别的标注上仍然应该是「选中它」，
   * 而不是「先取消再什么也不做」。
   *
   * `preventDefault()` 是这里的关键：pointerdown 之后浏览器还会派发一次兼容的
   * `mousedown`，而它的**默认行为**是把焦点移到被点的元素（画布不可聚焦 → 落到 body）。
   * 刚在 nextTick 里 focus 好的输入框会被这一下 blur 掉，于是输入框刚出现就消失 ——
   * 这正是「文本功能点了没反应」的真实原因。阻止 pointerdown 的默认行为之后，
   * 那一次兼容 mousedown 不再派发，焦点留在输入框里。
   */
  if (isTextTool.value) {
    event.preventDefault()
    /*
     * 有选中项 → 这一下只做「取消选中」，不再开新输入框。
     *
     * 这就是需求描述的场景：选中「方法」→ 点图片其他地方 → 只清掉拖拽边框。
     */
    if (selectedIndex.value !== null) {
      selectedIndex.value = null
      redraw()
      return
    }
    /*
     * 刚把上一段提交掉 → 这一下是「收尾」，只关输入框、不开新的。
     *
     * 提交时 `selectedIndex` 已被清空（见函数开头），因此上面那条选中判断拦不住它，
     * 必须在这里单独守一道 —— 否则「写完点空白处」会变成「输入框跳到新位置继续开着」。
     */
    if (justCommitted) {
      redraw()
      return
    }
    openTextEditor(point)
    return
  }

  /* 水印：点一下 = 应用（或替换）那一层水印，永远只有一层。 */
  if (tool.value === 'watermark') {
    applyWatermark()
    return
  }

  // 点空白处：先取消选中，再开始画新的。
  selectedIndex.value = null

  canvas.setPointerCapture(event.pointerId)
  dragging = true
  lastPenPoint = point
  draft.value = {
    tool: tool.value,
    color: color.value,
    width: strokeWidth.value,
    x1: point.x,
    y1: point.y,
    x2: point.x,
    y2: point.y,
    ...(tool.value === 'pen' ? { points: [point] } : {}),
    ...(tool.value === 'mosaic' ? { block: mosaicStrength.value } : {}),
  }
  redraw()
}

/**
 * 悬停反馈：压在角柄上时把光标换成缩放箭头。
 *
 * 拖动中不改光标（`drag` 非空时直接返回）：那一帧光标应该保持不变，
 * 中途闪一下 crosshair 会让人以为手势断了。
 */
function onPointerHover(event: PointerEvent) {
  const canvas = canvasElement.value
  if (!canvas || drag || dragging) return
  if (selectedIndex.value === null) {
    canvas.style.cursor = ''
    return
  }
  const corner = hitHandle(toImagePoint(event), selectedIndex.value)
  canvas.style.cursor = corner ? CURSOR_BY_CORNER[corner] : ''
}

function onPointerLeave() {
  const canvas = canvasElement.value
  if (canvas && !drag && !dragging) canvas.style.cursor = ''
}

/**
 * 滚轮 / 触控板缩放。
 *
 * ── 为什么要 `passive: false`（模板里 `@wheel.prevent` 不够用）─────────────
 * 画布区是可滚动容器（`overflow: auto`），滚轮默认就是「上下滚动」。要抢过这个默认
 * 行为只能在 `wheel` 上 `preventDefault()`，而浏览器把滚轮监听默认当 passive ——
 * 用模板绑定时 Vue 也拿不到可取消的版本，`preventDefault()` 会被忽略并报警告。
 * 因此这里用 `addEventListener('wheel', …, { passive: false })` 手动挂。
 *
 * ── 三种手势的分派 ────────────────────────────────────────────────────
 *   · 触控板捏合 / ⌘+滚轮：事件带 `ctrlKey`（macOS 把捏合合成为 ctrl+wheel），
 *     **只缩放不滚动**，以指针为锚点；
 *   · ⇧ + 滚轮：横向滚动；
 *   · 其余：正常滚动（不拦截）。
 *
 * 缩放系数取 `exp(-deltaY * 0.002)`：指数形式让「连续滚动」在任意比例下都是同一
 * 手感（线性累加会在 400% 时变得极慢、在 30% 时一步跳到 200%）。
 */
function onWheel(event: WheelEvent) {
  if (!hasImage.value) return
  /* 捏合（ctrlKey）/ ⌘+滚轮：缩放。 */
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault()
    /*
     * `deltaMode` 在部分触控板驱动下是 line（1）而不是 pixel（0），
     * 按 16px/行 归一化，否则同样的手势在不同设备上缩放幅度差 16 倍。
     */
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1
    const factor = Math.exp(-event.deltaY * unit * 0.002)
    setScale(viewScale.value * factor, { x: event.clientX, y: event.clientY })
    return
  }
  /* ⇧ + 滚轮横向滚动（触控板用户更习惯两指横滑，但鼠标用户只能这样）。 */
  if (event.shiftKey) {
    const stage = stageElement.value
    if (!stage) return
    event.preventDefault()
    stage.scrollLeft += event.deltaY || event.deltaX
  }
}

function onPointerMove(event: PointerEvent) {
  const point = toImagePoint(event)

  /* 拖动 / 缩放已有标注：从按下时的快照重算（见 `drag` 的说明）。 */
  if (drag) {
    const snapshot = drag.startAnnotations[drag.index]
    if (!snapshot) return
    const next = [...annotations.value]
    if (drag.mode === 'move') {
      next[drag.index] = translateAnnotation(snapshot, point.x - drag.origin.x, point.y - drag.origin.y)
    } else {
      /*
       * 缩放：先按「拖动的角 + 当前指针」算出新包围盒，再把快照映射过去。
       *
       * 指针位置先反向偏移半条线宽没有意义（手柄就钉在包围盒角上），因此直接用
       * `point`；包围盒的下限由 boxFromDrag 保证，缩放不会把图形压成一条线。
       */
      const box = boxFromDrag(drag.startBox, drag.corner, point)
      next[drag.index] = scaleAnnotation(snapshot, drag.startBox, box)
    }
    annotations.value = next
    redraw()
    return
  }

  if (!dragging || !draft.value) {
    onPointerHover(event)
    return
  }
  const current = draft.value
  current.x2 = point.x
  current.y2 = point.y
  if (current.tool === 'pen') {
    /*
     * 轨迹点做 1.5 像素过滤：高刷屏下 pointermove 一秒能来上百次，点数直接影响
     * 每次重绘的成本；1.5px 在视觉上察觉不到，但点数能少一半以上。
     */
    if (!lastPenPoint || Math.hypot(point.x - lastPenPoint.x, point.y - lastPenPoint.y) >= 1.5) {
      current.points = [...(current.points ?? []), point]
      lastPenPoint = point
    }
  }
  redraw()
}

function onPointerUp(event: PointerEvent) {
  const canvas = canvasElement.value
  /* 先收尾「拖动 / 缩放已有标注」这一支：它不动 draft，也不涉及「太小算误触」的判断。 */
  if (drag) {
    const active = drag
    drag = null
    if (canvas?.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
    /*
     * 真的改了才压历史栈。按下再抬起（原地点击 = 只是选中）不该占掉一次撤回 ——
     * 否则用户「点一下看看它是什么」之后按 ⌘Z，撤掉的是「移动 0 像素」这一步，
     * 什么都没发生，很像撤回坏了。
     *
     * 缩放要比的是**整条标注**而不是 x1/y1：拖右下角时 x1/y1 一个像素都不动，
     * 只改 x2/y2，用 x1/y1 判断会漏掉每一次真实的放大。
     */
    const original = active.startAnnotations[active.index]
    const current = annotations.value[active.index]
    if (original && current && annotationChanged(original, current)) {
      // 历史里存的是「拖动之前」的状态，因此先把快照装上、push 完再把结果装回去。
      const after = annotations.value
      annotations.value = active.startAnnotations
      pushHistory()
      annotations.value = after
    }
    redraw()
    return
  }

  if (!dragging) return
  dragging = false
  lastPenPoint = null
  if (canvas?.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
  const item = draft.value
  draft.value = null
  if (!item) return

  /*
   * 太小的图形视为误触（点一下就抬起来）：矩形 4px 以下、线 6px 以下的标注在图上
   * 只是一个小脏点，提交它会让用户莫名其妙地「多了一条点」。撤掉即可。
   */
  const size = Math.hypot(item.x2 - item.x1, item.y2 - item.y1)
  const isLineish = item.tool === 'line' || item.tool === 'arrow' || item.tool === 'pen'
  if (size < (isLineish ? 6 : 4)) {
    redraw()
    return
  }
  pushHistory()
  annotations.value = [...annotations.value, item]
  /*
   * 新画的那条自动成为选中项：需求里「增加之后，再次点击可以拖拽 / 按退格删除刚才追加的标记」，
   * 而「刚才追加的」= 刚抬笔这一条。选中它同时也给了用户一个「它已经落盘了」的反馈
   *（那一圈虚线框 + 四角手柄）。
   */
  selectedIndex.value = annotations.value.length - 1
  redraw()
}

/** 两条标注是否有实质差异（拖动 / 缩放抬笔时用来判断「值不值得压一次历史」）。 */
function annotationChanged(before: Annotation, after: Annotation): boolean {
  if (
    before.x1 !== after.x1 ||
    before.y1 !== after.y1 ||
    before.x2 !== after.x2 ||
    before.y2 !== after.y2 ||
    before.width !== after.width ||
    before.block !== after.block
  ) {
    return true
  }
  const beforePoints = before.points ?? []
  const afterPoints = after.points ?? []
  if (beforePoints.length !== afterPoints.length) return true
  for (let index = 0; index < beforePoints.length; index += 1) {
    if (beforePoints[index]!.x !== afterPoints[index]!.x || beforePoints[index]!.y !== afterPoints[index]!.y) {
      return true
    }
  }
  return false
}

/**
 * 标签输入框的**默认内容**。
 *
 * 需求（本轮）：「新增标签时，默认内容为空字符串」—— 上一版这里会预填自动编号
 * （1、2、3…），于是每新增一个标签都得先手动删掉那个数字才能写自己的内容；现在默认
 * 就是空的，输入框的 placeholder 负责提示「请输入标签内容」。
 *
 * 工具条上的「自定义标签」输入框填了值时才预填成那个值（需求：「标签要能自定义内容」），
 * 没填就保持空。
 *
 * ── 自动编号已经彻底移除 ────────────────────────────────────────────────
 * 上一版在 `commitText()` 里给「标签留空提交」补了一个递增编号的兜底（1、2、3…）。
 * 需求（本轮）明确否掉了它：「新标签，内容是空的，但是一点击其他地方，却默认增加了序号
 * 的内容……没有内容就默认关闭 input」。因此标签留空提交现在与文本一样 —— 只关输入框，
 * 不落下任何标注（见 `commitText`）。
 */
function nextTagContent(): string {
  return tagText.value.trim()
}

/**
 * 打开文字输入框（text / tag 共用）。
 *
 * 落点用「画布的视口坐标」算（见 textEditorPos 的说明），因此滚动、缩放、容器内边距
 * 都不会让它跑偏。
 */
function openTextEditor(point: { x: number; y: number }) {
  const canvas = canvasElement.value
  if (!canvas) return
  textAnchor.value = point
  positionTextEditor()
  textValue.value = tool.value === 'tag' ? nextTagContent() : ''
  textEditing.value = true
  syncTypingState(true)
  void nextTick(() => {
    const element = textInputElement.value
    if (!element) return
    element.focus()
    /*
     * 预填了内容才全选。
     *
     * 标签的默认内容现在是空字符串（需求：新增标签时默认内容为空），此时 `select()`
     * 没有意义；但工具条里填了「自定义标签」时仍然会预填，那一下全选仍然顺手
     *（整段替换，省掉手动删除）。
     */
    if (element.value) element.select()
  })
}

/**
 * 按「当前画布在视口里的位置」重算输入框落点。
 *
 * 拆成独立函数是因为它有两个调用时机：点下文字工具时（openTextEditor）、以及窗口 /
 * 画布尺寸变化时（fitToStage）。后者不重算的话，图一缩放输入框就会停在旧位置，
 * 与「点了哪里」对不上。
 */
function positionTextEditor() {
  const canvas = canvasElement.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const point = textAnchor.value
  const left = rect.left + point.x * (rect.width / (imageWidth.value || rect.width))
  const top = rect.top + point.y * (rect.height / (imageHeight.value || rect.height))
  textEditorPos.value = {
    left: Math.max(8, Math.min(left, window.innerWidth - 160)),
    top: Math.max(44, Math.min(top, window.innerHeight - 80)),
  }
}

/**
 * 把「正在输入文字」同步给主进程。
 *
 * 主进程为绕开 macOS 的菜单加速键会在 `before-input-event` 里拦 ⌘Z 并 `preventDefault()`，
 * 那会把文本框原生的撤销一起吃掉；输入期间告诉它先让开（见 editor.ts 的
 * `installUndoShortcut`）。失败无所谓：最坏情况只是输入框里按 ⌘Z 无效。
 */
function syncTypingState(typing: boolean) {
  void bridge.screenshot.setEditorTyping(typing).catch(() => undefined)
}

function commitText() {
  const typed = textValue.value.trim()
  const wasEditing = textEditing.value
  textEditing.value = false
  syncTypingState(false)
  const editingTool = tool.value
  if (!wasEditing) return
  /*
   * 内容为空 = 什么都不落下，只关输入框（文本 / 标签一致）。
   *
   * 上一版标签在这里兜底成递增编号（1、2、3…），于是「点一下 → 直接点别处」会凭空多出
   * 一个数字标签。需求（本轮）明确要求：「新标签，内容是空的，但是一点击其他地方，却默认
   * 增加了序号的内容……没有内容就默认关闭 input」。因此这里不再区分工具，空内容一律丢弃。
   *
   * 注意 `selectedIndex` 也一并清掉：不落标注就没有「刚落地的那条」可选，留着旧索引会让
   * 下一帧去画一个不存在的选中框（索引可能越界）。
   */
  const content = typed
  if (!content) {
    selectedIndex.value = null
    textValue.value = ''
    redraw()
    return
  }
  pushHistory()
  const point = textAnchor.value
  annotations.value = [
    ...annotations.value,
    {
      tool: editingTool === 'tag' ? 'tag' : 'text',
      color: color.value,
      width: strokeWidth.value,
      x1: point.x,
      y1: point.y,
      x2: point.x,
      y2: point.y,
      text: content,
    },
  ]
  /*
   * 刚落下的文字 / 标签自动选中，与「图形抬笔即选中」保持一致。
   *
   * 有了这一步，需求里的「添加之后能直接拖动位置 / 按退格删除」在写完的一瞬间就成立，
   * 不需要用户先切回别的工具或精确地点一下刚写的字。
   */
  selectedIndex.value = annotations.value.length - 1
  textValue.value = ''
  redraw()
}

function cancelText() {
  textEditing.value = false
  syncTypingState(false)
  textValue.value = ''
  redraw()
}

/**
 * 应用水印（**只有一层**）。
 *
 * 需求的原话是「每点一下图片就叠一层水印，不是我想要的」：水印描述的是整张图的归属，
 * 叠加没有意义。因此这里先摘掉所有水印标注，再按当前文案追加一条 —— 重复调用是幂等的，
 * 换文案就是替换既有的那一层。文案为空 = 直接把水印摘掉。
 *
 * 变更走 `pushHistory()`，所以 ⌘Z 能退回上一次的文案（或退回到没有水印的状态）。
 *
 * `@change` 与 `@blur` 都会走到这里（回车后再失焦是很常见的一串动作），因此先比一次
 * 「现状是不是已经是这层水印」：是就直接返回，不压历史栈 —— 否则 ⌘Z 会连续两三下
 * 都看不出变化（历史里全是同一层水印）。
 */
function applyWatermark() {
  const content = watermarkText.value.trim()
  const withoutWatermark = annotations.value.filter((item) => item.tool !== 'watermark')
  const current = annotations.value.filter((item) => item.tool === 'watermark')
  const existing = current.length === 1 ? current[0]! : null

  if (!content) {
    if (!current.length) return
    pushHistory()
    annotations.value = withoutWatermark
    redraw()
    return
  }
  /*
   * 已经是同一层水印（文案与颜色都没变）：什么都不用做。
   * 这也是「失焦就会重新生效」不会叠层、也不会白压一次历史栈的原因。
   */
  if (existing && (existing.text ?? '').trim() === content && existing.color === color.value) return
  pushHistory()
  annotations.value = [
    ...withoutWatermark,
    { tool: 'watermark', color: color.value, width: strokeWidth.value, x1: 0, y1: 0, x2: 0, y2: 0, text: content },
  ]
  redraw()
}

/* ─────────────────────────── 撤回 / 交付 ─────────────────────────── */

/**
 * 撤回（⌘Z）。只回退最后一条标注。
 *
 * 为什么不支持「重做」：截图标注是**几分钟内的一次性动作**，撤回之后绝大多数人做的是
 * 「换个方式再画一遍」，而不是重做。多一条 redo 队列换不来实际收益，反而让
 * 「撤回到底是退一步还是退到底」变成一个要解释的问题。
 */
function undo() {
  if (!annotations.value.length) return
  const snapshot = history.pop()
  if (snapshot) {
    annotations.value = snapshot
  } else {
    annotations.value = annotations.value.slice(0, -1)
  }
  /*
   * 选中项跟着作废：撤回会整体换掉数组，旧下标可能指向另一条标注（甚至越界）。
   * 与其猜测「用户还想选原来那条」，不如统一取消选中 —— 撤回之后下一步通常是
   * 重新画，而不是接着拖。
   */
  selectedIndex.value = null
  redraw()
}

/**
 * 最近一次「撤回」发生的时刻，用来把两条来路合并成一次。
 *
 * ⌘Z 有两条来路：主进程 `before-input-event` 转发（打包版里唯一可靠的那条，见
 * electron/screenshot/editor.ts）与页面的 `keydown`（dev / 菜单里没有 undo 项时生效）。
 * 两者理论上互斥（主进程 `preventDefault()` 后页面收不到），但「两条都触发」在
 * 不同 Electron 版本上仍有可能，而两条都执行会让一次按键退两步 —— 用户很难理解
 * 「为什么按一下撤销了两笔」。
 *
 * 因此这里用时间窗去重：40ms 内的第二次调用视为同一次按键。阈值取 40ms 是因为
 * 人手最快也只能 ~100ms 连按两次，而两条来路的间隔是同一帧内的微秒级。
 */
let lastUndoAt = 0
const UNDO_DEDUPE_MS = 40

/** ⌘Z 的统一入口（两条来路都走它）。 */
function onUndoShortcut() {
  /*
   * 正在写文字时不撤标注：那一刻 ⌘Z 的语义是「改我刚写的字」，由输入框自己处理
   * （主进程也会因为 `setEditorTyping(true)` 而不拦这一下）。这里再挡一层，
   * 是为了防止「刚 commit、输入框还没卸载」的那一帧漏过去。
   */
  if (textEditing.value) return
  const now = Date.now()
  if (now - lastUndoAt < UNDO_DEDUPE_MS) return
  lastUndoAt = now
  undo()
}

/**
 * 把「底图 + 全部标注」合成到一张离屏画布，返回 PNG dataURL。
 *
 * 关键点：合成必须**用原始像素尺寸**（不缩放），因此导出的是原图分辨率，
 * 不会因为窗口小而被降采样。马赛克在这一步会真正生效（草稿阶段是示意块），
 * 因为重放到离屏画布时 `preview=false`。
 */
function compose(): string | null {
  const canvas = canvasElement.value
  if (!canvas || !hasImage.value) return null
  const offscreen = document.createElement('canvas')
  /*
   * 用**图像像素**尺寸而不是 `canvas.width`：两者现在是同一个数（画布内部尺寸恒等于
   * 图像像素，见文件头的坐标系说明），但导出图不该依赖「屏幕上那块画布此刻有多大」——
   * 未来若把画布改成「按 viewScale 放大内部尺寸以提升缩放清晰度」的高清渲染方案，
   * 这里只要保持按图像像素合成，导出结果就不会跟着缩放变。
   */
  offscreen.width = imageWidth.value
  offscreen.height = imageHeight.value
  const ctx = offscreen.getContext('2d')
  if (!ctx || !baseImage) return null
  ctx.drawImage(baseImage, 0, 0, offscreen.width, offscreen.height)
  /*
   * 导出时的绘制环境：**一切按图像像素**。
   *
   * 标注的线宽（`item.width`）、字号（`textFontSize`）、水印字号都是图像像素，
   * 与 `viewScale` 无关；画布的 CSS 缩放只影响屏幕观感。因此这里用图像像素建离屏画布、
   * 逐条重放，导出的结果与屏幕上「按 100% 看到的样子」完全一致 —— 不会出现
   * 「放大到 300% 再下载，标注却和底图比例对不上」。
   *
   * 唯一依赖 viewScale 的是选中框（虚线 / 角柄），而它按设计就不进导出图。
   */
  for (const item of annotations.value) drawAnnotation(ctx, item, false)
  return offscreen.toDataURL('image/png')
}

/* ─────────────────────────── 底部动作 ─────────────────────────── */

const busy = ref(false)

/**
 * 「下载图片」：主进程弹保存对话框并落盘。
 *
 * 工具条上原来还有一颗「保存到剪贴板」：它是「复制但不关窗」的中间态，而编辑器
 * 已经有对号（复制并关窗）与下载两条明确出口，多这一颗只让人犹豫「我现在该点哪个」。
 * 需求要求去掉它，于是「复制」这条路径收敛到对号一处 —— `copyToClipboard()` 与
 * `screenshot:editor-copy` 通道也一并移除，不留没人调用的代码。
 */
async function download() {
  const dataUrl = compose()
  if (!dataUrl) return
  busy.value = true
  try {
    const saved = await bridge.screenshot.downloadEditorImage(dataUrl)
    if (saved) toast(t('screenshot.editor.downloaded'))
  } finally {
    busy.value = false
  }
}

/**
 * 「固定到屏幕」：开一扇独立置顶小窗，随后**关掉编辑器**。
 *
 * 用户点这个按钮的意图是「让这张图留在屏幕上，我要去别的窗口对照着做」——编辑器留在原地
 * 只会挡住背后的东西（它还浮在所有普通窗口之上），而且此刻图上该画的东西已经画完了。
 * 因此固定成功就把编辑器收掉，屏幕上只留那张钉住的图；失败时窗口留在原地（图还在手上，
 * 用户可以直接重试）。
 *
 * 关窗由主进程在**同一次调用**里完成（`closeEditor: true`），不是这里再发一跳：
 * 那样会出现「固定窗已经显示、编辑器还压在上面」的中间态（见 ScreenshotPinRequestPayload）。
 */
async function pinToScreen() {
  const dataUrl = compose()
  if (!dataUrl) return
  busy.value = true
  try {
    const ok = await bridge.screenshot.pinEditorImage({
      dataUrl,
      width: imageWidth.value,
      height: imageHeight.value,
      // 那扇小窗的关闭按钮 title 是拼出来的 HTML，要跟着界面语言（见 editor.ts）。
      locale: tempPageLocale.value,
      // 钉住成功后由主进程关掉本窗口。
      closeEditor: true,
    })
    if (!ok) toast(t('screenshot.editor.pinFailed'))
  } finally {
    busy.value = false
  }
}

/**
 * 「识别二维码」：在**当前合成结果**上识别。
 *
 * 先直连一次，失败再按几个常见倍率放大重试：二维码在截图里往往只有一两百像素，
 * jsQR 对过小的码识别率明显下降，而放大 2~3 倍几乎不损精度（纯插值）。
 * 找到后写进剪贴板并显示内容（用户下一步基本就是去浏览器打开它）。
 */
async function recognizeQrCode() {
  const dataUrl = compose()
  if (!dataUrl || !baseImage) return
  busy.value = true
  try {
    const found = await decodeQrFromDataUrl(dataUrl)
    if (!found) {
      toast(t('screenshot.editor.qrNotFound'))
      return
    }
    await bridge.app.copyText(found)
    toast(t('screenshot.editor.qrCopied', { text: truncate(found, 60) }))
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error))
  } finally {
    busy.value = false
  }
}

function truncate(value: string, max: number) {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

async function decodeQrFromDataUrl(dataUrl: string): Promise<string | null> {
  const image = await loadImage(dataUrl)
  const scales = [1, 2, 3]
  for (const scale of scales) {
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(image.width * scale)
    canvas.height = Math.round(image.height * scale)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) continue
    // 白底：透明区域（若底图有透明像素）在放大后按黑处理会引入噪声。
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const result = jsQR(data.data, data.width, data.height, { inversionAttempts: 'attemptBoth' })
    if (result?.data) return result.data
  }
  return null
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('image decode failed'))
    image.src = src
  })
}

/* ─────────────────────────── 窗口级动作 ─────────────────────────── */

/**
 * 叉号：关窗，什么都不做。
 *
 * 不做「有未保存改动吗」的确认：截图标注的默认归宿就是剪贴板，用户点叉就是不要了；
 * 多一次确认弹窗，反而会把「我只是想关掉」变成两下点击。
 */
async function closeWithoutSaving() {
  await bridge.screenshot.closeEditor()
}

/**
 * 对号：把当前合成结果写进剪贴板并关窗。
 *
 * 与工具条上「保存到剪贴板」的差别只在「关不关窗」—— 这也是面板与编辑器之间
 * 唯一需要约定的收尾语义：主进程只有在**复制成功**后才关窗，返回 false 表示
 * 「图没能写进剪贴板、窗口仍然开着」，这里提示一句、让用户能在原图上重试
 * （或改用「下载图片」把结果留下）。
 */
async function confirmAndClose() {
  if (textEditing.value) commitText()
  const dataUrl = compose()
  if (!dataUrl) {
    // 连图都合成不出来（底图未加载完就点了对号）：关掉即可，没有任何东西会丢。
    await bridge.screenshot.closeEditor()
    return
  }
  busy.value = true
  try {
    const ok = await bridge.screenshot.closeEditor({ copy: true, dataUrl })
    if (!ok) toast(t('screenshot.editor.copyFailed'))
  } finally {
    busy.value = false
  }
}

/** 快捷键：工具字母键 + ⌘Z 撤回 + 退格删除选中 + Esc 取消选中/关窗。文字输入框打开时全部让位。 */
function onKeydown(event: KeyboardEvent) {
  const target = event.target as HTMLElement | null
  const typing = target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT'
  if (typing) {
    // 输入框里 Esc = 撤销这次文字输入（而不是关窗），与 macOS 的输入习惯一致。
    if (event.key === 'Escape' && textEditing.value) {
      event.preventDefault()
      cancelText()
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && textEditing.value) {
      event.preventDefault()
      commitText()
    }
    return
  }

  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault()
    // 走 onUndoShortcut 而不是 undo()：与主进程转发的那条去重（见它的说明）。
    onUndoShortcut()
    return
  }
  /*
   * 缩放快捷键：⌘+ / ⌘- 按 1.25 档位，⌘0 回到「适应窗口」，⌘1 回到 100%。
   *
   * 这些键必须**排在下面「工具字母键」之前**处理：否则 ⌘0 会先被当成「切换到 0 号工具」
   * 之类的误判（当前不会，但 ⌘+ 的 key 是 `+`/`=`，与工具键不冲突，排在前面也更明确）。
   */
  if (event.metaKey || event.ctrlKey) {
    const key = event.key
    if (key === '+' || key === '=') {
      event.preventDefault()
      zoomBy(1.25)
      return
    }
    if (key === '-' || key === '_') {
      event.preventDefault()
      zoomBy(1 / 1.25)
      return
    }
    if (key === '0') {
      event.preventDefault()
      resetZoom()
      return
    }
    if (key === '1') {
      event.preventDefault()
      zoomToActual()
      return
    }
  }
  /*
   * 退格 / Delete 删除选中的标注（需求：「可以点击键盘上的 退格 按钮去删除刚才追加的标记」）。
   *
   * 只在**有选中项**时接管：没有选中时退格还是留给系统（编辑器里没有输入框，本来就
   * 什么也不做），这样不会出现「按了退格但界面毫无变化却吃掉了按键」的困惑。
   * 刚画完的那条会被自动选中（见 onPointerUp），因此「画完 → 退格」是连贯的两下。
   */
  if ((event.key === 'Backspace' || event.key === 'Delete') && selectedIndex.value !== null) {
    event.preventDefault()
    deleteSelected()
    return
  }
  if (event.key === 'Escape') {
    /*
     * Esc 的两级语义：先取消选中，没有选中时才关窗。
     * 截图工具里 Esc = 退出是肌肉记忆，但正在标注时按 Esc 的意图几乎都是「我点错了，
     * 别选中了」。先取消选中再关窗，两条意图都能满足，且不会误关窗口。
     */
    if (selectedIndex.value !== null) {
      event.preventDefault()
      selectedIndex.value = null
      redraw()
      return
    }
    event.preventDefault()
    void closeWithoutSaving()
    return
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return
  const matched = TOOLS.find((item) => item.shortcut?.toLowerCase() === event.key.toLowerCase())
  if (matched) {
    event.preventDefault()
    switchTool(matched.id)
  }
}

/** 删除当前选中的标注（退格 / Delete）。可撤回。 */
function deleteSelected() {
  const index = selectedIndex.value
  if (index === null) return
  const item = annotations.value[index]
  if (!item) {
    selectedIndex.value = null
    return
  }
  pushHistory()
  annotations.value = annotations.value.filter((_, position) => position !== index)
  /*
   * 删完就取消选中，不自动跳到前一条。
   *
   * 跳到前一条看起来「更方便连删」，但那意味着第二次退格会**又删掉一条** —— 而用户
   * 很可能只是想确认第一下有没有生效、手快多按了一下，结果连着少了两条图形。
   * 取消选中之后，再按退格什么也不会发生（`onKeydown` 只在有选中项时才接管），
   * 必须重新点一下才会再删。删除是不可逆动作里最需要这种「多一步确认」的一种。
   */
  selectedIndex.value = null
  redraw()
}

/** 切换工具：正在写文字时先把文字落下去，别让它跟着一起丢。 */
function switchTool(next: ToolId) {
  if (textEditing.value && next !== tool.value) commitText()
  tool.value = next
}

/* ─────────────────────────── 尺寸自适应 ─────────────────────────── */

/**
 * 按窗口可用空间算显示缩放比。
 *
 * 只缩不放（`Math.min(1, ...)`）：小图放大到铺满窗口会让用户误以为原图很大，
 * 导出的仍是原尺寸，画出来却「变小了」—— 这种不一致最容易让人困惑。
 */
function fitToStage() {
  const stage = stageElement.value
  if (!stage || !imageWidth.value || !imageHeight.value) return
  const availableWidth = stage.clientWidth - 32
  const availableHeight = stage.clientHeight - 32
  if (availableWidth <= 0 || availableHeight <= 0) return
  /*
   * 手动定过比例就只把窗口当「视口」用，不再改比例。
   *
   * 这一条放在最前面：ResizeObserver 会在每次窗口变化时回调，若这里仍按窗口算
   * `Math.min(...)`，用户刚点「放大」看到的效果会被一次窗口尺寸变化抹掉。
   */
  if (zoomMode.value === 'manual') {
    if (textEditing.value) positionTextEditor()
    return
  }
  viewScale.value = Math.min(1, availableWidth / imageWidth.value, availableHeight / imageHeight.value)
  // 缩放变了 → 画布在视口里的位置也变了，正开着的文字输入框跟着挪（见 positionTextEditor）。
  if (textEditing.value) positionTextEditor()
}

/**
 * 把比例设成某个具体值（夹在上下限内），并切到手动模式。
 *
 * ── 为什么标注跟着一起缩放是「自动成立」的 ────────────────────────────────
 * 标注坐标全部是**图像像素**，画布内部尺寸恒等于图像像素（不随 viewScale 变），
 * 缩放只是给画布加了一句 CSS `width / height`。于是底图与标注在同一块画布上被
 * **同一个** CSS 变换等比缩放，相对位置不可能漂移 —— 这也是这里绝不把 viewScale
 * 乘进 `annotations` 的原因（那才会出现「缩放后标记跑位」）。
 *
 * 唯一需要单独换算的是「屏幕像素恒定」的那几样：角柄尺寸（handleHalfSize）、
 * 选中虚线（hairline）、命中容差（hitTest / hitHandle）。它们本来就除以
 * `viewScale`，比例一变就自动跟上，不需要额外处理。
 */
function setScale(next: number, anchor?: { x: number; y: number }) {
  const clamped = clamp(next, ZOOM_MIN, ZOOM_MAX)
  if (Math.abs(clamped - viewScale.value) < 0.0001 && zoomMode.value === 'manual') return
  zoomMode.value = 'manual'
  applyScale(clamped, anchor)
}

/**
 * 真正落比例，并（可选）把锚点保持在视口里的同一位置。
 *
 * 锚点语义：以 `anchor`（视口坐标，缺省 = 画布区中心）为不动点缩放 —— 用户滚轮指着
 * 哪块区域，那块区域就留在指针下面。做法是缩放后按「锚点在图像里的位置 × 新比例」
 * 反算滚动量，再写回滚动容器。滚动量只在缩放后一帧设置，不会与用户自己的滚动打架。
 */
function applyScale(next: number, anchor?: { x: number; y: number }) {
  const stage = stageElement.value
  const canvas = canvasElement.value
  viewScale.value = next
  if (!stage || !canvas) {
    if (textEditing.value) positionTextEditor()
    return
  }
  const rect = canvas.getBoundingClientRect()
  const anchorX = anchor ? anchor.x - rect.left : rect.width / 2
  const anchorY = anchor ? anchor.y - rect.top : rect.height / 2
  // 锚点在图像里的像素位置（缩放前后不变）
  const imageX = rect.width ? (anchorX / rect.width) * imageWidth.value : 0
  const imageY = rect.height ? (anchorY / rect.height) * imageHeight.value : 0
  const stageRect = stage.getBoundingClientRect()
  const viewportX = anchor ? anchor.x - stageRect.left : stage.clientWidth / 2
  const viewportY = anchor ? anchor.y - stageRect.top : stage.clientHeight / 2
  void nextTick(() => {
    /*
     * 画布在滚动容器里是 `place-items: center` 居中的，缩放后它的左上角位置也变了。
     * 因此不能简单按 `imageX * next` 设 scrollLeft，而要基于**缩放后的实际盒子**反推：
     * 目标 = 让 imageX 落在视口里 viewportX 的位置。
     */
    const canvasRect = canvas.getBoundingClientRect()
    const offsetX = canvasRect.left - stageRect.left + stage.scrollLeft
    const offsetY = canvasRect.top - stageRect.top + stage.scrollTop
    stage.scrollLeft = offsetX + (imageX / (imageWidth.value || 1)) * canvasRect.width - viewportX
    stage.scrollTop = offsetY + (imageY / (imageHeight.value || 1)) * canvasRect.height - viewportY
    if (textEditing.value) positionTextEditor()
  })
  // 比例变化时立即重绘：角柄 / 选中虚线按屏幕像素换算，需要按新比例重画一次。
  redraw()
}

/** 按档位缩放（按钮 / 快捷键用）：在当前比例上乘除一个系数，以画布区中心为锚点。 */
function zoomBy(factor: number) {
  setScale(viewScale.value * factor)
}

/** 回到「适应窗口」。 */
function resetZoom() {
  zoomMode.value = 'fit'
  fitToStage()
  const stage = stageElement.value
  if (stage) {
    stage.scrollLeft = 0
    stage.scrollTop = 0
  }
  redraw()
}

/** 100% 原始像素（1 图像像素 = 1 逻辑像素）。 */
function zoomToActual() {
  setScale(1)
}

/** 窗口大小变化时重新计算显示比例（用 ResizeObserver 而不是 window.resize：容器本身也会变）。 */
let resizeObserver: ResizeObserver | null = null

/* ─────────────────────────── 生命周期 ─────────────────────────── */

const unsubscribe: Array<() => void> = []

/** 收到主进程推来的图（可能是第一次打开，也可能是再截一张后重开）。 */
async function applyEditorRequest(payload: ScreenshotEditorRequestPayload) {
  loading.value = true
  annotations.value = []
  draft.value = null
  selectedIndex.value = null
  drag = null
  history.length = 0
  textEditing.value = false
  syncTypingState(false)
  statusText.value = ''
  // 换图（再截一张又点编辑）回到「适应窗口」：上一张图手动定的 300% 对新图毫无意义，
  // 而且很可能一打开就看到一块被放大的左上角。
  zoomMode.value = 'fit'
  try {
    const image = await loadImage(payload.dataUrl)
    baseImage = image
    imageWidth.value = payload.width || image.naturalWidth
    imageHeight.value = payload.height || image.naturalHeight
    hasImage.value = true
    await nextTick()
    const canvas = canvasElement.value
    if (canvas) {
      // 画布内部尺寸 = 图像像素（1:1 像素映射，保证马赛克与线条的清晰度）。
      canvas.width = imageWidth.value
      canvas.height = imageHeight.value
    }
    fitToStage()
    redraw()
    // 默认工具给矩形：绝大多数截图标注的第一步就是框一块东西。
    tool.value = 'rect'
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  unsubscribe.push(bridge.screenshot.onEditorRequest((payload) => void applyEditorRequest(payload)))
  /*
   * ⌘Z 的另一条来路：主进程在 `before-input-event` 里拦下的那一下。
   * 打包后应用的 Edit → Undo 菜单加速键会先吃掉键盘事件（页面 keydown 收不到），
   * 因此「键盘也能撤回」这条需求由主进程转发，见 electron/screenshot/editor.ts。
   */
  unsubscribe.push(bridge.screenshot.onEditorUndo(onUndoShortcut))

  window.addEventListener('keydown', onKeydown)
  /*
   * 滚轮缩放必须 `passive: false` 才能 `preventDefault()`（理由见 onWheel）。
   * 挂在画布**容器**上而不是 canvas 上：指针压在画布外的留白区时，滚轮也应该缩放
   * 而不是「什么都没有」—— 那个区域在视觉上同样属于「看这张图」。
   */
  stageElement.value?.addEventListener('wheel', onWheel, { passive: false })
  resizeObserver = new ResizeObserver(() => {
    fitToStage()
  })
  if (stageElement.value) resizeObserver.observe(stageElement.value)
})

onBeforeUnmount(() => {
  for (const off of unsubscribe) off()
  window.removeEventListener('keydown', onKeydown)
  stageElement.value?.removeEventListener('wheel', onWheel)
  resizeObserver?.disconnect()
  resizeObserver = null
})

/* ────────────── 拖拽条（无边框窗口自己实现移动） ────────────── */

/**
 * 无边框窗口的拖动。
 *
 * 用 `-webkit-app-region: drag` 而不是 JS 拖动：前者由系统处理，能拿到与原生标题栏
 * 一致的手感（贴边、双屏间移动、Mission Control）。因此 `<header>` 上只有 CSS，
 * 按钮要显式 `no-drag`。
 */
</script>

<template>
  <div ref="rootElement" class="editor-root">
    <!-- 顶部条：标题 + 提示，整条可拖动 -->
    <header class="editor-bar">
      <span class="editor-title">{{ t('screenshot.editor.title') }}</span>
      <span class="editor-bar-meta" v-if="hasImage">{{ imageWidth }} × {{ imageHeight }}</span>
      <span class="editor-bar-spacer" />
      <span v-if="statusText" class="editor-status">{{ statusText }}</span>
      <!--
        缩放控件：− / 百分比 / + / 适应窗口 / 100%。
        放在顶栏而不是底栏工具条：底栏两行是「格式 / 标注 / 操作」，而缩放属于「看图」
        而不是「改图」，放在标题旁的尺寸信息后面，读起来是「2560 × 1440 · 56% [−][+]」。
      -->
      <div v-if="hasImage" class="editor-zoom">
        <button type="button" class="editor-zoom-btn" :title="t('screenshot.editor.zoomOut')" @click="zoomBy(1 / 1.25)">−</button>
        <button type="button" class="editor-zoom-value" :title="t('screenshot.editor.zoomFit')" @click="resetZoom">
          {{ Math.round(viewScale * 100) }}%
        </button>
        <button type="button" class="editor-zoom-btn" :title="t('screenshot.editor.zoomIn')" @click="zoomBy(1.25)">+</button>
        <button
          type="button"
          class="editor-zoom-btn is-text"
          :class="{ 'is-active': zoomMode === 'manual' && Math.abs(viewScale - 1) < 0.001 }"
          :title="t('screenshot.editor.zoomActual')"
          @click="zoomToActual"
        >
          1:1
        </button>
      </div>
      <span class="editor-tool-hint">{{ activeToolLabel }}</span>
      <!--
        顶栏叉号：与底栏绿区那颗 ✕ **同一个动作**（`closeWithoutSaving`），
        只是位置在窗口右上角 —— 这是所有人对窗口关闭按钮的第一直觉，
        不用把鼠标移到最底部去关窗。

        两处必须共用同一个函数而不是各写一份：一旦关窗逻辑要加东西
        （比如以后真的加「保存提醒」），两份实现迟早会走偏。

        `-webkit-app-region: no-drag` 见 `.editor-icon-btn.is-bar` 的注释：
        整条顶栏是窗口拖动区，按钮不显式让开点下去只会拖动窗口。
      -->
      <button
        type="button"
        class="editor-icon-btn is-cancel is-bar"
        :title="t('screenshot.editor.cancelHint')"
        @click="closeWithoutSaving"
      >
        ✕
      </button>
    </header>

    <!-- 画布区：可滚动，图片居中 -->
    <div ref="stageElement" class="editor-stage">
      <div v-if="loading" class="editor-loading">{{ t('screenshot.editor.loading') }}</div>
      <div v-else-if="!hasImage" class="editor-loading">{{ t('screenshot.editor.empty') }}</div>
      <canvas
        v-show="hasImage"
        ref="canvasElement"
        class="editor-canvas"
        :style="{ width: `${Math.round(imageWidth * viewScale)}px`, height: `${Math.round(imageHeight * viewScale)}px` }"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @pointerleave="onPointerLeave"
        @mousedown.prevent
      />
    </div>

    <!--
      文字 / 标签输入框：`position: fixed` + 点击时的视口坐标。
      放在画布容器之外，避免被滚动容器的 `overflow: auto` 裁掉（见 textEditorPos 的说明）。
    -->
    <textarea
      v-if="textEditing"
      ref="textInputElement"
      v-model="textValue"
      class="editor-text-input"
      :class="{ 'is-tag': tool === 'tag' }"
      :style="textEditorStyle"
      :rows="tool === 'tag' ? 1 : 2"
      :placeholder="tool === 'tag' ? t('screenshot.editor.tagPlaceholder') : t('screenshot.editor.textPlaceholder')"
      @keydown.esc.stop.prevent="cancelText"
      @keydown.enter.exact.stop.prevent="commitText"
      @blur="commitText()"
    />

    <!--
      工具条：两行三区（红＝格式 / 黄＝标注 / 绿＝操作）。

      ── 三区的排布（需求图 7 给的就是这个顺序）──────────────────────────────
        第一行  格式（红：颜色 / 线宽） → 标注（黄：十个工具）
        第二行  当前工具的专属参数（左：标签内容 / 水印文案 / 马赛克强度）
                → 操作（绿：撤回 / 识别二维码 / 固定到屏幕 / 下载图片 / ✕ / ✓）

      绿区固定贴右（它前面有一颗 `editor-toolbar-spacer`）：参数是**偶尔出现**的
      （只有标签、水印、马赛克三个工具才有），若让绿区紧跟着参数排，那么每次切到
      这三个工具、绿区就整体往右跳一段，切走又跳回来。贴右之后绿区的位置恒定，
      三个区的分界（红左 → 黄中 → 绿右）才稳定可读。

      ── 为什么是「两行」而不是一排放满再自动折行 ──────────────────────────
      上一版三块带竖排小标题，加上「操作区 margin-left:auto」，在 800×600 这类窗口里
      一共折成三行、吃掉 191px 高度（画布只剩不到 300px）。现在固定两行，高度恒定，
      窄窗口也不再多折一行。

      ── 为什么去掉竖排的区标题 ────────────────────────────────────────────
      标题只为「说明这一块是什么」，却要多占一行高度。改成 `aria-label` + `title`
      之后，鼠标悬停与读屏都还拿得到同一句文案（见 zoneStyle / zoneTools /
      zoneActions 三个 i18n key），视觉上留给颜色边框表达分区。
    -->
    <footer class="editor-toolbar">
      <!-- 第一行：格式（红） + 标注（黄） -->
      <div class="editor-toolbar-row">
        <section
          class="editor-zone is-style"
          :aria-label="t('screenshot.editor.zoneStyle')"
          :title="t('screenshot.editor.zoneStyle')"
        >
          <div class="editor-group">
            <button
              v-for="item in COLORS"
              :key="item"
              type="button"
              class="editor-swatch"
              :class="{ 'is-active': color === item }"
              :style="{ background: item }"
              :title="item"
              @click="color = item"
            />
          </div>
          <span class="editor-divider" />
          <div class="editor-group">
            <button
              v-for="item in STROKE_WIDTHS"
              :key="item"
              type="button"
              class="editor-width"
              :class="{ 'is-active': strokeWidth === item }"
              :title="t('screenshot.editor.strokeWidth', { width: item })"
              @click="strokeWidth = item"
            >
              <span :style="{ width: `${item + 2}px`, height: `${item + 2}px` }" />
            </button>
          </div>
        </section>

        <section
          class="editor-zone is-tools"
          :aria-label="t('screenshot.editor.zoneTools')"
          :title="t('screenshot.editor.zoneTools')"
        >
          <button
            v-for="item in TOOLS"
            :key="item.id"
            type="button"
            class="editor-tool"
            :class="{ 'is-active': tool === item.id }"
            :title="`${t(item.labelKey)}${item.shortcut ? ` (${item.shortcut})` : ''}`"
            @click="switchTool(item.id)"
          >
            <span class="editor-tool-label">{{ t(item.labelKey) }}</span>
          </button>
        </section>
      </div>

      <!-- 第二行：当前工具的专属参数（左） + 操作（绿，贴右） -->
      <div class="editor-toolbar-row">
        <!--
          标签内容：填了就按填的写，留空则自动编号。
          `@change` 而不是 `@input`：每敲一个字就改一次「默认值」没有意义，
          而失焦 / 回车生效符合「这一栏是一个设置项」的直觉。

          这里必须 `@mousedown.stop`：点参数输入框时不能让画布那套「点一下 = 落一个
          标注」的逻辑介入（见 onPointerDown 里的 textEditing 分支），停一下事件更稳。
        -->
        <input
          v-if="tool === 'tag'"
          v-model="tagText"
          class="editor-plain-input"
          type="text"
          :placeholder="t('screenshot.editor.tagTextPlaceholder')"
          @keydown.enter.stop.prevent="($event.target as HTMLInputElement).blur()"
        />

        <!--
          水印文案：只有一层水印，失焦 / 回车 / 点画布都会用新文案**替换**旧的
          （见 applyWatermark）。这样既能看到结果，又不会一次一次往上叠。
        -->
        <input
          v-if="tool === 'watermark'"
          v-model="watermarkText"
          class="editor-plain-input"
          type="text"
          :placeholder="t('screenshot.editor.watermarkPlaceholder')"
          @change="applyWatermark"
          @blur="applyWatermark"
          @keydown.enter.stop.prevent="applyWatermark"
        />

        <!-- 马赛克强度：只在马赛克工具下出现 -->
        <label v-if="tool === 'mosaic'" class="editor-mosaic">
          <span>{{ t('screenshot.editor.mosaicStrength') }}</span>
          <input v-model.number="mosaicStrength" type="range" min="6" max="36" step="2" />
        </label>

        <!--
          把操作区顶到右端。

          上一版这颗 spacer 被注释掉了，于是「撤回 / 识别二维码 / …」紧贴着左侧的参数
          输入框排开 —— 参数一出现（标签 / 水印 / 马赛克）整组按钮就跟着往右跳；参数
          不出现时它又从中间开始、左边空一大块。恢复 spacer 之后，绿区的位置与参数
          无关、始终贴右，三个区的分界（红左 → 黄中 → 绿右）才稳定可读。
        -->
        <span class="editor-toolbar-spacer" />

        <section
          class="editor-zone is-actions"
          :aria-label="t('screenshot.editor.zoneActions')"
          :title="t('screenshot.editor.zoneActions')"
        >
          <button
            type="button"
            class="editor-action"
            :disabled="!canUndo"
            :title="t('screenshot.editor.undoHint')"
            @click="undo"
          >
            {{ t('screenshot.editor.undo') }}
          </button>
          <button type="button" class="editor-action" :disabled="busy || !hasImage" @click="recognizeQrCode">
            {{ t('screenshot.editor.qr') }}
          </button>
          <button type="button" class="editor-action" :disabled="busy || !hasImage" @click="pinToScreen">
            {{ t('screenshot.editor.pin') }}
          </button>
          <button type="button" class="editor-action" :disabled="busy || !hasImage" @click="download">
            {{ t('screenshot.editor.download') }}
          </button>
          <span class="editor-divider" />
          <button type="button" class="editor-icon-btn is-cancel" :title="t('screenshot.editor.cancelHint')" @click="closeWithoutSaving">
            ✕
          </button>
          <button
            type="button"
            class="editor-icon-btn is-confirm"
            :title="t('screenshot.editor.confirmHint')"
            :disabled="busy || !hasImage"
            @click="confirmAndClose"
          >
            ✓
          </button>
        </section>
      </div>
    </footer>
  </div>
</template>

<style scoped>
/*
 * 整窗：深色画布 + 一条顶栏 + 一条底栏。
 *
 * 三块用 flex 竖排（而不是绝对定位）：画布区要吃掉剩余高度并在其中居中，
 * 顶栏底栏都是定高内容 —— 这正是 flex `1 1 auto` 的语义，写绝对定位只会引入
 * 「窗口很矮时底栏被画布盖住」这类问题。
 */
.editor-root {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #141210;
  color: #f4ece2;
  user-select: none;
  -webkit-user-select: none;
}

/* 顶栏：整条可拖（无边框窗口唯一的移动方式）,按钮须显式 no-drag。 */
.editor-bar {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex: 0 0 auto;
  height: 40px;
  padding: 0 0.6rem 0 1rem;
  background: #1b1815;
  border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  -webkit-app-region: drag;
}

.editor-title {
  font-size: 0.86rem;
  font-weight: 700;
  letter-spacing: 0.01em;
}

.editor-bar-meta {
  font-size: 0.74rem;
  color: rgba(244, 236, 226, 0.44);
  font-variant-numeric: tabular-nums;
}

.editor-bar-spacer {
  flex: 1 1 auto;
}

.editor-status {
  font-size: 0.74rem;
  font-weight: 600;
  color: #f0c184;
}

/*
 * 缩放控件（顶栏右侧）。
 *
 * `-webkit-app-region: no-drag` 必须有：整条顶栏是窗口拖动区，按钮不显式让开的话
 * 点下去会被系统当成「拖窗口」，`click` 根本不会触发（同 `.editor-icon-btn` 的处理）。
 *
 * 刻度感来自「− 比例 +」三个等高的胶囊紧挨着：比例本身也是按钮（点它 = 适应窗口），
 * 这样「我放大过头了，想回默认」不用去找第四个按钮。
 */
.editor-zoom {
  display: flex;
  align-items: center;
  gap: 0.16rem;
  -webkit-app-region: no-drag;
}

.editor-zoom-btn,
.editor-zoom-value {
  height: 22px;
  min-width: 22px;
  padding: 0 0.34rem;
  border: 1px solid rgba(255, 255, 255, 0.09);
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.05);
  color: rgba(244, 236, 226, 0.82);
  font: inherit;
  font-size: 0.74rem;
  line-height: 1;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}

.editor-zoom-btn.is-text {
  font-weight: 700;
  letter-spacing: 0.02em;
}

.editor-zoom-value {
  min-width: 52px;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.editor-zoom-btn:hover,
.editor-zoom-value:hover {
  background: rgba(240, 193, 132, 0.16);
  border-color: rgba(240, 193, 132, 0.4);
  color: #f7eddf;
}

.editor-zoom-btn.is-active {
  background: rgba(240, 193, 132, 0.24);
  border-color: rgba(240, 193, 132, 0.55);
  color: #fff6e8;
}

.editor-tool-hint {
  font-size: 0.72rem;
  color: rgba(244, 236, 226, 0.4);
  padding: 0.16rem 0.5rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.05);
}

/*
 * 画布区：`overflow: auto` + `place-items: center` 让「图小于窗口时居中、
 * 图大于窗口时可滚动」。上一版用 `flex` 居中在溢出时会把顶部裁掉（flex 的经典
 * 对齐溢出问题），`place-items` 的 auto 边距不会有这个问题。
 */
.editor-stage {
  position: relative;
  display: grid;
  place-items: center;
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 16px;
  background:
    linear-gradient(rgba(255, 255, 255, 0.02) 1px, transparent 1px) 0 0 / 100% 16px,
    #141210;
}

.editor-canvas {
  display: block;
  border-radius: 6px;
  box-shadow: 0 18px 46px rgba(0, 0, 0, 0.5);
  /* 画布本身不能有过渡动画：拖动时每一帧都要立刻落笔，动画会让笔迹看起来拖后。 */
  cursor: crosshair;
  touch-action: none;
}

.editor-loading {
  font-size: 0.82rem;
  color: rgba(244, 236, 226, 0.45);
}

/*
 * 文字 / 标签输入：`position: fixed`，落点由 openTextEditor 按视口坐标算好。
 * 放在画布容器之外（模板里是 root 的直接子节点），因此不会被画布区的
 * `overflow: auto` 裁掉，也不受滚动位置影响。
 */
.editor-text-input {
  position: fixed;
  z-index: 30;
  min-width: 140px;
  max-width: 420px;
  padding: 0.32rem 0.5rem;
  border: 1px solid rgba(214, 139, 60, 0.7);
  border-radius: 8px;
  background: rgba(20, 18, 16, 0.96);
  color: #f4ece2;
  font-size: 0.86rem;
  line-height: 1.4;
  resize: none;
  outline: none;
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.45);
  -webkit-app-region: no-drag;
}

.editor-text-input.is-tag {
  min-width: 96px;
  max-width: 220px;
  text-align: center;
  font-weight: 700;
}

/*
 * 底栏工具条：两行三区（格式 / 标注 / 操作）。
 *
 * 行是**固定**两行（`flex-direction: column`），不靠 `flex-wrap` 自动折行：
 * 上一版用 wrap 时，三块在 800×600 的窗口里折成了三行、吃掉 191px 高度，
 * 而且「切到标签工具多出一个输入框」会让折行点发生变化 —— 工具条高度一跳，
 * 画布跟着重排，鼠标下的坐标也就跟着变。固定两行之后高度恒定。
 *
 * 每一行内部才允许折行（窗口极窄时），此时折的是一整块 zone，不会把某个区切开。
 */
.editor-toolbar {
  display: flex;
  flex-direction: column;
  gap: 0.24rem;
  flex: 0 0 auto;
  padding: 0.4rem 0.5rem;
  background: #1b1815;
  border-top: 1px solid rgba(255, 255, 255, 0.07);
  -webkit-app-region: no-drag;
}

.editor-toolbar-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.28rem;
  min-height: 30px;
}

/*
 * 三个区在行内**拉满高度**（`align-self: stretch`），而不是各自按内容定高。
 *
 * 行高由该行最高的那一块决定；如果三个区都按内容定高，就会出现「工具按钮那一格比
 * 颜色圆点那一格高 3px」，三个彩色框的上沿与下沿参差不齐 —— 分区本来就是靠框线
 * 表达的，框线不齐等于分区没有生效。拉满之后三个框上下沿严格对齐。
 *
 * 这条与 `.editor-zone` 的其余样式分开放：它是**排版约束**（跟着行高走），
 * 而那一块是外观（颜色 / 圆角 / 内边距）。
 */
.editor-zone {
  align-self: stretch;
}

.editor-toolbar-spacer {
  flex: 1 1 auto;
  min-width: 0.5rem;
}

/* 区块外壳：圆角 + 一圈淡色描边，颜色区分「格式 / 标注 / 操作」。 */
.editor-zone {
  display: flex;
  align-items: center;
  gap: 0.24rem;
  padding: 0.2rem 0.4rem;
  border: 1px solid transparent;
  border-radius: 10px;
  min-width: 0;
  /*
   * 三个区在各自行内**等高**（`align-items: stretch` 由下面 `.editor-toolbar-row`
   * 与上面那条 `align-self: stretch` 保证），因此不需要再给某一块单独加 `margin-top`
   * 去凑对齐 —— 上一版就是这样凑的（`margin-top: 5px`），结果是「切到标签工具、
   * 第二行多出输入框时，绿区比左边高出一截」，三个框看起来不在一个水平线上。
   */
}

.editor-zone.is-style {
  border-color: rgba(255, 90, 77, 0.34);
  background: rgba(255, 90, 77, 0.08);
  box-shadow: inset 0 0 0 1px rgba(255, 90, 77, 0.06);
}

.editor-zone.is-tools {
  border-color: rgba(245, 166, 35, 0.34);
  background: rgba(245, 166, 35, 0.08);
  box-shadow: inset 0 0 0 1px rgba(245, 166, 35, 0.06);
}

.editor-zone.is-actions {
  border-color: rgba(61, 220, 132, 0.32);
  background: rgba(61, 220, 132, 0.08);
  box-shadow: inset 0 0 0 1px rgba(61, 220, 132, 0.06);
}

.editor-group {
  display: flex;
  align-items: center;
  gap: 0.24rem;
}

.editor-divider {
  width: 1px;
  height: 18px;
  background: rgba(255, 255, 255, 0.12);
  margin: 0 0.18rem;
}

/* 颜色块：选中的加一圈白描边（深色底上圆点本身不够醒目）。 */
.editor-swatch {
  width: 16px;
  height: 16px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 999px;
  cursor: pointer;
  box-shadow: none;
}

.editor-swatch.is-active {
  box-shadow: 0 0 0 2px #141210, 0 0 0 3px rgba(255, 255, 255, 0.7);
}

/* 线宽档：一个圆点示意粗细。 */
.editor-width {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
  box-shadow: none;
}

.editor-width span {
  display: block;
  border-radius: 999px;
  background: #f4ece2;
}

.editor-width.is-active {
  border-color: rgba(214, 139, 60, 0.6);
  background: rgba(214, 139, 60, 0.18);
}

/* 工具按钮：文字比图标更不容易被误读（尤其是「马赛克」与「高亮」这种近义词）。 */
.editor-tool {
  padding: 0.28rem 0.5rem;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: rgba(244, 236, 226, 0.82);
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  box-shadow: none;
}

.editor-tool:hover {
  background: rgba(255, 255, 255, 0.07);
}

.editor-tool.is-active {
  border-color: rgba(214, 139, 60, 0.55);
  background: rgba(214, 139, 60, 0.2);
  color: #ffe6c6;
}

.editor-tool-label {
  pointer-events: none;
}

/* 工具专属参数（标签内容 / 水印文案）：中性色，与三个区的主色都不抢。 */
.editor-plain-input {
  width: 148px;
  padding: 0.24rem 0.45rem;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.06);
  color: #f4ece2;
  font-size: 0.76rem;
  outline: none;
}

.editor-plain-input::placeholder {
  color: rgba(244, 236, 226, 0.34);
}

.editor-mosaic {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  font-size: 0.72rem;
  color: rgba(244, 236, 226, 0.6);
}

.editor-mosaic input {
  width: 88px;
}

.editor-action {
  padding: 0.3rem 0.6rem;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.05);
  color: rgba(244, 236, 226, 0.9);
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  box-shadow: none;
}

.editor-action:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.1);
}

.editor-action:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

/* 叉号 / 对号：与面板一致的两位「收尾人」，对号用主色强调。 */
.editor-icon-btn {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.05);
  color: rgba(244, 236, 226, 0.88);
  font-size: 0.9rem;
  font-weight: 700;
  cursor: pointer;
  box-shadow: none;
}

.editor-icon-btn.is-cancel:hover {
  background: rgba(255, 90, 77, 0.2);
  border-color: rgba(255, 90, 77, 0.5);
  color: #ffb3ad;
}

/*
 * 顶栏那颗叉号（`.is-bar`）：比底栏的略小、略透明。
 *
 * 位置在窗口右上角，视觉上离「工具区」远、离「窗口边框」近，用底栏那颗
 * 28px 的实心方块会显得过重（顶栏高 40px，28px 的按钮几乎顶满整条）。
 * 24px + 更低的不透明度，既点得中又不抢标题的注意力。
 *
 * `-webkit-app-region: no-drag` 是**必须**的：`.editor-bar` 整条是窗口拖动区，
 * 按钮不让开的话 mousedown 会被系统当成拖窗口，`click` 根本不触发
 * （同 `.editor-zoom` 的处理）。
 */
.editor-icon-btn.is-bar {
  width: 24px;
  height: 24px;
  margin-left: 0.2rem;
  border-color: rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.04);
  font-size: 0.78rem;
  -webkit-app-region: no-drag;
}

.editor-icon-btn.is-confirm {
  background: rgba(214, 139, 60, 0.3);
  border-color: rgba(214, 139, 60, 0.55);
  color: #ffe6c6;
}

.editor-icon-btn.is-confirm:hover:not(:disabled) {
  background: rgba(214, 139, 60, 0.45);
}

.editor-icon-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
</style>

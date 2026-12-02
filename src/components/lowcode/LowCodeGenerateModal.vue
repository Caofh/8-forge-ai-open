<script setup lang="ts">
/**
 * 「生成 / 新建模块」弹窗。
 *
 * 两个页签，产出的东西完全一样（一份模块协议），只是「谁来写」不同：
 *
 *  - **AI 生成**：用户用一句话描述想要的模块，主进程调模型生成协议 JSON，
 *    规范化后注入左栏模块库 —— 生成完就能拖到画布上，与内置模块无异。
 *  - **手动增加**：用户自己往 Monaco 里粘 / 写一份模块 JSON 源码，
 *    边写边看下面实时渲染出来的模块长相；「新模块源码教程」把协议里每个字段
 *    讲一遍，新用户照着改就能写出第一个模块。
 *
 * 两个页签共用同一个入口与同一套落库逻辑：上层只收到一份「已经规范化的协议」，
 * 不关心它是模型写的还是人写的 —— 落库之后两者在模块库里完全等价（都带
 * `builtin: false`，即「自定义模块」）。
 *
 * 弹窗另外做两件事：展示生成中的状态、把失败的原始输出留在弹窗里（可折叠）。
 * 后者是因为「模型输出不是 JSON」是最常见的失败原因，用户改一句描述重试
 * 比看 toast 更有用。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { extractClipboardImageFiles, type PendingAttachment } from '@/utils/attachments'
import { useToast } from '@/composables/useToast'
import { createDefaultProps } from '@shared/lowcode/utils'
import { parseProtocolSource } from '@shared/lowcode/protocol'
import LowCodeProtocolHelp from './LowCodeProtocolHelp.vue'
import LowCodeCodeEditor from './LowCodeCodeEditor.vue'
import LowCodeBlockView from './LowCodeBlockView.vue'
import LowCodeProtocolGuideModal from './LowCodeProtocolGuideModal.vue'
import { PROTOCOL_SAMPLE_SOURCE } from './protocol-sample'
import type {
  LowCodeCategory,
  LowCodeGenerateImage,
  LowCodeGenerateProtocolResult,
  LowCodeProtocol,
} from '@shared/lowcode/types'

const props = defineProps<{
  /** 可用模型（来自主进程） */
  models: Array<{ id: string; name: string; modelId: string; active: boolean }>
}>()

const emit = defineEmits<{
  close: []
  /** 生成成功，交给上层落库 + 刷新模块库 */
  generated: [protocol: LowCodeProtocol]
  /**
   * 手动增加：源码解析成功后交给上层落库。
   *
   * 与 `generated` 分开，是因为上层的处理不同：`generated` 是「IPC 已经回来了，
   * 顺手落库」；这里是「渲染层自己解析出来的协议，需要上层写盘」。
   * 合并成一个事件会让上层不得不再判断一次来源，反而更容易出错。
   */
  created: [protocol: LowCodeProtocol]
  /** 真正发起生成（由上层调 IPC） */
  submit: [
    payload: {
      description: string
      name: string
      category: LowCodeCategory
      modelId?: string
      images: LowCodeGenerateImage[]
    },
  ]
}>()

const description = ref('')
const name = ref('')
const category = ref<LowCodeCategory>('custom')

const { show: showToast } = useToast()

/**
 * 默认模型 = 「Ai-agent」里当前激活的那个（`active` 由主进程按 activeModelId 标出）。
 *
 * 这里刻意写成函数而不是一次性初始化：弹窗可能在 `models` 还没回来时就挂载
 * （面板开弹窗与拉模型列表是两个 await），那一刻拿到的是空数组，
 * `modelId` 会被定成空串，下拉框就一直是空白 —— 界面看起来「默认没选模型」。
 * 所以用 watch 在列表到达后再补一次，且只在用户还没自己选过时才覆盖。
 */
function preferredModelId(list: typeof props.models): string {
  return list.find((item) => item.active)?.id ?? list[0]?.id ?? ''
}

const modelId = ref(preferredModelId(props.models))
/** 用户是否手动改过模型：改过之后模型列表晚到也不能把选择冲掉 */
let modelTouched = false

watch(
  () => props.models,
  (list) => {
    if (modelTouched || !list.length) return
    modelId.value = preferredModelId(list)
  },
)

function onModelChange(value: string) {
  modelTouched = true
  modelId.value = value
}

/**
 * 粘贴进来的参考截图。
 *
 * 只收图片：文字粘贴仍走 textarea 原生行为，否则「复制一段需求描述粘进来」会被吞掉。
 *
 * 这里没有复用 `readFilesAsAttachments`：那个函数只把 `.png` 判为 image，
 * 其余图片一律落成 `kind: 'file'`；而截图工具/浏览器复制出来的常常是 JPEG。
 * 走过去的话图会被静默丢掉（filter 掉），表现为「粘贴了但什么都没发生」。
 * 所以这里按 blob 的 mime 自己判定，任何 `image/*` 都当图片。
 */
const images = ref<PendingAttachment[]>([])
const pasting = ref(false)
/** 图片上限：一张界面截图足够说清结构，多图会让模型注意力被稀释 */
const MAX_IMAGES = 4

/** 粘贴失败时的提示文案：附件层抛的是中文 message，直接透出即可 */
function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function readImageAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('读取截图失败'))
    reader.readAsDataURL(file)
  })
}

/**
 * 截图压缩的阈值与目标。
 *
 * 全屏 Retina 截图 PNG 常到 4~8MB，base64 之后再过一层 IPC 会明显卡顿，
 * 而模型侧对超长边也有上限（网关常见 8000px / 20MB 报 400）。
 * 这里只在「确实过大」时才重编码成 JPEG：小图保持原样，避免无谓的画质损失。
 */
const MAX_IMAGE_BYTES = 1.2 * 1024 * 1024
const MAX_IMAGE_EDGE = 1600
const COMPRESS_QUALITY = 0.86

/** 把过大的截图等比缩到 1600px 内并转 JPEG；小图或解码失败时原样返回。 */
async function shrinkImage(file: File, dataUrl: string): Promise<{ dataUrl: string; mimeType: string }> {
  if (file.size <= MAX_IMAGE_BYTES) return { dataUrl, mimeType: file.type.toLowerCase() }
  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) return { dataUrl, mimeType: file.type.toLowerCase() }
    context.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
    const shrunk = canvas.toDataURL('image/jpeg', COMPRESS_QUALITY)
    // toDataURL 在极少数构建里会返回 `data:,`：此时宁可发原图也不要发空图
    if (!shrunk.startsWith('data:image/')) return { dataUrl, mimeType: file.type.toLowerCase() }
    return { dataUrl: shrunk, mimeType: 'image/jpeg' }
  } catch {
    return { dataUrl, mimeType: file.type.toLowerCase() }
  }
}

async function toImageAttachment(file: File): Promise<PendingAttachment | null> {
  const sourceMime = file.type.trim().toLowerCase()
  if (!sourceMime.startsWith('image/')) return null
  const rawUrl = await readImageAsDataUrl(file)
  // FileReader 偶发返回空图（`data:,`）：这种贴上去只会让模型收到一张废图
  if (!rawUrl.startsWith('data:image/')) return null
  const { dataUrl, mimeType } = await shrinkImage(file, rawUrl)
  const comma = dataUrl.indexOf(',')
  if (comma < 0 || comma === dataUrl.length - 1) return null
  return {
    id: crypto.randomUUID(),
    kind: 'image',
    name: file.name || `screenshot-${Date.now()}.png`,
    mimeType,
    data: dataUrl.slice(comma + 1),
    size: file.size,
    previewUrl: dataUrl,
  }
}

async function onPaste(event: ClipboardEvent) {
  if (submitting.value) return
  const clipboardData = event.clipboardData
  if (!clipboardData) return
  const files = extractClipboardImageFiles(clipboardData)
  if (!files.length) return
  event.preventDefault()
  pasting.value = true
  try {
    const room = MAX_IMAGES - images.value.length
    if (room <= 0) {
      showToast(`最多 ${MAX_IMAGES} 张参考截图`, 'info')
      return
    }
    const picked = await Promise.all(files.slice(0, room).map((file) => toImageAttachment(file)))
    const usable = picked.filter((item): item is PendingAttachment => Boolean(item))
    if (!usable.length) {
      showToast('这张图读不出来，换一张再试', 'error')
      return
    }
    images.value = [...images.value, ...usable]
    if (files.length > room) showToast(`最多 ${MAX_IMAGES} 张参考截图，多余的已忽略`, 'info')
  } catch (error) {
    showToast(errorText(error), 'error')
  } finally {
    pasting.value = false
  }
}

function removeImage(id: string) {
  const index = images.value.findIndex((item) => item.id === id)
  if (index === -1) return
  const [removed] = images.value.splice(index, 1)
  if (removed?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(removed.previewUrl)
  images.value = [...images.value]
}

const EXAMPLES = [
  '一个带图标、标题和副标题的公告栏，支持绑定一组公告数据',
  '展示团队成员头像和姓名的横排卡片组',
  '一个进度条模块，显示当前进度百分比和阶段名称',
  '带边框的时间轴，每项显示时间和事件标题',
]

const submitting = ref(false)
const result = ref<LowCodeGenerateProtocolResult | null>(null)
const showRaw = ref(false)

/**
 * 底部那句「生成的模块会遵守模块协议」原文是只读灰字，用户看不出协议约束了什么。
 * 现在这句话本身可点击，点开 `LowCodeProtocolHelp` 弹窗看完整说明。
 * 说明内容不在本文件里维护：它跟协议的语义强相关，独立成组件才不会被两个弹窗的
 * 布局代码淹没（见 `LowCodeProtocolHelp.vue` 顶部注释）。
 */
const showProtocol = ref(false)

/* ------------------------------------------------------- 页签 / 手动增加 */

/**
 * 当前页签。
 *
 * 两个页签的生命周期完全独立：AI 那边的描述 / 截图 / 模型选择不因为切走而清空
 * （用户常常先试一句描述，嫌生成得不对，切到手动改源码，再切回来继续调描述），
 * 手动这边的源码同理。
 */
const activeTab = ref<'ai' | 'manual'>('ai')

/**
 * 页签切换的高度过渡（FLIP）。
 *
 * 两个页签的内容高度差得挺多（AI 一屏够用，「手动增加」要多一块 300px 的
 * 编辑器和实时预览）。原来直接改 `activeTab` 让 `v-if` 换内容，`.lc-modal`
 * 会在同一帧里从旧高度跳到新高度，而弹窗是 flex 居中的 —— 上下两边一起弹，
 * 看着就是「闪一下」。
 *
 * 这里改成量旧高度 → 切内容 → 量新高度 → 把这段差值交给一次 height 动画吃掉，
 * 视觉上是匀速长开 / 收拢。边动画边切回来的情况（用户连点）先把上一次动画
 * 直接 finish 到终点，避免从半途的高度起跳。
 *
 * 动画期间给 modal 挂 `is-resizing`：body 临时关掉滚动，否则高度每帧都在变，
 * 滚动条会一闪一闪。
 */
const modalRef = ref<HTMLElement | null>(null)
const modalBodyRef = ref<HTMLElement | null>(null)
let heightAnim: Animation | null = null
let bodyFadeAnim: Animation | null = null

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

async function switchTab(tab: 'ai' | 'manual') {
  if (tab === activeTab.value || submitting.value) return
  const el = modalRef.value
  // 先记下用户此刻看到的真实高度：连点页签时它是动画半途的值
  const from = el?.getBoundingClientRect().height ?? 0
  /*
   * 上一次的高度动画先取消，而不是 finish：
   * finish 会让它继续挂在元素上收尾，下一次测量拿到的就不是新内容的高度了。
   * cancel 与下面的 activeTab 赋值、nextTick 都在同一帧内完成（中间不绘制），
   * 所以看不到「先弹回旧高度」那一下。
   */
  heightAnim?.cancel()
  heightAnim = null

  activeTab.value = tab
  await nextTick()

  if (!el || !from || prefersReducedMotion()) return
  const to = el.getBoundingClientRect().height
  // 高度没变（比如两边都顶到 82vh 上限）就没必要动画
  if (Math.abs(to - from) < 1) return

  el.classList.add('is-resizing')
  heightAnim = el.animate(
    [{ height: `${from}px` }, { height: `${to}px` }],
    { duration: 260, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' },
  )
  /*
   * 内容淡入：单靠高度动画时，新页签的文字是一瞬间硬替换的，高度在动而内容
   * 已经定住，观感上还是有一下「跳」。让 body 从透明到不透明，切换就理解为
   * 「旧内容退场、新内容长出来」。
   */
  if (modalBodyRef.value) {
    bodyFadeAnim?.cancel()
    bodyFadeAnim = modalBodyRef.value.animate(
      [{ opacity: 0.15 }, { opacity: 1 }],
      { duration: 220, easing: 'ease-out' },
    )
  }
  const done = () => {
    el.classList.remove('is-resizing')
    if (heightAnim?.playState !== 'running') heightAnim = null
  }
  heightAnim.addEventListener('finish', done)
  heightAnim.addEventListener('cancel', done)
}

/** 关弹窗时把在飞的动画收掉，免得上层 DOM 已经拆了还在跑 */
function stopTabAnimations() {
  heightAnim?.cancel()
  heightAnim = null
  bodyFadeAnim?.cancel()
  bodyFadeAnim = null
  modalRef.value?.classList.remove('is-resizing')
}

/**
 * 手动增加的源码。
 *
 * 初始值直接给教程里那份完整示例 —— 空编辑器对第一次进来的用户毫无信息量，
 * 「一个能跑起来的模块」才是最好的起点（改两个字段就成了自己的模块）。
 */
const source = ref(PROTOCOL_SAMPLE_SOURCE)

/** 教程弹窗开关 */
const guideOpen = ref(false)

/**
 * 源码解析结果。
 *
 * 每次输入都重解析：编辑器本身就是 `json` 语言（自带红线），这里再多一层
 * 「结构性错误」（顶层不是对象）与「规范化兜底」，用户能立刻看到「我这段
 * 代码最终会变成一个什么样的模块」。
 */
const parsed = computed(() => parseProtocolSource(source.value))

/**
 * 实时预览用的协议。
 *
 * 解析失败时给 null —— 预览区显示「解析中/有错误」而不是继续渲染上一次的旧模块：
 * 旧模块看起来「还好好的」，反而让人以为代码没写错。
 */
const previewProtocol = computed<LowCodeProtocol | null>(() => {
  const state = parsed.value
  return state.ok ? state.protocol : null
})

/** 预览用的属性值：全是协议里声明的默认值，等价于「刚拖到画布上的那一块」 */
const previewValues = computed<Record<string, unknown>>(() => {
  const protocol = previewProtocol.value
  if (!protocol) return {}
  const props = createDefaultProps(protocol)
  const values: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(props)) {
    values[key] = entry.kind === 'literal' ? entry.value : undefined
  }
  return values
})

/** 能不能创建：源码必须能解析出协议 */
const canCreate = computed(() => parsed.value.ok)

/**
 * 创建模块：把解析出来的协议抛给上层落库。
 *
 * 这里**不做** id 去重：`normalizeProtocol` 不带 id 时会现生成 `custom.<uuid>`，
 * 与任何已存在的模块都不会撞。真正的「覆盖已有模块」走的是属性面板的
 * 「编辑模块源代码」，那条路径会显式带上原 id。
 */
function createFromSource() {
  const state = parsed.value
  if (!state.ok) return
  emit('created', state.protocol)
}

/** 教程里点「填入示例源码」：覆盖当前编辑器内容 */
function applySample(text: string) {
  source.value = text
  guideOpen.value = false
}

/** 把编辑器内容重置回示例（写乱了想从头来） */
function resetSource() {
  source.value = PROTOCOL_SAMPLE_SOURCE
}

const CATEGORY_OPTIONS: Array<{ value: LowCodeCategory; label: string }> = [
  { value: 'custom', label: '自定义' },
  { value: 'layout', label: '布局' },
  { value: 'text', label: '文本' },
  { value: 'data', label: '数据' },
  { value: 'chart', label: '图表' },
  { value: 'media', label: '媒体' },
  { value: 'action', label: '交互' },
]

/**
 * 只有截图、没写字也允许提交：截图本身就是更精确的描述。
 * 两个都空才禁用按钮。
 */
const canSubmit = computed(
  () => (description.value.trim().length > 2 || images.value.length > 0) && !submitting.value,
)

function useExample(text: string) {
  description.value = text
}

function submit() {
  if (!canSubmit.value) return
  submitting.value = true
  result.value = null
  emit('submit', {
    description: description.value.trim(),
    name: name.value.trim(),
    category: category.value,
    modelId: modelId.value || undefined,
    /** 只带主进程真正需要的三项，previewUrl 等纯 UI 字段不外传 */
    images: images.value
      .filter((item) => item.kind === 'image' && Boolean(item.data))
      .map((item) => ({ mimeType: item.mimeType, data: item.data, name: item.name })),
  })
}

/** 由上层在 IPC 返回后调用 */
function finish(payload: LowCodeGenerateProtocolResult) {
  submitting.value = false
  result.value = payload
  if (payload.ok && payload.protocol) emit('generated', payload.protocol)
}

defineExpose({ finish })

/**
 * Esc 逐层退出：先关最上面的说明弹窗（源码教程 / 协议说明），再关整个生成弹窗。
 * 生成中两个都不响应 —— 此时关掉弹窗会让进行中的请求失去落点。
 */
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || submitting.value) return
  if (guideOpen.value) {
    guideOpen.value = false
    return
  }
  if (showProtocol.value) {
    showProtocol.value = false
    return
  }
  emit('close')
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  stopTabAnimations()
})
</script>

<template>
  <div class="lc-modal-mask" @click.self="!submitting && emit('close')">
    <div ref="modalRef" class="lc-modal" role="dialog" aria-modal="true">
      <header class="lc-modal-head">
        <div>
          <h3>{{ activeTab === 'manual' ? '手动增加新模块' : 'AI 生成新模块' }}</h3>
          <p v-if="activeTab === 'manual'">
            输入模块 JSON 源数据，下方会实时渲染成组件模块；写成什么样，拖到画布上就是什么样。
          </p>
          <p v-else>
            用一句话描述你想要的模块，也可以直接粘贴一张界面截图；生成后直接出现在左侧模块库里，可拖到画布使用。
          </p>
        </div>
        <button type="button" class="lc-modal-close" :disabled="submitting" @click="emit('close')">
          ×
        </button>
      </header>

      <!--
        页签：两种「写模块」的方式，产出物完全一样。
        切页签不清空对方的内容（见 activeTab 的注释），所以这里只切 activeTab。
      -->
      <div class="lc-modal-tabs" role="tablist">
        <button
          type="button"
          class="lc-modal-tab"
          :class="{ active: activeTab === 'ai' }"
          role="tab"
          :aria-selected="activeTab === 'ai'"
          :disabled="submitting"
          @click="switchTab('ai')"
        >
          AI 生成
        </button>
        <button
          type="button"
          class="lc-modal-tab"
          :class="{ active: activeTab === 'manual' }"
          role="tab"
          :aria-selected="activeTab === 'manual'"
          :disabled="submitting"
          @click="switchTab('manual')"
        >
          手动增加
        </button>
      </div>

      <!-- ==================== 手动增加 ==================== -->
      <div v-if="activeTab === 'manual'" ref="modalBodyRef" class="lc-modal-body is-manual">
        <div class="lc-manual-head">
          <span>模块 JSON 源码</span>
          <div class="lc-manual-head-actions">
            <button
              type="button"
              class="lc-manual-link"
              title="逐字段讲解模块 JSON 的每个属性"
              @click="guideOpen = true"
            >
              新模块源码教程
            </button>
            <button
              type="button"
              class="lc-manual-link"
              title="恢复成教程里那份完整示例"
              @click="resetSource"
            >
              重置为示例
            </button>
          </div>
        </div>

        <!--
          `live-update`：输入即提交，下面的预览才能跟着字走。
          关掉实时提交的话，用户必须点一下别处（失焦）才能看到渲染结果，
          会觉得「写了没反应」。
        -->
        <LowCodeCodeEditor
          v-model:value="source"
          language="json"
          :height="300"
          :expandable="true"
          :live-update="true"
          assist-surface="protocol"
          label="模块 JSON 源码"
          placeholder="在这里粘贴或书写模块 JSON，例如 { &quot;name&quot;: &quot;公告栏&quot;, ... }"
        />

        <p v-if="!parsed.ok" class="lc-modal-error">源码有问题：{{ parsed.error }}</p>

        <!-- 实时渲染：所见即所得，用户不用先落库拖上画布才知道自己写成了什么 -->
        <div class="lc-manual-preview">
          <div class="lc-manual-preview-head">
            <span>实时预览</span>
            <em v-if="previewProtocol">
              {{ previewProtocol.name }} · {{ previewProtocol.category }}
            </em>
          </div>
          <div class="lc-manual-preview-stage">
            <LowCodeBlockView
              v-if="previewProtocol"
              :protocol="previewProtocol"
              :values="previewValues"
            />
            <span v-else class="lc-manual-preview-empty">源码可解析后这里会显示模块长相</span>
          </div>
        </div>

        <div class="lc-modal-protocol-hint">
          <button
            type="button"
            class="lc-modal-protocol-link"
            title="查看模块协议的具体约束"
            @click="showProtocol = true"
          >
            模块会遵守模块协议
          </button>
          <span>
            属性清单（JSON Schema 子集）决定右侧面板出现哪些字段，模板只允许纯 HTML，
            渲染前会经 DOMPurify 净化，脚本一律丢弃。
          </span>
        </div>
      </div>

      <!-- ==================== AI 生成 ==================== -->
      <div v-else ref="modalBodyRef" class="lc-modal-body">
        <label class="lc-modal-field">
          <span>模块描述 <em>*</em></span>
          <textarea
            v-model="description"
            rows="3"
            placeholder="例如：一个带进度条的预算模块，显示已用金额、总金额和百分比（也可以直接 ⌘V 粘贴一张界面截图）"
            :disabled="submitting"
            @paste="onPaste"
          />
        </label>

        <div v-if="images.length || pasting" class="lc-modal-shots">
          <figure v-for="image in images" :key="image.id" class="lc-modal-shot">
            <img :src="image.previewUrl" :alt="image.name" />
            <button
              type="button"
              class="lc-modal-shot-remove"
              title="移除这张截图"
              :disabled="submitting"
              @click="removeImage(image.id)"
            >
              ×
            </button>
          </figure>
          <span v-if="pasting" class="lc-spinner" aria-hidden="true" />
        </div>

        <div class="lc-modal-examples">
          <button
            v-for="example in EXAMPLES"
            :key="example"
            type="button"
            class="lc-modal-example"
            :disabled="submitting"
            @click="useExample(example)"
          >
            {{ example }}
          </button>
        </div>

        <div class="lc-modal-row">
          <label class="lc-modal-field">
            <span>模块名（可选）</span>
            <input v-model="name" type="text" placeholder="留空由 AI 命名" :disabled="submitting" />
          </label>
          <label class="lc-modal-field">
            <span>分类</span>
            <select v-model="category" :disabled="submitting">
              <option v-for="item in CATEGORY_OPTIONS" :key="item.value" :value="item.value">
                {{ item.label }}
              </option>
            </select>
          </label>
          <label class="lc-modal-field">
            <span>模型</span>
            <select
              :value="modelId"
              :disabled="submitting || !models.length"
              :title="models.length ? '默认使用 Ai-agent 里当前激活的模型' : '没有读到可用模型，请先在 Ai-agent 设置里配置'"
              @change="onModelChange(($event.target as HTMLSelectElement).value)"
            >
              <option v-if="!models.length" value="">无可用模型</option>
              <option v-for="model in models" :key="model.id" :value="model.id">
                {{ model.name }}{{ model.active ? '（默认）' : '' }}
              </option>
            </select>
          </label>
        </div>

        <div class="lc-modal-protocol-hint">
          <button
            type="button"
            class="lc-modal-protocol-link"
            title="查看模块协议的具体约束"
            @click="showProtocol = true"
          >
            生成的模块会遵守模块协议
          </button>
          <span>
            属性清单（JSON Schema 子集）决定右侧面板出现哪些字段，模板只允许纯 HTML，
            渲染前会经 DOMPurify 净化，脚本一律丢弃。
          </span>
        </div>

        <p v-if="result && !result.ok" class="lc-modal-error">
          生成失败：{{ result.error }}
        </p>

        <div v-if="result && !result.ok && result.raw" class="lc-modal-raw">
          <button type="button" class="lc-modal-raw-toggle" @click="showRaw = !showRaw">
            {{ showRaw ? '收起' : '查看' }}模型原始输出
          </button>
          <pre v-if="showRaw">{{ result.raw }}</pre>
        </div>

        <p v-if="result && result.ok" class="lc-modal-success">
          已生成「{{ result.protocol?.name }}」，已加入左侧模块库。
        </p>
      </div>

      <footer class="lc-modal-foot">
        <button type="button" class="lc-modal-btn" :disabled="submitting" @click="emit('close')">
          {{ activeTab === 'manual' ? '取消' : result?.ok ? '完成' : '取消' }}
        </button>
        <button
          v-if="activeTab === 'manual'"
          type="button"
          class="lc-modal-btn is-primary"
          :disabled="!canCreate"
          @click="createFromSource"
        >
          创建模块
        </button>
        <button
          v-else
          type="button"
          class="lc-modal-btn is-primary"
          :disabled="!canSubmit"
          @click="submit"
        >
          <span v-if="submitting" class="lc-spinner" aria-hidden="true" />
          {{ submitting ? '生成中…' : result?.ok ? '再生成一个' : '开始生成' }}
        </button>
      </footer>
    </div>
  </div>

  <!-- 模块协议说明：从底部那句提示点开，盖在本弹窗之上 -->
  <LowCodeProtocolHelp v-if="showProtocol" @close="showProtocol = false" />

  <!-- 新模块源码教程：从「手动增加」页签点开，逐字段讲一遍协议 -->
  <LowCodeProtocolGuideModal
    v-if="guideOpen"
    :sample="PROTOCOL_SAMPLE_SOURCE"
    @close="guideOpen = false"
    @use-sample="applySample"
  />
</template>

<style scoped>
.lc-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  background: rgba(30, 26, 22, 0.4);
  backdrop-filter: blur(2px);
}

.lc-modal {
  display: flex;
  flex-direction: column;
  width: min(46rem, 100%);
  max-height: 82vh;
  border-radius: 16px;
  background: var(--surface-raised);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.24);
  overflow: hidden;
}

/*
 * 页签切换的高度动画期间（见 switchTab）。
 *
 * body 高度每帧都在变，若还允许滚动，滚动条会跟着内容反复出现 / 消失，
 * 比原来那下「闪」更难看，所以动画期间先禁掉溢出的滚动。
 * `will-change` 只是让这 260ms 更稳，动画结束就随 class 一起移除。
 */
.lc-modal.is-resizing {
  will-change: height;
}

.lc-modal.is-resizing .lc-modal-body {
  overflow-y: hidden;
}

@media (prefers-reduced-motion: reduce) {
  /* 用户关了动效时 switchTab 已经直接返回，这里只是兜底不残留状态 */
  .lc-modal.is-resizing {
    will-change: auto;
  }
}

.lc-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.1rem 0.7rem;
  border-bottom: 1px solid var(--border);
}

.lc-modal-head h3 {
  margin: 0 0 0.2rem;
  font-size: var(--text-xl);
  font-weight: 700;
  color: var(--text-heading);
}

.lc-modal-head p {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--text-muted);
  line-height: 1.55;
}

.lc-modal-close {
  flex: 0 0 auto;
  width: 1.6rem;
  height: 1.6rem;
  padding: 0;
  border: none;
  border-radius: 8px;
  background: transparent;
  box-shadow: none;
  color: var(--text-faint);
  font-size: 1.1rem;
  line-height: 1;
}

.lc-modal-close:hover:not(:disabled) {
  background: var(--danger-light);
  color: var(--danger);
}

.lc-modal-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0.85rem 1.1rem;
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

/*
 * 页签行：紧贴标题栏下方，与下方内容由一条分割线隔开。
 *
 * 做成「两个平铺的按钮 + 下划线」而不是胶囊分段控件：这里两个页签的产出物
 * 是一样的（都进模块库），不存在「二选一的模式」那种需要强调的互斥感，
 * 用下划线更像「同一张表单的两个入口」。
 */
.lc-modal-tabs {
  display: flex;
  gap: 1.1rem;
  padding: 0 1.1rem;
  border-bottom: 1px solid var(--border);
}

.lc-modal-tab {
  position: relative;
  padding: 0.5rem 0 0.45rem;
  border: none;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text-muted);
}

.lc-modal-tab:hover:not(:disabled) {
  color: var(--primary-hover);
  box-shadow: none;
  transition: none;
}

.lc-modal-tab.active {
  color: var(--text-heading);
}

.lc-modal-tab.active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  border-radius: 2px;
  background: var(--primary);
}

/* 「手动增加」页签：编辑器吃掉剩余高度，预览与提示跟在后面 */
.lc-modal-body.is-manual {
  gap: 0.5rem;
}

.lc-manual-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: var(--text-xs);
  font-weight: 650;
  color: var(--text-secondary);
}

.lc-manual-head-actions {
  display: flex;
  align-items: center;
  gap: 0.6rem;
}

/*
 * 两个文字按钮：「新模块源码教程」「重置为示例」。
 *
 * 都用虚线下划线而不是实心按钮：它们都是「辅助动作」，实心按钮会和底部
 * 「创建模块」抢注意力，而这个弹窗的主线动作只有一个。
 */
.lc-manual-link {
  padding: 0;
  border: none;
  background: transparent;
  box-shadow: none;
  font-size: 10.5px;
  font-weight: 650;
  color: var(--primary-hover);
  text-decoration: underline dotted;
  text-underline-offset: 0.18em;
}

.lc-manual-link:hover {
  color: var(--primary);
}

.lc-manual-preview {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
}

.lc-manual-preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.35rem 0.6rem;
  border-bottom: 1px dashed var(--border);
  font-size: 10px;
  color: var(--text-faint);
}

.lc-manual-preview-head em {
  font-style: normal;
  font-family: var(--font-mono, monospace);
}

/*
 * 预览舞台：给一点内边距与格纹底，读者才能分清「模块自己的背景」与
 * 「只是弹窗底色」。不同模块的底色差异很大（有的自带卡片底），
 * 没有参照物时看不出它到底画了多大一块。
 */
.lc-manual-preview-stage {
  min-height: 4.5rem;
  padding: 0.6rem;
  background-color: var(--bg-base);
  background-image:
    linear-gradient(45deg, rgba(0, 0, 0, 0.022) 25%, transparent 25%, transparent 75%, rgba(0, 0, 0, 0.022) 75%),
    linear-gradient(45deg, rgba(0, 0, 0, 0.022) 25%, transparent 25%, transparent 75%, rgba(0, 0, 0, 0.022) 75%);
  background-size: 12px 12px;
  background-position: 0 0, 6px 6px;
}

.lc-manual-preview-empty {
  display: block;
  padding: 0.6rem 0;
  text-align: center;
  font-size: 10.5px;
  color: var(--text-faint);
}

.lc-modal-field {
  display: flex;
  flex-direction: column;
  gap: 0.22rem;
  flex: 1;
  min-width: 0;
}

.lc-modal-field > span {
  font-size: var(--text-xs);
  font-weight: 650;
  color: var(--text-muted);
}

.lc-modal-field > span em {
  font-style: normal;
  color: var(--danger);
}

.lc-modal-field :where(input, textarea, select) {
  width: 100%;
  padding: 0.4rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  font-size: var(--text-sm);
  color: var(--text);
}

.lc-modal-field textarea {
  resize: vertical;
  line-height: 1.6;
}

.lc-modal-row {
  display: flex;
  gap: 0.5rem;
}

.lc-modal-examples {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

/**
 * 粘贴截图的缩略图带。
 *
 * 高 3.2rem 是权衡：够看清「贴的是哪张图」，又不至于把弹窗推高到需要滚动；
 * 缩略图用 contain 而不是 cover，保证截图被裁掉的部分不会让人误判。
 */
.lc-modal-shots {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

.lc-modal-shot {
  position: relative;
  width: 5rem;
  height: 3.2rem;
  margin: 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-base);
  overflow: hidden;
}

.lc-modal-shot img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.lc-modal-shot-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 1.05rem;
  height: 1.05rem;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: rgba(30, 26, 22, 0.66);
  box-shadow: none;
  color: #fff;
  font-size: 0.72rem;
  line-height: 1;
  opacity: 0;
  transition: opacity 0.12s ease;
}

.lc-modal-shot:hover .lc-modal-shot-remove,
.lc-modal-shot-remove:focus-visible {
  opacity: 1;
}

.lc-modal-example {
  padding: 0.18rem 0.45rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  box-shadow: none;
  font-size: 10px;
  color: var(--text-muted);
}

.lc-modal-example:hover:not(:disabled) {
  border-color: var(--primary);
  color: var(--primary-hover);
}

.lc-modal-protocol-hint {
  padding: 0.5rem 0.6rem;
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.08);
  font-size: 10px;
  line-height: 1.6;
  color: var(--text-muted);
}

/**
 * 「生成的模块会遵守模块协议」现在是按钮，不是 <strong>。
 *
 * 视觉上仍是一句加粗的提示文字：靠虚线下划线 + hover 变色 + 一个 › 表达可点击，
 * 不做实体按钮外观 —— 它夹在一段说明文字中间，做成按钮会把这句话切碎。
 * `display: inline` 是必需的：块级按钮会让后面的说明文字整体换行。
 */
.lc-modal-protocol-link {
  display: inline;
  padding: 0;
  border: none;
  background: transparent;
  box-shadow: none;
  font-size: inherit;
  font-weight: 650;
  line-height: inherit;
  color: var(--text);
  text-decoration: underline dotted;
  text-underline-offset: 0.18em;
  cursor: pointer;
  /* 与后面的说明文字隔开一点：中间有 › 引导，不加间距会粘成一串 */
  margin-right: 0.25rem;
}

.lc-modal-protocol-link:hover {
  color: var(--primary-hover);
  box-shadow: none;
  transform: none;
}

.lc-modal-protocol-link::after {
  content: '›';
  /* margin-left: 0.15rem; */
  color: var(--text-faint);
}

.lc-modal-error {
  margin: 0;
  padding: 0.45rem 0.55rem;
  border-radius: 8px;
  background: var(--danger-light);
  color: var(--danger);
  font-size: var(--text-sm);
}

.lc-modal-success {
  margin: 0;
  padding: 0.45rem 0.55rem;
  border-radius: 8px;
  background: rgba(47, 138, 91, 0.1);
  color: #2f8a5b;
  font-size: var(--text-sm);
}

.lc-modal-raw-toggle {
  padding: 0;
  border: none;
  background: transparent;
  box-shadow: none;
  color: var(--text-faint);
  font-size: 10px;
  text-decoration: underline;
}

.lc-modal-raw pre {
  max-height: 12rem;
  margin: 0.3rem 0 0;
  padding: 0.5rem;
  border-radius: 8px;
  background: var(--bg-base);
  font-size: 10px;
  line-height: 1.5;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
}

.lc-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 0.45rem;
  padding: 0.7rem 1.1rem 0.9rem;
  border-top: 1px solid var(--border);
}

.lc-modal-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.4rem 0.9rem;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  background: var(--surface);
  box-shadow: none;
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text-secondary);
}

.lc-modal-btn.is-primary {
  border-color: transparent;
  background: var(--primary);
  color: #fff;
}

.lc-modal-btn.is-primary:hover:not(:disabled) {
  background: var(--primary-hover);
}

.lc-modal-btn:disabled {
  opacity: 0.55;
}

.lc-spinner {
  width: 0.72rem;
  height: 0.72rem;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: lc-spin 0.7s linear infinite;
}

@keyframes lc-spin {
  to { transform: rotate(360deg); }
}
</style>

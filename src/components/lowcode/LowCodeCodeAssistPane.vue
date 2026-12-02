<script setup lang="ts">
/**
 * 放大编辑右半屏最右侧那一列：「AI 助手」。
 *
 * 为什么单独一列而不是塞进「快捷编码」的页签里：
 *  - 快捷编码是**查表**（找一条能抄的写法），AI 助手是**提需求**（让它照我的意思改）。
 *    混在一个列表里，用户会以为「点一条 = 让 AI 写一段」，两件事的心智完全不同；
 *  - 写代码时经常要「先搜一条示例、再让 AI 在它基础上改」，两列并排才能一边看一边问。
 *
 * 四条硬约定：
 *
 * 1. **不自动改代码**。模型给的是一整段文本，必须用户点「应用到编辑器」才落到 Monaco。
 *    自动替换的话，用户还没看清改了什么，自己那版代码就没了 —— 而这里的代码是
 *    「边写边生效」的，丢失无法撤销回来（面板可能已经重绘过一轮）。
 *
 * 2. **落回编辑器走父组件的 executeEdits**，不直接改 value：那样才能进 Monaco 的
 *    撤销栈，Cmd+Z 一次退回，也能让「失焦才提交」的父级立刻拿到新值（见父组件 commitNow）。
 *
 * 3. **发给模型的代码是此刻编辑器里的内容**（父组件把 localValue 传进来），
 *    不是上一次落盘的那份：用户可能刚敲完两行就点「问 AI」，用旧代码回答等于答非所问。
 *
 * 4. **结果里要给 diff**（见 LowCodeCodeDiff）：只说「已改好」用户没法判断改得对不对 ——
 *    而点「应用到编辑器」是不可撤销的第一眼（虽然 Cmd+Z 能退，但他已经看不到原来那版了）。
 *    diff 用的是「发请求那一刻的代码」快照，不是「现在的编辑器」，这样即使用户在等待期间
 *    又改了两个字，看到的仍然是「AI 到底动了哪几行」。
 *
 * 作用域（surface）必须由调用点给：页面初始化代码里没有 ctx.setProp，事件里才有
 * ctx.row。模型不知道位置就只能瞎猜，猜错的产物「看着对、运行时静默无效」，
 * 比少一条能力更糟（提示词怎么按作用域收敛见 electron/lowcode/code-assist.ts）。
 *
 * 对话记录的持久化见 `@/utils/lowcode-assist-store`：按「页面 / 模块」维度存一条，
 * 下次打开同一个模块自动回填；「新会话」= 覆盖式清空，不留档。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { useToast } from '@/composables/useToast'
import { imageItemFromAttachment, imageItemFromSrc, useImagePreview } from '@/composables/useImagePreview'
import LowCodeCodeDiff from './LowCodeCodeDiff.vue'
import ImagePreviewModal from '@/components/agent/ImagePreviewModal.vue'
import type { LowCodeAssistSurface, LowCodeAssistMessage } from '@shared/lowcode/types'
import {
  extractClipboardImageFiles,
  readImageFilesAsImageAttachments,
  revokeAttachmentPreviews,
  type PendingAttachment,
} from '@/utils/attachments'
import {
  clearAssistTurns,
  loadAssistTurns,
  saveAssistTurns,
  type StoredAssistTurn,
} from '@/utils/lowcode-assist-store'

const props = withDefaults(
  defineProps<{
    /** 编辑器里此刻的完整内容（父组件的 localValue，不是已落盘的那份） */
    code: string
    /** 这段代码跑在哪：决定提示词里给哪些 ctx 能力 */
    surface: LowCodeAssistSurface
    /** 编辑器标题，仅用于让模型知道自己在改哪一段 */
    label?: string
    /**
     * 对话记录的存储 key（见 lowcode-assist-store 的 page / block / protocol 三个工厂）。
     *
     * 传空 = 不持久化（只在本轮打开期间存在）。低代码里能挂 AI 助手的入口都有稳定的
     * 页面 / 模块 id，所以实际上都会传。
     */
    storageKey?: string
  }>(),
  { label: '', storageKey: '' },
)

const emit = defineEmits<{
  /** 用户点了「应用到编辑器」：整段替换（父组件走 executeEdits，可撤销） */
  apply: [code: string]
}>()

const { t } = useI18n()
const { show: showToast } = useToast()

/**
 * 一次最多贴几张截图（与 AI 生成模块弹窗同一个上限）。
 * 多图只会稀释模型的注意力，而且每张 base64 都要过一次 IPC。
 */
const MAX_IMAGES = 4

/** 一轮对话。assistant 那条带 `code` 时才出现「查看代码 / 应用到编辑器」 */
type Turn = {
  id: string
  role: 'user' | 'assistant'
  /** 用户的要求 / 助手的说明 */
  text: string
  /** 助手给出的改后代码；只回答问题时为空 */
  code?: string
  /**
   * 发这一轮请求时编辑器里的代码快照。
   *
   * 有了它，「本次改动」才能在**下次打开这个模块**时还画得出来（见下方 diff 用到的
   * turn.before）。只存在内存里的话，一关面板历史就全成了「已改好」四个字。
   */
  before?: string
  /** 是否已经应用过（按钮变成「已应用」，避免重复点） */
  applied?: boolean
  /** 失败的原始信息 */
  failed?: boolean
  /** 这一轮改的是哪一段（同一模块的初始化代码与事件共用一个记录，混在一起时要标出来） */
  surface?: LowCodeAssistSurface
  label?: string
  /**
   * 这一轮随消息贴上去的截图（只留缩略图用于回看，不落存储）。
   *
   * 不落存储的原因：一张截图 base64 后动辄几百 KB，而记录的上限就是 512KB ——
   * 存进去会把整段对话挤掉。用户回看不到图能接受，历史被挤没不能接受。
   */
  images?: string[]
  /** 这一轮实际带了几张图（落存储的就是这个数字，用于「贴了图」的标记） */
  imageCount?: number
}

const turns = ref<Turn[]>([])
const draft = ref('')
const pending = ref(false)
const bodyRef = ref<HTMLElement | null>(null)

/**
 * 待发送的截图（粘贴进来、还没跟着任何一轮发出去）。
 *
 * 与「AI 生成模块」同一个上限 4 张：一张界面截图足够说清「我要的是这个效果 /
 * 报错长这样」，多图只会稀释模型注意力，而且每张 base64 都要过一次 IPC。
 * 只留在内存里，不落 localStorage —— 记录的上限是 512KB，一张截图就能把它撑满。
 */
const attached = ref<PendingAttachment[]>([])
/** 正在解码粘贴的图（解码 + 压缩要几十毫秒，期间给个转圈） */
const pasting = ref(false)

/** 只回带「要求 + 说明」：当前代码每轮都从编辑器现取，回带旧代码会让模型来回搬 */
const history = computed<LowCodeAssistMessage[]>(() =>
  turns.value
    .filter((turn) => !turn.failed && turn.text.trim())
    .map((turn) => ({ role: turn.role, content: turn.text.trim() })),
)

/**
 * 常用要求。作用域不同建议也不同：
 * 初始化代码里最常见的是「取数后写入基座」，事件里最常见的是「取被点那一行」。
 * 只给三条 —— 多了会把输入框挤下去，用户反而要点滚轮才能打字。
 */
const SUGGESTIONS = computed<Array<{ label: string; prompt: string }>>(() => {
  if (props.surface === 'protocol') {
    return [
      { label: t('lowcode.aiSuggestProtocolField'), prompt: t('lowcode.aiPromptProtocolField') },
      { label: t('lowcode.aiSuggestProtocolStyle'), prompt: t('lowcode.aiPromptProtocolStyle') },
    ]
  }
  if (props.surface === 'event') {
    return [
      { label: t('lowcode.aiSuggestEventRow'), prompt: t('lowcode.aiPromptEventRow') },
      { label: t('lowcode.aiSuggestEventToast'), prompt: t('lowcode.aiPromptEventToast') },
      { label: t('lowcode.aiSuggestEventGuard'), prompt: t('lowcode.aiPromptEventGuard') },
    ]
  }
  return [
    { label: t('lowcode.aiSuggestInitFetch'), prompt: t('lowcode.aiPromptInitFetch') },
    { label: t('lowcode.aiSuggestInitComment'), prompt: t('lowcode.aiPromptInitComment') },
    { label: t('lowcode.aiSuggestInitGuard'), prompt: t('lowcode.aiPromptInitGuard') },
  ]
})

let turnSeed = 0
function nextId(prefix: string) {
  turnSeed += 1
  return `${prefix}-${turnSeed}`
}

async function scrollToEnd() {
  await nextTick()
  const el = bodyRef.value
  if (el) el.scrollTop = el.scrollHeight
}

function useSuggestion(prompt: string) {
  draft.value = prompt
}

/* ------------------------------------------------------------ 截图（粘贴） */

/**
 * 粘贴截图：与「AI 生成模块」同一条链路（`extractClipboardImageFiles` +
 * `readImageFilesAsImageAttachments`，含大图等比压缩），只是上限收紧到 4 张。
 *
 * 为什么截到 4 张：一张截图已经足够表达「我要的是这个样子 / 报错长这样」，
 * 再多只会稀释注意力；而每张 base64 都要跟着请求过一次 IPC，主进程那边还有
 * 上下文预算。超出部分直接忽略并提示，不静默吞掉。
 */
async function onPaste(event: ClipboardEvent) {
  if (pending.value) return
  const clipboardData = event.clipboardData
  if (!clipboardData) return
  const files = extractClipboardImageFiles(clipboardData)
  /* 只有真的带图才拦默认粘贴：纯文本必须落进 textarea */
  if (!files.length) return
  event.preventDefault()
  pasting.value = true
  try {
    const room = MAX_IMAGES - attached.value.length
    if (room <= 0) {
      showToast(t('lowcode.aiImageLimit', { max: MAX_IMAGES }), 'info')
      return
    }
    const picked = await readImageFilesAsImageAttachments(files.slice(0, room), 0)
    if (!picked.length) {
      showToast(t('lowcode.aiImageUnreadable'), 'error')
      return
    }
    attached.value = [...attached.value, ...picked]
    if (files.length > room) showToast(t('lowcode.aiImageLimit', { max: MAX_IMAGES }), 'info')
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    pasting.value = false
  }
}

function removeAttached(id: string) {
  const index = attached.value.findIndex((item) => item.id === id)
  if (index === -1) return
  const [removed] = attached.value.splice(index, 1)
  if (removed) revokeAttachmentPreviews([removed])
  attached.value = [...attached.value]
}

/* ------------------------------------------------------------ 截图放大预览 */

/**
 * 缩略图放大：复用 Ai-agent / 文档模块那套「大图」弹层
 * （`useImagePreview` 的全局态 + `ImagePreviewModal` 实例），
 * 缩放 / 旋转 / 拖动 / 下载全是现成的，这里只负责把图交出去。
 *
 * 为什么还要在本组件里挂一个 `ImagePreviewModal`：
 * 它是 **Teleport 到 body** 的，但前提是这一刻有实例被挂载。Ai-agent 那个实例只在
 * `section === 'agent'` 时才存在，低代码面板里根本没有 —— 光调 `open()` 会静默无反应。
 * 低代码面板里放一份即可，它与 Ai-agent 共用同一个全局 active，不会互相打架。
 *
 * 用 `imageItemFromAttachment` 而不是直接把 `previewUrl` 塞进去：
 * 拿到 `data`（base64）之后弹层右上角的「下载」才可用；只给 blob URL 时
 * 它既取不到 base64、也不是 http(s)，点下载会毫无反应。
 */
const { active: previewItem, open: openImagePreview, close: closeImagePreview } = useImagePreview()

/**
 * 这次大图是不是本栏打开的。
 *
 * 同一个全局态也被 Ai-agent / 文档模块用，卸载时不能无条件 `close()` ——
 * 否则别的模块正开着的大图会被这里顺手关掉。只回收自己开的那张。
 */
let previewOwned = false

function previewAttached(item: PendingAttachment) {
  previewOwned = true
  openImagePreview(imageItemFromAttachment(item))
}

/** 对话历史里的截图：只有 dataURL、没有原始附件，走 `imageItemFromSrc` 解析 */
function previewTurnImage(src: string, index: number) {
  previewOwned = true
  openImagePreview(imageItemFromSrc(src, `${props.label || 'screenshot'}-${index + 1}`))
}

/* ------------------------------------------------------- 记录（读 / 写 / 清） */

/**
 * 正在「查看代码」的是哪一轮（空串 = 正常显示对话）。
 *
 * 点「查看代码」不是把一段 `<pre>` 插到气泡里，而是**整块切走对话区**：
 * 上一版就是在气泡里就地展开，结果那一行按钮被顶出可视区，按钮文案虽变成
 * 「收起代码」却根本点不到 —— 用户的原话是「点了查看代码就回不来了」。
 * 换成独立视图后，返回按钮常驻在左上角（sticky），滚多远都在。
 *
 * 必须**先于** restoreTurns 定义：restoreTurns 会把它清空，而 setup 阶段
 * 上面就调了一次 restoreTurns —— 声明在后面会踩 const 的暂时性死区。
 */
const viewTurnId = ref('')
/** 详情视图看哪一页：改动 diff / 改后的完整代码 */
const viewTab = ref<'diff' | 'code'>('diff')

/**
 * 正在「全屏查看」的是哪一轮的 diff（空串 = 没有全屏）。
 *
 * 状态放在这一层（而不是 LowCodeCodeDiff 内部）：全屏 diff 是 `position: fixed`
 * 盖住整屏的一层，Esc 必须「先退全屏、再退详情视图、最后才折叠放大浮层」。
 * 而父组件（LowCodeCodeEditor）的 Esc 监听是捕获相位的、挂在最外层，
 * 子组件自己挂的监听永远排在它后面 —— 只能由这里在 handleEscape 里逐层判定。
 */
const diffFullId = ref('')

/** 从存储里灌回来；`reset`（新会话 / 换模块）时必须先清内存里的旧轮次 */
function restoreTurns(key: string) {
  const stored = key ? loadAssistTurns(key) : []
  turns.value = stored.map((item: StoredAssistTurn) => ({
    id: nextId(item.role === 'user' ? 'u' : 'a'),
    role: item.role,
    text: item.text,
    code: item.code,
    before: item.before,
    applied: item.applied,
    failed: item.failed,
    surface: item.surface,
    label: item.label,
    imageCount: item.imageCount,
  }))
  viewTurnId.value = ''
  diffFullId.value = ''
  void scrollToEnd()
}

function persistTurns() {
  const key = props.storageKey
  if (!key) return
  const payload: StoredAssistTurn[] = turns.value.map((turn) => ({
    role: turn.role,
    text: turn.text,
    code: turn.code,
    before: turn.before,
    applied: turn.applied,
    failed: turn.failed,
    surface: turn.surface,
    label: turn.label,
    imageCount: turn.imageCount,
  }))
  saveAssistTurns(key, payload)
}

restoreTurns(props.storageKey)

/*
 * 换模块 / 换事件时重新读一遍：同一个 LowCodeCodeEditor 实例可能被复用
 * （v-if 换作用域时才重建），而「模块 A 的历史」绝不能出现在模块 B 上。
 */
watch(
  () => props.storageKey,
  (key) => restoreTurns(key),
)

/* 轮次有任何变化（新增 / 应用状态 / 失败）都落一次，覆盖式保存 */
watch(turns, () => persistTurns(), { deep: true })

/* --------------------------------------------------------------- 发送 */

/**
 * 发一轮。
 *
 * `readonly` 的编辑器不挂这个组件（见父模板），所以这里不用再判只读。
 * 失败不抛到控制台了事，而是落成一条 failed 的助手消息：
 * 用户至少能看到「模型没配置 / 网关 401」这句原文，而不是点了没反应。
 */
async function send() {
  const typed = draft.value.trim()
  if (pending.value) return
  /*
   * 截图还在解码（粘贴后几十毫秒）就按了发送：此时 attached 还是空的，
   * 真要发出去就只发了一段文字，用户贴的图静默丢掉。宁可这一次不响应 ——
   * 解码完按钮会自动变为可用，再点一下即可。
   */
  if (pasting.value) return
  /*
   * 允许「只贴图、不打字」：截图里可能就是目标效果或一段报错，再逼用户打字是多一道门槛。
   * 但请求体里必须有文字要求（主进程拦空 prompt），所以这里给一句默认要求。
   */
  const prompt = typed || (attached.value.length ? t('lowcode.aiImageOnlyPrompt') : '')
  if (!prompt) return
  const before = props.code
  /* 发出去的图先拍照，随后清空输入区；回看用的预览串留在这一轮上 */
  const shots = attached.value
  const images = shots
    .filter((item) => item.kind === 'image' && Boolean(item.data))
    .map((item) => ({ mimeType: item.mimeType, data: item.data, name: item.name }))
  draft.value = ''
  attached.value = []
  turns.value.push({
    id: nextId('u'),
    role: 'user',
    text: prompt,
    surface: props.surface,
    label: props.label,
    images: shots.map((item) => item.previewUrl ?? '').filter(Boolean),
    imageCount: images.length || undefined,
  })
  pending.value = true
  void scrollToEnd()

  try {
    const result = await bridge.lowcode.assistCode({
      prompt,
      code: before,
      surface: props.surface,
      label: props.label,
      history: history.value.slice(0, -1),
      images: images.length ? images : undefined,
    })
    if (!result.ok) {
      turns.value.push({
        id: nextId('a'),
        role: 'assistant',
        text: result.error || t('lowcode.aiFailed'),
        failed: true,
      })
      return
    }
    turns.value.push({
      id: nextId('a'),
      role: 'assistant',
      text: result.explanation?.trim() || (result.code ? t('lowcode.aiChanged') : t('lowcode.aiNoContent')),
      code: result.code || '',
      /* 「改之前」必须在发请求前抓下来 —— 此刻 props.code 可能已经被用户改过了 */
      before: result.code ? before : undefined,
      surface: props.surface,
      label: props.label,
    })
  } catch (error) {
    turns.value.push({
      id: nextId('a'),
      role: 'assistant',
      text: error instanceof Error ? error.message : String(error),
      failed: true,
    })
  } finally {
    pending.value = false
    void scrollToEnd()
  }
}

function applyTurn(turn: Turn) {
  if (!turn.code || turn.applied) return
  emit('apply', turn.code)
  turn.applied = true
}

/**
 * 打开某一轮的「查看代码」详情视图。
 *
 * 上一版是在气泡里就地展开代码，展开后「收起代码」被顶出可视区 —— 需求里的
 * 「点了查看代码回不来」就是这么来的。现在换成一整块独立视图（对话区整体切走），
 * 顶部一条 sticky 的返回栏，滚多远都能点回去。
 *
 * 默认落在「改动」页：用户点「查看代码」十次有九次是想确认「到底改了哪几行」，
 * 直接看整段新代码反而要自己找变化。
 */
function openTurnView(turn: Turn) {
  viewTurnId.value = turn.id
  /* 进详情视图前把气泡里的全屏收掉：两张全屏叠在一起会互相遮挡 */
  diffFullId.value = ''
  /* 历史里没有 before 快照（老记录）时没有 diff 可看，直接给代码 */
  viewTab.value = showDiff(turn) ? 'diff' : 'code'
}

/** 返回对话：详情视图的返回按钮与 Esc 都走这里 */
function closeTurnView() {
  viewTurnId.value = ''
  /* 详情视图退出时把全屏一起收掉：不然回去的路上会看见一块盖满整屏的 diff */
  diffFullId.value = ''
}

/**
 * 供父组件（LowCodeCodeEditor）的全局 Esc 处理调用。
 *
 * 不能在本组件里自己挂 window 捕获监听：父组件的 Esc 监听是在「放大」那一刻就挂上的，
 * 本组件后挂，同相同时机下父组件先执行 —— 结果就是按 Esc 整个放大浮层被还原，
 * 用户反而「回不去对话」。
 *
 * 所以把「这次 Esc 该不该被我吃掉」交给父组件在它自己的处理函数里问一句：
 * 返回 true = 详情视图已经退回对话，父组件不要再折叠浮层。
 */
function handleEscape(): boolean {
  /*
   * 大图弹层开着的时候先收它。
   *
   * 必须在这里收、而不是指望 ImagePreviewModal 自己的 Esc 监听：
   * 父组件这个监听挂在 window 的**捕获**阶段，比弹层的 document 冒泡监听早，
   * 而且它还会 stopPropagation —— 弹层那一份根本轮不到执行。
   * 不收的话这一下 Esc 会连同「放大编辑」整层一起折叠，用户正看大图突然被扔回面板。
   */
  if (previewItem.value) {
    closeImagePreview()
    return true
  }
  if (diffFullId.value) {
    diffFullId.value = ''
    return true
  }
  if (!viewTurnId.value) return false
  closeTurnView()
  return true
}

defineExpose({ handleEscape })

function toggleTurnViewTab(tab: 'diff' | 'code') {
  viewTab.value = tab
  /* 切页签时退出全屏：全屏里只有 diff，留在全屏会看到一块空白 */
  diffFullId.value = ''
}

/** 详情视图对应的那一轮（理论上一定有；被新会话清掉时兜底回对话） */
const viewTurn = computed<Turn | null>(
  () => turns.value.find((turn) => turn.id === viewTurnId.value) ?? null,
)

/**
 * 某一块 diff 的全屏开关：同一时间只允许一块全屏，所以记的是「哪一轮的 diff」。
 * 气泡里的 diff 和详情视图里的 diff 共用这一个状态（详情视图就是气泡那一轮的放大版）。
 */
function setDiffFullscreen(turnId: string, value: boolean) {
  diffFullId.value = value ? turnId : ''
}

/* 视图里的那一轮没了（新会话 / 换模块）→ 自动退回对话，别停在一片空视图上 */
watch(viewTurn, (turn) => {
  if (!turn) viewTurnId.value = ''
})

/** 该轮要不要画「本次改动」：没有代码快照（历史里没存）就不画，别硬说「没变化」 */
function showDiff(turn: Turn): boolean {
  return Boolean(turn.code) && typeof turn.before === 'string'
}

/** 历史里混了别的段落（模块初始化 + 事件）时标一下，否则用户会以为全是在改这段 */
function turnTag(turn: Turn): string {
  if (!turn.label) return ''
  if (!props.label || turn.label === props.label) return ''
  return turn.label
}

/**
 * Enter 发送、Shift+Enter 换行。
 *
 * 中文输入法上屏时 Enter 也会触发 keydown（composition 期间），
 * 不判 isComposing 就会「刚打完一个字就发出去」。
 */
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey) return
  if (event.isComposing) return
  event.preventDefault()
  void send()
}

/**
 * 新会话：清空对话（不动编辑器里的代码），并且把存储里的这条记录一起删掉。
 *
 * 与「收起代码」不同，这一步是**覆盖式**的：一个模块同一时间只留一条记录，
 * 点了新会话，旧内容就不该再回来。
 */
function reset() {
  turns.value = []
  viewTurnId.value = ''
  diffFullId.value = ''
  if (props.storageKey) clearAssistTurns(props.storageKey)
}

onBeforeUnmount(() => {
  /* 卸载前补一次落盘：最后那一轮可能是在切模块的同时才回来的 */
  persistTurns()
  /* 待发的截图可能还挂着 blob / dataURL 预览，一并回收 */
  revokeAttachmentPreviews(attached.value)
  attached.value = []
  /*
   * 收掉本栏打开的大图：面板一卸（折叠放大 / 切模块），弹层就是孤魂，
   * 只能靠 Esc 关，而那一刻 Esc 已经被父组件的导航逻辑接管了。
   * 只收自己开的，别动别的模块那种。
   */
  if (previewOwned && previewItem.value) closeImagePreview()
  previewOwned = false
})
</script>

<template>
  <aside class="lc-ai" :data-lc-ai-view="viewTurn ? '1' : undefined">
    <div class="lc-ai-head">
      <!--
        详情视图的返回栏：sticky 在顶部，滚到哪儿都点得到。
        这就是需求里的「点了查看代码回不来」的根治办法 —— 不再靠「再点一次同一个按钮」，
        而是给一个位置固定、语义明确的「返回对话」。
      -->
      <template v-if="viewTurn">
        <button
          type="button"
          class="lc-ai-back"
          :title="t('lowcode.aiBackTip')"
          @mousedown.prevent
          @click="closeTurnView"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M15 5l-7 7 7 7" />
          </svg>
          {{ t('lowcode.aiBack') }}
        </button>
        <span class="lc-ai-title is-view">{{ t('lowcode.aiViewTitle') }}</span>
      </template>
      <template v-else>
        <span class="lc-ai-title">{{ t('lowcode.aiTitle') }}</span>
        <button
          v-if="turns.length"
          type="button"
          class="lc-ai-reset"
          :title="t('lowcode.aiNewSessionTip')"
          @mousedown.prevent
          @click="reset"
        >
          {{ t('lowcode.aiNewSession') }}
        </button>
      </template>
    </div>

    <template v-if="viewTurn">
      <!-- 详情视图：改动 diff（默认）/ 改后的完整代码。切页签不动返回栏。 -->
      <div class="lc-ai-view-tabs">
        <button
          type="button"
          class="lc-ai-view-tab"
          :class="{ 'is-active': viewTab === 'diff' }"
          @mousedown.prevent
          @click="toggleTurnViewTab('diff')"
        >
          {{ t('lowcode.aiViewTabDiff') }}
        </button>
        <button
          type="button"
          class="lc-ai-view-tab"
          :class="{ 'is-active': viewTab === 'code' }"
          @mousedown.prevent
          @click="toggleTurnViewTab('code')"
        >
          {{ t('lowcode.aiViewTabCode') }}
          <span class="lc-ai-code-lines">{{ (viewTurn.code ?? '').split('\n').length }}</span>
        </button>
        <button
          type="button"
          class="lc-ai-apply is-view"
          :disabled="viewTurn.applied"
          :title="t('lowcode.aiApplyTip')"
          @mousedown.prevent
          @click="applyTurn(viewTurn)"
        >
          {{ viewTurn.applied ? t('lowcode.aiApplied') : t('lowcode.aiApply') }}
        </button>
      </div>

      <div class="lc-ai-view-body">
        <template v-if="viewTab === 'diff'">
          <p v-if="viewTurn.text" class="lc-ai-view-note">{{ viewTurn.text }}</p>
          <!--
            这里的 diff 用整块空间（不限高、跟着视图一起滚），hunk 分段 + 行号，
            与 agent 回复里的文件 diff 是同一套读法。
          -->
          <LowCodeCodeDiff
            v-if="showDiff(viewTurn)"
            :before="viewTurn.before ?? ''"
            :after="viewTurn.code ?? ''"
            :max-height="0"
            :fullscreen="diffFullId === viewTurn.id"
            @update:fullscreen="(value: boolean) => setDiffFullscreen(viewTurn!.id, value)"
          />
          <p v-else class="lc-ai-empty">{{ t('lowcode.aiDiffMissing') }}</p>
        </template>
        <pre v-else class="lc-ai-code is-full"><code>{{ viewTurn.code }}</code></pre>
      </div>
    </template>

    <template v-else>
      <p class="lc-ai-hint">{{ t('lowcode.aiHint') }}</p>

      <div ref="bodyRef" class="lc-ai-body">
        <p v-if="!turns.length && !pending" class="lc-ai-empty">{{ t('lowcode.aiEmpty') }}</p>

        <div
          v-for="turn in turns"
          :key="turn.id"
          class="lc-ai-turn"
          :class="[`is-${turn.role}`, { 'is-failed': turn.failed }]"
          :data-turn-id="turn.id"
        >
          <span v-if="turnTag(turn)" class="lc-ai-tag">{{ turnTag(turn) }}</span>
          <!--
            这一轮贴过的截图：只回看用（历史里只存了张数，重开时不会有图）。
            缩略图放在文字上面，与用户自己截图时的视角一致；点开走大图弹层
            （文字说明常是「改成这个样子」，看不清图就没法核对）。
          -->
          <div v-if="turn.images?.length" class="lc-ai-shots">
            <button
              v-for="(src, index) in turn.images"
              :key="index"
              type="button"
              class="lc-ai-shot-open"
              :title="t('lowcode.aiImageZoom')"
              @mousedown.prevent
              @click="previewTurnImage(src, index)"
            >
              <img :src="src" alt="" />
            </button>
          </div>
          <!-- 历史里只存了张数：重开之后回看不到图，至少说明「这一轮是带图问的」 -->
          <span v-else-if="turn.imageCount" class="lc-ai-tag">
            {{ t('lowcode.aiImageOnly') }} ×{{ turn.imageCount }}
          </span>
          <p class="lc-ai-text">{{ turn.text }}</p>

          <template v-if="turn.code">
            <!--
              本次改动：按行对比「发请求那一刻的代码」与模型给的结果。
              放在动作行上面（用户先看改了哪几行，再决定要不要应用）。
            -->
            <LowCodeCodeDiff
              v-if="showDiff(turn)"
              :before="turn.before ?? ''"
              :after="turn.code"
              :fullscreen="diffFullId === turn.id"
              @update:fullscreen="(value: boolean) => setDiffFullscreen(turn.id, value)"
            />

            <div class="lc-ai-code-head">
              <button
                type="button"
                class="lc-ai-code-toggle"
                :title="t('lowcode.aiShowCodeTip')"
                @mousedown.prevent
                @click="openTurnView(turn)"
              >
                {{ t('lowcode.aiShowCode') }}
                <span class="lc-ai-code-lines">{{ turn.code.split('\n').length }}</span>
              </button>
              <button
                type="button"
                class="lc-ai-apply"
                :disabled="turn.applied"
                :title="t('lowcode.aiApplyTip')"
                @mousedown.prevent
                @click="applyTurn(turn)"
              >
                {{ turn.applied ? t('lowcode.aiApplied') : t('lowcode.aiApply') }}
              </button>
            </div>
          </template>
        </div>

        <p v-if="pending" class="lc-ai-pending">
          <span class="lc-ai-spinner" aria-hidden="true" />
          {{ t('lowcode.aiPending') }}
        </p>
      </div>

      <div class="lc-ai-compose">
        <div v-if="!turns.length" class="lc-ai-suggest">
          <button
            v-for="item in SUGGESTIONS"
            :key="item.label"
            type="button"
            class="lc-ai-chip"
            @mousedown.prevent
            @click="useSuggestion(item.prompt)"
          >
            {{ item.label }}
          </button>
        </div>
        <div v-if="attached.length || pasting" class="lc-ai-shots">
          <figure v-for="image in attached" :key="image.id" class="lc-ai-shot">
            <!-- 点缩略图放大：贴的常是报错 / 设计稿，42px 的小图根本看不清 -->
            <button
              type="button"
              class="lc-ai-shot-open"
              :title="t('lowcode.aiImageZoom')"
              @mousedown.prevent
              @click="previewAttached(image)"
            >
              <img :src="image.previewUrl" :alt="image.name" />
            </button>
            <button
              type="button"
              class="lc-ai-shot-remove"
              :title="t('lowcode.aiImageRemove')"
              :disabled="pending"
              @mousedown.prevent
              @click="removeAttached(image.id)"
            >
              ×
            </button>
          </figure>
          <span v-if="pasting" class="lc-ai-spinner" aria-hidden="true" />
        </div>
        <textarea
          v-model="draft"
          class="lc-ai-input"
          rows="3"
          :placeholder="t('lowcode.aiPlaceholder')"
          :disabled="pending"
          spellcheck="false"
          @keydown="onKeydown"
          @paste="onPaste"
        />
        <div class="lc-ai-actions">
          <span class="lc-ai-shortcut">{{ t('lowcode.aiPasteTip') }}</span>
          <button
            type="button"
            class="lc-ai-send"
            :disabled="pending || pasting || (!draft.trim() && !attached.length)"
            @click="send"
          >
            {{ pending ? t('lowcode.aiSending') : t('lowcode.aiSend') }}
          </button>
        </div>
      </div>
    </template>

    <!--
      大图弹层：与 Ai-agent / 文档模块共用同一个 `useImagePreview` 全局态。
      挂在本组件里（而不是让调用方去挂）是为了让它**跟着本组件的生命周期走**：
      面板一卸（折叠放大 / 切模块）弹层就一起走，不会留下一块盖满屏幕的孤图。
      它自身 Teleport 到 body（z-index 5999，高于放大编辑浮层的 3001），
      所以放在这列 `overflow: hidden` 的窄容器里也不会被裁掉。
    -->
    <ImagePreviewModal />
  </aside>
</template>

<style scoped>
/*
 * 整列在最右侧：左边一条细线 + 比编辑区浅一档的底色，
 * 与「快捷编码」列形成三层（写作 / 查表 / 对话），一眼能分出各自用途。
 */
.lc-ai {
  display: flex;
  flex-direction: column;
  flex: 0 0 clamp(240px, 20vw, 330px);
  min-height: 0;
  border-left: 1px solid var(--border);
  background: var(--surface);
}

.lc-ai-head {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex: 0 0 auto;
  padding: 0.45rem 0.7rem 0.1rem;
  border-bottom: 1px solid var(--border);
}

.lc-ai-title {
  flex: 1;
  min-width: 0;
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text-heading);
}

.lc-ai-reset {
  padding: 0;
  border: none;
  background: transparent;
  box-shadow: none;
  font-size: var(--text-xs);
  color: var(--text-faint);
  cursor: pointer;
}

/* ---------- 详情视图（「查看代码」） ---------- */

/*
 * 返回按钮做成明确的一枚胶囊：上一版是「同一个按钮换个文案」，用户找不到出口；
 * 这里改成带箭头的动作，且左侧留出一点内缩，和标题形成层次。
 */
.lc-ai-back {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
  padding: 1px 7px 1px 4px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  box-shadow: none;
  font-size: 10.5px;
  color: var(--text-muted);
  cursor: pointer;
}

.lc-ai-back svg {
  width: 11px;
  height: 11px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.lc-ai-back:hover {
  border-color: var(--primary-ring);
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.lc-ai-title.is-view {
  text-align: right;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 600;
}

/* 页签行：改动 / 代码 + 右侧「应用到编辑器」；不随内容滚动（sticky 在返回栏下） */
.lc-ai-view-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  padding: 0.35rem 0.55rem 0.3rem;
  border-bottom: 1px solid var(--border);
}

.lc-ai-view-tab {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 7px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  box-shadow: none;
  font-size: 10.5px;
  color: var(--text-muted);
  cursor: pointer;
}

.lc-ai-view-tab:hover {
  background: var(--surface-raised);
  transform: none;
}

.lc-ai-view-tab.is-active {
  border-color: var(--primary-ring);
  background: var(--primary-light);
  color: var(--primary-hover);
  font-weight: 650;
}

.lc-ai-apply.is-view {
  margin-left: auto;
}

/*
 * 详情视图整块滚动：内容长了滚的是这一层，
 * 返回栏与页签行都不动 —— 这正是「回不去」的根因所在。
 */
.lc-ai-view-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0.4rem 0.55rem 0.6rem;
}

.lc-ai-view-note {
  margin: 0 0 4px;
  font-size: 10.5px;
  line-height: 1.55;
  color: var(--text-muted);
  white-space: pre-wrap;
  word-break: break-word;
}

.lc-ai-reset:hover {
  background: transparent;
  box-shadow: none;
  color: var(--primary-hover);
  transform: none;
}

.lc-ai-hint {
  flex: 0 0 auto;
  margin: 0.35rem 0.7rem 0.2rem;
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--text-faint);
}

/* 对话区独立滚动：输入框永远在底部，不会被历史消息顶出去 */
.lc-ai-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0.3rem 0.55rem 0.6rem;
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.lc-ai-empty {
  margin: 0.6rem 0.15rem;
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--text-faint);
}

.lc-ai-turn {
  padding: 5px 7px;
  border-radius: 8px;
  font-size: var(--text-xs);
  line-height: 1.55;
}

/* 用户的提问贴在右侧：与助手的回答形成对话感，不必靠头像区分 */
.lc-ai-turn.is-user {
  align-self: flex-end;
  max-width: 92%;
  background: var(--primary-light);
  color: var(--text-heading);
}

.lc-ai-turn.is-assistant {
  background: var(--surface-raised);
  border: 1px solid var(--border);
  color: var(--text);
}

.lc-ai-turn.is-failed {
  background: var(--danger-light);
  border-color: transparent;
  color: var(--danger);
}

/* 「这一轮改的是哪一段」：只在历史里混了别的段落时出现 */
.lc-ai-tag {
  display: inline-block;
  margin-bottom: 3px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--bg-base);
  font-size: 9px;
  color: var(--text-faint);
}

.lc-ai-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

.lc-ai-code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  margin-top: 5px;
}

.lc-ai-code-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: none;
  background: transparent;
  box-shadow: none;
  font-size: 10.5px;
  color: var(--text-muted);
  cursor: pointer;
}

.lc-ai-code-toggle:hover {
  background: transparent;
  box-shadow: none;
  color: var(--primary-hover);
  transform: none;
}

.lc-ai-code-lines {
  padding: 0 4px;
  border-radius: 999px;
  background: var(--bg-base);
  font-size: 9.5px;
  color: var(--text-faint);
}

.lc-ai-apply {
  padding: 1px 7px;
  border: 1px solid var(--primary-ring);
  border-radius: 6px;
  background: var(--surface);
  box-shadow: none;
  font-size: 10.5px;
  font-weight: 650;
  color: var(--primary-hover);
  cursor: pointer;
}

.lc-ai-apply:hover:not(:disabled) {
  background: var(--primary-light);
  transform: none;
}

.lc-ai-apply:disabled {
  border-color: var(--border);
  color: var(--text-faint);
  cursor: default;
}

/*
 * 代码预览（详情视图里那一页）：跟着 `.lc-ai-view-body` 一起滚，不再自己限高 ——
 * 整页都是代码时，双滚动条只会让「滚到底看结尾」变成两段操作。
 */
.lc-ai-code {
  margin: 0;
  padding: 6px 7px;
  border-radius: 6px;
  background: var(--bg-base);
}

.lc-ai-code.is-full {
  white-space: pre;
  overflow-x: auto;
}

.lc-ai-code code {
  font-family: var(--font-mono, monospace);
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--text-secondary);
  white-space: pre;
}

.lc-ai-pending {
  display: flex;
  align-items: center;
  gap: 5px;
  margin: 0.2rem 0.15rem;
  font-size: 10.5px;
  color: var(--text-faint);
}

.lc-ai-spinner {
  width: 9px;
  height: 9px;
  border: 1.5px solid var(--border-strong, var(--border));
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: lc-ai-spin 0.7s linear infinite;
}

@keyframes lc-ai-spin {
  to {
    transform: rotate(360deg);
  }
}

/* ---------- 输入区 ---------- */

.lc-ai-compose {
  flex: 0 0 auto;
  padding: 0.45rem 0.55rem 0.6rem;
  border-top: 1px solid var(--border);
  background: var(--surface-raised);
}

.lc-ai-suggest {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 5px;
}

/* 待发 / 已发截图的缩略图行：小方块横排，多了会换行 */
.lc-ai-shots {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-bottom: 4px;
}

.lc-ai-shots img {
  display: block;
  width: 42px;
  height: 42px;
  border: 1px solid var(--border);
  border-radius: 5px;
  object-fit: cover;
  background: var(--bg-base);
}

.lc-ai-shot {
  position: relative;
  margin: 0;
}

/*
 * 缩略图 = 一个按钮（点开大图）。整块按钮收干净：项目里的全局 button 样式
 * 自带边框 / 背景 / hover 位移，不收掉会在 42px 的小方块外面再套一层壳。
 * cursor: zoom-in 是这里唯一的交互提示（42px 的图没有空间放放大镜图标）。
 */
.lc-ai-shot-open {
  display: block;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  box-shadow: none;
  font-size: 0;
  line-height: 0;
  cursor: zoom-in;
}

.lc-ai-shot-open:hover,
.lc-ai-shot-open:focus-visible {
  transform: none;
  border: 0;
  background: transparent;
  box-shadow: none;
}

/* 全局 button:active 是 scale(0.97) + inset 阴影，套在 42px 图上会抖一下并露边 */
.lc-ai-shot-open:active:not(:disabled) {
  transform: none;
  box-shadow: none;
}

.lc-ai-shot-open:hover img,
.lc-ai-shot-open:focus-visible img {
  border-color: var(--accent);
  opacity: 0.92;
}

.lc-ai-shot-remove {
  position: absolute;
  top: -4px;
  right: -4px;
  width: 14px;
  height: 14px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--surface);
  box-shadow: none;
  font-size: 10px;
  line-height: 1;
  color: var(--text-muted);
  cursor: pointer;
}

.lc-ai-shot-remove:hover:not(:disabled) {
  border-color: var(--danger, #ef4444);
  color: var(--danger, #ef4444);
  transform: none;
}

.lc-ai-chip {
  padding: 2px 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  box-shadow: none;
  font-size: 10.5px;
  color: var(--text-muted);
  cursor: pointer;
}

.lc-ai-chip:hover {
  border-color: var(--primary-ring);
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.lc-ai-input {
  display: block;
  width: 100%;
  padding: 5px 7px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font-size: var(--text-xs);
  line-height: 1.55;
  outline: none;
  resize: vertical;
  min-height: 52px;
  max-height: 140px;
}

.lc-ai-input:focus {
  border-color: var(--primary);
}

.lc-ai-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  margin-top: 4px;
}

.lc-ai-shortcut {
  font-size: 9.5px;
  color: var(--text-faint);
}

.lc-ai-send {
  padding: 2px 10px;
  border: 1px solid var(--primary);
  border-radius: 7px;
  background: var(--primary);
  box-shadow: none;
  font-size: 10.5px;
  font-weight: 650;
  color: #fff;
  cursor: pointer;
}

.lc-ai-send:hover:not(:disabled) {
  background: var(--primary-hover);
  border-color: var(--primary-hover);
  transform: none;
}

.lc-ai-send:disabled {
  border-color: var(--border);
  background: var(--surface);
  color: var(--text-faint);
  cursor: default;
}
</style>

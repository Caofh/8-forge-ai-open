<script setup lang="ts">
/**
 * 「AI 低代码」模块容器（顶部导航里的第三个大模块）。
 *
 * 三栏结构，与设计稿一致：
 *   左：模块库（可拖拽的原子模块 + AI 生成入口）
 *   中：画布（拖入组装页面）
 *   右：属性面板（选中模块的属性 / 数据源 / 页面 / JSON）
 *
 * 状态全部收在本组件里：
 *  - `page`：当前页面（唯一真源，改动即整体落盘）
 *  - `protocols`：模块库（内置 + AI 生成）
 *  - `selectedBlockId`：画布选中项
 * 数据源的解析与属性绑定求值交给 `useLowCodePage` —— 那里只读 `page`，
 * 不修改它，所以落盘时机完全由本组件控制（防抖，见 `scheduleSave`）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import { useToast } from '@/composables/useToast'
import { useLowCodePage } from '@/composables/lowcode/useLowCodePage'
import { useExternalScripts } from '@/composables/lowcode/useExternalScripts'
import { useExternalStyles } from '@/composables/lowcode/useExternalStyles'
import type {
  LowCodeBaseInitAction,
  LowCodeBlockEvent,
  LowCodeBlockInstance,
  LowCodeCategory,
  LowCodeComponentExportTarget,
  LowCodeDataMode,
  LowCodeDataSource,
  LowCodeEventTrigger,
  LowCodeExportType,
  LowCodeExternalScript,
  LowCodeExternalStyle,
  LowCodeGenerateImage,
  LowCodePage,
  LowCodePageMeta,
  LowCodeProtocol,
} from '@shared/lowcode/types'
import {
  activeExternalScripts,
  activeExternalStyles,
  createBlockEvent,
  createBlockInstance,
  createEmptyPage,
  DEFAULT_BLOCK_STYLE,
  bindingSourceId,
} from '@shared/lowcode/utils'
import { defaultEventCode } from '@shared/lowcode/elements'
import { callKeyOf, pageCallsOf } from '@shared/lowcode/request'
import { isModuleVarBinding } from '@shared/lowcode/vars'
import { BUILTIN_PROTOCOLS } from '@shared/lowcode/builtin-protocols'
import { isBaseDataValue, parseLooseJson } from '@shared/lowcode/loose-json'
import LowCodeLibraryPane from './LowCodeLibraryPane.vue'
import LowCodeCanvas from './LowCodeCanvas.vue'
import LowCodeInspector from './LowCodeInspector.vue'
import LowCodeGenerateModal from './LowCodeGenerateModal.vue'
import LowCodeProtocolSourceModal from './LowCodeProtocolSourceModal.vue'
import LowCodeExportModal from './LowCodeExportModal.vue'
import LowCodeExportTypeModal from './LowCodeExportTypeModal.vue'
import LowCodeComponentExportModal from './LowCodeComponentExportModal.vue'
import { buildPreviewHtml } from './preview-renderer'
import { purgeBlockAssist, purgePageAssist, purgeProtocolAssist } from '@/utils/lowcode-assist-store'

const { t } = useI18n({ useScope: 'global' })
const { show: showToast } = useToast()

/* ------------------------------------------------------------------ 状态 */

const page = ref<LowCodePage | null>(null)
const pages = ref<LowCodePageMeta[]>([])
const protocols = ref<LowCodeProtocol[]>([])
const models = ref<Array<{ id: string; name: string; modelId: string; active: boolean }>>([])

const selectedBlockId = ref<string | null>(null)
const inspectorTab = ref<'block' | 'data' | 'page' | 'json'>('block')

/**
 * 打开/新建一个页面时，右栏默认落在哪个页签。
 *
 * - 有模块 → 「模块属性」：用户接下来多半是选一个模块改属性；
 * - 空页面 → 「页面设置 / 页面」：新页面的第一件事是看页面本身
 *   （名称、样式、初始化注入），而不是数据源。
 *
 * 以前空页面落的是「页面设置 / 数据源」，一进来就顶着一张空的
 * 「还没有数据源，先加一个吧」，看起来像「页面设置打开错了」；
 * 而且和 `LowCodeInspector` 的 `openPageScope`（点「页面设置」一律回第一个
 * 子页签「页面」）不一致。这里统一走同一个口径。
 */
function defaultInspectorTab(target: LowCodePage | null): 'block' | 'page' {
  return target?.blocks.length ? 'block' : 'page'
}

/**
 * 「在画布上点选元素」模式。
 *
 * 放在 Panel 而不是 Inspector：画布要据此切换成 crosshair、停掉模块选中，
 * 两个组件都读同一份状态才不会出现「面板说在点选、画布已经退出」。
 */
const pickingElement = ref(false)

const loading = ref(true)
const saving = ref(false)
const generating = ref(false)
const generateModalOpen = ref(false)
const generateModalRef = ref<InstanceType<typeof LowCodeGenerateModal> | null>(null)
/**
 * 「编辑模块源代码」弹窗的目标协议。
 *
 * 存的是**协议快照**而不是 `selectedProtocol`：弹窗打开期间用户可能切换选中模块
 * （画布还在背后，点得到），用响应式引用会让编辑器里的内容跟着换模块跳动。
 * 快照 = 打开那一刻的那个模块。
 */
const sourceModalProtocol = ref<LowCodeProtocol | null>(null)
/**
 * 属性面板的引用。
 *
 * 只为了把「试跑」的进度与结果回填到面板上（`setTestState`）：
 * 试跑结果刻意不进 `resolved` 表（那是模块正在用的数据），
 * 所以状态只能由发起方直接交给面板。
 */
const inspectorRef = ref<InstanceType<typeof LowCodeInspector> | null>(null)

const pageJson = ref('')
const pageJsonError = ref('')
/**
 * JSON 编辑器里是否有用户尚未应用的改动。
 *
 * 有它才能同时满足两件互相拉扯的事：
 *  - 用户手改了 JSON 还没点「应用」→ 不能被别处的刷新悄悄覆盖；
 *  - 用户改了模块属性 / 事件，再切到 JSON → 必须看到**当前**页面，
 *    而不是打开页面那一刻的快照（之前就是快照，改完事件在这里看不到）。
 */
const pageJsonDirty = ref(false)
const baseDataJson = ref('')
const baseDataError = ref('')

const libraryWidth = ref(300)
const inspectorWidth = ref(300)
const SIDEBAR_MIN = 168
const SIDEBAR_MAX = 360
const INSPECTOR_MIN = 240
const INSPECTOR_MAX = 420
const WIDTH_KEY_LIBRARY = '8-forge-ai-lowcode-library-width'
const WIDTH_KEY_INSPECTOR = '8-forge-ai-lowcode-inspector-width'

/* --------------------------------------------------- 数据源 / 属性求值 */

const lowCodeRuntime = useLowCodePage(page, {
  /**
   * 初始化代码里 `ctx.toast()` 的落地实现。
   * 编辑器里走应用自己的 toast，与模块事件里的 ctx.toast 表现一致
   * （产物里那份是页面内的 toast，见 dynamic-runtime.ts）。
   */
  notify: (message, level) => showToast(message, level === 'error' ? 'error' : 'info'),
})

/**
 * 页面级 script 外链：真的往 `<head>` 里插 script。
 *
 * 必须在 Panel 这一层挂（而不是 Inspector）：加载是**页面运行时**的事，
 * 与「面板有没有打开、切到哪个页签」无关 —— 用户配完之后切去改模块属性，
 * 画布上的 `$('.x')` 仍然要能跑。
 */
const externalScripts = useExternalScripts(page)

/**
 * 页面级 CSS 外链：在编辑器里也真的生效（限定在画布内）。
 *
 * 与 script 那份平级、同样挂在 Panel：样式是否生效与「面板当前显示什么」无关。
 * 根选择器用画布容器 `.lc-canvas` —— 前缀化之后样式只作用于画布内部，
 * 不会给整个编辑器界面换皮（详见 `useExternalStyles` 的注释）。
 */
const externalStyles = useExternalStyles(page, '.lc-canvas')

/**
 * 会被真正加载的外链条数。
 *
 * 导出弹窗要据此决定提示语：写了外链的产物不再是「完全自包含」——
 * 断网 / 换机器打开时会缺库。不说清楚的话，用户会以为导出失败了。
 */
const activeScriptCount = computed(() => activeExternalScripts(page.value).length)

/**
 * 会被真正插入的样式表条数。
 *
 * 与脚本那个分开算、也分开提示：两者的后果不同 —— 脚本挂了功能就没了，
 * 样式挂了只是难看。弹窗里合成一句话会说不清到底是哪一种。
 */
const activeStyleCount = computed(() => activeExternalStyles(page.value).length)

const selectedBlock = computed<LowCodeBlockInstance | null>(() => {
  if (!page.value || !selectedBlockId.value) return null
  return page.value.blocks.find((block) => block.id === selectedBlockId.value) ?? null
})

const selectedProtocol = computed<LowCodeProtocol | null>(() => {
  const block = selectedBlock.value
  if (!block) return null
  return protocols.value.find((item) => item.id === block.protocolId) ?? null
})

const usedProtocolIds = computed(() =>
  (page.value?.blocks ?? []).map((block) => block.protocolId),
)

/** 画布渲染时按 block 求值属性（绑定已解） */
function resolvedFor(block: LowCodeBlockInstance): Record<string, unknown> {
  return lowCodeRuntime.resolvedProps(block)
}

/**
 * 模块绑定的数据源失败时，把原因带到画布上。
 *
 * 只看 `ok === false`：路径没命中 / 真的空数组都属于「成功但没内容」，
 * 那些由模块自己的「暂无数据」表达，不该在这里再压一条红色错误条。
 *
 * 取的是**主绑定实际生效的那个数据源**（`bindingSourceId`，会区分「页面基座」
 * 与「没绑」），而不是模块级的 `dataSourceId` —— 后者只是历史兜底，
 * 换数据源现在改的是属性上的绑定，用旧字段会漏报或错挂到别的接口上。
 */
function sourceErrorFor(block: LowCodeBlockInstance): string | undefined {
  const protocol = protocols.value.find((item) => item.id === block.protocolId)
  const bindingKey = protocol?.data?.binding
  const entry = bindingKey ? block.props[bindingKey] : undefined
  const sourceId = bindingSourceId(entry, block.dataSourceId)
  if (!sourceId) return undefined
  // 带上绑定自己的参数算出调用键 —— 同一个接口配了两套参数时，
  // 这里必须看「这个模块那次调用」的结果，而不是第一套参数的结果
  const request = entry?.kind === 'binding' ? entry.request : undefined
  const result = lowCodeRuntime.sourceState(callKeyOf(sourceId, request, block.id))
  if (!result || result.ok) return undefined
  return result.error || t('lowcode.sourceFailed')
}

/**
 * 数据源「成功但有附注」时的画布提示。
 *
 * 目前只有一种来源：基座取值路径没命中（`useLowCodePage` 里用 `pathMissNotice` 填的）。
 * 与上面 `sourceErrorFor` 互斥（模板里用 v-else-if），因为一条数据源要么失败、
 * 要么成功，不该同时出现两条提示。
 *
 * 注意这里遍历**所有属性上的绑定**，不只是协议声明的那个「主绑定」：
 * 标题、文本这类模块的 `data.binding` 是空的，数据可能绑在任意一个可绑定属性上
 * （截图场景就是 `text` 上的绑定）。只看主绑定会漏掉它们，画布依旧一片空白。
 */
function sourceNoticeFor(block: LowCodeBlockInstance): string | undefined {
  const keys = new Set<string>()
  const protocol = protocols.value.find((item) => item.id === block.protocolId)
  // 主绑定优先（列表 / 表格这类）
  const bindingKey = protocol?.data?.binding
  const primaryEntry = bindingKey ? block.props[bindingKey] : undefined
  const primaryId = bindingSourceId(primaryEntry, block.dataSourceId)
  if (primaryId) {
    keys.add(callKeyOf(primaryId, primaryEntry?.kind === 'binding' ? primaryEntry.request : undefined, block.id))
  }
  // 再补上所有属性上的显式绑定
  for (const entry of Object.values(block.props ?? {})) {
    if (entry.kind !== 'binding') continue
    const id = bindingSourceId(entry, block.dataSourceId)
    if (id) keys.add(callKeyOf(id, entry.request, block.id))
  }
  for (const key of keys) {
    const result = lowCodeRuntime.sourceState(key)
    if (result?.ok && result.notice) return result.notice
  }
  return undefined
}

/**
 * 画布上点了某个模块。
 *
 * 不能只写 `selectedBlockId = id`：如果用户停在「页面设置 / 数据源」页签，
 * 又点了**已经选中**的那个模块，id 没变化 → watch 不触发 → 右栏纹丝不动，
 * 看起来像「点模块没反应」。这里显式切一次作用域，覆盖这种情况。
 */
function onSelectBlock(id: string | null) {
  selectedBlockId.value = id
  if (id) inspectorTab.value = 'block'
}

/* ----------------------------------------------------------------- 落盘 */

let saveTimer: ReturnType<typeof setTimeout> | null = null

/** 页面对象转普通 JSON（见 persist 里的说明） */
function toPlainPage(current: LowCodePage): LowCodePage {
  return JSON.parse(JSON.stringify(current)) as LowCodePage
}

/**
 * 防抖保存。
 *
 * 属性面板里拖滑块、连打文字都会高频触发，逐次落盘会写几百次文件；
 * 300ms 的窗口足够合并这些连续改动，也短到用户切走前一定写完。
 */
function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    void persist()
  }, 300)
}

async function persist() {
  const current = page.value
  if (!current || !isIpcAvailable()) return
  saving.value = true
  try {
    // 传纯 JSON 而不是 Vue 的 reactive proxy：IPC 走 structured clone，
    // proxy 在不同 Electron 版本上的可克隆性不一致，转 plain 之后稳定。
    const saved = await bridge.lowcode.savePage(toPlainPage(current))
    // 只同步时间戳这类服务端字段，不动用户正在编辑的内容，
    // 否则输入框光标会跳。
    current.updatedAt = saved.updatedAt
    const meta = pages.value.find((item) => item.id === saved.id)
    if (meta) {
      meta.name = saved.name
      meta.blockCount = saved.blocks.length
      meta.updatedAt = saved.updatedAt
    }
    syncJsonEditor()
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    saving.value = false
  }
}

/* ------------------------------------------------------------- 页面加载 */

async function loadProtocols() {
  if (!isIpcAvailable()) {
    // 浏览器里直接看 vite 预览（没有 Electron IPC）时，也把内置模块摆出来，
    // 页面仅存在内存里 —— 方便改样式时不启动整个应用。
    protocols.value = [...BUILTIN_PROTOCOLS]
    return
  }
  try {
    protocols.value = await bridge.lowcode.listProtocols()
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  }
}

async function loadPages(preferredId?: string) {
  if (!isIpcAvailable()) {
    page.value = createEmptyPage(t('lowcode.defaultPageName'))
    inspectorTab.value = defaultInspectorTab(page.value)
    syncJsonEditor(true)
    return
  }
  try {
    pages.value = await bridge.lowcode.listPages()
    const target =
      (preferredId && pages.value.find((item) => item.id === preferredId)?.id) ||
      pages.value[0]?.id ||
      ''
    if (target) await openPage(target)
    else await createPage(t('lowcode.defaultPageName'))
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  }
}

async function openPage(id: string) {
  const loaded = await bridge.lowcode.getPage(id)
  if (!loaded) return
  page.value = loaded
  selectedBlockId.value = null
  inspectorTab.value = defaultInspectorTab(loaded)
  syncJsonEditor(true)
}

async function createPage(name: string) {
  try {
    const created = await bridge.lowcode.createPage(name)
    pages.value = [
      { id: created.id, name: created.name, description: created.description, blockCount: 0, updatedAt: created.updatedAt },
      ...pages.value,
    ]
    page.value = created
    selectedBlockId.value = null
    inspectorTab.value = defaultInspectorTab(created)
    syncJsonEditor(true)
    void lowCodeRuntime.resolveAll()
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  }
}

async function deletePage(id: string) {
  if (!isIpcAvailable()) return
  try {
    await bridge.lowcode.deletePage(id)
    /*
     * 页面连同它下面的模块都没了 → 这一页的 AI 对话记录（页面初始化一条 +
     * 每个模块一条）全部清掉。留着就是永远读不到的垃圾，而且下次新建页面
     * 若复用了同一个 id，旧对话会「诈尸」出现在新页面上。
     */
    purgePageAssist(id)
    pages.value = pages.value.filter((item) => item.id !== id)
    if (page.value?.id === id) {
      if (pages.value.length) await openPage(pages.value[0].id)
      else await createPage(t('lowcode.defaultPageName'))
    }
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  }
}

/* ------------------------------------------------------------- 画布操作 */

function insertBlock(protocolId: string, index: number | null) {
  const current = page.value
  if (!current) return
  const protocol = protocols.value.find((item) => item.id === protocolId)
  if (!protocol) {
    showToast(t('lowcode.protocolMissing'), 'error')
    return
  }
  const block = createBlockInstance(protocol)
  const next = [...current.blocks]
  const at = index == null ? next.length : Math.max(0, Math.min(index, next.length))
  next.splice(at, 0, block)
  current.blocks = next
  selectedBlockId.value = block.id
  inspectorTab.value = 'block'
  scheduleSave()
}

function moveBlock(blockId: string, direction: -1 | 1) {
  const current = page.value
  if (!current) return
  const index = current.blocks.findIndex((block) => block.id === blockId)
  const target = index + direction
  if (index < 0 || target < 0 || target >= current.blocks.length) return
  const next = [...current.blocks]
  const [item] = next.splice(index, 1)
  next.splice(target, 0, item)
  current.blocks = next
  scheduleSave()
}

function removeBlock(blockId: string) {
  const current = page.value
  if (!current) return
  current.blocks = current.blocks.filter((block) => block.id !== blockId)
  if (selectedBlockId.value === blockId) selectedBlockId.value = null
  /*
   * 模块被删除 → 它的 AI 对话记录一起走（初始化代码与事件共用一条）。
   * 需求里的「删除模块同时删掉该模块相关的所有记录」就是这一行；
   * 不删的话，同一个 id 若在别处复用，旧对话会直接接到新模块上。
   */
  purgeBlockAssist(current.id, blockId)
  scheduleSave()
}

function toggleBlockVisible(blockId: string) {
  const block = page.value?.blocks.find((item) => item.id === blockId)
  if (!block) return
  block.visible = !block.visible
  scheduleSave()
}

/**
 * 一键生成示例页。
 *
 * 空画布对第一次用这个模块的人门槛很高：不知道该先建数据源还是先拖模块。
 * 这里按真实页面的样子摆一套 —— 一个页面标题、一张指标卡、一条列表、
 * 一个进度条，并且**自带一条初始化动作**（常量注入），
 * 用户打开就知道「初始化注入 → 模块绑定」这条链路怎么走。
 *
 * 刻意不挂外部接口：示例页要在断网、无 IPC 的浏览器预览里都能正常显示，
 * 否则用户第一眼看到的就是一行行报错，反而不知道是哪儿配错了。
 * 需要演示接口时用户自己加一条 http 数据源即可。
 */
function insertSamplePage() {
  const current = page.value
  if (!current) return
  const protocolIds = ['builtin.heading', 'builtin.metric', 'builtin.list', 'builtin.progress']
  const blocks = protocolIds
    .map((id) => protocols.value.find((item) => item.id === id))
    .filter((protocol): protocol is LowCodeProtocol => Boolean(protocol))
    .map((protocol) => createBlockInstance(protocol))

  const actionId = `init-${Date.now().toString(36)}a`

  current.initActions = [
    ...(current.initActions ?? []),
    {
      id: actionId,
      key: 'apps',
      // 常量注入：页面打开即写入基座，不依赖任何接口
      value: [
        { title: '内容管理系统', desc: '页面初始化注入的第一条主数据', tag: 'GM' },
        { title: '数据分析台', desc: '模块通过绑定读取基座里的这段数组', tag: 'GM' },
        { title: '消息中心', desc: '换掉这段常量就能接真实接口', tag: 'DEV' },
      ],
    },
  ]
  current.baseData = {
    ...(current.baseData ?? {}),
    greeting: '这是一份由页面初始化注入的基座数据',
  }
  current.blocks = blocks

  // 示例文案：覆盖掉协议默认值，打开就像一张真页面，而不是一堆「页面标题」
  const headingBlock = blocks.find((block) => block.protocolId === 'builtin.heading')
  if (headingBlock) {
    headingBlock.props = {
      ...headingBlock.props,
      text: { kind: 'literal', value: '应用清单' },
      sub: { kind: 'literal', value: '示例页：初始化注入 → 模块绑定' },
    }
  }

  // 列表模块默认绑定到初始化注入的 apps（path 留空 = 整份结果）
  const listBlock = blocks.find((block) => block.protocolId === 'builtin.list')
  if (listBlock) {
    listBlock.props = {
      ...listBlock.props,
      title: { kind: 'literal', value: '来自初始化注入的数据' },
      items: { kind: 'binding', sourceId: '', path: 'apps' },
    }
  }

  selectedBlockId.value = null
  inspectorTab.value = 'page'
  syncJsonEditor(true)
  scheduleSave()
  void lowCodeRuntime.resolveAll()
  showToast(t('lowcode.sampleCreated'))
}

/* ----------------------------------------------------------- 属性修改 */

function updateBlockProp(key: string, value: unknown) {
  const block = selectedBlock.value
  if (!block) return
  const entry = value as LowCodeBlockInstance['props'][string]
  block.props = { ...block.props, [key]: entry }
  /**
   * 主数据源与属性绑定是同一份状态。
   *
   * 模块级「数据源」下拉改的就是协议声明的那个绑定属性（列表 = `items`），
   * 所以这里顺手同步一次历史字段 `dataSourceId`：老页面 / AI 生成的页面里
   * 可能还留着它，`bindingSourceId` 读取时仍会兜底，同步一下保证两边自洽。
   */
  const bindingKey = selectedProtocol.value?.data?.binding
  if (bindingKey && key === bindingKey) {
    /**
     * 「读本模块变量」不是数据源，不能落到历史字段上：那个字段是所有没写
     * `sourceId` 的绑定的兜底，写进哨兵值会让它们一起去查一个不存在的数据源。
     */
    block.dataSourceId =
      entry.kind === 'binding' && !isModuleVarBinding(entry)
        ? entry.sourceId || undefined
        : undefined
  }
  scheduleSave()
}

function updateBlockStyle(patch: Record<string, unknown>) {
  const block = selectedBlock.value
  if (!block) return
  block.style = { ...DEFAULT_BLOCK_STYLE, ...block.style, ...patch }
  scheduleSave()
}

function updateBlockTitle(value: string) {
  const block = selectedBlock.value
  if (!block) return
  block.title = value
  scheduleSave()
}

/**
 * 修改某个行内角色的映射字段。
 *
 * 传空字符串表示「恢复自动推断」—— 此时直接把该角色删掉而不是存成 `''`，
 * 让落盘的 JSON 保持干净（`fieldMap` 里只留真正配过的项）。
 */
function updateBlockFieldMap(role: string, field: string) {
  const block = selectedBlock.value
  if (!block) return
  const next = { ...(block.fieldMap ?? {}) }
  if (field) next[role] = field
  else delete next[role]
  block.fieldMap = Object.keys(next).length ? next : undefined
  scheduleSave()
}

/** 「自动匹配」一次性写入多个角色（与单条修改合并，不覆盖已有配置） */
function applyBlockFieldMap(map: Record<string, string>) {
  const block = selectedBlock.value
  if (!block) return
  block.fieldMap = { ...(block.fieldMap ?? {}), ...map }
  scheduleSave()
}

/* --------------------------------------------------- 数据模式 / 事件操作 */

/**
 * 切换模块的数据模式。
 *
 * 切到 `dynamic` 只是打一个标记，不改已解析的数据：画布仍然显示当前快照，
 * 否则用户切一下开关画面立刻变空，会以为「切换把数据搞丢了」。
 */
function setBlockDataMode(mode: LowCodeDataMode) {
  const block = selectedBlock.value
  if (!block) return
  if (block.dataMode === mode) return
  block.dataMode = mode
  scheduleSave()
}

function addBlockEvent(draft: { target: string; trigger: LowCodeEventTrigger; code: string }) {
  const block = selectedBlock.value
  if (!block) return
  const event = createBlockEvent(draft.target, draft.trigger, draft.code)
  block.events = [...(block.events ?? []), event]
  scheduleSave()
}

function updateBlockEvent(id: string, patch: Partial<LowCodeBlockEvent>) {
  const block = selectedBlock.value
  if (!block) return
  block.events = (block.events ?? []).map((event) =>
    event.id === id ? { ...event, ...patch } : event,
  )
  scheduleSave()
}

function removeBlockEvent(id: string) {
  const block = selectedBlock.value
  if (!block) return
  const next = (block.events ?? []).filter((event) => event.id !== id)
  block.events = next.length ? next : undefined
  scheduleSave()
}

/**
 * 画布点选元素 → 落成一条新事件（或改已有事件的 target）。
 *
 * 行为选择：**总是新增一条**，而不是改最后一条。
 * 因为用户点选时往往是想「再挂一个」，静默改掉已有事件的 target 会让人莫名其妙
 * ——它没有 undo，改错了也发现不了。
 */
function onPickElement(blockId: string, elementKey: string) {
  const target = page.value?.blocks.find((block) => block.id === blockId)
  if (!target) return
  selectedBlockId.value = blockId
  pickingElement.value = false
  const event = createBlockEvent(elementKey, 'click', defaultEventCode('click'))
  target.events = [...(target.events ?? []), event]
  scheduleSave()
  showToast(t('lowcode.eventPicked', { target: elementKey }), 'success')
}

/* ----------------------------------------------------------- 数据源操作 */

function addDataSource(kind: 'http' | 'base') {
  const current = page.value
  if (!current) return
  const id = `source-${Date.now().toString(36)}`
  const source: LowCodeDataSource =
    kind === 'http'
      ? {
          id,
          name: `接口${current.dataSources.filter((item) => item.kind === 'http').length + 1}`,
          kind: 'http',
          method: 'GET',
          url: '',
          headers: {},
          path: '',
        }
      : {
          id,
          name: `基座${current.dataSources.filter((item) => item.kind === 'base').length + 1}`,
          kind: 'base',
          path: '',
        }
  current.dataSources = [...current.dataSources, source]
  scheduleSave()
}

function updateDataSource(id: string, patch: Record<string, unknown>) {
  const current = page.value
  if (!current) return
  current.dataSources = current.dataSources.map((source) =>
    source.id === id ? ({ ...source, ...patch } as LowCodeDataSource) : source,
  )
  scheduleSave()
}

function removeDataSource(id: string) {
  const current = page.value
  if (!current) return
  current.dataSources = current.dataSources.filter((source) => source.id !== id)
  // 清掉引用它的绑定，避免留下悬空 sourceId（画布上会一直取不到值）
  current.blocks = current.blocks.map((block) => {
    const props = { ...block.props }
    let changed = false
    for (const [key, value] of Object.entries(props)) {
      if (value.kind === 'binding' && value.sourceId === id) {
        props[key] = { kind: 'binding', path: value.path }
        changed = true
      }
    }
    return {
      ...block,
      dataSourceId: block.dataSourceId === id ? undefined : block.dataSourceId,
      props: changed ? props : block.props,
    }
  })
  scheduleSave()
}

/**
 * 试跑：只验证「这个地址 + 这组参数」通不通。
 *
 * 与画布的「刷新数据」是两件事：
 *  - 试跑用接口上那组 `testRequest`，结果只回填到面板卡片上；
 *  - 刷新数据按模块的真实参数请求，结果进 `resolved` 表。
 * 分开的原因：试跑参数一旦混进 `resolved`，绑定同一接口的模块就会显示成
 * 调试参数的内容，而用户会以为那是真实数据。
 */
async function testDataSource(id: string) {
  const source = page.value?.dataSources.find((item) => item.id === id)
  if (!source) return
  inspectorRef.value?.setTestState(id, true)
  const result = await lowCodeRuntime.testSource(source)
  inspectorRef.value?.setTestState(id, false, result)
  if (!result.ok) showToast(result.error ?? t('lowcode.sourceFailed'), 'error')
}

/* ------------------------------------------------------- 初始化动作操作 */

function addInitAction() {
  const current = page.value
  if (!current) return
  const existing = current.initActions ?? []
  current.initActions = [
    ...existing,
    {
      id: `init-${Date.now().toString(36)}`,
      key: existing.length ? `main${existing.length + 1}` : 'main',
      value: null,
    },
  ]
  scheduleSave()
}

function updateInitAction(id: string, patch: Partial<LowCodeBaseInitAction>) {
  const current = page.value
  if (!current) return
  current.initActions = (current.initActions ?? []).map((action) =>
    action.id === id ? { ...action, ...patch } : action,
  )
  scheduleSave()
}

function removeInitAction(id: string) {
  const current = page.value
  if (!current) return
  current.initActions = (current.initActions ?? []).filter((action) => action.id !== id)
  scheduleSave()
}

async function runInitActions() {
  await lowCodeRuntime.runInitActions()
  const keys = Object.keys(lowCodeRuntime.injected.value ?? {})
  showToast(
    keys.length
      ? t('lowcode.initApplied', { keys: keys.join('、') })
      : t('lowcode.initAppliedEmpty'),
  )
}

/* ------------------------------------------------------ 页面 script 外链 */

/**
 * 新增一条外链。
 *
 * 地址先留空：用户多半是「从 CDN 页面复制一条地址过来」，预填一个示例地址
 * 反而要先删掉再粘贴。空地址不参与加载（见 `activeExternalScripts`），
 * 所以新加一条不会立刻往页面里塞一个多余的请求。
 */
function addExternalScript() {
  const current = page.value
  if (!current) return
  const existing = current.externalScripts ?? []
  current.externalScripts = [
    ...existing,
    {
      /**
       * id 必须用 uuid 而不是时间戳：连点两下「+ 外链」会落在同一毫秒，
       * 时间戳 id 就重复了 —— 两条配置共用一个 id 的后果是状态、更新、删除
       * 全部串到同一条上（改地址时另一条跟着变，删一条删掉俩）。
       */
      id: crypto.randomUUID(),
      name: '',
      src: '',
      enabled: true,
    },
  ]
  scheduleSave()
}

/**
 * 改某一条外链。
 *
 * 走 `scheduleSave` 而不是即时落盘：地址是一路敲出来的，
 * 每个字符写一次文件既没必要，也会让「重新加载」在打字过程中疯狂触发。
 * 加载由 `useExternalScripts` 的 watch 按最终值去做（300ms 后正好赶在保存之后）。
 */
function updateExternalScript(id: string, patch: Partial<LowCodeExternalScript>) {
  const current = page.value
  if (!current) return
  current.externalScripts = (current.externalScripts ?? []).map((item) =>
    item.id === id ? { ...item, ...patch } : item,
  )
  scheduleSave()
}

function removeExternalScript(id: string) {
  const current = page.value
  if (!current) return
  current.externalScripts = (current.externalScripts ?? []).filter((item) => item.id !== id)
  scheduleSave()
}

/**
 * 上移 / 下移一条外链。
 *
 * 这里必须真的换位置而不是「改个优先级字段」：加载顺序就是数组顺序，
 * 插件类脚本（jquery.validate）读到的是它前面那条 jQuery 挂出来的全局。
 * 用 splice 换成新数组，Vue 才会把列表重排。
 */
function moveExternalScript(id: string, direction: -1 | 1) {
  const current = page.value
  if (!current) return
  const list = [...(current.externalScripts ?? [])]
  const index = list.findIndex((item) => item.id === id)
  if (index < 0) return
  const target = index + direction
  if (target < 0 || target >= list.length) return
  const [moved] = list.splice(index, 1)
  list.splice(target, 0, moved)
  current.externalScripts = list
  scheduleSave()
}

/**
 * 手动重载全部外链（面板上的「重新加载」）。
 *
 * 已经加载过的地址会被缓存命中，不会重复插入 —— 这个按钮的作用是
 * 「我怀疑某一条没成功 / 想再看一遍状态」，而不是真的重新下载一遍全网资源。
 * 想把某个库彻底换掉时改地址就行（地址变了就是新的 key）。
 */
async function reloadExternalScripts() {
  await externalScripts.reload()
  const states = externalScripts.states.value
  const failed = Object.values(states).filter((item) => item.state === 'error').length
  if (failed) showToast(t('lowcode.externalScriptReloadFailed', { count: failed }), 'error')
  else showToast(t('lowcode.externalScriptReloaded'))
}

/**
 * 外链就位后补跑一次页面初始化代码 —— **只在它首轮失败时**。
 *
 * 为什么需要：页面打开那一刻 script 还在下载（编辑器里还有 350ms 防抖），
 * 此时初始化代码里 `$('.x')` 会直接抛 `$ is not defined`。用户看到的是
 * 「我刚配的 jQuery 明明加载好了，代码却还是红的」，必须手动点一次
 * 「立即执行」才会好 —— 这个交互不能接受。
 *
 * 为什么**只在失败时**补跑：
 * 无条件重跑等于让用户那段代码执行两遍 —— 里面但凡有一次 `ctx.toast()`、
 * 一次 `ctx.fetch()`，就会看到提示弹两次、接口发两轮。而「首轮失败」
 * 是个明确的信号：那段代码没有被执行成功过，补一次不会产生重复副作用。
 *
 * 用「状态签名」做监听键（而不是每次渲染都触发）：
 * 签名在 loading → ready 这一下才变，代码最多被补跑一次。
 */
let rerunSignature = ''
watch(
  () => Object.entries(externalScripts.states.value)
    .map(([id, item]) => `${id}:${item.state}`)
    .sort()
    .join('|'),
  (signature) => {
    if (!signature) return
    if (Object.values(externalScripts.states.value).some((item) => item.state === 'loading')) return
    /** 首轮没报错 = 代码本来就跑通了，补跑只会让副作用翻倍 */
    if (!lowCodeRuntime.initCodeError.value) return
    if (signature === rerunSignature) return
    rerunSignature = signature
    lowCodeRuntime.runInitCode()
  },
)

/* ------------------------------------------------------- 页面 CSS 外链 */

/**
 * 新增一条样式表外链。
 *
 * 与 script 那边同一套理由：地址先留空（用户多半是从 CDN 页面粘贴过来，
 * 预填示例反而要先删掉），空地址不参与加载，所以新加一条不会多一个请求。
 */
function addExternalStyle() {
  const current = page.value
  if (!current) return
  current.externalStyles = [
    ...(current.externalStyles ?? []),
    {
      /** uuid 而不是时间戳：连点两下会落在同一毫秒，id 重复会让增删改全部串台 */
      id: crypto.randomUUID(),
      name: '',
      href: '',
      enabled: true,
    },
  ]
  scheduleSave()
}

function updateExternalStyle(id: string, patch: Partial<LowCodeExternalStyle>) {
  const current = page.value
  if (!current) return
  current.externalStyles = (current.externalStyles ?? []).map((item) =>
    item.id === id ? { ...item, ...patch } : item,
  )
  scheduleSave()
}

function removeExternalStyle(id: string) {
  const current = page.value
  if (!current) return
  current.externalStyles = (current.externalStyles ?? []).filter((item) => item.id !== id)
  scheduleSave()
}

/**
 * 上移 / 下移一张样式表。
 *
 * 这里比 script 那边更有必要：CSS 是层叠的，两条规则冲突时**后面那条赢**，
 * 所以数组顺序直接决定「谁覆盖谁」。用 splice 换新数组，Vue 才会重排。
 */
function moveExternalStyle(id: string, direction: -1 | 1) {
  const current = page.value
  if (!current) return
  const list = [...(current.externalStyles ?? [])]
  const index = list.findIndex((item) => item.id === id)
  if (index < 0) return
  const target = index + direction
  if (target < 0 || target >= list.length) return
  const [moved] = list.splice(index, 1)
  list.splice(target, 0, moved)
  current.externalStyles = list
  scheduleSave()
}

/** 手动重载全部样式表（已注入的地址命中缓存，不会重复注入） */
async function reloadExternalStyles() {
  await externalStyles.reload()
  const states = externalStyles.states.value
  const failed = Object.values(states).filter((item) => item.state === 'error').length
  if (failed) showToast(t('lowcode.externalStyleReloadFailed', { count: failed }), 'error')
  else showToast(t('lowcode.externalStyleReloaded'))
}

/* --------------------------------------------------------- 初始化代码 */

/**
 * 编辑页面的初始化代码。
 *
 * 与其它页面级字段一样走 `page` 整体落盘（`scheduleSave`）：
 * 这段代码是页面定义的一部分，不是运行时状态。
 */
function updateInitCode(value: string) {
  const current = page.value
  if (!current) return
  current.initCode = value
  scheduleSave()
}

/**
 * 编辑当前模块的初始化代码。
 *
 * 和页面级那段一样是「页面定义的一部分」，所以走 `page` 整体落盘；
 * 但它挂在 `block.initCode` 上，随模块一起保存 / 删除 / 复制。
 */
function updateBlockInitCode(value: string) {
  const block = selectedBlock.value
  if (!block) return
  block.initCode = value
  scheduleSave()
}

/**
 * 模块面板上的「立即执行」：只跑代码，不重发接口。
 *
 * 但它会把整条代码链重跑一遍（页面代码 → 各模块代码），因为模块代码读的是
 * 上一层写好的基座 —— 只跑这一段，用户代码里读到的字段会是 undefined，
 * 反而让人以为是自己代码写错了。
 */
function runBlockInitCode() {
  const block = selectedBlock.value
  if (!block) return
  const result = lowCodeRuntime.runBlockInitCodeNow(block.id)
  if (!result.ok) {
    showToast(t('lowcode.blockInitCodeError', { error: result.error ?? '' }), 'error')
    return
  }
  const keys = Object.keys(result.base ?? {})
  showToast(
    keys.length ? t('lowcode.initCodeRanKeys', { keys: keys.join('、') }) : t('lowcode.initCodeRan'),
  )
}

/**
 * 面板上的「立即执行」：只跑初始化代码，不重发接口。
 *
 * 用户改两行 JS 想马上确认「基座里到底写进去了什么」，等一圈接口太慢；
 * 需要连同数据一起重算时点工具条的「刷新数据」（那边会先跑代码再请求）。
 */
function runInitCode() {
  const result = lowCodeRuntime.runInitCode()
  if (!result.ok) {
    showToast(t('lowcode.initCodeError', { error: result.error ?? '' }), 'error')
    return
  }
  const keys = Object.keys(result.base ?? {})
  showToast(
    keys.length ? t('lowcode.initCodeRanKeys', { keys: keys.join('、') }) : t('lowcode.initCodeRan'),
  )
}

/* --------------------------------------------------------- 预览 / 导出 */

const previewing = ref(false)

/**
 * 浏览器调试模式的预览降级（没有 Electron IPC 时）。
 *
 * 正式运行一律走主进程落盘 + `shell.openExternal`：那才是「真正的浏览器」。
 * 这里只为 `vite` 直接起渲染层调试的情况服务 —— 新开一个窗口把 HTML 写进去，
 * 效果等同于预览，只是地址栏是 about:blank。
 */
function openPreviewWindow(html: string): boolean {
  const win = window.open('', '_blank')
  if (!win) return false
  win.document.open()
  win.document.write(html)
  win.document.close()
  return true
}

/**
 * 生成当前页面的自包含 HTML 快照（预览与导出共用）。
 *
 * 两步：
 *  1. 若还有数据源没算过（刚打开页面就点），先 `resolveAll()` —— 否则产物里
 *     的列表是空的，用户会以为模块坏了。已有结果的直接用现成快照，不重复请求。
 *  2. `buildPreviewHtml()` 把「页面 JSON + 已求值属性」渲染成一份自包含 HTML。
 *
 * 传的是**当前内存里的 page**，不是落盘后的版本：用户可能刚改完还没到防抖时间，
 * 产物应当反映屏幕上看到的东西。
 */
async function buildPageHtml(current: LowCodePage): Promise<string> {
  /**
   * 只要「调用清单」里还有一条没算过，就补一次 resolveAll。
   *
   * 判定从「按数据源」改成「按调用」：同一个接口配了两套参数时，
   * 第一套跑完之后第二套仍然可能是 pending —— 只按 sourceId 判断会得出
   * 「已经都好了」，于是产物里第二套参数那块是空的。
   */
  const calls = pageCallsOf(current)
  const hasPending = calls.some((call) => !lowCodeRuntime.sourceState(call.key))
  if (hasPending) await lowCodeRuntime.resolveAll()

  const values: Record<string, Record<string, unknown>> = {}
  for (const block of current.blocks) values[block.id] = lowCodeRuntime.resolvedProps(block)

  return buildPreviewHtml({
    page: toPlainPage(current),
    protocols: protocols.value,
    values,
  })
}

/** 在系统默认浏览器里预览当前页面（落临时目录 + 打开，见 electron/lowcode/preview.ts） */
async function previewPage() {
  const current = page.value
  if (!current) return
  if (!(current.blocks ?? []).length) {
    showToast(t('lowcode.previewEmpty'), 'info')
    return
  }

  previewing.value = true
  try {
    const html = await buildPageHtml(current)

    if (!isIpcAvailable()) {
      if (openPreviewWindow(html)) showToast(t('lowcode.previewOpened'))
      else showToast(t('lowcode.previewNoIpc'), 'error')
      return
    }

    const result = await bridge.lowcode.previewPage(html, current.name || 'page')
    if (result.ok) showToast(t('lowcode.previewOpened'))
    else showToast(t('lowcode.previewFailed', { error: result.error ?? '未知错误' }), 'error')
  } catch (error) {
    showToast(
      t('lowcode.previewFailed', {
        error: error instanceof Error ? error.message : String(error),
      }),
      'error',
    )
  } finally {
    previewing.value = false
  }
}

/* ----------------------------------------------------------------- 导出 */

/**
 * 导出分成两级弹窗：
 *  1. `exportTypeOpen`：先选类型（html / vue / react / auto）—— 工具栏只留一个「导出」按钮；
 *  2. 选完类型后打开对应的详细弹窗（html 一个、组件共用一个）。
 * 两个详细弹窗的可见性由下面的两个状态决定，选类型弹窗在这一步关闭。
 */
const exportTypeOpen = ref(false)
const exportModalOpen = ref(false)
const exportModalRef = ref<InstanceType<typeof LowCodeExportModal> | null>(null)
/** 组件导出的目标技术栈；'auto' = 其他技术栈（先分析参考项目再按它生成） */
const componentExportFramework = ref<LowCodeComponentExportTarget | null>(null)
const componentExportRenderedHtml = ref('')

/** 打开「选类型」弹窗；页面为空时与预览同样的提示，不再开一个空弹窗让人白选一遍 */
function openExportTypeModal() {
  const current = page.value
  if (!current) return
  if (!(current.blocks ?? []).length) {
    showToast(t('lowcode.previewEmpty'), 'info')
    return
  }
  exportTypeOpen.value = true
}

/** 选完类型：关掉选类型弹窗，进入对应的详细弹窗 */
async function onExportTypeSelect(kind: LowCodeExportType) {
  exportTypeOpen.value = false
  if (kind === 'html') {
    exportModalOpen.value = true
    return
  }
  const current = page.value
  if (!current) return
  try {
    // 组件导出与「预览」使用同一份完整 HTML 快照；主进程会把它落盘，
    // 再把绝对路径交给模型作为源文件，保证 script 不只存在于编辑器状态里。
    componentExportRenderedHtml.value = await buildPageHtml(current)
    componentExportFramework.value = kind
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
    exportTypeOpen.value = true
  }
}

/** 从详细弹窗退回选类型：让用户改主意时不用关两次弹窗 */
function backToExportType() {
  exportModalOpen.value = false
  componentExportFramework.value = null
  componentExportRenderedHtml.value = ''
  exportTypeOpen.value = true
}

async function onComponentExportSuccess(message: string) {
  componentExportFramework.value = null
  componentExportRenderedHtml.value = ''
  showToast(message)
}

/**
 * 弹窗点了确定：生成 HTML 并交给主进程写到用户选的目录。
 *
 * 与预览共用 `buildPageHtml`，所以导出的文件与预览看到的一模一样，
 * 压缩只影响体积（注释 / 缩进 / CSS 空白），不影响渲染结果。
 */
async function exportPage(payload: { dir: string; fileName: string; compress: boolean }) {
  const current = page.value
  if (!current) return
  const modal = exportModalRef.value
  if (!isIpcAvailable()) {
    modal?.setError('浏览器模式下不支持导出，请在应用内使用')
    return
  }

  modal?.setSubmitting(true)
  try {
    const html = await buildPageHtml(current)
    const result = await bridge.lowcode.exportPage({
      html,
      targetDir: payload.dir,
      fileName: payload.fileName || current.name || 'page',
      compress: payload.compress,
    })
    if (!result.ok) {
      modal?.setError(t('lowcode.exportFailed', { error: result.error ?? '未知错误' }))
      return
    }
    exportModalOpen.value = false
    showToast(
      payload.compress && result.bytesRaw && result.bytesOut
        ? t('lowcode.exportedCompressed', {
          path: result.filePath ?? '',
          size: formatBytes(result.bytesOut),
          saved: `${Math.max(0, Math.round((1 - result.bytesOut / result.bytesRaw) * 100))}%`,
        })
        : t('lowcode.exported', { path: result.filePath ?? '' }),
    )
  } catch (error) {
    modal?.setError(
      t('lowcode.exportFailed', {
        error: error instanceof Error ? error.message : String(error),
      }),
    )
  } finally {
    modal?.setSubmitting(false)
  }
}

/** 体积提示用（只用于 toast 文案，不需要精确到小数点后两位） */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

/* ------------------------------------------------------------- 页面级 */

function patchPage(patch: Record<string, unknown>) {
  const current = page.value
  if (!current) return
  Object.assign(current, patch)
  scheduleSave()
}

/**
 * 基座数据边输边解析。
 *
 * 用 `parseLooseJson` 而不是 `JSON.parse`：基座数据最终是当 **JS 对象**用的
 * （运行时 `base[key]`、代码里 `page.titleMain`），所以 `{ a: 888 }`、单引号、
 * 尾逗号这些写法本身就是对的，只是不是严格 JSON 而已。`JSON.parse` 会把它们
 * 一路判成 `Expected double-quoted property name`，用户看到的是「我的数据明明
 * 没问题，点应用却报错」。宽松解析接受这些写法，同时仍然拒绝真正残缺的文本
 * （`{"a": }`、括号没闭合），那种情况才需要拦。
 *
 * 解析失败时**不动** `page.baseData`：保留上一份能用的底稿，比让画布瞬间变空好。
 */
function onBaseDataInput(value: string) {
  baseDataJson.value = value
  const result = parseLooseJson(value)
  if (!result.ok) {
    baseDataError.value = result.error
    return
  }
  if (!isBaseDataValue(result.value)) {
    baseDataError.value = t('lowcode.baseDataNotObject')
    return
  }
  baseDataError.value = ''
  if (page.value) page.value.baseData = result.value as Record<string, unknown>
}

function applyBaseData() {
  if (baseDataError.value) {
    showToast(t('lowcode.baseDataParseFailed', { error: baseDataError.value }), 'error')
    return
  }
  showToast(t('lowcode.baseDataApplied'))
  void lowCodeRuntime.resolveAll()
  scheduleSave()
}

function onPageJsonInput(value: string) {
  pageJson.value = value
  pageJsonDirty.value = true
  try {
    JSON.parse(value)
    pageJsonError.value = ''
  } catch (error) {
    pageJsonError.value = error instanceof Error ? error.message : 'JSON 解析失败'
  }
}

function applyPageJson() {
  if (pageJsonError.value) {
    showToast(`页面 JSON 不合法：${pageJsonError.value}`, 'error')
    return
  }
  try {
    const parsed = JSON.parse(pageJson.value) as LowCodePage
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.blocks)) {
      showToast('页面 JSON 缺少 blocks 数组', 'error')
      return
    }
    page.value = {
      ...parsed,
      baseData: parsed.baseData ?? {},
      initActions: parsed.initActions ?? [],
      initCode: parsed.initCode ?? '',
      externalScripts: parsed.externalScripts ?? [],
      externalStyles: parsed.externalStyles ?? [],
      dataSources: parsed.dataSources ?? [],
      blocks: parsed.blocks ?? [],
    }
    selectedBlockId.value = null
    /* 整份 JSON 被应用=基座数据也可能一起变了，必须把编辑器文本对齐过来 */
    syncJsonEditor(true)
    showToast(t('lowcode.jsonApplied'))
    scheduleSave()
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  }
}

/**
 * 页面对象 → 两个 JSON 编辑器（结构改动后刷新，避免长期不同步）。
 *
 * `forceBaseData` 决定要不要连「基座数据」那段文本一起重写：
 *  - 切页面 / 新建 / 应用整份 JSON / 生成示例页 → true（这是换了一份内容，必须刷）；
 *  - 保存回来（persist）→ false。基座数据现在是 Monaco + 边输入边提交，300ms
 *    就会保存一次，而用户此刻的文本随时可能处于「打到一半、JSON 暂时不合法」
 *    的状态 —— 这时若按 `page.baseData` 重新序列化覆盖，等于把正在敲的字擦掉、
 *    光标甩回文首。保存只同步时间戳就够了，编辑器里的文本归用户。
 */
function syncJsonEditor(forceBaseData = false) {
  const current = page.value
  if (!current) return
  pageJson.value = JSON.stringify(current, null, 2)
  if (forceBaseData) {
    baseDataJson.value = JSON.stringify(current.baseData ?? {}, null, 2)
  }
  pageJsonError.value = ''
  pageJsonDirty.value = false
  baseDataError.value = ''
}

/**
 * 只刷新「页面 JSON」这一个编辑器，且**不覆盖**用户未应用的改动。
 *
 * 调用点在事件 / 数据模式 / 字段映射这类结构变化之后：
 * 不进这里的话，用户改完事件切到 JSON 页签会看到旧内容，误以为没保存。
 */
function refreshPageJsonIfClean() {
  if (pageJsonDirty.value) return
  const current = page.value
  if (!current) return
  pageJson.value = JSON.stringify(current, null, 2)
}

/* ---------------------------------------------------------- AI 生成模块 */

async function openGenerateModal() {
  /**
   * 先取模型再开弹窗。
   *
   * 原来反过来（先开弹窗、再 await 列表），弹窗挂载那一刻 `models` 还是空数组，
   * 模型下拉就停在空白 —— 用户看到的是「默认没选模型」。模型列表是本地读一份
   * JSON，毫秒级，先等它不会有可感知的延迟，却能让弹窗一出现就带着默认模型。
   */
  if (!models.value.length && isIpcAvailable()) {
    models.value = await bridge.lowcode.listModels().catch(() => [])
  }
  generateModalOpen.value = true
}

async function onGenerateSubmit(payload: {
  description: string
  name: string
  category: LowCodeCategory
  modelId?: string
  images?: LowCodeGenerateImage[]
}) {
  generating.value = true
  try {
    const result = await bridge.lowcode.generateProtocol(
      {
        description: payload.description,
        name: payload.name,
        category: payload.category,
        // 参考截图随描述一起下发；无图时不带这个字段，保持纯文本请求
        ...(payload.images?.length ? { images: payload.images } : {}),
      },
      payload.modelId,
    )
    generateModalRef.value?.finish(result)
    if (result.ok && result.protocol) {
      // 立即落库，这样即使马上关掉应用，模块也还在库里
      const saved = await bridge.lowcode.saveProtocol(result.protocol)
      protocols.value = [...protocols.value, saved]
      showToast(t('lowcode.moduleGenerated', { name: saved.name }))
    }
  } catch (error) {
    generateModalRef.value?.finish({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
  } finally {
    generating.value = false
  }
}

async function deleteProtocol(protocol: LowCodeProtocol) {
  if (protocol.builtin) return
  try {
    await bridge.lowcode.deleteProtocol(protocol.id)
    protocols.value = protocols.value.filter((item) => item.id !== protocol.id)
    /* 模块（协议）被删除 → 「编辑模块源代码」里那份 AI 对话记录一起清掉 */
    purgeProtocolAssist(protocol.id)
    showToast(t('lowcode.moduleDeleted', { name: protocol.name }))
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  }
}

/* --------------------------------------------------- 自定义模块 */

/**
 * 手动增加页签创建的模块：落库 + 进左栏。
 *
 * 与 `onGenerateSubmit` 里那段落库逻辑分开写（而不是抽成一个 `persistProtocol`），
 * 因为两处的失败反馈不一样：AI 生成那侧失败要把错误回填进弹窗（用户还在等结果），
 * 这里失败只需要一条 toast —— 弹窗里那份源码还在编辑器里，用户可以改完再来。
 */
async function onProtocolCreated(protocol: LowCodeProtocol) {
  // 浏览器里直接看 vite 预览（没有 Electron IPC）时只进内存，与 loadProtocols 的处理一致
  if (!isIpcAvailable()) {
    protocols.value = [...protocols.value, protocol]
    showToast(t('lowcode.moduleCreated', { name: protocol.name }))
    generateModalOpen.value = false
    return
  }
  try {
    const saved = await bridge.lowcode.saveProtocol(protocol)
    protocols.value = [...protocols.value, saved]
    showToast(t('lowcode.moduleCreated', { name: saved.name }))
    generateModalOpen.value = false
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  }
}

/**
 * 覆盖保存一个已存在的自定义模块（属性面板里「编辑模块源代码 → 保存」）。
 *
 * 只替换协议本身，**不动**页面里的模块实例：实例上的 `props` 是按字段名存的，
 * 用户删掉的字段会变成孤儿键（无害），新增的字段在属性面板里会以默认值出现。
 * 反过来重建实例会丢掉用户已经填好的所有值与事件，代价远大于收益。
 */
async function onProtocolUpdated(protocol: LowCodeProtocol) {
  if (!isIpcAvailable()) {
    protocols.value = protocols.value.map((item) => (item.id === protocol.id ? protocol : item))
    sourceModalProtocol.value = null
    showToast(t('lowcode.moduleUpdated', { name: protocol.name }))
    return
  }
  try {
    const saved = await bridge.lowcode.saveProtocol(protocol)
    protocols.value = protocols.value.map((item) => (item.id === saved.id ? saved : item))
    sourceModalProtocol.value = null
    showToast(t('lowcode.moduleUpdated', { name: saved.name }))
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  }
}

/** 打开「编辑模块源代码」：只在自定义模块上可用（内置模块的入口根本不会渲染） */
function openProtocolSource() {
  const protocol = selectedProtocol.value
  if (!protocol || protocol.builtin) return
  sourceModalProtocol.value = protocol
}

/* --------------------------------------------------------------- 分栏 */

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

let stopResize: (() => void) | null = null

function startResize(event: MouseEvent, target: 'library' | 'inspector') {
  if (event.button !== 0) return
  event.preventDefault()
  stopResize?.()

  const startX = event.clientX
  const startWidth = target === 'library' ? libraryWidth.value : inspectorWidth.value

  function onMove(moveEvent: MouseEvent) {
    const delta = moveEvent.clientX - startX
    if (target === 'library') {
      libraryWidth.value = clamp(startWidth + delta, SIDEBAR_MIN, SIDEBAR_MAX)
    } else {
      inspectorWidth.value = clamp(startWidth - delta, INSPECTOR_MIN, INSPECTOR_MAX)
    }
  }

  function cleanup() {
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    stopResize = null
  }

  function onUp() {
    localStorage.setItem(
      target === 'library' ? WIDTH_KEY_LIBRARY : WIDTH_KEY_INSPECTOR,
      String(target === 'library' ? libraryWidth.value : inspectorWidth.value),
    )
    cleanup()
  }

  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
  stopResize = cleanup
}

/* ------------------------------------------------------------- 生命周期 */

onMounted(async () => {
  const savedLibrary = Number(localStorage.getItem(WIDTH_KEY_LIBRARY))
  if (Number.isFinite(savedLibrary) && savedLibrary > 0) {
    libraryWidth.value = clamp(savedLibrary, SIDEBAR_MIN, SIDEBAR_MAX)
  }
  const savedInspector = Number(localStorage.getItem(WIDTH_KEY_INSPECTOR))
  if (Number.isFinite(savedInspector) && savedInspector > 0) {
    inspectorWidth.value = clamp(savedInspector, INSPECTOR_MIN, INSPECTOR_MAX)
  }

  window.addEventListener('keydown', onGlobalKeydown)

  await loadProtocols()
  await loadPages()
  loading.value = false
})

/**
 * Esc 退出点选模式。
 *
 * 点选模式下画布的点击被拦去选元素，用户很容易「点进某个出不来的状态」——
 * 给一个键盘出口，比让他再去点一次那个小按钮可靠。
 */
function onGlobalKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && pickingElement.value) pickingElement.value = false
}

onBeforeUnmount(() => {
  if (saveTimer) clearTimeout(saveTimer)
  window.removeEventListener('keydown', onGlobalKeydown)
  stopResize?.()
  lowCodeRuntime.dispose()
  // 卸载时补一次落盘：切走模块前最后 300ms 内的改动也要留住
  void persist()
})

watch(selectedBlockId, (id) => {
  if (!id) return
  /**
   * 选中模块 → 右栏一律切到「模块属性」。
   *
   * 之前只在 `data` / `json` 下切，留在 `page` 时右栏还是「页面设置 / 页面样式」，
   * 看起来像「点了模块但右边没反应」。子页签不做记忆：再点「页面设置」一律回到第一个
   * 子页签（见 LowCodeInspector 的 openPageScope）。
   */
  inspectorTab.value = 'block'
})

/**
 * 结构变化（事件 / 数据模式 / 字段映射）→ 同步刷新 JSON 编辑器。
 *
 * 用 `deep` 是必须的：这些改动都是就地改 `page` 的嵌套字段，
 * 浅层 watch 完全看不到。代价是每次属性输入也会触发一次 JSON 序列化，
 * 但页面对象很小（几 KB），实测输入无卡顿；相比「改完看不见」这个 bug 值得。
 */
watch(
  page,
  () => {
    if (inspectorTab.value === 'json') refreshPageJsonIfClean()
  },
  { deep: true },
)

/**
 * 进入 JSON 页签时也刷一次。
 *
 * 仅靠上面那个 deep watch 不够：如果用户在「数据源」页签里改了什么、
 * 或者 JSON 快照是上次打开页面时留下的，切进 JSON 前页面对象可能没再变过，
 * 于是 watch 不触发、看到的是旧内容。
 */
watch(inspectorTab, (tab) => {
  if (tab === 'json') refreshPageJsonIfClean()
})
</script>

<template>
  <div class="lc-layout">
    <!-- 顶部工具条：页面选择 / 新建 / 保存状态 -->
    <header class="lc-toolbar">
      <div class="lc-toolbar-left">
        <span class="lc-toolbar-title">{{ t('lowcode.title') }}</span>
        <select
          v-if="pages.length"
          class="lc-page-select"
          :value="page?.id ?? ''"
          @change="openPage(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="item in pages" :key="item.id" :value="item.id">
            {{ item.name }}（{{ item.blockCount }}）
          </option>
        </select>
        <input
          v-if="page"
          v-model="page.name"
          class="lc-page-name"
          type="text"
          :title="t('lowcode.pageName')"
          @input="scheduleSave"
        />
      </div>

      <div class="lc-toolbar-right">
        <span v-if="saving" class="lc-saving">{{ t('lowcode.saving') }}</span>
        <button type="button" class="lc-toolbar-btn" @click="createPage(t('lowcode.defaultPageName'))">
          {{ t('lowcode.newPage') }}
        </button>
        <button
          v-if="page && pages.length > 1"
          type="button"
          class="lc-toolbar-btn"
          @click="deletePage(page.id)"
        >
          {{ t('lowcode.deletePage') }}
        </button>
        <button type="button" class="lc-toolbar-btn" @click="lowCodeRuntime.resolveAll()">
          {{ t('lowcode.refreshData') }}
        </button>
        <!--
          「预览 / 导出」是产出成品页面的两个动作，与上面的页面管理（新建 / 删除 / 刷新）
          不是一类东西，所以用一条竖线隔开并靠右；
          顺序也是从「看一眼」到「拿走文件」，视线从左往右就是使用顺序。
        -->
        <span v-if="page" class="lc-toolbar-divider" aria-hidden="true" />
        <button
          v-if="page"
          type="button"
          class="lc-toolbar-btn lc-toolbar-btn--preview"
          :title="t('lowcode.previewTooltip')"
          :disabled="previewing"
          @click="previewPage"
        >
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <path
              d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z"
              fill="none"
              stroke="currentColor"
              stroke-width="1.2"
            />
            <circle cx="8" cy="8" r="1.9" fill="none" stroke="currentColor" stroke-width="1.2" />
          </svg>
          <span>{{ t('lowcode.preview') }}</span>
        </button>
        <!--
          导出只有一个入口：点开先在弹窗里选「html / Vue 组件 / React 组件」，
          三种产物共用这一个按钮，工具栏不再被三个平级按钮撑开。
        -->
        <button
          v-if="page"
          type="button"
          class="lc-toolbar-btn lc-toolbar-btn--export"
          :title="t('lowcode.exportTooltip')"
          @click="openExportTypeModal"
        >
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <path
              d="M8 2.2v7.2M5 6.6 8 9.6l3-3"
              fill="none"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <path
              d="M2.8 10.6v1.9c0 .7.5 1.3 1.2 1.3h8c.7 0 1.2-.6 1.2-1.3v-1.9"
              fill="none"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linecap="round"
            />
          </svg>
          <span>{{ t('lowcode.export') }}</span>
        </button>
      </div>
    </header>

    <div v-if="loading" class="lc-loading">{{ t('common.loading') }}</div>

    <div v-else-if="page" class="lc-body">
      <div class="lc-pane" :style="{ width: `${libraryWidth}px` }">
        <LowCodeLibraryPane
          :protocols="protocols"
          :used-protocol-ids="usedProtocolIds"
          :generating="generating"
          @add="(id) => insertBlock(id, null)"
          @generate="openGenerateModal"
          @delete-protocol="deleteProtocol"
        />
      </div>
      <div class="lc-resizer" @mousedown="startResize($event, 'library')" />

      <LowCodeCanvas
        :page="page"
        :protocols="protocols"
        :selected-block-id="selectedBlockId"
        :resolved-for="resolvedFor"
        :source-error-for="sourceErrorFor"
        :source-notice-for="sourceNoticeFor"
        :pick-mode="pickingElement"
        @select="onSelectBlock"
        @insert="insertBlock"
        @move="moveBlock"
        @remove="removeBlock"
        @toggle-visible="toggleBlockVisible"
        @sample="insertSamplePage"
        @pick-element="onPickElement"
      />

      <div class="lc-resizer" @mousedown="startResize($event, 'inspector')" />
      <div class="lc-pane" :style="{ width: `${inspectorWidth}px` }">
        <LowCodeInspector
          ref="inspectorRef"
          v-model:tab="inspectorTab"
          :page="page"
          :protocols="protocols"
          :selected-block="selectedBlock"
          :selected-protocol="selectedProtocol"
          :sources="lowCodeRuntime.resolved"
          :page-json="pageJson"
          :base-data-json="baseDataJson"
          :base-data-error="baseDataError"
          :json-error="pageJsonError"
          :injected-base="lowCodeRuntime.injected.value"
          :init-code-error="lowCodeRuntime.initCodeError.value"
          :external-script-states="externalScripts.states.value"
          :external-style-states="externalStyles.states.value"
          :init-code-base="lowCodeRuntime.initCodeBase.value ?? {}"
          :block-init-base="lowCodeRuntime.blockInitBase.value ?? {}"
          :block-init-error="selectedBlock ? (lowCodeRuntime.blockInitErrors.value[selectedBlock.id] ?? '') : ''"
          :block-init-vars="selectedBlock ? (lowCodeRuntime.blockInitVars.value[selectedBlock.id] ?? {}) : {}"
          :bus-listeners="lowCodeRuntime.busListeners.value"
          :bus-trace="lowCodeRuntime.busTrace.value"
          :block-var-values="selectedBlock ? lowCodeRuntime.blockVarValues(selectedBlock.id) : {}"
          :picking="pickingElement"
          @prop="updateBlockProp"
          @style="updateBlockStyle"
          @title="updateBlockTitle"
          @field-map="updateBlockFieldMap"
          @field-map-bulk="applyBlockFieldMap"
          @data-mode="setBlockDataMode"
          @add-event="addBlockEvent"
          @update-event="updateBlockEvent"
          @remove-event="removeBlockEvent"
          @pick-element="pickingElement = $event"
          @add-source="addDataSource"
          @update-source="updateDataSource"
          @remove-source="removeDataSource"
          @test-source="testDataSource"
          @page-patch="patchPage"
          @base-data-update="onBaseDataInput"
          @base-data-apply="applyBaseData"
          @json-update="onPageJsonInput"
          @json-apply="applyPageJson"
          @add-init-action="addInitAction"
          @update-init-action="updateInitAction"
          @remove-init-action="removeInitAction"
          @run-init-actions="runInitActions"
          @init-code-update="updateInitCode"
          @run-init-code="runInitCode"
          @add-external-script="addExternalScript"
          @update-external-script="updateExternalScript"
          @remove-external-script="removeExternalScript"
          @move-external-script="moveExternalScript"
          @reload-external-scripts="reloadExternalScripts"
          @add-external-style="addExternalStyle"
          @update-external-style="updateExternalStyle"
          @remove-external-style="removeExternalStyle"
          @move-external-style="moveExternalStyle"
          @reload-external-styles="reloadExternalStyles"
          @block-init-code-update="updateBlockInitCode"
          @run-block-init-code="runBlockInitCode"
          @edit-source="openProtocolSource"
        />
      </div>
    </div>

    <LowCodeGenerateModal
      v-if="generateModalOpen"
      ref="generateModalRef"
      :models="models"
      @close="generateModalOpen = false"
      @submit="onGenerateSubmit"
      @created="onProtocolCreated"
    />

    <!-- 编辑模块源代码：只在自定义模块上出现，入口在右栏「模块属性」顶部 -->
    <LowCodeProtocolSourceModal
      v-if="sourceModalProtocol"
      :protocol="sourceModalProtocol"
      @close="sourceModalProtocol = null"
      @save="onProtocolUpdated"
    />

    <LowCodeExportTypeModal
      v-if="exportTypeOpen && page"
      :page-name="page.name"
      :block-count="(page.blocks ?? []).length"
      @close="exportTypeOpen = false"
      @select="onExportTypeSelect"
    />
    <LowCodeExportModal
      v-if="exportModalOpen && page"
      ref="exportModalRef"
      :default-name="page.name || 'page'"
      :external-script-count="activeScriptCount"
      :external-style-count="activeStyleCount"
      @close="exportModalOpen = false"
      @back="backToExportType"
      @confirm="exportPage"
    />
    <LowCodeComponentExportModal
      v-if="componentExportFramework && page"
      :framework="componentExportFramework"
      :page="page"
      :rendered-html="componentExportRenderedHtml"
      @close="componentExportFramework = null"
      @back="backToExportType"
      @success="onComponentExportSuccess"
    />
  </div>
</template>

<style scoped>
.lc-layout {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  background: var(--bg-base);
}

/* ---------- 工具条 ---------- */
.lc-toolbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  padding: 0.5rem 0.75rem;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}

.lc-toolbar-left,
.lc-toolbar-right {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  min-width: 0;
}

.lc-toolbar-title {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text-heading);
  white-space: nowrap;
}

.lc-page-select {
  max-width: 12rem;
  padding: 0.24rem 0.4rem;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-raised);
  font-size: var(--text-sm);
  color: var(--text);
}

.lc-page-name {
  width: 12rem;
  max-width: 35vw;
  padding: 0.24rem 0.45rem;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text);
}

.lc-page-name:hover,
.lc-page-name:focus {
  border-color: var(--border);
  background: var(--surface-raised);
}

.lc-saving {
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.lc-toolbar-btn {
  padding: 0.26rem 0.6rem;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--surface-raised);
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 650;
  color: var(--text-muted);
  white-space: nowrap;
}

.lc-toolbar-btn:hover {
  border-color: var(--primary);
  color: var(--primary-hover);
}

/* 预览是主操作里唯一「对外」的动作，给它一点体量但保持与其它按钮同一行高 */
.lc-toolbar-btn--preview {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  border-color: var(--primary);
  color: var(--primary-hover);
  background: var(--primary-soft, rgba(184, 149, 106, 0.12));
}

.lc-toolbar-btn--preview:hover {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}

.lc-toolbar-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

/**
 * 「页面管理（新建 / 删除 / 刷新）」与「成品产出（预览 / 导出）」之间的竖线。
 *
 * 不用 border-left 挂在按钮上：那样按钮 hover 换色时线也会被一起染色，
 * 看起来像是「这两个按钮是一组的」。单独一个 span 才干净。
 */
.lc-toolbar-divider {
  flex: 0 0 auto;
  width: 1px;
  align-self: stretch;
  min-height: 1.1rem;
  margin: 0 0.15rem;
  background: var(--border);
}

/* 导出与预览同级：同样是「对外」的动作，只是它是实心次要色，不再抢预览的视觉重心 */
.lc-toolbar-btn--export {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  border-color: var(--border-strong);
  color: var(--text-secondary);
}

.lc-toolbar-btn--export:hover {
  border-color: var(--primary);
  color: var(--primary-hover);
}

/* ---------- 三栏 ---------- */
.lc-body {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: stretch;
}

.lc-pane {
  flex: 0 0 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.lc-resizer {
  flex: 0 0 auto;
  width: 5px;
  margin: 0 -2px;
  cursor: col-resize;
  background: transparent;
  transition: background var(--transition-fast);
  z-index: 4;
}

.lc-resizer:hover {
  background: rgba(184, 149, 106, 0.35);
}

.lc-loading {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--text-sm);
  color: var(--text-faint);
}
</style>

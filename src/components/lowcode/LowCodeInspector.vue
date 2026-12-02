<script setup lang="ts">
/**
 * 右侧：属性面板。
 *
 * 分两层，因为这两层改的是完全不同的对象，平铺在一起会误导用户：
 *  - 一级「作用域」：模块属性 / 页面设置。
 *  - 二级「页面设置」下的页签：
 *    - 「数据源」：页面上所有数据源（外部接口 / 页面基座两种），增删改 + 试跑；
 *    - 「页面」：页面级样式与基座数据（`baseData` 就是「本页面初始化注入的主数据」）；
 *    - 「JSON」：整份页面 JSON，可直接编辑 —— 因为本模块的核心约定就是
 *      「页面整体由 JSON 描述」，用户可以在这里看到/改写全部细节。
 *
 * 「模块属性」只作用在选中的那一个模块上：按协议 `propsSchema` 动态生成表单 + 尺寸/样式。
 * 它没有自己的页签行，一进来就是选中的模块；未选中时给一句提示并引导到页面设置。
 *
 * 面板本身不持有业务状态：改属性 emit 出去，由 `LowCodePanel` 统一维护页面对象。
 * 页签状态也完全由父组件持有（`v-model:tab`），面板不记忆任何「上次停在哪」。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  LowCodeBaseInitAction,
  LowCodeBlockEvent,
  LowCodeBlockInstance,
  LowCodeDataMode,
  LowCodeDataSource,
  LowCodeDataSourceResult,
  LowCodeEventTrigger,
  LowCodeExternalScript,
  LowCodeExternalStyle,
  LowCodePage,
  LowCodePropValue,
  LowCodeProtocol,
  LowCodeRequestOverride,
} from '@shared/lowcode/types'
import LowCodePropField from './LowCodePropField.vue'
import LowCodeParamEditor from './LowCodeParamEditor.vue'
import LowCodeCodeEditor from './LowCodeCodeEditor.vue'
import LowCodeCtxApiHelp from './LowCodeCtxApiHelp.vue'
import LowCodeJsonViewer from './LowCodeJsonViewer.vue'
import {
  RAW_RESPONSE_LIMIT,
  activeExternalScripts,
  activeExternalStyles,
  bindingSourceId,
  blockDataMode,
  coerceArray,
  createBlockEvent,
  defaultEventTargetKey,
  getByPath,
  hasInitCode,
  moduleVarBindingValue,
  pageExternalScripts,
  pageExternalStyles,
  rowFieldHint,
  rowKeysOf,
  suggestFieldMap,
  unusedSourceIds,
} from '@shared/lowcode/utils'
import { defaultEventCode, elementsOf, eventTargetHint } from '@shared/lowcode/elements'
import { parseLooseJson } from '@shared/lowcode/loose-json'
import { callKeyOf, hasRequestDraft, hasRequestOverride } from '@shared/lowcode/request'
import {
  MODULE_ID_ACCESSOR,
  RESERVED_VARS,
  blockVarEntries,
  blockVars,
  duplicateVarNames,
  isModuleVarBinding,
  moduleNamespacePath,
  normalizeVarName,
  splitModuleVarPath,
} from '@shared/lowcode/vars'
import type { LowCodeBlockVar } from '@shared/lowcode/vars'
import type { LowCodeBusMeta } from '@shared/lowcode/bus'
import {
  blockBusNames,
  deadEmitNames,
  eventOnRisks,
  scanBusCalls,
} from '@shared/lowcode/scan'
import type { LowCodeResolvedSource } from '@/composables/lowcode/useLowCodePage'
import { externalScriptHint } from '@/composables/lowcode/useExternalScripts'
import { externalStyleHint } from '@/composables/lowcode/useExternalStyles'
import { blockAssistKey, pageAssistKey } from '@/utils/lowcode-assist-store'

const props = defineProps<{
  tab: 'block' | 'data' | 'page' | 'json'
  page: LowCodePage
  protocols: LowCodeProtocol[]
  selectedBlock: LowCodeBlockInstance | null
  selectedProtocol: LowCodeProtocol | null
  /** 数据源解析结果表 */
  sources: Record<string, LowCodeResolvedSource>
  /** 整份页面 JSON（「JSON」页签） */
  pageJson: string
  /** 基座数据 JSON（「页面」页签里单独编辑） */
  baseDataJson: string
  /**
   * 基座数据最近一次的解析错误（空串 = 没问题）。
   *
   * 单独一份而不是并进 `jsonError`：基座数据的编辑器要用它拼出「第几行第几列」
   * 的轻提示（见下方 looseHint），而 `jsonError` 是给「JSON」页签那个整份
   * 页面 JSON 用的，两份混在一起会串台。
   */
  baseDataError?: string
  jsonError: string
  /** 初始化动作实际注入到基座里的数据（运行时） */
  injectedBase: Record<string, unknown>
  /**
   * 「在画布上点选元素」是否处于激活状态。
   *
   * 状态放在 Panel 里（画布要据此切换成点选模式），面板只负责显示与切换，
   * 否则面板和画布各存一份就会出现「面板说在点选、画布已经退出了」。
   */
  picking?: boolean
  /** 页面初始化代码最近一次的报错（空串 = 正常） */
  initCodeError?: string
  /**
   * 页面级 script 外链的加载状态：scriptId → { state, error }。
   *
   * 由 Panel 从 `useExternalScripts` 拿（它会真的往 `<head>` 里插 script），
   * 面板只负责显示。为什么不各页各显示「配了几条」：用户真正想知道的是
   * 「我这条 jQuery 到底加载成功没有」，只有真实加载器知道。
   */
  externalScriptStates?: Record<string, { state: string; error?: string }>
  /**
   * 页面级 CSS 外链的加载状态：styleId → { state, error }。
   *
   * 与 script 那份分开传、分开显示：样式挂掉的表现是「页面看着没变化」，
   * 与脚本挂掉（`$ is not defined`）完全不是一回事，混在一起会误导排查方向。
   */
  externalStyleStates?: Record<string, { state: string; error?: string }>
  /** 初始化代码跑完后写进基座的字段（运行时）—— 让「可用基座字段」把这一层也算上 */
  initCodeBase?: Record<string, unknown>
  /**
   * 模块初始化代码跑完后的基座（运行时，已包含页面代码那一层）。
   *
   * 单列是为了「可用基座字段」不至于漏项：某个 key 可能只由模块代码写出来
   * （页面代码没写过），那时 `initCodeBase` 里没有它，但模块绑定确实能读到。
   */
  blockInitBase?: Record<string, unknown>
  /**
   * 当前选中模块的初始化代码最近一次报错（空串 = 正常）。
   *
   * 与页面级的那个分开传：模块代码写挂了只该在这个模块的面板上报错，
   * 拿页面级那份会把「A 模块的错」显示在 B 模块上。
   */
  blockInitError?: string
  /**
   * 模块初始化代码里 `ctx.var(...)` 写进本模块命名空间的变量（运行时）。
   *
   * 只在编辑器侧有意义：产物里它们由运行时自己维护。这里拿到是为了在事件区
   * 把它们和属性上配的变量排在一起 —— 不然用户写完 `ctx.var('rows', ...)`，
   * 事件里能不能直接用只能靠猜。
   */
  blockInitVars?: Record<string, unknown>
  /**
   * 本页「谁在听哪些事件」：作用域名（模块 id / 页面 `page`）→ 事件名清单。
   *
   * 事件总线最典型的排查问题是「emit 了但没反应」，而用户看不出问题出在
   * 名字打错、还是监听根本没注册。把这份清单摆在代码框下面，
   * 一眼就能确认「我要发的那个名字，到底有没有人在听」。
   */
  busListeners?: Record<string, string[]>
  /**
   * 最近若干次总线发射（来自运行时）。
   *
   * 与 `busListeners` 是一对：前者回答「谁在听」，这里回答「发过什么、命中几个」。
   * 少了这一份，「我点了但没反应」就无法区分「没 emit 出去」和「emit 了没人听」。
   */
  busTrace?: LowCodeBusMeta[]
  /**
   * 当前模块命名空间里的变量**当前值**（属性变量 + `ctx.var()` 写的）。
   *
   * 面板不能自己算：属性变量的值来自「数据源结果 + 取值路径 + 字段映射」，
   * 只有 composable 持有那张结果表。这里只用于绑定自检 ——
   * 用户在绑定时选了「本模块变量」却取不到值，要能立刻看到「这个变量现在是什么」，
   * 否则和「路径写错」长得一模一样。
   */
  blockVarValues?: Record<string, unknown>
}>()

const emit = defineEmits<{
  'update:tab': [tab: 'block' | 'data' | 'page' | 'json']
  /** 修改选中模块的某个属性 */
  prop: [key: string, value: unknown]
  /** 修改选中模块的样式 */
  style: [patch: Record<string, unknown>]
  /** 修改模块备注名 */
  title: [value: string]
  /** 数据源增删改 */
  addSource: [kind: 'http' | 'base']
  updateSource: [id: string, patch: Record<string, unknown>]
  removeSource: [id: string]
  testSource: [id: string]
  /** 页面级修改 */
  pagePatch: [patch: Record<string, unknown>]
  baseDataUpdate: [value: string]
  baseDataApply: []
  jsonUpdate: [value: string]
  jsonApply: []
  /** 初始化动作：新增 / 修改 / 删除 / 立即执行 */
  addInitAction: []
  updateInitAction: [id: string, patch: Partial<LowCodeBaseInitAction>]
  removeInitAction: [id: string]
  runInitActions: []
  /** 页面初始化代码：编辑 / 立即执行 */
  initCodeUpdate: [value: string]
  runInitCode: []
  /** 页面级 script 外链：增删改 / 排序 / 重新加载 */
  addExternalScript: []
  updateExternalScript: [id: string, patch: Partial<LowCodeExternalScript>]
  removeExternalScript: [id: string]
  moveExternalScript: [id: string, direction: -1 | 1]
  reloadExternalScripts: []
  /** 页面级 CSS 外链：增删改 / 排序 / 重新加载 */
  addExternalStyle: []
  updateExternalStyle: [id: string, patch: Partial<LowCodeExternalStyle>]
  removeExternalStyle: [id: string]
  moveExternalStyle: [id: string, direction: -1 | 1]
  reloadExternalStyles: []
  /** 模块初始化代码：编辑 / 立即执行（作用于当前选中模块） */
  blockInitCodeUpdate: [value: string]
  runBlockInitCode: []
  /** 行内字段映射：角色名 → 数据里的真实字段名（传空字符串 = 恢复自动推断） */
  fieldMap: [role: string, field: string]
  /** 一次性写入整套映射（「自动匹配」按钮） */
  fieldMapBulk: [map: Record<string, string>]
  /** 模块数据模式：静态（配置阶段取数、产物内嵌） / 动态（产物里自己请求） */
  dataMode: [mode: LowCodeDataMode]
  /** 事件增删改 */
  addEvent: [draft: { target: string; trigger: LowCodeEventTrigger; code: string }]
  updateEvent: [id: string, patch: Partial<LowCodeBlockEvent>]
  removeEvent: [id: string]
  /** 点选元素模式开关 */
  pickElement: [active: boolean]
  /** 打开「编辑模块源代码」弹窗（仅自定义模块有这个入口） */
  editSource: []
}>()

const { t } = useI18n({ useScope: 'global' })

/** 「页面设置」下的子页签 —— 它们都作用于整页，与选中模块无关 */
const PAGE_TABS = computed(() => [
   { key: 'page' as const, label: t('lowcode.inspectorTabPage') },
  { key: 'data' as const, label: t('lowcode.inspectorTabData') },
  { key: 'json' as const, label: t('lowcode.inspectorTabJson') },
])

/** 当前是不是「页面设置」作用域 */
const isPageScope = computed(() => props.tab !== 'block')

/**
 * 「页面设置」的默认子页签 —— 永远是第一个（页面）。
 *
 * 这里刻意**不记住**上次停留的子页签：之前记忆过一版，结果用户从「JSON」跳到模块改属性、
 * 再点「页面设置」，落到的还是「JSON」，看起来像「点了页面设置却没回到页面」。
 * 「页面设置」是一个固定入口，每次进入都应当回到同一个起点。
 */
const DEFAULT_PAGE_TAB = 'page' as const

/** 切到「页面设置」作用域：一律回到第一个子页签 */
function openPageScope() {
  emit('update:tab', DEFAULT_PAGE_TAB)
}

function openBlockScope() {
  emit('update:tab', 'block')
}

/**
 * 基座数据编辑器下方的轻提示。
 *
 * 有具体解析错误时把行列号一起带出来（`parseLooseJson` 的 error 里就有）：
 * 用户看到「第 3 行第 5 列 缺少值」才知道该改哪里，只写「不是合法 JSON」
 * 会让人去翻整份内容。没有错误时给一句「哪些写法是允许的」，
 * 免得有人以为 `{ a: 1 }` 这种写法面板会拦。
 */
const baseDataHint = computed(() => {
  const error = (props.baseDataError ?? '').trim()
  if (!error) return t('lowcode.baseDataLooseHint')
  return t('lowcode.baseDataParseFailed', { error })
})

const groups = computed(() => props.selectedProtocol?.propsSchema.groups ?? [])

/**
 * 属性绑定时可用的基座字段。
 *
 * 必须把「初始化注入的字段」也算进来：用户先用初始化动作拉了一份主数据，
 * 紧接着就要在模块上按 `orders` 这类 key 绑定，此时底稿 `baseData` 里还是空的。
 * 只列底稿会让提示看起来像"没有可用字段"，用户就不敢填路径了。
 *
 * 初始化代码写入的字段同理（它在动作之前跑，优先级更高）：
 * 「代码里 ctx.set('filters', ...) → 模块绑 filters」是最常见的用法之一。
 */
const baseKeys = computed(() => {
  const keys = new Set([
    ...Object.keys(props.page.baseData ?? {}),
    ...Object.keys(props.initCodeBase ?? {}),
    /**
     * 模块级初始化代码那一层也要算：某个 key 可能只由某个模块的代码写出来
     * （页面代码没写过），但后续模块的绑定确实读得到它。
     */
    ...Object.keys(props.blockInitBase ?? {}),
    ...Object.keys(props.injectedBase ?? {}),
  ])
  return [...keys]
})

/** 初始化动作实际注入出来的顶层 key（运行时，可能和底稿不同） */
const injectedKeys = computed(() => Object.keys(props.injectedBase ?? {}))

/** 初始化动作里有引用 http 数据源的，执行顺序会影响结果，这里给一句提示 */
const hasInitActions = computed(() => (props.page.initActions ?? []).length > 0)

/**
 * 「注入的数据在 JS 里怎么拿」——三行可直接复制的代码。
 *
 * 为什么值得单列：用户配完「接口 → 注入 main2」后，最自然的下一步是写事件去用它，
 * 而此时界面上没有任何线索说明这个名字在代码里长什么样。三个容易踩的点：
 *
 *  1. **页面级读基座**：初始化的 `ctx.page` / 事件的 `ctx.page` 都是基座本身，
 *     所以 `ctx.page.main2` 直接就是那份数据；初始化代码里还能用形参 `page`。
 *     用户常写成 `window.main2`，那是 undefined（注入写在基座对象上，不摊到 window）。
 *  2. **模块级变量**：模块自己的接口数据以形参注入事件（`data`），
 *     按模块隔离的命名空间挂在 `window.__LC_MODULES__[blockId]` 下，
 *     两个模块同名变量互不覆盖 —— 这层 namespace 靠变量名是猜不出来的。
 *  3. **控制台核对**：编辑器里改完注入想确认「到底注进去没有」，
 *     在控制台敲这一行最快，省得来回点。
 *
 * key 取第一个注入字段而不是写死 `main2`：提示要贴着用户实际配的 key，
 * 否则用户会以为那只是个示例、与自己的 key 无关。
 */
const jsPageHint = computed(() => {
  const key = injectedKeys.value[0] || baseKeys.value[0] || 'main2'
  return `ctx.page.${key}`
})

const jsModuleHint = computed(() => {
  const key = injectedKeys.value[0] || baseKeys.value[0] || 'main2'
  return `page.${key}    // 事件的形参 page 就是基座；本模块数据是 data`
})

const jsConsoleHint = computed(() => {
  const key = injectedKeys.value[0] || baseKeys.value[0] || 'main2'
  return `window.__LC_BASE__.${key}    // 产物/预览里是运行中的基座（含注入结果）`
})

const dataSourceOptions = computed(() => props.page.dataSources)

/**
 * 页面上**没被任何模块 / 初始化动作用到**的**接口**。
 *
 * 这类接口不会被请求（编辑器与产物都只算用得到的那些），所以面板必须标出来：
 * 用户看到一个「接口1 / 接口2 / 接口3」的列表，点「刷新数据」后只有接口3 有数据，
 * 不标注的话根本没法解释「为什么另外两个一直是尚未加载」。
 *
 * 只标接口：基座源虽然也没被引用，但它照样在内存里求值（不发请求），
 * 给它贴一个「不参与加载」的标签反而是错的。
 */
const idleSourceIds = computed(() => {
  const idle = unusedSourceIds(props.page)
  return new Set(
    (props.page.dataSources ?? [])
      .filter((source) => source.kind === 'http' && idle.has(source.id))
      .map((source) => source.id),
  )
})

/** 协议声明的默认绑定字段（`data.binding`，列表模块是 `items`） */
const dataBindingHint = computed(() => props.selectedProtocol?.data?.binding ?? '')

/* ------------------------------------------- 属性绑定的默认落点 */

/**
 * 当前**真正绑了数据源的那个数组属性**。
 *
 * 优先认协议声明的 `data.binding`（列表 = `items`）；它没绑或协议没声明时，
 * 退到「第一个 bindable 的 list 字段且已经绑上数据源」的那个属性。
 *
 * 为什么不能只认 `data.binding`：AI 生成的模块把数组挂在 `members` / `items` /
 * `cards` 这类名字上，`data.binding` 偶尔会漏写或写错；只认它的话，用户明明
 * 已经绑了数据源，字段映射区却不出现（下面 `showFieldMap` 直接读这里），
 * 看起来像「绑定没生效」。
 */
const boundArrayProp = computed<{ key: string; entry: LowCodePropValue } | undefined>(() => {
  const block = props.selectedBlock
  if (!block) return undefined
  const boundEntry = (key: string) => {
    const entry = block.props[key]
    return entry && entry.kind === 'binding' ? entry : undefined
  }
  const declared = dataBindingHint.value
  if (declared) {
    const entry = boundEntry(declared)
    if (entry) return { key: declared, entry }
  }
  for (const group of groups.value) {
    for (const [key, field] of Object.entries(group.fields)) {
      if (field.type !== 'list' || !field.bindable) continue
      const entry = boundEntry(key)
      if (entry) return { key, entry }
    }
  }
  return undefined
})

/**
 * 协议声明的那条属性绑定（列表 = `items` 上的 `binding`）。
 *
 * 这里只做**读**：给属性面板里那个「⛓ 绑定数据源」按钮预选数据源用。
 * 之前这里还带着一整套模块级「数据源」下拉（读写同一个 `block.props[binding]`），
 * 与属性里的链条是同一件事的两个入口，已经删掉了：
 *  - `data.binding` 为空时那个下拉点了没反应（`onPrimarySourceChange` 直接 return），
 *    而 `accepts` 非空时区块照样显示，看起来像一个坏掉的控件；
 *  - 两处显示同一个值，用户无法判断哪一处才是"真正生效"的那个。
 */
const primaryBinding = computed(() => boundArrayProp.value?.entry)

/**
 * 属性面板里点「链条」时的预选数据源。
 *
 * 用主绑定上的 sourceId 兜底历史字段：老页面 / AI 生成的页面里可能只有
 * 模块级 `dataSourceId`，点开链条时应当预选到它，而不是预选到第一个数据源。
 */
const blockDefaultSourceId = computed(() => {
  const entry = primaryBinding.value
  if (!entry) return props.selectedBlock?.dataSourceId
  return bindingSourceId(entry, props.selectedBlock?.dataSourceId) || undefined
})

/** 这个模块接受哪几类数据源（显示在「数据」区，原来挂在被删掉的「数据源」区块上） */
const acceptHint = computed(() => {
  const accepts = props.selectedProtocol?.data?.accepts ?? []
  if (!accepts.length) return ''
  return accepts.map((item) => (item === 'http' ? '外部接口' : '页面基座')).join(' / ')
})

/* ------------------------------------------------ 行内字段映射（解决字段名不一致） */

/**
 * 协议声明了「这个模块的行内角色」（主标题 / 副标题 / …）。
 * 只有数组型模块才有，标量模块返回空数组，属性面板据此决定是否显示映射区。
 */
const mapFieldRoles = computed(() => props.selectedProtocol?.data?.mapFields ?? [])

/**
 * 字段映射区是否显示：**只有真的绑了数据源才显示**。
 *
 * 映射的作用是「把接口字段名翻译成模块认识的角色名」（`applyFieldAliases`），
 * 没有绑定、用的是属性里手写的字面量数组时，字段名是用户自己敲的、本来就对得上，
 * 这块区域只会占地方并让人以为「不填就渲染不出来」。故未绑定时整块隐藏。
 *
 * 绑上但数据还没回来（pending / 接口失败）仍然显示：那时映射是有意义的动作，
 * 只是下拉暂时列不出字段名，区块里会给「数据还没回来」的提示。
 */
const showFieldMap = computed(
  () => mapFieldRoles.value.length > 0 && Boolean(boundArrayProp.value),
)

/**
 * 「字段映射」挂在**哪一组属性之后**。
 *
 * 视觉顺序要求：内容 → 字段映射 → 样式 → 数据 → 尺寸与样式。
 * 映射跟着它映射的那个绑定属性走：绑定的数组字段落在哪一组，映射区就接在哪一组
 * 后面（列表 = `items`，在「内容」组里）。
 * 协议没声明 binding 时依次退到「第一个含 bindable 列表字段的组」→ 第一组，
 * 三种情况都不会让映射区掉到「数据 / 尺寸与样式」下面去。
 */
const fieldMapAnchorKey = computed(() => {
  const list = groups.value
  if (!list.length) return ''
  const boundKey = boundArrayProp.value?.key
  if (boundKey) {
    const owner = list.find((group) => group.fields[boundKey])
    if (owner) return owner.key
  }
  const listOwner = list.find((group) =>
    Object.values(group.fields).some((field) => field.bindable && field.type === 'list'),
  )
  return listOwner?.key ?? list[0].key
})

/**
 * 选中模块当前实际拿到的数组 —— 用来列「可选字段名」。
 *
 * 刻意从**绑定求值后的结果**里取（而不是从数据源配置里猜）：
 * 用户完全可能把数组绑在 `items` 之外的属性上，或者用路径切了一段子数组，
 * 只有走一遍和画布相同的求值路径，列出来的字段名才和屏幕上看到的数据一致。
 *
 * 绑定里没有 sourceId 时读基座 —— 基座也要算进来，否则「初始化注入 apps、
 * 列表绑 apps」这个最典型的用法会拿不到字段名，字段映射区就永远提示"先选数据源"。
 */
const selectedRows = computed<unknown[]>(() => {
  const block = props.selectedBlock
  if (!block) return []
  /**
   * 用 `boundArrayProp` 而不是硬读 `protocol.data.binding`：
   * 数组可能挂在 `data.binding` 之外的可绑定列表属性上（AI 生成的模块常见），
   * 那时只认 `data.binding` 会让字段下拉一直是空的 —— 明明画布上有数据。
   */
  const entry = boundArrayProp.value?.entry
  if (!entry) return []
  if (entry.kind === 'literal') return coerceArray(entry.value)
  /** 主绑定读的是本模块变量时，字段名要从那份变量值里取（否则下拉永远是空的） */
  if (isModuleVarBinding(entry)) {
    return coerceArray(moduleVarBindingValue(entry, props.blockVarValues ?? {}))
  }
  const sourceId = bindingSourceId(entry, block.dataSourceId)
  if (!sourceId) {
    /**
     * 基座：优先级与 useLowCodePage.baseSnapshot 一致 ——
     * 初始化代码（最先跑）→ 初始化注入（覆盖同名 key）→ 用户底稿。
     */
    const base = {
      ...(props.page.baseData ?? {}),
      ...(props.initCodeBase ?? {}),
      ...(props.injectedBase ?? {}),
    }
    return coerceArray(getByPath(base, entry.path))
  }
  const result = props.sources[callKeyOf(sourceId, entry.request, block.id)]
  if (!result?.ok) return []
  return coerceArray(getByPath(result.data, entry.path))
})

/** 可选字段名（取第一行）；空数组表示「还拿不到数据」，下拉只保留「自动」 */
const rowKeys = computed(() => rowKeysOf(selectedRows.value))

/**
 * 单个属性绑定的自检结果（显示在绑定面板里）。
 *
 * 求值规则必须和 `useLowCodePage.resolveProp` 完全一致，否则会出现
 * 「这里说 OK、画布上是空的」这种更让人困惑的状态。三条分支对应：
 *  - 绑了数据源但那条源还没解析 → pending；
 *  - 源解析失败 → 直接把错误原文给它；
 *  - 源 OK 但按路径取到 undefined → 这是最容易误判成「没绑上」的情况，
 *    明确写成「路径没命中」，并列出该源当前能取到的字段名。
 */
function bindingSelfCheck(entry: LowCodePropValue | undefined) {
  if (!entry || entry.kind !== 'binding') return undefined
  const block = props.selectedBlock

  /**
   * 读本模块变量：与画布同一个求值函数（`moduleVarBindingValue`），
   * 变量表由 Panel 从 composable 传下来。三种失败要说清是哪一种，
   * 否则用户无法区分「变量还没算出来」和「子路径写错」。
   */
  if (isModuleVarBinding(entry)) {
    const vars = props.blockVarValues ?? {}
    const { name } = splitModuleVarPath(entry.path)
    if (!name) {
      return { text: '还没填变量名（如 articles 或 articles.0.title）', level: 'warn' as const }
    }
    if (!(name in vars)) {
      const known = Object.keys(vars)
      return {
        text: `变量「${name}」在本模块命名空间里不存在${known.length ? `，现有变量：${known.join('、')}` : '，本模块还没有任何变量'}`,
        level: 'error' as const,
      }
    }
    const value = moduleVarBindingValue(entry, vars)
    if (value === undefined || value === null) {
      const target = vars[name]
      const keys = target && typeof target === 'object' && !Array.isArray(target)
        ? Object.keys(target as object)
        : []
      return {
        text: `路径「${entry.path}」没命中${keys.length ? `，变量「${name}」现有字段：${keys.join('、')}` : `（变量「${name}」是数组或空值，没有字段可列）`}`,
        level: 'error' as const,
      }
    }
    return { text: `当前取值：${previewValue(value)}`, level: 'ok' as const }
  }

  const sourceId = bindingSourceId(entry, block?.dataSourceId)

  // 页面基座：与 resolveProp 一致，读 baseData + 初始化代码 + 注入结果的合并
  if (!sourceId) {
    const base = {
      ...(props.page.baseData ?? {}),
      ...(props.initCodeBase ?? {}),
      ...(props.injectedBase ?? {}),
    }
    const value = getByPath(base, entry.path)
    if (value !== undefined && value !== null) {
      return { text: `当前取值：${previewValue(value)}`, level: 'ok' as const }
    }
    const keys = Object.keys(base)
    return {
      text: entry.path
        ? `路径「${entry.path}」在基座里没命中${keys.length ? `，基座现有字段：${keys.join('、')}` : '，基座目前是空的'}`
        : '基座目前是空的（页面的「初始化代码 / 初始化动作」都还没写入数据）',
      level: 'error' as const,
    }
  }

  const result = props.sources[callKeyOf(sourceId, entry.request, block?.id)]
  if (!result) {
    /**
     * 没找到结果时要说清是哪种「没有」：
     *  - 这条绑定配了参数 → 它是**另一次调用**，可能还没发出去；
     *  - 没配参数 → 就是普通的「还没解析」。
     * 混成一句话会让用户以为「我刚填的参数没生效」。
     */
    return hasRequestOverride(entry.request)
      ? { text: '这条绑定带自定义参数，属于独立的一次调用，还没取到结果（点「刷新数据」）', level: 'warn' as const }
      : { text: '该数据源还没解析，点上方工具条的「刷新数据」', level: 'warn' as const }
  }
  if (!result.ok) {
    return { text: `数据源失败：${result.error ?? '未知错误'}`, level: 'error' as const }
  }
  // 数据源自身就没取到东西（典型：基座源的「基座取值路径」写了一个不存在的 key）。
  // 这时绑定路径写对也没用 —— 必须明确指向数据源那一层，否则用户会一直改模块绑定。
  if ((result.data === undefined || result.data === null) && result.notice) {
    const source = props.page.dataSources.find((item) => item.id === sourceId)
    return {
      text: `数据源「${source?.name ?? sourceId}」自身没取到数据：${result.notice}`,
      level: 'error' as const,
    }
  }
  const value = getByPath(result.data, entry.path)
  if (value === undefined || value === null) {
    const keys = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
      ? Object.keys(result.data as object)
      : []
    return {
      text: entry.path
        ? `路径「${entry.path}」没命中${keys.length ? `，该数据源现有字段：${keys.join('、')}` : '，该数据源没有顶层字段可列（可能是数组或空值）'}`
        : '该数据源本身取到的是空值',
      level: 'error' as const,
    }
  }
  return { text: `当前取值：${previewValue(value)}`, level: 'ok' as const }
}

/** 取值预览：长文本截断，对象/数组只报规模，避免把整份数据塞进面板 */
function previewValue(value: unknown): string {
  if (Array.isArray(value)) return `数组（${value.length} 条）`
  if (value && typeof value === 'object') {
    return `对象（${Object.keys(value as object).length} 个字段）`
  }
  const text = String(value)
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

/** 取到几条数据 —— 给映射区一个进度感，也解释「为什么下拉是空的」 */
const rowCount = computed(() => selectedRows.value.length)

function fieldMapValue(role: string): string {
  return props.selectedBlock?.fieldMap?.[role] ?? ''
}

function mappedRoleCount(): number {
  return Object.keys(props.selectedBlock?.fieldMap ?? {}).filter(
    (key) => props.selectedBlock?.fieldMap?.[key],
  ).length
}

/**
 * 按候选词自动匹配一次。
 *
 * 只对**还没配**的角色做猜测，已经手动配过的不动 —— 否则用户精心调过的映射
 * 会被一次误点覆盖掉，而这种覆盖无法撤销（没有 undo）。
 */
function autoMatchFields() {
  const roles = mapFieldRoles.value
    .map((role) => role.key)
    .filter((key) => !props.selectedBlock?.fieldMap?.[key])
  if (!roles.length) return
  const guess = suggestFieldMap(roles, rowKeys.value)
  if (!Object.keys(guess).length) return
  emit('fieldMapBulk', guess)
}

function sourceSummary(source: LowCodeDataSource): string {
  const base =
    source.kind === 'http'
      ? `${source.method} ${source.url || '（未填写地址）'}`
      : `基座路径：${source.path || '（整份基座数据）'}`
  /**
   * 未被引用的接口要在摘要上直接说「不参与加载」。
   *
   * 只有卡片右上角一个「未被使用」徽标不够：用户在列表里扫一眼卡片，
   * 关心的是「这个接口现在会不会发请求」；徽标是状态，摘要才是结论。
   */
  if (idleSourceIds.value.has(source.id)) {
    return `${base} · ${t('lowcode.sourceIdleSummary')}`
  }
  return base
}

/**
 * 初始化动作「常量值」的文本 → 数据。
 *
 * 用 `parseLooseJson` 而不是 `JSON.parse`：这里和「基座数据」是同一类输入，
 * key 不加引号、单引号、尾逗号在浏览器里本来就是合法的写法，写起来更顺手。
 * 解析不了就**原样当字符串**——「我就想注入一段文字」（裸着写 hello）是这里
 * 被支持的用法，直接吞掉输入会让人莫名其妙丢内容。
 */
function parseInitValue(text: string): unknown {
  const source = text ?? ''
  if (!source.trim()) return ''
  const parsed = parseLooseJson(source)
  return parsed.ok ? parsed.value : source
}

/**
 * 数据 → 编辑器里显示的文本。
 *
 * 字符串**原样显示**，不走 `JSON.stringify`：常量值允许任意类型，而
 * `JSON.stringify('[\n  { ... }]')` 会把一段结构化文本压成一行转义字符串 ——
 * 用户看到满屏 `\"`，还以为自己把数据写坏了（而且越失焦越糟）。
 * 原样显示之后，「看着是 JSON 就会按 JSON 注入」，文本说了算。
 */
function formatInitValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

/**
 * 常量值在编辑器里显示什么：优先用户自己敲的原文，对不上才回落到数据。
 *
 * 这是「格式归用户」的唯一实现点。`value` 是结构化数据，`JSON.stringify`
 * 出来的排版不一定等于用户写的排版（紧凑单行会被展开、缩进会被重排、
 * 一段结构化文本甚至会被压成一行转义字符串）—— 每次都按数据重新序列化，
 * 就是「一失焦自动变成一堆混乱 JSON」的来源。
 *
 * 所以提交时把原文一并存进 `valueText`，回显时先把它解析一遍：
 * 解析结果与 `value` 一致才用原文（保证显示的就是真正注入的东西），
 * 不一致说明值从别处改了（JSON 页签应用 / 撤销 / 外部导入），以数据为准。
 */
function initValueText(action: LowCodeBaseInitAction): string {
  const rendered = formatInitValue(action.value)
  const text = action.valueText
  if (typeof text !== 'string') return rendered
  return formatInitValue(parseInitValue(text)) === rendered ? text : rendered
}

function onInitValueUpdate(action: LowCodeBaseInitAction, text: string) {
  const value = parseInitValue(text)
  /*
   * 只在「原文 ≠ 按数据重新序列化的样子」时才留 `valueText`：
   * 排版本来就与数据一致时不必多存一份，免得页面 JSON 里到处是重复内容。
   * 传 undefined 会把旧的那份清掉（`{...action, ...patch}` 会覆盖）。
   */
  const rendered = formatInitValue(value)
  emit('updateInitAction', action.id, { value, valueText: text === rendered ? undefined : text })
}

/**
 * 卡片上展示的那条结果。
 *
 * 优先取「不带参数覆盖」的那次调用（键就是 sourceId）—— 它就是接口的默认调用，
 * 卡片上的「取值路径 / 响应顶层字段」讲的是这一档。
 * 接口只以「带参数」的形式被调用过时（模块全都自己传参），退而展示其中一条，
 * 否则卡片会一直显示「还没取数」，看起来像接口没在工作。
 */
function sourceResult(source: LowCodeDataSource) {
  const direct = props.sources[source.id]
  if (direct) return direct
  return Object.values(props.sources).find((item) => item.sourceId === source.id)
}

/**
 * 「取值路径现在取到什么」用的结果：模块结果优先，没有就退回试跑结果。
 *
 * 退回是必须的：未被任何模块引用的接口不会进入 `props.sources`（不参与全量加载），
 * 用户在卡片上点「试跑」拿到数据后，如果这里仍然读模块结果，
 * 「取值路径」那一行就会一直显示「点下面『试跑』」—— 明明刚点过、结果就在下面。
 *
 * `fromTest` 用来在文案上加「试跑」二字：试跑用的是另一组参数，
 * 不说清的话用户会以为画布上的模块就是按这组参数取数的。
 */
function pathCheckResult(source: LowCodeDataSource): {
  /** 模块结果带 `loading`，试跑结果不带 —— 类型上分开，用时按需判 */
  result?: LowCodeDataSourceResult | LowCodeResolvedSource
  fromTest: boolean
} {
  const moduleResult = sourceResult(source)
  if (moduleResult) return { result: moduleResult, fromTest: false }
  const trial = testResults.value[source.id]
  if (trial) return { result: trial, fromTest: true }
  return { fromTest: false }
}

/**
 * 这条接口被调用了几次（带不同参数的模块各算一次）。
 *
 * 一个接口被 3 个模块用 3 套参数调用时，卡片上必须说清「它现在不是一个请求」，
 * 否则用户改完默认参数发现「有的模块没变」就没法解释了。
 */
function sourceCallCount(source: LowCodeDataSource): number {
  let count = 0
  for (const item of Object.values(props.sources)) {
    if (item.sourceId === source.id) count += 1
  }
  return count
}

/** 该接口在模块里用到的参数集合（去重），供卡片显示「哪些参数在被用」 */
function sourceCallParams(source: LowCodeDataSource): string[] {
  const seen = new Set<string>()
  for (const item of Object.values(props.sources)) {
    if (item.sourceId !== source.id) continue
    for (const param of item.request?.query ?? []) {
      if (param.key) seen.add(`${param.key}=${param.value}`)
    }
  }
  return [...seen]
}

/**
 * 一个结果「响应顶层能填哪些字段」。
 *
 * 优先用 `result.topKeys`（主进程从**完整**响应里算好带上来），只有它缺失时
 * 才退回解析 `result.raw`。这个顺序不能反：
 *  - 响应过大时 `raw` 是截断的，解析必然失败 → 退回解析就会把「能填哪些路径」
 *    这条最关键的提示弄没，而用户此刻正需要它；
 *  - 面板里重复 `JSON.parse` 一份 200KB 的响应，每次重渲染都要跑。
 *
 * 为什么不用 `result.data`：那已经是**按路径切完**的结果，路径写对时它只剩
 * `products` 里面的东西，恰好把「能填 products」这条线索弄丢了。要提示用户
 * 该往路径里填什么，只能回到切之前的响应上找。
 */
function topLevelKeysOf(result?: LowCodeDataSourceResult | LowCodeResolvedSource): string[] {
  if (!result) return []
  if (result.topKeys?.length) return result.topKeys
  const text = (result.raw ?? '').trim()
  if (!text) return []
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.keys(parsed as object)
    }
  } catch {
    // 截断的 / 非 JSON 的响应（HTML / 纯文本）没有顶层字段可列
    return []
  }
  return []
}

/**
 * 每条数据源「路径里能填哪些字段」。
 *
 * 收到 computed 里整体算一遍：卡片是 v-for 渲染的，写在函数里会随每次输入
 * 重新 JSON.parse 一遍原始响应（最大 20k），面板会明显掉帧。
 */
const sourcePathKeys = computed<Record<string, string[]>>(() => {
  const out: Record<string, string[]> = {}
  for (const source of props.page.dataSources) {
    if (source.kind === 'base') {
      out[source.id] = baseKeys.value
      continue
    }
    /**
     * 同样退到试跑结果：未使用的接口点了「试跑」之后，
     * 「响应顶层字段」应当立刻可用，否则报错文案仍然只说「列不出来」。
     */
    const { result } = pathCheckResult(source)
    out[source.id] = result?.ok ? topLevelKeysOf(result) : []
  }
  return out
})

/**
 * 数据源卡片上的「这条路径现在取到了什么」。
 *
 * 与属性面板的 `bindingSelfCheck` 同一套句式，只是这一层看的是**数据源自身**
 * 的结果（已经切过 path）。之前卡片里只有一个没有标签的输入框，用户填完
 * 路径之后唯一的反馈是最下面那行小字，很容易漏看 —— 也就不知道到底改对没有。
 *
 * 整体算成一张表而不是写成函数：卡片在 v-for 里，函数会在每次输入时
 * 对每条数据源各跑一遍（含拼接字段清单），没必要。
 */
const sourcePathStatus = computed<
  Record<string, { text: string; level: 'ok' | 'warn' | 'error' }>
>(() => {
  const out: Record<string, { text: string; level: 'ok' | 'warn' | 'error' }> = {}
  for (const source of props.page.dataSources) {
    const { result, fromTest } = pathCheckResult(source)
    const path = (source.path ?? '').trim()
    /**
     * 前缀：用试跑结果时必须点明来源。
     *
     * 试跑的参数与模块无关，写成一样的「当前取值」会让用户以为画布上那个模块
     * 就是按这组参数取数的；而实际模块可能压根没绑定它。
     */
    const prefix = fromTest ? '试跑' : ''
    if (!result) {
      out[source.id] = idleSourceIds.value.has(source.id)
        ? {
            text: '未被使用，不会自动请求；点下面「试跑」可单独看这条路径取到什么',
            level: 'warn',
          }
        : { text: '还没取数：点下面「试跑」，这里会显示这条路径取到了什么', level: 'warn' }
      continue
    }
    // 试跑结果没有 `loading` 字段：只有模块结果才有请求中这个状态
    if ('loading' in result && result.loading) {
      out[source.id] = { text: '请求中…', level: 'warn' }
      continue
    }
    if (!result.ok) {
      out[source.id] = {
        text: `${prefix ? `${prefix}失败` : '数据源失败'}：${result.error ?? '未知错误'}`,
        level: 'error',
      }
      continue
    }
    const value = result.data
    if (value === undefined || value === null) {
      /**
       * 如实说明「没有 = 路径没命中」还是「接口本身就返回空」：
       * 前者要改路径，后者改了也没用，混成一句话会让用户白改半天。
       */
      if (!path) {
        out[source.id] = {
          text: `${prefix ? `${prefix}结果` : '当前取值'}：整份响应为空（接口没有返回内容）`,
          level: 'error',
        }
        continue
      }
      const keys = sourcePathKeys.value[source.id] ?? []
      const label = source.kind === 'base' ? '基座现有字段' : '响应顶层字段'
      out[source.id] = {
        text: keys.length
          ? `取值路径「${path}」没有命中，${label}：${keys.join('、')}`
          : `取值路径「${path}」没有命中，${label}列不出来（响应不是对象或不是 JSON）`,
        level: 'error',
      }
      continue
    }
    out[source.id] = path
      ? { text: `${prefix ? `${prefix}结果` : '当前取值'}：${previewValue(value)}`, level: 'ok' }
      : {
          // 没填路径时说清「用的是整份」，否则用户以为路径已经生效了
          text: `${prefix ? `${prefix}结果` : '当前取值'}（整份${
            source.kind === 'base' ? '基座数据' : '响应'
          }）：${previewValue(value)}`,
          level: 'ok',
        }
  }
  return out
})

/* ------------------------------------------------------------ 试跑（连通性测试） */

/**
 * 试跑结果按数据源存一份运行时状态。
 *
 * 刻意**不**复用 `props.sources`：那是「画布上模块正在用的数据」。
 * 试跑用的是另一组参数，把结果混进去会让绑定同一接口的模块
 * 突然显示成调试参数的内容 —— 这正是要避免的假象。
 */
const testResults = ref<Record<string, LowCodeDataSourceResult>>({})
const testRunning = ref<Record<string, boolean>>({})

/** 「试跑参数」区域是否展开（记在面板里，避免每次 re-render 又折回去） */
const testOpen = ref<Record<string, boolean>>({})

/**
 * 记住展开状态。
 *
 * 必须显式写回：`:open` 绑的是一个受控值，用户点开之后只要输入一个字
 * （参数表每敲一下都会 emit 新数组 → 父组件重渲染），Vue 就会按 `testOpen`
 * 里那个仍然是 `false` 的值把面板折回去 —— 表现是「填一个字符就收起一次」。
 */
function toggleTestPanel(id: string, open: boolean) {
  testOpen.value = { ...testOpen.value, [id]: open }
}

function testResultOf(source: LowCodeDataSource): LowCodeDataSourceResult | undefined {
  return testResults.value[source.id]
}

function testSummary(source: LowCodeDataSource): string {
  const result = testResultOf(source)
  if (testRunning.value[source.id]) return '请求中…'
  if (!result) return '还没试跑'
  if (!result.ok) return `失败：${result.error ?? '未知错误'}`
  const data = result.data
  if (Array.isArray(data)) return `连通，取到 ${data.length} 条（${result.durationMs}ms）`
  if (data == null) return `连通，但路径没取到内容（${result.durationMs}ms）`
  if (typeof data === 'object') {
    return `连通，对象 ${Object.keys(data as object).length} 字段（${result.durationMs}ms）`
  }
  return `连通：${String(data).slice(0, 30)}（${result.durationMs}ms）`
}

/**
 * 响应体大小，给折叠标题一个「值不值得展开」的判断依据。
 *
 * 展示的是**实际留在结果里的长度**：被截断时这个数字就是上限，
 * 配合旁边的「已截断」标记，用户能分清「接口只回了这么多」和
 * 「我们只留了这么多」。
 */
function rawSizeLabel(raw: string): string {
  if (!raw) return ''
  const chars = raw.length
  if (chars < 1000) return `${chars} 字符`
  return `${(chars / 1024).toFixed(1)} KB`
}

/** 截断上限的可读写法（提示语里要引用它，避免和 `RAW_RESPONSE_LIMIT` 写漂） */
const rawLimitLabel = `${RAW_RESPONSE_LIMIT / 1000}K 字符`

/**
 * JSON 视图的高度。
 *
 * 按行数给高度而不是固定一个值：回 3 个字段的小接口占满 260px 会留下一大片
 * 空白，而回 200 行的列表挤在 260px 里只能滚 —— 两种都很别扭。
 * 上限仍然保留：单个接口展开就顶满整个面板的话，下面的「接口2 / 接口3」
 * 全被推出屏幕，用户反而找不到。
 */
function rawViewerHeight(source: LowCodeDataSource): number {
  const raw = testResultOf(source)?.raw ?? ''
  if (!raw) return 160
  // 粗略按每行 30 字符估行数，够用来决定「小窗还是大窗」
  const lines = Math.min(400, Math.ceil(raw.length / 30) + 2)
  return Math.min(420, Math.max(160, lines * 16 + 20))
}

/**
 * 「完整响应」是否展开。默认展开（试跑的目的就是看响应），
 * 用户手动收起后记住这一条的选择。
 *
 * 必须显式回写，理由与「试跑参数」折叠区相同：`:open` 是受控值，
 * 不回写的话任何一次重渲染都会按初始值把面板折回去。
 */
const rawOpen = ref<Record<string, boolean>>({})

function toggleRawPanel(id: string, open: boolean) {
  rawOpen.value = { ...rawOpen.value, [id]: open }
}

/**
 * 写试跑参数。
 *
 * 与模块覆盖一样，空值整条删掉 —— `testRequest: {}` 留在页面 JSON 里没有意义，
 * 还会让「这个接口有没有配试跑参数」说不清。
 *
 * 判空用 `hasRequestDraft`：用户点「+ 参数」时只是一行**草稿**（参数名还没敲），
 * 用 `hasRequestOverride` 会把它判成空值 → 整条 `testRequest` 删掉 → 刚加的行
 * 立刻消失，看起来就是「按钮没反应」。草稿行留着不影响请求（`paramList` 会跳过空 key）。
 */
function updateTestRequest(id: string, patch: Partial<LowCodeRequestOverride>) {
  const source = props.page.dataSources.find((item) => item.id === id)
  if (!source || source.kind !== 'http') return
  const next: LowCodeRequestOverride = { ...(source.testRequest ?? {}), ...patch }
  if (!next.query?.length) delete next.query
  if (!next.headers?.length) delete next.headers
  if (!next.body?.trim()) delete next.body
  if (!next.method) delete next.method
  emit('updateSource', id, { testRequest: hasRequestDraft(next) ? next : undefined })
}

/** 试跑进度 + 结果回填（由 `LowCodePanel` 在 emit('testSource') 后调用） */
function setTestState(id: string, running: boolean, result?: LowCodeDataSourceResult) {
  testRunning.value = { ...testRunning.value, [id]: running }
  if (result) testResults.value = { ...testResults.value, [id]: result }
}

defineExpose({ setTestState })

function updateHttpSource(source: LowCodeDataSource, key: string, value: unknown) {
  emit('updateSource', source.id, { [key]: value })
}

/**
 * 地址里有多余 `?` 的即时提示（不等试跑）。
 *
 * 这类笔误不会报错、也不会让请求失败，只会让后面的参数凭空消失，
 * 表现成「接口说要 token」——越早提示越省排查时间。
 */
function urlNotice(source: LowCodeDataSource): string | undefined {
  if (source.kind !== 'http') return undefined
  const raw = source.url ?? ''
  if (!raw.includes('?')) return undefined
  const query = raw.slice(raw.indexOf('?') + 1)
  if (!query.includes('?')) return undefined
  return '地址里有多个「?」，请求时只会把第一个当参数分隔符，后面的参数会被吞进上一个参数的值里。'
}

/** 请求头：简单的一行一个 `key: value` 编辑器，够用且不易出错 */
function headerText(source: LowCodeDataSource): string {
  if (source.kind !== 'http') return ''
  return Object.entries(source.headers ?? {})
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n')
}

function commitHeaders(source: LowCodeDataSource, text: string) {
  const headers: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    const key = line.slice(0, index).trim()
    const value = line.slice(index + 1).trim()
    if (key) headers[key] = value
  }
  emit('updateSource', source.id, { headers })
}

/**
 * 「自动刷新」输入框下面的解释。
 *
 * 光写「自动刷新 + 一个 0」没人知道填什么：是秒还是毫秒？填了会不会把接口刷爆？
 * 0 又是什么意思？所以这句随**当前填的值**变化，把「现在实际怎么跑」说清楚，
 * 而不是给一段静态说明。
 */
function refreshHint(source: LowCodeDataSource): string {
  if (source.kind !== 'http') return ''
  const raw = Number(source.refreshInterval ?? 0)
  if (!(raw > 0)) return '0 = 只在页面加载 / 点「刷新数据」时取一次数，之后不再请求。'
  const ms = Math.max(1000, raw)
  const seconds = ms % 1000 === 0 ? String(ms / 1000) : (ms / 1000).toFixed(1)
  const tail =
    ms > raw
      ? `（填的 ${raw} 小于 1 秒，按 1 秒下限执行，避免把接口刷爆）`
      : ''
  const idle = idleSourceIds.value.has(source.id)
    ? '这个接口目前没有任何模块引用，所以即使填了间隔也不会被请求。'
    : '到点重取一次，绑定它的模块跟着重绘；手动「刷新数据」会重新计时。'
  return `每 ${seconds} 秒重新请求一次${tail}。${idle}`
}

/* ------------------------------------------------------- 数据模式（静态 / 动态） */

/** 当前模块的数据模式（老页面缺字段 → static） */
const currentDataMode = computed<LowCodeDataMode>(() => blockDataMode(props.selectedBlock))

/**
 * 数据模式的说明文案。
 *
 * 写成「谁在什么时候算这份数据」而不是「静态 / 动态」两个词，因为这是唯一的区别：
 * 用户经常以为动态=更高级，但动态会丢掉「双击就能打开」这个特性。
 */
const DATA_MODE_HINT: Record<LowCodeDataMode, string> = {
  static: '配置阶段就把数据取回来，预览和导出的 HTML 里数据直接写死在 DOM 上，双击就能看，不依赖接口当时是否可用。',
  dynamic: '只在产物里存取数规则，HTML 打开时（或按刷新间隔）自己去请求接口再渲染。接口挂了页面就是空的，且需要浏览器允许跨域。',
}

function setDataMode(mode: LowCodeDataMode) {
  if (currentDataMode.value === mode) return
  emit('dataMode', mode)
}

/* ---------------------------------------------------------------- 事件 */

/**
 * 该模块声明了哪些全局变量。
 *
 * 只做展示：属性值本身由 `LowCodePropField` 直接写回绑定上。
 * 但这里要汇总一份，因为「哪些名字能直接写」只有把整个模块扫一遍才知道 ——
 * 用户看单个属性的输入框时，不知道别的属性上也挂了变量。
 */
const currentVars = computed(() => blockVars(props.selectedBlock))

/**
 * 本模块的全部变量条目（**不去重**，带属性中文名）。
 *
 * 传给每个属性字段的「已有变量」下拉：变量名在模块内必须唯一，
 * 没有清单用户只能靠记忆，配重了也只在事件区才看得到一句警告。
 * 属性中文名从协议 `propsSchema` 里取 —— 显示 `props.sub` 等于什么都没说。
 */
const moduleVarList = computed<LowCodeBlockVar[]>(() => {
  const titles = new Map<string, string>()
  for (const group of groups.value) {
    for (const [key, schema] of Object.entries(group.fields ?? {})) {
      titles.set(key, schema.title || key)
    }
  }
  return blockVarEntries(props.selectedBlock).map((item) => ({
    ...item,
    propTitle: titles.get(item.propKey) ?? item.propKey,
  }))
})

/** 变量名列表，供「新增事件」时生成注释 */
const blockVarNames = computed(() => currentVars.value.map((item) => item.name))

/**
 * 参数插值 `{{@name}}` 能引用的全部本模块变量名。
 *
 * 两件事必须合并：属性上配的变量（`moduleVarList`）+ 模块初始化代码里
 * `ctx.var()` 写的（`blockInitVars`）。用户在初始化代码里 `ctx.var('picked', …)`
 * 之后，最自然的下一步就是「把这个值带给另一个接口的参数」——
 * 提示里若不列出 `picked`，他会以为 `{{@picked}}` 取不到。
 *
 * 顺序固定为「属性变量在前，代码变量在后」，并按名字去重：
 * 重名时代码那一条在运行时是**胜出**的一方（见 dynamic-runtime 的 setVar），
 * 所以这里保留先出现的那一个不影响取值，只是不让同一名字占两格。
 */
const paramVarNames = computed<string[]>(() => {
  const seen = new Set<string>()
  const names: string[] = []
  for (const item of moduleVarList.value) {
    const name = String(item.name ?? '').trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  for (const name of Object.keys(props.blockInitVars ?? {})) {
    const key = String(name ?? '').trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    names.push(key)
  }
  return names
})

/** 重名的变量名（同名后者覆盖前者，必须提示，否则「改了不生效」无法解释） */
const duplicateVars = computed(() => duplicateVarNames(props.selectedBlock))

/** 模块命名空间路径，显示给用户去控制台里用 */
const varNamespace = computed(() =>
  props.selectedBlock ? moduleNamespacePath(props.selectedBlock.id) : '',
)

/** 代码里取「当前模块 id」的写法（面板提示与默认代码共用同一个常量） */
const moduleIdAccessor = MODULE_ID_ACCESSOR

/**
 * 「复制模块 id」按钮的短暂回显状态：idle → copied / failed，2 秒后自动复原。
 *
 * 分成两态而不是「成功才变」：复制失败（权限被拒、非安全上下文下两条通道都不可用）
 * 原来是完全静默的 —— 用户以为复制成功了，粘到编辑器里才发现还是上一次的内容。
 */
const copyState = ref<'idle' | 'copied' | 'failed'>('idle')
let copiedTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 写剪贴板（模块 id 与数据源 id 共用）。
 *
 * 双通道：`navigator.clipboard` 在 `file://` 页面（打包后的应用就是这样）属于
 * 非安全上下文，会被直接拒绝；退回到 textarea + execCommand 才能真的复制成功。
 * 不复制也不行 —— 模块 id 是 36 位 UUID、数据源 id 是 `source-` + 时间戳，
 * 手抄一遍必然出错。
 *
 * @returns 是否真的写进去了；调用方据此给出「已复制 / 复制失败」的反馈。
 */
async function writeClipboard(text: string): Promise<boolean> {
  let ok = false
  try {
    await navigator.clipboard.writeText(text)
    ok = true
  } catch {
    /* 非安全上下文 / 权限被拒：走下面的兜底 */
  }
  if (!ok) {
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      ok = document.execCommand('copy')
      document.body.removeChild(area)
    } catch {
      ok = false
    }
  }
  return ok
}

/** 复制模块 id（36 位 UUID，手抄必然出错）。 */
async function copyBlockId() {
  const id = props.selectedBlock?.id ?? ''
  if (!id) return
  const ok = await writeClipboard(id)
  copyState.value = ok ? 'copied' : 'failed'
  if (copiedTimer) clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => {
    copyState.value = 'idle'
  }, 2000)
}

/** 按钮文案：默认「复制」/ 成功「已复制」/ 失败「复制失败」 */
const copyButtonLabel = computed(() => {
  if (copyState.value === 'copied') return t('lowcode.blockIdCopied')
  if (copyState.value === 'failed') return t('lowcode.blockIdCopyFailed')
  return t('lowcode.blockIdCopy')
})

/** 悬停提示：成功/失败时给出对应说明，静止时就是按钮用途 */
const copyButtonTitle = computed(() => {
  if (copyState.value === 'copied') return t('lowcode.blockIdCopiedTip')
  if (copyState.value === 'failed') return t('lowcode.blockIdCopyFailedTip')
  return t('lowcode.blockIdCopyTip')
})

/**
 * 「复制数据源 id」的短暂回显状态 —— 按数据源 id 分槽。
 *
 * 为什么不复用上面那一个 `copyState`：数据源是一**列表**，每张卡片都有自己
 * 的复制按钮。共用一个状态时，点第二张卡片的按钮会把第一张卡片的「已复制」
 * 一起点亮 / 一起复原，用户会以为两张都复制了。
 *
 * 写法与模块 id 那套一致（三个状态 + 2 秒复原），因为用户读的是同一串
 * `source-xxx` / UUID，反馈也应当一致。
 */
const sourceCopyState = ref<Record<string, 'copied' | 'failed' | undefined>>({})
const sourceCopyTimers: Record<string, ReturnType<typeof setTimeout> | null> = {}

/**
 * 复制数据源 id。
 *
 * 这个 id 是 `ctx.fetch(id, request)` 的第一个参数 —— 以前只存在于「页面 JSON」
 * 里（`dataSources[].id`），而它是 `source-` 前缀的自动生成串，手抄必然出错，
 * 于是用户最自然的做法是照抄代码片段里的占位串 `'数据源 id'`，运行时报
 * 「数据源不存在」。卡片上直接给出来 + 一键复制，这条路才算通。
 */
async function copySourceId(id: string) {
  if (!id) return
  const ok = await writeClipboard(id)
  sourceCopyState.value = { ...sourceCopyState.value, [id]: ok ? 'copied' : 'failed' }
  const timer = sourceCopyTimers[id]
  if (timer) clearTimeout(timer)
  sourceCopyTimers[id] = setTimeout(() => {
    sourceCopyState.value = { ...sourceCopyState.value, [id]: undefined }
  }, 2000)
}

/** 数据源复制按钮文案（与模块 id 同一套三种状态） */
function sourceCopyLabel(id: string): string {
  const state = sourceCopyState.value[id]
  if (state === 'copied') return t('lowcode.blockIdCopied')
  if (state === 'failed') return t('lowcode.blockIdCopyFailed')
  return t('lowcode.sourceIdCopy')
}

/** 数据源复制按钮悬停提示 */
function sourceCopyTitle(id: string): string {
  const state = sourceCopyState.value[id]
  if (state === 'copied') return t('lowcode.blockIdCopiedTip')
  if (state === 'failed') return t('lowcode.blockIdCopyFailedTip')
  return t('lowcode.sourceIdCopyTip')
}

/**
 * 事件代码里的可用变量清单（不是代码，是提示条上的一行 chips）。
 *
 * 与 `defaultEventCode` 里的注释保持一致：两处都是「你现在能用什么」，
 * 一处给新建时看，一处给改代码时看。
 */
const availableVarChips = computed(() => {
  const chips: Array<{
    name: string
    title: string
    builtin: boolean
    /** 来自模块初始化代码的 `ctx.var(...)`（不是属性上配的） */
    fromCode?: boolean
    /** 值的简短预览（hover 时看） */
    sample?: string
  }> = RESERVED_VARS.map(
    (name) => ({
      name,
      title:
        name === 'data'
          ? t('lowcode.eventVarsBuiltinData')
          : t('lowcode.eventVarsBuiltinPage'),
      builtin: true,
    }),
  )
  for (const item of currentVars.value) {
    chips.push({
      name: item.name,
      title: t('lowcode.eventVarsUser', {
        origin: item.sourceId
          ? t('lowcode.eventVarsUserSource')
          : t('lowcode.eventVarsUserBase'),
        path: item.path ? ` 的 ${item.path}` : t('lowcode.eventVarsWhole'),
        prop: item.propKey,
      }),
      builtin: false,
    })
  }
  /**
   * 模块初始化代码里 `ctx.var(...)` 写的变量排最后。
   *
   * 它们和属性变量同属「本模块命名空间」，但来源不同（一个是配置、一个是代码），
   * 用 `code` 标记好让面板能给出不同的 title —— 用户看到重名时才知道是谁覆盖了谁。
   * 与属性变量重名时以**代码**为准（见 dynamic-runtime 的 setVar），所以这里
   * 用 Map 去重、代码那一条覆盖掉属性那一条的展示位。
   */
  for (const [name, value] of Object.entries(props.blockInitVars ?? {})) {
    const existing = chips.findIndex((chip) => chip.name === name && !chip.builtin)
    const chip = {
      name,
      title: t('lowcode.eventVarsFromCode', { path: varNamespace.value }),
      builtin: false,
      fromCode: true,
      sample: sampleOf(value),
    }
    if (existing >= 0) chips.splice(existing, 1)
    chips.push(chip)
  }
  return chips
})

/** 一段变量值的简短预览（提示条 hover 用；太长的数组只给条数） */
function sampleOf(value: unknown): string {
  if (Array.isArray(value)) return `数组（${value.length} 条）`
  if (value == null) return String(value)
  if (typeof value === 'object') return '对象'
  return String(value)
}

/** 本模块初始化代码里 `ctx.var()` 注入的变量名（按出现顺序） */
const codeVarNames = computed(() => Object.keys(props.blockInitVars ?? {}))

/**
 * 本模块当前注册的事件监听（`ctx.on` 写在哪，这里就列哪个）。
 *
 * 为什么值得单独显示：`ctx.on` 写在模块初始化代码里 vs 写在事件里，效果完全不同 ——
 * 前者启动时注册一次，后者点一次多一个。用户看不出这个差别，但「点的是一次、
 * 效果翻倍」正是后者的必然结果。有了这份清单，至少能确认「我到底注册上了没有」。
 */
const blockListeners = computed(() => {
  const id = props.selectedBlock?.id
  if (!id) return []
  return props.busListeners?.[id] ?? []
})

/**
 * 全页的监听总览：谁在听什么。
 *
 * 只显示「有监听」的作用域：一页可能有十几个模块，把空的也列出来等于没有信息。
 * 模块 id 换成人话（备注名），因为用户认得的是「标题」「列表」，不是 UUID。
 */
const busOverview = computed(() => {
  const all = props.busListeners ?? {}
  const rows: Array<{ owner: string; label: string; names: string[]; self: boolean }> = []
  for (const [owner, names] of Object.entries(all)) {
    if (!names.length) continue
    const isPage = owner === 'page'
    const block = (props.page.blocks ?? []).find((item) => item.id === owner)
    rows.push({
      owner,
      label: isPage ? t('lowcode.busPageOwner') : (block?.title || owner.slice(0, 8)),
      names,
      self: !isPage && owner === props.selectedBlock?.id,
    })
  }
  /** 页面排最前（它是最"全局"的那个），其余按页面里的模块顺序 */
  return rows.sort((a, b) => {
    if (a.owner === 'page') return -1
    if (b.owner === 'page') return 1
    return 0
  })
})

/**
 * 本模块代码里**静态**写了哪些 emit / on（读代码，不是读运行时）。
 *
 * 与 `blockListeners` 互补：那个是「运行时真的注册上了什么」，这个是「代码里想干什么」。
 * 两者不一致就是线索 —— 代码里有 `ctx.on('x')` 但运行时清单没有，说明那段代码
 * 根本没跑到（写在 if 里、或者模块代码报错中断了）。
 */
const blockNames = computed(() => blockBusNames(props.selectedBlock))

/**
 * 「发射了但没人听」的清单 —— emit 名字打错的唯一确定证据。
 *
 * 判定同时看静态代码与运行时清单（见 `shared/lowcode/scan.ts` 的注释）：
 * 只比静态会漏掉 for 循环 / 动态名字注册的监听，只比运行时则要求用户
 * 先真的点到那一次发射，而名字打错的代码往往一次都跑不到。
 */
const deadEmits = computed(() => deadEmitNames(props.page, props.busListeners ?? {}))

/**
 * 本模块「发射了但没人听」的名字。
 *
 * 从整页结果里筛出「发射方包含本模块」的那些：名字打错时要改的是**发射处**，
 * 所以站在模块面板上就该看到「我这儿发了一个没人接的名字」，
 * 而不是让用户在页面的总览里自己去找自己那一行。
 *
 * 按 `blockIds` 精确匹配，不按备注名 —— 备注名可以重复（两个模块都叫「标题」），
 * 且事件标签是「备注名 · 点击」，与备注名本身并不相等，用 `includes` 永远匹配不上。
 */
const blockDeadEmits = computed(() => {
  const block = props.selectedBlock
  if (!block) return [] as string[]
  return deadEmits.value
    .filter((item) => item.blockIds.includes(block.id))
    .map((item) => item.name)
})

/**
 * 事件代码里注册监听的风险项。
 *
 * `ctx.on` 写在事件里，每触发一次就多注册一个监听器 —— 症状是「第一次对、
 * 第二次效果翻倍」，代码看起来毫无问题。这是总线上最难自查的一类错误，
 * 所以在面板上单独点名。
 */
const onRisks = computed(() => eventOnRisks(props.page))

/**
 * 发射历史（最近的在上）。
 *
 * 倒序是刻意的：用户刚点了某个东西、想知道「刚才发了什么」，最新那条
 * 在可视区第一行，不用滚到列表底部。
 */
const traceRows = computed(() => {
  const trace = [...(props.busTrace ?? [])].reverse()
  return trace.map((item) => ({
    ...item,
    time: formatClock(item.at),
    fromLabel: item.from
      ? ((props.page.blocks ?? []).find((block) => block.id === item.from?.id)?.title
        || item.from.title
        || item.from.id.slice(0, 8))
      : t('lowcode.busPageOwner'),
    /** 命中 0 个是「没人听」的硬证据，单独标红 */
    none: (item.listeners ?? 0) === 0,
  }))
})

/**
 * 页面级初始化代码是否为空 —— 只用来决定「还没有发射记录」这句提示要不要出现。
 *
 * 没有页面代码、也没有任何监听时，这块提示对用户没有意义（页面刚开始配），
 * 所以条件是 `页面代码 || 有监听`，而不是无条件显示。
 */
const pageHasInitCode = computed(() => hasInitCode(props.page))

/* --------------------------------------------------- 页面 script 外链 */

/** 页面配的全部外链（含停用的）—— 面板列表按原顺序展示，方便看加载次序 */
const externalScripts = computed<LowCodeExternalScript[]>(() => pageExternalScripts(props.page))

/** 真正会加载的那几条（停用 / 空地址不算） */
const activeScripts = computed(() => activeExternalScripts(props.page))

/** 同一条地址配了两次：后一条会覆盖前一条对全局的初始化，几乎一定是笔误 */
const duplicatedScriptSrc = computed(() => {
  const seen = new Map<string, number>()
  for (const item of activeScripts.value) seen.set(item.src, (seen.get(item.src) ?? 0) + 1)
  return new Set([...seen.entries()].filter(([, count]) => count > 1).map(([src]) => src))
})

/** 某条外链的加载状态文案（面板上紧贴那一行显示） */
function scriptStatusText(id: string): string {
  const state = props.externalScriptStates?.[id]
  if (!state) return ''
  if (state.state === 'loading') return t('lowcode.externalScriptLoading')
  if (state.state === 'ready') return t('lowcode.externalScriptReady')
  if (state.state === 'error') return state.error || t('lowcode.externalScriptFailed')
  return ''
}

function scriptStatusClass(id: string): string {
  const state = props.externalScriptStates?.[id]
  if (!state) return ''
  return `is-${state.state}`
}

/**
 * 地址形态提示（不是错误，只是「这么写大概加载不到」）。
 *
 * 分两档：空地址只是「还没填」——灰色；地址重复 / 不是 URL 形态才可能是配错 —— 橙色。
 * 混成一档的话，用户刚点「+ 外链」看到一片橙色告警，会以为面板出问题了。
 */
function scriptHintOf(item: LowCodeExternalScript): { text: string; warn: boolean } | null {
  const src = (item.src ?? '').trim()
  if (!src) return { text: t('lowcode.externalScriptMissingHint'), warn: false }
  if (duplicatedScriptSrc.value.has(src)) {
    return { text: t('lowcode.externalScriptDuplicate'), warn: true }
  }
  const hint = externalScriptHint(src)
  return hint ? { text: hint, warn: true } : null
}

/* --------------------------------------------------- 页面 CSS 外链 */

/** 页面配的全部样式表外链（含停用的）—— 面板列表按原顺序展示，方便看层叠次序 */
const externalStyles = computed<LowCodeExternalStyle[]>(() => pageExternalStyles(props.page))

/** 真正会插入的那几条（停用 / 空地址不算） */
const activeStyles = computed(() => activeExternalStyles(props.page))

/** 同一条地址配了两次：后一条必然覆盖前一条，几乎一定是笔误 */
const duplicatedStyleHref = computed(() => {
  const seen = new Map<string, number>()
  for (const item of activeStyles.value) seen.set(item.href, (seen.get(item.href) ?? 0) + 1)
  return new Set([...seen.entries()].filter(([, count]) => count > 1).map(([href]) => href))
})

/** 某条样式表的加载状态文案 */
function styleStatusText(id: string): string {
  const state = props.externalStyleStates?.[id]
  if (!state) return ''
  if (state.state === 'loading') return t('lowcode.externalStyleLoading')
  if (state.state === 'ready') return t('lowcode.externalStyleReady')
  if (state.state === 'error') return state.error || t('lowcode.externalStyleFailed')
  return ''
}

function styleStatusClass(id: string): string {
  const state = props.externalStyleStates?.[id]
  if (!state) return ''
  return `is-${state.state}`
}

/** 与 script 那边同一套两档逻辑：空地址灰色、重复 / 形态不对橙色 */
function styleHintOf(item: LowCodeExternalStyle): { text: string; warn: boolean } | null {
  const href = (item.href ?? '').trim()
  if (!href) return { text: t('lowcode.externalStyleMissingHint'), warn: false }
  if (duplicatedStyleHref.value.has(href)) {
    return { text: t('lowcode.externalStyleDuplicate'), warn: true }
  }
  const hint = externalStyleHint(href)
  return hint ? { text: hint, warn: true } : null
}

/**
 * 某条事件的代码里注册了哪些监听（就地告警用）。
 *
 * 直接复用共享扫描器，不另写判断：面板上的汇总与事件上的就地提示
 * 必须出自同一套判定，否则会出现「上面说有风险、这条事件上却什么都没写」。
 */
function eventOnRiskNames(event: { code?: string }): string[] {
  const scan = scanBusCalls(event.code ?? '')
  if (!scan.hasRegister) return []
  return scan.listens
}

/** 毫秒 → HH:MM:SS（只看相对先后，不带日期以免一行太长） */
function formatClock(at: number): string {
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * `ctx.setProp()` 能直接用的名字。
 *
 * 属性 key（sub）与该属性上配的全局变量名（titleMain）是等价的两种写法，
 * 但用户眼睛看到的是后者。把两个名字都列出来，比只在文档里解释更有效 ——
 * 之前的表现是「照着自己看到的名字写，静默无效且不报错」。
 */
const setPropNames = computed(() => {
  const block = props.selectedBlock
  if (!block) return []
  const names: string[] = []
  for (const key of Object.keys(block.props ?? {})) {
    names.push(key)
    const raw = (block.props[key] as { global?: string } | undefined)?.global?.trim()
    if (raw) {
      const alias = normalizeVarName(raw)
      if (alias && alias !== key) names.push(alias)
    }
  }
  return names
})

/** 编辑某条事件的代码时，规范化后的变量名（提示条用） */
function varNameOf(raw: string): string {
  return normalizeVarName(raw)
}

/** 该模块可绑定的元素目录（内置模板查表 / AI 模块自带的 elements） */
const elementCatalogue = computed(() => elementsOf(props.selectedProtocol))

/** HTML 模板模块没有目录，只能手写选择器 */
const isHtmlEngine = computed(() => props.selectedProtocol?.render.engine === 'html')

const blockEvents = computed<LowCodeBlockEvent[]>(() => props.selectedBlock?.events ?? [])

const eventTargetPlaceholder = computed(() => eventTargetHint(props.selectedProtocol) || '元素 key 或 CSS 选择器')

/**
 * 新增一条事件。
 *
 * 默认目标取目录里第一个「非按行」元素 —— 大多数场景是点标题 / 点整块，
 * 而不是点列表里某一行的某一个字。目录为空时留空，让用户自己填选择器。
 *
 * 代码骨架里把该模块已配好的全局变量名列出来：用户刚在「数据」区配完
 * `articles`，紧接着新增事件就该看到它可用，否则还会去猜 `ctx.data` 的路径。
 */
function addEvent(trigger: LowCodeEventTrigger = 'click') {
  const target = isHtmlEngine.value ? '' : defaultEventTargetKey(elementCatalogue.value)
  emit('addEvent', {
    target,
    trigger,
    code: defaultEventCode(trigger, blockVarNames.value),
  })
}

function eventTargetOptions(event: LowCodeBlockEvent) {
  const options = [...elementCatalogue.value]
  // 手工写过的选择器不在目录里，也要能回显出来，否则下拉框会显示成空白
  if (event.target && !options.some((item) => item.key === event.target)) {
    options.unshift({ key: event.target, title: `${event.target}（自定义）` })
  }
  return options
}

/** 某条事件的代码是否为空（空代码不注入产物，也不花钱编译） */
function eventCodeEmpty(event: LowCodeBlockEvent): boolean {
  return !(event.code ?? '').trim()
}

/** 该事件的目标是否「按行」—— 是的话提示可以用 ctx.row */
function eventPerRow(event: LowCodeBlockEvent): boolean {
  return Boolean(elementCatalogue.value.find((item) => item.key === event.target)?.perRow)
}

/**
 * 放大态浮层标题用的文案：「点击 · 副标题」。
 *
 * 放大之后整屏只剩代码，很容易忘了自己在改哪一条 —— 事件面板里一个模块
 * 可以有好几条事件，它们长得一模一样。标题用「触发方式 · 元素名」，
 * 与面板里卡片上的两个下拉正好对应，回看时一眼能对上。
 */
function eventEditorLabel(event: LowCodeBlockEvent): string {
  const trigger = event.trigger === 'hover' ? t('lowcode.eventHover') : t('lowcode.eventClick')
  const target = elementCatalogue.value.find((item) => item.key === event.target)?.title
    || event.target
  return `${trigger} · ${target}`
}

/**
 * 「AI 助手」对话记录的存储 key。
 *
 * 维度是**页面 + 模块**：同一个模块的初始化代码与事件共用一个 key
 * （一个模块同一时间只保留一条记录，靠每轮的 `label` 标注它当时改的是哪一段），
 * 页面初始化代码单占一条。模块被删 / 页面被删时的清理见 LowCodePanel。
 */
const blockAssistStorageKey = computed(() => {
  const block = props.selectedBlock
  if (!block) return ''
  return blockAssistKey(props.page.id, block.id)
})

const pageAssistStorageKey = computed(() => pageAssistKey(props.page.id))

/** 点选模式（状态由 Panel 持有） */
const picking = computed(() => Boolean(props.picking))

/**
 * 该模块是否「有数据可取」。
 *
 * 决定「数据」区里显示静态/动态开关还是显示一句说明：标题、分割线这类模块
 * 既没有数据源也没有可绑定属性，给它一个静态/动态开关只会让人疑惑
 * 「这个也要取数？」。区块本身仍然保留 —— 每个模块都有「数据」这件事要一致，
 * 但内容必须诚实。
 */
const hasBindableData = computed(() => {
  if ((props.selectedProtocol?.data?.accepts ?? []).length) return true
  for (const group of groups.value) {
    for (const field of Object.values(group.fields)) {
      if (field.bindable) return true
    }
  }
  return false
})
</script>

<template>
  <aside class="lc-inspector">
    <!--
      一级：作用域切换。
      「模块属性」改的是画布上选中的那一个模块，「页面设置」改的是整页（数据源/样式/JSON）。
      做成一个分段控件而不是并排页签，是为了让「这两者不是同级页签」这件事在视觉上就成立。
    -->
    <div class="lc-scope" role="tablist">
      <button
        type="button"
        class="lc-scope-btn"
        :class="{ active: !isPageScope }"
        @click="openBlockScope"
      >
        <span class="lc-scope-label">{{ t('lowcode.inspectorScopeBlock') }}</span>
        <span class="lc-scope-meta">
          {{ selectedBlock ? (selectedBlock.title || selectedProtocol?.name || '') : t('lowcode.inspectorScopeNone') }}
        </span>
      </button>
      <button
        type="button"
        class="lc-scope-btn"
        :class="{ active: isPageScope }"
        @click="openPageScope"
      >
        <span class="lc-scope-label">{{ t('lowcode.inspectorScopePage') }}</span>
        <span class="lc-scope-meta">
          {{ t('lowcode.inspectorScopePageMeta', { count: page.blocks.length }) }}
        </span>
      </button>
    </div>

    <!-- 二级：只在「页面设置」作用域下出现 -->
    <nav v-if="isPageScope" class="lc-tabs">
      <button
        v-for="item in PAGE_TABS"
        :key="item.key"
        type="button"
        class="lc-tab"
        :class="{ active: tab === item.key }"
        @click="emit('update:tab', item.key)"
      >
        {{ item.label }}
      </button>
    </nav>

    <!-- JSON 页签下正文改成「撑满」布局：编辑框吃掉剩余高度，自己内部滚动 -->
    <div class="lc-inspector-body" :class="{ 'is-json': tab === 'json' }">
      <!-- ============ 模块属性 ============ -->
      <template v-if="tab === 'block'">
        <div v-if="!selectedBlock || !selectedProtocol" class="lc-placeholder">
          <span aria-hidden="true">◧</span>
          <p>{{ t('lowcode.selectBlockHint') }}</p>
          <button type="button" class="lc-mini-action" @click="openPageScope">
            {{ t('lowcode.gotoPageSettings') }}
          </button>
        </div>

        <template v-else>
          <section class="lc-section">
            <div class="lc-section-title-row">
              <div class="lc-section-title">{{ selectedProtocol.name }}</div>
              <!--
                自定义模块标记：只在「模块属性」顶部出现一次。
                与画布徽标同一个判断（`builtin === true` 才是内置），两处口径必须一致，
                否则会出现「画布上说是自定义、右栏没有编辑入口」的错位。
              -->
              <span v-if="!selectedProtocol.builtin" class="lc-custom-tag">自定义模块</span>
            </div>
            <p v-if="selectedProtocol.description" class="lc-section-desc">
              {{ selectedProtocol.description }}
            </p>
            <label class="lc-inline-field">
              <span>备注名</span>
              <input
                type="text"
                :value="selectedBlock.title"
                @input="emit('title', ($event.target as HTMLInputElement).value)"
              />
            </label>
            <!--
              模块 id：运行时才知道的标识，但用户写代码（事件 / 模块初始化代码 /
              控制台）时经常需要它 —— 挂在 window.__LC_MODULES__ 下按它分命名空间。
              不给的话只有两个结果：去 JSON 页签里翻 UUID，或者干脆不写（于是变量
              写到别的模块上）。所以直接展示 + 一键复制 + 一行动态取法。
            -->
            <div class="lc-block-id">
              <div class="lc-block-id-head">
                <span class="lc-block-id-label">{{ t('lowcode.blockIdLabel') }}</span>
                <button
                  type="button"
                  class="lc-block-id-copy"
                  :class="{ 'is-copied': copyState === 'copied', 'is-failed': copyState === 'failed' }"
                  :title="copyButtonTitle"
                  @click="copyBlockId"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <template v-if="copyState === 'copied'">
                      <path
                        d="M3.4 8.4 6.4 11.4 12.6 4.6"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.7"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </template>
                    <template v-else-if="copyState === 'failed'">
                      <path
                        d="M8 3.6v5.2"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.7"
                        stroke-linecap="round"
                      />
                      <circle cx="8" cy="12.1" r="0.95" fill="currentColor" />
                    </template>
                    <template v-else>
                      <rect
                        x="5.4"
                        y="5.4"
                        width="7.2"
                        height="7.2"
                        rx="1.5"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.3"
                      />
                      <path
                        d="M10.6 3.4H4.6a1.6 1.6 0 0 0-1.6 1.6v6"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.3"
                        stroke-linecap="round"
                      />
                    </template>
                  </svg>
                  <span>{{ copyButtonLabel }}</span>
                </button>
              </div>
              <code class="lc-block-id-value">{{ selectedBlock.id }}</code>
              <p class="lc-block-id-hint">
                {{ t('lowcode.blockIdHint', { accessor: moduleIdAccessor, path: varNamespace }) }}
              </p>
            </div>
          </section>

          <!--
            编辑模块源代码：只在自定义模块上出现，且位置**在所有属性组之上**。
            放在这里而不是沉到面板底部，是因为它改的是「这个模块本身」——与下面的
            「内容 / 样式」是父子关系，沉到底部会被读成「与事件同级的一个附加功能」。
          -->
          <section v-if="!selectedProtocol.builtin" class="lc-section lc-source-entry">
            <div class="lc-section-head">
              <span class="lc-section-title">编辑模块源代码</span>
              <span class="lc-source-badge">JSON</span>
            </div>
            <p class="lc-section-desc">
              打开当前模块的协议源码，可直接二次编辑：改模板、加属性、换分类。
              保存后页面里所有用到它的模块会立刻重绘，已填的属性值不会丢。
            </p>
            <button
              type="button"
              class="lc-source-open"
              @click="emit('editSource')"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M6 3.2 2.4 8 6 12.8M10 3.2 13.6 8 10 12.8"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.3"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
              编辑模块源代码
            </button>
          </section>

          <!--
            动态属性组。
            字段映射紧跟在**承载绑定属性的那一组**后面（列表 = 「内容」组的 items 之后），
            而不是排在「数据」下面 —— 它改的是这一组里那一列的取用，离得远就没有关联感。
          -->
          <template v-for="group in groups" :key="group.key">
            <section class="lc-section">
              <div class="lc-section-title">{{ group.title }}</div>
              <div class="lc-fields">
                <LowCodePropField
                  v-for="(schema, key) in group.fields"
                  :key="key"
                  :field-key="key"
                  :schema="schema"
                  :model-value="selectedBlock.props[key]"
                  :data-sources="dataSourceOptions"
                  :default-source-id="blockDefaultSourceId"
                  :base-keys="baseKeys"
                  :block-id="selectedBlock.id"
                  :module-vars="moduleVarList"
                  :param-var-names="paramVarNames"
                  :binding-status="bindingSelfCheck(selectedBlock.props[key])"
                  @update:model-value="emit('prop', key, $event)"
                />
              </div>
            </section>

            <!--
              字段映射：接口字段名和模块期望的不一样时，用它对齐。
              选项直接来自「当前取到的那一行」的真实字段名，所以用户不需要知道
              title / type_name 这些名字该怎么填 —— 看到什么就选什么。
              未绑数据源时整块不显示（见 showFieldMap）。
            -->
            <section
              v-if="showFieldMap && group.key === fieldMapAnchorKey"
              class="lc-section"
            >
              <div class="lc-section-head">
                <span class="lc-section-title">{{ t('lowcode.fieldMap') }}</span>
                <div class="lc-section-actions">
                  <span v-if="mappedRoleCount()" class="lc-source-kind is-base">
                    {{ t('lowcode.fieldMapMapped', { count: mappedRoleCount() }) }}
                  </span>
                  <button
                    v-if="rowKeys.length"
                    type="button"
                    class="lc-mini-action"
                    :title="t('lowcode.fieldMapAutoMatchTip')"
                    @click="autoMatchFields"
                  >
                    {{ t('lowcode.fieldMapAutoMatch') }}
                  </button>
                </div>
              </div>
              <p class="lc-section-desc">
                {{ t('lowcode.fieldMapDesc') }}
                <template v-if="rowCount">{{ t('lowcode.fieldMapKeys', { count: rowCount, keys: rowKeys.join('、') }) }}</template>
                <template v-else>{{ t('lowcode.fieldMapNeedSource') }}</template>
              </p>
              <div class="lc-fields">
                <label v-for="role in mapFieldRoles" :key="role.key" class="lc-inline-field">
                  <span>{{ role.title }}</span>
                  <select
                    :value="fieldMapValue(role.key)"
                    @change="emit('fieldMap', role.key, ($event.target as HTMLSelectElement).value)"
                  >
                    <option value="">{{ t('lowcode.fieldMapAuto', { hints: rowFieldHint(role.key) }) }}</option>
                    <option v-for="key in rowKeys" :key="key" :value="key">{{ key }}</option>
                  </select>
                </label>
              </div>
              <p v-if="!rowKeys.length" class="lc-section-desc">
                {{ t('lowcode.fieldMapEmptyHint') }}
              </p>
            </section>
          </template>

          <!--
            数据（静态 / 动态）。
            这是「什么时候取数」的开关：数据源说「从哪取」，这里说「谁来取、什么时候取」。
            原来下面还有一整块「数据源」下拉，与属性里的「⛓ 绑定数据源」读写同一份
            `block.props[data.binding]`，已删掉（两处显示同一个值只会让人分不清哪个生效）。
            这里保留它独有的两条信息：这个模块接受哪几类数据源、期望的数据形状。
          -->
          <section class="lc-section">
            <div class="lc-section-head">
              <span class="lc-section-title">{{ t('lowcode.blockData') }}</span>
              <span
                v-if="hasBindableData"
                class="lc-source-kind"
                :class="currentDataMode === 'dynamic' ? 'is-base' : 'is-http'"
              >
                {{ currentDataMode === 'dynamic' ? t('lowcode.dataModeDynamic') : t('lowcode.dataModeStatic') }}
              </span>
              <span v-else class="lc-source-kind">{{ t('lowcode.dataModeFixed') }}</span>
            </div>
            <template v-if="hasBindableData">
              <div class="lc-mode-switch" role="radiogroup">
                <button
                  type="button"
                  class="lc-mode-btn"
                  :class="{ active: currentDataMode === 'static' }"
                  role="radio"
                  :aria-checked="currentDataMode === 'static'"
                  @click="setDataMode('static')"
                >
                  <strong>{{ t('lowcode.dataModeStatic') }}</strong>
                  <em>{{ t('lowcode.dataModeStaticHint') }}</em>
                </button>
                <button
                  type="button"
                  class="lc-mode-btn"
                  :class="{ active: currentDataMode === 'dynamic' }"
                  role="radio"
                  :aria-checked="currentDataMode === 'dynamic'"
                  @click="setDataMode('dynamic')"
                >
                  <strong>{{ t('lowcode.dataModeDynamic') }}</strong>
                  <em>{{ t('lowcode.dataModeDynamicHint') }}</em>
                </button>
              </div>
              <p class="lc-section-desc">{{ DATA_MODE_HINT[currentDataMode] }}</p>

              <!--
                数据源怎么接：指向属性面板里那个「⛓」按钮，而不是再放一个同样的下拉。
                没有 `data.binding` 的模块也要能读这句（用户可能把数组绑在别的属性上），
                所以只在协议确实声明了 binding 时才点名属性。
              -->
              <p v-if="acceptHint" class="lc-section-desc">
                可接受：{{ acceptHint }}
                <template v-if="dataBindingHint">
                  ，绑到属性 <code>{{ dataBindingHint }}</code> 右侧的 ⛓ 按钮
                </template>
              </p>
              <p v-if="selectedProtocol.data?.shape" class="lc-section-desc">
                数据形状：{{ selectedProtocol.data.shape }}
              </p>
            </template>
            <p v-else class="lc-section-desc is-faint">
              {{ t('lowcode.dataModeFixedHint') }}
            </p>
          </section>

          <!-- 尺寸与样式 -->
          <section class="lc-section">
            <div class="lc-section-title">{{ t('lowcode.blockStyle') }}</div>
            <div class="lc-fields">
              <label class="lc-inline-field">
                <span>宽度</span>
                <select
                  :value="selectedBlock.style.width"
                  @change="emit('style', { width: ($event.target as HTMLSelectElement).value })"
                >
                  <option value="full">整行</option>
                  <option value="half">半栏</option>
                  <option value="third">三分之一</option>
                </select>
              </label>
              <label class="lc-inline-field">
                <span>对齐</span>
                <select
                  :value="selectedBlock.style.align"
                  @change="emit('style', { align: ($event.target as HTMLSelectElement).value })"
                >
                  <option value="left">左对齐</option>
                  <option value="center">居中</option>
                  <option value="right">右对齐</option>
                </select>
              </label>
              <label class="lc-inline-field">
                <span>上下间距</span>
                <input
                  type="number"
                  min="0"
                  max="120"
                  step="2"
                  :value="selectedBlock.style.marginTop"
                  @input="emit('style', { marginTop: Number(($event.target as HTMLInputElement).value) })"
                />
              </label>
              <label class="lc-inline-field">
                <span>内边距</span>
                <input
                  type="number"
                  min="0"
                  max="120"
                  step="2"
                  :value="selectedBlock.style.padding"
                  @input="emit('style', { padding: Number(($event.target as HTMLInputElement).value) })"
                />
              </label>
              <label class="lc-inline-field">
                <span>圆角</span>
                <input
                  type="number"
                  min="0"
                  max="64"
                  step="2"
                  :value="selectedBlock.style.radius"
                  @input="emit('style', { radius: Number(($event.target as HTMLInputElement).value) })"
                />
              </label>
              <label class="lc-inline-field">
                <span>底色</span>
                <input
                  type="color"
                  :value="selectedBlock.style.background === 'transparent' ? '#ffffff' : selectedBlock.style.background"
                  @input="emit('style', { background: ($event.target as HTMLInputElement).value })"
                />
              </label>
              <label class="lc-inline-field">
                <span>描边</span>
                <input
                  type="checkbox"
                  :checked="selectedBlock.style.border"
                  @change="emit('style', { border: ($event.target as HTMLInputElement).checked })"
                />
              </label>
            </div>
          </section>

          <!--
            模块初始化代码：这个模块「渲染之前」最先执行的一段 JS。
            与「页面设置 → 页面 → 初始化代码」同一套 ctx 写法，区别只在作用范围：
            页面那段管整页，这段管这一个模块，跑在本模块的取数 / 属性求值 / 事件之前。
          -->
          <section class="lc-section">
            <div class="lc-section-head">
              <span class="lc-section-title">{{ t('lowcode.blockInitCode') }}</span>
              <div class="lc-section-actions">
                <button type="button" class="lc-mini-action" @click="emit('runBlockInitCode')">
                  {{ t('lowcode.initCodeRun') }}
                </button>
              </div>
            </div>
            <p class="lc-section-desc">{{ t('lowcode.blockInitCodeDesc') }}</p>
            <LowCodeCodeEditor
              :key="selectedBlock.id"
              :value="selectedBlock.initCode ?? ''"
              :height="140"
              :label="t('lowcode.blockInitCode')"
              :assist-key="blockAssistStorageKey"
              snippet-scope="block"
              @update:value="emit('blockInitCodeUpdate', $event)"
            />
            <!--
              内置函数使用方法：分类可切换的 API 参考。
              之前这里是两行串成一行的长文案（函数名全挤在「可用：」后面），
              14 个函数没法扫读，用户永远找不到自己要用的那个。
              现在按「改数据 / 读数据 / 变量 / 本模块 / 存储 / 调试」分类，
              一次只展开一类；`ctx.setProp` 能改的名字与 `ctx.var` 注入的变量
              仍常驻在卡片顶部（它们是这个模块此刻的动态集合，
              照着写才不至于「写了但静默无效」）。
            -->
            <LowCodeCtxApiHelp
              scope="block"
              :set-prop-names="setPropNames"
              :code-var-names="codeVarNames"
            />
            <!--
              本模块已注册的监听：ctx.on 写在代码里是「隐性」的 —— 用户改完看不到
              自己到底注册上了没有，事件没反应时也无法排除这一项。
              这里把它显性化，并且点明「写在事件里会累积」这个坑。
            -->
            <p v-if="blockListeners.length" class="lc-bus-listen">
              <span class="lc-bus-listen-label">{{ t('lowcode.busBlockListening') }}</span>
              <code v-for="name in blockListeners" :key="name" class="lc-bus-chip">{{ name }}</code>
            </p>
            <!--
              代码里静态写了的 emit / on：与上面那份运行时清单互补。
              两者对不上就是线索（代码里有 on、运行时没有 → 那段没跑到）。
            -->
            <p v-if="blockNames.emits.length" class="lc-bus-listen">
              <span class="lc-bus-listen-label">{{ t('lowcode.busBlockEmits') }}</span>
              <code v-for="name in blockNames.emits" :key="name" class="lc-bus-chip">{{ name }}</code>
            </p>
            <!--
              事件里 ctx.on 的风险：这一条比上面所有提示都重要 ——
              它的症状是「第一次点对、第二次翻倍」，而代码看上去完全正常。
            -->
            <p v-if="blockNames.eventRegisters" class="lc-event-warn">
              {{ t('lowcode.busEventOnRisk', { count: blockNames.eventRegisters }) }}
            </p>
            <!--
              「发射了但没人听」：名字打错的唯一确定证据。
              只在整页扫描里能看到跨模块的真相，所以放在模块上也给一份（本模块发出去的）。
            -->
            <p v-if="blockDeadEmits.length" class="lc-bus-dead">
              <span class="lc-bus-dead-label">{{ t('lowcode.busDeadEmitModule') }}</span>
              <code v-for="name in blockDeadEmits" :key="name" class="lc-bus-chip is-dead">{{ name }}</code>
            </p>
            <p v-if="blockInitError" class="lc-event-warn">
              {{ t('lowcode.blockInitCodeError', { error: blockInitError }) }}
            </p>
          </section>

          <!--
            事件：模块里「有内容的元素」都可以挂 click / hover，代码就是 JS。
            目标用下拉选（来自协议元素目录），也可以点「在画布上点选」直接点屏幕，
            后端在产物里用 data-lc-el 精确定位，见 dynamic-runtime.ts。
          -->
          <section class="lc-section">
            <div class="lc-section-head">
              <span class="lc-section-title">{{ t('lowcode.blockEvents') }}</span>
              <div class="lc-section-actions">
                <button
                  type="button"
                  class="lc-mini-action"
                  :class="{ 'is-active': picking }"
                  @click="emit('pickElement', !picking)"
                >
                  {{ picking ? t('lowcode.eventPickStop') : t('lowcode.eventPickStart') }}
                </button>
                <button type="button" class="lc-mini-action" @click="addEvent('click')">
                  + 点击
                </button>
                <button type="button" class="lc-mini-action" @click="addEvent('hover')">
                  + hover
                </button>
              </div>
            </div>
            <p class="lc-section-desc">
              {{ t('lowcode.blockEventsDesc') }}
              <template v-if="isHtmlEngine">{{ t('lowcode.blockEventsHtmlHint', { hint: eventTargetPlaceholder }) }}</template>
            </p>

            <p v-if="picking" class="lc-pick-tip">{{ t('lowcode.eventPickTip') }}</p>

            <p v-if="!blockEvents.length" class="lc-section-desc is-faint">
              {{ t('lowcode.blockEventsEmpty') }}
            </p>

            <div v-for="event in blockEvents" :key="event.id" class="lc-event-card">
              <header class="lc-event-head">
                <label class="lc-event-trigger">
                  <select
                    :value="event.trigger"
                    @change="emit('updateEvent', event.id, { trigger: ($event.target as HTMLSelectElement).value as LowCodeEventTrigger })"
                  >
                    <option value="click">点击</option>
                    <option value="hover">悬停</option>
                  </select>
                </label>
                <label class="lc-event-target">
                  <select
                    v-if="elementCatalogue.length && !isHtmlEngine"
                    :value="event.target"
                    @change="emit('updateEvent', event.id, { target: ($event.target as HTMLSelectElement).value })"
                  >
                    <option v-for="item in eventTargetOptions(event)" :key="item.key" :value="item.key">
                      {{ item.title }}{{ item.perRow ? '（按行）' : '' }}
                    </option>
                  </select>
                  <input
                    v-else
                    type="text"
                    :value="event.target"
                    :placeholder="eventTargetPlaceholder"
                    @input="emit('updateEvent', event.id, { target: ($event.target as HTMLInputElement).value })"
                  />
                </label>
                <label class="lc-event-enabled" :title="t('lowcode.eventEnabledTip')">
                  <input
                    type="checkbox"
                    :checked="event.enabled !== false"
                    @change="emit('updateEvent', event.id, { enabled: ($event.target as HTMLInputElement).checked })"
                  />
                </label>
                <button
                  type="button"
                  class="lc-mini-btn"
                  :title="t('common.delete')"
                  @click="emit('removeEvent', event.id)"
                >
                  ×
                </button>
              </header>

              <p class="lc-event-meta">
                <code>ctx.el</code>
                <template v-if="eventPerRow(event)"><code>ctx.row</code>{{ t('lowcode.eventRowHint') }}</template>
                <code>ctx.data</code>
                <code>ctx.page</code>
                <!--
                  ctx.block 必须出现在这一行：模块 id 只能在代码里动态取
                  （见上方「模块 id」区块）。只写在默认代码注释里的话，
                  改过一次代码的人就再也看不到它，只能回去翻 JSON 抄 UUID。
                -->
                <code title="当前模块 { id, title, protocolId }">ctx.block</code>
                <code>ctx.var()</code>
                <code title="广播事件，别的模块 / 页面用 ctx.on 接到；返回监听器个数">ctx.emit()</code>
                <code title="监听别处广播的事件，返回取消函数">ctx.on()</code>
                <code title="改本模块属性值，自动重绘">ctx.setProp()</code>
                <code title="改基座并重绘整页">ctx.set()</code>
                <code title="原地改数组后强制重绘">ctx.refresh()</code>
                <code>ctx.toast()</code>
              </p>

              <!--
                这条事件自己注册了监听 → 就地告警。
                上面的静态检查汇总里也有一条，但用户在改这段代码时眼睛就在这儿，
                让他翻到上面去看等于没提示。而且这里能直接说「这一条」。
              -->
              <p v-if="eventOnRiskNames(event).length" class="lc-event-warn is-inline">
                {{ t('lowcode.busEventOnRiskInline', { names: eventOnRiskNames(event).join('、') }) }}
              </p>

              <!--
                变量清单：这个模块的事件代码里现在能直接写哪些名字。
                内置 data / page 与用户在「数据」区配的变量放在同一行，
                这样「我配的变量到底叫什么、能不能直接用」一步就能确认。
              -->
              <p class="lc-event-vars">
                <span class="lc-event-vars-label">{{ t('lowcode.eventVarsLabel') }}</span>
                <code
                  v-for="chip in availableVarChips"
                  :key="chip.name"
                  class="lc-event-var-chip"
                  :class="{ 'is-user': !chip.builtin, 'is-code': chip.fromCode }"
                  :title="chip.sample ? `${chip.title}\n当前值：${chip.sample}` : chip.title"
                >{{ chip.name }}</code>
              </p>
              <p v-if="duplicateVars.length" class="lc-event-warn">
                {{ t('lowcode.eventVarsDuplicate', { names: duplicateVars.join('、') }) }}
              </p>
              <p v-if="currentVars.length" class="lc-event-vars-ns">
                {{ t('lowcode.eventVarsNamespace') }}<code>{{ varNamespace }}</code>
              </p>

              <LowCodeCodeEditor
                :value="event.code"
                :height="140"
                :readonly="event.enabled === false"
                :label="eventEditorLabel(event)"
                :assist-key="blockAssistStorageKey"
                snippet-scope="event"
                @update:value="emit('updateEvent', event.id, { code: $event })"
              />

              <p v-if="eventCodeEmpty(event)" class="lc-event-warn">
                {{ t('lowcode.eventCodeEmpty') }}
              </p>
            </div>
          </section>
        </template>
      </template>

      <!-- ============ 数据源 ============ -->
      <template v-else-if="tab === 'data'">
        <section class="lc-section">
          <div class="lc-section-head">
            <span class="lc-section-title">{{ t('lowcode.dataSources') }}</span>
            <div class="lc-section-actions">
              <button type="button" class="lc-mini-action" @click="emit('addSource', 'http')">
                + 接口
              </button>
              <button type="button" class="lc-mini-action" @click="emit('addSource', 'base')">
                + 基座
              </button>
            </div>
          </div>
          <p class="lc-section-desc">
            两种数据来源：<b>外部接口</b>由主进程发起请求（不受浏览器跨域限制）；
            <b>页面基座</b>读本页面初始化时注入的主数据。
          </p>
        </section>

        <p v-if="!page.dataSources.length" class="lc-placeholder">
          <span aria-hidden="true">⛁</span>
          <em>还没有数据源，先加一个吧</em>
        </p>

        <section
          v-for="source in page.dataSources"
          :key="source.id"
          class="lc-source-card"
          :class="{ 'is-idle': idleSourceIds.has(source.id) }"
        >
          <header class="lc-source-head">
            <input
              class="lc-source-name"
              type="text"
              :value="source.name"
              @input="emit('updateSource', source.id, { name: ($event.target as HTMLInputElement).value })"
            />
            <span class="lc-source-kind" :class="`is-${source.kind}`">
              {{ source.kind === 'http' ? '接口' : '基座' }}
            </span>
            <!--
              「未被使用」标注：这类数据源不会在刷新数据 / 预览 / 产物里被请求。
              不标出来的话，用户会以为「接口1 一直加载不出来」，其实只是还没接线。
            -->
            <span
              v-if="idleSourceIds.has(source.id)"
              class="lc-source-kind is-idle"
              :title="t('lowcode.sourceIdleTip')"
            >{{ t('lowcode.sourceIdle') }}</span>
            <button
              type="button"
              class="lc-mini-btn"
              :title="t('common.delete')"
              @click="emit('removeSource', source.id)"
            >×</button>
          </header>

          <!--
            数据源 id：`ctx.fetch(id, request)` 的第一个参数。
            以前它只存在于「页面 JSON」里（`dataSources[].id`），而这些 id 是
            `source-` 前缀的自动生成串 —— 手抄必然出错，于是用户最自然的做法是
            照抄代码片段里的占位串 `'数据源 id'`，一运行就是「数据源不存在」。
            这里直接给出来 + 一键复制，和「模块 id」那块用同一套交互。
          -->
          <div class="lc-source-id">
            <span class="lc-source-id-label">{{ t('lowcode.sourceIdLabel') }}</span>
            <code class="lc-source-id-value">{{ source.id }}</code>
            <button
              type="button"
              class="lc-block-id-copy lc-source-id-copy"
              :class="{
                'is-copied': sourceCopyState[source.id] === 'copied',
                'is-failed': sourceCopyState[source.id] === 'failed',
              }"
              :title="sourceCopyTitle(source.id)"
              @click="copySourceId(source.id)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <template v-if="sourceCopyState[source.id] === 'copied'">
                  <path
                    d="M3.4 8.4 6.4 11.4 12.6 4.6"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.7"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </template>
                <template v-else-if="sourceCopyState[source.id] === 'failed'">
                  <path
                    d="M8 3.6v5.2"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.7"
                    stroke-linecap="round"
                  />
                  <circle cx="8" cy="12.1" r="0.95" fill="currentColor" />
                </template>
                <template v-else>
                  <rect
                    x="5.4"
                    y="5.4"
                    width="7.2"
                    height="7.2"
                    rx="1.5"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.3"
                  />
                  <path
                    d="M10.6 3.4H4.6a1.6 1.6 0 0 0-1.6 1.6v6"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.3"
                    stroke-linecap="round"
                  />
                </template>
              </svg>
              <span>{{ sourceCopyLabel(source.id) }}</span>
            </button>
          </div>

          <p class="lc-source-summary">{{ sourceSummary(source) }}</p>
          <!--
            同一个接口被多个模块用不同参数调用时，卡片上必须说清「它现在不是一次请求」。
            否则用户改完默认参数发现「有的模块没变」就完全无法解释 ——
            那些模块自己带了覆盖参数，本来就不看默认值。
          -->
          <p v-if="source.kind === 'http' && sourceCallCount(source) > 1" class="lc-source-notice is-faint">
            该接口被调用了 {{ sourceCallCount(source) }} 次（不同模块各自传参）
            <template v-if="sourceCallParams(source).length">
              ：{{ sourceCallParams(source).join('、') }}
            </template>
          </p>
          <p v-if="idleSourceIds.has(source.id)" class="lc-source-notice is-faint">
            {{ t('lowcode.sourceIdleHint') }}
          </p>

          <template v-if="source.kind === 'http'">
            <div class="lc-source-grid">
              <select
                :value="source.method"
                @change="updateHttpSource(source, 'method', ($event.target as HTMLSelectElement).value)"
              >
                <option value="GET">GET</option>
                <option value="POST">POST</option>
                <option value="PUT">PUT</option>
                <option value="DELETE">DELETE</option>
              </select>
              <input
                type="text"
                placeholder="https://api.example.com/list"
                :value="source.url"
                @input="updateHttpSource(source, 'url', ($event.target as HTMLInputElement).value)"
              />
            </div>
            <p v-if="urlNotice(source)" class="lc-source-notice is-warn">{{ urlNotice(source) }}</p>

            <!--
              接口的默认参数：模块不写参数时就用这一组。
              与上面的「地址」是同一层语义 —— 它们共同描述「这个接口长什么样」，
              而模块里各自补的差异放在属性面板的「本次调用参数」里。
            -->
            <label class="lc-inline-field is-stack">
              <span>默认参数（模块不传时使用）</span>
              <LowCodeParamEditor
                :model-value="source.query ?? []"
                placeholder="没有默认参数"
                hint
                @update:model-value="updateHttpSource(source, 'query', $event)"
              />
            </label>

            <!--
              请求头 / 请求体都用 Monaco。
              请求头是「一行一个 key: value」，长度随接口而变（带 token、Referer、
              自定义 x-* 头时动辄五六行），纯 textarea 没有行号、也高亮不了 key 与值；
              请求体是 JSON，需要括号匹配与折叠 —— 两者与「基座数据」保持同一套手感。

              请求体走 json-loose 而不是 json：请求体里写 `{{page}}` 这类插值占位、
              或者故意只写一半调试，都不该被 JSON worker 划一排红波浪线（详见
              LowCodeCodeEditor 里 LOOSE_JSON_LANGUAGE 的注释）。内容不像 JSON 时
              只在编辑器下方给一句灰字轻提示，不拦提交。

              注意这里刻意用 div 而不是 label：Monaco 内部有一个隐藏 textarea，
              被 label 包住时点一下标题会把焦点抢到那个隐藏元素上，光标落点全乱。
            -->
            <div class="lc-inline-field is-stack">
              <span>请求头（一行一个 key: value）</span>
              <LowCodeCodeEditor
                class="is-source-headers"
                language="http-headers"
                :value="headerText(source)"
                :height="76"
                placeholder="Authorization: Bearer xxx"
                @update:value="commitHeaders(source, $event)"
              />
            </div>
            <div
              v-if="source.method !== 'GET'"
              class="lc-inline-field is-stack"
            >
              <span>请求体（JSON）</span>
              <LowCodeCodeEditor
                class="is-source-body"
                language="json-loose"
                live-update
                :value="source.body ?? ''"
                :height="108"
                placeholder='{ "keyword": "{{keyword}}" }'
                @update:value="updateHttpSource(source, 'body', $event)"
              />
            </div>
            <label class="lc-inline-field is-stack">
              <span>取值路径</span>
              <input
                type="text"
                placeholder="如 list / data.rows（留空=整份）"
                :value="source.path ?? ''"
                @input="updateHttpSource(source, 'path', ($event.target as HTMLInputElement).value)"
              />
            </label>
            <p
              v-if="sourcePathKeys[source.id]?.length"
              class="lc-source-hint"
            >
              响应顶层字段：{{ sourcePathKeys[source.id].join('、') }}
            </p>
            <p
              class="lc-binding-status"
              :class="`is-${sourcePathStatus[source.id]?.level ?? 'warn'}`"
            >
              {{ sourcePathStatus[source.id]?.text }}
            </p>
            <label class="lc-inline-field">
              <span>自动刷新</span>
              <input
                type="number"
                min="0"
                step="1000"
                placeholder="毫秒，0 = 只在打开时取一次"
                :value="source.refreshInterval ?? 0"
                @input="updateHttpSource(source, 'refreshInterval', Number(($event.target as HTMLInputElement).value))"
              />
            </label>
            <p class="lc-source-hint">{{ refreshHint(source) }}</p>
          </template>

          <template v-else>
            <label class="lc-inline-field is-stack">
              <span>取值路径</span>
              <input
                type="text"
                placeholder="如 list / data.rows（留空=整份）"
                :value="source.path"
                @input="emit('updateSource', source.id, { path: ($event.target as HTMLInputElement).value })"
              />
            </label>
            <p v-if="sourcePathKeys[source.id]?.length" class="lc-source-hint">
              基座可用字段：{{ sourcePathKeys[source.id].join('、') }}
            </p>
            <p
              class="lc-binding-status"
              :class="`is-${sourcePathStatus[source.id]?.level ?? 'warn'}`"
            >
              {{ sourcePathStatus[source.id]?.text }}
            </p>
            <!--
              这句说明是必须的：基座源与模块绑定各有一层路径，两层会**依次**取值。
              用户常在基座源里填一个具体字段名（如 main-data / titleMain），
              再在模块里填同一个名字，结果被取了两遍 → 一片空白。
              把「留空 = 整份」写清楚，绝大多数场景就不需要动这一层。
            -->
            <p class="lc-section-desc is-faint">
              这一层只是从基座里「切一段」用。<b>留空最省事</b>：整份基座交给模块，
              在模块属性里再写具体字段（如 {{ baseKeys[0] ?? 'titleMain' }}）。
              两层都会拼在一起，所以这里填了字段名以后，模块里就不要重复填。
            </p>
          </template>

          <!--
            试跑：只验证「这个地址通不通」。
            参数与任何模块都无关，所以单独一组，并在结果里说明「用的是试跑参数」，
            避免用户以为画布上的模块也变成了这份数据。
          -->
          <details
            class="lc-source-test"
            :open="testOpen[source.id]"
            @toggle="toggleTestPanel(source.id, ($event.target as HTMLDetailsElement).open)"
          >
            <summary>试跑参数（只用于测试连通性，不影响模块）</summary>
            <div class="lc-source-test-body">
              <template v-if="source.kind === 'http'">
                <span class="lc-request-label">参数（query）</span>
                <LowCodeParamEditor
                  :model-value="source.testRequest?.query ?? []"
                  placeholder="试跑时临时填的参数，如 type=1"
                  hint
                  @update:model-value="updateTestRequest(source.id, { query: $event })"
                />
                <span class="lc-request-label">请求头</span>
                <LowCodeParamEditor
                  :model-value="source.testRequest?.headers ?? []"
                  placeholder="试跑时临时加的请求头，如 Authorization: xxx"
                  hint
                  @update:model-value="updateTestRequest(source.id, { headers: $event })"
                />
                <!--
                  试跑用的请求体同样是 JSON，跟上面的主编辑区保持同一套编辑器；
                  它是「边输边生效」的（试跑只在点「试跑」时才真正发请求，逐字提交没有代价）。
                  与上面同理：用 div 而不是 label，避免 Monaco 内部的隐藏 textarea 抢焦点。
                -->
                <div
                  v-if="(source.testRequest?.method || source.method) !== 'GET' && (source.testRequest?.method || source.method) !== 'DELETE'"
                  class="lc-inline-field is-stack"
                >
                  <span>请求体（JSON）</span>
                  <LowCodeCodeEditor
                    class="is-test-body"
                    language="json-loose"
                    live-update
                    :value="source.testRequest?.body ?? ''"
                    :height="88"
                    placeholder="试跑用的请求体，留空=用接口默认"
                    @update:value="updateTestRequest(source.id, { body: $event })"
                  />
                </div>
              </template>
              <p v-else class="lc-section-desc is-faint">基座源不发请求，试跑直接在内读取值。</p>
            </div>
          </details>

          <footer class="lc-source-foot">
            <button
              type="button"
              class="lc-mini-action"
              :disabled="testRunning[source.id]"
              @click="emit('testSource', source.id)"
            >
              {{ testRunning[source.id] ? '请求中…' : '试跑' }}
            </button>
            <span class="lc-source-result" :class="{ 'is-error': testResultOf(source) && !testResultOf(source)!.ok }">
              {{ testSummary(source) }}
            </span>
          </footer>
          <!-- 试跑结果单独一行：它是「这次测试」的结果，不是画布上模块用的数据 -->
          <p
            v-if="testResultOf(source)?.notice && testResultOf(source)?.ok"
            class="lc-source-notice is-faint"
          >
            试跑结果：{{ testResultOf(source)!.notice }}
          </p>
          <p
            v-else-if="testResultOf(source) && !testResultOf(source)!.ok"
            class="lc-source-notice is-warn"
          >
            试跑失败：{{ testResultOf(source)!.error }}
          </p>
          <!--
            试跑的**完整响应**。
            上面那行只回答「通不通 / 取到几条」，但用户真正要的是「接口到底回了什么」：
            字段名是什么、分页包在 data.list 还是 rows、错误码在哪一层。
            没有它只能去 DevTools 里翻，而这正是「填不了取值路径」最常见的卡点。
          -->
          <details
            v-if="testResultOf(source)?.raw"
            class="lc-test-raw"
            :open="rawOpen[source.id] !== false"
            @toggle="toggleRawPanel(source.id, ($event.target as HTMLDetailsElement).open)"
          >
            <summary>
              完整响应
              <span class="lc-test-raw-meta">{{ rawSizeLabel(testResultOf(source)!.raw ?? '') }}</span>
              <span v-if="testResultOf(source)!.rawTruncated" class="lc-test-raw-truncated">
                · 响应过大，已截断
              </span>
            </summary>
            <div class="lc-test-raw-body">
              <LowCodeJsonViewer :content="testResultOf(source)!.raw ?? ''" :height="rawViewerHeight(source)" />
            </div>
          </details>
          <!--
            被截断时必须解释清楚：用户看到的是一段「以 { 开头却解析不了」的文本，
            只会怀疑接口格式不对，而真正该做的是「别指望在面板里看全」。
          -->
          <p v-if="testResultOf(source)?.rawTruncated" class="lc-source-notice is-faint">
            响应过长，这里只显示前 {{ rawLimitLabel }}。取值路径与模块取数不受影响
            （它们用的是完整响应），只是面板里看不到尾部。
          </p>
          <!-- 取值路径没取到东西时，把「按这条路径实际取到了什么」说清楚 -->
          <p
            v-if="testResultOf(source)?.ok && testResultOf(source)!.data == null && source.kind === 'http'"
            class="lc-source-notice is-warn"
          >
            地址通了，但按取值路径「{{ source.path || '（留空=整份）' }}」
            在这个响应里取不到内容 —— 上面的「完整响应」里能看到真实层级。
          </p>
          <p
            v-if="sourceResult(source)?.notice && source.kind === 'http'"
            class="lc-source-notice"
            :class="{ 'is-warn': !sourceResult(source)?.ok }"
          >
            {{ sourceResult(source)!.notice }}
          </p>
        </section>
      </template>

      <!-- ============ 页面 ============ -->
      <template v-else-if="tab === 'page'">
        <section class="lc-section">
          <div class="lc-section-title">{{ t('lowcode.pageStyle') }}</div>
          <div class="lc-fields">
            <label class="lc-inline-field">
              <span>页面底色</span>
              <input
                type="color"
                :value="page.style.background"
                @input="emit('pagePatch', { style: { ...page.style, background: ($event.target as HTMLInputElement).value } })"
              />
            </label>
            <label class="lc-inline-field">
              <span>内容宽度</span>
              <input
                type="number"
                min="0"
                max="2000"
                step="20"
                :value="page.style.maxWidth"
                @input="emit('pagePatch', { style: { ...page.style, maxWidth: Number(($event.target as HTMLInputElement).value) } })"
              />
            </label>
            <label class="lc-inline-field">
              <span>页面内边距</span>
              <input
                type="number"
                min="0"
                max="120"
                step="4"
                :value="page.style.padding"
                @input="emit('pagePatch', { style: { ...page.style, padding: Number(($event.target as HTMLInputElement).value) } })"
              />
            </label>
            <label class="lc-inline-field">
              <span>模块间距</span>
              <input
                type="number"
                min="0"
                max="80"
                step="2"
                :value="page.style.gap"
                @input="emit('pagePatch', { style: { ...page.style, gap: Number(($event.target as HTMLInputElement).value) } })"
              />
            </label>
          </div>
        </section>

        <section class="lc-section">
          <div class="lc-section-title">{{ t('lowcode.baseData') }}</div>
          <p class="lc-section-desc">
            页面基座数据：页面初始化时注入的主数据，「基座」类型的数据源与属性绑定都从这里取值。
            编辑后点「应用」生效。
          </p>
          <!--
            用 Monaco（json-loose 语言）而不是 textarea：基座数据是手写的嵌套对象，
            缩进提示、括号匹配、层级折叠都直接影响「写对」的成本；
            与下面的初始化代码保持同一套编辑器，面板里才不会出现两种输入手感的框。

            语言用 json-loose 而不是 json：只写了一半的对象、值里塞了 `{{变量}}` 占位、
            key 不加引号、用了单引号，都是**正常的手写过程**，JSON worker 会一路划红波浪线，
            看起来像面板坏了。这里只做高亮与折叠，解析不了时在编辑器下方给一句灰色轻提示
            （不拦输入，也不拦落盘 —— 落盘走的是同一个宽松解析，见 LowCodePanel 的
            onBaseDataInput）。真正「这份基座数据能不能用」由下面的「应用」判断。
          -->
          <LowCodeCodeEditor
            class="is-base-data"
            language="json-loose"
            :loose-hint="baseDataHint"
            live-update
            :value="baseDataJson"
            :height="180"
            @update:value="emit('baseDataUpdate', $event)"
          />
          <button type="button" class="lc-mini-action" @click="emit('baseDataApply')">
            应用基座数据
          </button>
          <p v-if="baseKeys.length" class="lc-section-desc">
             {{ t('lowcode.baseDataKeys', { keys: baseKeys.join('、') }) }}
          </p>
        </section>

        <!--
          ===== CSS 外链：整页要引用的第三方样式表 =====
          与下面的「Script 外链」是同一件事的两半，理由也相同：不属于任何模块、
          却必须整页生效 —— 做成模块就得考虑「拖到画布第几块」，而它根本不渲染内容。
          排在 Script 之前，与产物 <head> 里的输出顺序一致（先样式表、后脚本），
          这样「面板里从上到下」与「产物里从上到下」看着是同一份东西。
        -->
        <section class="lc-section" data-lc-section="external-styles">
          <div class="lc-section-head">
            <span class="lc-section-title">{{ t('lowcode.externalStyles') }}</span>
            <div class="lc-section-actions">
              <button type="button" class="lc-mini-action" @click="emit('addExternalStyle')">
                {{ t('lowcode.externalStyleAdd') }}
              </button>
              <button
                v-if="activeStyles.length"
                type="button"
                class="lc-mini-action"
                :title="t('lowcode.externalStyleReloadTip')"
                @click="emit('reloadExternalStyles')"
              >
                {{ t('lowcode.externalStyleReload') }}
              </button>
            </div>
          </div>
          <p class="lc-section-desc">{{ t('lowcode.externalStylesDesc') }}</p>

          <p v-if="!externalStyles.length" class="lc-section-empty">
            {{ t('lowcode.externalStylesEmpty') }}
          </p>

          <div v-for="(item, index) in externalStyles" :key="item.id" class="lc-ext-card">
            <div class="lc-init-row">
              <label class="lc-init-field is-inline">
                <input
                  type="checkbox"
                  class="lc-ext-enabled"
                  :checked="item.enabled !== false"
                  :title="t('lowcode.externalStyleEnabledTip')"
                  @change="emit('updateExternalStyle', item.id, { enabled: ($event.target as HTMLInputElement).checked })"
                />
                <span class="lc-ext-seq">{{ index + 1 }}</span>
              </label>
              <label class="lc-init-field">
                <input
                  type="text"
                  class="lc-ext-name"
                  :placeholder="t('lowcode.externalStyleNamePlaceholder')"
                  :value="item.name ?? ''"
                  @input="emit('updateExternalStyle', item.id, { name: ($event.target as HTMLInputElement).value })"
                />
              </label>
              <button
                type="button"
                class="lc-mini-btn"
                :disabled="index === 0"
                :title="t('lowcode.moveUp')"
                @click="emit('moveExternalStyle', item.id, -1)"
              >↑</button>
              <button
                type="button"
                class="lc-mini-btn"
                :disabled="index === externalStyles.length - 1"
                :title="t('lowcode.moveDown')"
                @click="emit('moveExternalStyle', item.id, 1)"
              >↓</button>
              <button
                type="button"
                class="lc-mini-btn"
                :title="t('common.delete')"
                @click="emit('removeExternalStyle', item.id)"
              >×</button>
            </div>

            <label class="lc-init-field">
              <span>{{ t('lowcode.externalStyleHref') }}</span>
              <input
                type="text"
                spellcheck="false"
                :placeholder="t('lowcode.externalStyleHrefPlaceholder')"
                :value="item.href"
                @input="emit('updateExternalStyle', item.id, { href: ($event.target as HTMLInputElement).value })"
              />
            </label>

            <p
              v-if="styleHintOf(item)"
              class="lc-section-desc"
              :class="styleHintOf(item)!.warn ? 'is-warn' : 'is-faint'"
            >{{ styleHintOf(item)!.text }}</p>
            <p
              v-if="styleStatusText(item.id)"
              class="lc-ext-status"
              :class="styleStatusClass(item.id)"
            >
              {{ styleStatusText(item.id) }}
            </p>
          </div>

          <p v-if="activeStyles.length" class="lc-section-desc is-faint">
            {{ t('lowcode.externalStyleOrderHint') }}
          </p>
        </section>

        <!--
          ===== Script 外链：整页要引用的第三方 JS =====
          放在「初始化代码」之前是有意的：这段是页面打开时**最先跑**的代码，
          而它最典型的写法就是 `$('.x')` / `echarts.init(...)` —— 库必须先就位。
          做成页面级配置而不是模块，也是同一个理由：模块有位置、有顺序，
          而「这个页面要用 jQuery」与它在画布上排第几块毫无关系。
        -->
        <section class="lc-section" data-lc-section="external-scripts">
          <div class="lc-section-head">
            <span class="lc-section-title">{{ t('lowcode.externalScripts') }}</span>
            <div class="lc-section-actions">
              <button type="button" class="lc-mini-action" @click="emit('addExternalScript')">
                {{ t('lowcode.externalScriptAdd') }}
              </button>
              <button
                v-if="activeScripts.length"
                type="button"
                class="lc-mini-action"
                :title="t('lowcode.externalScriptReloadTip')"
                @click="emit('reloadExternalScripts')"
              >
                {{ t('lowcode.externalScriptReload') }}
              </button>
            </div>
          </div>
          <p class="lc-section-desc">{{ t('lowcode.externalScriptsDesc') }}</p>

          <p v-if="!externalScripts.length" class="lc-section-empty">
            {{ t('lowcode.externalScriptsEmpty') }}
          </p>

          <div v-for="(item, index) in externalScripts" :key="item.id" class="lc-ext-card">
            <div class="lc-init-row">
              <label class="lc-init-field is-inline">
                <input
                  type="checkbox"
                  class="lc-ext-enabled"
                  :checked="item.enabled !== false"
                  :title="t('lowcode.externalScriptEnabledTip')"
                  @change="emit('updateExternalScript', item.id, { enabled: ($event.target as HTMLInputElement).checked })"
                />
                <span class="lc-ext-seq">{{ index + 1 }}</span>
              </label>
              <label class="lc-init-field">
                <input
                  type="text"
                  class="lc-ext-name"
                  :placeholder="t('lowcode.externalScriptNamePlaceholder')"
                  :value="item.name ?? ''"
                  @input="emit('updateExternalScript', item.id, { name: ($event.target as HTMLInputElement).value })"
                />
              </label>
              <button
                type="button"
                class="lc-mini-btn"
                :disabled="index === 0"
                :title="t('lowcode.moveUp')"
                @click="emit('moveExternalScript', item.id, -1)"
              >↑</button>
              <button
                type="button"
                class="lc-mini-btn"
                :disabled="index === externalScripts.length - 1"
                :title="t('lowcode.moveDown')"
                @click="emit('moveExternalScript', item.id, 1)"
              >↓</button>
              <button
                type="button"
                class="lc-mini-btn"
                :title="t('common.delete')"
                @click="emit('removeExternalScript', item.id)"
              >×</button>
            </div>

            <label class="lc-init-field">
              <span>{{ t('lowcode.externalScriptSrc') }}</span>
              <input
                type="text"
                spellcheck="false"
                :placeholder="t('lowcode.externalScriptSrcPlaceholder')"
                :value="item.src"
                @input="emit('updateExternalScript', item.id, { src: ($event.target as HTMLInputElement).value })"
              />
            </label>

            <div class="lc-init-row">
              <label class="lc-init-field">
                <span>{{ t('lowcode.externalScriptType') }}</span>
                <select
                  :value="item.type === 'module' ? 'module' : 'classic'"
                  @change="emit('updateExternalScript', item.id, { type: ($event.target as HTMLSelectElement).value as LowCodeExternalScript['type'] })"
                >
                  <option value="classic">{{ t('lowcode.externalScriptTypeClassic') }}</option>
                  <option value="module">{{ t('lowcode.externalScriptTypeModule') }}</option>
                </select>
              </label>
            </div>

            <!--
              ESM 的一条硬限制，必须写在面板上：
              「预览」与「导出」落盘后是用 file:// 打开的（见 LowCodePanel 的 previewPage），
              而浏览器在 file:// 下会按 CORS 拦掉 `type="module"` 脚本 —— 产物里那个库
              静默不执行，只有控制台一行 CORS 报错。编辑器里（http://localhost）是正常的。
              不说清楚的话，用户会以为「这个引用功能坏了」。
            -->
            <p v-if="item.type === 'module'" class="lc-section-desc is-faint">
              {{ t('lowcode.externalScriptModuleHint') }}
            </p>

            <p
              v-if="scriptHintOf(item)"
              class="lc-section-desc"
              :class="scriptHintOf(item)!.warn ? 'is-warn' : 'is-faint'"
            >{{ scriptHintOf(item)!.text }}</p>
            <!--
              状态贴在卡片上而不是汇总到顶部：用户改完地址之后眼睛就在这一行，
              状态离得远就等于没给。失败时把浏览器给的地址一起写出来，
              因为最常见的错法是「地址少了一级路径」，只在控制台看 F12 才知道。
            -->
            <p
              v-if="scriptStatusText(item.id)"
              class="lc-ext-status"
              :class="scriptStatusClass(item.id)"
            >
              {{ scriptStatusText(item.id) }}
            </p>
          </div>

          <p v-if="activeScripts.length" class="lc-section-desc is-faint">
            {{ t('lowcode.externalScriptOrderHint') }}
          </p>
        </section>

        <!-- ===== 初始化代码：页面打开时最先执行的一段 JS ===== -->
        <section class="lc-section">
          <div class="lc-section-head">
            <span class="lc-section-title">{{ t('lowcode.initCode') }}</span>
            <div class="lc-section-actions">
              <button type="button" class="lc-mini-action" @click="emit('runInitCode')">
                {{ t('lowcode.initCodeRun') }}
              </button>
            </div>
          </div>
          <p class="lc-section-desc">{{ t('lowcode.initCodeDesc') }}</p>
          <!--
            用 Monaco（与模块事件同一个组件）：这段代码会长到几十行，
            纯 textarea 没有缩进提示、也不会把 ctx.set( 这种写错标红。
          -->
          <LowCodeCodeEditor
            :value="page.initCode ?? ''"
            :height="180"
            :label="t('lowcode.initCode')"
            :assist-key="pageAssistStorageKey"
            snippet-scope="page"
            @update:value="emit('initCodeUpdate', $event)"
          />
          <!--
            页面级初始化代码的 API 参考：同一套分类组件，但作用域是 page ——
            ctx.setProp / ctx.var / ctx.block 在这里不存在（那时还没有「当前模块」），
            组件按 scope 自动过滤，不列出来才不会让人照着写。
          -->
          <LowCodeCtxApiHelp scope="page" />
          <!--
            整页的「谁在听什么」。页面代码是最先跑的一段，所以用它挂监听、
            再用模块里 emit 上来，是「不属于任何一个小模块的整页逻辑」最自然的落点。
            这份总览同时能回答「我 emit 的名字到底有没有人听」——
            这个问题在代码里完全看不出来。
          -->
          <div v-if="busOverview.length" class="lc-bus-board">
            <div class="lc-bus-board-head">
              <span class="lc-bus-board-title">{{ t('lowcode.busOverviewTitle') }}</span>
              <span class="lc-bus-board-note">{{ t('lowcode.busOverviewNote') }}</span>
            </div>
            <div
              v-for="row in busOverview"
              :key="row.owner"
              class="lc-bus-row"
              :class="{ 'is-self': row.self }"
            >
              <span class="lc-bus-row-owner">{{ row.label }}</span>
              <code v-for="name in row.names" :key="name" class="lc-bus-chip">{{ name }}</code>
            </div>
          </div>

          <!--
            静态检查：这一段是「代码里写了什么」与「运行时注册了什么」的交叉比对结果。
            三条都是总线特有的、看着像没反应却完全不报错的问题，
            所以在页面面板里集中给一次，而不是让人去读代码找。
          -->
          <div v-if="deadEmits.length || onRisks.length" class="lc-bus-check">
            <div class="lc-bus-board-head">
              <span class="lc-bus-board-title">{{ t('lowcode.busCheckTitle') }}</span>
              <span class="lc-bus-board-note">{{ t('lowcode.busCheckNote') }}</span>
            </div>
            <!--
              事件里 ctx.on：最危险的一条，症状是「第一次对、第二次翻倍」。
              点名到具体哪条事件，用户才能立刻找到要改的代码块。
            -->
            <p v-for="risk in onRisks" :key="risk.eventId" class="lc-bus-risk">
              <span class="lc-bus-risk-icon" aria-hidden="true">!</span>
              <span>
                {{ t('lowcode.busOnRiskDetail', { label: risk.label, names: risk.names.join('、') || '—' }) }}
                <template v-if="!risk.hasOff">{{ t('lowcode.busOnRiskFix') }}</template>
              </span>
            </p>
            <!--
              发射了但没人听：名字打错的确定证据（命中数也是 0，但这里能提前发现，
              不必等用户真的点到那次发射）。
            -->
            <p v-for="item in deadEmits" :key="item.name" class="lc-bus-dead is-page">
              <span class="lc-bus-dead-label">{{ t('lowcode.busDeadEmitPage', { name: item.name }) }}</span>
              <span class="lc-bus-dead-from">{{ item.from.join('、') }}</span>
            </p>
          </div>

          <!--
            发射历史：最近发生过的 emit，最新在上。
            命中数列是这块的核心 —— 0 个就是「没人听」，只可能是名字错了；
            ≥1 而界面没反应则问题在监听器内部。这两种情况以前长得一模一样。
          -->
          <div v-if="traceRows.length" class="lc-bus-trace">
            <div class="lc-bus-board-head">
              <span class="lc-bus-board-title">{{ t('lowcode.busTraceTitle') }}</span>
              <span class="lc-bus-board-note">{{ t('lowcode.busTraceNote', { count: traceRows.length }) }}</span>
            </div>
            <div class="lc-bus-trace-head">
              <span class="lc-bus-trace-seq">#</span>
              <span class="lc-bus-trace-time">{{ t('lowcode.busTraceTime') }}</span>
              <span class="lc-bus-trace-name">{{ t('lowcode.busTraceName') }}</span>
              <span class="lc-bus-trace-from">{{ t('lowcode.busTraceFrom') }}</span>
              <span class="lc-bus-trace-hit">{{ t('lowcode.busTraceHits') }}</span>
            </div>
            <div v-for="row in traceRows" :key="`${row.seq}-${row.at}`" class="lc-bus-trace-row" :class="{ 'is-dead': row.none }">
              <span class="lc-bus-trace-seq">{{ row.seq }}</span>
              <span class="lc-bus-trace-time">{{ row.time }}</span>
              <span class="lc-bus-trace-name" :title="row.preview || ''">
                <code>{{ row.name }}</code>
                <em v-if="row.preview" class="lc-bus-trace-preview">{{ row.preview }}</em>
              </span>
              <span class="lc-bus-trace-from">{{ row.fromLabel }}</span>
              <span class="lc-bus-trace-hit" :title="row.none ? t('lowcode.busTraceNoneTip') : ''">
                {{ row.none ? t('lowcode.busTraceNone') : row.listeners }}
              </span>
            </div>
          </div>
          <p v-else-if="pageHasInitCode || busOverview.length" class="lc-section-desc is-faint">
            {{ t('lowcode.busTraceEmpty') }}
          </p>
          <p v-if="initCodeError" class="lc-event-warn">
            {{ t('lowcode.initCodeError', { error: initCodeError }) }}
          </p>
        </section>

        <!-- ===== 初始化动作：把数据源结果注入基座 ===== -->
        <section class="lc-section">
          <div class="lc-section-head">
            <span class="lc-section-title">{{ t('lowcode.initActions') }}</span>
            <div class="lc-section-actions">
              <button type="button" class="lc-mini-action" @click="emit('addInitAction')">
                + 初始化
              </button>
              <button
                v-if="hasInitActions"
                type="button"
                class="lc-mini-action"
                @click="emit('runInitActions')"
              >
                立即执行
              </button>
            </div>
          </div>
          <p class="lc-section-desc">
            页面打开（或点上方「刷新数据」）时按顺序执行：把某个数据源里的一段数据写到基座的
            <code>key</code> 上。之后「基座」数据源与属性绑定都能直接取到它 ——
            这就是「先拉一份主数据，再让各模块派生」的做法。
          </p>

          <p v-if="!hasInitActions" class="lc-section-empty">还没有初始化动作</p>

          <div v-for="action in page.initActions" :key="action.id" class="lc-init-card">
            <div class="lc-init-row">
              <label class="lc-init-field">
                <span>注入到基座 key</span>
                <input
                  type="text"
                  placeholder="例如 orders / user.profile"
                  :value="action.key"
                  @input="emit('updateInitAction', action.id, { key: ($event.target as HTMLInputElement).value })"
                />
              </label>
              <button
                type="button"
                class="lc-mini-btn"
                :title="t('common.delete')"
                @click="emit('removeInitAction', action.id)"
              >×</button>
            </div>
            <div class="lc-init-row">
              <label class="lc-init-field">
                <span>数据来源</span>
                <select
                  :value="action.sourceId ?? ''"
                  @change="emit('updateInitAction', action.id, { sourceId: ($event.target as HTMLSelectElement).value || undefined })"
                >
                  <option value="">常量（下面的值）</option>
                  <option v-for="source in page.dataSources" :key="source.id" :value="source.id">
                    {{ source.name }}（{{ source.kind === 'http' ? '接口' : '基座' }}）
                  </option>
                </select>
              </label>
            </div>
            <label v-if="action.sourceId" class="lc-init-field">
              <span>取值路径</span>
              <input
                type="text"
                placeholder="留空=整份结果，例如 data.list"
                :value="action.path ?? ''"
                @input="emit('updateInitAction', action.id, { path: ($event.target as HTMLInputElement).value })"
              />
            </label>
            <!--
              常量值也用 Monaco，与「基座数据 / 请求体」同一套手感：
              常量经常是一段嵌套的列表数据（十几行），textarea 没有缩进提示、
              括号也不会配对，改一个字段要来回数缩进。

              值不限类型：对象 / 数组 / 数字 / 布尔 / 一整段文字都可以。
              语言用 json-loose 而不是 json：只借它的高亮与括号配对，**不做校验**
              —— 裸着写一段文字（`hello`）在这里是合法输入，标红只会制造噪音。

              显示的是 `initValueText` 而不是 `JSON.stringify(action.value)`：
              重新序列化会把用户自己排的格式（紧凑单行、缩进、半截括号）当场改写掉，
              文本必须归用户，见 initValueText 的注释。

              用 div 而不是 label：Monaco 内部有一个隐藏 textarea，
              被 label 包住时点一下标题会把焦点抢到那个隐藏元素上（同「请求头」那一处）。
            -->
            <div v-else class="lc-init-field">
              <span>常量值</span>
              <LowCodeCodeEditor
                language="json-loose"
                :loose-hint="t('lowcode.initValueLooseHint')"
                :value="initValueText(action)"
                loose-hint-when-structured
                :height="108"
                placeholder='任意值：对象 { "title": "示例" }、数组 [1, 2]、或直接写一段文字'
                @update:value="onInitValueUpdate(action, $event)"
              />
            </div>
          </div>

          <p v-if="injectedKeys.length" class="lc-section-desc">
            已注入基座字段：{{ injectedKeys.join('、') }}
          </p>

          <!--
            「注入到基座的数据在 JS 里怎么拿」。
            用户在页面上配完注入，下一步通常是写事件或初始化代码去用它，
            而这一步恰恰没有任何可见线索：既不知道窗口上叫什么，也不知道
            本模块的数据与基座数据分别落在哪个名字上。
            这里按「页面级 / 模块级」两档给可直接复制的一行，比只写一句
            「支持全局变量」有用得多。
          -->
          <details v-if="injectedKeys.length || hasInitActions" class="lc-js-hint">
            <summary>在 JS 里怎么用这些注入的数据</summary>
            <div class="lc-js-hint-body">
              <p class="lc-js-hint-line">
                <span class="lc-js-hint-label">页面初始化代码 / 任何事件里</span>
                <code>{{ jsPageHint }}</code>
              </p>
              <p class="lc-js-hint-line">
                <span class="lc-js-hint-label">本模块的事件里（形参）</span>
                <code>{{ jsModuleHint }}</code>
              </p>
              <p class="lc-js-hint-line">
                <span class="lc-js-hint-label">控制台里核对当前值</span>
                <code>{{ jsConsoleHint }}</code>
              </p>
              <p class="lc-section-desc is-faint">
                注入是按 key 写进基座的，所以与 <code>baseData</code> 里同名的 key
                <b>会覆盖底稿</b>（这也是「先拉一份主数据」的原意）。
                初始化代码（页面设置里那段）最先执行，之后才是接口请求与注入，
                接口回来还会再注入一次 —— 因此这里读到的一定是最新一份。
              </p>
            </div>
          </details>
        </section>
      </template>

      <!-- ============ JSON ============ -->
      <template v-else>
        <section class="lc-section lc-json-section">
          <div class="lc-section-head">
            <span class="lc-section-title">页面 JSON</span>
            <button type="button" class="lc-mini-action" @click="emit('jsonApply')">应用</button>
          </div>
          <p class="lc-section-desc">
            页面整体由这份 JSON 描述：`blocks` 是模块顺序，`dataSources` 是数据源，
            `initActions` 是页面初始化注入，`initCode` 是页面打开时最先执行的 JS，
            `baseData` 是基座底稿。可直接手改，点「应用」重建画布。
          </p>
          <textarea
            class="lc-json-editor is-fill"
            spellcheck="false"
            :value="pageJson"
            @input="emit('jsonUpdate', ($event.target as HTMLTextAreaElement).value)"
          />
          <p v-if="jsonError" class="lc-json-error">{{ jsonError }}</p>
        </section>
      </template>
    </div>
  </aside>
</template>

<style scoped>
.lc-inspector {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--surface);
  border-left: 1px solid var(--border);
}

.lc-tabs {
  display: flex;
  flex: 0 0 auto;
  margin-top: 0.5rem;
  border-bottom: 1px solid var(--border);
}

/* ---------- 一级作用域切换 ---------- */
.lc-scope {
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.25rem;
  margin: 0.5rem 0.55rem 0;
  padding: 0.2rem;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-base);
}

.lc-scope-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.1rem;
  min-width: 0;
  padding: 0.28rem 0.45rem;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  box-shadow: none;
  text-align: left;
}

.lc-scope-btn:hover {
  background: var(--surface-raised);
}

.lc-scope-btn.active {
  border-color: var(--primary);
  background: var(--surface-raised);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05);
}

.lc-scope-label {
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--text-muted);
}

.lc-scope-btn.active .lc-scope-label {
  color: var(--primary-hover);
}

/* 副标题写「当前作用对象」：模块名 / 模块数，让两个格子各自说明改的是什么 */
.lc-scope-meta {
  max-width: 100%;
  overflow: hidden;
  font-size: 10px;
  line-height: 1.3;
  color: var(--text-faint);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lc-tab {
  flex: 1;
  padding: 0.5rem 0.2rem;
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 650;
  color: var(--text-faint);
  transition: color var(--transition-fast), border-color var(--transition-fast);
  border-radius: 0;
}

.lc-tab:hover {
  color: var(--text-muted);
  box-shadow: none;
  transform: translateY(0);
}

.lc-tab.active {
  color: var(--primary-hover);
  border-bottom-color: var(--primary);
}

.lc-inspector-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0.7rem 0.7rem 1.2rem;
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
}

/*
 * JSON 页签：正文不再整体滚动，改成「撑满 + 编辑框自己滚」。
 *
 * 原来给编辑框固定 min-height: 24rem，在 800px 高的窗口里会短于可视区（下方留一片空白），
 * 而 JSON 又是典型「越长越好读」的内容 —— 让编辑框吃掉所有剩余高度才对。
 * 外层 overflow 同时关掉，否则会出现两层滚动条。
 */
.lc-inspector-body.is-json {
  overflow: hidden;
}

.lc-json-section {
  flex: 1;
  min-height: 0;
}

.lc-section {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.lc-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
}

.lc-section-title {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text);
}

/*
 * 标题 + 标记同一行（模块名 + 「自定义模块」）。
 *
 * 名称可能被协议里的长名字撑开，所以这里允许换行、并让标题自己独占剩余宽度：
 * 标记永远贴在名字右侧，名字再长也不会把标记挤出去。
 */
.lc-section-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.35rem;
}

/*
 * 「自定义模块」标记。
 *
 * 用描边 + 主色文字而不是实底：它是一条**信息**，不是按钮，实底会让人以为可点。
 * 与画布徽标里的「自定义」是同一个语义，只是那块在深色徽标上用白色描边。
 */
.lc-custom-tag {
  padding: 0.02rem 0.32rem;
  border: 1px solid rgba(184, 149, 106, 0.5);
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: var(--primary-hover);
}

/* 「编辑模块源代码」入口：整宽虚线按钮，视觉上弱于下面的属性控件 */
.lc-source-entry {
  border: 1px dashed var(--border-strong, var(--border));
  border-radius: 9px;
  background: rgba(184, 149, 106, 0.05);
  padding: 0.4rem 0.5rem;
}

.lc-source-badge {
  padding: 0 0.28rem;
  border-radius: 4px;
  background: var(--bg-base);
  font-family: var(--font-mono, monospace);
  font-size: 9px;
  color: var(--text-faint);
}

.lc-source-open {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.3rem;
  width: 100%;
  margin-top: 0.4rem;
  padding: 0.35rem 0.5rem;
  border: 1px solid var(--primary-ring, rgba(184, 149, 106, 0.5));
  border-radius: 8px;
  background: var(--surface);
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 650;
  color: var(--primary-hover);
}

.lc-source-open:hover {
  background: var(--primary-light);
  border-color: var(--primary);
}

.lc-source-open svg {
  width: 0.8rem;
  height: 0.8rem;
}

.lc-section-desc {
  margin: 0;
  font-size: 10px;
  line-height: 1.6;
  color: var(--text-faint);
}

.lc-section-desc code {
  padding: 0 0.2rem;
  border-radius: 3px;
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
  font-size: 10px;
}

.lc-section-actions {
  display: flex;
  align-items: center;
  gap: 0.25rem;
}

.lc-fields {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.lc-inline-field {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.lc-inline-field.is-stack {
  flex-direction: column;
  align-items: stretch;
  gap: 0.2rem;
}

.lc-inline-field > span {
  flex: 0 0 4.2rem;
  font-size: var(--text-xs);
  color: var(--text-muted);
  font-weight: 650;
}

.lc-inline-field.is-stack > span {
  flex: none;
}

.lc-inspector :where(
  input[type='text'],
  input[type='number'],
  select,
  textarea
) {
  width: 100%;
  padding: 0.3rem 0.45rem;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-raised);
  font-size: var(--text-sm);
  color: var(--text);
}

.lc-inspector :where(input[type='color']) {
  width: 2rem;
  height: 1.7rem;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: transparent;
}

.lc-inspector :where(textarea) {
  resize: vertical;
  line-height: 1.55;
}

.lc-mini-action {
  padding: 0.2rem 0.45rem;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface-raised);
  box-shadow: none;
  font-size: 10px;
  font-weight: 650;
  color: var(--text-muted);
}

.lc-mini-action:hover:not(:disabled) {
  border-color: var(--primary);
  color: var(--primary-hover);
}

.lc-mini-action.is-active {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
}

.lc-mini-btn {
  width: 1.15rem;
  height: 1.15rem;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  box-shadow: none;
  color: var(--text-faint);
  font-size: 0.75rem;
  line-height: 1;
}

.lc-mini-btn:hover {
  background: var(--danger-light);
  color: var(--danger);
}

.lc-placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.4rem;
  padding: 2rem 1rem;
  text-align: center;
  color: var(--text-faint);
  font-size: var(--text-sm);
}

.lc-placeholder span {
  font-size: 1.4rem;
  opacity: 0.6;
}

.lc-placeholder p {
  margin: 0;
}

/* ---------- 数据源卡片 ---------- */
.lc-source-card {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  padding: 0.55rem;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-raised);
}

.lc-source-head {
  display: flex;
  align-items: center;
  gap: 0.3rem;
}

.lc-source-name {
  flex: 1;
  min-width: 0;
  padding: 0.15rem 0.3rem !important;
  border: 1px solid transparent !important;
  background: transparent !important;
  font-size: var(--text-sm);
  font-weight: 650;
}

.lc-source-name:hover {
  border-color: var(--border) !important;
  background: var(--surface) !important;
}

.lc-source-kind {
  flex: 0 0 auto;
  padding: 0.05rem 0.35rem;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 700;
}

.lc-source-kind.is-http {
  background: rgba(93, 137, 199, 0.14);
  color: #4c7bb5;
}

.lc-source-kind.is-base {
  background: var(--primary-light);
  color: var(--primary-hover);
}

/* 未被使用 = 灰色虚线感，与「接口 / 基座」两种真实类型区分开，不抢注意力 */
.lc-source-kind.is-idle {
  background: transparent;
  color: var(--text-tertiary);
  border: 1px dashed var(--border-strong);
  font-weight: 600;
}

/* 整张卡片降一档：未使用的数据源在列表里应当「退到背景」，一眼看出哪些在生效 */
.lc-source-card.is-idle {
  opacity: 0.78;
  border-style: dashed;
}

.lc-source-card.is-idle:focus-within {
  opacity: 1;
}

/* ---------- 数据源 id（ctx.fetch 的第一个参数） ---------- */
/**
 * 一行放下：标签 + id + 复制按钮。
 *
 * 与「模块 id」那块（`.lc-block-id`，虚线框、两块上下叠）刻意不同：
 * 那张是模块属性里唯一的主角元素，用的是卡片级留白；这里排在数据源卡片
 * 的名称与摘要之间，卡片本身已经有边框，再套一层虚线框会显得框套框。
 * 所以只做一条浅色底 + 等宽字，让它读起来像「这串字符可以拿走」。
 */
.lc-source-id {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  min-width: 0;
  margin-top: 0.05rem;
  padding: 0.1rem 0.25rem 0.1rem 0.3rem;
  border-radius: 6px;
  background: var(--surface-subtle, rgba(184, 149, 106, 0.05));
}

.lc-source-id-label {
  flex: 0 0 auto;
  font-size: 10px;
  color: var(--text-faint);
}

.lc-source-id-value {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10px;
  color: var(--text-muted);
  text-overflow: ellipsis;
  white-space: nowrap;
  /* 双击 / 三击就能整串选中，兜住「复制按钮不可用」的情况 */
  user-select: all;
}

/* 复制失败时把 id 本身标出来：真正能救场的动作是「手动选中这串字符」 */
.lc-source-id:has(.lc-source-id-copy.is-failed) .lc-source-id-value {
  padding: 0.04rem 0.18rem;
  border-radius: 4px;
  background: var(--danger-light);
  color: var(--danger);
}

/* ---------- 数据模式（静态 / 动态） ---------- */
.lc-mode-switch {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.35rem;
}

.lc-mode-btn {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  padding: 0.4rem 0.5rem;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  background: var(--surface-raised);
  box-shadow: none;
  text-align: left;
  transition: border-color var(--transition-fast), background var(--transition-fast);
}

.lc-mode-btn strong {
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text-muted);
}

.lc-mode-btn em {
  font-style: normal;
  font-size: 10px;
  line-height: 1.45;
  color: var(--text-faint);
}

.lc-mode-btn:hover {
  border-color: var(--primary);
}

.lc-mode-btn.active {
  border-color: var(--primary);
  background: var(--primary-light);
}

.lc-mode-btn.active strong {
  color: var(--primary-hover);
}

/* ---------- 事件卡片 ---------- */
.lc-event-card {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-top: 0.4rem;
  padding: 0.5rem;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-raised);
}

.lc-event-head {
  display: flex;
  align-items: center;
  gap: 0.3rem;
}

.lc-event-trigger {
  flex: 0 0 auto;
}

.lc-event-trigger select {
  padding: 0.15rem 0.25rem !important;
  font-size: 10px;
}

.lc-event-target {
  flex: 1;
  min-width: 0;
}

.lc-event-target select,
.lc-event-target input {
  width: 100%;
  padding: 0.15rem 0.3rem !important;
  font-size: 11px;
  font-family: var(--font-mono, monospace);
}

.lc-event-enabled {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
}

.lc-event-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem;
  margin: 0;
  font-size: 10px;
  color: var(--text-faint);
}

.lc-event-meta code {
  padding: 0.02rem 0.22rem;
  border-radius: 3px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: 10px;
}

.lc-event-warn {
  margin: 0;
  font-size: 10px;
  color: var(--text-faint);
}

/*
 * 事件通信：本模块已注册的监听 + 整页「谁在听什么」。
 *
 * 与上面那些「提示」不同，这两块的定位是**诊断工具**：事件没反应时，
 * 用户最先怀疑的是自己的 emit 名字，而清单能立刻证实「这个名字有没有人听」。
 * 所以样式上给一点实体感（虚线框 + 浅底），让人愿意去看，而不是当灰字忽略。
 */
.lc-bus-listen {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.22rem;
  margin: 0;
  padding: 0.24rem 0.36rem;
  border: 1px dashed rgba(184, 149, 106, 0.34);
  border-radius: 4px;
  background: rgba(184, 149, 106, 0.05);
  font-size: 10px;
  color: var(--text-faint);
}

.lc-bus-listen-label {
  color: var(--text-soft);
}

.lc-bus-chip {
  padding: 0.02rem 0.3rem;
  border-radius: 3px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.lc-bus-board {
  display: flex;
  flex-direction: column;
  gap: 0.22rem;
  margin-top: 0.4rem;
  padding: 0.4rem 0.5rem;
  border: 1px dashed rgba(184, 149, 106, 0.3);
  border-radius: 5px;
  background: rgba(184, 149, 106, 0.04);
}

.lc-bus-board-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.4rem;
}

.lc-bus-board-title {
  font-size: 10px;
  font-weight: 600;
  color: var(--text-soft);
}

.lc-bus-board-note {
  font-size: 9px;
  color: var(--text-faint);
  text-align: right;
}

.lc-bus-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.22rem;
  font-size: 10px;
}

/* 当前选中的那个模块高亮一行：只关心「我正在改的这个」时能一眼定位 */
.lc-bus-row.is-self .lc-bus-row-owner {
  color: var(--primary-hover);
  font-weight: 600;
}

.lc-bus-row-owner {
  min-width: 3.4rem;
  color: var(--text-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.lc-event-warn.is-inline {
  margin: 0.2rem 0 0.1rem;
  padding: 0.22rem 0.34rem;
  border-left: 2px solid rgba(199, 91, 91, 0.55);
  border-radius: 3px;
  background: rgba(199, 91, 91, 0.06);
  font-size: 10px;
  line-height: 1.5;
}

/*
 * 静态检查块：与上面的总览刻意用不同的边框色（偏红），
 * 因为这里列的是「已经确认有问题」的项，不是「供参考的清单」。
 */
.lc-bus-check {
  display: flex;
  flex-direction: column;
  gap: 0.26rem;
  margin-top: 0.4rem;
  padding: 0.4rem 0.5rem;
  border: 1px dashed rgba(199, 91, 91, 0.38);
  border-radius: 5px;
  background: rgba(199, 91, 91, 0.05);
}

.lc-bus-risk {
  display: flex;
  gap: 0.3rem;
  margin: 0;
  font-size: 10px;
  line-height: 1.5;
  color: var(--danger, #c75b5b);
}

.lc-bus-risk-icon {
  flex: 0 0 auto;
  width: 0.72rem;
  height: 0.72rem;
  margin-top: 0.1rem;
  border-radius: 50%;
  background: rgba(199, 91, 91, 0.16);
  color: var(--danger, #c75b5b);
  font-size: 9px;
  font-weight: 700;
  line-height: 0.72rem;
  text-align: center;
}

.lc-bus-dead {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.22rem;
  margin: 0;
  font-size: 10px;
  color: var(--text-faint);
}

.lc-bus-dead.is-page {
  align-items: baseline;
}

.lc-bus-dead-label {
  color: var(--danger, #c75b5b);
}

.lc-bus-dead-from {
  font-size: 9px;
  color: var(--text-faint);
}

.lc-bus-chip.is-dead {
  border: 1px dashed rgba(199, 91, 91, 0.45);
  background: rgba(199, 91, 91, 0.08);
  color: var(--danger, #c75b5b);
}

/*
 * 发射历史表。
 *
 * 用等宽 + 右对齐的「命中」列，是为了让 0 与 ≥1 形成一条竖线可以扫读：
 * 一整列里只要有一个 0，就是一次没人接的发射，比逐行读事件名快得多。
 */
.lc-bus-trace {
  display: flex;
  flex-direction: column;
  gap: 0.14rem;
  margin-top: 0.4rem;
  padding: 0.4rem 0.5rem;
  border: 1px dashed rgba(184, 149, 106, 0.3);
  border-radius: 5px;
  background: rgba(184, 149, 106, 0.04);
}

.lc-bus-trace-head,
.lc-bus-trace-row {
  display: grid;
  grid-template-columns: 1.6rem 3.2rem minmax(0, 1fr) 4.2rem 2.4rem;
  align-items: baseline;
  gap: 0.3rem;
  font-size: 10px;
}

.lc-bus-trace-head {
  color: var(--text-faint);
  font-size: 9px;
  border-bottom: 1px solid rgba(184, 149, 106, 0.18);
  padding-bottom: 0.14rem;
}

.lc-bus-trace-row {
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 9.5px;
}

/* 命中 0 个：整行压暗 + 事件名标红，让「没人听」在列表里能被一眼扫到 */
.lc-bus-trace-row.is-dead .lc-bus-trace-hit {
  color: var(--danger, #c75b5b);
  font-weight: 600;
}

.lc-bus-trace-row.is-dead .lc-bus-trace-name code {
  color: var(--danger, #c75b5b);
}

.lc-bus-trace-seq {
  color: var(--text-faint);
  text-align: right;
}

.lc-bus-trace-time {
  color: var(--text-faint);
}

.lc-bus-trace-name {
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 0.26rem;
  overflow: hidden;
}

.lc-bus-trace-name code {
  flex: 0 0 auto;
  color: var(--text-soft);
}

/* payload 预览：截断到一行，不换行（不让一条长 JSON 把整块撑高） */
.lc-bus-trace-preview {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-faint);
  font-style: normal;
  font-size: 9px;
}

.lc-bus-trace-from {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-faint);
}

.lc-bus-trace-hit {
  text-align: right;
  color: var(--text-soft);
}

/*
 * 变量清单。
 * 用户变量用实心底色 + 「is-user」，与内置的 data / page 区分开：
 * 一排 chip 里如果全都长一样，用户分不清哪个是自己配的。
 */
.lc-event-vars {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.22rem;
  margin: 0;
  font-size: 10px;
  color: var(--text-faint);
}

.lc-event-vars-label {
  font-size: 10px;
}

.lc-event-var-chip {
  padding: 0.02rem 0.3rem;
  border-radius: 4px;
  border: 1px solid rgba(184, 149, 106, 0.28);
  background: transparent;
  color: var(--text-muted);
  font-size: 10px;
  font-family: var(--font-mono, ui-monospace, monospace);
  cursor: help;
}

.lc-event-var-chip.is-user {
  border-color: transparent;
  background: rgba(184, 149, 106, 0.18);
  color: var(--primary-hover);
  font-weight: 650;
}

/**
 * 由模块初始化代码 `ctx.var()` 写入的变量。
 *
 * 与属性上配的变量都属于「本模块命名空间」，但来源不同（代码 vs 配置），
 * 用虚线下划线区分：一眼能看出重名时是谁覆盖了谁，又不必再引入一种底色
 * （三种底色在 10px 的小字上会糊成一片）。
 */
.lc-event-var-chip.is-code {
  text-decoration: underline dotted;
  text-underline-offset: 2px;
}

/**
 * 模块 id 展示块。
 *
 * 用等宽 + 浅底，让它看起来像「一段可以拿走的字符串」而不是一条普通信息；
 * 复制按钮跟在同一行右侧，避免多占一行高度（右栏本来就窄）。
 */
.lc-block-id {
  margin-top: 0.45rem;
  padding: 0.4rem 0.5rem;
  border: 1px dashed var(--border-strong);
  border-radius: 8px;
  background: var(--surface-subtle, rgba(184, 149, 106, 0.05));
}

.lc-block-id-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
}

.lc-block-id-label {
  font-size: 10px;
  color: var(--text-faint);
}

.lc-block-id-value {
  display: block;
  margin-top: 0.14rem;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10px;
  color: var(--text-muted);
  word-break: break-all;
  user-select: all;
}

/**
 * 「复制模块 id」按钮。
 *
 * 旧的实现借用了 `.lc-mini-btn`（1.15rem 见方的纯文字小叉），两字中文塞进
 * 那个尺寸只能竖排成「复 / 制」，读起来像一个坏掉的小标签。这里给它自己的
 * 尺寸：图标 + 文字、宽度按内容走，整块可点。
 *
 * 三个状态各自有明确反馈：
 *   默认  —— 透明底、极淡边，视觉上退到 id 后面（id 才是主角）；
 *   hover —— 金色描边 + 浅金底，表示「这是一颗按钮」；
 *   已复制 —— 绿底绿字 + 对勾，2 秒后复原（见 copyBlockId）。
 */
.lc-block-id-copy {
  display: inline-flex;
  align-items: center;
  gap: 0.22rem;
  flex: 0 0 auto;
  padding: 0.12rem 0.42rem;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  box-shadow: none;
  color: var(--text-faint);
  font-family: var(--font-ui);
  font-size: 10px;
  font-weight: 600;
  line-height: 1.35;
  white-space: nowrap;
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast),
    color var(--transition-fast);
}

.lc-block-id-copy svg {
  width: 0.72rem;
  height: 0.72rem;
  flex: 0 0 auto;
}

/* 只有真正的浮层按钮才用的上浮/缩小在这里都要压掉：它藏在一段 10px 文字旁边，
   浮起来会和 id 抢视线，也会让整块高度跳动。 */
.lc-block-id-copy:hover:not(:disabled) {
  border-color: var(--primary-ring);
  background: var(--primary-light);
  color: var(--primary-hover);
  box-shadow: none;
  transform: none;
}

.lc-block-id-copy:active:not(:disabled) {
  transform: none;
  box-shadow: none;
}

.lc-block-id-copy.is-copied {
  border-color: var(--success-border);
  background: var(--success-bg);
  color: var(--success-text);
}

.lc-block-id-copy.is-copied:hover:not(:disabled) {
  border-color: var(--success-border);
  background: var(--success-bg);
  color: var(--success-text);
}

/* 失败态：红色，和成功态的绿形成对照；提示里说明「可手动选中复制」，
   因为下方的 id 本来就是 user-select: all，手动兜底是可行的。 */
.lc-block-id-copy.is-failed {
  border-color: rgba(199, 91, 91, 0.36);
  background: var(--danger-light);
  color: var(--danger);
}

.lc-block-id-copy.is-failed:hover:not(:disabled) {
  border-color: rgba(199, 91, 91, 0.36);
  background: var(--danger-light);
  color: var(--danger);
}

/* 复制失败时把 id 本身标出来：按钮只有三个字的宽度，
   真正能救场的动作是「手动选中这串字符」。 */
.lc-block-id:has(.lc-block-id-copy.is-failed) .lc-block-id-value {
  padding: 0.06rem 0.2rem;
  border-radius: 4px;
  background: var(--danger-light);
  color: var(--danger);
}

.lc-block-id-hint {
  margin: 0.22rem 0 0;
  font-size: 10px;
  line-height: 1.5;
  color: var(--text-faint);
}

.lc-event-vars-ns {
  margin: 0;
  font-size: 10px;
  color: var(--text-faint);
  word-break: break-all;
}

.lc-event-vars-ns code {
  padding: 0.02rem 0.22rem;
  border-radius: 3px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-muted);
  font-size: 10px;
  word-break: break-all;
}

.lc-pick-tip {
  margin: 0;
  padding: 0.3rem 0.45rem;
  border-radius: 7px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 10px;
  line-height: 1.5;
}

.lc-section-desc.is-faint {
  color: var(--text-faint);
}

.lc-source-summary {
  margin: 0;
  font-size: 10px;
  color: var(--text-faint);
  word-break: break-all;
}

.lc-source-grid {
  display: grid;
  grid-template-columns: 4.5rem 1fr;
  gap: 0.3rem;
}

.lc-source-foot {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.lc-source-result {
  flex: 1;
  min-width: 0;
  font-size: 10px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lc-source-result.is-error {
  color: var(--danger);
}

/*
 * 「试跑参数」折叠区。
 * 默认收起：它对绝大多数用户是噪音，只有「接口带占位参数 / 需要临时 token」
 * 时才展开填一组测试值。标题用 summary 本身就是按钮，不额外加一个控件。
 */
.lc-source-test {
  border: 1px dashed var(--border-subtle, rgba(0, 0, 0, 0.1));
  border-radius: 8px;
  padding: 0.25rem 0.35rem;
  background: rgba(0, 0, 0, 0.015);
}

.lc-source-test > summary {
  cursor: pointer;
  font-size: 10.5px;
  color: var(--text-secondary);
  list-style: none;
  user-select: none;
}

.lc-source-test > summary::-webkit-details-marker {
  display: none;
}

.lc-source-test > summary::before {
  content: '▸ ';
  color: var(--text-faint);
}

.lc-source-test[open] > summary::before {
  content: '▾ ';
}

.lc-source-test-body {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  margin-top: 0.35rem;
}

/*
 * 数据源的「附注」：地址里多余的 ? 被修正、取值路径没命中。
 * 单独一行且允许换行 —— 这类提示常带字段名清单，截断成一行就看不出该改哪。
 */
.lc-source-notice {
  margin: 0;
  font-size: 10px;
  line-height: 1.5;
  color: var(--primary-hover);
  word-break: break-word;
}

.lc-source-notice.is-warn {
  color: var(--danger);
}

/* 中性附注（「被调用几次」「试跑结果」这类说明，不是错误） */
.lc-source-notice.is-faint {
  color: var(--text-faint);
}

/*
 * 试跑的完整响应。
 *
 * **默认展开**：试跑的目的就是看响应，让用户再点一次「展开」是纯多余的动作。
 * 仍然保留折叠：接口可能回几十万字符，看完想把它收起来继续配下面的参数时
 * 需要一个不占屏的入口（收起后 summary 上仍有大小，随时能再展开）。
 *
 * 高度由组件按响应行数估算（见 rawViewerHeight），这里只兜住上限，
 * 避免单个接口展开就把下面的「接口2 / 接口3」全推出屏幕。
 */
.lc-test-raw {
  border: 1px dashed var(--border-subtle, rgba(0, 0, 0, 0.1));
  border-radius: 8px;
  padding: 0.25rem 0.35rem;
  background: rgba(0, 0, 0, 0.015);
}

.lc-test-raw > summary {
  cursor: pointer;
  font-size: 10.5px;
  color: var(--text-secondary);
  list-style: none;
  user-select: none;
}

.lc-test-raw > summary::-webkit-details-marker {
  display: none;
}

.lc-test-raw > summary::before {
  content: '▸ ';
  color: var(--text-faint);
}

.lc-test-raw[open] > summary::before {
  content: '▾ ';
}

.lc-test-raw-meta {
  margin-left: 0.35rem;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}

.lc-test-raw-truncated {
  margin-left: 0.35rem;
  color: var(--danger);
}

/*
 * 高度与滚动交给内部的 Monaco：它自己管行高、折叠与滚动条，
 * 外层再套一层 `max-height + overflow` 会出现「两个滚动条」互相抢手势。
 */
.lc-test-raw-body {
  margin-top: 0.35rem;
  border-radius: 6px;
  background: var(--bg-base, #fff);
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.08));
  overflow: hidden;
}

/*
 * 「在 JS 里怎么用注入的数据」折叠块。
 *
 * 与「试跑参数」同款虚线折叠：它不是每次都要看，但用户写事件的第一分钟一定会找它。
 * 代码用等宽字体并允许横向滚动 —— 这行代码是要被复制到事件里的，
 * 折行会让「哪里是注释、哪里是代码」看不清。
 */
.lc-js-hint {
  border: 1px dashed var(--border-subtle, rgba(0, 0, 0, 0.1));
  border-radius: 8px;
  padding: 0.3rem 0.4rem;
  background: rgba(0, 0, 0, 0.015);
}

.lc-js-hint > summary {
  cursor: pointer;
  font-size: 10.5px;
  color: var(--text-secondary);
  list-style: none;
  user-select: none;
}

.lc-js-hint > summary::-webkit-details-marker {
  display: none;
}

.lc-js-hint > summary::before {
  content: '▸ ';
  color: var(--text-faint);
}

.lc-js-hint[open] > summary::before {
  content: '▾ ';
}

.lc-js-hint-body {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  margin-top: 0.4rem;
}

.lc-js-hint-line {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  margin: 0;
  min-width: 0;
}

.lc-js-hint-label {
  font-size: 10px;
  color: var(--text-faint);
}

.lc-js-hint-line code {
  display: block;
  padding: 0.3rem 0.4rem;
  border-radius: 6px;
  background: var(--bg-base, #fff);
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.08));
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--text-secondary);
  white-space: pre;
  overflow-x: auto;
}

/*
 * 数据源卡片里的「能填哪些字段」+「这条路径取到了什么」。
 * 与属性面板的绑定区同一套视觉：字段清单是灰的参考信息，自检按 ok/warn/error
 * 三档着色 —— 用户在数据源这一层也能一眼看出路径写对没有，不必来回切到模块里。
 */
.lc-source-hint {
  margin: 0;
  font-size: 10px;
  line-height: 1.5;
  color: var(--text-faint);
  word-break: break-word;
}

.lc-binding-status {
  margin: 0;
  font-size: 10px;
  line-height: 1.5;
  word-break: break-word;
  color: var(--text-faint);
}

.lc-binding-status.is-ok {
  color: var(--primary-hover);
}

.lc-binding-status.is-warn {
  color: var(--warning, #b8860b);
}

.lc-binding-status.is-error {
  color: var(--danger);
}

/* ---------- 初始化动作 ---------- */
.lc-section-empty {
  margin: 0;
  font-size: 10px;
  color: var(--text-faint);
}

/* ---------- 页面 script 外链 ---------- */
.lc-ext-card {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding: 0.45rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface-raised);
}

/* 勾选框 + 序号并排：序号就是加载顺序，勾选框控制「这次要不要加载」 */
.lc-init-field.is-inline {
  flex: 0 0 auto;
  flex-direction: row;
  align-items: center;
  gap: 0.25rem;
}

.lc-ext-enabled {
  width: 0.95rem;
  height: 0.95rem;
  margin: 0;
  accent-color: var(--accent, #8a7a5c);
}

/* 序号用等宽数字：位数一变（9 → 10）列表里的对齐不该跟着跳 */
.lc-ext-seq {
  min-width: 1.1em;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}

.lc-ext-name {
  font-size: 11px;
}

/*
 * 加载状态：三种颜色。
 * 失败那条要能一眼挑出来（地址打错是最常见的情况），
 * 「加载中」用中性色，因为它随时会变成绿或红，不该抢注意力。
 */
.lc-ext-status {
  margin: 0;
  font-size: 10px;
  line-height: 1.5;
  word-break: break-all;
  color: var(--text-faint);
}

.lc-ext-status.is-loading {
  color: var(--text-muted);
}

.lc-ext-status.is-ready {
  color: var(--success, #3f7a4f);
}

.lc-ext-status.is-error {
  color: var(--danger);
}

.lc-section-desc.is-warn {
  color: var(--warning, #b8860b);
}

.lc-init-card {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  padding: 0.5rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface-raised);
}

.lc-init-row {
  display: flex;
  align-items: center;
  gap: 0.3rem;
}

.lc-init-field {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.18rem;
}

.lc-init-field > span {
  font-size: 10px;
  font-weight: 650;
  color: var(--text-muted);
}

/* ---------- JSON ---------- */
.lc-json-editor {
  width: 100%;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  line-height: 1.5;
}

/*
 * 撑满剩余高度：`flex: 1 1 0` + `min-height: 0` 是必须的组合，
 * 少一个都会退化成「按内容高度撑开」，textarea 一旦有内容就把外层顶出去。
 */
.lc-json-editor.is-fill {
  flex: 1 1 0;
  min-height: 8rem;
  resize: none;
  overflow: auto;
  tab-size: 2;
}

.lc-json-error {
  margin: 0;
  font-size: 10px;
  color: var(--danger);
}
</style>

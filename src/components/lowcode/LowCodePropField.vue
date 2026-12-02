<script setup lang="ts">
/**
 * 单个属性的编辑器：字面量输入 + 「绑定数据源」切换。
 *
 * 这是设计稿里「属性1 / 属性2 / 属性N → 动态，不同模块不同」的落点：
 * 字段清单来自协议（`propsSchema`），所以不同模块自然呈现不同的属性；
 * 每个字段还能在「写死一个值」和「绑定到数据源」之间切换。
 *
 * 绑定面板刻意只让用户填「数据源 + 取值路径」两项：
 *  - 数据源决定数据从哪来（外部接口 / 页面基座）；
 *  - 路径决定取其中的哪一段（如 `list`、`data.rows`）。
 * 抽象层级再往上（写表达式 / 模板函数）会让非技术用户无从下手。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  LowCodeDataSource,
  LowCodeFieldSchema,
  LowCodePropValue,
  LowCodeRequestOverride,
  LowCodeRequestParam,
} from '@shared/lowcode/types'
import type { LowCodeBlockVar } from '@shared/lowcode/vars'
import { MODULE_VAR_SOURCE_VALUE, isModuleVarBinding, normalizeVarName, varNameProblem } from '@shared/lowcode/vars'
import LowCodeParamEditor from './LowCodeParamEditor.vue'
import LowCodeCodeEditor from './LowCodeCodeEditor.vue'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import { hasRequestDraft, hasRequestOverride, urlQueryOf } from '@shared/lowcode/request'

const { t } = useI18n({ useScope: 'global' })

const props = defineProps<{
  fieldKey: string
  schema: LowCodeFieldSchema
  modelValue: LowCodePropValue | undefined
  /** 页面可用数据源 */
  dataSources: LowCodeDataSource[]
  /** 实例默认绑定的数据源（协议声明了 data.binding 时由属性面板预选） */
  defaultSourceId?: string
  /** 基座数据里有哪些顶层 key（做路径提示） */
  baseKeys: string[]
  /**
   * 当前模块的 id。
   *
   * 只用于拼「变量在 window 上的完整路径」提示，不参与求值 ——
   * 但少了它就没法告诉用户「去控制台里敲什么」，而按模块隔离的命名空间
   * 光靠变量名是猜不出来的。
   */
  blockId?: string
  /**
   * 本模块已声明的全部变量（含当前属性自己的那条）。
   *
   * 由属性面板整体算好传进来，而不是让每个字段各自去扫模块：
   * 一个模块十几个字段，逐个 `blockVarEntries()` 会把同一份遍历做十几遍。
   */
  moduleVars?: LowCodeBlockVar[]
  /**
   * 参数插值提示里要列的本模块变量名（含 `ctx.var()` 写的那些）。
   *
   * 与上面的 `moduleVars` 分开传：那个是「属性上的全局变量」条目，供变量下拉用
   * （写回 `binding.global`）；而 `ctx.var()` 的变量只是运行时存在命名空间里，
   * 不能出现在「选一个变量名绑到属性上」的下拉里，但**可以**被参数插值引用。
   */
  paramVarNames?: string[]
  /**
   * 绑定态的自检结果：这个字段**现在实际取到什么**。
   *
   * 由属性面板按「和画布完全相同的求值规则」算好传进来。之所以必须显示：
   * 绑定出错时画布上只是一个空白/占位符，与「接口真没数据」长得一样；
   * 而这条绑定到底是成功了但值为空、还是路径压根没命中，只有这里说得清。
   */
  bindingStatus?: { text: string; level: 'ok' | 'warn' | 'error' }
}>()

const emit = defineEmits<{
  'update:modelValue': [value: LowCodePropValue]
}>()

const current = computed<LowCodePropValue>(
  () => props.modelValue ?? { kind: 'literal', value: props.schema.default },
)

const isBinding = computed(() => current.value.kind === 'binding')

/**
 * 这条绑定是不是「读本模块变量」。
 *
 * 与 `isBinding` 分开：绑定态下「数据源 + 路径」两块控件都还在，只是语义变了 ——
 * 路径的第一段是**变量名**而不是数据源里的字段。文案与提示都按它切换，
 * 否则用户在「本模块变量」下看到的仍是「基座可用字段：titleMain、orders」，
 * 照着填进去必然取不到值。
 */
const isVarBinding = computed(() => isModuleVarBinding(current.value))

/** 路径框的提示语：两种模式下第一段的含义不同，提示必须跟着变 */
const pathPlaceholder = computed(() =>
  isVarBinding.value
    ? t('lowcode.bindingVarPathPlaceholder')
    : '取值路径，如 list / data.rows（留空=整份）',
)

/** 路径里已经填的变量名（第一段），给变量 chip 高亮用 */
const pickedVarName = computed(() => {
  if (!isVarBinding.value) return ''
  const text = String(binding.value.path ?? '').trim()
  const match = /^([^.[\]]+)/.exec(text)
  return match ? match[1].trim() : ''
})

/**
 * 切换数据来源。
 *
 * 「本模块变量」与其它档的路径含义不同，所以要顺手把路径清掉：
 * 从接口切过来时旧路径是 `data.rows`（数据源里的字段），留着就变成
 * 「变量 data 的子路径 rows」—— 一个不存在的变量，页面上直接空白，
 * 而用户以为自己只是换了来源。
 */
function onSourceChange(next: string) {
  const wasVar = isVarBinding.value
  const willVar = next === MODULE_VAR_SOURCE_VALUE
  if (wasVar !== willVar) {
    /**
     * 进 / 出这一档时连变量名一起清：留着旧名字会登记出一个「指向本模块变量
     * 的变量」，即自己指向自己 —— 取值永远是 undefined，且面板上还看得见它。
     */
    setBinding({ sourceId: next, path: '', global: '' })
    return
  }
  setBinding({ sourceId: next })
}

/** 点变量 chip：换第一段，保留后面的子路径 */
function pickVar(name: string) {
  const text = String(binding.value.path ?? '').trim()
  const match = /^([^.[\]]+)([\s\S]*)$/.exec(text)
  const rest = match ? match[2].replace(/^\./, '').trim() : ''
  setBinding({ path: rest ? `${name}.${rest}` : name })
}

/** 绑定按钮两种状态的提示文案：属性面板是全中文编辑器，与同文件其它文案保持一致。 */
const BIND_TOOLTIP_ON = '绑定到数据源'
const BIND_TOOLTIP_OFF = '取消绑定'

/**
 * 「绑定到数据源」按钮的悬浮提示。
 *
 * 用项目里的 FloatingTooltip（`useFloatingTooltip` + `<FloatingTooltip>`）而不是原生
 * `title`：原生 title 由浏览器绘制，延迟长、样式不可控，和面板其它提示不一致。
 * 文案随绑定态切换，所以放在 `mouseenter` 里按当前状态取。
 */
const { tooltip: bindTooltip, show: showBindTooltip, hide: hideBindTooltip } = useFloatingTooltip()

function onBindEnter(event: MouseEvent) {
  showBindTooltip(event, isBinding.value ? BIND_TOOLTIP_OFF : BIND_TOOLTIP_ON)
}

const literal = computed(() => {
  const value = current.value.kind === 'literal' ? current.value.value : ''
  return value
})

const binding = computed(() =>
  current.value.kind === 'binding'
    ? {
        sourceId: current.value.sourceId ?? '',
        path: current.value.path ?? '',
        global: current.value.global ?? '',
        request: current.value.request,
      }
    : { sourceId: '', path: '', global: '', request: undefined as LowCodeRequestOverride | undefined },
)

function setLiteral(value: unknown) {
  emit('update:modelValue', { kind: 'literal', value })
}

/**
 * 改绑定。
 *
 * `global` 单独处理（用 `in` 判断而不是 `??`）：它是唯一允许被「清空」的字段 ——
 * 用户删掉变量名就是要撤销这个变量，写成 `patch.global ?? 旧值` 会删不掉。
 * 落盘时值为空就整条去掉，页面 JSON 里不留 `"global": ""` 这种噪音。
 */
function setBinding(patch: Partial<{ sourceId: string; path: string; global: string; request: LowCodeRequestOverride | undefined }>) {
  const next: Extract<LowCodePropValue, { kind: 'binding' }> = {
    kind: 'binding',
    sourceId: patch.sourceId ?? binding.value.sourceId,
    path: patch.path ?? binding.value.path,
  }
  const global = 'global' in patch ? (patch.global ?? '') : binding.value.global
  if (global.trim()) next.global = global
  /**
   * 参数覆盖单独判空：清空所有参数时必须把 `request` 整条删掉，
   * 而不是留一个 `{}`。留着空对象会让「这条绑定有没有自定义参数」说不清，
   * 也会让调用键多出一段空指纹，看起来像另一次调用。
   *
   * 判空同样用 `hasRequestDraft`：这里如果把「只有草稿行」的 request 丢掉，
   * 上面 `setRequest` 刚保住的那一行又会被这一步删掉。
   */
  const request = 'request' in patch ? patch.request : binding.value.request
  if (hasRequestDraft(request)) next.request = request as LowCodeRequestOverride
  emit('update:modelValue', next)
}

function toggleBinding() {
  if (isBinding.value) {
    // 切回字面量时尽量保住用户已填的内容，避免「点了两下什么都没了」
    setLiteral(props.schema.default ?? '')
    return
  }
  emit('update:modelValue', {
    kind: 'binding',
    sourceId: props.defaultSourceId || props.dataSources[0]?.id || '',
    path: '',
  })
}

/* ------------------------------------------------ 本次调用的参数（接口专用） */

/**
 * 当前绑定选中的是不是一个**接口**数据源。
 *
 * 只有接口才有「传参」这回事：基座是内存取值，没有请求可发。
 * 用计算属性而不是在模板里写 `dataSources.find(...)`，是因为模板里会
 * 每帧重算一遍数组查找。
 */
const boundHttpSource = computed(() => {
  const sourceId = binding.value.sourceId
  if (!sourceId) return undefined
  const source = props.dataSources.find((item) => item.id === sourceId)
  return source && source.kind === 'http' ? source : undefined
})

/** 这条绑定是否已经配了自定义参数（决定标题上要不要挂一个「已覆盖」标记） */
const hasCustomRequest = computed(() => hasRequestOverride(binding.value.request))

/** 本次调用的 query 参数 */
const requestQuery = computed<LowCodeRequestParam[]>(() => binding.value.request?.query ?? [])

/** 本次调用的 header 覆盖（与 query 同形状：一行一个 key/value） */
const requestHeaders = computed<LowCodeRequestParam[]>(() => binding.value.request?.headers ?? [])

/**
 * 本次覆盖里，哪些参数**替换掉了地址里写死的同名参数**。
 *
 * 这是面板上最容易误解的一处：用户在地址里写了 `page=1`，又在模块里填 `page=2`，
 * 若不说清「是替换」，看到请求里有两个 page 就会以为模块参数没生效。
 * 只列真正撞上的那几项，没撞上的不显示（否则等于把地址参数表抄一遍）。
 */
const overriddenUrlParams = computed(() =>
  urlQueryOf(boundHttpSource.value?.url ?? '').filter((item) =>
    requestQuery.value.some((entry) => entry.key === item.key),
  ),
)

/**
 * 写参数：整体重建 `request`。
 *
 * 每次都传完整的值而不是「局部 patch」：`request` 是个小对象，
 * 整体重建能保证「删掉最后一行 → request 消失」这条逻辑只有一处。
 */
function setRequest(patch: Partial<LowCodeRequestOverride>) {
  const next: LowCodeRequestOverride = {
    ...(binding.value.request ?? {}),
    ...patch,
  }
  // 空数组 / 空串一律删掉，落盘时不留 `query: []` 这种噪音
  if (!next.query?.length) delete next.query
  if (!next.headers?.length) delete next.headers
  if (!next.body?.trim()) delete next.body
  if (!next.method) delete next.method
  /**
   * 判空用 `hasRequestDraft` 而不是 `hasRequestOverride`。
   *
   * 用户点「+ 参数」只是**开了一行草稿**（还没敲参数名），此时 `hasRequestOverride`
   * 会说「没写东西」，于是整条 `request` 被删掉，刚加的那一行立刻消失 ——
   * 表现就是「按钮点了没反应」。
   */
  setBinding({ request: hasRequestDraft(next) ? next : undefined })
}

function onRequestQueryChange(value: LowCodeRequestParam[]) {
  setRequest({ query: value })
}

function onRequestHeadersChange(value: LowCodeRequestParam[]) {
  setRequest({ headers: value })
}

/**
 * 本次调用覆盖的请求体（空串 = 没覆盖，沿用接口默认）。
 *
 * 走 computed 而不是模板里写 `binding.request?.body ?? ''`：
 * 编辑器要的是字符串，`undefined` 会让 Monaco 把 model 置成 `undefined`
 * 再被写回成 "undefined" 字样。
 */
const requestBody = computed(() => binding.value.request?.body ?? '')

/** POST/PUT 才有请求体，GET/DELETE 不显示这个框 */
const requestMethod = computed(() => binding.value.request?.method || boundHttpSource.value?.method || 'GET')

/* ------------------------------------------------ 全局变量（事件代码里直接用） */

/**
 * 变量名有问题时的说明；合法 / 未填返回空串。
 *
 * 只在「确实会被改写」时提示：`articles` 什么都不显示，`my list` 才提示
 * 「会规范成 my_list」。永远显示一条说明会变成噪音。
 */
const globalProblem = computed(() => varNameProblem(binding.value.global))

/** 变量在 window 上的访问路径（按模块隔离后的完整写法） */
const globalAccessPath = computed(() => {
  const name = binding.value.global.trim()
  if (!name || !props.blockId) return ''
  return `window.__LC_MODULES__[${JSON.stringify(props.blockId)}].${normalizedName.value}`
})

/** 规范后的变量名（模板里要显示「你实际写什么」而不是原始输入） */
const normalizedName = computed(() =>
  normalizeVarName(binding.value.global),
)

/* ------------------------------------------------ 已有变量清单（唯一性提示） */

/**
 * 本模块里**别的属性**已经占用的变量名。
 *
 * 要排除当前属性自己那条：它显示在输入框里，不是「别人占用了」，列进来会让
 * 用户以为自己的名字冲突了。同时刻意**保留重名项**（不去重）——
 * 正因为变量名必须唯一，用户才需要看清「谁和谁撞了」。
 */
const otherVars = computed(() =>
  (props.moduleVars ?? []).filter((item) => item.propKey !== props.fieldKey),
)

/**
 * 参数插值提示里要列的本模块变量名。
 *
 * 用**全部**变量（含当前属性自己那条）：参数里引用本模块变量时，「这个模块
 * 有哪些名字」才是用户要看的清单，排除自己那条反而会漏掉最常用的一个
 * （「把本列表的第一行 id 传给详情接口」—— 那个 id 恰好来自当前绑定的变量）。
 *
 * 有 `paramVarNames` 时以它为准：它是「属性变量 + ctx.var() 变量」的全集，
 * 而 `moduleVars` 只有属性那一半 —— 少了 ctx.var() 写的名字，用户在提示里
 * 找不到自己刚在初始化代码里声明的变量，会以为插值不支持它。
 */
const moduleVarNames = computed(() => {
  const fromPanel = props.paramVarNames
  if (fromPanel?.length) return fromPanel
  return (props.moduleVars ?? []).map((item) => item.name)
})

/** 当前填的名字撞上了别的属性上的变量 */
const conflictedVar = computed(() => {
  const name = normalizedName.value
  if (!name) return undefined
  return otherVars.value.find((item) => item.name === name)
})

/** 下拉是否展开 */
const pickerOpen = ref(false)

function togglePicker() {
  pickerOpen.value = !pickerOpen.value
}

function closePicker() {
  pickerOpen.value = false
}

/**
 * 点空白处收起。
 *
 * 只在展开期间挂监听：属性面板里一次会渲染十来个字段，每个都常驻一个
 * document 监听既不必要，也会让「点别处收起了三个下拉」这种怪现象更容易发生。
 */
function onDocumentPointerDown(event: PointerEvent) {
  const root = pickerRoot.value
  if (root && !root.contains(event.target as Node)) closePicker()
}

const pickerRoot = ref<HTMLElement | null>(null)

watch(pickerOpen, (open) => {
  if (open) document.addEventListener('pointerdown', onDocumentPointerDown, true)
  else document.removeEventListener('pointerdown', onDocumentPointerDown, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
})

/* 数字 / 布尔 / 颜色 的写法差异集中在这几个 setter 里 */
function onNumberInput(event: Event) {
  const raw = (event.target as HTMLInputElement).value
  const parsed = Number(raw)
  setLiteral(Number.isFinite(parsed) ? parsed : 0)
}

function onTextInput(event: Event) {
  setLiteral((event.target as HTMLInputElement | HTMLTextAreaElement).value)
}

function onBoolInput(event: Event) {
  setLiteral((event.target as HTMLInputElement).checked)
}

/* list 类型：数组的增删改 */
const listValue = computed(() => {
  const value = current.value.kind === 'literal' ? current.value.value : []
  return Array.isArray(value) ? value : []
})

const itemFields = computed(() => props.schema.itemFields ?? {})

function addRow() {
  const blank: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(itemFields.value)) {
    blank[key] = field.default ?? ''
  }
  setLiteral([...listValue.value, blank])
}

function removeRow(index: number) {
  setLiteral(listValue.value.filter((_, i) => i !== index))
}

function updateRow(index: number, key: string, value: unknown) {
  const next = listValue.value.map((row, i) => {
    if (i !== index) return row
    if (row && typeof row === 'object') return { ...(row as Record<string, unknown>), [key]: value }
    return { [key]: value }
  })
  setLiteral(next)
}

function rowValue(row: unknown, key: string): string {
  if (!row || typeof row !== 'object') return ''
  const value = (row as Record<string, unknown>)[key]
  return value == null ? '' : String(value)
}

/* table 类型的列定义编辑 */
const columns = computed(() => {
  const value = current.value.kind === 'literal' ? current.value.value : []
  return Array.isArray(value) ? value : []
})

function addColumn() {
  setLiteral([...columns.value, { key: '', label: '' }])
}

function removeColumn(index: number) {
  setLiteral(columns.value.filter((_, i) => i !== index))
}

function updateColumn(index: number, patch: Record<string, string>) {
  setLiteral(
    columns.value.map((column, i) =>
      i === index && column && typeof column === 'object'
        ? { ...(column as Record<string, unknown>), ...patch }
        : column,
    ),
  )
}

function columnValue(column: unknown, key: string): string {
  if (!column || typeof column !== 'object') return ''
  const value = (column as Record<string, unknown>)[key]
  return value == null ? '' : String(value)
}

/* JSON 类型：用 textarea 直接改，失焦时解析 */
const jsonText = ref('')
const jsonError = ref('')

function syncJsonText() {
  const value = current.value.kind === 'literal' ? current.value.value : {}
  jsonText.value = JSON.stringify(value ?? {}, null, 2)
  jsonError.value = ''
}

function commitJson() {
  try {
    setLiteral(JSON.parse(jsonText.value || '{}'))
    jsonError.value = ''
  } catch (error) {
    jsonError.value = error instanceof Error ? error.message : 'JSON 解析失败'
  }
}
</script>

<template>
  <div class="lc-field" :class="{ 'is-binding': isBinding }">
    <div class="lc-field-head">
      <label class="lc-field-label" :title="schema.description">
        {{ schema.title || fieldKey }}
      </label>
      <button
        v-if="schema.bindable"
        type="button"
        class="lc-field-bind"
        :class="{ active: isBinding }"
        :aria-label="isBinding ? BIND_TOOLTIP_OFF : BIND_TOOLTIP_ON"
        @mouseenter="onBindEnter"
        @mouseleave="hideBindTooltip"
        @click="toggleBinding"
      >
        <span aria-hidden="true">⛓</span>
      </button>
      <FloatingTooltip v-if="schema.bindable" :tooltip="bindTooltip" />
    </div>

    <!-- 绑定态：只显示「数据源 + 路径」 -->
    <div v-if="isBinding" class="lc-binding">
      <select
        :value="binding.sourceId"
        @change="onSourceChange(($event.target as HTMLSelectElement).value)"
      >
        <option value="">页面基座（直接读 baseData / 初始化注入）</option>
        <!--
          「本模块变量」这一项始终列出：它是「读本模块已有变量」的入口，
          没有变量时不该消失 —— 正是「找不到入口」才会让人以为框架不支持。
          没有变量时的引导写在下面的提示里（怎么造出一个变量）。
        -->
        <option :value="MODULE_VAR_SOURCE_VALUE">
          本模块变量（属性上配的全局变量 / ctx.var 写的）
        </option>
        <option v-for="source in dataSources" :key="source.id" :value="source.id">
          {{ source.name }}（{{ source.kind === 'http' ? '接口' : '基座' }}）
        </option>
      </select>
      <input
        :value="binding.path"
        type="text"
        :placeholder="pathPlaceholder"
        @input="setBinding({ path: ($event.target as HTMLInputElement).value })"
      />
      <!--
        变量选择：路径的第一段必须是变量名，手敲最容易写错（大小写、下划线），
        有清单就直接点。点完保留已填的子路径（`articles.0.title` → 换变量后
        子路径不变），避免用户每换一个变量都要重打一遍。
      -->
      <div v-if="isVarBinding && moduleVarNames.length" class="lc-var-path">
        <span class="lc-var-path-label">{{ t('lowcode.bindingVarPick') }}</span>
        <button
          v-for="name in moduleVarNames"
          :key="name"
          type="button"
          class="lc-var-path-chip"
          :class="{ active: pickedVarName === name }"
          @click="pickVar(name)"
        >
          {{ name }}
        </button>
      </div>
      <!-- 还没有变量时给「怎么造一个」的直接指引，否则这一档看起来是坏的 -->
      <p v-if="isVarBinding && !moduleVarNames.length" class="lc-binding-hint is-empty">
        {{ t('lowcode.bindingVarEmpty') }}
      </p>
      <p v-if="isVarBinding" class="lc-binding-hint">
        {{ t('lowcode.bindingVarHint') }}
      </p>
      <p v-else-if="baseKeys.length" class="lc-binding-hint">
        基座可用字段：{{ baseKeys.join('、') }}
      </p>

      <!--
        本次调用参数：同一个接口在不同模块上要传不同参数（列表 A 要 type=1、
        列表 B 要 type=2），就靠这里覆盖，不必复制出「接口2」。
        只有选中接口时出现 —— 基座是内存取值，没有请求可发。
      -->
      <div v-if="boundHttpSource" class="lc-request-override">
        <div class="lc-request-head">
          <span class="lc-request-title">本次调用参数</span>
          <span v-if="hasCustomRequest" class="lc-request-badge">已覆盖接口默认值</span>
        </div>
        <p class="lc-request-desc">
          留空 = 用接口「{{ boundHttpSource.name }}」上的默认参数；
          同名参数在这里填了就以后者为准。
        </p>
        <!--
          地址里写死的参数也算「接口默认值」的一部分，覆盖时是**替换**而不是追加。
          这一点不说明白，用户会以为填了 page=2 就多传了一个参数（真实工单）。
        -->
        <p v-if="overriddenUrlParams.length" class="lc-request-desc is-override">
          地址里的
          <code v-for="item in overriddenUrlParams" :key="item.key">
            {{ item.key }}={{ item.value }}
          </code>
          已被这里替换（不会重复发送）。
        </p>

        <div class="lc-request-block">
          <span class="lc-request-label">参数（query）</span>
          <LowCodeParamEditor
            :model-value="requestQuery"
            placeholder="没有额外参数，直接用接口默认值"
            hint
            block-scope
            :block-var-names="moduleVarNames"
            @update:model-value="onRequestQueryChange"
          />
        </div>

        <div class="lc-request-block">
          <span class="lc-request-label">请求头（覆盖同名项）</span>
          <LowCodeParamEditor
            :model-value="requestHeaders"
            placeholder="没有额外请求头"
            hint
            block-scope
            :block-var-names="moduleVarNames"
            @update:model-value="onRequestHeadersChange"
          />
        </div>

        <!--
          请求体用 Monaco（json-loose）：与「页面设置 → 数据源」里的请求体同一套手感 ——
          JSON 需要括号匹配与折叠，纯 textarea 里写错一个逗号只能靠肉眼看。

          语言用 json-loose 而不是 json：值里写 `{{@titlePageInner}}` 这类插值占位
          本身不是合法 JSON 字面量，用 json 会整段标红（用户以为把请求体写坏了）。
          内容不像 JSON 时只在编辑器下方给一句灰字轻提示，不拦提交。

          刻意用 div 而不是 label：Monaco 内部有一个隐藏 textarea，被 label 包住时
          点一下标题会把焦点抢到那个隐藏元素上，光标落点全乱。

          刻意**不开** live-update：这里改的是「本模块这次调用」的请求体，
          逐字提交会让模块边打字边重发请求。失焦 / 切面板时才落盘。
        -->
        <div
          v-if="requestMethod !== 'GET' && requestMethod !== 'DELETE'"
          class="lc-request-block"
        >
          <!-- 用 lc-request-block / lc-request-label 与上面两块同一套骨架：
               .lc-inline-field 的样式在 LowCodeInspector 里是 scoped 的，
               作用不到本组件内部，标题会掉成 13px 深色，与相邻两行不一致。 -->
          <span class="lc-request-label">请求体（JSON，留空=用接口默认）</span>
          <LowCodeCodeEditor
            class="is-block-request-body"
            language="json-loose"
            :value="requestBody"
            :height="96"
            placeholder='留空则沿用接口定义的请求体，如 {"keyword": "{{keyword}}"}'
            @update:value="setRequest({ body: $event })"
          />
        </div>
      </div>

      <!--
        全局变量名：把「这条绑定的取值结果」暴露成事件代码里的裸变量。
        放在绑定面板里而不是模块设置里，因为变量就是这份数据 —— 数据源换了、
        路径改了，变量名必须跟着一起动，分成两处就会指向不同的东西。

        右侧「已有变量」按钮：变量名在模块内必须唯一，没有清单就只能靠记忆。
        展开的列表是**只读**的 —— 它回答「本模块已经有哪些名字」，
        而不是「再插入一个」。可点击列表会诱导用户以为换个名字就绕过了唯一性。
      -->
      <div v-if="!isVarBinding" ref="pickerRoot" class="lc-global-var">
        <div class="lc-global-var-head">
          <span class="lc-global-var-label">
            {{ t('lowcode.globalVar') }}
            <em>{{ t('lowcode.globalVarOptional') }}</em>
          </span>
          <span class="lc-global-var-unique">{{ t('lowcode.globalVarUnique') }}</span>
          <button
            type="button"
            class="lc-global-var-picker-btn"
            :class="{ active: pickerOpen, 'is-warn': !!conflictedVar }"
            :title="t('lowcode.globalVarPickerTitle')"
            :aria-expanded="pickerOpen"
            @click="togglePicker"
          >
            {{ t('lowcode.globalVarPicker', { count: otherVars.length }) }}
            <span aria-hidden="true">▾</span>
          </button>
        </div>

        <div v-if="pickerOpen" class="lc-global-var-picker" role="listbox" aria-readonly="true">
          <p v-if="!otherVars.length" class="lc-global-var-picker-empty">
            {{ t('lowcode.globalVarPickerEmpty') }}
          </p>
          <template v-else>
            <div
              v-for="item in otherVars"
              :key="item.propKey"
              class="lc-global-var-picker-item"
              role="option"
              :aria-selected="false"
            >
              <code>{{ item.name }}</code>
              <span>{{ t('lowcode.globalVarPickerProp', { prop: item.propTitle || item.propKey }) }}</span>
            </div>
            <p class="lc-global-var-picker-note">{{ t('lowcode.globalVarPickerReadonly') }}</p>
          </template>
        </div>

        <input
          :value="binding.global"
          type="text"
          spellcheck="false"
          :class="{ 'is-conflict': !!conflictedVar }"
          :placeholder="t('lowcode.globalVarPlaceholder')"
          @input="setBinding({ global: ($event.target as HTMLInputElement).value })"
        />
      </div>
      <p v-if="globalProblem" class="lc-global-var-warn">{{ globalProblem }}</p>
      <p v-else-if="conflictedVar" class="lc-global-var-warn">
        {{ t('lowcode.globalVarConflict', { name: normalizedName, prop: conflictedVar.propTitle || conflictedVar.propKey }) }}
      </p>
      <p v-else-if="globalAccessPath" class="lc-global-var-tip">
        {{ t('lowcode.globalVarTip', { name: normalizedName, path: globalAccessPath }) }}
      </p>

      <!--
        绑定自检：把「这条绑定现在实际取到什么」摆出来。
        没有它，取到空值和一个写错的路径在画布上都表现为空白，用户无从下手。
      -->
      <p
        v-if="bindingStatus"
        class="lc-binding-status"
        :class="`is-${bindingStatus.level}`"
      >
        {{ bindingStatus.text }}
      </p>
    </div>

    <!-- 字面量态：按类型渲染控件 -->
    <template v-else>
      <input
        v-if="schema.type === 'string'"
        type="text"
        :value="literal as string"
        :placeholder="schema.placeholder"
        @input="onTextInput"
      />

      <textarea
        v-else-if="schema.type === 'textarea'"
        :value="literal as string"
        :placeholder="schema.placeholder"
        rows="3"
        @input="onTextInput"
      />

      <input
        v-else-if="schema.type === 'number'"
        type="number"
        :value="literal as number"
        :min="schema.min"
        :max="schema.max"
        :step="schema.step ?? 1"
        @input="onNumberInput"
      />

      <label v-else-if="schema.type === 'boolean'" class="lc-switch">
        <input type="checkbox" :checked="Boolean(literal)" @change="onBoolInput" />
        <span class="lc-switch-track" aria-hidden="true"><i /></span>
        <em>{{ literal ? '开' : '关' }}</em>
      </label>

      <div v-else-if="schema.type === 'color'" class="lc-color">
        <input
          type="color"
          :value="String(literal || '#b8956a')"
          @input="setLiteral(($event.target as HTMLInputElement).value)"
        />
        <input
          type="text"
          :value="String(literal || '')"
          @input="onTextInput"
        />
      </div>

      <select
        v-else-if="schema.type === 'select'"
        :value="String(literal)"
        @change="setLiteral(($event.target as HTMLSelectElement).value)"
      >
        <option v-for="option in schema.options ?? []" :key="option" :value="option">
          {{ option }}
        </option>
      </select>

      <!-- 列表：每项一组子字段 -->
      <div v-else-if="schema.type === 'list'" class="lc-list-editor">
        <div v-for="(row, index) in listValue" :key="index" class="lc-list-row">
          <div class="lc-list-row-fields">
            <label v-for="(field, key) in itemFields" :key="key" class="lc-list-row-field">
              <span>{{ field.title || key }}</span>
              <input
                type="text"
                :value="rowValue(row, key)"
                @input="updateRow(index, key, ($event.target as HTMLInputElement).value)"
              />
            </label>
          </div>
          <button type="button" class="lc-mini-btn" @click="removeRow(index)">×</button>
        </div>
        <button type="button" class="lc-add-row" @click="addRow">+ 添加一项</button>
      </div>

      <!-- 表格列定义 -->
      <div v-else-if="schema.type === 'table'" class="lc-list-editor">
        <div v-for="(column, index) in columns" :key="index" class="lc-list-row">
          <div class="lc-list-row-fields is-two">
            <label class="lc-list-row-field">
              <span>字段名</span>
              <input
                type="text"
                :value="columnValue(column, 'key')"
                @input="updateColumn(index, { key: ($event.target as HTMLInputElement).value })"
              />
            </label>
            <label class="lc-list-row-field">
              <span>列标题</span>
              <input
                type="text"
                :value="columnValue(column, 'label')"
                @input="updateColumn(index, { label: ($event.target as HTMLInputElement).value })"
              />
            </label>
          </div>
          <button type="button" class="lc-mini-btn" @click="removeColumn(index)">×</button>
        </div>
        <button type="button" class="lc-add-row" @click="addColumn">+ 添加一列</button>
      </div>

      <!-- 原始 JSON -->
      <div v-else-if="schema.type === 'json'" class="lc-json" @focusin="syncJsonText">
        <textarea v-model="jsonText" rows="4" spellcheck="false" @blur="commitJson" />
        <p v-if="jsonError" class="lc-json-error">{{ jsonError }}</p>
      </div>

      <input v-else type="text" :value="literal as string" @input="onTextInput" />
    </template>
  </div>
</template>

<style scoped>
.lc-field {
  display: flex;
  flex-direction: column;
  gap: 0.28rem;
}

.lc-field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.3rem;
}

.lc-field-label {
  font-size: var(--text-xs);
  font-weight: 650;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lc-field-bind {
  width: 1.1rem;
  height: 1.1rem;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  box-shadow: none;
  color: var(--text-faint);
  font-size: 0.7rem;
  line-height: 1;
  opacity: 0.6;
}

.lc-field-bind:hover,
.lc-field-bind.active {
  opacity: 1;
  background: var(--primary-light);
  color: var(--primary-hover);
}

.lc-field :where(input[type='text'], input[type='number'], input[type='search'], select, textarea) {
  width: 100%;
  padding: 0.3rem 0.45rem;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-raised);
  font-size: var(--text-sm);
  color: var(--text);
}

.lc-field textarea {
  resize: vertical;
  line-height: 1.55;
}

/* ---------- 绑定 ---------- */
.lc-binding {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  padding: 0.4rem;
  border: 1px dashed var(--primary-ring, rgba(184, 149, 106, 0.45));
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.06);
}

.lc-binding-hint {
  margin: 0;
  font-size: 10px;
  color: var(--text-faint);
  line-height: 1.5;
}

/* 空态引导：这一档一次都没配上时，需要比普通提示更显眼一点 */
.lc-binding-hint.is-empty {
  color: #8a6d1f;
}

/*
 * 「本模块变量」的变量选择行。
 *
 * 用可换行的小 chip 而不是下拉：右栏宽度只有 280–340px，变量一多下拉会拉到
 * 屏幕外；而这里要表达的动作是「点一下就填进路径」，chip 比下拉少一次展开。
 */
.lc-var-path {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.lc-var-path-label {
  font-size: 10px;
  color: var(--text-faint);
}

.lc-var-path-chip {
  padding: 1px 6px;
  border: 1px dashed rgba(158, 142, 122, 0.45);
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  line-height: 1.6;
  cursor: pointer;
}

.lc-var-path-chip:hover {
  border-color: rgba(184, 149, 106, 0.75);
  color: var(--primary-hover);
}

.lc-var-path-chip.active {
  border-style: solid;
  border-color: rgba(184, 149, 106, 0.75);
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
}

/*
 * 本次调用参数。
 * 与「全局变量」同款分档：它属于这次调用，而不是数据源本身，
 * 用一条虚线把它和上面的「数据源 + 路径」隔开。
 */
.lc-request-override {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  margin-top: 0.1rem;
  padding-top: 0.4rem;
  border-top: 1px dashed rgba(184, 149, 106, 0.3);
}

.lc-request-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
}

.lc-request-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}

.lc-request-badge {
  font-size: 9.5px;
  padding: 1px 5px;
  border-radius: 999px;
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.16);
}

.lc-request-desc {
  margin: 0;
  font-size: 10px;
  line-height: 1.5;
  color: var(--text-faint);
}

/* 「已被这里替换」：与说明文字同层，但要能一眼看出这是结论而不是提示 */
.lc-request-desc.is-override {
  color: var(--accent-strong, #8a6d1f);
}

.lc-request-desc.is-override code {
  padding: 0 3px;
  margin: 0 2px;
  border-radius: 3px;
  background: var(--surface-sunken, rgba(0, 0, 0, 0.05));
  font-family: var(--font-mono, monospace);
  font-size: 10px;
}

.lc-request-block {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.lc-request-label {
  font-size: 10.5px;
  color: var(--text-secondary);
}

/*
 * 绑定自检结果。
 * 三级颜色刻意分开：error 是「这条绑定根本取不到」，warn 是「取到了但可能是空的」，
 * ok 才让用户确信「这条绑定是通的」，不必再去别处找原因。
 */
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

/*
 * 全局变量名。
 * 单独一档视觉：它不是「从哪取数」，而是「取到的值怎么被事件代码引用」，
 * 与上面的数据源 / 路径分开，避免看起来像第三个必填项。
 */
.lc-global-var {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  margin-top: 0.1rem;
  padding-top: 0.35rem;
  border-top: 1px dashed rgba(184, 149, 106, 0.3);
}

/* 标题行：标题 + 唯一性规则 + 「已有 N 个」按钮 */
.lc-global-var-head {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  /* 一行放不下时按钮靠右，标题不换行挤压 */
  min-height: 1.2rem;
}

.lc-global-var-label {
  display: flex;
  align-items: baseline;
  gap: 0.25rem;
  flex: 0 1 auto;
  min-width: 0;
  font-size: 10px;
  font-weight: 650;
  color: var(--text-muted);
}

.lc-global-var-label em {
  font-style: normal;
  font-size: 9px;
  font-weight: 500;
  color: var(--text-faint);
}

/*
 * 「全局变量唯一，不可重复」。
 * 放在标题行右侧而不是输入框下面：它是这条输入的**规则**，不是校验结果，
 * 与错误提示抢同一个位置会让人分不清「这是规定还是我错了」。
 */
.lc-global-var-unique {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
  font-size: 9px;
  color: var(--text-faint);
}

.lc-global-var-picker-btn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 0.15rem;
  padding: 0.05rem 0.3rem;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--surface-raised);
  box-shadow: none;
  color: var(--text-muted);
  font-size: 9px;
  line-height: 1.4;
}

.lc-global-var-picker-btn:hover {
  border-color: var(--primary);
  color: var(--primary-hover);
}

.lc-global-var-picker-btn.active {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
}

/* 当前名字撞车时按钮也变色，提示「去清单里看是谁占了」 */
.lc-global-var-picker-btn.is-warn {
  border-color: var(--warning, #b8860b);
  color: var(--warning, #b8860b);
}

/*
 * 已有变量清单。
 * 绝对定位浮层而不是把面板撑开：变量可能有十来个，撑开会把下面的
 * 「当前取值」和绑定自检推到可视区外，用户改完变量名就看不到结果了。
 */
.lc-global-var-picker {
  position: absolute;
  top: 100%;
  right: 0;
  z-index: 30;
  width: min(15rem, 100%);
  max-height: 11rem;
  overflow-y: auto;
  padding: 0.25rem;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--surface);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.16);
}

.lc-global-var-picker-empty,
.lc-global-var-picker-note {
  margin: 0;
  padding: 0.25rem 0.3rem;
  font-size: 9px;
  line-height: 1.5;
  color: var(--text-faint);
}

.lc-global-var-picker-item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.35rem;
  padding: 0.22rem 0.3rem;
  border-radius: 5px;
  /* 只读：不给 hover 高亮，避免看起来像能点 */
  cursor: default;
  font-size: 10px;
  color: var(--text-muted);
}

.lc-global-var-picker-item code {
  padding: 0 0.2rem;
  border-radius: 3px;
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
  font-size: 10px;
  word-break: break-all;
}

.lc-global-var-picker-item span {
  flex: 0 0 auto;
  font-size: 9px;
  color: var(--text-faint);
}

/* 撞车的输入框：边框变色，不用等下面那行字才察觉得到 */
.lc-field .lc-global-var input.is-conflict {
  border-color: var(--warning, #b8860b);
}

.lc-global-var-tip,
.lc-global-var-warn {
  margin: 0;
  font-size: 10px;
  line-height: 1.5;
  word-break: break-word;
}

.lc-global-var-tip {
  color: var(--text-faint);
}

.lc-global-var-tip code,
.lc-global-var-warn code {
  padding: 0 0.15rem;
  border-radius: 3px;
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
  font-size: 10px;
  word-break: break-all;
}

.lc-global-var-warn {
  color: var(--warning, #b8860b);
}

/* ---------- 开关 ---------- */
.lc-switch {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  cursor: pointer;
}

.lc-switch input {
  display: none;
}

.lc-switch-track {
  position: relative;
  width: 1.85rem;
  height: 1rem;
  border-radius: 999px;
  background: var(--border-strong);
  transition: background var(--transition-fast);
}

.lc-switch-track i {
  position: absolute;
  top: 2px;
  left: 2px;
  width: calc(1rem - 4px);
  height: calc(1rem - 4px);
  border-radius: 50%;
  background: #fff;
  transition: transform var(--transition-fast);
}

.lc-switch input:checked + .lc-switch-track {
  background: var(--primary);
}

.lc-switch input:checked + .lc-switch-track i {
  transform: translateX(0.85rem);
}

.lc-switch em {
  font-style: normal;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

/* ---------- 颜色 ---------- */
.lc-color {
  display: flex;
  gap: 0.3rem;
}

.lc-color input[type='color'] {
  flex: 0 0 auto;
  width: 2rem;
  height: 1.7rem;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: transparent;
}

/* ---------- 列表 / 表格 ---------- */
.lc-list-editor {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.lc-list-row {
  display: flex;
  align-items: flex-start;
  gap: 0.25rem;
  padding: 0.3rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-raised);
}

.lc-list-row-fields {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.22rem;
}

.lc-list-row-fields.is-two {
  flex-direction: row;
}

.lc-list-row-field {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.lc-list-row-field span {
  font-size: 10px;
  color: var(--text-faint);
}

.lc-mini-btn {
  flex: 0 0 auto;
  width: 1.1rem;
  height: 1.1rem;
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

.lc-add-row {
  padding: 0.28rem;
  border: 1px dashed var(--border-strong);
  border-radius: 7px;
  background: transparent;
  box-shadow: none;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.lc-add-row:hover {
  border-color: var(--primary);
  color: var(--primary-hover);
}

/* ---------- JSON ---------- */
.lc-json textarea {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
}

.lc-json-error {
  margin: 0.2rem 0 0;
  font-size: 10px;
  color: var(--danger);
}
</style>

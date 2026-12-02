/**
 * 「AI 低代码」模块 —— 主进程 / 渲染进程共享的类型与协议约定。
 *
 * 这个模块的整体结构由「协议（protocol）」+「页面（page）」两层描述：
 *
 *  1. 协议 `LowCodeProtocol`：描述**一个原子模块**长什么样 ——
 *     它能填哪些属性（`propsSchema`，一套收敛过的 JSON Schema 子集）、
 *     这些属性分成几组、以及最终怎么把它画出来（`render`）。
 *     左侧模块库里的每一项就是一个协议；AI 生成的新模块也只是往这个列表里
 *     追加一条协议（见 `electron/lowcode/ai.ts`），因此「AI 生成模块」与
 *     「内置模块」在画布上完全等价、可直接拖拽。
 *
 *  2. 页面 `LowCodePage`：一块被组装出来的画布 —— 有序的模块实例（`blocks`）、
 *     页面级数据源（`dataSources`）、以及页面基座数据（`baseData`）。
 *     页面整体是一份 JSON（落盘为 `<pageId>.json`），可以直接导出/导入。
 *
 * 数据来源刻意只有两种，与设计稿一致：
 *  - `http`：直接调用外部接口（由主进程发起，绕开渲染层 CORS）；
 *  - `base`：取本页面基座里的变量（页面初始化时注入的主数据）。
 * 两者最终都会被解析成同一份「数据源结果表」，模块属性通过绑定表达式
 * （`LowCodeBinding`）引用它 —— 于是「换数据源不改模块」成为可能。
 */

/** 模块属性面板里可用的控件类型（故意收敛，便于 AI 生成时挑选）。 */
export type LowCodeFieldType =
  | 'string'
  | 'textarea'
  | 'number'
  | 'boolean'
  | 'color'
  | 'select'
  | 'list'
  | 'table'
  | 'json'

/** 单个属性字段的约束（JSON Schema 的一个有约束子集 + 少量 UI 提示）。 */
export interface LowCodeFieldSchema {
  type: LowCodeFieldType
  title?: string
  description?: string
  default?: unknown
  /** type = select 时的可选值 */
  options?: string[]
  min?: number
  max?: number
  step?: number
  placeholder?: string
  /**
   * 是否允许把这个属性绑定到数据源 / 基座变量。
   * 列表、表格这类「整块数据」通常允许绑定，颜色、对齐方式这类不允许。
   */
  bindable?: boolean
  /** type = list 时每一项的字段（对象的形状） */
  itemFields?: Record<string, LowCodeFieldSchema>
  /** type = table 时的列定义 */
  columns?: Array<{ key: string; label: string }>
}

/** 属性分组：属性面板按组折叠展示，避免一个模块几十个字段平铺。 */
export interface LowCodePropGroup {
  key: string
  title: string
  fields: Record<string, LowCodeFieldSchema>
}

export interface LowCodePropsSchema {
  groups: LowCodePropGroup[]
}

/** 内置渲染引擎名：与 `LowCodeBlockView.vue` 里的分支一一对应。 */
export type LowCodeBuiltinTemplate =
  | 'heading'
  | 'text'
  | 'metric'
  | 'list'
  | 'table'
  | 'image'
  | 'button'
  | 'card'
  | 'tag'
  | 'divider'
  | 'bar-chart'
  | 'progress'
  | 'timeline'
  | 'html'

/**
 * 模块渲染方式。
 *
 * - `builtin`：交给渲染层里预置的模板（安全、样式统一，AI 只能填文案）；
 * - `html`：协议自带一段 HTML 模板，用 `{{props.xxx}}` 插值，渲染前经 DOMPurify 净化。
 *   AI 生成的「没见过的」模块通常走这条 —— 但依然只能是_html_，不能带脚本。
 */
export interface LowCodeRenderSpec {
  engine: 'builtin' | 'html'
  /** engine = builtin 时为 `LowCodeBuiltinTemplate`；engine = html 时为模板字符串 */
  template: string
  /** 模块最外层容器的默认样式（可被实例的 style 覆盖） */
  container?: {
    padding?: number
    background?: string
    radius?: number
    border?: boolean
  }
}

export type LowCodeCategory = 'layout' | 'text' | 'data' | 'media' | 'action' | 'chart' | 'custom'

/** 一个原子模块的完整协议。 */
export interface LowCodeProtocol {
  id: string
  name: string
  category: LowCodeCategory
  /** 模块图标：一个 emoji 或 1~2 个字符，左栏列表里展示 */
  icon?: string
  description?: string
  version: number
  /** 内置模块不可删除（来自代码）；AI 生成的模块 builtin 为 false */
  builtin?: boolean
  propsSchema: LowCodePropsSchema
  render: LowCodeRenderSpec
  /**
   * 数据源能力声明。
   *
   * `binding` 是「解析出来的数据默认灌到哪个属性」，例如列表模块的 `items`；
   * 用户在右侧面板选了数据源但没指定字段时，就落到这里。
   */
  data?: {
    accepts: LowCodeDataSourceKind[]
    binding?: string
    /** 数据形状说明，AI 生成模块与用户配置数据源时作为提示 */
    shape?: string
    /**
     * 行内字段映射：数组型模块从每一行里要取哪几样东西。
     *
     * 渲染时确实有一套字段名兜底（title/name/label…），但接口字段名完全不讲武德
     * （`type_name`、`app_title`、`sort`），猜不中就只能显示 `-`。
     * 这里把「这个模块的行内角色」显式声明出来（主标题 / 副标题 / 数值…），
     * 属性面板据此自动生成一组下拉，可选项直接从**数据源第一行的真实字段名**里列出来，
     * 用户点一下就能对上，不必回 JSON 里手写。
     *
     * `key` 是角色名（`title` / `desc` / `value` …），与渲染器里 `mappedField()` 的第一个参数对应。
     */
    mapFields?: Array<{ key: string; title: string }>
  }
  /**
   * 模块内「有内容的元素」清单 —— 事件面板据此列出可绑定的点击 / hover 目标。
   *
   * 渲染时这些元素会带上 `data-lc-el="<key>"`（见 `LowCodeBlockView.vue` 与
   * `preview-renderer.ts`），事件面板选中的 key 就能在预览 / 产物里精确命中。
   * `perRow` 表示该元素是「按行重复」的（列表行、表格行），事件里能拿到行数据。
   */
  elements?: LowCodeElementSpec[]
  /** 协议说明（AI 生成模块时会作为参考上下文） */
  docs?: string
}

/** 模块内一个可绑定事件的元素。 */
export interface LowCodeElementSpec {
  /** 元素 key，落在 DOM 的 `data-lc-el` 上；HTML 模板模块也可以直接写选择器，这里是推荐值 */
  key: string
  title: string
  /** 是否按行重复（列表行 / 表格行），事件回调里能拿到该行数据 */
  perRow?: boolean
}

/* ------------------------------------------------------------------ 数据源 */

export type LowCodeDataSourceKind = 'http' | 'base'

/** 一组「key / value」参数（query 与 header 共用这个形状） */
export interface LowCodeRequestParam {
  key: string
  value: string
}

/**
 * 一次调用的参数覆盖（挂在**绑定**上，不是数据源上）。
 *
 * 同一个接口被不同模块以不同参数调用（列表 A 要 `type=1`、列表 B 要 `type=2`）
 * 就是靠它实现；字段名、header 也在这里各自覆盖，不必为参数复制出「接口2」。
 *
 * 合并规则（见 `shared/lowcode/request.ts` 的 `mergeRequest`）：
 *  - `query` / `headers`：按 key 覆盖，没写的沿用接口定义的默认值；
 *  - `method` / `body`：非空即整体替换。
 *
 * 所有字符串值都支持 `{{路径}}` 插值，从页面基座（含初始化注入的数据）取值，
 * 例如 `{{currentId}}`、`{{user.id}}`；另有 `{{$timestamp}}` / `{{$now}}`。
 */
export interface LowCodeRequestOverride {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  query?: LowCodeRequestParam[]
  headers?: LowCodeRequestParam[]
  /** POST/PUT 的请求体（JSON 字符串），支持插值 */
  body?: string
}

/**
 * 外部接口数据源 —— 现在它的定位是**接口定义**，而不是「一次具体调用」。
 *
 * 模块下拉里只用到 `name`（接口名称）与 `method`（接口类型），
 * 其余字段都是这次接口的**默认值**：模块绑定上可以逐项覆盖（`LowCodeRequestOverride`）。
 * 下面那张表里的「试跑 / 参数 / header」只服务于连通性测试，与模块调用互不影响。
 */
export interface LowCodeHttpDataSource {
  id: string
  name: string
  kind: 'http'
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  url: string
  /** 默认请求头；模块可在绑定上追加 / 覆盖 */
  headers: Record<string, string>
  /** 默认查询参数；模块可在绑定上追加 / 覆盖（同名以后者为准） */
  query?: LowCodeRequestParam[]
  /** POST/PUT 的请求体（JSON 字符串） */
  body?: string
  /** 从响应里取子字段的路径，如 `data.list`；留空表示整份响应 */
  path?: string
  /** 自动刷新间隔（毫秒），0 / undefined 表示只在页面加载时取一次 */
  refreshInterval?: number
  /**
   * 仅用于「试跑」的参数覆盖，**不参与**模块调用。
   *
   * 页面上配置的接口往往是带占位参数的调试地址（`?type={{type}}`），
   * 直接试跑只会得到空参数；这里让用户填一组具体值先确认连通性，
   * 而模块里各自写自己的参数，两件事互不干扰。
   */
  testRequest?: LowCodeRequestOverride
}

/** 基座数据源：从本页面 `baseData` 里按路径取值（页面初始化注入的主数据）。 */
export interface LowCodeBaseDataSource {
  id: string
  name: string
  kind: 'base'
  /** 基座数据里的取值路径，如 `user.name`、`orders[0].items` */
  path: string
}

export type LowCodeDataSource = LowCodeHttpDataSource | LowCodeBaseDataSource

/* ------------------------------------------------------------------ 页面 */

/**
 * 页面初始化操作。
 *
 * 设计稿里「本页面可以有初始化的一些操作，来注入初始化的主数据」就是这里：
 * 页面打开（或点「刷新数据」）时，按顺序执行这些动作，把某个数据源里的一段数据
 * 挂到基座数据的 `key` 上。此后：
 *  - 「基座」类型的数据源可以直接按路径取到它；
 *  - 任意模块属性也能直接绑定到它（绑定里不写 sourceId 就是读基座）。
 *
 * 这样「先调接口拿一份主数据 → 各模块再基于主数据派生」这种真实页面结构才成立，
 * 而不是每个模块各自重复请求同一个接口。
 */
export interface LowCodeBaseInitAction {
  id: string
  /** 注入到基座数据里的顶层 key（支持 `a.b` 形式写入嵌套） */
  key: string
  /** 从哪个数据源取值；留空表示直接用 `value` 字面量 */
  sourceId?: string
  /** 在数据源结果里的取值路径；留空表示整份结果 */
  path?: string
  /** sourceId 为空时使用：直接注入一个常量（任意类型，不限 JSON） */
  value?: unknown
  /**
   * 常量值的**原文** —— 用户在编辑器里敲的那个样子（换行、缩进、引号、尾逗号全照原样）。
   *
   * 只用于回显，注入时用的永远是 `value`。单独存一份的原因：`value` 是结构化数据，
   * `JSON.stringify` 出来的排版不一定是用户写的那个样子，而这里「格式」本身就是
   * 用户意图的一部分 —— 每次失焦都按数据重新序列化，会把他排好的结构当场改写成
   * 另一副样子（甚至把一段结构化文本压成一行转义字符串）。
   *
   * 读取时会校验「这份原文解析出来是否仍然等于 `value`」（见 `initValueText`），
   * 对不上就以 `value` 为准，所以它过期不会显示错内容。运行时不用它，
   * `buildRuntimePayload` 会把它剔掉，产物里只有 `value`。
   */
  valueText?: string
}

/**
 * 页面级「script 外链」—— 整页要引用的第三方 JS（jQuery、图表库、工具库…）。
 *
 * 为什么挂在页面上而不是做成一个模块：这类脚本是**整页前置依赖**，
 * 它不渲染任何内容，却必须比页面初始化代码、模块初始化代码、事件代码都先就位。
 * 做成模块就得考虑「拖到哪个位置」、还会在画布上占一格空白，反而更难用。
 *
 * 加载顺序就是数组顺序（第 1 条先于第 2 条）：插件类脚本（如 `jquery.validate`）
 * 依赖前面的库，顺序错了就只会得到一句 `xxx is not a function`。
 *
 * 老页面没有这个字段，读取时一律 `?? []`，行为与改造前完全一致。
 */
export interface LowCodeExternalScript {
  id: string
  /** 外链地址，如 https://cdnjs.cloudflare.com/ajax/libs/jquery/4.0.0/jquery.min.js */
  src: string
  /** 备注名（可选）：列表里显示，便于认出「这是 jquery 还是 echarts」 */
  name?: string
  /** 默认启用；false 表示保留配置但不加载（临时排除某个库时不用删掉） */
  enabled?: boolean
  /**
   * classic（默认）= 普通 `<script src>`；module = `<script type="module" src>`。
   * ESM 只在产物里生效（编辑器画布通过动态插入加载，同样会按 type 处理）。
   */
  type?: 'classic' | 'module'
}

/**
 * 页面级 **CSS 外链**：整页要引用的第三方样式表（Bootstrap、Font Awesome、自定义主题…）。
 *
 * 与 `LowCodeExternalScript` 是同一个设计意图的另一半 —— 都是「不属于任何模块、
 * 却必须整页生效」的前置资源，所以同样挂在页面上、同样按数组顺序处理，
 * 而不是做成画布上的一个模块。
 *
 * 顺序在这里比脚本那边更重要：CSS 是**层叠**的，同样优先级的规则由后出现的胜出。
 * 外链会插在页面内置样式之后，因此用户配的样式天然能覆盖内置样式，
 * 而多条外链之间的先后就是它们互相覆盖的顺序。
 *
 * 老页面没有这个字段，读取时一律 `?? []`。
 */
export interface LowCodeExternalStyle {
  id: string
  /** 样式表地址，如 https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css */
  href: string
  /** 备注名（可选）：列表里显示，便于认出「这是 bootstrap 还是 fontawesome」 */
  name?: string
  /** 默认启用；false 表示保留配置但不加载（临时排除某张样式表时不用删掉） */
  enabled?: boolean
}

/**
 * 一个模块实例上的属性值。
 *
 * 属性既可以是**字面量**（用户手动填的），也可以是**绑定**（指向某个数据源/基座变量）——
 * 后者正是设计稿里「属性N 动态、不同模块不同」的落点：同一个列表模块，
 * 一个实例绑定 `orders` 接口，另一个实例绑定基座里的 `mockList`。
 */
export type LowCodePropValue =
  | { kind: 'literal'; value: unknown }
  | {
      kind: 'binding'
      /** 数据源 id；留空表示直接读页面基座数据 */
      sourceId?: string
      /** 在数据源结果 / 基座数据里的取值路径；留空表示整份数据 */
      path?: string
      /**
       * 这次调用的参数覆盖（只有 `sourceId` 指向接口时才有意义）。
       *
       * 为什么放在绑定上而不是模块上：绑定已经承载了「用哪个数据源 + 取哪一段」，
       * 参数属于同一次调用的另一部分；分开放会出现「换了数据源、参数还留在旧接口上」。
       * 另外全局变量、字段映射都在这一层，事件里能直接拿到同一次调用的结果。
       */
      request?: LowCodeRequestOverride
      /**
       * 把这条绑定的**取值结果**额外暴露成一个「全局变量」。
       *
       * 写在绑定上而不是模块上，是因为「接口 / 基座」这个数据源本身就在绑定里 ——
       * 用户在图里配完数据源和路径，紧接着就要在事件代码里用它，两件事指向同一处
       * 才不会出现「变量指向的数据源和模块用的数据源不是同一个」。
       *
       * 作用域是**模块级**：变量挂在 `window.__LC_MODULES__[blockId]` 下，
       * 并且直接作为该模块事件代码里的裸标识符（`articles[0].title`）。
       * 不同模块可以各自声明同名变量，互不影响。
       */
      global?: string
    }

/** 模块实例的展示样式（与协议属性分离：这里是「摆在哪、多大、什么底色」）。 */
export interface LowCodeBlockStyle {
  width: 'full' | 'half' | 'third'
  align: 'left' | 'center' | 'right'
  marginTop: number
  padding: number
  background: string
  radius: number
  border: boolean
}

/**
 * 模块数据的取用方式。
 *
 * - `static`：**配置阶段取一次**。编辑器里点「刷新数据」时把接口结果算出来，
 *   预览 / 产物直接把这份数据写进 DOM。产物是纯静态 HTML，双击就能打开，
 *   不需要跑任何脚本，也不依赖接口当时是否可用 —— 代价是数据会「过时」。
 * - `dynamic`：配置阶段只存**取数规则**（哪个接口、取值路径、字段映射），
 *   产物里带一小段运行时脚本，页面打开时（以及设置了刷新间隔时按间隔）
 *   自己去请求接口、再把结果渲染进 DOM。
 *
 * 两者共用同一套数据源与绑定描述，切换只是改变「谁在什么时候算这份数据」。
 */
export type LowCodeDataMode = 'static' | 'dynamic'

export type LowCodeEventTrigger = 'click' | 'hover'

/**
 * 模块内的一个交互事件。
 *
 * `target` 指向模块内部**有内容的元素**：
 *  - 内置模块：元素 key（由 `shared/lowcode/elements.ts` 的目录声明，如 `list.row`、
 *    `metric.value`），渲染时以 `data-lc-el="<key>"` 落在 DOM 上；
 *  - HTML 模板（AI 生成）模块：直接写 CSS 选择器，如 `.card h3`。
 *
 * `code` 就是触发后执行的 JS，签名 `(ctx) => void`，`ctx` 见 `dynamic-runtime.ts`。
 */
export interface LowCodeBlockEvent {
  id: string
  target: string
  trigger: LowCodeEventTrigger
  /** 触发后执行的 JS 源码 */
  code: string
  /** 临时停用某条事件（不用删掉代码） */
  enabled?: boolean
}

export interface LowCodeBlockInstance {
  id: string
  protocolId: string
  /** 实例备注名（左栏/画布上显示，默认取协议名） */
  title: string
  props: Record<string, LowCodePropValue>
  style: LowCodeBlockStyle
  /**
   * 数据取用方式，缺省 = `static`（老页面没有这个字段，行为必须与之前完全一致）。
   */
  dataMode?: LowCodeDataMode
  /**
   * 模块初始化代码（模块级，JS 源码）。
   *
   * 与页面级 `initCode` 同一套写法、同一套 `ctx`，区别只在**作用范围与时机**：
   * 它在**这个模块**被渲染之前跑，是这个模块所有逻辑（取数、属性求值、事件绑定）
   * 里最先执行的一段。页面级初始化代码管「整页先铺一层」，这一段管「这个模块
   * 自己先准备好东西」——比如从基座里派生一份本模块专属的显示数据、
   * 给模块挂一个工具函数、按当前数据算一个初始值写回基座。
   *
   * 老页面没有这个字段，读取时一律 `?? ''`，行为与改造前完全一致。
   */
  initCode?: string
  /** 模块内的事件绑定 */
  events?: LowCodeBlockEvent[]
  /**
   * 历史字段：早期版本把「模块用哪个数据源」存在这里。
   *
   * 现在模块的数据源就是协议声明的那条属性绑定（列表 = `props.items`），
   * 两处入口读写同一份，`dataSourceId` 只在读老页面 / AI 生成的页面时作为
   * `bindingSourceId` 的兜底；写入时由 `updateBlockProp` 同步，保持自洽。
   */
  dataSourceId?: string
  /**
   * 行内字段映射：角色名 → 接口里的真实字段名（如 `{ title: 'type_name' }`）。
   *
   * 存在实例上而不是数据源上：同一个接口，列表想显示 `type_name`、
   * 时间轴想显示 `create_time`，映射必须跟着模块走。
   */
  fieldMap?: Record<string, string>
  visible: boolean
}

export interface LowCodePageStyle {
  background: string
  /** 画布内容最大宽度（px），0 表示随容器 */
  maxWidth: number
  padding: number
  gap: number
}

export interface LowCodePage {
  id: string
  name: string
  description: string
  version: number
  /** 页面基座：初始化时注入的主数据，`base` 类型数据源从这里取值 */
  baseData: Record<string, unknown>
  /** 初始化动作：页面打开时把数据源结果注入 baseData（按顺序执行） */
  initActions: LowCodeBaseInitAction[]
  /**
   * 初始化代码（页面级，JS 源码）。
   *
   * 页面打开时**最先**执行的一段脚本 —— 早于接口请求、初始化注入、事件绑定
   * 与所有模块事件代码。它拿到的环境是一个精简的 `ctx`（见
   * `dynamic-runtime.ts` 的 runInitCode / useLowCodePage 的 runPageInitCode），
   * 用来做「别的逻辑都还没跑，但我得先准备好」的事：埋点、读 localStorage 还原
   * 上次的筛选条件写进基座、给 `window` 挂工具函数等。
   *
   * 老页面没有这个字段，读取时一律 `?? ''`，行为与改造前完全一致。
   */
  initCode?: string
  /**
   * 页面级 script 外链：整页要引用的第三方 JS，按数组顺序加载。
   *
   * 加载时机早于页面初始化代码 —— 那些代码里通常正是要用这些库
   * （`$('.x')`、`echarts.init(...)`），晚了就只能拿到 undefined。
   * 老页面没有这个字段，读取时一律 `?? []`。
   */
  externalScripts?: LowCodeExternalScript[]
  /**
   * 页面级 CSS 外链：整页要引用的第三方样式表，按数组顺序插入。
   *
   * 插在内置样式**之后**：CSS 是层叠的，用户配的主题要能覆盖内置样式；
   * 多条外链之间也是「后面的胜出」，这正是数组顺序的意义。
   * 老页面没有这个字段，读取时一律 `?? []`。
   */
  externalStyles?: LowCodeExternalStyle[]
  dataSources: LowCodeDataSource[]
  blocks: LowCodeBlockInstance[]
  style: LowCodePageStyle
  createdAt: string
  updatedAt: string
}

export interface LowCodePageMeta {
  id: string
  name: string
  description: string
  blockCount: number
  updatedAt: string
}

/* -------------------------------------------------------------- IPC 载荷 */

export interface LowCodeDataSourceRequest {
  dataSource: LowCodeDataSource
  /** 页面基座数据：kind = base 时由渲染层带上来（主进程不持有页面上下文） */
  baseData?: Record<string, unknown>
  /**
   * 这次调用的参数覆盖（来自模块绑定）。
   *
   * 为空时表示「按接口定义的默认值调一次」—— 初始化动作、全局变量、
   * 以及没有配参数的模块都属于这一档，行为与改造前完全一致。
   */
  request?: LowCodeRequestOverride
  /**
   * 发起这次调用的模块 id。
   *
   * 只为了一件事：让主进程能解析参数里的 `{{@变量}}`（本模块命名空间）。
   * 渲染层把「这个模块当前的变量值」通过 `blockVars` 一并带上来 —— 主进程
   * 不持有页面上下文，算不出「属性变量」这种由接口结果派生的东西。
   */
  blockId?: string
  /** 本模块变量当前值（`{{@name}}` 的取值来源） */
  blockVars?: Record<string, unknown>
  /** true = 面板上的「试跑」：改用 `dataSource.testRequest`，忽略模块覆盖 */
  test?: boolean
}

export interface LowCodeDataSourceResult {
  ok: boolean
  /** 解析后的数据（已按 `path` 取子字段） */
  data?: unknown
  /** 原始响应文本，便于用户排查 */
  raw?: string
  /**
   * `raw` 是否是**截断后**的内容。
   *
   * 面板上要能一眼看出「这不是接口的全部」：被截断的 JSON 解析不出来，
   * 会退化成纯文本展示、没有折叠也没有高亮，用户很容易误判成
   * 「接口返回的格式不对」，而真正的原因只是响应太大。
   */
  rawTruncated?: boolean
  /**
   * 响应顶层的字段名（解析成功后才有）。
   *
   * 让主进程算好带上来，而不是让面板去 `JSON.parse(result.raw)`，有两个原因：
   *  - 面板每次重渲染都要跑一遍（数据源是 v-for，一输入就重算），
   *    解析 200KB 的响应会明显掉帧；
   *  - 响应被截断时 `raw` 不是合法 JSON，面板自己解析必然失败，
   *    于是「能填哪些路径」这条最重要的提示就没了 —— 而主进程手里
   *    是解析过的完整数据，此时它照样能列出来。
   */
  topKeys?: string[]
  status?: number
  error?: string
  /**
   * 「请求成功但有话要说」：地址里有多余的 `?` 被自动修正、取值路径没命中等。
   * 与 `error` 分开是因为这时数据可能是可用的，只是需要用户知道发生了什么。
   */
  notice?: string
  durationMs: number
}

/**
 * 「AI 生成模块」里随描述一起粘贴的参考截图。
 *
 * 只带渲染层已经算好的 base64（不含 `data:` 前缀），主进程直接拼成多模态内容。
 * 刻意不复用 `MessageAttachment`：这里不需要落库、不需要 id / size / 路径，
 * 越薄越不会出现「为了生成一个模块反而把附件表写脏」的问题。
 */
export interface LowCodeGenerateImage {
  /** 图片 MIME，如 image/png；留空按 image/png 处理 */
  mimeType: string
  /** base64 编码的图片数据（不含 data: 前缀） */
  data: string
  /** 文件名，仅用于失败排查 */
  name?: string
}

export interface LowCodeGenerateProtocolRequest {
  /** 用户对模块的自然语言描述（仅粘贴截图时可为空） */
  description: string
  /** 期望的模块名（可空，由 AI 命名） */
  name?: string
  /** 目标分类，默认 custom */
  category?: LowCodeCategory
  /** 描述里粘贴的参考截图，按粘贴顺序下发；无图时不下发多模态内容 */
  images?: LowCodeGenerateImage[]
}

export interface LowCodeGenerateProtocolResult {
  ok: boolean
  protocol?: LowCodeProtocol
  /** 模型输出的原始文本（失败时用于排查） */
  raw?: string
  error?: string
}

/**
 * 「AI 助手」作用的代码位置。
 *
 * 提示词里的 ctx 能力清单、以及「该按什么写法改」完全取决于这一段代码跑在哪：
 * 页面初始化代码里没有 ctx.setProp / ctx.el，事件代码里才有的 ctx.row / ctx.data
 * 在初始化代码里写了只会拿到 undefined。所以位置必须由编辑器显式告诉主进程，
 * 不能靠猜（猜错的代价是用户应用了一大段看着对、运行时静默无效的代码）。
 *
 * protocol 是例外的一档：它不是 JS，而是「自定义模块的协议 JSON 源码」，
 * 提示词换成模块协议约定（与 AI 生成模块同一套）。
 */
export type LowCodeAssistSurface = 'page-init' | 'block-init' | 'event' | 'protocol' | 'code'

/** 上一轮对话（只回带用户要求与助手结论，不回带整段代码 —— 代码每轮都是最新的） */
export interface LowCodeAssistMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface LowCodeCodeAssistRequest {
  /** 用户的要求（一句话，如「加上出错就弹提示」） */
  prompt: string
  /** 编辑器里当前的完整代码 / JSON 源码 */
  code: string
  surface: LowCodeAssistSurface
  /** 编辑器标题（「页面初始化代码」这类），仅用于让模型知道自己改的是哪一段 */
  label?: string
  /** 之前的对话轮次 */
  history?: LowCodeAssistMessage[]
  /**
   * 用户在输入框里粘贴的参考截图（最多 4 张）。
   *
   * 与 `LowCodeGenerateProtocolRequest.images` 同形：只带 base64，不落库。
   * 有图时请求体升格成多模态（拼装见 electron/lowcode/model.ts）。
   */
  images?: LowCodeGenerateImage[]
  /** 指定模型；留空取当前激活模型 */
  modelId?: string
}

export interface LowCodeCodeAssistResult {
  ok: boolean
  /** 一句话说明改了什么；纯提问时这里就是回答 */
  explanation?: string
  /** 改好后的完整代码（整段替换用）；只提问时为空 */
  code?: string
  /** 模型原始输出（失败时用于排查） */
  raw?: string
  error?: string
}

export interface LowCodeBlockProtocolChange {
  action: 'created' | 'updated' | 'deleted'
  id: string
  name: string
}

/**
 * 「预览」请求：渲染层已经算好的自包含 HTML 快照。
 *
 * 为什么传整份 HTML 而不是传 page：
 * 预览产物要求「双击就能在任何浏览器打开」，数据必须已经内嵌进 HTML。
 * 数据源解析、属性绑定求值都依赖页面上下文（基座注入 / 绑定表），
 * 这些只存在于渲染层，主进程算不出来也不需要算 —— 它只负责落盘 + 打开。
 */
export interface LowCodePreviewRequest {
  /** 完整 HTML 文档（含 <!doctype html> 与内联样式） */
  html: string
  /** 页面名，用于临时文件名与浏览器标签页标题 */
  pageName: string
}

export interface LowCodePreviewResult {
  ok: boolean
  /** 落盘的 HTML 绝对路径 */
  filePath?: string
  /** 浏览器打开的 file:// 地址 */
  url?: string
  error?: string
}

/**
 * 「导出」请求：把当前页面写成一份 .html 文件到用户选定的位置。
 *
 * 与预览传的是同一份自包含 HTML（`buildPreviewHtml` 的产物），
 * 区别只在主进程「落盘到哪、要不要压缩、打不打开」——预览是临时目录 + 打开，
 * 导出是用户指定的目录 + 不打开。两者共用一份渲染产物，
 * 才不会出现「预览是这个样子、导出的文件是另一个样子」。
 */
export interface LowCodeExportRequest {
  /** 完整 HTML 文档（与预览同一份快照） */
  html: string
  /** 目标目录（绝对路径）；留空时主进程兜底到系统下载目录 */
  targetDir?: string
  /** 文件名主体，不带扩展名（渲染层已做过一次清洗，主进程再兜一次） */
  fileName?: string
  /** 是否压缩（去注释 / 去缩进 / 压 CSS），默认不压缩 */
  compress?: boolean
}

export interface LowCodeExportResult {
  ok: boolean
  /** 最终落盘的绝对路径（同名文件已存在时会被重命名，所以以这里为准） */
  filePath?: string
  /** 压缩前后的字节数，用于提示「省了多少」 */
  bytesRaw?: number
  bytesOut?: number
  error?: string
}

export type LowCodeComponentFramework = 'vue' | 'react'

/**
 * 组件导出的目标技术栈。
 *
 * - `vue` / `react`：用户明确指定，按选定的框架生成；
 * - `auto`：「其他技术栈」—— 不预先指定框架，先分析参考项目用的技术栈，
 *   再按该技术栈生成组件（参考项目可能是 Angular / Svelte / 小程序等）。
 */
export type LowCodeComponentExportTarget = LowCodeComponentFramework | 'auto'

/**
 * 「导出」弹窗第一步可选的全部产物类型。
 *
 * html 直接落盘单文件页面；其余三种走组件导出（vue / react 指定框架，
 * auto 先分析参考项目技术栈再生成）。
 */
export type LowCodeExportType = LowCodeComponentExportTarget | 'html'

export interface LowCodeReferenceProject {
  id: string
  name: string
  rootPath: string
  framework: LowCodeComponentFramework | 'unknown'
  frameworkLabel: string
}

export interface LowCodeComponentExportRequest {
  framework: LowCodeComponentExportTarget
  projectRoot: string
  prompt?: string
  page: LowCodePage
  renderedHtml?: string
}

export interface LowCodeComponentExportResult {
  ok: boolean
  projectName?: string
  files?: string[]
  /**
   * 目标技术栈。
   *
   * `framework === 'auto'` 时这里是模型对参考项目的分析结论（框架 + 版本 +
   * 关键依赖），回传给弹窗让用户看到「到底按什么技术栈生成的」。
   */
  stack?: string
  error?: string
}
